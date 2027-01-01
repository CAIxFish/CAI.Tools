import crypto from 'node:crypto'
import path from 'node:path'
import {
  buildConnectionPreviews,
  CONNECTION_COPY_FORMAT_LABELS,
  ENVIRONMENT_LABELS,
  formatConnectionConfig,
  formatConnectionDisplayUrl,
  SERVICE_ENGINE_META
} from './connectionFormat'
import {
  createKeyCheck,
  decryptAesGcm,
  decryptAuditLog,
  decryptRecentEncryptedFiles,
  decryptVaultItem,
  encryptAesGcm,
  encryptAuditLog,
  encryptRecentEncryptedFiles,
  encryptVaultItem,
  generateRandomPassword,
  generateTotpCode,
  generateVaultKey,
  sha256Hex,
  unwrapVaultKeyWithPassword,
  verifyKeyCheck,
  wrapVaultKeyWithPassword
} from './crypto'
import { createLmdbVaultStorageAdapter, type VaultStorageAdapter } from './store'
import type { CredentialDraft } from './parseCredentialText'
import {
  PasswordVaultError,
  type ConnectionCopyFormat,
  type ConnectionSnippetPreview,
  type EncryptedBlob,
  type PasswordGeneratorOptions,
  type PersistedVaultConfig,
  type PersistedVaultItemRecord,
  type PersistedVaultItemsDoc,
  type PersistedVaultLockout,
  type ScryptParams,
  type VaultAuditEntry,
  type VaultCategory,
  type VaultConnectionInfo,
  type VaultEnvironment,
  type VaultItemPayload,
  type VaultItemSecret,
  type VaultItemSummary,
  type VaultRecentEncryptedFileRecord,
  type VaultServiceEngine,
  type VaultSettings,
  type VaultStatus
} from './types'
const MAX_PASSWORD_ATTEMPTS_BEFORE_LOCKOUT = 5
const MIN_MASTER_PASSWORD_LENGTH = 15
const LOCKOUT_DURATIONS_MS = [5000, 15000, 30000, 60000]
const MAX_AUDIT_LOG_ENTRIES = 200
const MAX_RECENT_ENCRYPTED_FILES = 10
const MAX_RECENT_FILE_PATH_LENGTH = 4096
const MEM_ITEM_AAD_PREFIX = 'cai-password-vault:mem-item:v1:'
const ALLOWED_AUTO_LOCK_MINUTES = new Set([0, 1, 5, 15, 30])
const ALLOWED_CLIPBOARD_CLEAR_SECONDS = new Set([0, 15, 30, 60])
const VALID_CATEGORIES = new Set<VaultCategory>([
  'database',
  'middleware',
  'login',
  'api-key',
  'card',
  'note',
  'other'
])
const VALID_ENVIRONMENTS = new Set<VaultEnvironment>([
  '',
  'prod',
  'staging',
  'test',
  'dev',
  'local'
])
const VALID_ENGINES = new Set<VaultServiceEngine>(
  Object.keys(SERVICE_ENGINE_META) as VaultServiceEngine[]
)
const VALID_COPY_FORMATS = new Set<ConnectionCopyFormat>([
  'dotnet',
  'dotnet-json',
  'java-yaml',
  'jdbc-uri',
  'cli'
])
const MAX_BATCH_IMPORT_ITEMS = 32
const VALID_ITEM_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const RESET_CONFIRMATION_TEXT = '重置密码箱'

/**
 * 内存中按条密封的密码条目（仅保留脱敏摘要与受 DEK 加密的敏感载荷）。
 */
interface SealedVaultItemEntry extends VaultItemSummary {
  encryptedSecrets: EncryptedBlob
}

/**
 * 内存中按需解封的单条敏感字段。
 */
interface ItemSecretsPayload {
  password: string
  notes: string
  totpSecret: string
}

/** 待确认的换密目标，只允许主进程保有提交方法。 */
export interface StagedPasswordUpdate {
  targets: Array<{
    id: string
    title: string
    environment: VaultEnvironment
    passwordChanged: boolean
  }>
  suggestedId?: string
  commit(id: string): VaultItemSummary
}

export const DEFAULT_VAULT_SETTINGS: VaultSettings = {
  autoLockMinutes: 5,
  lockOnHide: true,
  clipboardClearSeconds: 30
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
  platform?: NodeJS.Platform
  clipboard?: VaultClipboardAdapter
  now?: () => number
  scryptParams?: ScryptParams
}

/**
 * 初始化密码箱输入参数。
 */
export interface InitializeVaultInput {
  masterPassword: string
  confirmPassword: string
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
  connection?: Partial<VaultConnectionInfo>
}

/**
 * 列表筛选条件。
 */
export interface VaultListQuery {
  query?: string
  category?: 'all' | 'favorites' | VaultCategory
  environment?: 'all' | VaultEnvironment
}

/**
 * 密码箱核心服务：负责主密钥生命周期、加解密与安全剪贴板清理。
 */
export class PasswordVaultService {
  private storeOverride: VaultStorageAdapter | null
  private clipboard: VaultClipboardAdapter | null
  private readonly now: () => number
  private readonly scryptParams?: ScryptParams
  private readonly isWindows: boolean

