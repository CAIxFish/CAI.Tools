import { describe, expect, it } from 'vitest'
import {
  DbCredentialStore,
  type SafeStorageAdapter
} from '../../../src/main/core/mcp/db/dbCredentialStore'
import { DbSourceStore } from '../../../src/main/core/mcp/db/dbSourceStore'
import type { McpKeyValueStore } from '../../../src/main/core/mcp/mcpStorageAdapter'
import {
  getStorageScopeForKey,
  isAccountSyncDoc
} from '../../../src/main/core/storage/storageRouting'
import type { DbSourceChangeEvent } from '../../../src/shared/mcp/mcpDbTypes'
import { HOST_STORAGE_KEYS, toHostDocId } from '../../../src/shared/storageKeys'

function createMemoryStore(): McpKeyValueStore {
  const map = new Map<string, unknown>()
  return {
    get: <T = unknown>(key: string) => (map.get(key) as T | undefined) ?? null,
    put: <T = unknown>(key: string, value: T) => {
      map.set(key, structuredClone(value))
    }
  }
}

function createFakeSafeStorage(
  options: {
    available?: boolean
    platform?: NodeJS.Platform
    backend?: string
    corruptDecrypt?: boolean
  } = {}
): SafeStorageAdapter {
  return {
    platform: options.platform ?? 'win32',
    isEncryptionAvailable: () => options.available ?? true,
    getSelectedStorageBackend: () => options.backend ?? 'gnome_libsecret',
    encryptString: (plainText: string) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptString: (encrypted: Buffer) => {
      if (options.corruptDecrypt) {
        throw new Error('keychain reset')
      }
      const raw = encrypted.toString('utf8')
      if (!raw.startsWith('enc:')) throw new Error('invalid cipher')
      return raw.slice(4)
    }
  }
}

