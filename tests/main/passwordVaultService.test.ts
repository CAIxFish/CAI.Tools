import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/api/shared/database', () => ({
  default: {
    dbGet: vi.fn(),
    dbPut: vi.fn(),
    dbRemove: vi.fn()
  }
}))

vi.mock('../../src/main/core/passwordVault/crypto', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/core/passwordVault/crypto')>()
  return { ...original, wrapVaultKeyWithPassword: vi.fn(original.wrapVaultKeyWithPassword) }
})

import {
  ITEM_AAD_PREFIX,
  decryptAesGcm,
  sha256Hex,
  unwrapVaultKeyWithPassword,
  wrapVaultKeyWithPassword
} from '../../src/main/core/passwordVault/crypto'
import { parseCredentialText } from '../../src/main/core/passwordVault/parseCredentialText'
import { PasswordVaultService } from '../../src/main/core/passwordVault/service'
import type { VaultStorageAdapter } from '../../src/main/core/passwordVault/store'
import type {
  PersistedVaultConfig,
  PersistedVaultItemsDoc
} from '../../src/main/core/passwordVault/types'
const FAST_TEST_SCRYPT = {
  N: 1024,
  r: 8,
  p: 1,
  keyLen: 32,
  maxmem: 16 * 1024 * 1024
}

/**
 * 创建内存存储替身，验证持久化密文不包含明文信息。
 * @returns 内存存储适配器及原始读写引用。
 */
