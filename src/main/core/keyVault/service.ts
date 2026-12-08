import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { getPluginDataPath } from '../appData/appDataPaths'
import {
  buildStandaloneRecoveryScript,
  createArchiveFile,
  decryptBlob,
  encryptArchivePayload,
  encryptBlob,
  generateKeyfileFile,
  readArchiveFileWithHash,
  rekeyArchive,
  unlockArchiveWithPassword,
  unlockArchiveWithShares,
  writeArchiveAtomically
} from './archiveCrypto'
import {
  computeKeyFingerprint,
  decryptStructured,
  deriveAllSubKeyFingerprints,
  deriveSubKey,
  encryptStructured,
  preflightVerifyCiphertexts
} from './sdkCrypto'
import { convertXor3ToShamir3of5, reconstructKeyAuto, splitShamir } from './shamir'
import {
  KeyVaultError,
  type ArchiveScryptParams,
  type EncryptedBlob,
  type KeyCategory,
  type KeyScope,
  type KeyShareMode,
  type KeyVaultArchiveFile,
  type KeyVaultArchivePayload,
  type KeyVaultAuditEntry,
  type KeyVaultRecentFile,
  type KeyVaultRecord,
  type KeyVaultRecordSecret,
  type KeyVaultRecordSummary,
  type KeyVaultSettings,
  type KeyVaultStatus,
  type PreflightCiphertextEntry,
  type PreflightReport,
  type VaultUnlockMode
} from './types'

const MAX_FAILED_ATTEMPTS_BEFORE_LOCKOUT = 5
const LOCKOUT_DURATIONS_MS = [5000, 15000, 30000, 60000]
const MAX_RECENT_FILES = 12
const MAX_AUDIT_LOG_ENTRIES = 200
const ALLOWED_AUTO_LOCK_MINUTES = new Set([0, 1, 5, 15, 30])
const ALLOWED_CLIPBOARD_CLEAR_SECONDS = new Set([0, 15, 30, 60])
const VALID_MODES = new Set<KeyShareMode>(['shamir-3of5', 'xor-3of3'])
const VALID_SCOPES = new Set<KeyScope>(['root-hkdf', 'middleware', 'api', 'auth'])
const VALID_CATEGORIES = new Set<KeyCategory>(['middleware', 'api', 'auth'])
const VALID_RECORD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export const DEFAULT_KEY_VAULT_SETTINGS: KeyVaultSettings = {
  autoLockMinutes: 5,
  lockOnHide: true,
  clipboardClearSeconds: 30
}

/**
 * 内存中单条系统密钥记录的密文密封条目（非敏感元数据明文索引，分片与备注由 vaultKey 单独加密）。
 */
interface SealedRecordEntry {
  id: string
  systemName: string
  env: string
  mode: KeyShareMode
  scope: KeyScope
  keyVersion: string
  fingerprint: string
  derivedFingerprints?: Record<KeyCategory, string>
  shareCount: number
  shareLabels: string[]
  maskedShares: string[]
  tags: string[]
  hasNotes: boolean
  verifiedAt?: number
  createdAt: number
  updatedAt: number
  encryptedSecrets: EncryptedBlob
}

/**
 * 按 vaultId 持久化的解锁失败退避锁定条目。
 */
export type KeyVaultLockoutEntry = {
  failedAttempts: number
  lockedUntil: number
}

/**
 * 保险箱解锁失败退避状态的持久化适配器。
 */
export type KeyVaultLockoutStoreAdapter = {
  getAll(): Record<string, KeyVaultLockoutEntry>
  saveAll(data: Record<string, KeyVaultLockoutEntry>): void
}

/**
 * 最近打开保险箱文件列表的持久化适配器（仅保存路径与非敏感元数据）。
 */
export interface KeyVaultRecentStoreAdapter {
  getRecent(): KeyVaultRecentFile[]
  saveRecent(items: KeyVaultRecentFile[]): void
}

/**
 * 剪贴板敏感写入与按 SHA-256 哈希清理适配器。
 */
export interface KeyVaultClipboardAdapter {
  writeSensitiveText(text: string): boolean
  clearTextIfSha256Matches(expectedSha256: string): boolean
}

/**
 * 密钥保险箱服务构造依赖项（便于单元测试注入替身）。
 */
export interface KeyVaultServiceDeps {
  recentStore?: KeyVaultRecentStoreAdapter
  lockoutStore?: KeyVaultLockoutStoreAdapter
  clipboard?: KeyVaultClipboardAdapter
  now?: () => number
  scryptParams?: Omit<ArchiveScryptParams, 'algorithm' | 'salt'>
}

/**
 * 创建新离线保险箱输入参数。
 */
export interface CreateKeyVaultInput {
  filePath: string
  vaultName: string
  unlockMode: VaultUnlockMode
  masterPassword?: string
  confirmPassword?: string
  keyfilePath?: string
}

/**
 * 手动录入或编辑系统密钥记录输入参数。
 */
export interface UpsertKeyRecordInput {
  systemName: string
  env: string
  scope?: KeyScope
  keyVersion?: string
  shares: string[]
  tags?: string[]
  notes?: string
}

/**
 * 一键生成系统 Shamir 3-of-5 密钥输入参数。
 */
export interface GenerateSystemRecordInput {
  systemName: string
  env: string
  scope?: KeyScope
  keyVersion?: string
  tags?: string[]
  notes?: string
}

/**
 * 列表筛选查询参数。
 */
export interface KeyRecordListQuery {
  query?: string
  env?: string
  mode?: 'all' | KeyShareMode
  scope?: 'all' | KeyScope
}

/**
 * 创建基于插件数据目录的最近打开文件列表存储适配器。
 * @returns KeyVaultRecentStoreAdapter 实例。
 */
export function createFileRecentStoreAdapter(): KeyVaultRecentStoreAdapter {
  const getRecentFilePath = (): string =>
    path.join(getPluginDataPath('key-vault'), 'recent-vaults.json')

  return {
    /**
     * 读取最近打开的 .kvault 文件列表。
     * @returns 最近文件元数据数组（失败或不存在时返回空数组）。
     */
    getRecent(): KeyVaultRecentFile[] {
      try {
        const filePath = getRecentFilePath()
        if (!fs.existsSync(filePath)) return []
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
        if (!Array.isArray(raw)) return []
        return raw.filter(
          (item): item is KeyVaultRecentFile =>
            !!item &&
            typeof item.filePath === 'string' &&
            typeof item.vaultName === 'string' &&
            (item.unlockMode === 'password' || item.unlockMode === 'shamir-2of3') &&
            typeof item.lastOpenedAt === 'number'
        )
      } catch {
        return []
      }
    },
    /**
     * 持久化最近打开的 .kvault 文件元数据列表。
     * @param items 最近文件元数据数组。
     * @returns 无返回值。
     */
    saveRecent(items: KeyVaultRecentFile[]): void {
      try {
        const filePath = getRecentFilePath()
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.writeFileSync(filePath, `${JSON.stringify(items, null, 2)}\n`, 'utf8')
      } catch (error) {
        console.error('[KeyVault] 保存最近保险箱列表失败:', error)
      }
    }
  }
}

/**
 * 创建基于插件数据目录的持久化解锁退避状态存储适配器（0o600 权限）。
 * @returns KeyVaultLockoutStoreAdapter 实例。
 */
export function createFileLockoutStoreAdapter(): KeyVaultLockoutStoreAdapter {
  const getLockoutFilePath = (): string =>
    path.join(getPluginDataPath('key-vault'), 'lockout-state.json')

  return {
    /**
     * 读取按 vaultId 索引的失败计数与退避截止时间戳字典。
     * @returns 合法的锁定状态字典（文件缺失或损坏时返回空对象）。
     */
    getAll(): Record<string, KeyVaultLockoutEntry> {
      try {
        const filePath = getLockoutFilePath()
        if (!fs.existsSync(filePath)) return {}
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
        const sanitized: Record<string, KeyVaultLockoutEntry> = {}
        for (const [vaultId, entry] of Object.entries(raw)) {
          if (
            vaultId &&
            entry &&
            typeof entry === 'object' &&
            typeof (entry as Partial<KeyVaultLockoutEntry>).failedAttempts === 'number' &&
            Number.isFinite((entry as Partial<KeyVaultLockoutEntry>).failedAttempts) &&
            typeof (entry as Partial<KeyVaultLockoutEntry>).lockedUntil === 'number' &&
            Number.isFinite((entry as Partial<KeyVaultLockoutEntry>).lockedUntil)
          ) {
            sanitized[vaultId] = {
              failedAttempts: Math.max(
                0,
                Math.floor((entry as KeyVaultLockoutEntry).failedAttempts)
              ),
              lockedUntil: Math.max(0, (entry as KeyVaultLockoutEntry).lockedUntil)
            }
          }
        }
        return sanitized
      } catch {
        return {}
      }
    },
    /**
     * 持久化按 vaultId 索引的解锁退避状态字典。
     * @param data 待保存的锁定状态字典。
     * @returns 无返回值。
     */
    saveAll(data: Record<string, KeyVaultLockoutEntry>): void {
      try {
        const filePath = getLockoutFilePath()
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, {
          encoding: 'utf8',
          mode: 0o600
        })
      } catch (error) {
        console.error('[KeyVault] 保存解锁退避状态失败:', error)
      }
    }
  }
}

/**
 * 为长分片字符串生成默认脱敏预览文本，避免在摘要列表中暴露原始密钥分片。
 * @param share 原始分片文本。
 * @returns 脱敏后的预览字符串。
 */
export function maskSharePreview(share: string): string {
  if (!share) return ''
  if (share.startsWith('SHAMIR1:')) {
    const lastColon = share.lastIndexOf(':')
    const prefix = lastColon > 0 ? share.slice(0, lastColon + 1) : 'SHAMIR1:'
    const tail = share.slice(-6)
    return `${prefix}••••••••••••${tail}`
  }
  return `${share.slice(0, 4)}••••••••••••••••••••${share.slice(-4)}`
}

/**
 * 生成每片分片的部署用途说明标签。
 * @param mode 分片模式。
 * @param count 分片总数。
 * @returns 分片标签列表。
 */
function buildShareLabels(mode: KeyShareMode, count: number): string[] {
  if (mode === 'shamir-3of5') {
    return Array.from({ length: count }, (_, idx) =>
      idx < 3 ? `分片 #${idx + 1} · 线上部署（Azure DevOps）` : `分片 #${idx + 1} · 离线热备`
    )
  }
  const xorSlots = ['分片 #1（代码仓）', '分片 #2（配置文件）', '分片 #3（环境变量）']
  return Array.from({ length: count }, (_, idx) => xorSlots[idx] ?? `分片 #${idx + 1}`)
}

/**
 * 构造单条记录在内存加密密封时使用的 AAD 绑定字符串。
 * @param id 系统记录 ID。
 * @returns 内存记录 AAD 字符串。
 */
function getMemoryRecordAad(id: string): string {
  return `cai-key-vault:mem-record:v1:${id}`
}

/**
 * 计算文本的 SHA-256 小写十六进制摘要（用于安全剪贴板比对）。
 * @param text 原始字符串。
 * @returns 64 位小写十六进制摘要。
 */
function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 离线密钥保险箱核心服务：管理独立 .kvault 加密文件、Shamir/XOR 分片台账、HKDF 指纹、密文校验及内存生命周期。
 */