  private vaultKey: Buffer | null = null
  private itemsCache: Map<string, SealedVaultItemEntry> | null = null
  private auditLog: VaultAuditEntry[] = []
  private recentEncryptedFiles: VaultRecentEncryptedFileRecord[] = []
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
   * @param deps 可选的存储、平台与剪贴板依赖，未传入时使用默认宿主实现。
   * @returns PasswordVaultService 实例。
   */
  constructor(deps: PasswordVaultServiceDeps = {}) {
    this.storeOverride = deps.store ?? null
    this.clipboard = deps.clipboard ?? null
    this.now = deps.now ?? (() => Date.now())
    this.scryptParams = deps.scryptParams
    this.isWindows = (deps.platform ?? process.platform) === 'win32'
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
   * @returns 密码箱初始化、锁定和主密码更新状态。
   */
  public getStatus(): VaultStatus {
    // 读取并升级持久化配置，再根据当前会话生成状态。
    const config = this.readConfig()
    const itemsDoc = this.getStore().getItems()
    const settings = this.normalizeSettings(config?.settings)
    const nowMs = this.now()

    const status: VaultStatus = {
      initialized: !!config,
      unlocked: this.isUnlocked(),
      itemCount: Array.isArray(itemsDoc?.items) ? itemsDoc.items.length : 0,
      settings
    }

    if (status.unlocked && config?.masterPasswordPolicyV1 === 'update-required') {
      status.masterPasswordReminder = true
    }

    const lockoutState = this.getActiveLockout(config)
    if (lockoutState.lockedUntil > nowMs) {
      status.lockout = {
        lockedUntil: lockoutState.lockedUntil,
        remainingSeconds: Math.ceil((lockoutState.lockedUntil - nowMs) / 1000)
      }
    }

    return status
  }

  /**
   * 初始化密码箱并用主密码保护新生成的主密钥。
   * @param input 初始化参数（主密码与确认密码）。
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
      const passwordSlot = this.scryptParams
        ? await wrapVaultKeyWithPassword(vaultKey, masterPassword, this.scryptParams)
        : await wrapVaultKeyWithPassword(vaultKey, masterPassword)
      const keyCheck = createKeyCheck(vaultKey)

      const config: PersistedVaultConfig = {
        version: 1,
        createdAt: nowMs,
        updatedAt: nowMs,
        keyCheck,
        passwordSlot,
        masterPasswordPolicyV1: 'meets-policy',
        settings: {
          ...DEFAULT_VAULT_SETTINGS,
          lockOnHide: !this.isWindows
        },
        ...(this.isWindows ? { windowsSessionPolicyMigrated: true } : {})
      }
      const initialAuditLog = [this.createAuditEntry('vault_initialized', '初始化个人密码箱')]
      const emptyItems: PersistedVaultItemsDoc = {
        version: 1,
        items: [],
        encryptedAuditLog: encryptAuditLog(vaultKey, initialAuditLog),
        encryptedRecentFiles: encryptRecentEncryptedFiles(vaultKey, [])
      }

      // 锁定或另一份初始化结果生效后，禁止旧请求发布密钥槽。
      this.requireCurrentState(revision)
      if (!store.putConfig(config) || !store.putItems(emptyItems)) {
        throw new PasswordVaultError('保存密码箱配置失败，请重试')
      }

      // 初始化后直接进入已解锁会话，避免用户刚创建就重复输入主密码。
      this.failedAttempts = 0
      this.lockedUntil = 0
      this.auditLog = initialAuditLog
      this.recentEncryptedFiles = []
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
    const lockoutState = this.getActiveLockout(config)
    if (lockoutState.lockedUntil > nowMs) {
      const waitSeconds = Math.ceil((lockoutState.lockedUntil - nowMs) / 1000)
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
      this.recordFailedPasswordAttempt(config)
      throw error
    }

    try {
      // 主密码派生结束时确认会话仍允许解锁，再接管临时密钥。
      this.requireCurrentState(revision)
      if (!verifyKeyCheck(vaultKey, config.keyCheck)) {
        this.recordFailedPasswordAttempt(config)
        throw new PasswordVaultError('主密码错误', 'WRONG_PASSWORD')
      }
      const { items, auditLog, recentFiles } = this.decryptStoredVaultData(vaultKey)
      // 只在验证通过后记录是否符合规则，不保存主密码或具体长度。
      const policy =
        [...masterPassword].length >= MIN_MASTER_PASSWORD_LENGTH
          ? 'meets-policy'
          : 'update-required'
      this.clearPersistedLockout(config, policy)
      this.auditLog = auditLog
      this.recentEncryptedFiles = recentFiles
      this.appendAuditEntry('vault_unlocked', '使用主密码解锁密码箱')
      this.activateUnlockedSession(vaultKey, items)
      return this.getStatus()
    } catch (error) {
      vaultKey.fill(0)
      throw error
    }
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
    this.auditLog = []
    this.recentEncryptedFiles = []
    for (const listener of this.lockedListeners) {
      try {
        listener()
      } catch {
        // 忽略单个视图通知失败，保证锁定流程完整执行。
      }
    }
  }

  /**
   * 获取已解锁密码箱的安全审计日志（按时间倒序，不含任何密码或密钥明文）。
   * @returns 审计日志条目数组副本。
   * @throws 当密码箱处于锁定状态时抛错。
   */
  public getAuditLog(): VaultAuditEntry[] {
    this.requireUnlockedCache()
    this.touchActivity()
    return this.auditLog.map((entry) => ({ ...entry }))
  }

  /**
   * 获取已解锁密码箱的最近加密/解密文件列表（按最近打开时间倒序）。
   * @returns 最近文件记录副本数组。
   * @throws 当密码箱处于锁定状态时抛错。
   */
  public listRecentEncryptedFiles(): VaultRecentEncryptedFileRecord[] {
    this.requireUnlockedCache()
    this.touchActivity()
    return this.recentEncryptedFiles.map((entry) => ({ ...entry }))
  }

  /**
   * 根据主进程分配的记录 ID 查询单条最近加密/解密文件记录。
   * @param id 最近文件记录唯一标识。
   * @returns 匹配的记录副本；未找到时返回 null。
   * @throws 当密码箱处于锁定状态时抛错。
   */
  public getRecentEncryptedFile(id: string): VaultRecentEncryptedFileRecord | null {
    this.requireUnlockedCache()
    this.touchActivity()
    if (typeof id !== 'string' || !VALID_ITEM_ID_PATTERN.test(id)) return null
    const found = this.recentEncryptedFiles.find((entry) => entry.id === id)
    return found ? { ...found } : null
  }

  /**
   * 记录或置顶一条最近加密/解密文件路径，并使用密码箱主密钥加密落盘。
   * @param input 文件路径、最近操作方式与可选关联密码箱条目 ID。
   * @returns 更新或新建后的最近文件记录副本。
   * @throws 当密码箱锁定、路径无效或持久化失败时抛错。
   */
  public recordRecentEncryptedFile(input: {
    filePath: string
    lastMode: 'memory' | 'disk'
    lastAction: 'encrypt' | 'decrypt'
    lastVaultItemId?: string
  }): VaultRecentEncryptedFileRecord {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const rawPath = typeof input.filePath === 'string' ? input.filePath.trim() : ''
    if (!rawPath || rawPath.length > MAX_RECENT_FILE_PATH_LENGTH) {
      throw new PasswordVaultError('最近文件路径无效')
    }
    const normalizedPath = path.resolve(rawPath)
    const dedupeKey = this.normalizeFilePathKey(normalizedPath)
    const existing = this.recentEncryptedFiles.find(
      (entry) => this.normalizeFilePathKey(entry.path) === dedupeKey
    )

    // 若本次显式提供密码项 ID 且该条目仍在密码箱中则更新绑定；空字符串表示用户改用手动密码并解除绑定。
    let nextVaultItemId: string | undefined = existing?.lastVaultItemId
    if (input.lastVaultItemId !== undefined) {
      const candidate = input.lastVaultItemId.trim()
      nextVaultItemId =
        candidate && VALID_ITEM_ID_PATTERN.test(candidate) && cache.has(candidate)
          ? candidate
          : undefined
    } else if (nextVaultItemId && !cache.has(nextVaultItemId)) {
      nextVaultItemId = undefined
    }

    const record: VaultRecentEncryptedFileRecord = {
      id: existing?.id ?? crypto.randomUUID(),
      path: normalizedPath,
      name: path.basename(normalizedPath) || normalizedPath,
      lastOpenedAt: this.now(),
      lastMode: input.lastMode,
      lastAction: input.lastAction,
      ...(nextVaultItemId ? { lastVaultItemId: nextVaultItemId } : {})
    }

    const previousSnapshot = this.recentEncryptedFiles.map((entry) => ({ ...entry }))
    const remaining = this.recentEncryptedFiles.filter(
      (entry) => this.normalizeFilePathKey(entry.path) !== dedupeKey
    )
    this.recentEncryptedFiles = [record, ...remaining].slice(0, MAX_RECENT_ENCRYPTED_FILES)

    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      this.recentEncryptedFiles = previousSnapshot
      throw error
    }

    this.touchActivity()
    return { ...record }
  }

