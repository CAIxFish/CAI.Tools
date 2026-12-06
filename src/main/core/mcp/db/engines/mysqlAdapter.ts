import { isIP } from 'node:net'
import mysql from 'mysql2/promise'
import { Types, type FieldPacket, type RowDataPacket } from 'mysql2'
import {
  DB_MCP_DEFAULT_LIMITS,
  type DbColumnTypeFamily
} from '../../../../../shared/mcp/mcpDbTypes'
import { isLoopbackDbHost } from '../dbSourceStore'
import { classifyDbConnectionError, DbConnectionError, type OpenDbPool } from './types'

/**
 * 按 MySQL 协议元数据识别返回列类型。
 * @param field 驱动列描述。
 * @returns 列类型家族。
 */
function mysqlFamily(field: FieldPacket): DbColumnTypeFamily {
  const type = field.columnType ?? field.type
  switch (type) {
    case Types.LONGLONG:
      return 'bigint'
    case Types.DECIMAL:
    case Types.NEWDECIMAL:
      return 'decimal'
    case Types.TINY:
      return field.columnLength === 1 ? 'boolean' : 'number'
    case Types.SHORT:
    case Types.LONG:
    case Types.INT24:
    case Types.FLOAT:
    case Types.DOUBLE:
      return 'number'
    case Types.BIT:
      return 'boolean'
    case Types.DATE:
    case Types.DATETIME:
    case Types.TIMESTAMP:
    case Types.YEAR:
    case Types.TIME:
      return 'date'
    case Types.JSON:
      return 'json'
    case Types.ENUM:
    case Types.SET:
      return 'string'
    default:
      return field.characterSet === 63 ? 'binary' : 'string'
  }
}

/**
 * 建立仅执行宿主审查语句和内部元数据查询的 MySQL 池。
 * @param source 已确认的连接配置。
 * @param password 当前解密的密码。
 * @returns 经过认证的 MySQL 适配器。
 * @throws 建连或 TLS 验证失败时抛出受控连接异常。
 */
