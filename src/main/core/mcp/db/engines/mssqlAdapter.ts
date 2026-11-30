import mssql from 'mssql'
import { DB_MCP_DEFAULT_LIMITS } from '../../../../../shared/mcp/mcpDbTypes'
import { normalizeColumnTypeFamily } from '../dbFieldClassifier'
import { isLoopbackDbHost } from '../dbSourceStore'
import { classifyDbConnectionError, DbConnectionError, type OpenDbPool } from './types'

/**
 * 建立经过认证、保留结果列顺序的 SQL Server 连接池。
 * @param source 已确认的连接配置。
 * @param password 当前解密的密码。
 * @returns SQL Server 连接池适配器。
 * @throws 建连失败时抛出受控故障。
 */
export const openMssqlPool: OpenDbPool = async (source, password) => {
  if (!source.tlsEnabled && !isLoopbackDbHost(source.host))
    throw new DbConnectionError('certificate')
  const server = source.host.replace(/^\[|\]$/g, '')
  const pool = new mssql.ConnectionPool({
    server,
    port: source.port,
    database: source.database,
    user: source.username,
    password,
    connectionTimeout: DB_MCP_DEFAULT_LIMITS.queryTimeoutMs,
    requestTimeout: DB_MCP_DEFAULT_LIMITS.queryTimeoutMs,
    pool: { max: DB_MCP_DEFAULT_LIMITS.maxConcurrencyPerSource, min: 0 },
    options: {
      encrypt: source.tlsEnabled,
      trustServerCertificate: false,
      serverName: server,
      cryptoCredentialsDetails: source.caCertPem ? { ca: source.caCertPem } : undefined
    }
  })
  // 驱动会另行广播连接错误，单次请求负责对调用方报告固定错误码。
  pool.on('error', () => undefined)
  try {
    await pool.connect()
  } catch (error) {
    await pool.close().catch(() => undefined)
    throw classifyDbConnectionError(error)
  }

  /**
   * 执行 SQL 并让 Tedious 在取消时发送 TDS ATTENTION。
   * @param sql 已审查 SQL 或宿主元数据语句。
   * @param params 命名标量参数。
   * @param signal 请求级取消信号。
   * @param arrayRowMode 是否按列序号返回。
   * @returns 查询及列元数据。
   * @throws 请求失败或取消时抛出异常。
   */
  async function run<T>(
    sql: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    arrayRowMode: boolean
  ): Promise<mssql.IResult<T>> {
    signal.throwIfAborted()
    const request = pool.request()
    request.arrayRowMode = arrayRowMode
    for (const [name, value] of Object.entries(params)) request.input(name, value)
    /**
     * 请求驱动取消执行，并由驱动处理连接状态及归还。
     * @returns 无返回值。
     */
    function cancel(): void {
      request.cancel()
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      return await request.query<T>(sql)
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  return {
    /**
     * 绑定参数并按驱动列序返回结果。
     * @param sql 已审查 SQL。
     * @param params 命名参数。
     * @param signal 请求级取消信号。
     * @returns 行与列元数据。
     */
    execute: async (sql, params, signal) => {
      if (Array.isArray(params)) throw new DbConnectionError('unknown')
      const result = await run<[unknown[]]>(sql, params, signal, true)
      const columnSets = (
        result as unknown as {
          columns: Array<Array<{ name: string; type: { declaration: string } }>>
        }
      ).columns
      if (result.recordsets.length !== 1 || columnSets?.length !== 1)
        throw new DbConnectionError('unknown')
      return {
        rows: result.recordset,
        columns: columnSets[0].map((column) => ({
          name: column.name,
          family: normalizeColumnTypeFamily(column.type.declaration)
        }))
      }
    },
    /**
     * 使用有效列权限和系统目录探测已选表或视图。
     * @param table 已选对象。
     * @param signal 请求级取消信号。
     * @returns 当前可读列与对象类型。
     */
    inspect: async (table, signal) => {
      const schemaName = table.schemaName || 'dbo'
      const result = await run<{ name: string; dataType: string; objectType: 'U' | 'V' }>(
        `SELECT c.name, o.type AS objectType,
           t.name + CASE
             WHEN t.name IN ('decimal', 'numeric') THEN CONCAT('(', c.precision, ',', c.scale, ')')
             WHEN t.name IN ('char', 'nchar', 'varchar', 'nvarchar', 'binary', 'varbinary')
               THEN CONCAT('(', CASE WHEN c.max_length = -1 THEN 'max' ELSE CONVERT(varchar(8),
                 c.max_length / CASE WHEN t.name IN ('nvarchar', 'nchar') THEN 2 ELSE 1 END) END, ')')
             WHEN t.name IN ('time', 'datetime2', 'datetimeoffset') THEN CONCAT('(', c.scale, ')')
             ELSE '' END AS dataType
         FROM sys.columns c JOIN sys.objects o ON o.object_id = c.object_id
         JOIN sys.schemas s ON s.schema_id = o.schema_id
         JOIN sys.types t ON t.user_type_id = c.system_type_id AND t.system_type_id = c.system_type_id
         WHERE s.name = @schemaName AND o.name = @tableName AND o.type IN ('U', 'V')
           AND HAS_PERMS_BY_NAME(QUOTENAME(s.name) + '.' + QUOTENAME(o.name), 'OBJECT', 'SELECT', c.name, 'COLUMN') = 1
         ORDER BY c.column_id`,
        { schemaName, tableName: table.tableName },
        signal,
        false
      )
      return {
        schemaName,
        tableName: table.tableName,
        objectType: result.recordset[0]?.objectType?.trim() === 'V' ? 'view' : 'table',
        columns: result.recordset.map((row) => ({ columnName: row.name, dataType: row.dataType }))
      }
    },
    /**
     * 发现至少有一个可读列的用户表和视图。
     * @param signal 操作取消信号。
     * @returns 最多 65 个已授权对象。
     */
    listObjects: async (signal) => {
      const result = await run<{ schemaName: string; tableName: string; objectType: string }>(
        `SELECT TOP (65) s.name AS schemaName, o.name AS tableName, o.type AS objectType
         FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id
         WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 AND EXISTS (
           SELECT 1 FROM sys.columns c WHERE c.object_id = o.object_id
             AND HAS_PERMS_BY_NAME(QUOTENAME(s.name) + '.' + QUOTENAME(o.name), 'OBJECT', 'SELECT', c.name, 'COLUMN') = 1
         ) ORDER BY s.name, o.name`,
        {},
        signal,
        false
      )
      return result.recordset.map(({ schemaName, tableName, objectType }) => ({
        schemaName,
        tableName,
        objectType: objectType.trim() === 'V' ? 'view' : 'table'
      }))
    },
    /**
     * 关闭当前连接池。
     * @returns 池关闭操作。
     */
    close: () => pool.close()
  }
}