export class KeyVaultService {
  private recentStoreOverride: KeyVaultRecentStoreAdapter | null
  private lockoutStoreOverride: KeyVaultLockoutStoreAdapter | null
  private clipboard: KeyVaultClipboardAdapter | null
  private readonly now: () => number
  private readonly scryptParams?: Omit<ArchiveScryptParams, 'algorithm' | 'salt'>

  private activeFilePath: string | null = null
  private activeArchiveHeader: KeyVaultArchiveFile | null = null
  private activeFileDiskSha256: string | null = null
  private vaultKey: Buffer | null = null
  private recordsCache: Map<string, SealedRecordEntry> | null = null
  private auditLog: KeyVaultAuditEntry[] = []
  private activeSettings: KeyVaultSettings = { ...DEFAULT_KEY_VAULT_SETTINGS }
  private autoLockTimer: ReturnType<typeof setTimeout> | null = null
  private clipboardClearTimer: ReturnType<typeof setTimeout> | null = null
  private pendingClipboardSha256: string | null = null
  private stateRevision = 0
  private readonly lockedListeners = new Set<() => void>()

  /**
   * 构造离线密钥保险箱服务实例。
   * @param deps 可选最近列表、锁定存储、剪贴板、时钟与 scrypt 参数依赖。
   * @returns KeyVaultService 实例。
   */
  constructor(deps: KeyVaultServiceDeps = {}) {
    this.recentStoreOverride = deps.recentStore ?? null
    this.lockoutStoreOverride = deps.lockoutStore ?? null
    this.clipboard = deps.clipboard ?? null
    this.now = deps.now ?? (() => Date.now())
    this.scryptParams = deps.scryptParams
  }

  /**
   * 注入宿主剪贴板适配器。
   * @param clipboard 敏感剪贴板适配器实例。
   * @returns 无返回值。
   */
  public setClipboardAdapter(clipboard: KeyVaultClipboardAdapter): void {
    this.clipboard = clipboard
  }

  /**
   * 注册保险箱锁定事件监听器。
   * @param listener 锁定时执行的回调。
   * @returns 用于取消监听的清理函数。
   */
  public onLocked(listener: () => void): () => void {
    this.lockedListeners.add(listener)
    return () => {
      this.lockedListeners.delete(listener)
    }
  }

  /**
   * 判断保险箱当前是否处于已解锁状态。
   * @returns 已解锁且内存密钥与密封台账缓存就绪时返回 true。
   */
  public isUnlocked(): boolean {
    return (
      this.activeFilePath !== null &&
      this.activeArchiveHeader !== null &&
      this.vaultKey !== null &&
      this.recordsCache !== null
    )
  }

  /**
   * 获取当前密钥保险箱状态快照（绝不包含任何分片原文或主密钥）。
   * @returns 当前保险箱状态快照。
   */
  public getStatus(): KeyVaultStatus {
    const nowMs = this.now()
    const recentFiles = this.getRecentStore().getRecent()
    const activeVaultId = this.activeArchiveHeader?.vaultId ?? null

    const status: KeyVaultStatus = {
      hasActiveFile: !!this.activeFilePath && !!this.activeArchiveHeader,
      activeFilePath: this.activeFilePath,
      vaultName: this.activeArchiveHeader?.vaultName ?? null,
      vaultId: activeVaultId,
      unlockMode: this.activeArchiveHeader?.unlockMode ?? null,
      hasKeyfile: this.activeArchiveHeader?.hasKeyfile === true,
      archiveVersion: this.activeArchiveHeader?.version ?? null,
      unlocked: this.isUnlocked(),
      recordCount: this.recordsCache ? this.recordsCache.size : 0,
      settings: { ...this.activeSettings },
      recentFiles
    }

    // 即使在 closeVault + openVaultFile 之后，也按 vaultId 回显持久化的退避锁定状态。
    if (activeVaultId) {
      const lockout = this.getLockoutEntry(activeVaultId)
      if (lockout.lockedUntil > nowMs) {
        status.lockout = {
          lockedUntil: lockout.lockedUntil,
          remainingSeconds: Math.ceil((lockout.lockedUntil - nowMs) / 1000)
        }
      }
    }

    return status
  }

  /**
   * 创建全新的独立 .kvault 离线加密保险箱文件并直接进入已解锁工作台。
   * @param input 目标路径、名称、解锁模式、可选 Keyfile 及口令输入。
   * @returns 最新状态快照及（仅 shamir-2of3 模式下）一次性展示的 3 份共管分片。
   * @throws 当路径无效、两次口令不一致、Keyfile 非法或磁盘写入失败时抛错。
   */
  public async createVault(input: CreateKeyVaultInput): Promise<{
    status: KeyVaultStatus
    custodianShares?: string[]
  }> {
    const filePath = this.normalizeTargetFilePath(input?.filePath)
    const unlockMode: VaultUnlockMode =
      input?.unlockMode === 'shamir-2of3' ? 'shamir-2of3' : 'password'
    if (unlockMode === 'password' && input.masterPassword !== input.confirmPassword) {
      throw new KeyVaultError('两次输入的主密码不一致')
    }

    const revision = this.stateRevision
    const nowMs = this.now()
    const initialSettings: KeyVaultSettings = { ...DEFAULT_KEY_VAULT_SETTINGS }
    const trimmedName = typeof input?.vaultName === 'string' ? input.vaultName.trim() : ''
    const hasKeyfile =
      unlockMode === 'password' &&
      typeof input?.keyfilePath === 'string' &&
      input.keyfilePath.trim().length > 0
    const initialAuditLog: KeyVaultAuditEntry[] = [
      this.createAuditEntry(
        'vault_created',
        `创建离线保险箱：${trimmedName || '未命名'} (${unlockMode}${hasKeyfile ? ' + Keyfile' : ''})`
      )
    ]

    const created = await createArchiveFile({
      vaultName: input?.vaultName ?? '',
      unlockMode,
      masterPassword: input?.masterPassword,
      keyfilePath: input?.keyfilePath,
      payload: {
        version: 1,
        settings: initialSettings,
        records: [],
        auditLog: initialAuditLog
      },
      nowMs,
      scryptParams: this.scryptParams
    })

    let keptInMemory = false
    try {
      this.requireCurrentState(revision)
      // 新建或覆盖目标路径时不传 expectedPreviousSha256，并记录新文件的磁盘摘要。
      const nextSha256 = writeArchiveAtomically(filePath, created.archive)
      this.activeFilePath = filePath
      this.activeArchiveHeader = created.archive
      this.activeFileDiskSha256 = nextSha256
      this.activeSettings = initialSettings
      this.auditLog = initialAuditLog
      this.clearLockoutEntry(created.archive.vaultId)
      this.recordRecentFile(filePath, created.archive)
      this.activateUnlockedSession(created.vaultKey, new Map())
      keptInMemory = true
      return {
        status: this.getStatus(),
        ...(created.custodianShares ? { custodianShares: created.custodianShares } : {})
      }
    } finally {
      if (!keptInMemory) {
        created.vaultKey.fill(0)
      }
    }
  }

  /**
   * 打开一个已有的 .kvault 文件到解锁门禁界面（不自动解密）。
   * @param filePath 目标 .kvault 文件路径。
   * @returns 更新后的状态快照。
   * @throws 当文件不存在或格式非法时抛错。
   */
  public openVaultFile(filePath: string): KeyVaultStatus {
    const resolved = path.resolve(String(filePath ?? '').trim())
    const { archive: header, sha256 } = readArchiveFileWithHash(resolved)

    // 切换文件前先清除上一个保险箱的内存密钥和台账，绝不清除持久化退避记录。
    this.lockSession()
    this.activeFilePath = resolved
    this.activeArchiveHeader = header
    this.activeFileDiskSha256 = sha256
    this.activeSettings = { ...DEFAULT_KEY_VAULT_SETTINGS }
    this.recordRecentFile(resolved, header)

    return this.getStatus()
  }

  /**
   * 关闭当前保险箱文件并返回文件选择起始页（保留持久化退避锁定记录）。
   * @returns 重置后的状态快照。
   */
  public closeVault(): KeyVaultStatus {
    this.lockSession()
    this.activeFilePath = null
    this.activeArchiveHeader = null
    this.activeFileDiskSha256 = null
    this.activeSettings = { ...DEFAULT_KEY_VAULT_SETTINGS }
    return this.getStatus()
  }

  /**
   * 从最近打开记录中移除指定路径（不删除磁盘文件）。
   * @param filePath 要移除的文件路径。
   * @returns 更新后的状态快照。
   */
  public removeRecentFile(filePath: string): KeyVaultStatus {
    const resolved = path.resolve(String(filePath ?? ''))
    const store = this.getRecentStore()
    const next = store.getRecent().filter((item) => path.resolve(item.filePath) !== resolved)
    store.saveRecent(next)
    return this.getStatus()
  }

  /**
   * 在指定路径生成 256 位随机 Keyfile（.kvkey）双因素密钥文件。
   * @param targetPath 目标保存路径。
   * @returns 规范化后的最终文件路径。
   * @throws 当路径为空或写入失败时抛错。
   */
  public generateKeyfile(targetPath: string): string {
    return generateKeyfileFile(targetPath)
  }

  /**
   * 使用主密码（及可选 Keyfile）解锁当前选中的密码保护型 .kvault 保险箱。
   * @param masterPassword 用户输入的主密码。
   * @param keyfilePath 当保险箱启用 Keyfile 双因素保护时传入的 .kvkey 文件路径。
   * @returns 解锁后的状态快照。
   * @throws 当处于锁定退避期、缺少或无效 Keyfile、模式不匹配或主密码错误时抛错。
   */
  public async unlockWithPassword(
    masterPassword: string,
    keyfilePath?: string
  ): Promise<KeyVaultStatus> {
    const filePath = this.requireActiveFilePath()
    const revision = this.stateRevision
    if (this.activeArchiveHeader?.vaultId) {
      this.ensureNotLockedOut(this.activeArchiveHeader.vaultId)
    }

    const { archive: latestHeader, sha256 } = readArchiveFileWithHash(filePath)
    this.ensureNotLockedOut(latestHeader.vaultId)

    let unlocked: { vaultKey: Buffer; payload: KeyVaultArchivePayload }
    try {
      unlocked = await unlockArchiveWithPassword(latestHeader, masterPassword, keyfilePath)
    } catch (error) {
      this.requireCurrentState(revision)
      if (error instanceof KeyVaultError && error.code === 'WRONG_PASSWORD') {
        this.recordFailedAttempt(latestHeader.vaultId)
      }
      throw error
    }

    let keptInMemory = false
    try {
      this.requireCurrentState(revision)
      const cache = this.sealLoadedRecords(unlocked.vaultKey, unlocked.payload.records)
      this.activeArchiveHeader = latestHeader
      this.activeFileDiskSha256 = sha256
      this.activeSettings = this.normalizeSettings(unlocked.payload.settings)
      this.auditLog = this.normalizeAuditLog(unlocked.payload.auditLog)
      this.appendAuditEntry(
        'vault_unlocked',
        `解锁保险箱 (${latestHeader.hasKeyfile ? '主密码 + Keyfile' : '主密码'})`
      )
      this.clearLockoutEntry(latestHeader.vaultId)
      this.recordRecentFile(filePath, latestHeader)
      this.activateUnlockedSession(unlocked.vaultKey, cache)
      keptInMemory = true
      return this.getStatus()
    } finally {
      this.zeroRecords(unlocked.payload.records)
      if (!keptInMemory) {
        unlocked.vaultKey.fill(0)
      }
    }
  }

