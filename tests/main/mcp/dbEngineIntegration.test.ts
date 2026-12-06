import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import mssql from 'mssql'
import mysql from 'mysql2/promise'
import { expect, it, vi } from 'vitest'
import { mergeTableSchemasWithRules } from '../../../src/main/core/mcp/db/dbDdlParser'
import { DbSchemaInspector } from '../../../src/main/core/mcp/db/dbSchemaInspector'
import { sanitizeAndBudgetDbRows } from '../../../src/main/core/mcp/db/dbResultSanitizer'
import { reviewAndRebuildSql } from '../../../src/main/core/mcp/db/dbSqlGuard'
import { openMssqlPool } from '../../../src/main/core/mcp/db/engines/mssqlAdapter'
import { openMysqlPool } from '../../../src/main/core/mcp/db/engines/mysqlAdapter'
import type { DbEnginePool } from '../../../src/main/core/mcp/db/engines/types'
import type {
  DbQueryParams,
  DbSourceConfig,
  DbTableConfig
} from '../../../src/shared/mcp/mcpDbTypes'

const matrixReport = process.env.CAI_DB_MATRIX_REPORT === '1'
const require = createRequire(import.meta.url)

/**
 * 输出由合成样例计算的冻结矩阵条目。
 * @param result 不含连接配置或密码的测试证据。
 * @returns 无返回值。
 */
function reportMatrix(result: Record<string, unknown>): void {
  if (matrixReport) console.log(`DB_MATRIX ${JSON.stringify(result)}`)
}

/**
 * 等待测试查询在服务器端进入等待，取消后验证该服务器请求已结束。
 * @param pool 被测驱动连接池。
 * @param sql 被阻塞的只读查询。
 * @param params 查询绑定参数。
 * @param active 读取服务器端被阻塞请求数量。
 * @returns 服务器确认取消后的 Promise。
 */
async function cancelBlockedQuery(
  pool: DbEnginePool,
  sql: string,
  params: DbQueryParams,
  active: () => Promise<number>
) {
  const controller = new AbortController()
  const request = pool.execute(sql, params, controller.signal).then(
    () => 'completed',
    () => 'cancelled'
  )
  try {
    await vi.waitFor(async () => expect(await active()).toBe(1), { timeout: 3_000 })
    controller.abort()
    expect(await request).toBe('cancelled')
    await vi.waitFor(async () => expect(await active()).toBe(0), { timeout: 3_000 })
  } finally {
    controller.abort()
    await request
  }
}

/**
 * 使用隔离库管理员持有测试表锁，并观察只读查询是否真正从服务器退出。
 * @param pool 被测只读连接池。
 * @param source 只读连接配置。
 * @param password 仅用于隔离测试的管理员密码。
 * @param sql 被阻塞的只读查询。
 * @param params 查询绑定参数。
 * @returns 解锁后的 Promise。
 */
async function verifyCancellation(
  pool: DbEnginePool,
  source: DbSourceConfig,
  password: string,
  sql: string,
  params: DbQueryParams
) {
  if (source.engine === 'mysql') {
    const admin = await mysql.createConnection({
      host: source.host,
      port: source.port,
      database: source.database,
      user: 'root',
      password,
      ssl: source.tlsEnabled
        ? { ca: source.caCertPem, rejectUnauthorized: true, verifyIdentity: true }
        : undefined
    })
    try {
      await admin.query('LOCK TABLES cai_mcp_m3_probe WRITE')
      await cancelBlockedQuery(pool, sql, params, async () => {
        const [rows] = await admin.execute<mysql.RowDataPacket[]>(
          "SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.PROCESSLIST WHERE USER = ? AND INFO LIKE 'SELECT%FROM%cai_mcp_m3_probe%'",
          [source.username]
        )
        return Number(rows[0].n)
      })
    } finally {
      await admin.end()
    }
  } else {
    const admin = await new mssql.ConnectionPool({
      server: source.host,
      port: source.port,
      database: source.database,
      user: 'sa',
      password,
      options: {
        encrypt: source.tlsEnabled,
        trustServerCertificate: false,
        cryptoCredentialsDetails: source.caCertPem ? { ca: source.caCertPem } : undefined
      }
    }).connect()
    const tx = new mssql.Transaction(admin)
    try {
      await tx.begin()
      await tx.request().query('SELECT id FROM dbo.cai_mcp_m3_probe WITH (TABLOCKX, HOLDLOCK)')
      await cancelBlockedQuery(pool, sql, params, async () => {
        const result = await admin.request().input('login', source.username).query<{
          n: number
        }>('SELECT COUNT(*) AS n FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions s ON r.session_id = s.session_id WHERE s.login_name = @login AND r.blocking_session_id > 0')
        return result.recordset[0].n
      })
    } finally {
      await tx.rollback().catch(() => undefined)
      await admin.close()
    }
  }
}

