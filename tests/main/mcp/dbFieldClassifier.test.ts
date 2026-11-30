import { describe, expect, it } from 'vitest'
import {
  computeTableFingerprint,
  mergeTableSchemasWithRules,
  parseLocalDdlTables
} from '../../../src/main/core/mcp/db/dbDdlParser'
import {
  buildInitialFieldRule,
  detectMandatoryCredential,
  enforceFieldRuleInvariants,
  normalizeColumnTypeFamily
} from '../../../src/main/core/mcp/db/dbFieldClassifier'

describe('数据库 MCP 字段分类防误杀与本地 DDL 解析合并', () => {
  it('识别高危凭据词根且不误杀日期、统计计数和类型状态等合法业务字段', () => {
    expect(detectMandatoryCredential('api_key', 'VARCHAR(128)').isCredential).toBe(true)
    expect(detectMandatoryCredential('accessToken', 'VARCHAR(256)').isCredential).toBe(true)
    expect(detectMandatoryCredential('password_hash', 'CHAR(60)').isCredential).toBe(true)
    expect(detectMandatoryCredential('rsa_private_key', 'TEXT').isCredential).toBe(true)
    expect(detectMandatoryCredential('clientSecret', 'NVARCHAR(128)').isCredential).toBe(true)
    expect(detectMandatoryCredential('token', 'VARCHAR(255)').isCredential).toBe(true)

    // 合法统计、时间与元数据字段不得误杀
    expect(detectMandatoryCredential('token_count', 'INT').isCredential).toBe(false)
    expect(detectMandatoryCredential('password_updated_at', 'DATETIME').isCredential).toBe(false)
    expect(detectMandatoryCredential('sort_key', 'VARCHAR(32)').isCredential).toBe(false)
    expect(detectMandatoryCredential('auth_type', 'VARCHAR(32)').isCredential).toBe(false)
    expect(detectMandatoryCredential('is_secret', 'TINYINT(1)').isCredential).toBe(false)
    expect(detectMandatoryCredential('key_id', 'BIGINT').isCredential).toBe(false)
  })

  it('为 JSON、二进制、大文本默认设置禁用待确认，并锁定强禁凭据不可被覆盖', () => {
    const jsonRule = buildInitialFieldRule('ext_payload', 'JSON')
    expect(jsonRule.action).toBe('deny')
    expect(jsonRule.reviewStatus).toBe('pending')
    expect(jsonRule.mandatoryCredential).toBe(false)

    const blobRule = buildInitialFieldRule('avatar_blob', 'LONGBLOB')
    expect(blobRule.action).toBe('deny')
    expect(blobRule.typeFamily).toBe('binary')

    const phoneRule = buildInitialFieldRule('mobile_phone', 'VARCHAR(20)')
    expect(phoneRule.action).toBe('mask_partial')
    expect(phoneRule.partialMaskType).toBe('phone')
    expect(phoneRule.reviewStatus).toBe('pending')

    const credRule = buildInitialFieldRule('api_key', 'VARCHAR(64)')
    expect(credRule.mandatoryCredential).toBe(true)
    expect(credRule.action).toBe('deny')

    // 即使人工或 AI 尝试放开强禁凭据，enforceFieldRuleInvariants 也必须强制锁定 deny
    const overridden = enforceFieldRuleInvariants({
      ...credRule,
      action: 'allow',
      mandatoryCredential: false
    })
    expect(overridden.mandatoryCredential).toBe(true)
    expect(overridden.action).toBe('deny')
  })

  it('正确归一化数值与精度列类型家族', () => {
    expect(normalizeColumnTypeFamily('BIGINT(20) UNSIGNED')).toBe('bigint')
    expect(normalizeColumnTypeFamily('DECIMAL(18, 4)')).toBe('decimal')
    expect(normalizeColumnTypeFamily('TINYINT(1)')).toBe('boolean')
    expect(normalizeColumnTypeFamily('DATETIME2(6)')).toBe('date')
  })

  it('纯本地解析 MySQL 与 SQL Server DDL，并在合并时保留未变字段规则、重置变更字段', () => {
    const mysqlTables = parseLocalDdlTables(
      'mysql',
      `
      CREATE TABLE users (
        id BIGINT PRIMARY KEY,
        phone VARCHAR(20),
        api_key VARCHAR(64),
        status VARCHAR(16)
      );
      `
    )
    expect(mysqlTables).toHaveLength(1)
    expect(mysqlTables[0].tableName).toBe('users')
    expect(mysqlTables[0].columns.map((c) => c.columnName)).toEqual([
      'id',
      'phone',
      'api_key',
      'status'
    ])

    const tsqlTables = parseLocalDdlTables(
      'mssql',
      `
      CREATE TABLE dbo.orders (
        id BIGINT PRIMARY KEY,
        total_amount DECIMAL(12, 2),
        created_at DATETIME2
      )
      GO
      `
    )
    expect(tsqlTables).toHaveLength(1)
    expect(tsqlTables[0].schemaName).toBe('dbo')
    expect(tsqlTables[0].tableName).toBe('orders')

    // 首次合并并人工确认规则
    const initialMerged = mergeTableSchemasWithRules({
      actualTables: mysqlTables,
      existingTables: [],
      now: 1000
    })
    initialMerged[0].enabled = true
    initialMerged[0].fields = initialMerged[0].fields.map((f) =>
      f.columnName === 'phone'
        ? { ...f, action: 'mask_partial', partialMaskType: 'phone', reviewStatus: 'confirmed' }
        : f.columnName === 'id' || f.columnName === 'status'
          ? { ...f, action: 'allow', reviewStatus: 'confirmed' }
          : f
    )

    // 模拟数据库表结构变更：status 改为 INT，新增 remark 列，phone 未变
    const nextActual = [
      {
        tableName: 'users',
        objectType: 'table' as const,
        columns: [
          { columnName: 'id', dataType: 'BIGINT' },
          { columnName: 'phone', dataType: 'VARCHAR(20)' },
          { columnName: 'api_key', dataType: 'VARCHAR(64)' },
          { columnName: 'status', dataType: 'INT' },
          { columnName: 'remark', dataType: 'VARCHAR(255)' }
        ]
      }
    ]
    const remerged = mergeTableSchemasWithRules({
      actualTables: nextActual,
      existingTables: initialMerged,
      now: 2000
    })

    const byName = new Map(remerged[0].fields.map((f) => [f.columnName, f]))
    expect(byName.get('id')?.reviewStatus).toBe('confirmed')
    expect(byName.get('phone')?.reviewStatus).toBe('confirmed')
    expect(byName.get('phone')?.action).toBe('mask_partial')
    expect(byName.get('status')?.reviewStatus).toBe('pending')
    expect(byName.get('remark')?.reviewStatus).toBe('pending')
    expect(byName.get('api_key')?.action).toBe('deny')
    expect(computeTableFingerprint(nextActual[0].columns)).not.toBe(initialMerged[0].fingerprint)
  })
})