  /**
   * 使用至少 2 份共管 Shamir 分片解锁 2-of-3 共管型 .kvault 保险箱。
   * @param shares 用户输入的共管分片数组。
   * @returns 解锁后的状态快照。
   * @throws 当处于锁定退避期、分片不足或校验失败时抛错。
   */
  public unlockWithCustodianShares(shares: string[]): KeyVaultStatus {
    const filePath = this.requireActiveFilePath()
    const revision = this.stateRevision
    if (this.activeArchiveHeader?.vaultId) {
      this.ensureNotLockedOut(this.activeArchiveHeader.vaultId)
    }

    const { archive: latestHeader, sha256 } = readArchiveFileWithHash(filePath)
    this.ensureNotLockedOut(latestHeader.vaultId)

    let unlocked: { vaultKey: Buffer; payload: KeyVaultArchivePayload }
    try {
      unlocked = unlockArchiveWithShares(latestHeader, shares)
    } catch (error) {
      this.requireCurrentState(revision)
      if (!(error instanceof KeyVaultError && error.code === 'WRONG_UNLOCK_MODE')) {
        this.recordFailedAttempt(latestHeader.vaultId)
      }
      throw error
    }

    let keptInMemory = false
    try {
      this.requireCurrentState(revision)
      const cache = this.sealLoadedRecords(unlocked.vaultKey, unlocked.payload.records)
      this.activeArchiveHeader = latestHeader
      this.activeFileDiskSha256 = sha256
      this.activeSettings = this.normalizeSettings(unlocked.payload.settings)
      this.auditLog = this.normalizeAuditLog(unlocked.payload.auditLog)
      this.appendAuditEntry('vault_unlocked', '解锁保险箱 (2-of-3 共管分片)')
      this.clearLockoutEntry(latestHeader.vaultId)
      this.recordRecentFile(filePath, latestHeader)
      this.activateUnlockedSession(unlocked.vaultKey, cache)
      keptInMemory = true
      return this.getStatus()
    } finally {
      this.zeroRecords(unlocked.payload.records)
      if (!keptInMemory) {
        unlocked.vaultKey.fill(0)
      }
    }
  }

  /**
   * 立即锁定当前保险箱并擦除内存中的主密钥、密封缓存及审计日志。
   * @returns 锁定后的状态快照。
   */
  public lock(): KeyVaultStatus {
    this.lockSession()
    return this.getStatus()
  }

  /**
   * 同步撤销会话、清空内存密钥与审计日志并通知所有监听视图进入锁定状态。
   * @returns 无返回值。
   */
  public lockSession(): void {
    this.stateRevision++
    this.clearAutoLockTimer()
    if (this.vaultKey) {
      this.vaultKey.fill(0)
      this.vaultKey = null
    }
    if (this.recordsCache) {
      this.recordsCache.clear()
      this.recordsCache = null
    }
    this.auditLog = []
    for (const listener of this.lockedListeners) {
      try {
        listener()
      } catch {
        // 忽略单个视图通知失败，保证锁定与清零流程完整执行。
      }
    }
  }

  /**
   * 当插件视图离开前台时，按设置自动锁定保险箱并清理定时任务。
   * @returns 无返回值。
   */
  public handlePluginHidden(): void {
    if (this.activeSettings.lockOnHide) {
      this.lockSession()
    }
  }

  /**
   * 在应用退出时清零内存密钥、清除定时器并回收敏感剪贴板内容。
   * @returns 无返回值。
   */
  public cleanup(): void {
    this.lockSession()
    this.clearSensitiveClipboard()
  }

  /**
   * 获取当前已解锁保险箱的加密安全审计日志（按时间倒序/最新优先返回浅拷贝）。
   * @returns 审计日志条目数组。
   * @throws 当保险箱未解锁时抛错。
   */
  public getAuditLog(): KeyVaultAuditEntry[] {
    this.requireUnlockedCache()
    this.touchActivity()
    return this.auditLog.map((entry) => ({ ...entry }))
  }

  /**
   * 查询已解锁保险箱中的系统密钥记录摘要列表（不含任何分片原文）。
   * @param query 搜索关键词及环境/模式/作用域筛选参数。
   * @returns 过滤排序后的摘要列表、各维度计数与总条数。
   * @throws 当保险箱未解锁时抛错。
   */
  public listRecords(query: KeyRecordListQuery = {}): {
    records: KeyVaultRecordSummary[]
    envs: string[]
    counts: { all: number; shamir: number; xor: number }
    total: number
  } {
    const cache = this.requireUnlockedCache()
    this.touchActivity()

    const allEntries = Array.from(cache.values())
    const envSet = new Set<string>()
    let shamirCount = 0
    let xorCount = 0
    for (const entry of allEntries) {
      envSet.add(entry.env)
      if (entry.mode === 'shamir-3of5') shamirCount++
      else xorCount++
    }

    const keyword = typeof query.query === 'string' ? query.query.trim().toLowerCase() : ''
    const envFilter = typeof query.env === 'string' ? query.env.trim() : 'all'
    const modeFilter = query.mode ?? 'all'
    const scopeFilter = query.scope ?? 'all'

    // 仅基于非敏感索引字段匹配搜索关键词，避免在列表检索时解密全部记录秘密。
    const filtered = allEntries
      .filter((entry) => {
        if (envFilter && envFilter !== 'all' && entry.env !== envFilter) return false
        if (modeFilter !== 'all' && entry.mode !== modeFilter) return false
        if (scopeFilter !== 'all' && entry.scope !== scopeFilter) return false
        if (!keyword) return true

        const haystack = [
          entry.systemName,
          entry.env,
          entry.scope,
          entry.keyVersion,
          entry.fingerprint,
          ...entry.tags
        ]
          .join('\n')
          .toLowerCase()
        return haystack.includes(keyword)
      })
      .sort((a, b) => {
        const sysCmp = a.systemName.localeCompare(b.systemName)
        if (sysCmp !== 0) return sysCmp
        const envCmp = a.env.localeCompare(b.env)
        if (envCmp !== 0) return envCmp
        return b.updatedAt - a.updatedAt
      })
      .map((entry) => this.toSummary(entry))

    return {
      records: filtered,
      envs: Array.from(envSet).sort(),
      counts: {
        all: allEntries.length,
        shamir: shamirCount,
        xor: xorCount
      },
      total: allEntries.length
    }
  }

  /**
   * 按需解密单条系统记录的明文分片与备注内容。
   * @param id 系统记录 ID。
   * @returns 包含分片数组、分片用途标签和备注的对象。
   * @throws 当保险箱未解锁或记录不存在时抛错。
   */
  public getRecordSecrets(id: string): KeyVaultRecordSecret {
    const cache = this.requireUnlockedCache()
    const entry = this.requireRecord(cache, id)
    this.touchActivity()

    const secret = this.withDecryptedRecordSecrets(entry, ({ shares, notes }) => ({
      id: entry.id,
      shares: [...shares],
      shareLabels: [...entry.shareLabels],
      notes
    }))
    this.appendAuditEntry(
      'secrets_revealed',
      `查看明文分片与备注：${entry.systemName} (${entry.env})`
    )
    return secret
  }

  /**
   * 为指定系统与环境生成随机 256 位主密钥，并拆分保存为 Shamir 3-of-5 分片及指纹。
   * @param input 系统名、环境名、作用域与版本元数据。
   * @returns 新建记录的安全摘要。
   * @throws 当保险箱未解锁、参数非法或写盘失败时抛错。
   */
  public generateSystemRecord(input: GenerateSystemRecordInput): KeyVaultRecordSummary {
    const masterKey = crypto.randomBytes(32)
    let shares: string[] = []
    try {
      shares = splitShamir(masterKey, 5, 3)
      return this.createRecordInternal(
        {
          systemName: input.systemName,
          env: input.env,
          scope: input.scope ?? 'root-hkdf',
          keyVersion: input.keyVersion,
          shares,
          tags: input.tags,
          notes: input.notes
        },
        'record_generated'
      )
    } finally {
      masterKey.fill(0)
      shares.fill('')
    }
  }

  /**
   * 手动录入一条系统分片记录，自动校验分片可还原性、计算指纹并加密持久化到当前 .kvault 文件。
   * @param input 系统分片记录输入。
   * @returns 新建记录的安全摘要。
   * @throws 当保险箱未解锁、分片校验失败或写盘失败时抛错。
   */
  public createRecord(input: UpsertKeyRecordInput): KeyVaultRecordSummary {
    return this.createRecordInternal(input, 'record_created')
  }

  /**
   * 更新已有系统分片记录并原子重写入当前 .kvault 文件。
   * @param id 待更新记录 ID。
   * @param input 更新后的系统分片字段。
   * @returns 更新后的安全摘要。
   * @throws 当记录不存在、分片校验失败或写盘失败时抛错。
   */
  public updateRecord(id: string, input: UpsertKeyRecordInput): KeyVaultRecordSummary {
    const cache = this.requireUnlockedCache()
    const vaultKey = this.requireUnlockedKey()
    const existing = this.requireRecord(cache, id)
    const nowMs = this.now()
    const updatedRecord = this.buildValidatedRecord(id, input, existing.createdAt, nowMs)
    updatedRecord.verifiedAt = existing.verifiedAt

    let sealedUpdated: SealedRecordEntry
    try {
      sealedUpdated = this.sealRecord(vaultKey, updatedRecord)
    } finally {
      this.zeroRecords([updatedRecord])
    }

    const auditSnapshot = [...this.auditLog]
    cache.set(id, sealedUpdated)
    this.appendAuditEntry(
      'record_updated',
      `更新系统密钥：${sealedUpdated.systemName} (${sealedUpdated.env}, ${sealedUpdated.scope})`
    )
    try {
      this.persistUnlockedArchive()
    } catch (error) {
      cache.set(id, existing)
      this.auditLog = auditSnapshot
      throw error
    }

    this.touchActivity()
    return this.toSummary(sealedUpdated)
  }

  /**
   * 删除指定系统密钥记录并持久化。
   * @param id 记录 ID。
   * @returns 删除成功返回 true。
   * @throws 当记录不存在或写盘失败时抛错。
   */
  public deleteRecord(id: string): boolean {
    const cache = this.requireUnlockedCache()
    const existing = this.requireRecord(cache, id)
    const auditSnapshot = [...this.auditLog]

    cache.delete(id)
    this.appendAuditEntry(
      'record_deleted',
      `删除系统密钥：${existing.systemName} (${existing.env})`
    )
    try {
      this.persistUnlockedArchive()
    } catch (error) {
      cache.set(id, existing)
      this.auditLog = auditSnapshot
      throw error
    }

    this.touchActivity()
    return true
  }

