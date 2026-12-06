import type {
  DbColumnTypeFamily,
  DbQueryParams,
  DbSourceConfig,
  DbTableConfig
} from '../../../../../shared/mcp/mcpDbTypes'
import type { ParsedTableSchema } from '../dbDdlParser'

export interface DbEngineResult {
  columns: Array<{ name: string; family: DbColumnTypeFamily }>
  rows: unknown[][]
}

export interface DbEnginePool {
  execute(sql: string, params: DbQueryParams, signal: AbortSignal): Promise<DbEngineResult>
  inspect(table: DbTableConfig, signal: AbortSignal): Promise<ParsedTableSchema>
  listObjects?(
    signal: AbortSignal
  ): Promise<Array<Pick<DbTableConfig, 'schemaName' | 'tableName' | 'objectType'>>>
  close(): Promise<void>
}

export type OpenDbPool = (source: DbSourceConfig, password: string) => Promise<DbEnginePool>

export class DbConnectionError extends Error {
  /**
   * 保存供连接测试展示的固定故障类别。
   * @param kind 连接故障类别。
   * @returns 连接异常。
   */
  constructor(
    readonly kind: 'network' | 'certificate' | 'authentication' | 'permission' | 'unknown'
  ) {
    super(kind)
  }
}

/**
 * 只根据驱动错误码归类，丢弃带连接信息的原始异常。
 * @param error 驱动异常。
 * @returns 可安全展示的连接故障。
 */
export function classifyDbConnectionError(error: unknown): DbConnectionError {
  if (error instanceof DbConnectionError) return error
  const failure = error as {
    code?: string
    number?: number
    originalError?: { code?: string; cause?: { code?: string } }
    cause?: { code?: string }
  } | null
  const codes = [
    failure?.code,
    failure?.cause?.code,
    failure?.originalError?.code,
    failure?.originalError?.cause?.code
  ]
  if (
    codes.some(
      (code) =>
        code &&
        /CERT|SELF_SIGNED|VERIFY_LEAF|ISSUER|ERR_TLS|ERR_OSSL_PEM|HANDSHAKE_SSL_ERROR/.test(code)
    )
  )
    return new DbConnectionError('certificate')
  if (codes.includes('ER_ACCESS_DENIED_ERROR') || codes.includes('ELOGIN'))
    return new DbConnectionError('authentication')
  if (
    failure?.number === 229 ||
    failure?.number === 230 ||
    codes.includes('ER_TABLEACCESS_DENIED_ERROR') ||
    codes.includes('ER_COLUMNACCESS_DENIED_ERROR') ||
    codes.includes('ER_DBACCESS_DENIED_ERROR')
  )
    return new DbConnectionError('permission')
  if (
    codes.some(
      (code) => code && /^(ECONN|ETIMEOUT|ETIMEDOUT|ESOCKET|EHOST|ENET|ENOTFOUND|EAI_)/.test(code)
    )
  )
    return new DbConnectionError('network')
  return new DbConnectionError('unknown')
}
