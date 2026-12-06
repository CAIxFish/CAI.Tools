import crypto from 'node:crypto'
import {
  createKeyCheck,
  decryptVaultItem,
  encryptVaultItem,
  generateRandomPassword,
  generateTotpCode,
  generateVaultKey,
  sha256Hex,
  unwrapVaultKeyWithPassword,
  verifyKeyCheck,
  wrapVaultKeyWithPassword
} from './crypto'
import {
  createLmdbVaultStorageAdapter,
  DEFAULT_VAULT_SAFE_STORAGE,
  isSafeStorageSecure,
  type VaultSafeStorageAdapter,
  type VaultStorageAdapter
} from './store'
import {
  PasswordVaultError,
  type PasswordGeneratorOptions,
  type PersistedVaultConfig,
  type PersistedVaultItemRecord,
  type PersistedVaultItemsDoc,
  type VaultCategory,
  type VaultItem,
  type VaultItemPayload,
  type VaultItemSecret,
  type VaultItemSummary,
  type VaultSettings,
  type VaultStatus
} from './types'
import { createWindowsAuthProvider, type WindowsAuthProvider } from './windowsAuth'

const MAX_PASSWORD_ATTEMPTS_BEFORE_LOCKOUT = 5
const LOCKOUT_DURATIONS_MS = [5000, 15000, 30000, 60000]
const ALLOWED_AUTO_LOCK_MINUTES = new Set([0, 1, 5, 15, 30])
const ALLOWED_CLIPBOARD_CLEAR_SECONDS = new Set([0, 15, 30, 60])
const VALID_CATEGORIES = new Set<VaultCategory>(['login', 'api-key', 'card', 'note', 'other'])
const VALID_ITEM_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const RESET_CONFIRMATION_TEXT = '重置密码箱'

export const DEFAULT_VAULT_SETTINGS: VaultSettings = {
  autoLockMinutes: 5,
  lockOnHide: true,
  clipboardClearSeconds: 30,
  autoPromptWindowsUnlock: false
}

/**
 * 剪贴板敏感写入与按哈希清理适配器。
 */
export interface VaultClipboardAdapter {
  writeSensitiveText(text: string): boolean
  clearTextIfSha256Matches(expectedSha256: string): boolean
}

/**
 * 密码箱服务构造依赖项。
 */
export interface PasswordVaultServiceDeps {
  store?: VaultStorageAdapter
  safeStorage?: VaultSafeStorageAdapter
  windowsAuth?: WindowsAuthProvider
  clipboard?: VaultClipboardAdapter
  now?: () => number
}

/**
 * 初始化密码箱输入参数。
 */
export interface InitializeVaultInput {
  masterPassword: string
  confirmPassword: string
  enableWindowsAuth?: boolean
}

/**
 * 创建或更新密码条目输入参数。
 */
export interface UpsertVaultItemInput {
  title: string
  username?: string
  password?: string
  url?: string
  category?: VaultCategory
  tags?: string[]
  notes?: string
  totpSecret?: string
  favorite?: boolean
}

/**
 * 列表筛选条件。
 */
export interface VaultListQuery {
  query?: string
  category?: 'all' | 'favorites' | VaultCategory
}

/**
 * 密码箱核心服务：负责主密钥生命周期、加解密、Windows 认证解锁与安全剪贴板清理。
 */
export class PasswordVaultService {
  private storeOverride: VaultStorageAdapter | null
  private safeStorage: VaultSafeStorageAdapter
  private windowsAuth: WindowsAuthProvider
  private clipboard: VaultClipboardAdapter | null
  private readonly now: () => number

  private vaultKey: Buffer | null = null
  private itemsCache: Map<string, VaultItem> | null = null
  private autoLockTimer: ReturnType<typeof setTimeout> | null = null
  private clipboardClearTimer: ReturnType<typeof setTimeout> | null = null
  private pendingClipboardSha256: string | null = null
  private failedAttempts = 0
  private lockedUntil = 0
  private stateRevision = 0
  private readonly lockedListeners = new Set<() => void>()
  private readonly hiddenViewListeners = new Set<(viewId?: number) => void>()

  /**
   * 构造密码箱服务实例。
   * @param deps 可选的存储、安全加密、Windows 认证与剪贴板依赖，未传入时使用默认宿主实现。
   * @returns PasswordVaultService 实例。
   */
  constructor(deps: PasswordVaultServiceDeps = {}) {
    this.storeOverride = deps.store ?? null
    this.safeStorage = deps.safeStorage ?? DEFAULT_VAULT_SAFE_STORAGE
    this.windowsAuth = deps.windowsAuth ?? createWindowsAuthProvider()
    this.clipboard = deps.clipboard ?? null
    this.now = deps.now ?? (() => Date.now())
  }

  /**
   * 注入宿主剪贴板适配器（供主进程初始化阶段装配，避免核心模块循环依赖）。
   * @param clipboard 敏感剪贴板适配器实例。
   * @returns 无返回值。
   */
  public setClipboardAdapter(clipboard: VaultClipboardAdapter): void {
    this.clipboard = clipboard
  }

  /**
   * 注册密码箱锁定事件监听器。
   * @param listener 锁定时执行的回调函数。
   * @returns 用于取消订阅的清理函数。
   */
  public onLocked(listener: () => void): () => void {
    this.lockedListeners.add(listener)
    return () => {
      this.lockedListeners.delete(listener)
    }
  }

  /**
   * 监听密码箱视图离开前台，独立于自动锁定设置。
   * @param listener 视图离开前台时执行的回调。
   * @returns 用于取消订阅的清理函数。
   */
  public onViewHidden(listener: (viewId?: number) => void): () => void {
    this.hiddenViewListeners.add(listener)
    return () => {
      this.hiddenViewListeners.delete(listener)
    }
  }