/**
 * 从隔离测试连接串提取驱动所需配置。
 * @param engine 目标引擎。
 * @param connectionString 隔离实例只读凭据。
 * @returns 数据源、单独传递的密码、连接工厂及可选 CA 文件路径。
 */
function fixtureSource(engine: DbSourceConfig['engine'], connectionString: string) {
  const uri = engine === 'mysql' ? new URL(connectionString) : undefined
  const sqlConfig =
    engine === 'mssql' ? mssql.ConnectionPool.parseConnectionString(connectionString) : undefined
  const source: DbSourceConfig = {
    datasourceId: 'integration',
    displayName: '隔离测试库',
    engine,
    host: uri?.hostname ?? sqlConfig!.server,
    port: uri ? Number(uri.port || 3306) : (sqlConfig?.port ?? 1433),
    database: uri ? uri.pathname.slice(1) : (sqlConfig?.database ?? ''),
    username: uri ? decodeURIComponent(uri.username) : (sqlConfig?.user ?? ''),
    tlsEnabled: uri
      ? uri.searchParams.get('tls') !== 'false'
      : sqlConfig?.options?.encrypt !== false,
    enabled: true,
    ruleVersion: 1,
    authorizedClientIds: ['fixture'],
    tables: [],
    credentialStatus: 'ok',
    createdAt: 0,
    updatedAt: 0
  }
  const caFile =
    engine === 'mysql' ? process.env.CAI_DB_M3_MYSQL_CA_FILE : process.env.CAI_DB_M3_MSSQL_CA_FILE
  if (caFile) source.caCertPem = readFileSync(caFile, 'utf8')
  const password = uri ? decodeURIComponent(uri.password) : (sqlConfig?.password ?? '')
  const open = engine === 'mysql' ? openMysqlPool : openMssqlPool
  return { source, password, open, caFile }
}

/**
 * 构造待探测的隔离样例表描述。
 * @param engine 目标引擎。
 * @param tableName 样例表名。
 * @returns 待确认结构占位配置。
 */
function fixtureTable(engine: DbSourceConfig['engine'], tableName: string): DbTableConfig {
  return {
    schemaName: engine === 'mssql' ? 'dbo' : undefined,
    tableName,
    enabled: true,
    objectType: 'table',
    fingerprint: '',
    lastVerifiedAt: 0,
    fields: []
  }
}

/**
 * 按实际探针结果确认测试中允许查询的普通列。
 * @param source 当前数据库数据源。
 * @param pool 当前只读池。
 * @param tableNames 隔离库中选定的样例表名。
 * @param signal 用于限制元数据探针的取消信号。
 * @returns 已确认且启用的样例表配置。
 */
async function confirmFixtureTables(
  source: DbSourceConfig,
  pool: DbEnginePool,
  tableNames: string[],
  signal: AbortSignal
): Promise<DbTableConfig[]> {
  const actualTables = []
  for (const name of tableNames) {
    actualTables.push(await pool.inspect(fixtureTable(source.engine, name), signal))
  }
  return mergeTableSchemasWithRules({ actualTables, existingTables: [] }).map((table) => ({
    ...table,
    enabled: true,
    fields: table.fields.map((field) => ({
      ...field,
      action: field.columnName === 'private_marker' ? 'deny' : 'allow',
      reviewStatus: 'confirmed'
    }))
  }))
}

/**
 * 使用宿主预检、驱动执行与出站脱敏校验真实样例。
 * @param source 已确认的样例数据源。
 * @param pool 当前只读池。
 * @param sql 输入 SQL。
 * @param signal 用于限制测试查询的取消信号。
 * @param params 可选标量参数。
 * @returns 经过脱敏与响应预算控制的结构化结果。
 */