export const openMysqlPool: OpenDbPool = async (source, password) => {
  if (!source.tlsEnabled && !isLoopbackDbHost(source.host))
    throw new DbConnectionError('certificate')
  const host = source.host.replace(/^\[|\]$/g, '')
  // mysql2 对 IP 字面量省略身份名称，TLS 可能用 localhost 验证对端。该路径要求真实证书 DNS 名称。
  if (source.tlsEnabled && isIP(host)) throw new DbConnectionError('certificate')
  const config = {
    host,
    port: source.port,
    database: source.database,
    user: source.username,
    password,
    ssl: source.tlsEnabled
      ? { ca: source.caCertPem, rejectUnauthorized: true, verifyIdentity: true }
      : undefined,
    connectTimeout: DB_MCP_DEFAULT_LIMITS.queryTimeoutMs,
    multipleStatements: false,
    // 同时关闭协议能力位和驱动本地文件回调。
    flags: ['-LOCAL_FILES'],
    infileStreamFactory: undefined,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    dateStrings: true,
    jsonStrings: true
  }
  const pool = mysql.createPool({
    ...config,
    connectionLimit: DB_MCP_DEFAULT_LIMITS.maxConcurrencyPerSource,
    waitForConnections: false
  })
  try {
    const connection = await pool.getConnection()
    connection.release()
  } catch (error) {
    await pool.end().catch(() => undefined)
    throw classifyDbConnectionError(error)
  }

  /**
   * 在只读事务内执行单个操作，取消时通过独立连接终止原线程上的语句。
   * @param signal 操作级取消信号。
   * @param operation 在同一物理连接上运行的操作。
   * @returns 操作结果。
   * @throws 查询、回滚或取消失败时抛出异常。
   */
  async function read<T>(
    signal: AbortSignal,
    operation: (connection: mysql.PoolConnection) => Promise<T>
  ): Promise<T> {
    signal.throwIfAborted()
    const connection = await pool.getConnection()
    let cancellation: Promise<void> | undefined
    /**
     * 在原连接归还前尝试服务端取消，避免线程被后继请求复用。
     * @returns 无返回值。
     */
    function cancel(): void {
      cancellation = (async () => {
        const control = await mysql.createConnection(config)
        try {
          await control.query({ sql: `KILL QUERY ${Number(connection.threadId)}`, timeout: 2_000 })
        } finally {
          control.destroy()
        }
      })()
        .catch(() => undefined)
        .finally(() => connection.destroy())
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      await connection.query('START TRANSACTION READ ONLY')
      signal.throwIfAborted()
      const result = await operation(connection)
      signal.throwIfAborted()
      await connection.rollback()
      signal.throwIfAborted()
      connection.release()
      return result
    } catch (error) {
      // 未确认事务结束时销毁连接，防止带状态的连接重新入池。
      if (cancellation) await cancellation
      else connection.destroy()
      throw error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  return {
    /**
     * 绑定参数并保留结果列顺序与重复列名。
     * @param sql 已审查的 SQL。
     * @param params MySQL 位置参数。
     * @param signal 取消信号。
     * @returns 驱动结果。
     */
    execute: (sql, params, signal) =>
      read(signal, async (connection) => {
        if (!Array.isArray(params)) throw new DbConnectionError('unknown')
        const [rows, fields] = await connection.execute<RowDataPacket[][]>(
          { sql, rowsAsArray: true },
          params
        )
        return {
          rows,
          columns: fields.map((field) => ({ name: field.name, family: mysqlFamily(field) }))
        }
      }),
    /**
     * 通过列目录的有效权限读取已选对象的可读结构。
     * @param table 已选对象。
     * @param signal 取消信号。
     * @returns 对象及其当前可读列。
     */
    inspect: (table, signal) =>
      read(signal, async (connection) => {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT c.COLUMN_NAME, c.COLUMN_TYPE, c.COLUMN_COMMENT, t.TABLE_TYPE
         FROM INFORMATION_SCHEMA.COLUMNS c
         JOIN INFORMATION_SCHEMA.TABLES t
           ON CAST(t.TABLE_SCHEMA AS BINARY) = CAST(c.TABLE_SCHEMA AS BINARY)
           AND CAST(t.TABLE_NAME AS BINARY) = CAST(c.TABLE_NAME AS BINARY)
         WHERE CAST(c.TABLE_SCHEMA AS BINARY) = CAST(DATABASE() AS BINARY)
           AND CAST(c.TABLE_NAME AS BINARY) = CAST(? AS BINARY)
           AND FIND_IN_SET('select', c.PRIVILEGES) > 0
         ORDER BY c.ORDINAL_POSITION`,
          [table.tableName]
        )
        return {
          tableName: table.tableName,
          objectType: rows[0]?.TABLE_TYPE === 'VIEW' ? 'view' : 'table',
          columns: rows.map((row) => ({
            columnName: row.COLUMN_NAME,
            dataType: row.COLUMN_TYPE,
            comment: row.COLUMN_COMMENT || undefined
          }))
        }
      }),
    /**
     * 在当前库发现有有效 SELECT 列权限的表和视图。
     * @param signal 操作取消信号。
     * @returns 最多 65 个可读对象。
     */
    listObjects: (signal) =>
      read(signal, async (connection) => {
        const [rows] = await connection.execute<RowDataPacket[]>(
          `SELECT DISTINCT t.TABLE_NAME, t.TABLE_TYPE
         FROM INFORMATION_SCHEMA.TABLES t
         JOIN INFORMATION_SCHEMA.COLUMNS c
           ON CAST(t.TABLE_SCHEMA AS BINARY) = CAST(c.TABLE_SCHEMA AS BINARY)
           AND CAST(t.TABLE_NAME AS BINARY) = CAST(c.TABLE_NAME AS BINARY)
         WHERE CAST(t.TABLE_SCHEMA AS BINARY) = CAST(DATABASE() AS BINARY)
           AND FIND_IN_SET('select', c.PRIVILEGES) > 0
         ORDER BY t.TABLE_NAME LIMIT 65`
        )
        return rows.map((row) => ({
          tableName: row.TABLE_NAME,
          objectType: row.TABLE_TYPE === 'VIEW' ? 'view' : 'table'
        }))
      }),
    /**
     * 关闭当前连接池。
     * @returns 关闭操作。
     */
    close: () => pool.end()
  }
}