  /**
   * 判断密码箱当前是否已解锁且主密钥有效。
   * @returns 已解锁返回 true，否则返回 false。
   */
  public isUnlocked(): boolean {
    return this.vaultKey !== null && this.itemsCache !== null
  }

  /**
   * 获取当前密码箱状态（不返回任何密钥或条目明文）。
   * @returns 密码箱初始化、锁定及 Windows 认证状态快照。
   */
  public async getStatus(): Promise<VaultStatus> {
    const availability = await this.windowsAuth.checkAvailability()
    const config = this.getStore().getConfig()
    const itemsDoc = this.getStore().getItems()
    const secureStorageReady = isSafeStorageSecure(this.safeStorage)
    const windowsAvailable = availability.available && secureStorageReady
    const settings = this.normalizeSettings(config?.settings)
    const nowMs = this.now()

    const status: VaultStatus = {
      initialized: !!config,
      unlocked: this.isUnlocked(),
      itemCount: Array.isArray(itemsDoc?.items) ? itemsDoc.items.length : 0,
      windowsAuth: {
        supported: availability.supported,
        available: windowsAvailable,
        method: windowsAvailable ? availability.method : 'none',
        enabled: !!(config?.windowsUnlockEnabled && config.windowsSlot),
        autoPrompt: settings.autoPromptWindowsUnlock,
        ...(availability.reason
          ? { reason: availability.reason }
          : !secureStorageReady && availability.supported
            ? { reason: '当前系统安全密钥存储不可用' }
            : {})
      },
      settings
    }

    if (this.lockedUntil > nowMs) {
      status.lockout = {
        lockedUntil: this.lockedUntil,
        remainingSeconds: Math.ceil((this.lockedUntil - nowMs) / 1000)
      }
    }

    return status
  }

  /**
   * 初始化密码箱：设置主密码、生成主密钥并按需绑定 Windows 认证密钥槽。
   * @param input 初始化参数（主密码、确认密码、是否启用 Windows 认证）。
   * @returns 初始化完成后的密码箱状态快照。
   * @throws 当密码箱已初始化、密码不符合要求或持久化失败时抛错。
   */
  public async initialize(input: InitializeVaultInput): Promise<VaultStatus> {
    const store = this.getStore()
    if (store.getConfig()) {
      throw new PasswordVaultError('密码箱已完成初始化，请直接解锁', 'ALREADY_INITIALIZED')
    }

    const masterPassword = this.validateMasterPassword(input?.masterPassword)
    if (masterPassword !== input?.confirmPassword) {
      throw new PasswordVaultError('两次输入的主密码不一致')
    }

    const revision = this.stateRevision
    const nowMs = this.now()
    const vaultKey = generateVaultKey()
    let keptInMemory = false

    try {
      const passwordSlot = await wrapVaultKeyWithPassword(vaultKey, masterPassword)
      const keyCheck = createKeyCheck(vaultKey)

      let windowsSlot: string | undefined
      let windowsUnlockEnabled = false
      if (input.enableWindowsAuth === true) {
        const availability = await this.windowsAuth.checkAvailability()
        if (availability.available && isSafeStorageSecure(this.safeStorage)) {
          windowsSlot = this.safeStorage
            .encryptString(vaultKey.toString('base64'))
            .toString('base64')
          windowsUnlockEnabled = true
        }
      }

      const config: PersistedVaultConfig = {
        version: 1,
        createdAt: nowMs,
        updatedAt: nowMs,
        keyCheck,
        passwordSlot,
        ...(windowsSlot ? { windowsSlot } : {}),
        windowsUnlockEnabled,
        settings: { ...DEFAULT_VAULT_SETTINGS }
      }
      const emptyItems: PersistedVaultItemsDoc = {
        version: 1,
        items: []
      }

      // 锁定或另一份初始化结果生效后，禁止旧请求发布密钥槽。
      this.requireCurrentState(revision)
      if (!store.putConfig(config) || !store.putItems(emptyItems)) {
        throw new PasswordVaultError('保存密码箱配置失败，请重试')
      }

      // 初始化后直接进入已解锁会话，避免用户刚创建就重复输入主密码。
      this.activateUnlockedSession(vaultKey, new Map())
      keptInMemory = true
      return this.getStatus()
    } finally {
      if (!keptInMemory) {
        vaultKey.fill(0)
      }
    }
  }

  /**
   * 使用主密码验证并解锁密码箱。
   * @param masterPassword 用户输入的主密码。
   * @returns 解锁后的密码箱状态快照。
   * @throws 当未初始化、处于错误退避期或主密码错误时抛错。
   */
  public async unlockWithPassword(masterPassword: string): Promise<VaultStatus> {
    const config = this.requireConfig()
    const revision = this.stateRevision
    const nowMs = this.now()
    if (this.lockedUntil > nowMs) {
      const waitSeconds = Math.ceil((this.lockedUntil - nowMs) / 1000)
      throw new PasswordVaultError(`密码尝试次数过多，请 ${waitSeconds} 秒后再试`, 'LOCKED_OUT')
    }

    if (typeof masterPassword !== 'string' || !masterPassword) {
      throw new PasswordVaultError('请输入主密码')
    }

    let vaultKey: Buffer
    try {
      vaultKey = await unwrapVaultKeyWithPassword(config.passwordSlot, masterPassword)
    } catch (error) {
      this.requireCurrentState(revision)
      this.recordFailedPasswordAttempt()
      throw error
    }

    try {
      // 主密码派生结束时确认会话仍允许解锁，再接管临时密钥。
      this.requireCurrentState(revision)
      if (!verifyKeyCheck(vaultKey, config.keyCheck)) {
        this.recordFailedPasswordAttempt()
        throw new PasswordVaultError('主密码错误', 'WRONG_PASSWORD')
      }
      const items = this.decryptStoredItems(vaultKey)
      this.failedAttempts = 0
      this.lockedUntil = 0
      this.activateUnlockedSession(vaultKey, items)
      return this.getStatus()
    } catch (error) {
      vaultKey.fill(0)
      throw error
    }
  }