  /**
   * 将存量 xor-3of3 记录在内存中无损转换为 shamir-3of5，确保还原后的 256 位主密钥与指纹逐比特一致。
   * @param id 存量 XOR 记录 ID。
   * @returns 升级后的安全摘要。
   * @throws 当记录已是 Shamir 模式或转换自检失败时抛错。
   */
  public upgradeRecordToShamir(id: string): KeyVaultRecordSummary {
    const cache = this.requireUnlockedCache()
    const vaultKey = this.requireUnlockedKey()
    const existing = this.requireRecord(cache, id)
    if (existing.mode !== 'xor-3of3') {
      throw new KeyVaultError('该记录已经是 Shamir 3-of-5 模式，无需转换', 'ALREADY_SHAMIR')
    }

    const upgradedEntry = this.withDecryptedRecordSecrets(existing, ({ shares, notes }) => {
      const converted = convertXor3ToShamir3of5(shares)
      const convertedShares = converted.shares
      try {
        if (converted.fingerprint !== existing.fingerprint) {
          throw new KeyVaultError(
            '转换后密钥指纹不一致，已中止升级',
            'CONVERSION_SELF_CHECK_FAILED'
          )
        }
        const transientRecord: KeyVaultRecord = {
          id: existing.id,
          systemName: existing.systemName,
          env: existing.env,
          mode: 'shamir-3of5',
          scope: existing.scope,
          keyVersion: existing.keyVersion,
          fingerprint: existing.fingerprint,
          ...(existing.derivedFingerprints
            ? { derivedFingerprints: { ...existing.derivedFingerprints } }
            : {}),
          shares: convertedShares,
          tags: [...existing.tags],
          notes,
          ...(existing.verifiedAt !== undefined ? { verifiedAt: existing.verifiedAt } : {}),
          createdAt: existing.createdAt,
          updatedAt: this.now()
        }
        try {
          return this.sealRecord(vaultKey, transientRecord)
        } finally {
          this.zeroRecords([transientRecord])
        }
      } finally {
        convertedShares.fill('')
      }
    })

    const auditSnapshot = [...this.auditLog]
    cache.set(id, upgradedEntry)
    this.appendAuditEntry(
      'record_upgraded',
      `升级分片为 Shamir 3-of-5：${upgradedEntry.systemName} (${upgradedEntry.env})`
    )
    try {
      this.persistUnlockedArchive()
    } catch (error) {
      cache.set(id, existing)
      this.auditLog = auditSnapshot
      throw error
    }

    this.touchActivity()
    return this.toSummary(upgradedEntry)
  }

  /**
   * 使用指定记录的密钥加密明文，生成携带系统/环境/类别/8 位指纹的 KV1 结构化密文。
   * @param params 目标记录 ID、待加密明文及目标密钥类别。
   * @returns 生成的结构化密文与实际使用的密钥指纹。
   * @throws 当记录不存在、类别不兼容或加密失败时抛错。
   */
  public encryptWithRecord(params: { id: string; plaintext: string; category: KeyCategory }): {
    ciphertext: string
    fingerprint: string
  } {
    const cache = this.requireUnlockedCache()
    const entry = this.requireRecord(cache, params.id)
    const category = this.requireValidCategory(params.category)
    if (entry.scope !== 'root-hkdf' && entry.scope !== category) {
      throw new KeyVaultError(
        `该记录作用域为 ${entry.scope}，不能用于加密 ${category} 类别密文`,
        'CATEGORY_MISMATCH'
      )
    }

    const activeKey = this.deriveEffectiveKeyForRecord(entry, category)
    try {
      const fingerprint = computeKeyFingerprint(activeKey)
      const ciphertext = encryptStructured(activeKey, params.plaintext, {
        system: entry.systemName,
        env: entry.env,
        category
      })
      this.touchActivity()
      return { ciphertext, fingerprint }
    } finally {
      activeKey.fill(0)
    }
  }

  /**
   * 使用指定记录的密钥试解密一条线上或测试密文，校验通过后记录本次验真时间戳。
   * @param params 目标记录 ID、密文及期望业务类别。
   * @returns 解密后的明文、格式标识与指纹。
   * @throws 当上下文防呆校验失败或 AES-GCM 解密失败时抛错。
   */
  public verifyWithRecord(params: { id: string; ciphertext: string; category: KeyCategory }): {
    plaintext: string
    format: 'kv1' | 'legacy'
    fingerprint: string
    verifiedAt: number
  } {
    const cache = this.requireUnlockedCache()
    const entry = this.requireRecord(cache, params.id)
    const category = this.requireValidCategory(params.category)
    const keyCategoryForSubkey: KeyCategory = entry.scope === 'root-hkdf' ? category : entry.scope
    const activeKey = this.deriveEffectiveKeyForRecord(entry, keyCategoryForSubkey)

    try {
      const decrypted = decryptStructured(activeKey, params.ciphertext, {
        system: entry.systemName,
        env: entry.env,
        category
      })
      const verifiedAt = this.now()
      const updated: SealedRecordEntry = { ...entry, verifiedAt }
      const auditSnapshot = [...this.auditLog]
      cache.set(entry.id, updated)
      this.appendAuditEntry(
        'ciphertext_verified',
        `验真线上密文成功：${entry.systemName} (${entry.env}, ${category})`
      )
      try {
        this.persistUnlockedArchive()
      } catch (error) {
        cache.set(entry.id, entry)
        this.auditLog = auditSnapshot
        throw error
      }
      this.touchActivity()
      return { ...decrypted, verifiedAt }
    } finally {
      activeKey.fill(0)
    }
  }

  /**
   * 对指定系统记录执行批量密文干跑预检，汇总全部失败原因与指纹差异。
   * @param params 目标记录 ID、期望业务类别与配置项列表。
   * @returns 完整预检汇总报告。
   */
  public preflightWithRecord(params: {
    id: string
    category: KeyCategory
    entries: PreflightCiphertextEntry[]
  }): PreflightReport {
    const cache = this.requireUnlockedCache()
    const entry = this.requireRecord(cache, params.id)
    const category = this.requireValidCategory(params.category)
    const keyCategoryForSubkey: KeyCategory = entry.scope === 'root-hkdf' ? category : entry.scope
    const activeKey = this.deriveEffectiveKeyForRecord(entry, keyCategoryForSubkey)

    try {
      const report = preflightVerifyCiphertexts(
        activeKey,
        Array.isArray(params.entries) ? params.entries : [],
        {
          system: entry.systemName,
          env: entry.env,
          category
        }
      )
      this.touchActivity()
      return report
    } finally {
      activeKey.fill(0)
    }
  }

