/**
 * 支持的数据库引擎类型。
 */
export type DbEngine = 'mysql' | 'mssql'

/**
 * 数据库字段访问与脱敏策略动作。
 */
export type DbFieldRuleAction = 'allow' | 'mask_partial' | 'mask_full' | 'deny'

/**
 * 数据库字段复核状态（pending 状态对外不可见且禁止查询）。
 */
export type DbFieldReviewStatus = 'pending' | 'confirmed'

/**
 * 部分掩码策略分类。
 */
export type DbPartialMaskType = 'phone' | 'email' | 'id_card' | 'bank_card' | 'name' | 'generic'

/**
 * 归一化的数据库列类型家族（用于脱敏序列化、防误杀及结构漂移校验）。
 */
export type DbColumnTypeFamily =
  | 'number'
  | 'bigint'
  | 'decimal'
  | 'string'
  | 'boolean'
  | 'date'
  | 'json'
  | 'binary'
  | 'other'

/**
 * 凭据持久化状态（设置层只读状态，严禁回显密码原文）。
 */
export type DbCredentialStatus = 'ok' | 'missing' | 'corrupted'

/**
 * 数据库 MCP 工具稳定错误码枚举。
 */
export type DbErrorCode =
  | 'DB_SOURCE_UNAVAILABLE'
  | 'DB_SCHEMA_STALE'
  | 'QUERY_REJECTED'
  | 'QUERY_TIMEOUT'
  | 'DB_CONCURRENCY_LIMITED'
  | 'DB_PERMISSION_DENIED'
  | 'DB_EXECUTION_FAILED'

/**
 * 数据库 MCP 稳定错误码对应的安全固定说明（不含任何驱动异常、SQL 或参数）。
 */
export const DB_ERROR_MESSAGES: Record<DbErrorCode, string> = {
  DB_SOURCE_UNAVAILABLE: '目标数据源不存在、未启用、未授权或当前无法建立安全连接',
  DB_SCHEMA_STALE: '目标表或字段尚未确认或检测到结构变更，请先在设置页重新确认结构规则',
  QUERY_REJECTED: '查询不符合只读安全审查规范，已被拒绝执行',
  QUERY_TIMEOUT: '查询因超时、请求中断或权限变更已被终止',
  DB_CONCURRENCY_LIMITED: '当前数据源并发查询已达上限，请稍后重试',
  DB_PERMISSION_DENIED: '数据库只读账号缺少目标对象或列的读取权限',
  DB_EXECUTION_FAILED: '数据库执行失败，请检查数据源状态或稍后重试'
}

/**
 * 首版默认运行限额基线常量。
 */
export const DB_MCP_DEFAULT_LIMITS = {
  queryTimeoutMs: 10_000,
  maxConcurrencyPerSource: 2,
  maxRows: 200,
  defaultMaxResponseBytes: 32_768,
  maxSqlBytes: 32_768,
  maxParamStringBytes: 4_096,
  schemaFingerprintTtlMs: 5 * 60 * 1000
} as const

/**
 * 单个字段的授权与脱敏规则。
 */
export interface DbFieldRule {
  columnName: string
  dataType: string
  typeFamily: DbColumnTypeFamily
  action: DbFieldRuleAction
  partialMaskType?: DbPartialMaskType
  reviewStatus: DbFieldReviewStatus
  mandatoryCredential: boolean
  reason?: string
  comment?: string
  aiSuggestedAction?: DbFieldRuleAction
  aiSuggestedPartialMaskType?: DbPartialMaskType
  aiReason?: string
}

/**
 * 单个授权表或视图的结构与字段规则配置。
 */
export interface DbTableConfig {
  schemaName?: string
  tableName: string
  objectType: 'table' | 'view'
  enabled: boolean
  fingerprint: string
  staleReason?: string
  lastVerifiedAt: number
  fields: DbFieldRule[]
}

/**
 * 数据库数据源持久化元信息（仅存设备库，严禁包含任何密码明文或密文字段）。
 */
export interface DbSourceConfig {
  datasourceId: string
  displayName: string
  engine: DbEngine
  host: string
  port: number
  database: string
  username: string
  tlsEnabled: boolean
  caCertPem?: string
  enabled: boolean
  ruleVersion: number
  authorizedClientIds: string[]
  tables: DbTableConfig[]
  credentialStatus: DbCredentialStatus
  createdAt: number
  updatedAt: number
  lastConnectedAt?: number
  lastConnectionError?: string
}

/**
 * 写入加密凭据仓库的单个数据源密文条目。
 */
export interface DbEncryptedCredentialRecord {
  cipherBase64: string
  updatedAt: number
}

/**
 * 最近拦截或异常事件的安全摘要（仅含受控元信息，严禁含 SQL/参数/原值）。
 */
export interface DbRecentBlockRecord {
  id: string
  timestamp: number
  datasourceId: string
  datasourceName: string
  clientId?: string
  errorCode: DbErrorCode
  reason: string
  referencedTables?: string[]
}

/**
 * 允许传入数据库驱动的标量绑定参数类型（不支持数组/对象）。
 */
export type DbScalarParam = string | number | boolean | null

/**
 * MySQL 或 SQL Server 绑定参数输入形态。
 */
export type DbQueryParams = DbScalarParam[] | Record<string, DbScalarParam>

/**
 * 查询结果列描述信息。
 */
export interface DbQueryColumnMeta {
  name: string
  sourceTable?: string
  sourceColumn?: string
  action: DbFieldRuleAction
  masked: boolean
}

/**
 * `cai_db_query` 返回的结构化结果契约。
 */
export interface DbQueryResultPayload {
  columns: DbQueryColumnMeta[]
  rows: Array<Array<string | number | boolean | null>>
  maskedColumnIndexes: number[]
  rowCount: number
  truncated: boolean
}

/**
 * 数据源停用、撤权或规则变更事件（用于中断在途查询与清理连接池）。
 */
export type DbSourceChangeEvent =
  | { type: 'disabled'; datasourceId: string }
  | { type: 'deleted'; datasourceId: string }
  | { type: 'client_revoked'; datasourceId: string; clientId: string }
  | { type: 'rules_changed'; datasourceId: string; ruleVersion: number }
  | { type: 'credentials_rotated'; datasourceId: string }
  | { type: 'connection_changed'; datasourceId: string }