  /**
   * 按记录 ID 删除单条最近加密/解密文件记录。
   * @param id 待移除的记录 ID。
   * @returns 找到并移除时返回 true，否则返回 false。
   * @throws 当密码箱锁定或持久化失败时抛错。
   */
  public removeRecentEncryptedFile(id: string): boolean {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    if (typeof id !== 'string' || !VALID_ITEM_ID_PATTERN.test(id)) return false
    const index = this.recentEncryptedFiles.findIndex((entry) => entry.id === id)
    if (index === -1) return false

    const previousSnapshot = this.recentEncryptedFiles.map((entry) => ({ ...entry }))
    this.recentEncryptedFiles = this.recentEncryptedFiles.filter((entry) => entry.id !== id)
    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      this.recentEncryptedFiles = previousSnapshot
      throw error
    }

    this.touchActivity()
    return true
  }

  /**
   * 清空密码箱内保存的全部最近加密/解密文件记录。
   * @returns 无返回值。
   * @throws 当密码箱锁定或持久化失败时抛错。
   */
  public clearRecentEncryptedFiles(): void {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    if (this.recentEncryptedFiles.length === 0) {
      this.touchActivity()
      return
    }
    const previousSnapshot = this.recentEncryptedFiles.map((entry) => ({ ...entry }))
    this.recentEncryptedFiles = []
    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      this.recentEncryptedFiles = previousSnapshot
      throw error
    }
    this.touchActivity()
  }

  /**
   * 查询已解锁密码箱中的条目摘要，要求所有关键词匹配可检索的元数据。
   * @param query 关键词、分类与环境筛选参数。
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
      database: 0,
      middleware: 0,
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

    const keywords =
      typeof query.query === 'string'
        ? query.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
        : []
    const category = query.category ?? 'all'
    const environment = query.environment ?? 'all'

    const filtered = allItems
      .filter((item) => {
        if (category === 'favorites' && !item.favorite) return false
        if (category !== 'all' && category !== 'favorites' && item.category !== category)
          return false
        if (environment !== 'all' && (item.connection?.environment ?? '') !== environment) {
          return false
        }
        if (!keywords.length) return true

        // 仅检索非敏感元数据，避免在搜索匹配过程中接触或探测明文密码、备注与密钥。
        const conn = item.connection
        const engineLabel = conn ? (SERVICE_ENGINE_META[conn.engine]?.label ?? '') : ''
        const envLabel = conn?.environment ? (ENVIRONMENT_LABELS[conn.environment] ?? '') : ''
        const haystack = [
          item.title,
          item.username,
          this.searchableAddress(item.url),
          ...item.tags,
          conn?.engine ?? '',
          engineLabel,
          this.searchableAddress(conn?.host ?? ''),
          conn?.port ?? '',
          conn?.database ?? '',
          conn?.environment ?? '',
          envLabel
        ]
          .join('\n')
          .toLowerCase()
        return keywords.every((keyword) => haystack.includes(keyword))
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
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
   * 获取可参与检索的地址，剔除连接地址可能附带的凭据和参数。
   * @param address 用户保存的地址或节点字段。
   * @returns 可检索的协议、地址和路径。
   */
  private searchableAddress(address: string): string {
    // 先截掉普通节点地址和 JDBC 的参数，避免把参数值中的 @ 当成 URI 用户信息。
    // URI 用户信息本身可以带分号，仍按 URI 的边界移除。
    const endpoint = /^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : address.split(';', 1)[0]
    const withoutUserInfo = endpoint.replace(/^((?:[a-z][a-z\d+.-]*:)*\/\/)?[^/?#]*@/i, '$1')
    return withoutUserInfo.split(/[?#;]/, 1)[0]
  }

  /**
   * 获取指定条目的脱敏连接配置预览（不解密敏感字段，密码以占位符展示）。
   * @param id 条目唯一标识。
   * @returns 各格式连接配置预览列表。
   * @throws 当密码箱已锁定、ID 非法或条目不存在时抛错。
   */
  public getConnectionPreviews(id: string): ConnectionSnippetPreview[] {
    const cache = this.requireUnlockedCache()
    const entry = this.requireItem(cache, id)
    this.touchActivity()
    return buildConnectionPreviews(entry, '', { maskSecret: true })
  }

  /**
   * 按条目 ID 读取单个条目的敏感详情（密码、备注、实时 TOTP 验证码及完整连接配置）。
   * @param id 条目唯一标识。
   * @returns 敏感详情对象。
   * @throws 当密码箱已锁定、ID 非法或条目不存在时抛错。
   */
  public getItemSecret(id: string): VaultItemSecret {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const entry = this.requireItem(cache, id)
    this.touchActivity()

    return this.withDecryptedItemSecrets(vaultKey, entry, (secrets) => {
      this.appendAuditEntry('secret_revealed', `查看条目明文：${entry.title}`)
      const connectionSnippets = buildConnectionPreviews(entry, secrets.password, {
        maskSecret: false
      })
      return {
        id: entry.id,
        password: secrets.password,
        notes: secrets.notes,
        totpSecret: secrets.totpSecret,
        totp: generateTotpCode(secrets.totpSecret, this.now()),
        ...(connectionSnippets.length ? { connectionSnippets } : {})
      }
    })
  }

  /**
   * 仅限主进程内部调用：按条目 ID 读取密码用于文件解密，不向渲染层暴露明文。
   * @param id 条目唯一标识。
   * @returns 条目 ID、标题和明文密码。
   * @throws 当密码箱已锁定、条目不存在或条目未保存密码时抛错。
   */
  public getItemPasswordForFileDecryption(id: string): {
    id: string
    title: string
    password: string
  } {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const entry = this.requireItem(cache, id)
    this.touchActivity()

    return this.withDecryptedItemSecrets(vaultKey, entry, (secrets) => {
      if (!secrets.password) {
        throw new PasswordVaultError('所选密码项未保存密码。', 'INVALID_FILE_PASSWORD')
      }
      this.appendAuditEntry('file_decrypt_key_used', `使用密码项解密文件：${entry.title}`)
      return {
        id: entry.id,
        title: entry.title,
        password: secrets.password
      }
    })
  }

  /**
   * 为页面自动刷新验证码，保留原有的空闲锁定期限。
   * @param id 条目唯一标识。
   * @returns 当前验证码及其有效期，不含密码和种子。
   * @throws 密码箱已锁定或条目不存在时抛错。
   */
  public getItemTotp(id: string): VaultItemSecret['totp'] {
    const vaultKey = this.requireUnlockedKey()
    const entry = this.requireItem(this.requireUnlockedCache(), id)
    return this.withDecryptedItemSecrets(vaultKey, entry, (secrets) =>
      generateTotpCode(secrets.totpSecret, this.now())
    )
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
    const id = crypto.randomUUID()
    const entry = this.sealItemEntry(vaultKey, {
      id,
      createdAt: nowMs,
      updatedAt: nowMs,
      ...payload
    })

    const auditSnapshot = [...this.auditLog]
    this.appendAuditEntry('item_created', `新建条目：${entry.title}`)
    cache.set(entry.id, entry)
    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      cache.delete(entry.id)
      this.auditLog = auditSnapshot
      throw error
    }

    this.touchActivity()
    return this.toItemSummary(entry)
  }

  /**
   * 批量校验并原子加密导入多条凭据条目，任一环节失败时全量回滚。
   * @param inputs 待导入的条目列表（最多 32 条）。
   * @returns 已加密保存的条目摘要数组。
   * @throws 当密码箱已锁定、列表为空或超限、任一条目字段非法或持久化失败时抛错。
   */
  public batchCreateItems(inputs: UpsertVaultItemInput[]): VaultItemSummary[] {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new PasswordVaultError('请至少选择一条待导入的凭据')
    }
    if (inputs.length > MAX_BATCH_IMPORT_ITEMS) {
      throw new PasswordVaultError(`单次最多批量导入 ${MAX_BATCH_IMPORT_ITEMS} 条凭据`)
    }

    const baseTime = this.now()
    // 先全量校验与密封，确保全部合法后再整体写入缓存与存储。
    const entries = inputs.map((input, index) => {
      const payload = this.validateItemInput(input)
      const timestamp = baseTime + index
      return this.sealItemEntry(vaultKey, {
        id: crypto.randomUUID(),
        createdAt: timestamp,
        updatedAt: timestamp,
        ...payload
      })
    })

    const auditSnapshot = [...this.auditLog]
    for (const entry of entries) {
      cache.set(entry.id, entry)
    }
    this.appendAuditEntry('items_imported', `批量导入 ${entries.length} 条凭据`)

    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      for (const entry of entries) {
        cache.delete(entry.id)
      }
      this.auditLog = auditSnapshot
      throw error
    }

    this.touchActivity()
    return entries.map((entry) => this.toItemSummary(entry))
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
    // 编辑保持原置顶状态，改成其他类型时一并释放数据库置顶。
    const updated = this.sealItemEntry(vaultKey, {
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: this.now(),
      ...payload,
      ...(payload.category === 'database' && existing.pinned ? { pinned: true } : {})
    })

    return this.persistUpdatedItem(vaultKey, cache, existing, updated)
  }

  /**
   * 准备粘贴换密所需的目标摘要，绑定确认时的条目版本。
   * @param draft 仅保留在主进程的连接草稿。
   * @returns 可选目标及专供宿主确认的提交入口，没有匹配时返回 null。
   * @throws 密码箱已锁定或匹配条目解封失败时抛错。
   */
  public preparePastedPasswordUpdate(draft: CredentialDraft): StagedPasswordUpdate | null {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const { connectionHint, password, username } = draft
    const connectionKey = this.getRotationConnectionKey(connectionHint)
    // 无法确认连接或存在待核对字段时，继续使用原有的新建草稿流程。
    if (!connectionHint || !connectionKey || !draft.url || !password || draft.warnings.length) {
      return null
    }

    const matchingEntries = new Map<string, SealedVaultItemEntry>()
    const targets: StagedPasswordUpdate['targets'] = []
    for (const entry of cache.values()) {
      const environment = entry.connection?.environment ?? ''
      if (
        entry.username !== username ||
        this.getRotationConnectionKey(entry.connection) !== connectionKey ||
        (connectionHint.environment && environment !== connectionHint.environment)
      ) {
        continue
      }
      matchingEntries.set(entry.id, entry)
      targets.push({
        id: entry.id,
        title: entry.title,
        environment,
        passwordChanged: this.withDecryptedItemSecrets(
          vaultKey,
          entry,
          (secrets) => secrets.password !== password
        )
      })
    }
    if (!targets.length) return null

    // 只有明确提供了环境且唯一匹配时才能推荐，提交仍须由用户确认。
    const suggested = draft.explicitEnvironment && targets.length === 1 ? targets[0] : undefined
    return {
      targets,
      ...(suggested ? { suggestedId: suggested.id } : {}),
      /**
       * 提交已确认条目的新密码，保留其他持久化字段。
       * @param id 用户明确选择的原条目 ID。
       * @returns 更新后的脱敏摘要。
       * @throws 目标不存在、已被修改、会话锁定或持久化失败时抛错。
       */
      commit: (id) => {
        const currentKey = this.requireUnlockedKey()
        const currentCache = this.requireUnlockedCache()
        const existing = matchingEntries.get(id)
        // 比较条目对象，保证同一毫秒内重新编辑也会使原确认失效。
        if (!existing || currentCache.get(id) !== existing) {
          throw new PasswordVaultError('目标条目已变化，请重新粘贴并确认')
        }
        const updated = this.withDecryptedItemSecrets(currentKey, existing, (secrets) => {
          if (secrets.password === password) throw new PasswordVaultError('密码未变化')
          return this.sealItemEntry(currentKey, {
            ...existing,
            ...secrets,
            password,
            updatedAt: this.now()
          })
        })
        return this.persistUpdatedItem(currentKey, currentCache, existing, updated)
      }
    }
  }

  /**
   * 生成用于换密匹配的规范连接标识，保留库名及多个节点的完整地址。
   * @param connection 已结构化的连接字段。
   * @returns 可比较的连接标识，连接不明确时返回 null。
   */
  private getRotationConnectionKey(connection?: VaultConnectionInfo): string | null {
    if (!connection?.host || connection.engine === 'other') return null

    // 统一显式与默认端口，识别填写在主机字段末尾的端口。
    const host = connection.host.trim()
    const inlinePort = /^(\[[\da-f:.]+\]|[a-z\d_.-]+):(\d+)$/i.exec(host)
    if (inlinePort && connection.port && Number(inlinePort[2]) !== Number(connection.port)) {
      return null
    }
    const address = inlinePort?.[1] ?? host
    const canonicalHost = /^(?:\[[\da-f:.]+\]|[a-z\d_.-]+)$/i.test(address)
      ? address.toLowerCase()
      : address
    const port =
      inlinePort?.[2] ||
      connection.port ||
      (host.includes(',') ? '' : SERVICE_ENGINE_META[connection.engine].defaultPort)
    return JSON.stringify([
      connection.engine,
      canonicalHost,
      port ? Number(port) : null,
      connection.database
    ])
  }

  /**
   * 持久化更新并在失败时恢复原条目和审计记录。
   * @param vaultKey 当前主密钥。
   * @param cache 已解锁的条目缓存。
   * @param existing 更新前的条目。
   * @param updated 更新后的条目。
   * @returns 已成功写入的条目摘要。
   * @throws 持久化失败时抛错。
   */
  private persistUpdatedItem(
    vaultKey: Buffer,
    cache: Map<string, SealedVaultItemEntry>,
    existing: SealedVaultItemEntry,
    updated: SealedVaultItemEntry
  ): VaultItemSummary {
    // 更新缓存和审计记录后整体持久化，写入失败时一并还原。
    const auditSnapshot = [...this.auditLog]
    this.appendAuditEntry('item_updated', `更新条目：${updated.title}`)
    cache.set(existing.id, updated)
    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      cache.set(existing.id, existing)
      this.auditLog = auditSnapshot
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

    const auditSnapshot = [...this.auditLog]
    const recentFilesSnapshot = this.recentEncryptedFiles.map((entry) => ({ ...entry }))
    this.appendAuditEntry('item_deleted', `删除条目：${existing.title}`)
    cache.delete(id)
    // 移除最近文件记录中指向已删除条目的关联，避免残留无效引用。
    this.recentEncryptedFiles = this.recentEncryptedFiles.map((entry) => {
      if (entry.lastVaultItemId !== id) return entry
      const next = { ...entry }
      delete next.lastVaultItemId
      return next
    })
    try {
      this.persistItemsCache(vaultKey, cache)
    } catch (error) {
      cache.set(id, existing)
      this.auditLog = auditSnapshot
      this.recentEncryptedFiles = recentFilesSnapshot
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
    const updated: SealedVaultItemEntry = {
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
   * 设置数据库条目的本地置顶状态。
   * @param id 数据库条目 ID。
   * @param pinned 用户要求的置顶状态。
   * @returns 更新后的条目摘要。
   * @throws 条目无效、会话已锁定或保存失败时抛错。
   */
  public setDatabasePinned(id: string, pinned: boolean): VaultItemSummary {
    const key = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const existing = this.requireItem(cache, id)
    if (existing.category !== 'database') throw new PasswordVaultError('仅数据库条目可置顶')
    if (Boolean(existing.pinned) === pinned) return this.toItemSummary(existing)

    // 使用正常的加密、审计和失败回滚路径保存条目元数据。
    return this.persistUpdatedItem(key, cache, existing, {
      ...existing,
      pinned: pinned ? true : undefined,
      updatedAt: this.now()
    })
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
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const entry = this.requireItem(cache, id)
    const config = this.requireConfig()
    const settings = this.normalizeSettings(config.settings)
    this.touchActivity()

    let value = ''
    let sensitive = false

    switch (field) {
      case 'username':
        value = entry.username
        break
      case 'url':
        value = entry.url
        break
      case 'password':
        value = this.withDecryptedItemSecrets(vaultKey, entry, (secrets) => secrets.password)
        sensitive = true
        break
      case 'totp': {
        const totp = this.withDecryptedItemSecrets(vaultKey, entry, (secrets) =>
          generateTotpCode(secrets.totpSecret, this.now())
        )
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

    this.appendAuditEntry('field_copied', `复制字段 (${field})：${entry.title}`)
    return this.writeCopiedText(value, sensitive, settings.clipboardClearSeconds)
  }

  /**
   * 生成指定格式（如 .NET 连接串、Java Spring YAML 等）的完整可用连接配置并安全写入剪贴板。
   * @param id 条目唯一标识。
   * @param format 目标连接配置格式。
   * @returns 复制结果、自动清理延时及格式名称。
   * @throws 当密码箱已锁定、格式不支持、条目无法生成连接或写入剪贴板失败时抛错。
   */
  public copyConnection(
    id: string,
    format: ConnectionCopyFormat
  ): { copied: true; autoClearSeconds: number; formatLabel: string } {
    if (!VALID_COPY_FORMATS.has(format)) {
      throw new PasswordVaultError('不支持的连接配置格式')
    }
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const entry = this.requireItem(cache, id)
    const config = this.requireConfig()
    const settings = this.normalizeSettings(config.settings)
    this.touchActivity()

    const formatted = this.withDecryptedItemSecrets(vaultKey, entry, (secrets) =>
      formatConnectionConfig(entry, secrets.password, format, { maskSecret: false })
    )
    if (!formatted) {
      throw new PasswordVaultError('当前条目尚未配置可用的连接信息')
    }

    const formatLabel = CONNECTION_COPY_FORMAT_LABELS[format]
    this.appendAuditEntry('field_copied', `复制连接配置 (${formatLabel})：${entry.title}`)
    const copied = this.writeCopiedText(formatted, true, settings.clipboardClearSeconds)
    return { ...copied, formatLabel }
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
   * 在已解锁状态下修改主密码并执行完整 DEK 轮换，确保旧 DEK 无法继续解密新密文。
   * @param input 原密码、新密码及确认新密码。
   * @returns 更新后的密码箱状态快照。
   * @throws 当密码箱已锁定、原密码错误、新密码不符合规范或持久化失败时抛错。
   */
  public async changeMasterPassword(input: {
    currentPassword: string
    newPassword: string
    confirmPassword: string
  }): Promise<VaultStatus> {
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const config = this.requireConfig()
    const revision = this.stateRevision

    if (typeof input?.currentPassword !== 'string' || !input.currentPassword) {
      throw new PasswordVaultError('请输入当前主密码')
    }

    // 使用常数时间比较验证原主密码与当前会话密钥一致。
    const verifiedKey = await unwrapVaultKeyWithPassword(config.passwordSlot, input.currentPassword)
    const keysMatch =
      verifiedKey.length === vaultKey.length && crypto.timingSafeEqual(verifiedKey, vaultKey)
    verifiedKey.fill(0)
    this.requireCurrentState(revision)
    if (!keysMatch) {
      throw new PasswordVaultError('当前主密码错误', 'WRONG_PASSWORD')
    }

    const newPassword = this.validateMasterPassword(input.newPassword)
    if (newPassword !== input.confirmPassword) {
      throw new PasswordVaultError('两次输入的新主密码不一致')
    }

    // 生成全新 256 位 DEK，异步派生期间保持现有数据库与缓存不变。
    const nextVaultKey = generateVaultKey()
    let keptInMemory = false
    try {
      const nextSlot = this.scryptParams
        ? await wrapVaultKeyWithPassword(nextVaultKey, newPassword, this.scryptParams)
        : await wrapVaultKeyWithPassword(nextVaultKey, newPassword)
      // 锁定会擦除原密钥；派生完成后立即校验会话版本，防止迟到结果发布。
      this.requireCurrentState(revision)

      const nextKeyCheck = createKeyCheck(nextVaultKey)
      const nextAuditLog = [
        this.createAuditEntry('password_changed', '修改主密码并轮换密码箱主密钥 (DEK)'),
        ...this.auditLog
      ].slice(0, MAX_AUDIT_LOG_ENTRIES)

      // 用全新 DEK 重封所有条目密文与内存缓存项，并在发生写配置失败时回滚旧条目密文。
      const store = this.getStore()
      const previousItemsDoc = store.getItems()
      const nextCache = new Map<string, SealedVaultItemEntry>()
      const nextPersistedItems: PersistedVaultItemRecord[] = Array.from(cache.values()).map(
        (entry) =>
          this.withDecryptedItemSecrets(vaultKey, entry, (secrets) => {
            const fullPayload: VaultItemPayload = {
              title: entry.title,
              username: entry.username,
              password: secrets.password,
              url: entry.url,
              category: entry.category,
              tags: [...entry.tags],
              notes: secrets.notes,
              totpSecret: secrets.totpSecret,
              favorite: entry.favorite,
              ...(entry.pinned ? { pinned: true } : {}),
              ...(entry.connection ? { connection: { ...entry.connection } } : {})
            }
            nextCache.set(
              entry.id,
              this.sealItemEntry(nextVaultKey, {
                id: entry.id,
                createdAt: entry.createdAt,
                updatedAt: entry.updatedAt,
                ...fullPayload
              })
            )
            return {
              id: entry.id,
              createdAt: entry.createdAt,
              updatedAt: entry.updatedAt,
              encrypted: encryptVaultItem(nextVaultKey, entry.id, fullPayload)
            }
          })
      )

      const nextItemsDoc: PersistedVaultItemsDoc = {
        version: 1,
        items: nextPersistedItems,
        encryptedAuditLog: encryptAuditLog(nextVaultKey, nextAuditLog),
        encryptedRecentFiles: encryptRecentEncryptedFiles(nextVaultKey, this.recentEncryptedFiles)
      }
      const nextConfig: PersistedVaultConfig = {
        version: 1,
        createdAt: config.createdAt,
        updatedAt: this.now(),
        keyCheck: nextKeyCheck,
        passwordSlot: nextSlot,
        masterPasswordPolicyV1: 'meets-policy',
        settings: config.settings,
        ...(config.windowsSessionPolicyMigrated ? { windowsSessionPolicyMigrated: true } : {})
      }

      if (!store.putItems(nextItemsDoc)) {
        throw new PasswordVaultError('保存新密钥重加密条目失败，请重试')
      }
      if (!store.putConfig(nextConfig)) {
        if (previousItemsDoc) {
          store.putItems(previousItemsDoc)
        }
        throw new PasswordVaultError('保存新主密码失败，请重试')
      }

      this.auditLog = nextAuditLog
      this.activateUnlockedSession(nextVaultKey, nextCache)
      keptInMemory = true
      return this.getStatus()
    } finally {
      if (!keptInMemory) {
        nextVaultKey.fill(0)
      }
    }
  }

  /**
   * 更新密码箱锁定和剪贴板自动清理设置。
   * @param patch 需要修改的配置字段。
   * @returns 更新后的密码箱状态快照。
   * @throws 当密码箱已锁定、参数非法或持久化失败时抛错。
   */
  public updateSettings(patch: {
    autoLockMinutes?: number
    lockOnHide?: boolean
    clipboardClearSeconds?: number
  }): VaultStatus {
    this.requireUnlockedKey()
    const config = this.requireConfig()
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

    const nextConfig: PersistedVaultConfig = {
      version: 1,
      createdAt: config.createdAt,
      updatedAt: this.now(),
      keyCheck: config.keyCheck,
      passwordSlot: config.passwordSlot,
      masterPasswordPolicyV1: config.masterPasswordPolicyV1,
      settings: nextSettings,
      ...(config.windowsSessionPolicyMigrated || this.isWindows
        ? { windowsSessionPolicyMigrated: true }
        : {})
    }

    if (!this.getStore().putConfig(nextConfig)) {
      throw new PasswordVaultError('保存密码箱设置失败，请重试')
    }

    this.appendAuditEntry('settings_updated', '更新密码箱安全策略')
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
    // 作废尚未提交的认证和配置操作，同时撤销隐藏视图的在途导入。
    this.stateRevision++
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
    const config = this.readConfig()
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
   * 读取密码箱配置，移除旧版快捷解锁数据并保留现有隐藏锁定策略迁移。
   * @returns 已持久化的配置文档，未初始化时为 null。
   */
  private readConfig(): PersistedVaultConfig | null {
    const store = this.getStore()
    const config = store.getConfig()
    if (!config) return null

    const migrateLockOnHide = this.isWindows && !config.windowsSessionPolicyMigrated
    const hasLegacyUnlock =
      Object.hasOwn(config, 'windowsSlot') ||
      Object.hasOwn(config, 'windowsUnlockEnabled') ||
      Object.hasOwn(config.settings ?? {}, 'autoPromptWindowsUnlock')
    if (!hasLegacyUnlock && !migrateLockOnHide) return config

    // 仅移除快捷解锁字段，主密码密钥槽、锁定退避和加密条目无需修改。
    const cleaned = { ...config }
    Reflect.deleteProperty(cleaned, 'windowsSlot')
    Reflect.deleteProperty(cleaned, 'windowsUnlockEnabled')
    cleaned.settings = this.normalizeSettings(config.settings)
    if (migrateLockOnHide) {
      // 旧配置若只依赖隐藏锁定，保留原有迁移提供的空闲锁定保护。
      if (cleaned.settings.lockOnHide && cleaned.settings.autoLockMinutes === 0) {
        cleaned.settings.autoLockMinutes = DEFAULT_VAULT_SETTINGS.autoLockMinutes
      }
      cleaned.settings.lockOnHide = false
      cleaned.windowsSessionPolicyMigrated = true
    }

    // 写入失败时继续使用安全过滤后的配置，后续读取会再次尝试清理磁盘记录。
    if (!store.putConfig(cleaned)) {
      console.warn('[PasswordVault] 未能升级本地密码箱配置，将在下次读取时重试')
    }
    return cleaned
  }

  /**
   * 读取并校验密码箱已初始化配置。
   * @returns 已存在的密码箱配置文档。
   * @throws 密码箱尚未初始化时抛错。
   */
  private requireConfig(): PersistedVaultConfig {
    const config = this.readConfig()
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
  private requireUnlockedCache(): Map<string, SealedVaultItemEntry> {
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
  private requireItem(cache: Map<string, SealedVaultItemEntry>, id: string): SealedVaultItemEntry {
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
    // 保留输入长度上限，最低长度按 Unicode 字符计数。
    if (typeof value === 'string' && value.length > 256) {
      throw new PasswordVaultError('主密码长度不能超过 256 个字符')
    }
    if (typeof value !== 'string' || [...value].length < MIN_MASTER_PASSWORD_LENGTH) {
      throw new PasswordVaultError(`主密码至少需要 ${MIN_MASTER_PASSWORD_LENGTH} 个字符`)
    }
    return value
  }

  /**
   * 校验并归一化结构化连接元数据，移除控制字符并约束字段边界。
   * @param raw 调用方传入的连接元数据。
   * @returns 归一化后的连接信息；未传入时返回 undefined。
   * @throws 当端口超出范围或连接字段格式非法时抛错。
   */
  private validateConnectionInput(
    raw: Partial<VaultConnectionInfo> | undefined
  ): VaultConnectionInfo | undefined {
    if (raw === undefined) return undefined
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new PasswordVaultError('连接配置参数无效')
    }

    const hasControl = (str: string): boolean => {
      for (const ch of str) {
        const code = ch.charCodeAt(0)
        if (code < 32 || code === 127) return true
      }
      return false
    }

    const engine: VaultServiceEngine =
      typeof raw.engine === 'string' && VALID_ENGINES.has(raw.engine as VaultServiceEngine)
        ? (raw.engine as VaultServiceEngine)
        : 'other'
    const host = typeof raw.host === 'string' ? raw.host.trim().slice(0, 512) : ''
    const port = typeof raw.port === 'string' ? raw.port.trim() : ''
    const database = typeof raw.database === 'string' ? raw.database.trim().slice(0, 256) : ''
    const extraParams =
      typeof raw.extraParams === 'string' ? raw.extraParams.trim().slice(0, 512) : ''

    if (hasControl(host) || hasControl(database) || hasControl(extraParams)) {
      throw new PasswordVaultError('连接参数包含无效控制字符')
    }
    if (port && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
      throw new PasswordVaultError('端口号必须在 1 到 65535 之间')
    }
    const environment: VaultEnvironment =
      typeof raw.environment === 'string' &&
      VALID_ENVIRONMENTS.has(raw.environment as VaultEnvironment)
        ? (raw.environment as VaultEnvironment)
        : ''

    return {
      engine,
      host,
      port,
      database,
      environment,
      tls: raw.tls === true,
      extraParams
    }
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
    const connection = this.validateConnectionInput(input.connection)
    const rawUrl = typeof input.url === 'string' ? input.url.trim().slice(0, 1024) : ''
    const url = rawUrl || (connection ? formatConnectionDisplayUrl(connection).slice(0, 1024) : '')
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
      favorite: input.favorite === true,
      ...(connection ? { connection } : {})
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
          : DEFAULT_VAULT_SETTINGS.clipboardClearSeconds
    }
  }

  /**
   * 规范化文件路径用于最近记录去重，Windows 平台下忽略大小写差异。
   * @param filePath 绝对文件路径。
   * @returns 用于去重比对的规范化键。
   */
  private normalizeFilePathKey(filePath: string): string {
    const resolved = path.resolve(filePath)
    return this.isWindows ? resolved.toLowerCase() : resolved
  }

  /**
   * 使用当前主密钥解密数据库中的全部加密条目、审计日志与最近文件记录，条目敏感字段按条重新密封入内存。
   * @param vaultKey 已通过校验的 32 字节主密钥。
   * @returns 按条密封后的内存 Map、审计日志与最近文件记录数组。
   */
  private decryptStoredVaultData(vaultKey: Buffer): {
    items: Map<string, SealedVaultItemEntry>
    auditLog: VaultAuditEntry[]
    recentFiles: VaultRecentEncryptedFileRecord[]
  } {
    const doc = this.getStore().getItems()
    const cache = new Map<string, SealedVaultItemEntry>()
    const records = Array.isArray(doc?.items) ? doc.items : []

    for (const record of records) {
      const payload = decryptVaultItem(vaultKey, record.id, record.encrypted)
      cache.set(
        record.id,
        this.sealItemEntry(vaultKey, {
          id: record.id,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          ...payload
        })
      )
    }

    const auditLog = doc?.encryptedAuditLog
      ? decryptAuditLog(vaultKey, doc.encryptedAuditLog).slice(0, MAX_AUDIT_LOG_ENTRIES)
      : []

    const recentFiles = doc?.encryptedRecentFiles
      ? decryptRecentEncryptedFiles(vaultKey, doc.encryptedRecentFiles).slice(
          0,
          MAX_RECENT_ENCRYPTED_FILES
        )
      : []

    return { items: cache, auditLog, recentFiles }
  }

  /**
   * 将内存中的条目、审计日志与最近文件记录全量加密并写入设备数据库。
   * @param vaultKey 32 字节密码箱主密钥。
   * @param cache 当前按条密封的条目缓存。
   * @returns 无返回值。
   * @throws 数据库写入失败时抛错。
   */
  private persistItemsCache(vaultKey: Buffer, cache: Map<string, SealedVaultItemEntry>): void {
    const items: PersistedVaultItemRecord[] = Array.from(cache.values()).map((entry) =>
      this.withDecryptedItemSecrets(vaultKey, entry, (secrets) => ({
        id: entry.id,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        encrypted: encryptVaultItem(vaultKey, entry.id, {
          title: entry.title,
          username: entry.username,
          password: secrets.password,
          url: entry.url,
          category: entry.category,
          tags: [...entry.tags],
          notes: secrets.notes,
          totpSecret: secrets.totpSecret,
          favorite: entry.favorite,
          ...(entry.pinned ? { pinned: true } : {}),
          ...(entry.connection ? { connection: { ...entry.connection } } : {})
        })
      }))
    )

    if (
      !this.getStore().putItems({
        version: 1,
        items,
        encryptedAuditLog: encryptAuditLog(vaultKey, this.auditLog),
        encryptedRecentFiles: encryptRecentEncryptedFiles(vaultKey, this.recentEncryptedFiles)
      })
    ) {
      throw new PasswordVaultError('保存密码条目失败，请重试')
    }
  }

  /**
   * 将明文条目敏感字段（password/notes/totpSecret）用当前 DEK 加密密封为内存条目。
   * @param vaultKey 32 字节密码箱主密钥。
   * @param item 完整明文条目数据。
   * @returns 不含明文敏感字段的按条密封条目。
   */
  private sealItemEntry(
    vaultKey: Buffer,
    item: VaultItemPayload & { id: string; createdAt: number; updatedAt: number }
  ): SealedVaultItemEntry {
    const secretJson = Buffer.from(
      JSON.stringify({
        password: item.password,
        notes: item.notes,
        totpSecret: item.totpSecret
      }),
      'utf8'
    )
    try {
      return {
        id: item.id,
        title: item.title,
        username: item.username,
        url: item.url,
        category: item.category,
        tags: [...item.tags],
        favorite: item.favorite,
        ...(item.pinned ? { pinned: true } : {}),
        hasPassword: item.password.length > 0,
        hasTotp: item.totpSecret.length > 0,
        hasNotes: item.notes.length > 0,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        ...(item.connection ? { connection: { ...item.connection } } : {}),
        encryptedSecrets: encryptAesGcm(vaultKey, secretJson, `${MEM_ITEM_AAD_PREFIX}${item.id}`)
      }
    } finally {
      secretJson.fill(0)
    }
  }

  /**
   * 在单次操作期间瞬时解封指定条目的敏感字段，并在执行完毕后立即擦除明文缓冲区。
   * @param vaultKey 32 字节密码箱主密钥。
   * @param entry 内存中密封的条目。
   * @param fn 接收敏感字段的回调函数。
   * @returns 回调返回值。
   */
  private withDecryptedItemSecrets<T>(
    vaultKey: Buffer,
    entry: SealedVaultItemEntry,
    fn: (secrets: ItemSecretsPayload) => T
  ): T {
    const plainBuf = decryptAesGcm(
      vaultKey,
      entry.encryptedSecrets,
      `${MEM_ITEM_AAD_PREFIX}${entry.id}`
    )
    try {
      const parsed = JSON.parse(plainBuf.toString('utf8')) as Partial<ItemSecretsPayload>
      return fn({
        password: typeof parsed.password === 'string' ? parsed.password : '',
        notes: typeof parsed.notes === 'string' ? parsed.notes : '',
        totpSecret: typeof parsed.totpSecret === 'string' ? parsed.totpSecret : ''
      })
    } finally {
      plainBuf.fill(0)
    }
  }

  /**
   * 将密封条目映射为不含明文密码和密钥的安全摘要。
   * @param item 内存中的密封条目。
   * @returns 条目摘要对象。
   */
  private toItemSummary(item: SealedVaultItemEntry): VaultItemSummary {
    return {
      id: item.id,
      title: item.title,
      username: item.username,
      url: item.url,
      category: item.category,
      tags: [...item.tags],
      favorite: item.favorite,
      ...(item.pinned ? { pinned: true } : {}),
      hasPassword: item.hasPassword,
      hasTotp: item.hasTotp,
      hasNotes: item.hasNotes,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      ...(item.connection ? { connection: { ...item.connection } } : {})
    }
  }

  /**
   * 激活已解锁会话，接管主密钥与缓存并启动空闲自动锁定定时器。
   * @param vaultKey 已验证的 32 字节主密钥。
   * @param items 按条密封后的条目缓存。
   * @returns 无返回值。
   */
  private activateUnlockedSession(
    vaultKey: Buffer,
    items: Map<string, SealedVaultItemEntry>
  ): void {
    this.stateRevision++
    if (this.vaultKey && this.vaultKey !== vaultKey) {
      this.vaultKey.fill(0)
    }
    this.vaultKey = vaultKey
    this.itemsCache = items
    this.touchActivity()
  }

  /**
   * 构造一条无敏感字段的安全审计日志对象。
   * @param action 审计动作标识。
   * @param summary 非敏感摘要说明。
   * @returns 审计日志条目。
   */
  private createAuditEntry(action: string, summary: string): VaultAuditEntry {
    return {
      id: crypto.randomUUID(),
      at: this.now(),
      action,
      summary
    }
  }

  /**
   * 在当前内存审计日志头部追加一条记录（保留最新 200 条）。
   * @param action 审计动作标识。
   * @param summary 非敏感摘要说明。
   * @returns 无返回值。
   */
  private appendAuditEntry(action: string, summary: string): void {
    this.auditLog = [this.createAuditEntry(action, summary), ...this.auditLog].slice(
      0,
      MAX_AUDIT_LOG_ENTRIES
    )
  }

  /**
   * 读取当前有效的连续失败锁定状态（优先使用已持久化的配置文档记录）。
   * @param config 已初始化的配置文档（未初始化时为 null）。
   * @returns 失败次数与锁定截止时间戳。
   */
  private getActiveLockout(config: PersistedVaultConfig | null): PersistedVaultLockout {
    if (config?.lockout) {
      return {
        failedAttempts: Number.isInteger(config.lockout.failedAttempts)
          ? config.lockout.failedAttempts
          : 0,
        lockedUntil: Number.isFinite(config.lockout.lockedUntil) ? config.lockout.lockedUntil : 0
      }
    }
    return {
      failedAttempts: this.failedAttempts,
      lockedUntil: this.lockedUntil
    }
  }

  /**
   * 清除内存与持久化配置中的防暴破退避计数，并保存本次已验证的主密码规则状态。
   * @param config 当前配置文档。
   * @param policy 仅主密码解锁时传入的规则校验结果。
   * @returns 无返回值。
   */
  private clearPersistedLockout(
    config: PersistedVaultConfig,
    policy = config.masterPasswordPolicyV1
  ): void {
    this.failedAttempts = 0
    this.lockedUntil = 0
    // 将两项更新一起写回，避免退避重置覆盖已有校验结果。
    if (config.lockout || policy !== config.masterPasswordPolicyV1) {
      const { lockout: _removed, ...rest } = config
      this.getStore().putConfig({
        ...rest,
        masterPasswordPolicyV1: policy,
        updatedAt: this.now()
      })
    }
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
   * 记录主密码连续失败次数并在达到阈值后将退避锁定状态持久化到设备配置。
   * @param config 当前密码箱配置文档。
   * @returns 无返回值。
   */
  private recordFailedPasswordAttempt(config: PersistedVaultConfig): void {
    const current = this.getActiveLockout(config)
    const nextAttempts = current.failedAttempts + 1
    let nextLockedUntil = current.lockedUntil
    if (nextAttempts >= MAX_PASSWORD_ATTEMPTS_BEFORE_LOCKOUT) {
      const idx = Math.min(
        nextAttempts - MAX_PASSWORD_ATTEMPTS_BEFORE_LOCKOUT,
        LOCKOUT_DURATIONS_MS.length - 1
      )
      nextLockedUntil = this.now() + LOCKOUT_DURATIONS_MS[idx]
    }
    this.failedAttempts = nextAttempts
    this.lockedUntil = nextLockedUntil

    const latestConfig = this.getStore().getConfig() ?? config
    this.getStore().putConfig({
      ...latestConfig,
      updatedAt: this.now(),
      lockout: {
        failedAttempts: nextAttempts,
        lockedUntil: nextLockedUntil
      }
    })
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
