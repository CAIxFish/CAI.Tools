import { expect, it, vi } from 'vitest'
import { DbCredentialStore } from '../../../src/main/core/mcp/db/dbCredentialStore'
import { DbQueryExecutor } from '../../../src/main/core/mcp/db/dbQueryExecutor'
import { DbSettingsService } from '../../../src/main/core/mcp/db/dbSettingsService'
import { DbSourceStore } from '../../../src/main/core/mcp/db/dbSourceStore'
import type { DbEnginePool } from '../../../src/main/core/mcp/db/engines/types'
import type { DbSettingsSourceInput } from '../../../src/shared/mcp/mcpDbSettingsTypes'

vi.mock('../../../src/main/core/aiProviderService', () => ({ default: {} }))

/**
 * 配置模拟只读驱动和设备加密存储以验证设置操作。
 * @returns 设置服务、存储与模拟驱动。
 */
function fixture() {
  const docs = new Map<string, unknown>()
  const store = {
    get: <T>(key: string) => (docs.get(key) as T | undefined) ?? null,
    put: vi.fn((key: string, value: unknown) => {
      docs.set(key, structuredClone(value))
    })
  }
  const credentials = new DbCredentialStore(store, {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (buffer) => buffer.toString(),
    platform: 'win32'
  })
  const sources = new DbSourceStore(store, credentials)
  const pool = {
    listObjects: vi
      .fn<NonNullable<DbEnginePool['listObjects']>>()
      .mockResolvedValue([{ tableName: 'orders', objectType: 'table' }]),
    inspect: vi.fn<DbEnginePool['inspect']>().mockResolvedValue({
      tableName: 'orders',
      objectType: 'table',
      columns: [
        { columnName: 'id', dataType: 'int' },
        { columnName: 'api_key', dataType: 'varchar(100)' }
      ]
    }),
    execute: vi
      .fn<DbEnginePool['execute']>()
      .mockResolvedValue({ columns: [{ name: 'id', family: 'number' }], rows: [[42]] }),
    close: vi.fn<DbEnginePool['close']>().mockResolvedValue(undefined)
  }
  const open = vi.fn().mockResolvedValue(pool)
  const executor = new DbQueryExecutor(sources, credentials, { mysql: open, mssql: open })
  const service = new DbSettingsService(
    sources,
    credentials,
    executor,
    () => [
      {
        clientId: 'client',
        displayName: 'Agent',
        tokenPrefix: 'fixture',
        preset: 'developer',
        enabled: true,
        toolPolicies: {},
        pluginPolicies: {},
        domainAllowlist: [],
        createdAt: 0
      }
    ],
    () => 32_768
  )
  const input: DbSettingsSourceInput = {
    displayName: '测试库',
    engine: 'mysql',
    host: '127.0.0.1',
    database: 'test',
    username: 'reader',
    tlsEnabled: false,
    enabled: true,
    password: 'synthetic-db-password'
  }
  return { service, sources, credentials, store, executor, open, pool, input }
}

it('修改连接地址时必须重新录入密码，返回的设置不含任何密码', async () => {
  const { service, open, input } = fixture()
  const source = await service.save(input)
  expect(open).toHaveBeenCalledOnce()
  expect(JSON.stringify(service.list())).not.toContain(input.password)
  await expect(
    service.testConnection({
      ...input,
      datasourceId: source.datasourceId,
      host: 'localhost',
      password: undefined
    })
  ).rejects.toThrow('请输入数据库密码')
  await expect(
    service.save({
      ...input,
      datasourceId: source.datasourceId,
      host: 'localhost',
      password: undefined
    })
  ).rejects.toThrow('请输入数据库密码')
  expect(open).toHaveBeenCalledOnce()
})

it('连接写入失败时撤回新凭据，保存的来源不会指向不存在的凭据', async () => {
  const { service, store, input, credentials } = fixture()
  const put = store.put.getMockImplementation()!
  let allocated = ''
  store.put.mockImplementation((key, value) => {
    if (Array.isArray(value) && value.length && typeof value[0]?.datasourceId === 'string') {
      allocated = value[0].datasourceId
      throw new Error('isolated-device-store-rejected')
    }
    put(key, value)
  })
  await expect(service.save(input)).rejects.toThrow('isolated-device-store-rejected')
  expect(allocated).toBeTruthy()
  expect(credentials.getPassword(allocated)).toEqual({ status: 'missing' })
  expect(service.list().sources).toEqual([])
})

it('DDL 不执行、只能与实际结构取交集，人工提交也无法开放 API Key', async () => {
  const { service, pool, input, executor } = fixture()
  const source = await service.save(input)
  const { datasourceId } = source
  const draft = await service.parseDdl({
    datasourceId,
    ddl: 'CREATE TABLE orders (id INT, api_key VARCHAR(100), invented VARCHAR(64))'
  })
  expect(draft.tables[0].fields.map((field) => field.columnName)).toEqual(['id', 'api_key'])
  expect(pool.execute).not.toHaveBeenCalled()
  const confirmed = await service.saveRules({
    datasourceId,
    ruleVersion: draft.ruleVersion,
    affectedClientIds: [],
    tables: draft.tables.map((table) => ({
      ...table,
      enabled: true,
      fields: table.fields.map((field) => ({
        ...field,
        action: 'allow',
        reviewStatus: 'confirmed'
      }))
    }))
  })
  expect(confirmed.tables[0].fields[1]).toMatchObject({ action: 'deny', mandatoryCredential: true })
  await expect(
    service.trial({ datasourceId, sql: 'SELECT api_key FROM orders' }, new AbortController().signal)
  ).rejects.toMatchObject({ errorCode: 'QUERY_REJECTED' })
  expect(service.recentBlocks({ datasourceId })[0].errorCode).toBe('QUERY_REJECTED')
  await expect(
    service.trial({ datasourceId, sql: 'SELECT id FROM orders' }, new AbortController().signal)
  ).resolves.toMatchObject({ rows: [[42]] })
  service.setGrant({
    datasourceId,
    clientId: 'client',
    authorized: true,
    ruleVersion: confirmed.ruleVersion
  })
  await expect(
    service.saveRules({
      datasourceId,
      ruleVersion: confirmed.ruleVersion,
      affectedClientIds: [],
      tables: confirmed.tables
    })
  ).rejects.toThrow('受影响的客户端已改变')
  await executor.close()
})