describe('数据库 MCP 凭据加密、存储路由与数据源仓储', () => {
  it('确保数据源配置、加密凭据与近期拦截键全部路由至 device 库且不入 Git Mirror', () => {
    const docIds = [
      toHostDocId(HOST_STORAGE_KEYS.mcpDbSources),
      toHostDocId(HOST_STORAGE_KEYS.mcpDbCredentials),
      toHostDocId(HOST_STORAGE_KEYS.mcpDbRecentBlocks)
    ]
    for (const docId of docIds) {
      expect(getStorageScopeForKey(docId)).toBe('device')
      expect(isAccountSyncDoc(docId)).toBe(false)
    }
  })

  it('在系统加密不可用或 Linux 退化为 basic_text 时拒绝保存数据库密码', () => {
    const store = createMemoryStore()
    const unavailable = new DbCredentialStore(
      store,
      createFakeSafeStorage({ available: false, platform: 'win32' })
    )
    expect(unavailable.isSecureStorageAvailable()).toBe(false)
    expect(() => unavailable.setPassword('db_1', 'secret')).toThrow(/拒绝明文保存/)

    const linuxBasicText = new DbCredentialStore(
      store,
      createFakeSafeStorage({ available: true, platform: 'linux', backend: 'basic_text' })
    )
    expect(linuxBasicText.isSecureStorageAvailable()).toBe(false)
    expect(() => linuxBasicText.setPassword('db_1', 'secret')).toThrow(/拒绝明文保存/)

    const linuxKeyring = new DbCredentialStore(
      store,
      createFakeSafeStorage({ available: true, platform: 'linux', backend: 'kwallet6' })
    )
    expect(linuxKeyring.isSecureStorageAvailable()).toBe(true)
    linuxKeyring.setPassword('db_1', 'ro-pass-123')
    expect(linuxKeyring.getPassword('db_1')).toEqual({ status: 'ok', password: 'ro-pass-123' })
  })

  it('单库密文损坏时返回 corrupted 而不影响其他数据源读取，且元信息与凭据物理分键', () => {
    const store = createMemoryStore()
    const credStore = new DbCredentialStore(store, createFakeSafeStorage())
    const sourceStore = new DbSourceStore(store, credStore)

    const src1 = sourceStore.saveSource({
      displayName: '订单库',
      engine: 'mysql',
      host: 'db.prod.internal',
      database: 'orders',
      username: 'ro_orders',
      tlsEnabled: true
    })
    credStore.setPassword(src1.datasourceId, 'pass-1')

    // 破坏密文模拟密钥链重置或跨机迁移后损坏
    const rawCreds = store.get<Record<string, { cipherBase64: string; updatedAt: number }>>(
      HOST_STORAGE_KEYS.mcpDbCredentials
    )!
    rawCreds[src1.datasourceId].cipherBase64 = Buffer.from('not-valid-cipher').toString('base64')
    store.put(HOST_STORAGE_KEYS.mcpDbCredentials, rawCreds)

    const listed = sourceStore.listSources()
    expect(listed).toHaveLength(1)
    expect(listed[0].credentialStatus).toBe('corrupted')
    expect(JSON.stringify(store.get(HOST_STORAGE_KEYS.mcpDbSources))).not.toContain('pass-1')
  })

  it('远程连接强制要求开启 TLS，仅回环地址允许显式关闭 TLS', () => {
    const store = createMemoryStore()
    const sourceStore = new DbSourceStore(store)

    expect(() =>
      sourceStore.saveSource({
        displayName: '远程生产库',
        engine: 'mysql',
        host: '10.10.1.50',
        database: 'prod',
        username: 'ro',
        tlsEnabled: false
      })
    ).toThrow(/必须开启 TLS/)

    const local = sourceStore.saveSource({
      displayName: '本地隔离测试库',
      engine: 'mysql',
      host: '127.0.0.1',
      database: 'test_db',
      username: 'ro',
      tlsEnabled: false
    })
    expect(local.tlsEnabled).toBe(false)
  })

  it('支持规则版本号递增、停用/撤权/规则变更事件派发与受控拦截记录', () => {
    const store = createMemoryStore()
    const credStore = new DbCredentialStore(store, createFakeSafeStorage())
    const sourceStore = new DbSourceStore(store, credStore)
    const events: DbSourceChangeEvent[] = []
    const unsubscribe = sourceStore.subscribe((ev) => events.push(ev))

    const src = sourceStore.saveSource({
      displayName: '财务库',
      engine: 'mssql',
      host: 'localhost',
      database: 'finance',
      username: 'ro_fin',
      tlsEnabled: false,
      authorizedClientIds: ['client_a', 'client_b']
    })

    expect(src.ruleVersion).toBe(1)
    expect(sourceStore.getAuthorizedSourceForClient(src.datasourceId, 'client_a')).not.toBeNull()
    expect(sourceStore.getAuthorizedSourceForClient(src.datasourceId, 'client_c')).toBeNull()

    const afterRule = sourceStore.updateTablesAndRules(src.datasourceId, [])
    expect(afterRule?.ruleVersion).toBe(2)

    sourceStore.setClientAuthorization(src.datasourceId, 'client_a', false)
    expect(sourceStore.getAuthorizedSourceForClient(src.datasourceId, 'client_a')).toBeNull()

    sourceStore.setSourceEnabled(src.datasourceId, false)
    expect(sourceStore.getAuthorizedSourceForClient(src.datasourceId, 'client_b')).toBeNull()

    sourceStore.recordRecentBlock({
      datasourceId: src.datasourceId,
      datasourceName: src.displayName,
      clientId: 'client_a',
      errorCode: 'QUERY_REJECTED',
      reason: '禁止访问凭据字段',
      referencedTables: ['users']
    })
    expect(sourceStore.listRecentBlocks(src.datasourceId)).toHaveLength(1)

    expect(events.map((e) => e.type)).toEqual(['rules_changed', 'client_revoked', 'disabled'])

    unsubscribe()
    credStore.setPassword(src.datasourceId, 'tmp')
    expect(sourceStore.deleteSource(src.datasourceId)).toBe(true)
    expect(credStore.getCredentialStatus(src.datasourceId)).toBe('missing')
  })
})
