import { describe, expect, it } from 'vitest'
import { DbSqlGuardError, reviewAndRebuildSql } from '../../../src/main/core/mcp/db/dbSqlGuard'
import type { DbEngine, DbSourceConfig } from '../../../src/shared/mcp/mcpDbTypes'

function makeTestSource(engine: DbEngine): DbSourceConfig {
  return {
    datasourceId: `db_${engine}`,
    displayName: `${engine} 测试库`,
    engine,
    host: '127.0.0.1',
    port: engine === 'mysql' ? 3306 : 1433,
    database: 'app_db',
    username: 'ro_user',
    tlsEnabled: false,
    enabled: true,
    ruleVersion: 1,
    authorizedClientIds: ['client_1'],
    credentialStatus: 'ok',
    createdAt: 1000,
    updatedAt: 1000,
    tables: [
      {
        schemaName: engine === 'mssql' ? 'dbo' : undefined,
        tableName: 'users',
        objectType: 'table',
        enabled: true,
        fingerprint: 'fp_users',
        lastVerifiedAt: 1000,
        fields: [
          {
            columnName: 'id',
            dataType: 'BIGINT',
            typeFamily: 'bigint',
            action: 'allow',
            reviewStatus: 'confirmed',
            mandatoryCredential: false
          },
          {
            columnName: 'status',
            dataType: 'VARCHAR(32)',
            typeFamily: 'string',
            action: 'allow',
            reviewStatus: 'confirmed',
            mandatoryCredential: false
          },
          {
            columnName: 'phone',
            dataType: 'VARCHAR(20)',
            typeFamily: 'string',
            action: 'mask_partial',
            partialMaskType: 'phone',
            reviewStatus: 'confirmed',
            mandatoryCredential: false
          },
          {
            columnName: 'api_key',
            dataType: 'VARCHAR(64)',
            typeFamily: 'string',
            action: 'deny',
            reviewStatus: 'confirmed',
            mandatoryCredential: true
          },
          {
            columnName: 'unreviewed_note',
            dataType: 'VARCHAR(255)',
            typeFamily: 'string',
            action: 'allow',
            reviewStatus: 'pending',
            mandatoryCredential: false
          }
        ]
      },
      {
        schemaName: engine === 'mssql' ? 'dbo' : undefined,
        tableName: 'orders',
        objectType: 'table',
        enabled: true,
        fingerprint: 'fp_orders',
        lastVerifiedAt: 1000,
        fields: [
          {
            columnName: 'id',
            dataType: 'BIGINT',
            typeFamily: 'bigint',
            action: 'allow',
            reviewStatus: 'confirmed',
            mandatoryCredential: false
          },
          {
            columnName: 'user_id',
            dataType: 'BIGINT',
            typeFamily: 'bigint',
            action: 'allow',
            reviewStatus: 'confirmed',
            mandatoryCredential: false
          },
          {
            columnName: 'amount',
            dataType: 'DECIMAL(12,2)',
            typeFamily: 'decimal',
            action: 'allow',
            reviewStatus: 'confirmed',
            mandatoryCredential: false
          }
        ]
      }
    ]
  }
}