function createMemoryStore(): VaultStorageAdapter & {
  config: PersistedVaultConfig | null
  itemsDoc: PersistedVaultItemsDoc | null
} {
  return {
    config: null,
    itemsDoc: null,
    getConfig() {
      return this.config ? structuredClone(this.config) : null
    },
    putConfig(config) {
      this.config = structuredClone(config)
      return true
    },
    removeConfig() {
      this.config = null
      return true
    },
    getItems() {
      return this.itemsDoc ? structuredClone(this.itemsDoc) : null
    },
    putItems(doc) {
      this.itemsDoc = structuredClone(doc)
      return true
    },
    removeItems() {
      this.itemsDoc = null
      return true
    }
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('PasswordVaultService', () => {
  it('allows legacy unlocks and clears the upgrade reminder after the password changes', /**
   * 验证旧密钥槽兼容性以及成功换密后升级提醒的变化。
   * @returns 旧密码验证和改密断言完成后的 Promise。
   */ async () => {
    const store = createMemoryStore()
    const deps = {
      store,
      platform: 'win32',
      scryptParams: FAST_TEST_SCRYPT
    }
    const service = new PasswordVaultService(deps)
    const initialPassword = 'vault fixture original password'
    const legacyPassword = 'old-pass'
    const nextPassword = '新的密码短语由几个无关的词组成'

    // 新建只接受达到当前门槛的主密码。
    await expect(
      service.initialize({ masterPassword: legacyPassword, confirmPassword: legacyPassword })
    ).rejects.toThrow('主密码至少需要 15 个字符')
    await service.initialize({
      masterPassword: initialPassword,
      confirmPassword: initialPassword
    })
    const item = service.createItem({ title: 'Existing credential', password: 'fixture secret' })
    const config = store.getConfig()!
    const key = await unwrapVaultKeyWithPassword(config.passwordSlot, initialPassword)
    service.lockSession()

    // 用旧规则产生的密钥槽模拟版本升级，保留原加密条目和 Windows 解锁绑定。
    const { masterPasswordPolicyV1: _policy, ...legacyConfig } = config
    const oldConfig = {
      ...legacyConfig,
      windowsSlot: 'obsolete-device-key',
      windowsUnlockEnabled: true,
      settings: { ...legacyConfig.settings, autoPromptWindowsUnlock: true },
      passwordSlot: await wrapVaultKeyWithPassword(key, legacyPassword, FAST_TEST_SCRYPT)
    }
    const oldItems = store.getItems()
    store.putConfig(oldConfig)
    key.fill(0)

    const beforeUnlock = service.getStatus()
    expect(beforeUnlock.unlocked).toBe(false)
    expect(beforeUnlock.masterPasswordReminder).toBeUndefined()
    expect(store.config).not.toHaveProperty('windowsSlot')
    expect(store.config).not.toHaveProperty('windowsUnlockEnabled')
    expect(store.config?.settings).not.toHaveProperty('autoPromptWindowsUnlock')
    expect(store.config?.passwordSlot).toEqual(oldConfig.passwordSlot)
    expect(store.getItems()).toEqual(oldItems)
    const unlocked = await service.unlockWithPassword(legacyPassword)
    expect(unlocked.unlocked).toBe(true)
    expect(unlocked.masterPasswordReminder).toBe(true)
    expect(service.getItemSecret(item.id).password).toBe('fixture secret')

    // 更新校验与初始化一致，修改失败时仍可继续使用原密码箱。
    await expect(
      service.changeMasterPassword({
        currentPassword: legacyPassword,
        newPassword: 'still-short',
        confirmPassword: 'still-short'
      })
    ).rejects.toThrow('主密码至少需要 15 个字符')
    const updated = await service.changeMasterPassword({
      currentPassword: legacyPassword,
      newPassword: nextPassword,
      confirmPassword: nextPassword
    })
    expect(updated.masterPasswordReminder).toBeUndefined()
    service.lockSession()
    const verified = await service.unlockWithPassword(nextPassword)
    expect(verified.masterPasswordReminder).toBeUndefined()
    expect(service.getItemSecret(item.id).password).toBe('fixture secret')
    service.lockSession()
  })

  it('migrates legacy Windows hide locking once and preserves later explicit preferences', async () => {
    const store = createMemoryStore()

    const deps = {
      store,
      platform: 'win32',
      scryptParams: FAST_TEST_SCRYPT
    }
    const legacy = new PasswordVaultService(deps)
    await legacy.initialize({
      masterPassword: 'VaultMaster#2026',
      confirmPassword: 'VaultMaster#2026'
    })
    await legacy.updateSettings({
      lockOnHide: true,
      autoLockMinutes: 15,
      clipboardClearSeconds: 60
    })
    legacy.cleanup()
    delete store.config!.windowsSessionPolicyMigrated
    const original = store.getConfig()!

    const upgraded = new PasswordVaultService(deps)
    const status = await upgraded.getStatus()
    expect(status.settings).toEqual({ ...original.settings, lockOnHide: false })
    expect(store.config).toMatchObject({
      keyCheck: original.keyCheck,
      passwordSlot: original.passwordSlot,
      windowsSessionPolicyMigrated: true
    })
    await upgraded.unlockWithPassword('VaultMaster#2026')
    upgraded.handlePluginHidden(42)
    expect(upgraded.isUnlocked()).toBe(true)
    await upgraded.updateSettings({ lockOnHide: true })
    await upgraded.changeMasterPassword({
      currentPassword: 'VaultMaster#2026',
      newPassword: 'VaultMaster#2027',
      confirmPassword: 'VaultMaster#2027'
    })
    upgraded.cleanup()

    const next = new PasswordVaultService(deps)
    expect((await next.getStatus()).settings.lockOnHide).toBe(true)
    await next.unlockWithPassword('VaultMaster#2027')
    next.handlePluginHidden(42)
    expect(next.isUnlocked()).toBe(false)
    next.cleanup()
  })

  it('starts new Windows vaults with five idle minutes and leaving the view does not extend them', async () => {
    vi.useFakeTimers()
    const service = new PasswordVaultService({
      store: createMemoryStore(),
      platform: 'win32',
      scryptParams: FAST_TEST_SCRYPT
    })
    const status = await service.initialize({
      masterPassword: 'VaultMaster#2026',
      confirmPassword: 'VaultMaster#2026'
    })
    expect(status.settings).toMatchObject({ lockOnHide: false, autoLockMinutes: 5 })
    const hidden = vi.fn()
    service.onViewHidden(hidden)
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    service.handlePluginHidden(42)
    expect(hidden).toHaveBeenCalledWith(42)
    expect(service.isUnlocked()).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(service.isUnlocked()).toBe(false)
    service.cleanup()
  })

  it.each([
    { lockOnHide: true, expectedIdle: 5 },
    { lockOnHide: false, expectedIdle: 0 }
  ])(
    'preserves an automatic lock boundary when migrating Win32 with idle locking disabled ($lockOnHide)',
    async ({ lockOnHide, expectedIdle }) => {
      const store = createMemoryStore()
      const service = new PasswordVaultService({
        store,
        platform: 'win32',
        scryptParams: FAST_TEST_SCRYPT
      })
      await service.initialize({
        masterPassword: 'VaultMaster#2026',
        confirmPassword: 'VaultMaster#2026'
      })
      await service.updateSettings({ lockOnHide, autoLockMinutes: 0 })
      delete store.config!.windowsSessionPolicyMigrated
      const status = await service.getStatus()
      expect(status.settings).toMatchObject({ lockOnHide: false, autoLockMinutes: expectedIdle })
      service.cleanup()
    }
  )

  it('keeps hiding locked on a non-Windows vault without applying the migration marker', async () => {
    const store = createMemoryStore()
    const service = new PasswordVaultService({
      store,
      platform: 'darwin',
      scryptParams: FAST_TEST_SCRYPT
    })
    const status = await service.initialize({
      masterPassword: 'VaultMaster#2026',
      confirmPassword: 'VaultMaster#2026'
    })
    expect(status.settings.lockOnHide).toBe(true)
    expect(store.config?.windowsSessionPolicyMigrated).toBeUndefined()
    service.handlePluginHidden()
    expect(service.isUnlocked()).toBe(false)
    service.cleanup()
  })

  it('encrypts only the edited vault fields from a connection draft', async () => {
    const store = createMemoryStore()
    const service = new PasswordVaultService({
      store,
      platform: 'win32',
      scryptParams: FAST_TEST_SCRYPT
    })
    const masterPassword = 'FixtureMaster#2026'
    try {
      await service.initialize({ masterPassword, confirmPassword: masterPassword })
      const { drafts } = parseCredentialText(
        'postgresql://dev:old%40value@db.example:5432/orders?sslpassword=other-secret'
      )
      const [draft] = drafts
      const item = service.createItem({ ...draft, title: draft.name, password: 'edited-secret' })

      // 解开真正的条目密文，避免读取接口过滤掉意外持久化的字段。
      const vaultKey = await unwrapVaultKeyWithPassword(store.config!.passwordSlot, masterPassword)
      const raw = decryptAesGcm(
        vaultKey,
        store.itemsDoc!.items[0].encrypted,
        `${ITEM_AAD_PREFIX}${item.id}`
      )
      try {
        expect(JSON.parse(raw.toString('utf8'))).toEqual({
          title: draft.name,
          category: 'login',
          username: 'dev',
          password: 'edited-secret',
          url: 'db.example:5432/orders',
          tags: [],
          notes: '',
          totpSecret: '',
          favorite: false
        })
      } finally {
        raw.fill(0)
        vaultKey.fill(0)
      }
    } finally {
      service.cleanup()
    }
  })

  it('persists database pins independently of favorites and clears them on category change' /**
   * Check ordering and encrypted persistence across a lock and unlock.
   * @returns Completion of the pin checks.
   */, async () => {
    const store = createMemoryStore()
    const service = new PasswordVaultService({
      store,
      platform: 'win32',
      scryptParams: FAST_TEST_SCRYPT
    })
    const masterPassword = 'FixtureMaster#2026'
    try {
      await service.initialize({ masterPassword, confirmPassword: masterPassword })
      const other = service.createItem({ title: 'Favorite', favorite: true })
      const database = service.createItem({
        title: 'Orders',
        category: 'database',
        password: 'fixture'
      })
      expect(service.setDatabasePinned(database.id, true)).toMatchObject({
        pinned: true,
        favorite: false
      })
      expect(() => service.setDatabasePinned(other.id, true)).toThrow('仅数据库条目可置顶')
      service.lockSession()
      await service.unlockWithPassword(masterPassword)
      expect(service.listItems().items.map((entry) => entry.id)).toEqual([database.id, other.id])
      service.updateItem(database.id, {
        title: 'Edited',
        category: 'database',
        password: 'fixture'
      })
      expect(service.listItems({ category: 'database' }).items[0]?.pinned).toBe(true)
      service.updateItem(database.id, { title: 'Converted', category: 'login' })
      expect(
        service.listItems().items.find((entry) => entry.id === database.id)?.pinned
      ).toBeUndefined()
    } finally {
      service.cleanup()
    }
  })

  it('does not replace the existing password slot when locking during password change', async () => {
    const store = createMemoryStore()

    const service = new PasswordVaultService({
      store,
      platform: 'win32',
      scryptParams: FAST_TEST_SCRYPT
    })
    await service.initialize({
      masterPassword: 'OldFixturePassword#1',
      confirmPassword: 'OldFixturePassword#1'
    })
    const item = service.createItem({ title: 'Mail', password: 'fixture-secret' })
    const initialSlot = store.config?.passwordSlot

    const deriving = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    vi.mocked(wrapVaultKeyWithPassword).mockImplementationOnce(async (key, password) => {
      deriving.resolve()
      await resume.promise
      return wrapVaultKeyWithPassword(key, password)
    })
    const pending = service.changeMasterPassword({
      currentPassword: 'OldFixturePassword#1',
      newPassword: 'NewFixturePassword#2',
      confirmPassword: 'NewFixturePassword#2'
    })
    const rejected = expect(pending).rejects.toMatchObject({ code: 'VAULT_STATE_CHANGED' })
    await deriving.promise
    service.lockSession()
    resume.resolve()
    await rejected

    expect(store.config?.passwordSlot).toEqual(initialSlot)
    await service.unlockWithPassword('OldFixturePassword#1')
    expect(service.getItemSecret(item.id).password).toBe('fixture-secret')
    service.cleanup()
  })

  it('discards master password unlock results after a system lock or a configured view lock', /**
   * 锁定时撤销正在派生的主密码密钥，避免晚到的结果重新解锁。
   * @returns 两条锁定路径验证完成后的 Promise。
   */ async () => {
    const service = new PasswordVaultService({
      store: createMemoryStore(),
      platform: 'darwin',
      scryptParams: FAST_TEST_SCRYPT
    })
    await service.initialize({
      masterPassword: 'VaultMaster#2026',
      confirmPassword: 'VaultMaster#2026'
    })
    service.lockSession()

    const passwordUnlock = service.unlockWithPassword('VaultMaster#2026')
    service.lockSession()
    await expect(passwordUnlock).rejects.toMatchObject({ code: 'VAULT_STATE_CHANGED' })
    expect(service.isUnlocked()).toBe(false)

    const hiddenUnlock = service.unlockWithPassword('VaultMaster#2026')
    service.handlePluginHidden()
    await expect(hiddenUnlock).rejects.toMatchObject({ code: 'VAULT_STATE_CHANGED' })
    expect(service.isUnlocked()).toBe(false)
  })

  it('locks on schedule while the displayed TOTP is refreshing', async () => {
    vi.useFakeTimers()
    const service = new PasswordVaultService({
      store: createMemoryStore(),
      scryptParams: FAST_TEST_SCRYPT
    })
    await service.initialize({
      masterPassword: 'VaultMaster#2026',
      confirmPassword: 'VaultMaster#2026'
    })
    await service.updateSettings({ autoLockMinutes: 1 })
    const item = service.createItem({ title: 'Mail', totpSecret: 'JBSWY3DPEHPK3PXP' })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(service.getItemTotp(item.id)?.code).toMatch(/^\d{6}$/)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(service.isUnlocked()).toBe(false)
  })
  it('initializes encrypted vault, enforces master password on lock', async () => {
    const store = createMemoryStore()

    const clipboard = {
      writeSensitiveText: vi.fn(() => true),
      clearTextIfSha256Matches: vi.fn(() => true)
    }

    const service = new PasswordVaultService({
      store,
      platform: 'win32',
      clipboard,
      scryptParams: FAST_TEST_SCRYPT
    })
    const initialStatus = await service.initialize({
      masterPassword: 'VaultMaster#2026',
      confirmPassword: 'VaultMaster#2026'
    })

    expect(initialStatus.initialized).toBe(true)
    expect(initialStatus.unlocked).toBe(true)
    expect(store.config).not.toHaveProperty('windowsSlot')

    const created = service.createItem({
      title: 'Production DB',
      username: 'db_admin',
      password: 'SuperSecretPassword!99',
      url: 'https://db.internal',
      category: 'api-key',
      tags: ['prod', 'db'],
      notes: 'rotate quarterly',
      totpSecret: 'JBSWY3DPEHPK3PXP',
      favorite: true
    })

    // 确认设备库内持久化的是密文，不包含条目明文标题、账号或密码。
    const serializedItems = JSON.stringify(store.itemsDoc)
    expect(serializedItems).not.toContain('Production DB')
    expect(serializedItems).not.toContain('db_admin')
    expect(serializedItems).not.toContain('SuperSecretPassword!99')

    await service.lock()
    expect(service.isUnlocked()).toBe(false)
    expect(() => service.listItems()).toThrow('密码箱已锁定')

    await expect(service.unlockWithPassword('WrongPassword')).rejects.toThrow('主密码错误')
    expect(service.isUnlocked()).toBe(false)

    // 主密码解锁恢复条目。
    await service.unlockWithPassword('VaultMaster#2026')
    expect(service.listItems().items.map((item) => item.id)).toEqual([created.id])

    expect(service.getItemSecret(created.id).password).toBe('SuperSecretPassword!99')
  })

  it('applies brute-force cooldown after 5 consecutive wrong password attempts', async () => {
    let currentTime = 1_700_000_000_000
    const store = createMemoryStore()
    const service = new PasswordVaultService({
      store,
      platform: 'win32',
      now: () => currentTime,
      scryptParams: FAST_TEST_SCRYPT
    })

    await service.initialize({
      masterPassword: 'RightPassword123',
      confirmPassword: 'RightPassword123'
    })
    await service.lock()

    for (let i = 0; i < 5; i++) {
      await expect(service.unlockWithPassword('WrongPassword')).rejects.toThrow('主密码错误')
    }

    await expect(service.unlockWithPassword('RightPassword123')).rejects.toThrow('密码尝试次数过多')

    currentTime += 6000
    const unlocked = await service.unlockWithPassword('RightPassword123')
    expect(unlocked.unlocked).toBe(true)
  })

  it('rotates only the selected service password and rejects a stale confirmation', async () => {
    const service = new PasswordVaultService({
      store: createMemoryStore(),
      platform: 'win32',
      scryptParams: FAST_TEST_SCRYPT
    })
    await service.initialize({
      masterPassword: 'VaultMaster#2026',
      confirmPassword: 'VaultMaster#2026'
    })

    try {
      const original = {
        title: '订单缓存',
        category: 'middleware' as const,
        username: 'orders',
        password: 'OriginalFixture',
        notes: '保留已有备注',
        favorite: true,
        tags: ['订单'],
        connection: {
          engine: 'redis',
          host: 'cache.example',
          port: '6379',
          database: '2',
          environment: 'prod',
          tls: false,
          extraParams: ''
        } as const
      }
      const production = service.createItem(original)
      const testing = service.createItem({
        ...original,
        connection: { ...original.connection, environment: 'test' }
      })
      const uri = 'redis://orders:RotatedFixture@cache.example:6379/2'
      const unscoped = parseCredentialText(uri).drafts[0]
      expect(service.preparePastedPasswordUpdate(unscoped)).toMatchObject({
        targets: [
          { id: production.id, environment: 'prod' },
          { id: testing.id, environment: 'test' }
        ]
      })
      expect(service.preparePastedPasswordUpdate(unscoped)?.suggestedId).toBeUndefined()
      const explicit = parseCredentialText(`Redis\n环境: 生产\n连接串: ${uri}`).drafts[0]
      expect(explicit?.explicitEnvironment).toBe('prod')
      const prepared = service.preparePastedPasswordUpdate(explicit)
      expect(prepared).toMatchObject({
        suggestedId: production.id,
        targets: [{ id: production.id, passwordChanged: true }]
      })
      expect(() => prepared?.commit(testing.id)).toThrow('目标条目已变化')

      // 同一条目被显式编辑后，旧换密确认不能覆盖新资料。
      service.updateItem(production.id, { ...original, notes: '新的备注' })
      expect(() => prepared?.commit(production.id)).toThrow('目标条目已变化')
      service.preparePastedPasswordUpdate(explicit)?.commit(production.id)
      expect(service.getItemSecret(production.id)).toMatchObject({
        password: 'RotatedFixture',
        notes: '新的备注'
      })
      expect(service.getItemSecret(testing.id).password).toBe('OriginalFixture')
      expect(service.listItems().total).toBe(2)
    } finally {
      service.cleanup()
    }
  })

  it('excludes plaintext password from search and auto-clears sensitive clipboard safely', async () => {
    vi.useFakeTimers()
    const store = createMemoryStore()

    let clipboardText = ''
    const clipboard = {
      writeSensitiveText: vi.fn((text: string) => {
        clipboardText = text
        return true
      }),
      clearTextIfSha256Matches: vi.fn((expectedSha256: string) => {
        if (sha256Hex(clipboardText) === expectedSha256) {
          clipboardText = ''
          return true
        }
        return false
      })
    }

    const service = new PasswordVaultService({
      store,
      platform: 'win32',
      clipboard,
      scryptParams: FAST_TEST_SCRYPT
    })
    await service.initialize({
      masterPassword: 'VaultMaster#2026',
      confirmPassword: 'VaultMaster#2026'
    })

    const item = service.createItem({
      title: 'GitHub',
      username: 'octocat',
      password: 'UniqueSecretToken!88',
      url: 'https://svc:LinkPassword@github.com/login?access_token=LinkToken#LinkFragment',
      category: 'login'
    })

    expect(service.listItems({ query: 'octocat' }).items).toHaveLength(1)
    expect(service.listItems({ query: 'UniqueSecretToken' }).items).toHaveLength(0)
    expect(service.listItems({ query: 'github.com/login' }).items).toHaveLength(1)
    service.createItem({
      title: 'SQL Server',
      url: 'jdbc:sqlserver://db.example;Password=legacy@ParameterSuffix'
    })
    expect(service.listItems({ query: 'db.example' }).items).toHaveLength(1)
    for (const query of ['LinkPassword', 'LinkToken', 'LinkFragment', 'ParameterSuffix']) {
      expect(service.listItems({ query }).items).toHaveLength(0)
    }

    const copied = service.copyField(item.id, 'password')
    expect(copied.autoClearSeconds).toBe(30)
    expect(clipboard.writeSensitiveText).toHaveBeenCalledWith('UniqueSecretToken!88')
    expect(clipboardText).toBe('UniqueSecretToken!88')

    await vi.advanceTimersByTimeAsync(30_000)
    expect(clipboard.clearTextIfSha256Matches).toHaveBeenCalledTimes(1)
    expect(clipboardText).toBe('')

    // 若用户在此期间复制了别的内容，定时器不得误清剪贴板。
    service.copyField(item.id, 'password')
    clipboardText = 'UserCopiedSomethingElse'
    await vi.advanceTimersByTimeAsync(30_000)
    expect(clipboardText).toBe('UserCopiedSomethingElse')

    // 原生选区走相同保护路径，重置应清理由本次复制留下的内容。
    expect(service.copySelection('selected secret').autoClearSeconds).toBe(30)
    expect(clipboardText).toBe('selected secret')
    await service.resetVault('重置密码箱')
    expect(clipboardText).toBe('')
    await service.initialize({
      masterPassword: 'VaultMaster#2026',
      confirmPassword: 'VaultMaster#2026'
    })
    await service.updateSettings({ clipboardClearSeconds: 0 })
    const newItem = service.createItem({ title: 'Mail', password: 'fixture-secret' })
    expect(service.copyField(newItem.id, 'password').autoClearSeconds).toBe(0)
    service.cleanup()
    expect(clipboardText).toBe('')
  })

  it('supports changing master password, hide/idle auto-lock, and resetting vault', async () => {
    vi.useFakeTimers()
    const store = createMemoryStore()

    const lockedSpy = vi.fn()

    const service = new PasswordVaultService({
      store,
      platform: 'win32',
      scryptParams: FAST_TEST_SCRYPT
    })
    service.onLocked(lockedSpy)

    await service.initialize({
      masterPassword: 'OldFixturePassword#1',
      confirmPassword: 'OldFixturePassword#1'
    })
    service.createItem({ title: 'Mail', password: 'mail-password' })

    await service.changeMasterPassword({
      currentPassword: 'OldFixturePassword#1',
      newPassword: 'NewFixturePassword#2',
      confirmPassword: 'NewFixturePassword#2'
    })

    await service.lock()
    await expect(service.unlockWithPassword('OldFixturePassword#1')).rejects.toThrow('主密码错误')
    await service.unlockWithPassword('NewFixturePassword#2')
    expect(service.listItems().total).toBe(1)

    // 恢复立即锁定偏好后，关闭插件视图仍会锁定。
    await service.updateSettings({ lockOnHide: true })
    service.handlePluginHidden()
    expect(service.isUnlocked()).toBe(false)
    expect(lockedSpy).toHaveBeenCalled()

    await service.unlockWithPassword('NewFixturePassword#2')
    service.updateSettings({ autoLockMinutes: 1 })

    // 空闲 1 分钟后自动锁定。
    await vi.advanceTimersByTimeAsync(60_000)
    expect(service.isUnlocked()).toBe(false)

    // 重置必须输入准确确认词。
    await expect(service.resetVault('错误确认')).rejects.toThrow('重置密码箱')
    const resetStatus = await service.resetVault('重置密码箱')
    expect(resetStatus.initialized).toBe(false)
    expect(store.config).toBeNull()
    expect(store.itemsDoc).toBeNull()
  })

  it('seals item secrets in memory, persists brute-force lockout across instances, rotates DEK on password change, and encrypts audit logs', async () => {
    let currentTime = 1_700_000_000_000
    const store = createMemoryStore()

    const serviceA = new PasswordVaultService({
      store,
      platform: 'win32',
      now: () => currentTime,
      scryptParams: FAST_TEST_SCRYPT
    })
    await serviceA.initialize({
      masterPassword: 'InitialMaster#2026',
      confirmPassword: 'InitialMaster#2026'
    })

    const created = serviceA.createItem({
      title: 'Prod Root',
      username: 'root',
      password: 'UltraSecretValue!99',
      notes: 'private-recovery-note',
      totpSecret: 'JBSWY3DPEHPK3PXP'
    })

    // 1. 内存缓存中只存密文密封项，不包含明文密码、备注或 TOTP 种子。
    const rawCacheDump = JSON.stringify(
      Array.from((serviceA as unknown as { itemsCache: Map<string, unknown> }).itemsCache.values())
    )
    expect(rawCacheDump).not.toContain('UltraSecretValue!99')
    expect(rawCacheDump).not.toContain('private-recovery-note')
    expect(rawCacheDump).not.toContain('JBSWY3DPEHPK3PXP')

    // 2. 加密审计日志不包含明文秘密，且记录操作摘要。
    expect(store.itemsDoc?.encryptedAuditLog).toBeDefined()
    expect(JSON.stringify(store.itemsDoc)).not.toContain('UltraSecretValue!99')
    expect(serviceA.getItemSecret(created.id).password).toBe('UltraSecretValue!99')
    expect(serviceA.getAuditLog().some((e) => e.action === 'secret_revealed')).toBe(true)

    // 3. 改密时必须执行完整 DEK 轮换：旧 DEK 无法再解新库，新密码可打开。
    const oldVaultKey = await unwrapVaultKeyWithPassword(
      store.config!.passwordSlot,
      'InitialMaster#2026'
    )
    await serviceA.changeMasterPassword({
      currentPassword: 'InitialMaster#2026',
      newPassword: 'RotatedMaster#2026',
      confirmPassword: 'RotatedMaster#2026'
    })
    expect(() =>
      decryptAesGcm(
        oldVaultKey,
        store.itemsDoc!.items[0].encrypted,
        `${ITEM_AAD_PREFIX}${created.id}`
      )
    ).toThrow()
    oldVaultKey.fill(0)

    await serviceA.lock()
    const unlockedAfterChange = await serviceA.unlockWithPassword('RotatedMaster#2026')
    expect(unlockedAfterChange.unlocked).toBe(true)
    expect(serviceA.getItemSecret(created.id).password).toBe('UltraSecretValue!99')

    // 4. 连续错误主密码持久化退避状态，重建服务实例仍不可绕过。
    await serviceA.lock()
    for (let i = 0; i < 5; i++) {
      await expect(serviceA.unlockWithPassword('WrongPass!111')).rejects.toThrow('主密码错误')
    }
    serviceA.cleanup()

    const serviceB = new PasswordVaultService({
      store,
      platform: 'win32',
      now: () => currentTime,
      scryptParams: FAST_TEST_SCRYPT
    })
    const statusB = await serviceB.getStatus()
    expect(statusB.lockout?.remainingSeconds).toBeGreaterThan(0)
    await expect(serviceB.unlockWithPassword('RotatedMaster#2026')).rejects.toThrow(
      '密码尝试次数过多'
    )

    currentTime += 6000
    const unlockedB = await serviceB.unlockWithPassword('RotatedMaster#2026')
    expect(unlockedB.unlocked).toBe(true)
    expect(unlockedB.lockout).toBeUndefined()
    expect(store.config?.lockout).toBeUndefined()
    serviceB.cleanup()
  })

  it('supports database/middleware connections, masked previews, copyConnection, and atomic batchCreateItems', async () => {
    const store = createMemoryStore()
    let writtenText = ''
    const clipboard = {
      writeSensitiveText: vi.fn((text: string) => {
        writtenText = text
        return true
      }),
      clearTextIfSha256Matches: vi.fn(() => true)
    }
    const service = new PasswordVaultService({
      store,
      platform: 'win32',
      clipboard,
      scryptParams: FAST_TEST_SCRYPT
    })

    await service.initialize({
      masterPassword: 'DbVaultMaster#2026',
      confirmPassword: 'DbVaultMaster#2026'
    })

    // 1. 批量导入原子写入 + 失败回滚验证。
    const putItemsSpy = vi.spyOn(store, 'putItems').mockReturnValueOnce(false)
    expect(() =>
      service.batchCreateItems([
        {
          title: 'Failed Batch Item',
          category: 'database',
          username: 'u1',
          password: 'p1',
          connection: {
            engine: 'mysql',
            host: '10.0.1.1',
            port: '3306',
            database: 'd1',
            environment: 'prod',
            tls: false,
            extraParams: ''
          }
        }
      ])
    ).toThrow('保存密码条目失败')
    expect(service.listItems().total).toBe(0)
    putItemsSpy.mockRestore()

    const imported = service.batchCreateItems([
      {
        title: '订单主库',
        category: 'database',
        username: 'order_rw',
        password: 'DbSecret;2026',
        connection: {
          engine: 'mysql',
          host: '10.0.1.10',
          port: '3306',
          database: 'orders',
          environment: 'prod',
          tls: true,
          extraParams: ''
        }
      },
      {
        title: '会话缓存',
        category: 'middleware',
        username: '',
        password: 'Redis#Secret',
        connection: {
          engine: 'redis',
          host: '10.0.1.20',
          port: '6379',
          database: '2',
          environment: 'test',
          tls: true,
          extraParams: ''
        }
      }
    ])
    expect(imported).toHaveLength(2)

    // 2. 组合检索跨字段匹配所有关键词，仍不使用密码原文。
    expect(service.listItems({ environment: 'prod' }).items.map((i) => i.title)).toEqual([
      '订单主库'
    ])
    expect(service.listItems({ query: '生产' }).items.map((i) => i.title)).toEqual(['订单主库'])
    expect(service.listItems({ query: 'redis' }).items.map((i) => i.title)).toEqual(['会话缓存'])
    expect(
      service.listItems({ query: '测试  ReDiS  10.0.1.20' }).items.map((i) => i.title)
    ).toEqual(['会话缓存'])
    expect(service.listItems({ query: '生产 redis' }).items).toEqual([])
    expect(service.listItems({ query: '订单主库  DbSecret' }).items).toEqual([])
    expect(service.listItems({ query: 'DbSecret' }).items).toEqual([])

    // 3. 脱敏预览绝不含真实密码，copyConnection 复制真实完整配置并写审计日志。
    const dbItem = imported[0]
    const previews = service.getConnectionPreviews(dbItem.id)
    expect(previews.length).toBe(5)
    expect(JSON.stringify(previews)).not.toContain('DbSecret;2026')
    expect(previews.find((p) => p.format === 'java-yaml')?.code).toContain('••••••••')

    const copiedYaml = service.copyConnection(dbItem.id, 'java-yaml')
    expect(copiedYaml).toMatchObject({
      copied: true,
      autoClearSeconds: 30,
      formatLabel: 'Java YAML'
    })
    expect(writtenText).toContain('jdbc:mysql://10.0.1.10:3306/orders')
    expect(writtenText).toContain('DbSecret;2026')

    const copiedDotnet = service.copyConnection(dbItem.id, 'dotnet')
    expect(copiedDotnet.formatLabel).toBe('.NET 连接串')
    expect(writtenText).toContain('Pwd="DbSecret;2026"')

    const revealed = service.getItemSecret(dbItem.id)
    expect(revealed.connectionSnippets?.find((s) => s.format === 'java-yaml')?.code).toContain(
      'DbSecret;2026'
    )

    // 4. 更换主密码后重新解锁，connection 元数据完整保留。
    await service.changeMasterPassword({
      currentPassword: 'DbVaultMaster#2026',
      newPassword: 'DbVaultMaster#2027',
      confirmPassword: 'DbVaultMaster#2027'
    })
    await service.lock()
    await service.unlockWithPassword('DbVaultMaster#2027')
    expect(service.listItems({ category: 'database' }).items[0].connection).toMatchObject({
      engine: 'mysql',
      host: '10.0.1.10',
      database: 'orders',
      environment: 'prod',
      tls: true
    })

    service.cleanup()
  })

  it('retrieves file decryption password internally with audit entry and rejects locked or empty items', async () => {
    const store = createMemoryStore()
    const service = new PasswordVaultService({
      store,
      platform: 'win32',
      scryptParams: FAST_TEST_SCRYPT
    })

    await service.initialize({
      masterPassword: 'FileDecryptVault#2026',
      confirmPassword: 'FileDecryptVault#2026'
    })
    const withPwd = service.createItem({
      title: '文件加密：secret.json.cai-enc',
      password: '  VaultFileKey#2026!  ',
      category: 'api-key',
      tags: ['文件加密']
    })
    const withoutPwd = service.createItem({
      title: '无密码条目',
      username: 'alice',
      category: 'note'
    })

    expect(service.getItemPasswordForFileDecryption(withPwd.id)).toEqual({
      id: withPwd.id,
      title: '文件加密：secret.json.cai-enc',
      password: '  VaultFileKey#2026!  '
    })
    expect(service.getAuditLog()[0]).toMatchObject({
      action: 'file_decrypt_key_used',
      summary: '使用密码项解密文件：文件加密：secret.json.cai-enc'
    })
    expect(() => service.getItemPasswordForFileDecryption(withoutPwd.id)).toThrow(
      '所选密码项未保存密码'
    )

    await service.lock()
    expect(() => service.getItemPasswordForFileDecryption(withPwd.id)).toThrow()
    service.cleanup()
  })

  it('encrypts recent file records with vault DEK, deduplicates, enforces limit, cleans dangling item refs, and rotates with master password', async () => {
    let nowMs = 1_710_000_000_000
    const store = createMemoryStore()
    const service = new PasswordVaultService({
      store,
      platform: 'linux',
      now: () => ++nowMs,
      scryptParams: FAST_TEST_SCRYPT
    })

    await service.initialize({
      masterPassword: 'RecentFilesMaster#2026',
      confirmPassword: 'RecentFilesMaster#2026'
    })
    const linkedItem = service.createItem({
      title: '文件加密：prod.env.cai-enc',
      password: 'LinkedFilePassword#2026',
      category: 'api-key',
      tags: ['文件加密']
    })

    // 1. 记录新加密文件与解密文件，落盘密文中不得包含明文文件路径。
    const first = service.recordRecentEncryptedFile({
      filePath: '/secret/team-alpha/prod.env.cai-enc',
      lastMode: 'memory',
      lastAction: 'encrypt',
      lastVaultItemId: linkedItem.id
    })
    expect(first.name).toBe('prod.env.cai-enc')
    expect(first.lastVaultItemId).toBe(linkedItem.id)
    expect(store.itemsDoc?.encryptedRecentFiles).toBeDefined()
    expect(JSON.stringify(store.itemsDoc)).not.toContain('/secret/team-alpha/prod.env.cai-enc')

    // 同路径再次记录应复用 ID、更新方式并置顶。
    const updated = service.recordRecentEncryptedFile({
      filePath: '/secret/team-alpha/prod.env.cai-enc',
      lastMode: 'disk',
      lastAction: 'decrypt'
    })
    expect(updated.id).toBe(first.id)
    expect(updated.lastMode).toBe('disk')
    expect(updated.lastVaultItemId).toBe(linkedItem.id)
    expect(service.listRecentEncryptedFiles()).toHaveLength(1)

    // 2. 删除关联密码项后，最近文件记录中残留的 lastVaultItemId 应自动清空。
    service.deleteItem(linkedItem.id)
    expect(service.getRecentEncryptedFile(first.id)?.lastVaultItemId).toBeUndefined()

    // 3. 写入超过 10 条时自动裁剪为最近 10 条，并支持改密后重加密保留。
    for (let i = 1; i <= 11; i++) {
      service.recordRecentEncryptedFile({
        filePath: `/secret/batch/file-${i}.cai-enc`,
        lastMode: 'memory',
        lastAction: 'decrypt'
      })
    }
    const listBeforeRotate = service.listRecentEncryptedFiles()
    expect(listBeforeRotate).toHaveLength(10)
    expect(listBeforeRotate[0].name).toBe('file-11.cai-enc')
    expect(listBeforeRotate.some((r) => r.name === 'prod.env.cai-enc')).toBe(false)

    await service.changeMasterPassword({
      currentPassword: 'RecentFilesMaster#2026',
      newPassword: 'RecentFilesMaster#2027',
      confirmPassword: 'RecentFilesMaster#2027'
    })
    await service.lock()
    expect(() => service.listRecentEncryptedFiles()).toThrow()

    await service.unlockWithPassword('RecentFilesMaster#2027')
    expect(service.listRecentEncryptedFiles().map((r) => r.name)[0]).toBe('file-11.cai-enc')

    // 4. 支持单条移除与清空全部。
    const topId = service.listRecentEncryptedFiles()[0].id
    expect(service.removeRecentEncryptedFile(topId)).toBe(true)
    expect(service.listRecentEncryptedFiles()).toHaveLength(9)
    service.clearRecentEncryptedFiles()
    expect(service.listRecentEncryptedFiles()).toEqual([])
    service.cleanup()
  })
})
