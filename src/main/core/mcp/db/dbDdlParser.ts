import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { DbEngine, DbFieldRule, DbTableConfig } from '../../../../shared/mcp/mcpDbTypes'
import {
  buildInitialFieldRule,
  enforceFieldRuleInvariants,
  normalizeColumnTypeFamily
} from './dbFieldClassifier'

const nodeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)

interface SqlParserInstance {
  astify(sql: string, options: { database: string }): unknown
}

const { Parser: MysqlParser } = nodeRequire('node-sql-parser/build/mysql') as {
  Parser: new () => SqlParserInstance
}
const { Parser: TsqlParser } = nodeRequire('node-sql-parser/build/transactsql') as {
  Parser: new () => SqlParserInstance
}

/**
 * 解析后的单列表结构描述（来自实际数据库元数据或本地 DDL）。
 */
export interface ParsedColumnSpec {
  columnName: string
  dataType: string
  comment?: string
}

/**
 * 解析后的单表结构描述。
 */
export interface ParsedTableSchema {
  schemaName?: string
  tableName: string
  objectType: 'table' | 'view'
  columns: ParsedColumnSpec[]
}

/**
 * 按表与列的稳定顺序计算列结构指纹，用于运行期检测结构漂移。
 * @param columns 规范化列清单。
 * @returns SHA-256 十六进制指纹。
 */
export function computeTableFingerprint(columns: ParsedColumnSpec[]): string {
  const canonical = [...columns]
    .sort((a, b) => a.columnName.toLowerCase().localeCompare(b.columnName.toLowerCase()))
    .map(
      (col) =>
        `${col.columnName.toLowerCase()}:${normalizeColumnTypeFamily(col.dataType)}:${col.dataType.trim().toLowerCase()}`
    )
    .join('|')
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 24)
}

/**
 * 格式化 DDL 解析得到的字段类型定义字符串（如 `VARCHAR(64)`、`DECIMAL(10,2)`）。
 * @param definition AST 字段定义节点。
 * @returns 规范化类型文本。
 */
function formatDefinitionDataType(definition: Record<string, unknown> | undefined): string {
  if (!definition || typeof definition.dataType !== 'string') return 'UNKNOWN'
  const base = definition.dataType.toUpperCase()
  if (typeof definition.length === 'number') {
    if (typeof definition.scale === 'number') {
      return `${base}(${definition.length},${definition.scale})`
    }
    return `${base}(${definition.length})`
  }
  if (Array.isArray(definition.length) && definition.length.length > 0) {
    return `${base}(${definition.length.join(',')})`
  }
  return base
}

/**
 * 仅在本地解析粘贴的 DDL 或 `.sql` 脚本抽取 `CREATE TABLE` 结构（绝不连接或执行数据库）。
 * @param engine 目标数据库方言（`mysql` 或 `mssql`）。
 * @param ddlText 用户提供的 DDL 文本。
 * @returns 提取出的表及列定义列表。
 * @throws 未包含可识别的 `CREATE TABLE` 定义或语法非法时抛出错误。
 */
export function parseLocalDdlTables(engine: DbEngine, ddlText: string): ParsedTableSchema[] {
  const trimmed = ddlText.trim()
  if (!trimmed) {
    throw new Error('DDL 内容不能为空')
  }

  // 预剥离 SQL Server 常见批分隔符 `GO` 行及前导注释，降低局部 DDL 脚本解析失败率。
  const cleaned = trimmed.replace(/^\s*GO\s*;?\s*$/gim, ';').replace(/\/\*[\s\S]*?\*\//g, ' ')

  const parser = engine === 'mssql' ? new TsqlParser() : new MysqlParser()
  const database = engine === 'mssql' ? 'TransactSQL' : 'MySQL'

  const rawStatements = cleaned
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)

  const parsedTables: ParsedTableSchema[] = []

  for (const stmtSql of rawStatements) {
    let ast: unknown
    try {
      ast = parser.astify(stmtSql, { database })
    } catch {
      continue
    }

    const astList = Array.isArray(ast) ? ast : [ast]
    for (const node of astList) {
      if (!node || typeof node !== 'object') continue
      const record = node as Record<string, unknown>
      if (record.type !== 'create' || record.keyword !== 'table') continue

      const tableRefs = Array.isArray(record.table) ? record.table : []
      const tableRef = tableRefs[0] as Record<string, unknown> | undefined
      const tableName = typeof tableRef?.table === 'string' ? tableRef.table.trim() : ''
      if (!tableName) continue

      const schemaName =
        typeof tableRef?.schema === 'string' && tableRef.schema.trim()
          ? tableRef.schema.trim()
          : typeof tableRef?.db === 'string' && tableRef.db.trim()
            ? tableRef.db.trim()
            : undefined

      const defs = Array.isArray(record.create_definitions) ? record.create_definitions : []
      const columns: ParsedColumnSpec[] = []
      for (const def of defs) {
        if (!def || typeof def !== 'object') continue
        const colDef = def as Record<string, unknown>
        if (colDef.resource !== 'column') continue
        const colRef = colDef.column as Record<string, unknown> | undefined
        const colName = typeof colRef?.column === 'string' ? colRef.column.trim() : ''
        if (!colName) continue

        const definition = colDef.definition as Record<string, unknown> | undefined
        const commentObj = colDef.comment as Record<string, unknown> | undefined
        const commentVal = commentObj?.value as Record<string, unknown> | undefined
        const comment = typeof commentVal?.value === 'string' ? commentVal.value : undefined

        columns.push({
          columnName: colName,
          dataType: formatDefinitionDataType(definition),
          comment
        })
      }

      if (columns.length > 0) {
        parsedTables.push({
          schemaName,
          tableName,
          objectType: 'table',
          columns
        })
      }
    }
  }

  if (parsedTables.length === 0) {
    throw new Error('未识别到有效的 CREATE TABLE 结构定义')
  }

  return parsedTables
}

