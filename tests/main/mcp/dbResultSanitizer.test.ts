import { describe, expect, it } from 'vitest'
import {
  applyPartialMask,
  estimateMcpToolResultBytes,
  sanitizeAndBudgetDbRows
} from '../../../src/main/core/mcp/db/dbResultSanitizer'
import type { DbQueryColumnMeta } from '../../../src/shared/mcp/mcpDbTypes'

describe('数据库 MCP 结果脱敏、类型序列化与预算控制', () => {
  it('正确按列序号脱敏重名列、保留 NULL、处理短值降级与高精度类型', () => {
    const columns: DbQueryColumnMeta[] = [
      { name: 'id', sourceTable: 'users', sourceColumn: 'id', action: 'allow', masked: false },
      {
        name: 'contact',
        sourceTable: 'users',
        sourceColumn: 'phone',
        action: 'mask_partial',
        masked: true
      },
      {
        name: 'contact',
        sourceTable: 'users',
        sourceColumn: 'backup_phone',
        action: 'allow',
        masked: false
      },
      {
        name: 'secret_note',
        sourceTable: 'users',
        sourceColumn: 'note',
        action: 'mask_full',
        masked: true
      },
      {
        name: 'amount',
        sourceTable: 'orders',
        sourceColumn: 'amount',
        action: 'allow',
        masked: false
      },
      {
        name: 'raw_bin',
        sourceTable: 'users',
        sourceColumn: 'avatar',
        action: 'allow',
        masked: false
      },
      {
        name: 'free_text',
        sourceTable: 'users',
        sourceColumn: 'bio',
        action: 'allow',
        masked: false
      }
    ]

    const result = sanitizeAndBudgetDbRows({
      columns,
      partialMaskTypesByColIndex: { 1: 'phone' },
      effectiveMaxRows: 10,
      rawRows: [
        [
          9007199254740993n,
          '13812345678',
          '010-88886666',
          'sensitive-text',
          '123456789012345678.95',
          Buffer.from([1, 2, 3]),
          'key=sk-proj-abcdef1234567890abcd'
        ],
        [
          1002n,
          '12345', // 短值部分掩码自动降级为 ******
          null,
          null,
          '0.01',
          null,
          'normal bio'
        ]
      ]
    })

    expect(result.redacted).toBe(true)
    expect(result.payload.maskedColumnIndexes).toEqual([1, 3])
    expect(result.payload.truncated).toBe(false)
    expect(result.payload.rowCount).toBe(2)

    expect(result.payload.rows[0]).toEqual([
      '9007199254740993',
      '138****5678',
      '010-88886666',
      '******',
      '123456789012345678.95',
      '[BINARY_OMITTED]',
      'key=[REDACTED_SECRET]'
    ])
    expect(result.payload.rows[1]).toEqual([
      '1002',
      '******',
      null,
      null,
      '0.01',
      null,
      'normal bio'
    ])
  })

  it('精确区分恰好到达行数上限耗尽与超出上限，并在触及字节预算时只保留完整行', () => {
    const columns: DbQueryColumnMeta[] = [
      { name: 'id', action: 'allow', masked: false },
      { name: 'text', action: 'allow', masked: false }
    ]

    // 恰好等于 maxRows=2 且没有第 3 行 -> truncated 为 false
    const exactFit = sanitizeAndBudgetDbRows({
      columns,
      effectiveMaxRows: 2,
      rawRows: [
        [1, 'a'],
        [2, 'b']
      ]
    })
    expect(exactFit.payload.rowCount).toBe(2)
    expect(exactFit.payload.truncated).toBe(false)

    // 读取到第 maxRows+1=3 行 -> truncated 为 true，但仅交付 2 行
    const oneMore = sanitizeAndBudgetDbRows({
      columns,
      effectiveMaxRows: 2,
      rawRows: [
        [1, 'a'],
        [2, 'b'],
        [3, 'c']
      ]
    })
    expect(oneMore.payload.rowCount).toBe(2)
    expect(oneMore.payload.truncated).toBe(true)

    // 先触发字节预算上限时提前截断并保证最终 MCP 序列化字节数不越界
    const payload1Row = sanitizeAndBudgetDbRows({
      columns,
      effectiveMaxRows: 10,
      rawRows: [[1, 'x'.repeat(120)]]
    })
    const budget = payload1Row.serializedBytes + 10
    const byteCapped = sanitizeAndBudgetDbRows({
      columns,
      effectiveMaxRows: 10,
      maxResponseBytes: budget,
      rawRows: [
        [1, 'x'.repeat(120)],
        [2, 'y'.repeat(120)]
      ]
    })
    expect(byteCapped.payload.rowCount).toBe(1)
    expect(byteCapped.payload.truncated).toBe(true)
    expect(estimateMcpToolResultBytes(byteCapped.payload)).toBeLessThanOrEqual(budget)
  })

  it('部分掩码对各类格式及短字符串边界处理正确', () => {
    expect(applyPartialMask('alice@example.com', 'email')).toBe('al***@example.com')
    expect(applyPartialMask('a@b.cn', 'email')).toBe('******')
    expect(applyPartialMask('110101199001011234', 'id_card')).toBe('1101********1234')
    expect(applyPartialMask('张三', 'name')).toBe('张*')
    expect(applyPartialMask('张三丰', 'name')).toBe('张*丰')
    expect(applyPartialMask('abc', 'generic')).toBe('******')
  })
})
