import {
  DB_MCP_DEFAULT_LIMITS,
  type DbPartialMaskType,
  type DbQueryColumnMeta,
  type DbQueryResultPayload
} from '../../../../shared/mcp/mcpDbTypes'
import { redactSecretsInText } from '../mcpDataGuard'

const FULL_MASK_PLACEHOLDER = '******'
const BINARY_PLACEHOLDER = '[BINARY_OMITTED]'

type CellPrimitive = string | number | boolean | null

/**
 * 对单个单元格原始值执行类型安全序列化（保障 BIGINT/DECIMAL 精度与二进制隔离）。
 * @param rawValue 数据库驱动返回的原始单元格值。
 * @returns 可 JSON 序列化的基础标量值。
 */
export function serializeDbCellValue(rawValue: unknown): CellPrimitive {
  if (rawValue === null || rawValue === undefined) {
    return null
  }
  if (typeof rawValue === 'bigint') {
    return rawValue.toString()
  }
  if (typeof rawValue === 'boolean') {
    return rawValue
  }
  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue)) return String(rawValue)
    return rawValue
  }
  if (typeof rawValue === 'string') {
    return rawValue
  }
  if (rawValue instanceof Date) {
    return Number.isNaN(rawValue.getTime()) ? String(rawValue) : rawValue.toISOString()
  }
  if (Buffer.isBuffer(rawValue) || rawValue instanceof Uint8Array) {
    return BINARY_PLACEHOLDER
  }
  try {
    return JSON.stringify(rawValue)
  } catch {
    return String(rawValue)
  }
}

/**
 * 按部分掩码类型对非空文本执行掩码；长度不足以隐藏关键内容时自动降级为完全遮盖。
 * @param text 已序列化的非空文本。
 * @param maskType 部分掩码策略分类。
 * @returns 掩码后的字符串。
 */
export function applyPartialMask(text: string, maskType: DbPartialMaskType = 'generic'): string {
  const value = text.trim()
  if (!value) return FULL_MASK_PLACEHOLDER

  if (maskType === 'email') {
    const atIdx = value.indexOf('@')
    if (atIdx <= 1) return FULL_MASK_PLACEHOLDER
    const local = value.slice(0, atIdx)
    const domain = value.slice(atIdx)
    if (local.length <= 2) {
      return `${local[0]}***${domain}`
    }
    return `${local.slice(0, 2)}***${domain}`
  }

  if (maskType === 'phone') {
    if (value.length <= 7) return FULL_MASK_PLACEHOLDER
    return `${value.slice(0, 3)}****${value.slice(-4)}`
  }

  if (maskType === 'id_card') {
    if (value.length <= 8) return FULL_MASK_PLACEHOLDER
    return `${value.slice(0, 4)}********${value.slice(-4)}`
  }

  if (maskType === 'bank_card') {
    if (value.length <= 8) return FULL_MASK_PLACEHOLDER
    return `${value.slice(0, 4)}********${value.slice(-4)}`
  }

  if (maskType === 'name') {
    const chars = [...value]
    if (chars.length <= 1) return FULL_MASK_PLACEHOLDER
    if (chars.length === 2) return `${chars[0]}*`
    return `${chars[0]}${'*'.repeat(chars.length - 2)}${chars[chars.length - 1]}`
  }

  // 通用掩码：至少隐藏中间 2 位以上字符，短值直接退化为完全遮盖防止泄露原值。
  const chars = [...value]
  if (chars.length <= 5) return FULL_MASK_PLACEHOLDER
  return `${chars.slice(0, 2).join('')}****${chars.slice(-2).join('')}`
}

/**
 * 按规则处理单个结果单元格，返回脱敏后值和是否命中脱敏的标记。
 * @param rawValue 驱动返回的原始单元格值。
 * @param colMeta 当前列规则元数据。
 * @param partialMaskType 当列为 `mask_partial` 时的掩码样式。
 * @returns 脱敏后单元格标量值与脱敏标记。
 */