  /**
   * 通过 Windows Hello 或当前 Windows 账户凭据验证后解锁密码箱。
   * @returns 解锁成功后的状态与实际认证方式。
   * @throws 当未开启 Windows 解锁、用户取消、系统验证未通过或 DPAPI 密钥槽不可用时抛错。
   */
  public async unlockWithWindowsAuth(): Promise<{
    status: VaultStatus
    method: 'windows-hello' | 'windows-credential'
  }> {
    const config = this.requireConfig()
    const revision = this.stateRevision
    if (!config.windowsUnlockEnabled || !config.windowsSlot) {
      throw new PasswordVaultError(
        '尚未启用 Windows 认证解锁，请使用主密码解锁',
        'WINDOWS_AUTH_DISABLED'
      )
    }

    if (!isSafeStorageSecure(this.safeStorage)) {
      throw new PasswordVaultError(
        '当前系统安全密钥存储不可用，请使用主密码解锁',
        'SAFE_STORAGE_UNAVAILABLE'
      )
    }

    const availability = await this.windowsAuth.checkAvailability()
    this.requireCurrentState(revision)
    if (!availability.available) {
      throw new PasswordVaultError(
        availability.reason || '当前设备不可用 Windows 认证，请使用主密码解锁',
        'WINDOWS_AUTH_UNAVAILABLE'
      )
    }

    // 关键安全边界：必须先完成操作系统身份确认，未验证通过绝不调用 DPAPI 解密密钥槽。
    const verification = await this.windowsAuth.requestVerification(
      '验证你的 Windows 身份以解锁 CAI 密码箱'
    )
    this.requireCurrentState(revision)
    if (verification.status === 'canceled') {
      throw new PasswordVaultError(verification.message, 'WINDOWS_AUTH_CANCELED')
    }
    if (verification.status !== 'verified') {
      throw new PasswordVaultError(verification.message, 'WINDOWS_AUTH_FAILED')
    }

    let vaultKey: Buffer
    try {
      const decryptedBase64 = this.safeStorage.decryptString(
        Buffer.from(config.windowsSlot, 'base64')
      )
      vaultKey = Buffer.from(decryptedBase64, 'base64')
    } catch {
      throw new PasswordVaultError(
        'Windows 密钥槽无法解密，请改用主密码解锁后重新开启',
        'WINDOWS_SLOT_INVALID'
      )
    }

    if (vaultKey.length !== 32 || !verifyKeyCheck(vaultKey, config.keyCheck)) {
      vaultKey.fill(0)
      throw new PasswordVaultError(
        'Windows 密钥槽校验失败，请改用主密码解锁',
        'WINDOWS_SLOT_INVALID'
      )
    }

    try {
      const items = this.decryptStoredItems(vaultKey)
      this.failedAttempts = 0
      this.lockedUntil = 0
      this.activateUnlockedSession(vaultKey, items)
    } catch (error) {
      vaultKey.fill(0)
      throw error
    }
    return { status: await this.getStatus(), method: verification.method }
  }

  /**
   * 立即锁定密码箱，擦除内存中的主密钥与明文缓存并通知已授权页面。
   * @returns 锁定后的状态快照。
   */
  public async lock(): Promise<VaultStatus> {
    this.lockSession()
    return this.getStatus()
  }

  /**
   * 同步撤销会话及尚未提交的解锁、改密和设置操作。
   * @returns 无返回值。
   */
  public lockSession(): void {
    // 即使尚未解锁，迟到的认证也必须失效。
    this.stateRevision++
    this.clearAutoLockTimer()
    if (this.vaultKey) {
      this.vaultKey.fill(0)
      this.vaultKey = null
    }
    if (this.itemsCache) {
      this.itemsCache.clear()
      this.itemsCache = null
    }
    for (const listener of this.lockedListeners) {
      try {
        listener()
      } catch {
        // 忽略单个视图通知失败，保证锁定流程完整执行。
      }
    }
  }

  /**
   * 查询已解锁密码箱中的条目摘要列表（搜索不匹配密码原文）。
   * @param query 关键词与分类筛选参数。
   * @returns 排序后的摘要列表、各分类计数及总数。
   * @throws 当密码箱处于锁定状态时抛错。
   */
  public listItems(query: VaultListQuery = {}): {
    items: VaultItemSummary[]
    counts: Record<'all' | 'favorites' | VaultCategory, number>
    total: number
  } {
    const cache = this.requireUnlockedCache()
    this.touchActivity()

    const allItems = Array.from(cache.values())
    const counts: Record<'all' | 'favorites' | VaultCategory, number> = {
      all: allItems.length,
      favorites: 0,
      login: 0,
      'api-key': 0,
      card: 0,
      note: 0,
      other: 0
    }

    for (const item of allItems) {
      if (item.favorite) counts.favorites++
      counts[item.category]++
    }

    const keyword = typeof query.query === 'string' ? query.query.trim().toLowerCase() : ''
    const category = query.category ?? 'all'

    const filtered = allItems
      .filter((item) => {
        if (category === 'favorites' && !item.favorite) return false
        if (category !== 'all' && category !== 'favorites' && item.category !== category)
          return false
        if (!keyword) return true

        // 仅检索业务元数据，避免在搜索匹配过程中暴露或间接探测明文密码。
        const haystack = [item.title, item.username, item.url, item.notes, ...item.tags]
          .join('\n')
          .toLowerCase()
        return haystack.includes(keyword)
      })
      .sort((a, b) => {
        if (a.favorite !== b.favorite) return a.favorite ? -1 : 1
        return b.updatedAt - a.updatedAt
      })
      .map((item) => this.toItemSummary(item))

    return {
      items: filtered,
      counts,
      total: allItems.length
    }
  }