async function safeFixtureQuery(
  source: DbSourceConfig,
  pool: DbEnginePool,
  sql: string,
  signal: AbortSignal,
  params?: DbQueryParams
) {
  const plan = reviewAndRebuildSql({ engine: source.engine, source, sql, params })
  const result = await pool.execute(plan.executionSql, plan.boundParams, signal)
  new DbSchemaInspector().verifyResult(result, plan, source.engine === 'mssql')
  return sanitizeAndBudgetDbRows({
    rawRows: result.rows,
    columns: plan.projectedColumns,
    effectiveMaxRows: plan.effectiveMaxRows
  }).payload
}

/**
 * 在隔离库上使用常规只读账号核查四条业务基线及不支持的输入。
 * @param engine 目标引擎。
 * @param connectionString 隔离库的常规只读账号连接串。
 * @returns 验证完成后的 Promise。
 */
async function verifyReadonlyAccount(
  engine: DbSourceConfig['engine'],
  connectionString: string
): Promise<void> {
  const { source, password, open } = fixtureSource(engine, connectionString)
  const pool = await open(source, password)
  try {
    const signal = AbortSignal.timeout(8_000)
    const versionQuery =
      engine === 'mysql'
        ? 'SELECT VERSION() AS version'
        : "SELECT CONVERT(varchar(32), SERVERPROPERTY('ProductVersion')) AS version"
    const noParams = engine === 'mysql' ? [] : {}
    const [version] = (await pool.execute(versionQuery, noParams, signal)).rows[0]
    const driverVersion =
      engine === 'mysql'
        ? require('mysql2/package.json').version
        : require('mssql/package.json').version
    const parserVersion = require('node-sql-parser/package.json').version
    const tediousVersion =
      engine === 'mssql'
        ? createRequire(require.resolve('mssql'))('tedious/package.json').version
        : undefined
    reportMatrix({
      engine,
      version,
      driverVersion,
      tediousVersion,
      parserVersion,
      placeholder: engine === 'mysql' ? '?' : '@status',
      tls: source.tlsEnabled ? (source.caCertPem ? 'custom-ca' : 'system-ca') : 'loopback-disabled'
    })

    source.tables = await confirmFixtureTables(
      source,
      pool,
      ['cai_mcp_m3_probe', 'cai_mcp_matrix_orders'],
      signal
    )
    expect(source.tables[0].fields.map((field) => field.columnName)).toEqual([
      'id',
      'amount',
      'private_marker',
      'status'
    ])
    const bound = await safeFixtureQuery(
      source,
      pool,
      `SELECT id FROM cai_mcp_m3_probe WHERE status = ${engine === 'mysql' ? '?' : '@status'}`,
      signal,
      engine === 'mysql' ? ['active'] : { status: 'active' }
    )
    const grouped = await safeFixtureQuery(
      source,
      pool,
      'SELECT status, COUNT(id) AS total FROM cai_mcp_m3_probe GROUP BY status',
      signal
    )
    const joined = await safeFixtureQuery(
      source,
      pool,
      'SELECT p.id, o.order_id FROM cai_mcp_m3_probe AS p JOIN cai_mcp_matrix_orders AS o ON p.id = o.user_id',
      signal
    )
    const maskedSource: DbSourceConfig = {
      ...source,
      tables: source.tables.map((table) => ({
        ...table,
        fields: table.fields.map((field) =>
          field.columnName === 'amount' ? { ...field, action: 'mask_full' } : field
        )
      }))
    }
    const masked = await safeFixtureQuery(
      maskedSource,
      pool,
      'SELECT amount AS protected_amount FROM cai_mcp_m3_probe',
      signal
    )
    const cases = [
      { scenario: 'bound-parameter', expected: [['9007199254740993']], actual: bound.rows },
      {
        scenario: 'group-count',
        expected: [['active', '1']],
        actual: grouped.rows.map((row) => row.map(String))
      },
      {
        scenario: 'same-database-join',
        expected: [['9007199254740993', '7001']],
        actual: joined.rows
      },
      { scenario: 'masked-alias', expected: [['******']], actual: masked.rows }
    ]
    for (const entry of cases) {
      expect(entry.actual).toEqual(entry.expected)
      reportMatrix({ engine, account: 'read-only', ...entry })
    }
    expect(masked.columns[0].name).toBe('protected_amount')
    expect(masked.maskedColumnIndexes).toEqual([0])

    // 这些变体在宿主预检终止，不会交给数据库执行。
    const rejected = [
      ['wildcard', 'SELECT * FROM cai_mcp_m3_probe'],
      ['denied-projection', 'SELECT private_marker FROM cai_mcp_m3_probe'],
      ['masked-predicate', 'SELECT id FROM cai_mcp_m3_probe WHERE amount > 0'],
      ['unlisted-table', 'SELECT id FROM cai_mcp_matrix_unlisted']
    ]
    for (const [scenario, sql] of rejected) {
      expect(() => reviewAndRebuildSql({ engine, source: maskedSource, sql })).toThrow(
        expect.objectContaining({ errorCode: 'QUERY_REJECTED' })
      )
      reportMatrix({
        engine,
        account: 'read-only',
        scenario,
        expected: 'QUERY_REJECTED',
        actual: 'QUERY_REJECTED'
      })
    }
  } finally {
    await pool.close()
  }
}

