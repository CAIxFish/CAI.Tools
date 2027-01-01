/**
 * 密码箱条目分类。
 */
export type VaultCategory =
  | 'database'
  | 'middleware'
  | 'login'
  | 'api-key'
  | 'card'
  | 'note'
  | 'other'

/**
 * 密码条目所属环境标识。
 */
export type VaultEnvironment = 'prod' | 'staging' | 'test' | 'dev' | 'local' | ''

/**
 * 数据库与中间件服务引擎标识。
 */
export type VaultServiceEngine =
  | 'postgresql'
  | 'mysql'
  | 'mariadb'
  | 'sqlserver'
  | 'oracle'
  | 'mongodb'
  | 'clickhouse'
  | 'dm'
  | 'kingbase'
  | 'redis'
  | 'rabbitmq'
  | 'kafka'
  | 'elasticsearch'
  | 'nacos'
  | 'minio'
  | 'oss'
  | 'rocketmq'
  | 'zookeeper'
  | 'harbor'
  | 'ssh'
  | 'other'

/**
 * 结构化连接元数据（仅存放定位与引擎属性，绝不存放密码明文）。
 */
export interface VaultConnectionInfo {
  engine: VaultServiceEngine
  host: string
  port: string
  database: string
  environment: VaultEnvironment
  tls: boolean
  extraParams: string
}

/**
 * 支持一键生成并复制的连接配置格式。
 */
export type ConnectionCopyFormat = 'dotnet' | 'dotnet-json' | 'java-yaml' | 'jdbc-uri' | 'cli'

/**
 * 单个连接配置格式的预览内容。
 */
export interface ConnectionSnippetPreview {
  format: ConnectionCopyFormat
  label: string
  code: string
}

/**
 * AES-256-GCM 密文载荷。
 */
export interface EncryptedBlob {
  iv: string
  authTag: string
  ciphertext: string
}

/**
 * scrypt 密钥派生参数。
 */
export interface ScryptParams {
  N: number
  r: number
  p: number
  keyLen: number
  maxmem: number
}

/**
 * 主密码密钥槽（用主密码派生的 KEK 封装主密钥 DEK）。
 */
export interface PasswordKeySlot {
  salt: string
  scrypt: ScryptParams
  wrapped: EncryptedBlob
}

/**
 * 密码箱安全与交互设置。
 */
export interface VaultSettings {
  autoLockMinutes: number
  lockOnHide: boolean
  clipboardClearSeconds: number
}

/**
 * 持久化到设备库的连续错误退避锁定状态。
 */
export interface PersistedVaultLockout {
  failedAttempts: number
  lockedUntil: number
}

/**
 * 持久化到设备库的密码箱安全审计日志条目（不含任何明文密码或密钥）。
 */
export interface VaultAuditEntry {
  id: string
  at: number
  action: string
  summary: string
}

/**
 * 持久化到设备库的密码箱配置文档。
 */
export interface PersistedVaultConfig {
  version: 1
  createdAt: number
  updatedAt: number
  keyCheck: EncryptedBlob
  passwordSlot: PasswordKeySlot
  masterPasswordPolicyV1?: 'meets-policy' | 'update-required'
  settings: VaultSettings
  windowsSessionPolicyMigrated?: true
  lockout?: PersistedVaultLockout
}

/**
 * 持久化到设备库的加密条目记录。
 */
export interface PersistedVaultItemRecord {
  id: string
  createdAt: number
  updatedAt: number
  encrypted: EncryptedBlob
}

/**
 * 持久化到设备库的最近加密/解密文件记录（使用密码箱主密钥加密，不落明文路径）。
 */
export interface VaultRecentEncryptedFileRecord {
  id: string
  path: string
  name: string
  lastOpenedAt: number
  lastMode: 'memory' | 'disk'
  lastAction: 'encrypt' | 'decrypt'
  lastVaultItemId?: string
}

/**
 * 返回给渲染层的最近加密/解密文件摘要（通过主进程 ID 授权打开，附带目录提示与存在性）。
 */
export interface VaultRecentEncryptedFileSummary {
  id: string
  name: string
  dirHint: string
  lastOpenedAt: number
  lastMode: 'memory' | 'disk'
  lastAction: 'encrypt' | 'decrypt'
  lastVaultItemId?: string
  exists: boolean
}

/**
 * 持久化到设备库的条目集合文档。
 */
export interface PersistedVaultItemsDoc {
  version: 1
  items: PersistedVaultItemRecord[]
  encryptedAuditLog?: EncryptedBlob
  encryptedRecentFiles?: EncryptedBlob
}

/**
 * 解密后的密码条目业务载荷。
 */
export interface VaultItemPayload {
  title: string
  username: string
  password: string
  url: string
  category: VaultCategory
  tags: string[]
  notes: string
  totpSecret: string
  favorite: boolean
  pinned?: true
  connection?: VaultConnectionInfo
}

/**
 * 内存中已解密的完整密码条目。
 */
export interface VaultItem extends VaultItemPayload {
  id: string
  createdAt: number
  updatedAt: number
}

/**
 * 返回给渲染层的密码条目摘要（不包含明文密码与密钥）。
 */
export interface VaultItemSummary {
  id: string
  title: string
  username: string
  url: string
  category: VaultCategory
  tags: string[]
  favorite: boolean
  pinned?: true
  hasPassword: boolean
  hasTotp: boolean
  hasNotes: boolean
  createdAt: number
  updatedAt: number
  connection?: VaultConnectionInfo
}

/**
 * TOTP 动态验证码计算结果。
 */
export interface TotpResult {
  code: string
  remainingSeconds: number
  period: number
}

/**
 * 按需查看单个条目时返回的敏感字段详情。
 */
export interface VaultItemSecret {
  id: string
  password: string
  notes: string
  totpSecret: string
  totp: TotpResult | null
  connectionSnippets?: ConnectionSnippetPreview[]
}

/**
 * 随机密码生成器选项。
 */
export interface PasswordGeneratorOptions {
  length: number
  uppercase: boolean
  lowercase: boolean
  numbers: boolean
  symbols: boolean
  excludeAmbiguous: boolean
}

/**
 * 密码强度评估结果。
 */
export interface PasswordStrengthResult {
  score: 0 | 1 | 2 | 3 | 4
  label: string
}

/**
 * 密码箱对外状态快照。
 */
export interface VaultStatus {
  initialized: boolean
  unlocked: boolean
  itemCount: number
  masterPasswordReminder?: true
  settings: VaultSettings
  lockout?: {
    lockedUntil: number
    remainingSeconds: number
  }
}

/**
 * 密码箱业务异常，消息可直接向用户展示。
 */
export class PasswordVaultError extends Error {
  public readonly code?: string

  /**
   * 构造密码箱业务异常。
   * @param message 面向用户的错误提示。
   * @param code 可选错误码，用于状态判断。
   * @returns PasswordVaultError 实例。
   */
  constructor(message: string, code?: string) {
    super(message)
    this.name = 'PasswordVaultError'
    this.code = code
  }
}