  /**
   * 按条目 ID 读取单个条目的敏感详情（密码、备注及实时 TOTP 验证码）。
   * @param id 条目唯一标识。
   * @returns 敏感详情对象。
   * @throws 当密码箱已锁定、ID 非法或条目不存在时抛错。
   */
  public getItemSecret(id: string): VaultItemSecret {
    const cache = this.requireUnlockedCache()
    const item = this.requireItem(cache, id)
    this.touchActivity()

    return {
      id: item.id,
      password: item.password,
      notes: item.notes,
      totpSecret: item.totpSecret,
      totp: generateTotpCode(item.totpSecret, this.now())
    }
  }

  /**
   * 为页面自动刷新验证码，保留原有的空闲锁定期限。
   * @param id 条目唯一标识。
   * @returns 当前验证码及其有效期，不含密码和种子。
   * @throws 密码箱已锁定或条目不存在时抛错。
   */
  public getItemTotp(id: string): VaultItemSecret['totp'] {
    const item = this.requireItem(this.requireUnlockedCache(), id)
    return generateTotpCode(item.totpSecret, this.now())
  }

  /**
   * 新建密码条目并立即使用 AES-256-GCM 加密写入设备数据库。
   * @param input 条目字段输入。
   * @returns 新建条目的摘要信息。
   * @throws 当密码箱已锁定、字段不合法或持久化失败时抛错。
   */
  public createItem(input: UpsertVaultItemInput): VaultItemSummary {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const payload = this.validateItemInput(input)
    const nowMs = this.now()
    const item: VaultItem = {
      id: crypto.randomUUID(),
      createdAt: nowMs,
      updatedAt: nowMs,
      ...payload
    }

    cache.set(item.id, item)
    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      cache.delete(item.id)
      throw error
    }