/**
 * 对预置的隔离实例验证列级授权和高精度结果。
 * @param engine 目标引擎。
 * @param connectionString 隔离实例只读凭据，账号仅有 id 和 amount 列的 SELECT 权限。
 * @returns 验证完成后的 Promise。
 */
async function verifyPartialColumnAccount(
  engine: DbSourceConfig['engine'],
  connectionString: string
) {
  const { source, password, open, caFile } = fixtureSource(engine, connectionString)
  const pool = await open(source, password)
  try {
    const target = fixtureTable(engine, 'cai_mcp_m3_probe')
    const signal = AbortSignal.timeout(8_000)
    const actual = await pool.inspect(target, signal)
    expect(actual.columns.map((column) => column.columnName)).toEqual(['id', 'amount'])
    const [merged] = mergeTableSchemasWithRules({ actualTables: [actual], existingTables: [] })
    source.tables = [
      {
        ...merged,
        enabled: true,
        fields: merged.fields.map((field) => ({
          ...field,
          action: 'allow',
          reviewStatus: 'confirmed'
        }))
      }
    ]
    const plan = reviewAndRebuildSql({
      engine,
      source,
      sql:
        engine === 'mysql'
          ? 'SELECT id, amount FROM cai_mcp_m3_probe WHERE amount > ?'
          : 'SELECT id, amount FROM dbo.cai_mcp_m3_probe WHERE amount > @minimum',
      params: engine === 'mysql' ? [0] : { minimum: 0 }
    })
    const result = await pool.execute(plan.executionSql, plan.boundParams, signal)
    new DbSchemaInspector().verifyResult(result, plan, engine === 'mssql')
    expect(result.rows).toEqual([['9007199254740993', '9007199254740993.1234']])
    reportMatrix({
      engine,
      account: 'column-only',
      scenario: 'column-metadata-and-query',
      expected: {
        columns: ['id', 'amount'],
        rows: [['9007199254740993', '9007199254740993.1234']]
      },
      actual: { columns: actual.columns.map((column) => column.columnName), rows: result.rows }
    })
    const privateColumnSql =
      engine === 'mysql'
        ? 'SELECT private_marker FROM cai_mcp_m3_probe'
        : 'SELECT private_marker FROM dbo.cai_mcp_m3_probe'
    await expect(
      pool.execute(privateColumnSql, engine === 'mysql' ? [] : {}, signal)
    ).rejects.toMatchObject(
      engine === 'mysql' ? { code: 'ER_COLUMNACCESS_DENIED_ERROR' } : { number: 230 }
    )
    reportMatrix({
      engine,
      account: 'column-only',
      scenario: 'ungranted-column',
      expected: 'database-permission-denied',
      actual: 'database-permission-denied'
    })

    const grouped = reviewAndRebuildSql({
      engine,
      source,
      sql: 'SELECT id, COUNT(id) AS total FROM cai_mcp_m3_probe GROUP BY id'
    })
    const counts = await pool.execute(grouped.executionSql, grouped.boundParams, signal)
    new DbSchemaInspector().verifyResult(counts, grouped, engine === 'mssql')
    expect(counts.rows[0].map(String)).toEqual(['9007199254740993', '1'])

    const joined = reviewAndRebuildSql({
      engine,
      source,
      sql: 'SELECT a.id AS matched_id FROM cai_mcp_m3_probe AS a JOIN cai_mcp_m3_probe AS b ON a.id = b.id'
    })
    const matches = await pool.execute(joined.executionSql, joined.boundParams, signal)
    new DbSchemaInspector().verifyResult(matches, joined, engine === 'mssql')
    expect(matches.rows).toEqual([['9007199254740993']])

    const maskedSource: DbSourceConfig = {
      ...source,
      tables: source.tables.map((table) => ({
        ...table,
        fields: table.fields.map((field) =>
          field.columnName === 'amount' ? { ...field, action: 'mask_full' } : field
        )
      }))
    }
    const mask = reviewAndRebuildSql({
      engine,
      source: maskedSource,
      sql: 'SELECT amount AS protected_amount FROM cai_mcp_m3_probe'
    })
    const raw = await pool.execute(mask.executionSql, mask.boundParams, signal)
    new DbSchemaInspector().verifyResult(raw, mask, engine === 'mssql')
    expect(
      sanitizeAndBudgetDbRows({
        rawRows: raw.rows,
        columns: mask.projectedColumns,
        effectiveMaxRows: mask.effectiveMaxRows
      }).payload
    ).toMatchObject({ rows: [['******']], maskedColumnIndexes: [0] })

    const adminPassword = process.env.CAI_DB_M3_LOCK_FIXTURE_PASSWORD
    if (adminPassword) {
      await verifyCancellation(pool, source, adminPassword, plan.executionSql, plan.boundParams)
      await expect(
        pool.execute(plan.executionSql, plan.boundParams, AbortSignal.timeout(3_000))
      ).resolves.toMatchObject({ rows: result.rows })
      reportMatrix({
        engine,
        account: 'column-only',
        scenario: 'cancel-and-reuse',
        actual: 'passed'
      })
    }
    if (caFile && source.tlsEnabled) {
      // 两个测试证书分别只认证各自的数据库地址。
      const otherAddress = engine === 'mysql' ? '127.0.0.1' : 'localhost'
      await expect(open({ ...source, host: otherAddress }, password)).rejects.toMatchObject({
        kind: 'certificate'
      })
      await expect(open({ ...source, caCertPem: undefined }, password)).rejects.toMatchObject({
        kind: 'certificate'
      })
      reportMatrix({
        engine,
        account: 'column-only',
        scenario: 'tls-reject-invalid-identity-or-ca',
        actual: 'certificate'
      })
    }
  } finally {
    await pool.close()
  }
}