  /**
   * 批量导入回笼或初始化导出的系统分片 JSON（支持 60+ 系统一次导入），并一次性原子写盘。
   * @param params JSON 文本或数组及冲突策略（skip 或 overwrite）。
   * @returns 导入统计（新增数、覆盖数、跳过数及单条校验错误明细）。
   * @throws 当 JSON 顶层结构不可识别或写盘失败时抛错。
   */
  public batchImportRecords(params: { rawJson: string; conflictStrategy?: 'skip' | 'overwrite' }): {
    imported: number
    updated: number
    skipped: number
    errors: { index: number; systemName?: string; reason: string }[]
  } {
    const cache = this.requireUnlockedCache()
    const vaultKey = this.requireUnlockedKey()
    const conflictStrategy = params.conflictStrategy === 'overwrite' ? 'overwrite' : 'skip'

    let parsed: unknown
    try {
      parsed = JSON.parse(String(params.rawJson ?? ''))
    } catch {
      throw new KeyVaultError('导入内容不是合法的 JSON 格式', 'INVALID_IMPORT_JSON')
    }

    const rawItems: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === 'object' &&
          Array.isArray((parsed as { records?: unknown[] }).records)
        ? (parsed as { records: unknown[] }).records
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { systems?: unknown[] }).systems)
          ? (parsed as { systems: unknown[] }).systems
          : (() => {
              throw new KeyVaultError(
                '批量导入 JSON 必须为数组，或包含 records / systems 数组字段',
                'INVALID_IMPORT_JSON'
              )
            })()

    const identityIndex = new Map<string, SealedRecordEntry>()
    for (const existing of cache.values()) {
      identityIndex.set(this.buildRecordIdentityKey(existing), existing)
    }

    const snapshot = new Map(cache)
    const auditSnapshot = [...this.auditLog]
    const nowMs = this.now()
    let imported = 0
    let updated = 0
    let skipped = 0
    const errors: { index: number; systemName?: string; reason: string }[] = []

    for (let i = 0; i < rawItems.length; i++) {
      const row = rawItems[i] as Record<string, unknown> | null
      const candidateSystem =
        row && typeof row === 'object'
          ? String(row.systemName ?? row.system ?? '').trim()
          : undefined
      try {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          throw new KeyVaultError('记录项必须为对象')
        }
        const input: UpsertKeyRecordInput = {
          systemName: String(row.systemName ?? row.system ?? ''),
          env: String(row.env ?? ''),
          scope: (typeof row.scope === 'string' ? row.scope : 'root-hkdf') as KeyScope,
          keyVersion: typeof row.keyVersion === 'string' ? row.keyVersion : 'v1',
          shares: Array.isArray(row.shares) ? row.shares.map((s) => String(s ?? '')) : [],
          tags: Array.isArray(row.tags) ? row.tags.map((t) => String(t ?? '')) : [],
          notes: typeof row.notes === 'string' ? row.notes : ''
        }

        const validated = this.buildValidatedRecord(crypto.randomUUID(), input, nowMs, nowMs)
        let sealed: SealedRecordEntry
        try {
          const identityKey = this.buildRecordIdentityKey(validated)
          const existing = identityIndex.get(identityKey)

          if (existing) {
            if (conflictStrategy === 'skip') {
              skipped += 1
              continue
            }
            validated.id = existing.id
            validated.createdAt = existing.createdAt
            validated.verifiedAt = existing.verifiedAt
            sealed = this.sealRecord(vaultKey, validated)
            cache.set(existing.id, sealed)
            identityIndex.set(identityKey, sealed)
            updated += 1
          } else {
            sealed = this.sealRecord(vaultKey, validated)
            cache.set(sealed.id, sealed)
            identityIndex.set(identityKey, sealed)
            imported += 1
          }
        } finally {
          this.zeroRecords([validated])
        }
      } catch (error) {
        errors.push({
          index: i,
          ...(candidateSystem ? { systemName: candidateSystem } : {}),
          reason: error instanceof Error ? error.message : String(error)
        })
      }
    }

    if (imported > 0 || updated > 0) {
      this.appendAuditEntry(
        'batch_imported',
        `批量导入系统台账：新增 ${imported}，更新 ${updated}，跳过 ${skipped}`
      )
      try {
        this.persistUnlockedArchive()
      } catch (error) {
        // 写盘失败时完整回滚缓存与审计日志快照，保持内存与磁盘一致。
        this.recordsCache = snapshot
        this.auditLog = auditSnapshot
        throw error
      }
    }

    this.touchActivity()
    return { imported, updated, skipped, errors }
  }

  /**
   * 生成符合 Azure DevOps Variable Groups 建组结构的线上分片导出 JSON。
   * 仅导出前 3 份线上部署分片（严格剔除第 4、5 份离线热备分片）。
   * @param params 可选记录 ID 过滤与环境过滤。
   * @returns 导出的变量组列表及序列化的 JSON 文本。
   * @throws 当未解锁或写盘持久化审计日志失败时抛错。
   */
  public exportAzureDevOpsVariableGroups(
    params: {
      ids?: string[]
      env?: string
    } = {}
  ): {
    count: number
    groups: Record<string, unknown>[]
    jsonText: string
  } {
    const cache = this.requireUnlockedCache()
    this.touchActivity()

    const idSet = Array.isArray(params.ids) && params.ids.length > 0 ? new Set(params.ids) : null
    const envFilter = typeof params.env === 'string' ? params.env.trim() : 'all'

    const selected = Array.from(cache.values())
      .filter((entry) => {
        if (idSet && !idSet.has(entry.id)) return false
        if (envFilter && envFilter !== 'all' && entry.env !== envFilter) return false
        return true
      })
      .sort((a, b) => a.systemName.localeCompare(b.systemName) || a.env.localeCompare(b.env))

    const groups = selected.map((entry) =>
      this.withDecryptedRecordSecrets(entry, ({ shares }) => {
        // 安全边界：仅取前 3 片（线上部署），绝对不把离线热备分片 #4/#5 导出到流水线变量组。
        const onlineShares = shares.slice(0, 3)
        const variables: Record<string, { value: string; isSecret: boolean }> = {
          KeyVault_Mode: { value: entry.mode, isSecret: false },
          KeyVault_Scope: { value: entry.scope, isSecret: false },
          KeyVault_Version: { value: entry.keyVersion, isSecret: false },
          KeyVault_Fingerprint: { value: entry.fingerprint, isSecret: false }
        }
        if (entry.derivedFingerprints) {
          variables.KeyVault_Fingerprint_Middleware = {
            value: entry.derivedFingerprints.middleware,
            isSecret: false
          }
          variables.KeyVault_Fingerprint_Api = {
            value: entry.derivedFingerprints.api,
            isSecret: false
          }
          variables.KeyVault_Fingerprint_Auth = {
            value: entry.derivedFingerprints.auth,
            isSecret: false
          }
        }
        onlineShares.forEach((share, idx) => {
          variables[`KeyVault_Share${idx + 1}`] = { value: share, isSecret: true }
        })

        return {
          name: `kv-${entry.systemName}-${entry.env}-${entry.scope}-${entry.keyVersion}`,
          type: 'Vsts',
          description: `Online 3 shares for ${entry.systemName} (${entry.env}, ${entry.scope}, ${entry.mode}). Offline hot spares excluded.`,
          variables
        }
      })
    )

    const auditSnapshot = [...this.auditLog]
    this.appendAuditEntry('ado_exported', `导出 Azure DevOps 变量组 (${groups.length} 个系统)`)
    try {
      this.persistUnlockedArchive()
    } catch (error) {
      this.auditLog = auditSnapshot
      throw error
    }

    return {
      count: groups.length,
      groups,
      jsonText: `${JSON.stringify({ exportedAt: new Date(this.now()).toISOString(), groups }, null, 2)}\n`
    }
  }

  /**
   * 导出当前已解锁台账的独立加密备份副本（使用全新 vaultId 和新主密钥重新封装）。
   * @param input 目标路径、解锁模式、可选主密码及可选 Keyfile 路径。
   * @returns 导出的文件路径与可选 2-of-3 共管分片。
   * @throws 当未解锁、密码不符合要求、Keyfile 非法或写入失败时抛错。
   */
  public async exportVaultCopy(input: {
    targetPath: string
    unlockMode: VaultUnlockMode
    masterPassword?: string
    confirmPassword?: string
    keyfilePath?: string
  }): Promise<{ filePath: string; custodianShares?: string[] }> {
    const cache = this.requireUnlockedCache()
    const vaultKey = this.requireUnlockedKey()
    const header = this.requireActiveHeader()
    const targetPath = this.normalizeTargetFilePath(input.targetPath)
    const unlockMode: VaultUnlockMode =
      input.unlockMode === 'shamir-2of3' ? 'shamir-2of3' : 'password'
    if (unlockMode === 'password' && input.masterPassword !== input.confirmPassword) {
      throw new KeyVaultError('两次输入的主密码不一致')
    }

    const revision = this.stateRevision
    const unsealedRecords = this.unsealRecords(vaultKey, cache)
    let copy: Awaited<ReturnType<typeof createArchiveFile>>
    try {
      copy = await createArchiveFile({
        vaultName: header.vaultName,
        unlockMode,
        masterPassword: input.masterPassword,
        keyfilePath: input.keyfilePath,
        payload: {
          version: 1,
          settings: { ...this.activeSettings },
          records: unsealedRecords,
          auditLog: this.auditLog.map((entry) => ({ ...entry }))
        },
        nowMs: this.now(),
        scryptParams: this.scryptParams
      })
    } finally {
      this.zeroRecords(unsealedRecords)
    }

    try {
      this.requireCurrentState(revision)
      writeArchiveAtomically(targetPath, copy.archive)
      const hasKeyfile =
        unlockMode === 'password' &&
        typeof input.keyfilePath === 'string' &&
        input.keyfilePath.trim().length > 0
      const auditSnapshot = [...this.auditLog]
      this.appendAuditEntry(
        'backup_exported',
        `导出独立加密备份副本 (${unlockMode}${hasKeyfile ? ' + Keyfile' : ''})`
      )
      try {
        this.persistUnlockedArchive()
      } catch (error) {
        this.auditLog = auditSnapshot
        throw error
      }
      this.touchActivity()
      return {
        filePath: targetPath,
        ...(copy.custodianShares ? { custodianShares: copy.custodianShares } : {})
      }
    } finally {
      copy.vaultKey.fill(0)
    }
  }

  /**
   * 为当前保险箱执行完整 DEK 轮换并切换解锁模式或 Keyfile（password <-> shamir-2of3），需先验证当前凭据。
   * @param input 当前解锁凭据（含可选旧 Keyfile）、目标模式、新主密码及可选新 Keyfile。
   * @returns 更新后状态与新生成的 2-of-3 分片（仅切换至 shamir-2of3 时返回）。
   * @throws 当未解锁、原凭据验证失败、新密码或 Keyfile 无效或写入失败时抛错。
   */
  public async rekeyVault(input: {
    currentPassword?: string
    currentKeyfilePath?: string
    currentShares?: string[]
    nextUnlockMode: VaultUnlockMode
    newPassword?: string
    confirmPassword?: string
    nextKeyfilePath?: string
  }): Promise<{ status: KeyVaultStatus; custodianShares?: string[] }> {
    const filePath = this.requireActiveFilePath()
    const header = this.requireActiveHeader()
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()
    const revision = this.stateRevision

    // 敏感重封装前重新验证原主密码（含原 Keyfile）或原共管分片，防止他人借已解锁窗口篡改入口凭据。
    if (header.unlockMode === 'password') {
      const verified = await unlockArchiveWithPassword(
        header,
        String(input.currentPassword ?? ''),
        input.currentKeyfilePath
      )
      let match = false
      try {
        match = verified.vaultKey.equals(vaultKey)
      } finally {
        verified.vaultKey.fill(0)
        this.zeroRecords(verified.payload.records)
      }
      this.requireCurrentState(revision)
      if (!match) {
        throw new KeyVaultError('当前主密码错误', 'WRONG_PASSWORD')
      }
    } else {
      const verified = unlockArchiveWithShares(
        header,
        Array.isArray(input.currentShares) ? input.currentShares : []
      )
      let match = false
      try {
        match = verified.vaultKey.equals(vaultKey)
      } finally {
        verified.vaultKey.fill(0)
        this.zeroRecords(verified.payload.records)
      }
      this.requireCurrentState(revision)
      if (!match) {
        throw new KeyVaultError('当前共管分片验证失败', 'WRONG_SHARES')
      }
    }

    const nextMode: VaultUnlockMode =
      input.nextUnlockMode === 'shamir-2of3' ? 'shamir-2of3' : 'password'
    if (nextMode === 'password' && input.newPassword !== input.confirmPassword) {
      throw new KeyVaultError('两次输入的新主密码不一致')
    }

    const nextKeyfilePath = nextMode === 'password' ? input.nextKeyfilePath : undefined
    const hasNextKeyfile = typeof nextKeyfilePath === 'string' && nextKeyfilePath.trim().length > 0
    const nextAuditLog = [
      this.createAuditEntry(
        'vault_rekeyed',
        `重封装保险箱解锁凭据 (${nextMode}${hasNextKeyfile ? ' + Keyfile' : ''})`
      ),
      ...this.auditLog
    ].slice(0, MAX_AUDIT_LOG_ENTRIES)

    const plainRecords = this.unsealRecords(vaultKey, cache)
    let rekeyed: Awaited<ReturnType<typeof rekeyArchive>>
    try {
      rekeyed = await rekeyArchive({
        archive: header,
        vaultKey,
        payload: {
          version: 1,
          settings: { ...this.activeSettings },
          records: plainRecords,
          auditLog: nextAuditLog
        },
        nextMode,
        nextPassword: input.newPassword,
        keyfilePath: nextKeyfilePath,
        nowMs: this.now(),
        scryptParams: this.scryptParams
      })
    } finally {
      this.zeroRecords(plainRecords)
    }

    let keptNextKey = false
    try {
      this.requireCurrentState(revision)

      // 使用旧 vaultKey 逐条解封后再以新轮换出的 DEK 重密封，全部成功后原子替换磁盘文件。
      const nextCache = new Map<string, SealedRecordEntry>()
      for (const entry of cache.values()) {
        this.unsealRecordWithKey(vaultKey, entry, ({ shares, notes }) => {
          const transient: KeyVaultRecord = {
            id: entry.id,
            systemName: entry.systemName,
            env: entry.env,
            mode: entry.mode,
            scope: entry.scope,
            keyVersion: entry.keyVersion,
            fingerprint: entry.fingerprint,
            ...(entry.derivedFingerprints
              ? { derivedFingerprints: { ...entry.derivedFingerprints } }
              : {}),
            shares: [...shares],
            tags: [...entry.tags],
            notes,
            ...(entry.verifiedAt !== undefined ? { verifiedAt: entry.verifiedAt } : {}),
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt
          }
          try {
            nextCache.set(entry.id, this.sealRecord(rekeyed.nextVaultKey, transient))
          } finally {
            this.zeroRecords([transient])
          }
        })
      }

      const nextSha256 = writeArchiveAtomically(filePath, rekeyed.archive, {
        expectedPreviousSha256: this.activeFileDiskSha256 ?? undefined
      })
      this.activeFileDiskSha256 = nextSha256
      this.activeArchiveHeader = rekeyed.archive
      this.auditLog = nextAuditLog
      this.recordRecentFile(filePath, rekeyed.archive)
      // 激活新会话时自动清零旧 DEK 并接管新 DEK 与新密封缓存。
      this.activateUnlockedSession(rekeyed.nextVaultKey, nextCache)
      keptNextKey = true

      return {
        status: this.getStatus(),
        ...(rekeyed.custodianShares ? { custodianShares: rekeyed.custodianShares } : {})
      }
    } finally {
      if (!keptNextKey) {
        rekeyed.nextVaultKey.fill(0)
      }
    }
  }

  /**
   * 导出零依赖 Node.js 应急解密脚本到指定文件路径。
   * @param targetPath 目标脚本路径（如 decrypt-kvault.mjs）。
   * @returns 实际写入的文件路径。
   * @throws 当路径为空或写盘失败时抛错。
   */
  public exportRecoveryScript(targetPath: string): string {
    const trimmed = typeof targetPath === 'string' ? targetPath.trim() : ''
    if (!trimmed) {
      throw new KeyVaultError('请选择应急解密脚本保存路径', 'INVALID_PATH')
    }
    const resolved = path.resolve(trimmed.endsWith('.mjs') ? trimmed : `${trimmed}.mjs`)
    fs.mkdirSync(path.dirname(resolved), { recursive: true })
    fs.writeFileSync(resolved, buildStandaloneRecoveryScript(), 'utf8')
    return resolved
  }

  /**
   * 复制指定记录的单份分片到系统剪贴板，并在设置时长后自动校验哈希清理。
   * @param id 系统记录 ID。
   * @param shareIndex 分片下标（0-based）。
   * @returns 复制结果及自动清理秒数。
   * @throws 当记录不存在、下标越界或剪贴板不可用时抛错。
   */
  public copyShare(id: string, shareIndex: number): { copied: true; autoClearSeconds: number } {
    const cache = this.requireUnlockedCache()
    const entry = this.requireRecord(cache, id)
    if (!Number.isInteger(shareIndex) || shareIndex < 0 || shareIndex >= entry.shareCount) {
      throw new KeyVaultError('分片编号无效')
    }
    this.touchActivity()
    const result = this.withDecryptedRecordSecrets(entry, ({ shares }) => {
      if (shareIndex >= shares.length) {
        throw new KeyVaultError('分片编号无效')
      }
      return this.writeSensitiveToClipboard(shares[shareIndex])
    })
    this.appendAuditEntry(
      'share_copied',
      `复制系统分片 #${shareIndex + 1}：${entry.systemName} (${entry.env})`
    )
    return result
  }

  /**
   * 复制其他敏感文本（如生成出来的测试/共管分片）并纳入剪贴板定时自动清理。
   * @param text 待复制的敏感文本。
   * @returns 复制结果及自动清理秒数。
   * @throws 当文本为空或剪贴板写入失败时抛错。
   */
  public copySensitiveText(text: string): { copied: true; autoClearSeconds: number } {
    if (typeof text !== 'string' || !text) {
      throw new KeyVaultError('复制内容不能为空')
    }
    if (this.isUnlocked()) {
      this.touchActivity()
    }
    return this.writeSensitiveToClipboard(text)
  }

  /**
   * 更新当前保险箱安全设置并同步写入 .kvault 文件。
   * @param patch 待更新的设置字段。
   * @returns 更新后的状态快照。
   * @throws 当参数值不在合法范围或写盘失败时抛错。
   */
  public updateSettings(patch: Partial<KeyVaultSettings>): KeyVaultStatus {
    this.requireUnlockedCache()
    const next: KeyVaultSettings = { ...this.activeSettings }

    if (patch.autoLockMinutes !== undefined) {
      if (!ALLOWED_AUTO_LOCK_MINUTES.has(patch.autoLockMinutes)) {
        throw new KeyVaultError('自动锁定时间选项无效')
      }
      next.autoLockMinutes = patch.autoLockMinutes
    }
    if (patch.lockOnHide !== undefined) {
      if (typeof patch.lockOnHide !== 'boolean') {
        throw new KeyVaultError('离开视图自动锁定设置无效')
      }
      next.lockOnHide = patch.lockOnHide
    }
    if (patch.clipboardClearSeconds !== undefined) {
      if (!ALLOWED_CLIPBOARD_CLEAR_SECONDS.has(patch.clipboardClearSeconds)) {
        throw new KeyVaultError('剪贴板自动清理时长选项无效')
      }
      next.clipboardClearSeconds = patch.clipboardClearSeconds
    }

    const previous = this.activeSettings
    const auditSnapshot = [...this.auditLog]
    this.activeSettings = next
    this.appendAuditEntry(
      'settings_updated',
      `更新安全策略 (自动锁定 ${next.autoLockMinutes} 分钟，离开锁定 ${next.lockOnHide ? '开启' : '关闭'}，剪贴板清理 ${next.clipboardClearSeconds} 秒)`
    )
    try {
      this.persistUnlockedArchive()
    } catch (error) {
      this.activeSettings = previous
      this.auditLog = auditSnapshot
      throw error
    }

    this.resetAutoLockTimer(next.autoLockMinutes)
    return this.getStatus()
  }

  /**
   * 运行离线密码学工具箱（不修改当前保险箱台账）。
   * @param action 工具动作：xorToShamir、generateShamir 或 verifyAndDecrypt。
   * @param params 对应动作参数。
   * @returns 对应计算或验真结果。
   * @throws 当动作不支持或参数校验失败时抛错。
   */
  public runToolbox(
    action: 'xorToShamir' | 'generateShamir' | 'verifyAndDecrypt',
    params: Record<string, unknown>
  ): Record<string, unknown> {
    if (this.isUnlocked()) {
      this.touchActivity()
    }

    if (action === 'xorToShamir') {
      const shares = Array.isArray(params.shares)
        ? params.shares.map((s) => String(s ?? '').trim()).filter(Boolean)
        : []
      const converted = convertXor3ToShamir3of5(shares)
      return {
        mode: 'shamir-3of5',
        fingerprint: converted.fingerprint,
        shares: converted.shares
      }
    }

    if (action === 'generateShamir') {
      const systemName = typeof params.systemName === 'string' ? params.systemName.trim() : ''
      const env = typeof params.env === 'string' ? params.env.trim() : ''
      const key = crypto.randomBytes(32)
      try {
        const shares = splitShamir(key, 5, 3)
        const fingerprint = computeKeyFingerprint(key)
        const derivedFingerprints =
          systemName && env ? deriveAllSubKeyFingerprints(key, systemName, env) : undefined
        return {
          mode: 'shamir-3of5',
          fingerprint,
          ...(derivedFingerprints ? { derivedFingerprints } : {}),
          shares
        }
      } finally {
        key.fill(0)
      }
    }

    if (action === 'verifyAndDecrypt') {
      const shares = Array.isArray(params.shares)
        ? params.shares.map((s) => String(s ?? '').trim()).filter(Boolean)
        : []
      const system = typeof params.systemName === 'string' ? params.systemName.trim() : ''
      const env = typeof params.env === 'string' ? params.env.trim() : ''
      const category = this.requireValidCategory(params.category)
      const useHkdf = params.useHkdf !== false
      const ciphertext = typeof params.ciphertext === 'string' ? params.ciphertext : ''

      const { mode, key: masterKey } = reconstructKeyAuto(shares)
      const activeKey = useHkdf ? deriveSubKey(masterKey, system, env, category) : masterKey
      try {
        const decrypted = decryptStructured(activeKey, ciphertext, { system, env, category })
        return {
          mode,
          masterFingerprint: computeKeyFingerprint(masterKey),
          activeFingerprint: decrypted.fingerprint,
          format: decrypted.format,
          plaintext: decrypted.plaintext
        }
      } finally {
        if (activeKey !== masterKey) {
          activeKey.fill(0)
        }
        masterKey.fill(0)
      }
    }

    throw new KeyVaultError('不支持的离线工具箱操作')
  }

  /**
   * 校验输入并新建一条加密密封的系统密钥记录，按调用来源记录对应审计事件。
   * @param input 系统分片记录输入。
   * @param auditAction 审计动作标识（record_generated 或 record_created）。
   * @returns 新建记录的安全摘要。
   * @throws 当未解锁、校验失败或写盘失败时抛错。
   */
  private createRecordInternal(
    input: UpsertKeyRecordInput,
    auditAction: 'record_generated' | 'record_created'
  ): KeyVaultRecordSummary {
    const cache = this.requireUnlockedCache()
    const vaultKey = this.requireUnlockedKey()
    const nowMs = this.now()
    const built = this.buildValidatedRecord(crypto.randomUUID(), input, nowMs, nowMs)

    let sealed: SealedRecordEntry
    try {
      sealed = this.sealRecord(vaultKey, built)
    } finally {
      this.zeroRecords([built])
    }

    const auditSnapshot = [...this.auditLog]
    cache.set(sealed.id, sealed)
    this.appendAuditEntry(
      auditAction,
      `${auditAction === 'record_generated' ? '生成系统密钥' : '录入系统密钥'}：${sealed.systemName} (${sealed.env}, ${sealed.scope})`
    )
    try {
      this.persistUnlockedArchive()
    } catch (error) {
      cache.delete(sealed.id)
      this.auditLog = auditSnapshot
      throw error
    }

    this.touchActivity()
    return this.toSummary(sealed)
  }

  /**
   * 使用当前活动主密钥加密单条记录的分片与备注，生成内存中密封存储条目。
   * @param vaultKey 32 字节保险箱主密钥（DEK）。
   * @param record 待密封的完整系统记录。
   * @returns 内存中密封的 SealedRecordEntry 条目。
   */
  private sealRecord(vaultKey: Buffer, record: KeyVaultRecord): SealedRecordEntry {
    const shares = [...record.shares]
    const notes = record.notes
    const plainBuf = Buffer.from(JSON.stringify({ shares, notes }), 'utf8')
    try {
      const encryptedSecrets = encryptBlob(vaultKey, plainBuf, getMemoryRecordAad(record.id))
      return {
        id: record.id,
        systemName: record.systemName,
        env: record.env,
        mode: record.mode,
        scope: record.scope,
        keyVersion: record.keyVersion,
        fingerprint: record.fingerprint,
        ...(record.derivedFingerprints
          ? { derivedFingerprints: { ...record.derivedFingerprints } }
          : {}),
        shareCount: shares.length,
        shareLabels: buildShareLabels(record.mode, shares.length),
        maskedShares: shares.map((share) => maskSharePreview(share)),
        tags: [...record.tags],
        hasNotes: notes.length > 0,
        ...(record.verifiedAt !== undefined ? { verifiedAt: record.verifiedAt } : {}),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        encryptedSecrets
      }
    } finally {
      plainBuf.fill(0)
      shares.fill('')
    }
  }

  /**
   * 使用当前已解锁密钥暂态解密单条密封记录的敏感内容并在回调结束后立即清零。
   * @param entry 内存中密封记录条目。
   * @param fn 使用敏感分片与备注的同步回调。
   * @returns 回调返回值。
   * @throws 当保险箱未解锁或记录密文损坏时抛错。
   */
  private withDecryptedRecordSecrets<T>(
    entry: SealedRecordEntry,
    fn: (secrets: { shares: string[]; notes: string }) => T
  ): T {
    return this.unsealRecordWithKey(this.requireUnlockedKey(), entry, fn)
  }

  /**
   * 使用指定 DEK 暂态解密单条密封记录的分片与备注，并在 finally 中清零明文缓冲区与临时字符串。
   * @param vaultKey 32 字节保险箱主密钥。
   * @param entry 内存中密封记录条目。
   * @param fn 消费解密结果的函数。
   * @returns 回调返回值。
   * @throws 当解密或 JSON 解析失败时抛错。
   */
  private unsealRecordWithKey<T>(
    vaultKey: Buffer,
    entry: SealedRecordEntry,
    fn: (secrets: { shares: string[]; notes: string }) => T
  ): T {
    const plainBuf = decryptBlob(vaultKey, entry.encryptedSecrets, getMemoryRecordAad(entry.id))
    let shares: string[] = []
    let notes = ''
    try {
      const parsed = JSON.parse(plainBuf.toString('utf8')) as {
        shares?: unknown
        notes?: unknown
      }
      shares = Array.isArray(parsed.shares) ? parsed.shares.map((s) => String(s ?? '')) : []
      notes = typeof parsed.notes === 'string' ? parsed.notes : ''
      return fn({ shares, notes })
    } finally {
      plainBuf.fill(0)
      shares.fill('')
      notes = ''
    }
  }

  /**
   * 解锁加载时将全部明文记录逐条加密密封到内存缓存，并立即清零输入数组中的分片与备注。
   * @param vaultKey 32 字节保险箱主密钥。
   * @param records 解密后的明文记录数组。
   * @returns 密封记录 Map。
   */
  private sealLoadedRecords(
    vaultKey: Buffer,
    records: KeyVaultRecord[]
  ): Map<string, SealedRecordEntry> {
    const cache = new Map<string, SealedRecordEntry>()
    try {
      for (const record of records) {
        cache.set(record.id, this.sealRecord(vaultKey, record))
      }
      return cache
    } finally {
      this.zeroRecords(records)
    }
  }

  /**
   * 仅在写盘或重封装期间将密封缓存暂态还原为完整记录数组，调用方必须在 finally 中调用 zeroRecords。
   * @param vaultKey 32 字节保险箱主密钥。
   * @param cache 密封记录缓存。
   * @returns 暂态还原的 KeyVaultRecord 数组。
   */
  private unsealRecords(vaultKey: Buffer, cache: Map<string, SealedRecordEntry>): KeyVaultRecord[] {
    const records: KeyVaultRecord[] = []
    try {
      for (const entry of cache.values()) {
        this.unsealRecordWithKey(vaultKey, entry, ({ shares, notes }) => {
          records.push({
            id: entry.id,
            systemName: entry.systemName,
            env: entry.env,
            mode: entry.mode,
            scope: entry.scope,
            keyVersion: entry.keyVersion,
            fingerprint: entry.fingerprint,
            ...(entry.derivedFingerprints
              ? { derivedFingerprints: { ...entry.derivedFingerprints } }
              : {}),
            shares: [...shares],
            tags: [...entry.tags],
            notes,
            ...(entry.verifiedAt !== undefined ? { verifiedAt: entry.verifiedAt } : {}),
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt
          })
        })
      }
      return records
    } catch (error) {
      this.zeroRecords(records)
      throw error
    }
  }

  /**
   * 清空暂态明文记录数组中的分片与备注字段，降低明文驻留时间。
   * @param records 待清理的记录数组。
   * @returns 无返回值。
   */
  private zeroRecords(records: KeyVaultRecord[]): void {
    for (const rec of records) {
      if (Array.isArray(rec.shares)) {
        rec.shares.fill('')
        rec.shares.length = 0
      }
      rec.notes = ''
    }
    records.length = 0
  }

  /**
   * 校验输入分片并构建完整的系统密钥记录（在内存中还原计算指纹并立即清零密钥）。
   * @param id 记录 ID。
   * @param input 原始输入字段。
   * @param createdAt 创建时间戳。
   * @param updatedAt 更新时间戳。
   * @returns 校验通过的 KeyVaultRecord 对象。
   * @throws 当字段无效或分片无法还原 256 位密钥时抛错。
   */
  private buildValidatedRecord(
    id: string,
    input: UpsertKeyRecordInput,
    createdAt: number,
    updatedAt: number
  ): KeyVaultRecord {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new KeyVaultError('系统密钥参数无效')
    }
    const systemName = typeof input.systemName === 'string' ? input.systemName.trim() : ''
    if (!systemName || systemName.length > 80 || systemName.includes('|')) {
      throw new KeyVaultError('系统名称需为 1 到 80 个字符且不能包含 |')
    }
    const env = typeof input.env === 'string' ? input.env.trim() : ''
    if (!env || env.length > 32 || env.includes('|')) {
      throw new KeyVaultError('环境名称需为 1 到 32 个字符且不能包含 |')
    }
    const scope: KeyScope = input.scope && VALID_SCOPES.has(input.scope) ? input.scope : 'root-hkdf'
    const keyVersionRaw = typeof input.keyVersion === 'string' ? input.keyVersion.trim() : ''
    const keyVersion = keyVersionRaw ? keyVersionRaw.slice(0, 32) : 'v1'

    const cleanedShares = Array.isArray(input.shares)
      ? input.shares.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)
      : []

    const { mode, key } = reconstructKeyAuto(cleanedShares)
    try {
      if (mode === 'shamir-3of5' && cleanedShares.length !== 5) {
        throw new KeyVaultError(
          'Shamir 3-of-5 归档记录必须保存完整 5 份分片',
          'INVALID_SHAMIR_SHARE_COUNT'
        )
      }
      if (!VALID_MODES.has(mode)) {
        throw new KeyVaultError('不支持的分片模式')
      }
      const fingerprint = computeKeyFingerprint(key)
      const derivedFingerprints =
        scope === 'root-hkdf' ? deriveAllSubKeyFingerprints(key, systemName, env) : undefined

      const tags = Array.isArray(input.tags)
        ? Array.from(
            new Set(
              input.tags
                .filter((t): t is string => typeof t === 'string')
                .map((t) => t.trim())
                .filter(Boolean)
                .slice(0, 12)
            )
          )
        : []
      const notes = typeof input.notes === 'string' ? input.notes.slice(0, 8192) : ''

      return {
        id,
        systemName,
        env,
        mode,
        scope,
        keyVersion,
        fingerprint,
        ...(derivedFingerprints ? { derivedFingerprints } : {}),
        shares: cleanedShares,
        tags,
        notes,
        createdAt,
        updatedAt
      }
    } finally {
      key.fill(0)
    }
  }

  /**
   * 依据密封记录作用域（root-hkdf 或单类兼容）暂态解封分片并计算 256 位业务 AES 密钥。
   * @param entry 内存中密封记录条目。
   * @param category 目标业务密钥类别。
   * @returns 32 字节实际加密/校验用密钥缓冲区（调用方负责 fill(0) 清零）。
   */
  private deriveEffectiveKeyForRecord(entry: SealedRecordEntry, category: KeyCategory): Buffer {
    return this.withDecryptedRecordSecrets(entry, ({ shares }) => {
      const { key: masterKey } = reconstructKeyAuto(shares)
      if (entry.scope !== 'root-hkdf') {
        return masterKey
      }
      try {
        return deriveSubKey(masterKey, entry.systemName, entry.env, category)
      } finally {
        masterKey.fill(0)
      }
    })
  }

  /**
   * 将当前内存中已解锁台账暂态解封后全量加密，并通过乐观磁盘并发校验原子替换活动 .kvault 文件。
   * @returns 无返回值。
   */
  private persistUnlockedArchive(): void {
    const filePath = this.requireActiveFilePath()
    const header = this.requireActiveHeader()
    const vaultKey = this.requireUnlockedKey()
    const cache = this.requireUnlockedCache()

    const nowMs = this.now()
    const records = this.unsealRecords(vaultKey, cache)
    let encryptedPayload: EncryptedBlob
    try {
      const payload: KeyVaultArchivePayload = {
        version: 1,
        settings: { ...this.activeSettings },
        records,
        auditLog: this.auditLog.map((entry) => ({ ...entry }))
      }
      // 传入 header 作为第 5 参数，确保 v2 载荷绑定完整文件头摘要 AAD。
      encryptedPayload = encryptArchivePayload(
        vaultKey,
        header.vaultId,
        header.unlockMode,
        payload,
        header
      )
    } finally {
      this.zeroRecords(records)
    }

    const nextArchive: KeyVaultArchiveFile = {
      ...header,
      updatedAt: nowMs,
      payload: encryptedPayload
    }
    const nextSha256 = writeArchiveAtomically(filePath, nextArchive, {
      expectedPreviousSha256: this.activeFileDiskSha256 ?? undefined
    })
    this.activeFileDiskSha256 = nextSha256
    this.activeArchiveHeader = nextArchive
  }

  /**
   * 构造单条安全操作审计日志对象（不包含任何密码、分片或敏感明文）。
   * @param action 审计动作编码。
   * @param summary 非敏感人类可读摘要。
   * @returns 审计日志条目。
   */
  private createAuditEntry(action: string, summary: string): KeyVaultAuditEntry {
    return {
      id: crypto.randomUUID(),
      at: this.now(),
      action,
      summary
    }
  }

  /**
   * 向内存审计日志头部追加一条记录，并截断保留最新的 200 条。
   * @param action 审计动作编码。
   * @param summary 非敏感人类可读摘要。
   * @returns 无返回值。
   */
  private appendAuditEntry(action: string, summary: string): void {
    const entry = this.createAuditEntry(action, summary)
    this.auditLog = [entry, ...this.auditLog].slice(0, MAX_AUDIT_LOG_ENTRIES)
  }

  /**
   * 校验并规范化从磁盘加载的审计日志数组，过滤非法项并截断保留最新 200 条。
   * @param raw 载荷中的原始审计日志数组。
   * @returns 规范化且按时间倒序排列的审计日志数组。
   */
  private normalizeAuditLog(raw?: KeyVaultAuditEntry[]): KeyVaultAuditEntry[] {
    if (!Array.isArray(raw)) return []
    return raw
      .filter(
        (item): item is KeyVaultAuditEntry =>
          !!item &&
          typeof item.id === 'string' &&
          typeof item.at === 'number' &&
          Number.isFinite(item.at) &&
          typeof item.action === 'string' &&
          typeof item.summary === 'string'
      )
      .map((item) => ({
        id: item.id,
        at: item.at,
        action: item.action,
        summary: item.summary
      }))
      .sort((a, b) => b.at - a.at)
      .slice(0, MAX_AUDIT_LOG_ENTRIES)
  }

  /**
   * 将最近打开或创建的 .kvault 文件元数据写入本地最近列表。
   * @param filePath 保险箱路径。
   * @param header 保险箱文件头。
   * @returns 无返回值。
   */
  private recordRecentFile(filePath: string, header: KeyVaultArchiveFile): void {
    const resolved = path.resolve(filePath)
    const store = this.getRecentStore()
    const filtered = store.getRecent().filter((item) => path.resolve(item.filePath) !== resolved)
    const updated: KeyVaultRecentFile[] = [
      {
        filePath: resolved,
        vaultName: header.vaultName,
        unlockMode: header.unlockMode,
        lastOpenedAt: this.now()
      },
      ...filtered
    ].slice(0, MAX_RECENT_FILES)
    store.saveRecent(updated)
  }

  /**
   * 构造记录去重标识键（系统名 + 环境 + 作用域 + 版本）。
   * @param record 系统密钥记录或密封条目。
   * @returns 规范化唯一标识键。
   */
  private buildRecordIdentityKey(
    record: Pick<SealedRecordEntry, 'systemName' | 'env' | 'scope' | 'keyVersion'>
  ): string {
    return `${record.systemName.toLowerCase()}::${record.env.toLowerCase()}::${record.scope}::${record.keyVersion.toLowerCase()}`
  }

  /**
   * 将内存密封条目映射为不含明文分片的安全摘要对象。
   * @param entry 内存密封记录条目。
   * @returns 安全摘要对象。
   */
  private toSummary(entry: SealedRecordEntry): KeyVaultRecordSummary {
    return {
      id: entry.id,
      systemName: entry.systemName,
      env: entry.env,
      mode: entry.mode,
      scope: entry.scope,
      keyVersion: entry.keyVersion,
      fingerprint: entry.fingerprint,
      ...(entry.derivedFingerprints
        ? { derivedFingerprints: { ...entry.derivedFingerprints } }
        : {}),
      shareCount: entry.shareCount,
      shareLabels: [...entry.shareLabels],
      maskedShares: [...entry.maskedShares],
      tags: [...entry.tags],
      hasNotes: entry.hasNotes,
      ...(entry.verifiedAt !== undefined ? { verifiedAt: entry.verifiedAt } : {}),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt
    }
  }

  /**
   * 写入敏感文本到系统剪贴板并调度按 SHA-256 校验自动清理。
   * @param value 敏感文本。
   * @returns 复制结果及自动清理秒数。
   * @throws 当剪贴板适配器未装配或写入失败时抛错。
   */
  private writeSensitiveToClipboard(value: string): { copied: true; autoClearSeconds: number } {
    if (!this.clipboard) {
      throw new KeyVaultError('剪贴板服务尚未就绪')
    }
    if (!this.clipboard.writeSensitiveText(value)) {
      throw new KeyVaultError('写入剪贴板失败')
    }
    this.clearClipboardTimer()
    this.pendingClipboardSha256 = sha256Hex(value)
    if (this.activeSettings.clipboardClearSeconds > 0) {
      this.clipboardClearTimer = setTimeout(() => {
        this.clearSensitiveClipboard()
      }, this.activeSettings.clipboardClearSeconds * 1000)
    }
    return { copied: true, autoClearSeconds: this.activeSettings.clipboardClearSeconds }
  }

  /**
   * 立即清理本服务复制的剪贴板敏感文本并撤销定时器。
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
   * 清除剪贴板自动清理定时器。
   * @returns 无返回值。
   */
  private clearClipboardTimer(): void {
    if (this.clipboardClearTimer) {
      clearTimeout(this.clipboardClearTimer)
      this.clipboardClearTimer = null
    }
    this.pendingClipboardSha256 = null
  }

  /**
   * 激活已解锁会话，接管内存密钥与密封缓存并启动空闲自动锁定定时器。
   * @param vaultKey 32 字节保险箱主密钥。
   * @param cache 已密封系统记录 Map。
   * @returns 无返回值。
   */
  private activateUnlockedSession(vaultKey: Buffer, cache: Map<string, SealedRecordEntry>): void {
    this.stateRevision++
    if (this.vaultKey && this.vaultKey !== vaultKey) {
      this.vaultKey.fill(0)
    }
    this.vaultKey = vaultKey
    this.recordsCache = cache
    this.resetAutoLockTimer(this.activeSettings.autoLockMinutes)
  }

  /**
   * 刷新空闲超时自动锁定计时器。
   * @returns 无返回值。
   */
  private touchActivity(): void {
    this.resetAutoLockTimer(this.activeSettings.autoLockMinutes)
  }

  /**
   * 重置空闲自动锁定定时器；0 表示关闭空闲超时。
   * @param minutes 超时分钟数。
   * @returns 无返回值。
   */
  private resetAutoLockTimer(minutes: number): void {
    this.clearAutoLockTimer()
    if (!this.isUnlocked() || minutes <= 0) {
      return
    }
    this.autoLockTimer = setTimeout(
      () => {
        this.lockSession()
      },
      minutes * 60 * 1000
    )
  }

  /**
   * 清除自动锁定定时器。
   * @returns 无返回值。
   */
  private clearAutoLockTimer(): void {
    if (this.autoLockTimer) {
      clearTimeout(this.autoLockTimer)
      this.autoLockTimer = null
    }
  }

  /**
   * 读取指定 vaultId 的持久化退避锁定记录。
   * @param vaultId 保险箱唯一 ID。
   * @returns 对应的失败计数与退避截止时间戳。
   */
  private getLockoutEntry(vaultId: string): KeyVaultLockoutEntry {
    const all = this.getLockoutStore().getAll()
    const entry = all[vaultId]
    if (!entry) {
      return { failedAttempts: 0, lockedUntil: 0 }
    }
    return {
      failedAttempts: Number.isFinite(entry.failedAttempts) ? entry.failedAttempts : 0,
      lockedUntil: Number.isFinite(entry.lockedUntil) ? entry.lockedUntil : 0
    }
  }

  /**
   * 校验指定 vaultId 当前是否处于密码/分片错误退避锁定窗口。
   * @param vaultId 保险箱唯一 ID。
   * @returns 无返回值。
   * @throws 处于退避期时抛错。
   */
  private ensureNotLockedOut(vaultId: string): void {
    const nowMs = this.now()
    const entry = this.getLockoutEntry(vaultId)
    if (entry.lockedUntil > nowMs) {
      const waitSeconds = Math.ceil((entry.lockedUntil - nowMs) / 1000)
      throw new KeyVaultError(`解锁失败次数过多，请 ${waitSeconds} 秒后再试`, 'LOCKED_OUT')
    }
  }

  /**
   * 为指定 vaultId 记录一次解锁失败并持久化，连续失败达到 5 次后启用递增退避锁定。
   * @param vaultId 保险箱唯一 ID。
   * @returns 无返回值。
   */
  private recordFailedAttempt(vaultId: string): void {
    const store = this.getLockoutStore()
    const all = { ...store.getAll() }
    const current = all[vaultId] ?? { failedAttempts: 0, lockedUntil: 0 }
    const failedAttempts =
      (Number.isFinite(current.failedAttempts) ? current.failedAttempts : 0) + 1
    let lockedUntil = Number.isFinite(current.lockedUntil) ? current.lockedUntil : 0
    if (failedAttempts >= MAX_FAILED_ATTEMPTS_BEFORE_LOCKOUT) {
      const idx = Math.min(
        failedAttempts - MAX_FAILED_ATTEMPTS_BEFORE_LOCKOUT,
        LOCKOUT_DURATIONS_MS.length - 1
      )
      lockedUntil = this.now() + LOCKOUT_DURATIONS_MS[idx]
    }
    all[vaultId] = { failedAttempts, lockedUntil }
    store.saveAll(all)
  }

  /**
   * 在解锁或新建保险箱成功后清除对应 vaultId 的持久化退避锁定记录。
   * @param vaultId 保险箱唯一 ID。
   * @returns 无返回值。
   */
  private clearLockoutEntry(vaultId: string): void {
    const store = this.getLockoutStore()
    const all = { ...store.getAll() }
    if (vaultId in all) {
      delete all[vaultId]
      store.saveAll(all)
    }
  }

  /**
   * 确认异步操作等待期间没有发生锁定或会话替换。
   * @param revision 操作发起时的会话版本号。
   * @returns 无返回值。
   * @throws 会话状态变化时抛错。
   */
  private requireCurrentState(revision: number): void {
    if (this.stateRevision !== revision) {
      throw new KeyVaultError('保险箱状态已变化，请重新操作', 'VAULT_STATE_CHANGED')
    }
  }

  /**
   * 规范化并自动补全 .kvault 文件后缀。
   * @param rawPath 原始文件路径。
   * @returns 规范化绝对路径。
   * @throws 路径为空时抛错。
   */
  private normalizeTargetFilePath(rawPath: unknown): string {
    const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
    if (!trimmed) {
      throw new KeyVaultError('请选择保险箱保存路径', 'INVALID_PATH')
    }
    const withExt = trimmed.toLowerCase().endsWith('.kvault') ? trimmed : `${trimmed}.kvault`
    return path.resolve(withExt)
  }

  /**
   * 归一化安全设置，缺省或非法值回退至安全默认配置。
   * @param raw 解密载荷中的设置对象。
   * @returns 完整合法的设置对象。
   */
  private normalizeSettings(raw?: Partial<KeyVaultSettings>): KeyVaultSettings {
    return {
      autoLockMinutes:
        typeof raw?.autoLockMinutes === 'number' &&
        ALLOWED_AUTO_LOCK_MINUTES.has(raw.autoLockMinutes)
          ? raw.autoLockMinutes
          : DEFAULT_KEY_VAULT_SETTINGS.autoLockMinutes,
      lockOnHide:
        typeof raw?.lockOnHide === 'boolean'
          ? raw.lockOnHide
          : DEFAULT_KEY_VAULT_SETTINGS.lockOnHide,
      clipboardClearSeconds:
        typeof raw?.clipboardClearSeconds === 'number' &&
        ALLOWED_CLIPBOARD_CLEAR_SECONDS.has(raw.clipboardClearSeconds)
          ? raw.clipboardClearSeconds
          : DEFAULT_KEY_VAULT_SETTINGS.clipboardClearSeconds
    }
  }

  /**
   * 获取最近打开文件存储适配器。
   * @returns KeyVaultRecentStoreAdapter 实例。
   */
  private getRecentStore(): KeyVaultRecentStoreAdapter {
    if (!this.recentStoreOverride) {
      this.recentStoreOverride = createFileRecentStoreAdapter()
    }
    return this.recentStoreOverride
  }

  /**
   * 获取解锁退避状态存储适配器。
   * @returns KeyVaultLockoutStoreAdapter 实例。
   */
  private getLockoutStore(): KeyVaultLockoutStoreAdapter {
    if (!this.lockoutStoreOverride) {
      this.lockoutStoreOverride = createFileLockoutStoreAdapter()
    }
    return this.lockoutStoreOverride
  }

  /**
   * 确保当前已选定活动 .kvault 文件路径。
   * @returns 活动文件路径。
   * @throws 未打开文件时抛错。
   */
  private requireActiveFilePath(): string {
    if (!this.activeFilePath) {
      throw new KeyVaultError('请先新建或打开一个 .kvault 保险箱文件', 'NO_ACTIVE_FILE')
    }
    return this.activeFilePath
  }

  /**
   * 确保当前已加载活动 .kvault 文件头部。
   * @returns 活动文件头。
   * @throws 未加载文件时抛错。
   */
  private requireActiveHeader(): KeyVaultArchiveFile {
    if (!this.activeArchiveHeader) {
      throw new KeyVaultError('请先新建或打开一个 .kvault 保险箱文件', 'NO_ACTIVE_FILE')
    }
    return this.activeArchiveHeader
  }

  /**
   * 确保已解锁并返回内存主密钥。
   * @returns 32 字节主密钥缓冲区。
   * @throws 未解锁时抛错。
   */
  private requireUnlockedKey(): Buffer {
    if (!this.vaultKey) {
      throw new KeyVaultError('保险箱已锁定，请先解锁', 'VAULT_LOCKED')
    }
    return this.vaultKey
  }

  /**
   * 确保已解锁并返回内存密封台账缓存。
   * @returns 密封记录 Map。
   * @throws 未解锁时抛错。
   */
  private requireUnlockedCache(): Map<string, SealedRecordEntry> {
    if (!this.recordsCache) {
      throw new KeyVaultError('保险箱已锁定，请先解锁', 'VAULT_LOCKED')
    }
    return this.recordsCache
  }

  /**
   * 校验记录 ID 并从密封缓存提取条目。
   * @param cache 密封台账缓存。
   * @param id 记录 ID。
   * @returns 目标密封系统记录条目。
   * @throws ID 非法或不存在时抛错。
   */
  private requireRecord(cache: Map<string, SealedRecordEntry>, id: string): SealedRecordEntry {
    if (typeof id !== 'string' || !VALID_RECORD_ID_PATTERN.test(id)) {
      throw new KeyVaultError('系统密钥记录编号无效')
    }
    const entry = cache.get(id)
    if (!entry) {
      throw new KeyVaultError('找不到指定的系统密钥记录')
    }
    return entry
  }

  /**
   * 校验业务密钥类别合法性。
   * @param category 待校验类别。
   * @returns 合法 KeyCategory。
   * @throws 类别无效时抛错。
   */
  private requireValidCategory(category: unknown): KeyCategory {
    if (typeof category === 'string' && VALID_CATEGORIES.has(category as KeyCategory)) {
      return category as KeyCategory
    }
    throw new KeyVaultError('密钥类别须为 middleware、api 或 auth', 'INVALID_CATEGORY')
  }
}

export const keyVaultService = new KeyVaultService()