export function sanitizeDbCell(
  rawValue: unknown,
  colMeta: DbQueryColumnMeta,
  partialMaskType?: DbPartialMaskType
): { value: CellPrimitive; redacted: boolean } {
  const serialized = serializeDbCellValue(rawValue)
  if (serialized === null) {
    return { value: null, redacted: false }
  }

  if (colMeta.action === 'mask_full') {
    return { value: FULL_MASK_PLACEHOLDER, redacted: true }
  }

  if (colMeta.action === 'mask_partial') {
    return {
      value: applyPartialMask(String(serialized), partialMaskType || 'generic'),
      redacted: true
    }
  }

  // 对明确放行的字符串或 JSON 内容继续执行值级凭据兜底脱敏，防止自由文本漏出密钥。
  if (typeof serialized === 'string') {
    const scanned = redactSecretsInText(serialized)
    return {
      value: scanned.text,
      redacted: scanned.redacted
    }
  }

  return { value: serialized, redacted: false }
}

/**
 * 计算按 MCP 响应格式（`content[0].text` + `structuredContent`）序列化后的 UTF-8 字节大小。
 * @param payload 结构化结果载荷。
 * @returns 最终 MCP 响应体序列化后的近似精确 UTF-8 字节数。
 */
export function estimateMcpToolResultBytes(payload: DbQueryResultPayload): number {
  const textJson = JSON.stringify(payload)
  const wrapped = JSON.stringify({
    content: [{ type: 'text', text: textJson }],
    structuredContent: payload
  })
  return Buffer.byteLength(wrapped, 'utf8')
}

/**
 * 对原始数据库行数组执行列序号脱敏、N+1 行上限截断与最终 MCP 字节预算控制。
 * @param options 原始行集、列元数据、部分掩码样式映射、最大行数及字节预算。
 * @returns 脱敏且符合字节预算的契约载荷与审计脱敏标记。
 */
export function sanitizeAndBudgetDbRows(options: {
  rawRows: unknown[][]
  columns: DbQueryColumnMeta[]
  partialMaskTypesByColIndex?: Record<number, DbPartialMaskType | undefined>
  effectiveMaxRows: number
  maxResponseBytes?: number
}): { payload: DbQueryResultPayload; redacted: boolean; serializedBytes: number } {
  const {
    rawRows,
    columns,
    partialMaskTypesByColIndex = {},
    effectiveMaxRows,
    maxResponseBytes = DB_MCP_DEFAULT_LIMITS.defaultMaxResponseBytes
  } = options

  const maskedColumnIndexes: number[] = []
  columns.forEach((col, index) => {
    if (col.masked) maskedColumnIndexes.push(index)
  })

  // 通过是否读到第 effectiveMaxRows + 1 行区分恰好达上限耗尽与实际截断。
  const hasRowsBeyondMax = rawRows.length > effectiveMaxRows
  const candidateRows = rawRows.slice(0, effectiveMaxRows)

  const acceptedRows: CellPrimitive[][] = []
  let anyRedacted = maskedColumnIndexes.length > 0
  let truncatedByBytes = false

  for (const rawRow of candidateRows) {
    let rowRedacted = false
    const sanitizedRow: CellPrimitive[] = columns.map((col, colIdx) => {
      const cell = sanitizeDbCell(rawRow[colIdx], col, partialMaskTypesByColIndex[colIdx])
      if (cell.redacted) rowRedacted = true
      return cell.value
    })

    const nextRows = [...acceptedRows, sanitizedRow]
    const probePayload: DbQueryResultPayload = {
      columns,
      rows: nextRows,
      maskedColumnIndexes,
      rowCount: nextRows.length,
      truncated: hasRowsBeyondMax || nextRows.length < candidateRows.length
    }

    const nextBytes = estimateMcpToolResultBytes(probePayload)
    if (nextBytes > maxResponseBytes) {
      truncatedByBytes = true
      break
    }

    acceptedRows.push(sanitizedRow)
    if (rowRedacted) {
      anyRedacted = true
    }
  }

  const finalPayload: DbQueryResultPayload = {
    columns,
    rows: acceptedRows,
    maskedColumnIndexes,
    rowCount: acceptedRows.length,
    truncated: hasRowsBeyondMax || truncatedByBytes
  }

  return {
    payload: finalPayload,
    redacted: anyRedacted,
    serializedBytes: estimateMcpToolResultBytes(finalPayload)
  }
}