const mysqlUrl = process.env.CAI_DB_M3_MYSQL_URL
const mssqlConnection = process.env.CAI_DB_M3_MSSQL_CONNECTION
const mysqlReadonly = process.env.CAI_DB_MATRIX_MYSQL_URL
const mssqlReadonly = process.env.CAI_DB_MATRIX_MSSQL_CONNECTION
it.skipIf(!mysqlReadonly)(
  'MySQL 常规只读账号通过首版 SQL 基线和预检拒绝变体',
  async () => {
    await verifyReadonlyAccount('mysql', mysqlReadonly!)
  },
  15_000
)
it.skipIf(!mssqlReadonly)(
  'SQL Server 常规只读账号通过首版 SQL 基线和预检拒绝变体',
  async () => {
    await verifyReadonlyAccount('mssql', mssqlReadonly!)
  },
  15_000
)
it.skipIf(!mysqlUrl)(
  'MySQL 真库仅公开有 SELECT 权限的列，并精确返回高精度值',
  async () => {
    await verifyPartialColumnAccount('mysql', mysqlUrl!)
  },
  15_000
)
it.skipIf(!mssqlConnection)(
  'SQL Server 真库无需 VIEW DEFINITION 即可筛选可读列和返回精确数值',
  async () => {
    await verifyPartialColumnAccount('mssql', mssqlConnection!)
  },
  15_000
)