    this.touchActivity()
    return this.toItemSummary(item)
  }

  /**
   * 更新已有密码条目并重新加密持久化。
   * @param id 条目唯一标识。
   * @param input 更新后的条目字段。
   * @returns 更新后的条目摘要信息。
   * @throws 当密码箱已锁定、条目不存在、字段非法或持久化失败时抛错。
   */
  public updateItem(id: string, input: UpsertVaultItemInput): VaultItemSummary {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const existing = this.requireItem(cache, id)
    const payload = this.validateItemInput(input)
    const updated: VaultItem = {
      ...existing,
      ...payload,
      updatedAt: this.now()
    }

    cache.set(id, updated)
    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      cache.set(id, existing)
      throw error
    }

    this.touchActivity()
    return this.toItemSummary(updated)
  }

  /**
   * 删除指定密码条目。
   * @param id 待删除条目 ID。
   * @returns 删除成功返回 true。
   * @throws 当密码箱已锁定、条目不存在或持久化失败时抛错。
   */
  public deleteItem(id: string): boolean {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const existing = this.requireItem(cache, id)

    cache.delete(id)
    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      cache.set(id, existing)
      throw error
    }

    this.touchActivity()
    return true
  }

  /**
   * 切换密码条目的收藏状态。
   * @param id 条目唯一标识。
   * @param favorite 目标收藏状态；省略时按当前状态取反。
   * @returns 更新后的条目摘要。
   * @throws 当密码箱已锁定、条目不存在或持久化失败时抛错。
   */
  public toggleFavorite(id: string, favorite?: boolean): VaultItemSummary {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const existing = this.requireItem(cache, id)
    const nextFavorite = typeof favorite === 'boolean' ? favorite : !existing.favorite
    const updated: VaultItem = {
      ...existing,
      favorite: nextFavorite,
      updatedAt: this.now()
    }

    cache.set(id, updated)
    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      cache.set(id, existing)
      throw error
    }

    this.touchActivity()
    return this.toItemSummary(updated)
  }

  /**
   * 将指定条目的用户名、密码、网址或 TOTP 验证码复制到系统剪贴板，并在需要时定时清理。
   * @param id 条目唯一标识。
   * @param field 待复制的字段名称。
   * @returns 复制结果及敏感内容自动清理秒数（0 表示不自动清理）。
   * @throws 当密码箱已锁定、字段为空、TOTP 无效或写入剪贴板失败时抛错。
   */
  public copyField(
    id: string,
    field: 'username' | 'password' | 'url' | 'totp'
  ): { copied: true; autoClearSeconds: number } {
    const cache = this.requireUnlockedCache()
    const item = this.requireItem(cache, id)
    const config = this.requireConfig()
    const settings = this.normalizeSettings(config.settings)
    this.touchActivity()

    let value = ''
    let sensitive = false

    switch (field) {
      case 'username':
        value = item.username
        break
      case 'url':
        value = item.url
        break
      case 'password':
        value = item.password
        sensitive = true
        break
      case 'totp': {
        const totp = generateTotpCode(item.totpSecret, this.now())
        if (!totp) {
          throw new PasswordVaultError('当前条目未配置有效的双重验证密钥')
        }
        value = totp.code
        sensitive = true
        break
      }
      default:
        throw new PasswordVaultError('不支持复制该字段')
    }

    if (!value) {
      throw new PasswordVaultError('该字段为空，无需复制')
    }

    return this.writeCopiedText(value, sensitive, settings.clipboardClearSeconds)
  }

  /**
   * 保护从详情或编辑表单中直接选中的文本。
   * @param value 用户选中的文本。
   * @returns 复制结果与自动清理延时。
   * @throws 密码箱已锁定、文本无效或剪贴板写入失败时抛错。
   */
  public copySelection(value: unknown): { copied: true; autoClearSeconds: number } {
    this.requireUnlockedCache()
    if (typeof value !== 'string' || !value || value.length > 16_384) {
      throw new PasswordVaultError('选中的文本为空或过长')
    }
    this.touchActivity()
    const settings = this.normalizeSettings(this.requireConfig().settings)
    return this.writeCopiedText(value, true, settings.clipboardClearSeconds)
  }

  /**
   * 使用保护适配器写入剪贴板，并按敏感程度登记清理。
   * @param value 待写入的文本。
   * @param sensitive 是否需要在超时、退出或重置时清理。
   * @param clearSeconds 自动清理延时，0 表示只在退出或重置时清理。
   * @returns 复制结果与自动清理延时。
   * @throws 剪贴板写入失败时抛错。
   */
  private writeCopiedText(
    value: string,
    sensitive: boolean,
    clearSeconds: number
  ): { copied: true; autoClearSeconds: number } {
    const clipboard = this.requireClipboard()
    if (!clipboard.writeSensitiveText(value)) {
      throw new PasswordVaultError('写入剪贴板失败')
    }

    // 新复制内容替代之前的清理记录。即使关闭定时清理，退出和重置仍回收敏感内容。
    this.clearClipboardTimer()
    if (sensitive) {
      this.scheduleClipboardAutoClear(value, clearSeconds)
    }

    return { copied: true, autoClearSeconds: sensitive ? clearSeconds : 0 }
  }

  /**
   * 生成符合复杂度策略的随机密码。
   * @param options 密码长度与字符集配置。
   * @returns 生成的随机密码文本。
   */
  public generatePassword(options: Partial<PasswordGeneratorOptions> = {}): string {
    const normalized: PasswordGeneratorOptions = {
      length: typeof options.length === 'number' ? options.length : 16,
      uppercase: options.uppercase !== false,
      lowercase: options.lowercase !== false,
      numbers: options.numbers !== false,
      symbols: options.symbols !== false,
      excludeAmbiguous: options.excludeAmbiguous === true
    }
    if (this.isUnlocked()) {
      this.touchActivity()
    }
    return generateRandomPassword(normalized)
  }

  /**
   * 在已解锁状态下修改主密码，仅重包主密码密钥槽而不重加密条目或破坏 Windows 密钥槽。
   * @param input 原密码、新密码及确认新密码。
   * @returns 更新后的密码箱状态快照。
   * @throws 当密码箱已锁定、原密码错误或新密码不符合规范时抛错。
   */
  public async changeMasterPassword(input: {
    currentPassword: string
    newPassword: string
    confirmPassword: string
  }): Promise<VaultStatus> {
    const vaultKey = this.requireUnlockedKey()
    const config = this.requireConfig()
    const revision = this.stateRevision

    if (typeof input?.currentPassword !== 'string' || !input.currentPassword) {
      throw new PasswordVaultError('请输入当前主密码')
    }

    // 验证原主密码与当前会话密钥一致，防止会话在未离开时被静默篡改。
    const verifiedKey = await unwrapVaultKeyWithPassword(config.passwordSlot, input.currentPassword)
    const keysMatch = verifiedKey.equals(vaultKey)
    verifiedKey.fill(0)
    this.requireCurrentState(revision)
    if (!keysMatch) {
      throw new PasswordVaultError('当前主密码错误', 'WRONG_PASSWORD')
    }

    const newPassword = this.validateMasterPassword(input.newPassword)
    if (newPassword !== input.confirmPassword) {
      throw new PasswordVaultError('两次输入的新主密码不一致')
    }

    const nextSlot = await wrapVaultKeyWithPassword(vaultKey, newPassword)
    // 锁定会擦除原密钥。派生完成后校验状态，确保不会把空密钥槽写回设备库。
    this.requireCurrentState(revision)
    const nextConfig: PersistedVaultConfig = {
      ...config,
      updatedAt: this.now(),
      passwordSlot: nextSlot
    }

    if (!this.getStore().putConfig(nextConfig)) {
      throw new PasswordVaultError('保存新主密码失败，请重试')
    }

    this.stateRevision++
    this.touchActivity()
    return this.getStatus()
  }

  /**
   * 更新密码箱锁定、剪贴板自动清理及 Windows 认证解锁设置。
   * @param patch 需要修改的配置字段。
   * @returns 更新后的密码箱状态快照。
   * @throws 当密码箱已锁定、参数非法或开启 Windows 解锁条件不足时抛错。
   */
  public async updateSettings(patch: {
    autoLockMinutes?: number
    lockOnHide?: boolean
    clipboardClearSeconds?: number
    windowsUnlockEnabled?: boolean
    autoPromptWindowsUnlock?: boolean
  }): Promise<VaultStatus> {
    const vaultKey = this.requireUnlockedKey()
    const config = this.requireConfig()
    const revision = this.stateRevision
    const currentSettings = this.normalizeSettings(config.settings)
    const nextSettings: VaultSettings = { ...currentSettings }

    if (patch.autoLockMinutes !== undefined) {
      if (!ALLOWED_AUTO_LOCK_MINUTES.has(patch.autoLockMinutes)) {
        throw new PasswordVaultError('自动锁定时间选项无效')
      }
      nextSettings.autoLockMinutes = patch.autoLockMinutes
    }

    if (patch.lockOnHide !== undefined) {
      if (typeof patch.lockOnHide !== 'boolean') {
        throw new PasswordVaultError('关闭插件时锁定设置无效')
      }
      nextSettings.lockOnHide = patch.lockOnHide
    }

    if (patch.clipboardClearSeconds !== undefined) {
      if (!ALLOWED_CLIPBOARD_CLEAR_SECONDS.has(patch.clipboardClearSeconds)) {
        throw new PasswordVaultError('剪贴板清理时间选项无效')
      }
      nextSettings.clipboardClearSeconds = patch.clipboardClearSeconds
    }

    let nextWindowsEnabled = config.windowsUnlockEnabled
    let nextWindowsSlot = config.windowsSlot

    if (patch.windowsUnlockEnabled !== undefined) {
      if (typeof patch.windowsUnlockEnabled !== 'boolean') {
        throw new PasswordVaultError('Windows 认证开关无效')
      }
      if (patch.windowsUnlockEnabled && (!nextWindowsEnabled || !nextWindowsSlot)) {
        const availability = await this.windowsAuth.checkAvailability()
        this.requireCurrentState(revision)
        if (!availability.available || !isSafeStorageSecure(this.safeStorage)) {
          throw new PasswordVaultError(
            availability.reason || '当前设备暂不支持安全的 Windows 认证解锁'
          )
        }
        nextWindowsSlot = this.safeStorage
          .encryptString(vaultKey.toString('base64'))
          .toString('base64')
        nextWindowsEnabled = true
      } else if (!patch.windowsUnlockEnabled) {
        nextWindowsSlot = undefined
        nextWindowsEnabled = false
        nextSettings.autoPromptWindowsUnlock = false
      }
    }

    if (patch.autoPromptWindowsUnlock !== undefined) {
      if (typeof patch.autoPromptWindowsUnlock !== 'boolean') {
        throw new PasswordVaultError('自动唤起 Windows 认证选项无效')
      }
      nextSettings.autoPromptWindowsUnlock = nextWindowsEnabled
        ? patch.autoPromptWindowsUnlock
        : false
    }

    const nextConfig: PersistedVaultConfig = {
      version: 1,
      createdAt: config.createdAt,
      updatedAt: this.now(),
      keyCheck: config.keyCheck,
      passwordSlot: config.passwordSlot,
      ...(nextWindowsSlot ? { windowsSlot: nextWindowsSlot } : {}),
      windowsUnlockEnabled: nextWindowsEnabled,
      settings: nextSettings
    }

    if (!this.getStore().putConfig(nextConfig)) {
      throw new PasswordVaultError('保存密码箱设置失败，请重试')
    }

    this.stateRevision++
    this.resetAutoLockTimer(nextSettings.autoLockMinutes)
    return this.getStatus()
  }

  /**
   * 销毁密码箱全部本地配置与加密条目，仅在输入精确确认词后执行。
   * @param confirmText 用户输入的确认词，必须为“重置密码箱”。
   * @returns 重置后的未初始化状态快照。
   * @throws 当确认词不匹配或清理存储失败时抛错。
   */
  public async resetVault(confirmText: string): Promise<VaultStatus> {
    if (confirmText !== RESET_CONFIRMATION_TEXT) {
      throw new PasswordVaultError(`请输入“${RESET_CONFIRMATION_TEXT}”以确认清空全部密码箱数据`)
    }

    // 持久化删除前同步撤销当前及在途会话，防止旧操作与重置交错写入。
    this.lockSession()
    this.clearSensitiveClipboard()
    this.failedAttempts = 0
    this.lockedUntil = 0

    const store = this.getStore()
    if (!store.removeItems() || !store.removeConfig()) {
      throw new PasswordVaultError('清空密码箱数据失败，请重试')
    }

    return this.getStatus()
  }

  /**
   * 撤销离开当前宿主窗口的视图请求。
   * @param viewId 离开视图的 WebContents ID，未指定时通知全部密码箱视图。
   * @returns 无返回值。
   */
  public notifyViewHidden(viewId?: number): void {
    // 即使继续保持解锁，离开当前窗口的视图也不能沿用在途导入请求。
    for (const listener of this.hiddenViewListeners) {
      try {
        listener(viewId)
      } catch {
        // 视图可能正在销毁，其他监听和宿主流程仍应继续。
      }
    }
  }

  /**
   * 撤销离开前台的视图请求，并按配置自动锁定密码箱。
   * @param viewId 隐藏视图的 WebContents ID，未指定时通知全部密码箱视图。
   * @returns 无返回值。
   */
  public handlePluginHidden(viewId?: number): void {
    this.notifyViewHidden(viewId)
    const config = this.getStore().getConfig()
    if (this.normalizeSettings(config?.settings).lockOnHide) {
      this.lockSession()
    }
  }

  /**
   * 清理服务持有的所有密钥内存与定时器，在应用退出时调用。
   * @returns 无返回值。
   */
  public cleanup(): void {
    this.lockSession()
    this.clearSensitiveClipboard()
  }

  /**
   * 解析存储适配器实例（未通过构造函数注入时惰性创建设备 LMDB 适配器）。
   * @returns VaultStorageAdapter 实例。
   */
  private getStore(): VaultStorageAdapter {
    if (!this.storeOverride) {
      this.storeOverride = createLmdbVaultStorageAdapter()
    }
    return this.storeOverride
  }

  /**
   * 解析剪贴板适配器实例。
   * @returns VaultClipboardAdapter 实例。
   * @throws 宿主未完成剪贴板适配器装配时抛错。
   */
  private requireClipboard(): VaultClipboardAdapter {
    if (!this.clipboard) {
      throw new PasswordVaultError('剪贴板服务尚未就绪')
    }
    return this.clipboard
  }

  /**
   * 读取并校验密码箱已初始化配置。
   * @returns 已存在的密码箱配置文档。
   * @throws 密码箱尚未初始化时抛错。
   */
  private requireConfig(): PersistedVaultConfig {
    const config = this.getStore().getConfig()
    if (!config) {
      throw new PasswordVaultError('密码箱尚未初始化', 'NOT_INITIALIZED')
    }
    return config
  }

  /**
   * 校验密码箱处于已解锁状态并返回内存中的主密钥。
   * @returns 32 字节主密钥缓冲区。
   * @throws 密码箱处于锁定状态时抛错。
   */
  private requireUnlockedKey(): Buffer {
    if (!this.vaultKey) {
      throw new PasswordVaultError('密码箱已锁定，请先解锁', 'VAULT_LOCKED')
    }
    return this.vaultKey
  }

  /**
   * 校验密码箱处于已解锁状态并返回内存中的明文条目缓存。
   * @returns 条目 Map 缓存。
   * @throws 密码箱处于锁定状态时抛错。
   */
  private requireUnlockedCache(): Map<string, VaultItem> {
    if (!this.itemsCache) {
      throw new PasswordVaultError('密码箱已锁定，请先解锁', 'VAULT_LOCKED')
    }
    return this.itemsCache
  }

  /**
   * 校验条目 ID 合法性并从缓存读取目标条目。
   * @param cache 已解锁的条目缓存。
   * @param id 条目 ID。
   * @returns 匹配的完整条目。
   * @throws ID 格式非法或条目不存在时抛错。
   */
  private requireItem(cache: Map<string, VaultItem>, id: string): VaultItem {
    if (typeof id !== 'string' || !VALID_ITEM_ID_PATTERN.test(id)) {
      throw new PasswordVaultError('密码条目编号无效')
    }
    const item = cache.get(id)
    if (!item) {
      throw new PasswordVaultError('找不到指定的密码条目')
    }
    return item
  }

  /**
   * 校验主密码长度与基础格式。
   * @param value 待校验的主密码字符串。
   * @returns 合法的主密码原文。
   * @throws 主密码为空、过短或超长时抛错。
   */
  private validateMasterPassword(value: unknown): string {
    if (typeof value !== 'string' || value.length < 6) {
      throw new PasswordVaultError('主密码至少需要 6 个字符')
    }
    if (value.length > 256) {
      throw new PasswordVaultError('主密码长度不能超过 256 个字符')
    }
    return value
  }

  /**
   * 校验并归一化新建/编辑密码条目输入。
   * @param input 调用方传入的条目字段。
   * @returns 规范化后的条目载荷。
   * @throws 标题缺失或字段类型、长度非法时抛错。
   */
  private validateItemInput(input: UpsertVaultItemInput): VaultItemPayload {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new PasswordVaultError('密码条目参数无效')
    }

    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (!title || title.length > 120) {
      throw new PasswordVaultError('条目名称需为 1 到 120 个字符')
    }

    const category: VaultCategory =
      input.category && VALID_CATEGORIES.has(input.category) ? input.category : 'login'
    const username = typeof input.username === 'string' ? input.username.trim().slice(0, 320) : ''
    const password = typeof input.password === 'string' ? input.password.slice(0, 2048) : ''
    const url = typeof input.url === 'string' ? input.url.trim().slice(0, 1024) : ''
    const notes = typeof input.notes === 'string' ? input.notes.slice(0, 8192) : ''
    const totpSecret =
      typeof input.totpSecret === 'string' ? input.totpSecret.trim().slice(0, 256) : ''
    if (totpSecret && !generateTotpCode(totpSecret, this.now())) {
      throw new PasswordVaultError('双重验证密钥格式无效，请输入合法的 Base32 密钥')
    }

    const tags = Array.isArray(input.tags)
      ? Array.from(
          new Set(
            input.tags
              .filter((tag): tag is string => typeof tag === 'string')
              .map((tag) => tag.trim())
              .filter(Boolean)
              .slice(0, 12)
          )
        )
      : []

    return {
      title,
      username,
      password,
      url,
      category,
      tags,
      notes,
      totpSecret,
      favorite: input.favorite === true
    }
  }

  /**
   * 归一化设置文档，缺失字段回落到安全默认值。
   * @param settings 持久化配置中的设置片段。
   * @returns 完整合法的设置对象。
   */
  private normalizeSettings(settings?: Partial<VaultSettings>): VaultSettings {
    return {
      autoLockMinutes:
        typeof settings?.autoLockMinutes === 'number' &&
        ALLOWED_AUTO_LOCK_MINUTES.has(settings.autoLockMinutes)
          ? settings.autoLockMinutes
          : DEFAULT_VAULT_SETTINGS.autoLockMinutes,
      lockOnHide:
        typeof settings?.lockOnHide === 'boolean'
          ? settings.lockOnHide
          : DEFAULT_VAULT_SETTINGS.lockOnHide,
      clipboardClearSeconds:
        typeof settings?.clipboardClearSeconds === 'number' &&
        ALLOWED_CLIPBOARD_CLEAR_SECONDS.has(settings.clipboardClearSeconds)
          ? settings.clipboardClearSeconds
          : DEFAULT_VAULT_SETTINGS.clipboardClearSeconds,
      autoPromptWindowsUnlock:
        typeof settings?.autoPromptWindowsUnlock === 'boolean'
          ? settings.autoPromptWindowsUnlock
          : DEFAULT_VAULT_SETTINGS.autoPromptWindowsUnlock
    }
  }

  /**
   * 使用当前主密钥解密数据库中的全部加密条目到内存缓存。
   * @param vaultKey 已通过校验的 32 字节主密钥。
   * @returns 按条目 ID 索引的明文条目 Map。
   */
  private decryptStoredItems(vaultKey: Buffer): Map<string, VaultItem> {
    const doc = this.getStore().getItems()
    const cache = new Map<string, VaultItem>()
    const records = Array.isArray(doc?.items) ? doc.items : []

    for (const record of records) {
      const payload = decryptVaultItem(vaultKey, record.id, record.encrypted)
      cache.set(record.id, {
        id: record.id,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        ...payload
      })
    }
    return cache
  }

  /**
   * 将内存中的条目全量加密并写入设备数据库。
   * @param vaultKey 32 字节密码箱主密钥。
   * @param cache 当前条目缓存。
   * @returns 无返回值。
   * @throws 数据库写入失败时抛错。
   */
  private persistItemsCache(vaultKey: Buffer, cache: Map<string, VaultItem>): void {
    const items: PersistedVaultItemRecord[] = Array.from(cache.values()).map((item) => {
      const { id, createdAt, updatedAt, ...payload } = item
      return {
        id,
        createdAt,
        updatedAt,
        encrypted: encryptVaultItem(vaultKey, id, payload)
      }
    })

    if (!this.getStore().putItems({ version: 1, items })) {
      throw new PasswordVaultError('保存密码条目失败，请重试')
    }
  }

  /**
   * 将完整条目映射为不含明文密码和密钥的安全摘要。
   * @param item 内存中的完整条目。
   * @returns 条目摘要对象。
   */
  private toItemSummary(item: VaultItem): VaultItemSummary {
    return {
      id: item.id,
      title: item.title,
      username: item.username,
      url: item.url,
      category: item.category,
      tags: [...item.tags],
      favorite: item.favorite,
      hasPassword: item.password.length > 0,
      hasTotp: item.totpSecret.length > 0,
      hasNotes: item.notes.length > 0,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt
    }
  }

  /**
   * 激活已解锁会话，接管主密钥与缓存并启动空闲自动锁定定时器。
   * @param vaultKey 已验证的 32 字节主密钥。
   * @param items 解密后的条目缓存。
   * @returns 无返回值。
   */
  private activateUnlockedSession(vaultKey: Buffer, items: Map<string, VaultItem>): void {
    this.stateRevision++
    if (this.vaultKey && this.vaultKey !== vaultKey) {
      this.vaultKey.fill(0)
    }
    this.vaultKey = vaultKey
    this.itemsCache = items
    this.touchActivity()
  }

  /**
   * 确认异步操作等待期间没有发生锁定、会话替换或配置更新。
   * @param revision 开始操作时读取的状态版本。
   * @returns 无返回值。
   * @throws 等待期间状态改变时抛错，调用方丢弃尚未提交的结果。
   */
  private requireCurrentState(revision: number): void {
    if (this.stateRevision !== revision) {
      throw new PasswordVaultError('密码箱状态已变化，请重新操作', 'VAULT_STATE_CHANGED')
    }
  }

  /**
   * 记录主密码连续失败次数并在达到阈值后施加退避锁定。
   * @returns 无返回值。
   */
  private recordFailedPasswordAttempt(): void {
    this.failedAttempts += 1
    if (this.failedAttempts >= MAX_PASSWORD_ATTEMPTS_BEFORE_LOCKOUT) {
      const idx = Math.min(
        this.failedAttempts - MAX_PASSWORD_ATTEMPTS_BEFORE_LOCKOUT,
        LOCKOUT_DURATIONS_MS.length - 1
      )
      this.lockedUntil = this.now() + LOCKOUT_DURATIONS_MS[idx]
    }
  }

  /**
   * 刷新空闲活动时间，按设置重建自动锁定定时器。
   * @returns 无返回值。
   */
  private touchActivity(): void {
    const config = this.getStore().getConfig()
    const settings = this.normalizeSettings(config?.settings)
    this.resetAutoLockTimer(settings.autoLockMinutes)
  }

  /**
   * 重置空闲自动锁定定时器；0 表示禁用空闲超时。
   * @param autoLockMinutes 自动锁定时长（分钟）。
   * @returns 无返回值。
   */
  private resetAutoLockTimer(autoLockMinutes: number): void {
    this.clearAutoLockTimer()
    if (!this.isUnlocked() || autoLockMinutes <= 0) {
      return
    }
    this.autoLockTimer = setTimeout(
      () => {
        this.lockSession()
      },
      autoLockMinutes * 60 * 1000
    )
  }

  /**
   * 清除当前自动锁定定时器。
   * @returns 无返回值。
   */
  private clearAutoLockTimer(): void {
    if (this.autoLockTimer) {
      clearTimeout(this.autoLockTimer)
      this.autoLockTimer = null
    }
  }

  /**
   * 调度剪贴板敏感内容定时清理，仅记录 SHA-256 摘要以防内存滞留明文。
   * @param value 已复制到剪贴板的敏感明文。
   * @param seconds 自动清理延时（秒）。
   * @returns 无返回值。
   */
  private scheduleClipboardAutoClear(value: string, seconds: number): void {
    this.pendingClipboardSha256 = sha256Hex(value)
    if (seconds > 0) {
      this.clipboardClearTimer = setTimeout(() => {
        this.clearSensitiveClipboard()
      }, seconds * 1000)
    }
  }

  /**
   * 清理本次复制的敏感文本并撤销其清理计时器。
   * @returns 无返回值。
   */
  private clearSensitiveClipboard(): void {
    const hash = this.pendingClipboardSha256
    this.clearClipboardTimer()
    if (hash) {
      this.clipboard?.clearTextIfSha256Matches(hash)
    }
  }

  /**
   * 清除剪贴板自动清理定时器及哈希指纹。
   * @returns 无返回值。
   */
  private clearClipboardTimer(): void {
    if (this.clipboardClearTimer) {
      clearTimeout(this.clipboardClearTimer)
      this.clipboardClearTimer = null
    }
    this.pendingClipboardSha256 = null
  }
}

export const passwordVaultService = new PasswordVaultService()