describe('数据库 MCP SQL AST 安全审查与规范化重建', () => {
  it('MySQL 四项合法只读查询通过审查，剥离注释并注入 N+1 行上限', () => {
    const source = makeTestSource('mysql')

    // 1. 普通字段绑定参数筛选
    const q1 = reviewAndRebuildSql({
      engine: 'mysql',
      source,
      sql: 'SELECT /* 用户筛选 */ id, status FROM users WHERE status = ? LIMIT 10',
      params: ['active'],
      maxRows: 200
    })
    expect(q1.normalizedSql).not.toContain('/*')
    expect(q1.executionSql).toContain('LIMIT 11')
    expect(q1.effectiveMaxRows).toBe(10)
    expect(q1.boundParams).toEqual(['active'])

    // 2. 按允许字段分组计数
    const q2 = reviewAndRebuildSql({
      engine: 'mysql',
      source,
      sql: 'SELECT status, COUNT(*) AS cnt FROM users GROUP BY status',
      params: [],
      maxRows: 50
    })
    expect(q2.executionSql).toContain('LIMIT 51')
    expect(q2.effectiveMaxRows).toBe(50)

    // 3. 同库已授权对象关联
    const q3 = reviewAndRebuildSql({
      engine: 'mysql',
      source,
      sql: 'SELECT u.id, o.amount FROM users u INNER JOIN orders o ON u.id = o.user_id WHERE u.status = ?',
      params: ['paid']
    })
    expect(q3.referencedTables.sort()).toEqual(['orders', 'users'])

    // 4. 掩码字段通过别名直接投影
    const q4 = reviewAndRebuildSql({
      engine: 'mysql',
      source,
      sql: 'SELECT u.id, u.phone AS masked_phone FROM users u WHERE u.id = ?',
      params: [42]
    })
    expect(q4.projectedColumns).toEqual([
      { name: 'id', sourceTable: 'users', sourceColumn: 'id', action: 'allow', masked: false },
      {
        name: 'masked_phone',
        sourceTable: 'users',
        sourceColumn: 'phone',
        action: 'mask_partial',
        masked: true
      }
    ])
  })

  it('SQL Server 合法查询重建后保留无方括号的 @param 命名参数并注入 TOP (N+1)', () => {
    const source = makeTestSource('mssql')
    const reviewed = reviewAndRebuildSql({
      engine: 'mssql',
      source,
      sql: 'SELECT TOP (15) u.id, u.phone AS mobile FROM dbo.users u WHERE u.status = @status',
      params: { status: 'active' },
      maxRows: 200
    })

    expect(reviewed.normalizedSql).toContain('@status')
    expect(reviewed.normalizedSql).not.toContain('[@status]')
    expect(reviewed.executionSql).toContain('TOP (16)')
    expect(reviewed.boundParams).toEqual({ status: 'active' })
    expect(reviewed.projectedColumns[1]).toMatchObject({ name: 'mobile', masked: true })
  })

  it('拦截危险语句、条件注释、非白名单函数、系统变量与越权/待确认字段', () => {
    const mysqlSource = makeTestSource('mysql')
    const mssqlSource = makeTestSource('mssql')

    const rejectCases: Array<{ engine: DbEngine; sql: string; params?: unknown; code?: string }> = [
      { engine: 'mysql', sql: 'DELETE FROM users WHERE id = 1' },
      { engine: 'mysql', sql: 'SELECT id FROM users; DROP TABLE users' },
      { engine: 'mysql', sql: 'SELECT /*!50000 api_key, */ id FROM users' },
      { engine: 'mysql', sql: 'SELECT * FROM users' },
      { engine: 'mysql', sql: 'SELECT u.* FROM users u' },
      { engine: 'mysql', sql: 'SELECT id FROM users FOR UPDATE' },
      { engine: 'mysql', sql: 'SELECT SLEEP(5) FROM users' },
      { engine: 'mysql', sql: 'SELECT LOAD_FILE("/etc/passwd") FROM users' },
      { engine: 'mysql', sql: 'SELECT @@datadir FROM users' },
      { engine: 'mysql', sql: 'SELECT id, api_key FROM users' },
      { engine: 'mysql', sql: 'SELECT id FROM other_db.users' },
      { engine: 'mysql', sql: 'SELECT id, unreviewed_note FROM users', code: 'DB_SCHEMA_STALE' },
      { engine: 'mysql', sql: 'SELECT id FROM users WHERE id IN (?)', params: [[1, 2]] },
      { engine: 'mssql', sql: 'SELECT id INTO dbo.tmp_users FROM dbo.users' },
      { engine: 'mssql', sql: 'SELECT @a = id FROM dbo.users' },
      { engine: 'mssql', sql: 'SELECT SERVERPROPERTY("Edition") FROM dbo.users' },
      { engine: 'mssql', sql: 'SELECT id FROM dbo.users WITH (NOLOCK)' },
      { engine: 'mssql', sql: 'SELECT id FROM dbo.users OPTION (RECOMPILE)' }
    ]

    for (const c of rejectCases) {
      const source = c.engine === 'mysql' ? mysqlSource : mssqlSource
      let caught: unknown
      try {
        reviewAndRebuildSql({
          engine: c.engine,
          source,
          sql: c.sql,
          params: c.params as never
        })
      } catch (err) {
        caught = err
      }
      expect(caught, `应当拦截 SQL: ${c.sql}`).toBeInstanceOf(DbSqlGuardError)
      expect((caught as DbSqlGuardError).errorCode).toBe(c.code || 'QUERY_REJECTED')
    }
  })

  it('严格阻止掩码字段用于条件筛选、排序、分组、去重、关联或任何表达式计算', () => {
    const source = makeTestSource('mysql')
    const blockedQueries = [
      'SELECT id FROM users WHERE phone = ?',
      'SELECT id FROM users ORDER BY phone DESC',
      'SELECT phone, COUNT(*) FROM users GROUP BY phone',
      'SELECT DISTINCT phone FROM users',
      'SELECT COUNT(DISTINCT phone) FROM users',
      'SELECT SUBSTRING(phone, 1, 3) AS prefix FROM users',
      'SELECT CASE WHEN phone IS NULL THEN 0 ELSE 1 END AS has_phone FROM users',
      'SELECT u.id FROM users u JOIN orders o ON u.phone = o.amount',
      'SELECT id FROM users WHERE id IN (SELECT id FROM users WHERE phone = ?)'
    ]

    for (const sql of blockedQueries) {
      expect(
        () =>
          reviewAndRebuildSql({
            engine: 'mysql',
            source,
            sql,
            params: sql.includes('?') ? ['13800000000'] : []
          }),
        `应当阻止掩码字段越界使用: ${sql}`
      ).toThrow(DbSqlGuardError)
    }
  })
})
