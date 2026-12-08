/**
 * 分片模式：Shamir 3-of-5 秘密共享或存量 3-of-3 XOR。
 */
export type KeyShareMode = 'shamir-3of5' | 'xor-3of3'

/**
 * 业务密钥分类：中间件密钥、API 密钥、鉴权密钥。
 */
export type KeyCategory = 'middleware' | 'api' | 'auth'

/**
 * 系统密钥作用域：HKDF 根密钥或单类独立兼容密钥。
 */
export type KeyScope = 'root-hkdf' | KeyCategory

/**
 * 离线保险箱文件解锁方式：强主密码或 2-of-3 多人共管分片。
 */
export type VaultUnlockMode = 'password' | 'shamir-2of3'

/**
 * AES-256-GCM 密文载荷。
 */
export interface EncryptedBlob {
  iv: string
  authTag: string
  ciphertext: string
}

/**
 * 离线保险箱 scrypt 密钥派生参数。
 */
export interface ArchiveScryptParams {
  algorithm: 'scrypt'
  N: number
  r: number
  p: number
  keyLen: number
  maxmem: number
  salt: string
}

/**
 * 独立离线保险箱文件（.kvault）持久化结构。
 * 文件头包含公开自描述元数据与认证参数，业务台账全部加密存储在 payload 中。
 */
export interface KeyVaultArchiveFile {
  format: 'cai-key-vault-archive'
  version: 1 | 2
  vaultId: string
  vaultName: string
  unlockMode: VaultUnlockMode
  createdAt: number
  updatedAt: number
  cipher: 'aes-256-gcm'
  hasKeyfile?: boolean
  kdf?: ArchiveScryptParams
  passwordSlot?: EncryptedBlob
  keyCheck: EncryptedBlob
  payload: EncryptedBlob
}

/**
 * 保险箱安全行为设置。
 */
export interface KeyVaultSettings {
  autoLockMinutes: number
  lockOnHide: boolean
  clipboardClearSeconds: number
}

/**
 * 持久化在加密载荷中的单条系统密钥记录（包含完整分片）。
 */
export interface KeyVaultRecord {
  id: string
  systemName: string
  env: string
  mode: KeyShareMode
  scope: KeyScope
  keyVersion: string
  fingerprint: string
  derivedFingerprints?: Record<KeyCategory, string>
  shares: string[]
  tags: string[]
  notes: string
  verifiedAt?: number
  createdAt: number
  updatedAt: number
}

/**
 * 保险箱安全操作审计日志条目。
 */
export interface KeyVaultAuditEntry {
  id: string
  at: number
  action: string
  summary: string
}

/**
 * 解密后的保险箱载荷结构。
 */
export interface KeyVaultArchivePayload {
  version: 1
  settings: KeyVaultSettings
  records: KeyVaultRecord[]
  auditLog?: KeyVaultAuditEntry[]
}

/**
 * 返回给前端列表与详情视图的安全摘要（严禁包含任何分片原文）。
 */
export interface KeyVaultRecordSummary {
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
}

/**
 * 按需查看单条记录敏感内容时返回的分片与备注。
 */
export interface KeyVaultRecordSecret {
  id: string
  shares: string[]
  shareLabels: string[]
  notes: string
}

/**
 * 最近打开的保险箱文件引用（仅记录文件路径与非敏感元数据）。
 */
export interface KeyVaultRecentFile {
  filePath: string
  vaultName: string
  unlockMode: VaultUnlockMode
  lastOpenedAt: number
}

/**
 * 密钥保险箱对外状态快照。
 */
export interface KeyVaultStatus {
  hasActiveFile: boolean
  activeFilePath: string | null
  vaultName: string | null
  vaultId: string | null
  unlockMode: VaultUnlockMode | null
  hasKeyfile: boolean
  archiveVersion: number | null
  unlocked: boolean
  recordCount: number
  settings: KeyVaultSettings
  recentFiles: KeyVaultRecentFile[]
  lockout?: {
    lockedUntil: number
    remainingSeconds: number
  }
}

/**
 * 结构化密文上下文参数。
 */
export interface CiphertextContext {
  system: string
  env: string
  category: KeyCategory
}

/**
 * 密文预检单项输入。
 */
export interface PreflightCiphertextEntry {
  keyName: string
  ciphertext: string
}

/**
 * 密文预检失败明细。
 */
export interface PreflightFailureItem {
  keyName: string
  reason: string
}

/**
 * 密文批量预检汇总报告。
 */
export interface PreflightReport {
  passed: boolean
  total: number
  okCount: number
  failures: PreflightFailureItem[]
}

/**
 * 密钥保险箱业务异常，消息可直接向用户展示。
 */
export class KeyVaultError extends Error {
  public readonly code?: string

  /**
   * 构造密钥保险箱业务异常。
   * @param message 面向用户的错误提示。
   * @param code 可选错误码，用于状态判断。
   * @returns KeyVaultError 实例。
   */
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'KeyVaultError'
    this.code = code
  }
}
