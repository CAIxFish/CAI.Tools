import { DB_MCP_DEFAULT_LIMITS, type DbTableConfig } from '../../../../shared/mcp/mcpDbTypes'
import { computeTableFingerprint, type ParsedTableSchema } from './dbDdlParser'
import { DbSqlGuardError, type ReviewedSqlResult } from './dbSqlGuard'
import type { DbEnginePool, DbEngineResult } from './engines/types'

/**
 * 判断账号当前可见结构是否对应用户已确认的对象。
 * @param table 已确认的对象。
 * @param actual 当前探测结构。
 * @returns 对象和可读列指纹一致时返回 true。
 */
export function matchesDbSchema(table: DbTableConfig, actual: ParsedTableSchema): boolean {
  return (
    actual.columns.length > 0 &&
    actual.objectType === table.objectType &&
    computeTableFingerprint(actual.columns) === table.fingerprint
  )
}

export class DbSchemaInspector {
  private readonly verified = new WeakMap<
    DbEnginePool,
    { version: number; expirations: Map<string, number> }
  >()

  /**
   * 在新池、规则更新和 TTL 到期时核对已引用的对象。
   * @param pool 当前数据库池。
   * @param tables 通过 SQL 审查的物理对象。
   * @param version 当前规则版本。
   * @param signal 取消信号。
   * @returns 检测到结构或列权限变化的对象。
   */
  public async findStaleTables(
    pool: DbEnginePool,
    tables: DbTableConfig[],
    version: number,
    signal: AbortSignal
  ): Promise<DbTableConfig[]> {
    const previous = this.verified.get(pool)
    const cache = previous?.version === version ? previous.expirations : new Map<string, number>()
    this.verified.set(pool, { version, expirations: cache })
    const stale: DbTableConfig[] = []
    for (const table of tables) {
      const key = JSON.stringify([table.schemaName, table.tableName, table.fingerprint])
      // 规则版本变化后重新读取对象，缓存只跟随当前物理连接池。
      if ((cache.get(key) ?? 0) > Date.now()) continue
      const actual = await pool.inspect(table, signal)
      signal.throwIfAborted()
      if (!matchesDbSchema(table, actual)) stale.push(table)
      else cache.set(key, Date.now() + DB_MCP_DEFAULT_LIMITS.schemaFingerprintTtlMs)
    }
    return stale
  }

  /**
   * 逐列核对结果结构，并拒绝已由驱动转换成浮点数的精确数值。
   * @param result 驱动结果及协议列元数据。
   * @param plan 经保护的查询执行计划。
   * @param mssql 是否为 SQL Server 传输格式。
   * @returns 无返回值。
   * @throws 不兼容结果按结构漂移或执行失败处理。
   */
  public verifyResult(result: DbEngineResult, plan: ReviewedSqlResult, mssql: boolean): void {
    const count = plan.projectedColumns.length
    if (result.columns.length !== count || result.rows.some((row) => row.length !== count)) {
      throw new DbSqlGuardError('DB_SCHEMA_STALE', '结果列数与已确认结构不一致')
    }
    for (const [index, actual] of result.columns.entries()) {
      const rule = plan.projectedRules[index]
      const expected = plan.projectedColumns[index]
      const family = mssql && rule?.typeFamily === 'decimal' ? 'string' : rule?.typeFamily
      if (actual.name !== expected.name || (family && actual.family !== family)) {
        throw new DbSqlGuardError('DB_SCHEMA_STALE', '结果列名、顺序或类型与已确认结构不一致')
      }
      if (
        actual.family === 'decimal' ||
        actual.family === 'bigint' ||
        rule?.typeFamily === 'decimal'
      ) {
        if (
          result.rows.some(
            (row) =>
              row[index] !== null &&
              (typeof row[index] !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(row[index] as string))
          )
        ) {
          throw new DbSqlGuardError('DB_EXECUTION_FAILED', '驱动未返回可验证的精确数值')
        }
      }
    }
  }
}