/**
 * 合并实际库结构、已有人工规则与可选 DDL 辅助信息；结构未变字段保留人工规则，其余回到待确认。
 * @param params 实际数据库可读列、现有配置及可选本地 DDL 解析结果。
 * @returns 合并后的表配置列表（不可核实的对象或字段保持禁用）。
 */
export function mergeTableSchemasWithRules(params: {
  actualTables: ParsedTableSchema[]
  existingTables: DbTableConfig[]
  ddlTables?: ParsedTableSchema[]
  now?: number
}): DbTableConfig[] {
  const { actualTables, existingTables, ddlTables, now = Date.now() } = params
  const existingByName = new Map<string, DbTableConfig>()
  for (const existing of existingTables) {
    existingByName.set(existing.tableName.toLowerCase(), existing)
  }

  const ddlByName = new Map<string, ParsedTableSchema>()
  for (const ddlTable of ddlTables || []) {
    ddlByName.set(ddlTable.tableName.toLowerCase(), ddlTable)
  }

  return actualTables.map((actual) => {
    const existing = existingByName.get(actual.tableName.toLowerCase())
    const ddlCounterpart = ddlByName.get(actual.tableName.toLowerCase())

    const existingFieldsByName = new Map<string, DbFieldRule>()
    for (const field of existing?.fields || []) {
      existingFieldsByName.set(field.columnName.toLowerCase(), field)
    }

    const ddlColsByName = new Map<string, ParsedColumnSpec>()
    for (const ddlCol of ddlCounterpart?.columns || []) {
      ddlColsByName.set(ddlCol.columnName.toLowerCase(), ddlCol)
    }

    const mergedFields: DbFieldRule[] = actual.columns.map((actualCol) => {
      const prev = existingFieldsByName.get(actualCol.columnName.toLowerCase())
      const ddlCol = ddlColsByName.get(actualCol.columnName.toLowerCase())
      const actualFamily = normalizeColumnTypeFamily(actualCol.dataType)
      const comment = actualCol.comment || ddlCol?.comment

      // 仅当字段名、类型家族及定义未变化，且与可选 DDL 一致时才保留人工规则。
      const matchesPrev =
        prev &&
        prev.typeFamily === actualFamily &&
        prev.dataType.trim().toLowerCase() === actualCol.dataType.trim().toLowerCase()
      const matchesDdl = !ddlCol || normalizeColumnTypeFamily(ddlCol.dataType) === actualFamily

      if (matchesPrev && matchesDdl) {
        return enforceFieldRuleInvariants({
          ...prev,
          comment: comment ?? prev.comment
        })
      }

      return buildInitialFieldRule(actualCol.columnName, actualCol.dataType, comment)
    })

    return {
      schemaName: actual.schemaName || existing?.schemaName,
      tableName: actual.tableName,
      objectType: actual.objectType,
      enabled: existing ? existing.enabled : false,
      fingerprint: computeTableFingerprint(actual.columns),
      staleReason: undefined,
      lastVerifiedAt: now,
      fields: mergedFields
    }
  })
}
