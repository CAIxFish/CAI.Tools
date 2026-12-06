import { createRequire } from 'node:module'
import {
  DB_MCP_DEFAULT_LIMITS,
  type DbEngine,
  type DbErrorCode,
  type DbFieldRule,
  type DbQueryColumnMeta,
  type DbQueryParams,
  type DbScalarParam,
  type DbSourceConfig,
  type DbTableConfig
} from '../../../../shared/mcp/mcpDbTypes'

const nodeRequire = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)

interface SqlParserInstance {
  astify(sql: string, options: { database: string }): unknown
  sqlify(ast: unknown, options: { database: string }): string
}

const { Parser: MysqlParser } = nodeRequire('node-sql-parser/build/mysql') as {
  Parser: new () => SqlParserInstance
}
const { Parser: TsqlParser } = nodeRequire('node-sql-parser/build/transactsql') as {
  Parser: new () => SqlParserInstance
}

/**
 * SQL 安全审查允许的只读内置函数白名单。
 */
const ALLOWED_SQL_FUNCTIONS = new Set([
  'COUNT',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'ABS',
  'ROUND',
  'FLOOR',
  'CEIL',
  'CEILING',
  'COALESCE',
  'IFNULL',
  'ISNULL',
  'NULLIF',
  'LOWER',
  'UPPER',
  'TRIM',
  'LTRIM',
  'RTRIM',
  'LENGTH',
  'LEN',
  'CHAR_LENGTH',
  'CHARACTER_LENGTH',
  'LEFT',
  'RIGHT',
  'SUBSTRING',
  'SUBSTR',
  'CONCAT',
  'YEAR',
  'MONTH',
  'DAY',
  'DATE',
  'CAST'
])

/**
 * 文本预检阶段直接阻断的高危 SQL 关键字与解析差异原语。
 */
const FORBIDDEN_RAW_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\/\*!/, reason: '禁止使用 MySQL 条件注释' },
  { pattern: /\bINTO\s+(OUTFILE|DUMPFILE)\b/i, reason: '禁止导出结果到服务器文件' },
  {
    pattern: /\b(OPENROWSET|OPENDATASOURCE|OPENQUERY|OPENXML)\b/i,
    reason: '禁止访问外部数据源'
  },
  { pattern: /\bWAITFOR\b/i, reason: '禁止延迟阻塞语句' },
  { pattern: /\b(EXEC|EXECUTE)\b/i, reason: '禁止执行存储过程或动态 SQL' },
  { pattern: /\bOPTION\s*\(/i, reason: '禁止查询提示 OPTION 子句' },
  {
    pattern:
      /\bWITH\s*\([^)]*(UPDLOCK|HOLDLOCK|XLOCK|ROWLOCK|TABLOCK|PAGLOCK|NOLOCK|READPAST)[^)]*\)/i,
    reason: '禁止使用表级加锁或脏读提示'
  }
]

/**
 * SQL 安全审查异常（仅携带安全错误码与固定说明，严禁包含原始 SQL 或参数值）。
 */
export class DbSqlGuardError extends Error {
  /**
   * 构造 SQL 安全审查异常。
   * @param errorCode 稳定错误码。
   * @param safeReason 可安全展示或记入日志的原因摘要。
   */
  constructor(
    public readonly errorCode: DbErrorCode,
    public readonly safeReason: string
  ) {
    super(safeReason)
    this.name = 'DbSqlGuardError'
  }
}

/**
 * 通过审查并经 AST 重建后的执行计划。
 */
export interface ReviewedSqlResult {
  normalizedSql: string
  executionSql: string
  boundParams: DbScalarParam[] | Record<string, DbScalarParam>
  effectiveMaxRows: number
  referencedTables: string[]
  projectedColumns: DbQueryColumnMeta[]
  referencedObjects: DbTableConfig[]
  projectedRules: Array<DbFieldRule | undefined>
}

interface ScopeTableEntry {
  alias: string
  tableConfig: DbTableConfig
  fieldMap: Map<string, DbFieldRule>
}

interface WalkContext {
  engine: DbEngine
  source: DbSourceConfig
  scopeTables: Map<string, ScopeTableEntry>
  referencedTableNames: Set<string>
  referencedObjects: Set<DbTableConfig>
  projectedRules: Array<DbFieldRule | undefined>
  positionalPlaceholderCount: number
  namedParamNames: Set<string>
}

/**
 * 校验并转换标量绑定参数，明确拒绝数组、对象与超长字符串。
 * @param value 原始绑定参数值。
 * @param maxParamStringBytes 字符串参数最大字节数。
 * @returns 校验通过的标量参数。
 * @throws 参数非法时抛出 DbSqlGuardError。
 */
function assertScalarParam(value: unknown, maxParamStringBytes: number): DbScalarParam {
  if (value === null) return null
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new DbSqlGuardError('QUERY_REJECTED', '数值绑定参数必须为有限数值')
    }
    return value
  }
  if (typeof value === 'string') {
    if (Buffer.byteLength(value, 'utf8') > maxParamStringBytes) {
      throw new DbSqlGuardError('QUERY_REJECTED', '字符串绑定参数超出长度限制')
    }
    return value
  }
  throw new DbSqlGuardError('QUERY_REJECTED', '仅支持标量绑定参数，不支持数组或对象展开')
}

/**
 * 将 SQL 中的字符串字面量替换为空占位后执行文本级危险原语预检。
 * @param sql 原始 SQL 文本。
 * @throws 命中高危原语或超长限制时抛出 DbSqlGuardError。
 */
function runPreParseChecks(sql: string): void {
  if (typeof sql !== 'string' || !sql.trim()) {
    throw new DbSqlGuardError('QUERY_REJECTED', 'SQL 不能为空')
  }
  if (Buffer.byteLength(sql, 'utf8') > DB_MCP_DEFAULT_LIMITS.maxSqlBytes) {
    throw new DbSqlGuardError('QUERY_REJECTED', 'SQL 长度超出允许上限')
  }

  // 条件注释检测必须在去字符串前或独立检查，防止在注释内部隐藏指令。
  if (/\/\*!/.test(sql)) {
    throw new DbSqlGuardError('QUERY_REJECTED', '禁止使用 MySQL 条件注释')
  }

  // 剥离单引号字面量后再匹配高危关键字，避免误伤字符串条件值。
  const withoutStrings = sql.replace(/'(?:''|\\'|[^'])*'/g, "''")
  for (const rule of FORBIDDEN_RAW_PATTERNS) {
    if (rule.pattern.test(withoutStrings)) {
      throw new DbSqlGuardError('QUERY_REJECTED', rule.reason)
    }
  }
}

/**
 * 判断 AST 节点是否为 `@var` 变量或参数引用。
 * @param node AST 节点。
 * @returns 若为 `@` 前缀引用则返回变量名（不含 `@`），否则返回 null。
 */
function extractAtParamName(node: unknown): { name: string; isSystemVar: boolean } | null {
  if (!node || typeof node !== 'object') return null
  const record = node as Record<string, unknown>

  if (record.type === 'var' && typeof record.prefix === 'string') {
    const rawName = typeof record.name === 'string' ? record.name : ''
    if (record.prefix === '@@') {
      return { name: rawName, isSystemVar: true }
    }
    if (record.prefix === '@') {
      return { name: rawName, isSystemVar: false }
    }
  }

  if (
    record.type === 'column_ref' &&
    !record.table &&
    !record.db &&
    !record.schema &&
    typeof record.column === 'string' &&
    record.column.startsWith('@')
  ) {
    if (record.column.startsWith('@@')) {
      return { name: record.column.slice(2), isSystemVar: true }
    }
    return { name: record.column.slice(1), isSystemVar: false }
  }

  return null
}

/**
 * 从当前数据源查找匹配的已启用且结构未漂移的表配置。
 * @param source 数据源配置。
 * @param engine 数据库方言。
 * @param tableRef AST FROM 表引用节点。
 * @returns 匹配的表配置。
 * @throws 表未授权、跨库、存在锁定提示或结构漂移时抛出 DbSqlGuardError。
 */
function resolveAuthorizedTable(
  source: DbSourceConfig,
  engine: DbEngine,
  tableRef: Record<string, unknown>
): DbTableConfig {
  if (tableRef.table_hint) {
    throw new DbSqlGuardError('QUERY_REJECTED', '禁止使用表级执行或加锁提示')
  }

  const tableName = typeof tableRef.table === 'string' ? tableRef.table.trim() : ''
  if (!tableName) {
    throw new DbSqlGuardError('QUERY_REJECTED', '无法识别查询目标表名')
  }

  const dbPart =
    typeof tableRef.db === 'string' && tableRef.db.trim() ? tableRef.db.trim() : undefined
  const schemaPart =
    typeof tableRef.schema === 'string' && tableRef.schema.trim()
      ? tableRef.schema.trim()
      : undefined

  if (engine === 'mysql') {
    if (schemaPart || (dbPart && dbPart.toLowerCase() !== source.database.toLowerCase())) {
      throw new DbSqlGuardError('QUERY_REJECTED', '禁止跨库访问其他数据库对象')
    }
  } else {
    // T-SQL 三段名 catalog.schema.table 中若指定 catalog 且非当前库则拒绝。
    if (schemaPart && dbPart && dbPart.toLowerCase() !== source.database.toLowerCase()) {
      throw new DbSqlGuardError('QUERY_REJECTED', '禁止跨库访问其他数据库对象')
    }
  }

  const expectedSchema = engine === 'mssql' ? schemaPart || dbPart : undefined
  const matched = source.tables.find((table) => {
    if (table.tableName.toLowerCase() !== tableName.toLowerCase()) return false
    if (expectedSchema) {
      return (table.schemaName || 'dbo').toLowerCase() === expectedSchema.toLowerCase()
    }
    return true
  })

  if (!matched || !matched.enabled) {
    throw new DbSqlGuardError('QUERY_REJECTED', '查询包含未授权或已禁用的表对象')
  }
  if (matched.staleReason) {
    throw new DbSqlGuardError('DB_SCHEMA_STALE', '目标表结构已变更，请先在设置页重新确认')
  }

  return matched
}

/**
 * 根据作用域表映射解析真实字段规则；掩码字段只允许在最外层裸列投影中出现。
 * @param colRef AST `column_ref` 节点。
 * @param ctx 当前审查上下文。
 * @param allowMaskedBareColumn 当前是否处于允许掩码列的最外层裸列投影位置。
 * @returns 命中的表配置与字段规则。
 * @throws 列无法唯一解析、未确认、禁止访问或掩码字段越界使用时抛出 DbSqlGuardError。
 */
function resolveColumnRule(
  colRef: Record<string, unknown>,
  ctx: WalkContext,
  allowMaskedBareColumn: boolean
): { table: DbTableConfig; rule: DbFieldRule } {
  const columnName = typeof colRef.column === 'string' ? colRef.column.trim() : ''
  if (!columnName || columnName === '*') {
    throw new DbSqlGuardError('QUERY_REJECTED', '禁止使用通配符 * 或无法识别的列投影')
  }

  if (colRef.db || colRef.schema) {
    throw new DbSqlGuardError('QUERY_REJECTED', '列引用不支持跨库前缀')
  }

  const tableQualifier =
    typeof colRef.table === 'string' && colRef.table.trim() ? colRef.table.trim() : null

  let resolvedEntry: ScopeTableEntry | undefined
  let resolvedRule: DbFieldRule | undefined

  if (tableQualifier) {
    resolvedEntry = ctx.scopeTables.get(tableQualifier.toLowerCase())
    if (!resolvedEntry) {
      throw new DbSqlGuardError('QUERY_REJECTED', '列引用指向未知或未授权的表别名')
    }
    resolvedRule = resolvedEntry.fieldMap.get(columnName.toLowerCase())
  } else {
    const candidates: Array<{ entry: ScopeTableEntry; rule: DbFieldRule }> = []
    for (const entry of ctx.scopeTables.values()) {
      const rule = entry.fieldMap.get(columnName.toLowerCase())
      if (rule) {
        candidates.push({ entry, rule })
      }
    }
    if (candidates.length === 0) {
      throw new DbSqlGuardError('QUERY_REJECTED', '查询引用了不存在或未授权的字段')
    }
    if (candidates.length > 1) {
      throw new DbSqlGuardError('QUERY_REJECTED', '多表查询中的重名字段必须显式指定表别名')
    }
    resolvedEntry = candidates[0].entry
    resolvedRule = candidates[0].rule
  }

  if (!resolvedEntry || !resolvedRule) {
    throw new DbSqlGuardError('QUERY_REJECTED', '查询引用了未授权的字段')
  }
  if (resolvedRule.reviewStatus !== 'confirmed') {
    throw new DbSqlGuardError('DB_SCHEMA_STALE', '查询引用了待确认字段，请先在设置页完成复核')
  }
  if (resolvedRule.mandatoryCredential || resolvedRule.action === 'deny') {
    throw new DbSqlGuardError('QUERY_REJECTED', '查询引用了禁止访问的敏感或凭据字段')
  }

  const isMasked = resolvedRule.action === 'mask_partial' || resolvedRule.action === 'mask_full'
  if (isMasked && !allowMaskedBareColumn) {
    throw new DbSqlGuardError(
      'QUERY_REJECTED',
      '脱敏字段仅允许作为最外层 SELECT 裸列投影，禁止参与条件、排序、分组、关联或表达式计算'
    )
  }

  // 避免区分大小写的引擎按与已复核规则不同的物理列解释输入。
  colRef.column = resolvedRule.columnName
  colRef.table = resolvedEntry.alias
  return { table: resolvedEntry.tableConfig, rule: resolvedRule }
}

/**
 * 校验函数调用节点是否符合严格内置函数白名单。
 * @param fnNode AST `function` 或 `aggr_func` 节点。
 * @returns 大写规范化函数名。
 * @throws 命中未授权函数或带自定义 schema 前缀的函数时抛出 DbSqlGuardError。
 */
function assertAllowedFunctionName(fnNode: Record<string, unknown>): string {
  let rawName = ''
  if (typeof fnNode.name === 'string') {
    rawName = fnNode.name
  } else if (fnNode.name && typeof fnNode.name === 'object') {
    const nameObj = fnNode.name as Record<string, unknown>
    const parts = Array.isArray(nameObj.name) ? nameObj.name : []
    // 带 schema 前缀（如 dbo.udf）会产生多段或非 default 命名，直接拒绝。
    if (parts.length !== 1 || nameObj.schema) {
      throw new DbSqlGuardError('QUERY_REJECTED', '禁止调用自定义或带前缀的数据库函数')
    }
    const firstPart = parts[0] as Record<string, unknown> | undefined
    rawName = typeof firstPart?.value === 'string' ? firstPart.value : ''
  }

  const upper = rawName.trim().toUpperCase()
  if (!upper || !ALLOWED_SQL_FUNCTIONS.has(upper)) {
    throw new DbSqlGuardError(
      'QUERY_REJECTED',
      `禁止调用未列入安全白名单的函数: ${upper || 'UNKNOWN'}`
    )
  }
  return upper
}

/**
 * 递归审查任意 SQL 表达式节点，并记录绑定参数与修正 T-SQL `@param` 节点类型。
 * @param node AST 表达式节点。
 * @param ctx 审查上下文。
 * @param allowCountStar 当前是否处于 `COUNT(*)` 参数位置。
 * @returns 无返回值。
 */
function walkExpression(node: unknown, ctx: WalkContext, allowCountStar = false): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) {
      walkExpression(item, ctx, false)
    }
    return
  }

  const record = node as Record<string, unknown>

  // 嵌套子查询 AST（例如 WHERE IN (SELECT ...)）：强制进入非外层投影模式。
  if (record.ast && typeof record.ast === 'object') {
    reviewSelectAst(record.ast as Record<string, unknown>, ctx, false)
    return
  }
  if (record.type === 'select') {
    reviewSelectAst(record, ctx, false)
    return
  }

  // 检查 @param / @@sysvar 引用，并将 T-SQL @param column_ref 原地转换为 var 节点保证 sqlify 正确输出。
  const atInfo = extractAtParamName(record)
  if (atInfo) {
    if (atInfo.isSystemVar) {
      throw new DbSqlGuardError('QUERY_REJECTED', '禁止访问数据库系统变量')
    }
    if (ctx.engine !== 'mssql') {
      throw new DbSqlGuardError('QUERY_REJECTED', 'MySQL 查询必须使用 ? 位置绑定参数')
    }
    if (!atInfo.name) {
      throw new DbSqlGuardError('QUERY_REJECTED', '命名参数名称无效')
    }
    ctx.namedParamNames.add(atInfo.name)
    if (record.type === 'column_ref') {
      record.type = 'var'
      record.name = atInfo.name
      record.prefix = '@'
      delete record.column
      delete record.table
      delete record.db
      delete record.schema
      delete record.collate
    }
    return
  }

  if (record.type === 'origin' && record.value === '?') {
    if (ctx.engine !== 'mysql') {
      throw new DbSqlGuardError('QUERY_REJECTED', 'SQL Server 查询必须使用 @name 命名绑定参数')
    }
    ctx.positionalPlaceholderCount += 1
    return
  }

  if (record.type === 'star') {
    if (!allowCountStar) {
      throw new DbSqlGuardError('QUERY_REJECTED', '禁止在非 COUNT(*) 位置使用 * 通配符')
    }
    return
  }

  if (record.type === 'column_ref') {
    resolveColumnRule(record, ctx, false)
    return
  }

  if (record.type === 'aggr_func' || record.type === 'function') {
    const fnName = assertAllowedFunctionName(record)
    if (record.over) {
      // 窗口函数内部列均禁止为掩码列；通过常规递归检查 expr 即可拦截。
      walkExpression(record.over, ctx, false)
    }
    const isCount = fnName === 'COUNT'
    const argsObj = record.args as Record<string, unknown> | undefined
    if (
      isCount &&
      argsObj &&
      !argsObj.distinct &&
      (argsObj.expr as Record<string, unknown>)?.type === 'star'
    ) {
      return
    }
    walkExpression(record.args, ctx, false)
    return
  }

  for (const [key, value] of Object.entries(record)) {
    if (key === 'loc' || key === 'collate') continue
    if (value && typeof value === 'object') {
      walkExpression(value, ctx, false)
    }
  }
}

/**
 * 审查单个 SELECT AST（外层或嵌套子查询），返回外层投影列元数据。
 * @param stmt SELECT AST 节点。
 * @param parentCtx 上下文或共享参数统计器。
 * @param isOuterMost 是否为最外层查询。
 * @returns 外层投影列描述符列表。
 */
function reviewSelectAst(
  stmt: Record<string, unknown>,
  parentCtx: WalkContext,
  isOuterMost: boolean
): DbQueryColumnMeta[] {
  if (stmt.type !== 'select') {
    throw new DbSqlGuardError('QUERY_REJECTED', '仅允许执行只读 SELECT 查询')
  }
  if (stmt.set_op || stmt._next) {
    throw new DbSqlGuardError('QUERY_REJECTED', '首版不支持 UNION 等集合组合查询')
  }
  if (stmt.into && (stmt.into as Record<string, unknown>).position) {
    throw new DbSqlGuardError('QUERY_REJECTED', '禁止使用 SELECT ... INTO 语句')
  }
  if (stmt.locking_read || stmt.for) {
    throw new DbSqlGuardError('QUERY_REJECTED', '禁止使用显式加锁或 FOR XML/JSON 子句')
  }
  if (stmt.options) {
    throw new DbSqlGuardError('QUERY_REJECTED', '禁止使用非标准查询执行选项')
  }

  // 子查询/CTE 拥有独立局部表作用域，但共享数据源、参数计数与引用表集合。
  const localScope = new Map<string, ScopeTableEntry>()
  const localCtx: WalkContext = {
    ...parentCtx,
    scopeTables: localScope
  }

  // 先检查 CTE（WITH）列表，且强制处于非外层投影模式。
  if (Array.isArray(stmt.with)) {
    for (const cte of stmt.with) {
      if (!cte || typeof cte !== 'object') continue
      const cteRecord = cte as Record<string, unknown>
      const cteAst = (cteRecord.stmt as Record<string, unknown> | undefined)?.ast as
        | Record<string, unknown>
        | undefined
      if (!cteAst) {
        throw new DbSqlGuardError('QUERY_REJECTED', '无法解析 CTE 子查询结构')
      }
      reviewSelectAst(cteAst, localCtx, false)
    }
  }

  // 必须显式从已授权表查询（禁止无 FROM 的系统探针如 SELECT VERSION()）。
  if (!Array.isArray(stmt.from) || stmt.from.length === 0) {
    throw new DbSqlGuardError('QUERY_REJECTED', '查询必须显式指定已授权的 FROM 表对象')
  }

  for (const fromItem of stmt.from) {
    if (!fromItem || typeof fromItem !== 'object') continue
    const item = fromItem as Record<string, unknown>

    // 派生子查询表目前仅允许作为非掩码源；为确保列来源完全可控，首版禁止未确认派生表遮蔽物理来源。
    if (item.expr) {
      throw new DbSqlGuardError('QUERY_REJECTED', 'FROM 子句仅支持直接引用已授权表或视图')
    }

    const tableConfig = resolveAuthorizedTable(localCtx.source, localCtx.engine, item)
    localCtx.referencedTableNames.add(tableConfig.tableName)
    localCtx.referencedObjects.add(tableConfig)
    // 执行对象必须与已确认的物理对象一致，避免默认 schema 或 CTE 重新解析名称。
    item.table = tableConfig.tableName
    item.db =
      localCtx.engine === 'mysql' ? localCtx.source.database : tableConfig.schemaName || 'dbo'
    if (localCtx.engine === 'mssql') item.schema = null

    const alias =
      typeof item.as === 'string' && item.as.trim() ? item.as.trim() : tableConfig.tableName
    const aliasKey = alias.toLowerCase()

    if (localScope.has(aliasKey)) {
      throw new DbSqlGuardError(
        'QUERY_REJECTED',
        '同一查询作用域内表名或别名重复，必须使用唯一别名'
      )
    }

    const fieldMap = new Map<string, DbFieldRule>()
    for (const field of tableConfig.fields) {
      const key = field.columnName.toLowerCase()
      if (fieldMap.has(key)) {
        throw new DbSqlGuardError('DB_SCHEMA_STALE', '目标对象存在无法唯一匹配的列名')
      }
      fieldMap.set(key, field)
    }

    localScope.set(aliasKey, { alias, tableConfig, fieldMap })

    if (item.on) {
      walkExpression(item.on, localCtx, false)
    }
  }

  // 校验 DISTINCT：如启用 DISTINCT，外层亦不可投影掩码列以防去重推算。
  const hasDistinct = Boolean(stmt.distinct)

  if (!Array.isArray(stmt.columns) || stmt.columns.length === 0) {
    throw new DbSqlGuardError('QUERY_REJECTED', 'SELECT 列表不能为空')
  }

  const projectedColumns: DbQueryColumnMeta[] = []
  for (const colItem of stmt.columns) {
    if (!colItem || typeof colItem !== 'object') continue
    const item = colItem as Record<string, unknown>
    const expr = item.expr as Record<string, unknown> | undefined
    if (!expr) {
      throw new DbSqlGuardError('QUERY_REJECTED', '无法识别的 SELECT 列投影表达式')
    }

    // 阻断 T-SQL `SELECT @a = col` 变量赋值。
    if (expr.type === 'binary_expr' && expr.operator === '=' && extractAtParamName(expr.left)) {
      throw new DbSqlGuardError('QUERY_REJECTED', '禁止在 SELECT 中执行变量赋值')
    }

    const aliasName = typeof item.as === 'string' && item.as.trim() ? item.as.trim() : null

    // 仅最外层非 DISTINCT 查询中的裸 column_ref 投影允许命中掩码列。
    if (expr.type === 'column_ref' && !extractAtParamName(expr)) {
      const { table, rule } = resolveColumnRule(expr, localCtx, isOuterMost && !hasDistinct)
      const isMasked = rule.action === 'mask_partial' || rule.action === 'mask_full'
      if (isOuterMost) localCtx.projectedRules.push(rule)
      projectedColumns.push({
        name: aliasName || rule.columnName,
        sourceTable: table.tableName,
        sourceColumn: rule.columnName,
        action: rule.action,
        masked: isMasked
      })
      continue
    }

    // 其余表达式（聚合、函数、常量等）必须不含掩码或禁止访问列。
    walkExpression(expr, localCtx, false)
    if (isOuterMost) localCtx.projectedRules.push(undefined)
    projectedColumns.push({
      name: aliasName || deriveExpressionColumnName(expr, projectedColumns.length),
      action: 'allow',
      masked: false
    })
  }

  if (stmt.where) walkExpression(stmt.where, localCtx, false)
  if (stmt.groupby) walkExpression(stmt.groupby, localCtx, false)
  if (stmt.having) walkExpression(stmt.having, localCtx, false)
  if (stmt.orderby) walkExpression(stmt.orderby, localCtx, false)

  // 同步回写参数计数与命名参数集合到父级上下文。
  parentCtx.positionalPlaceholderCount = localCtx.positionalPlaceholderCount
  return projectedColumns
}

/**
 * 为未写 AS 别名的安全表达式生成稳定展示列名。
 * @param expr AST 表达式节点。
 * @param index 当前列序号。
 * @returns 列名称。
 */
function deriveExpressionColumnName(expr: Record<string, unknown>, index: number): string {
  if (expr.type === 'aggr_func' && typeof expr.name === 'string') {
    return expr.name.toLowerCase()
  }
  return `col_${index + 1}`
}

/**
 * 读取并校验用户 SQL 中声明的 LIMIT / TOP 行数上限，再注入 N+1 上限用于精准截断判定。
 * @param ast 审查通过的 SELECT AST。
 * @param engine 数据库引擎。
 * @param maxRows 系统允许的最大返回行数。
 * @returns 有效行数上限、规范化 AST 与注入 N+1 后的执行 AST。
 */
function applyRowLimit(
  ast: Record<string, unknown>,
  engine: DbEngine,
  maxRows: number
): {
  effectiveMaxRows: number
  normalizedAst: Record<string, unknown>
  executionAst: Record<string, unknown>
} {
  let userLimit: number | null = null

  if (engine === 'mysql') {
    const limitNode = ast.limit as Record<string, unknown> | null | undefined
    if (limitNode) {
      const vals = Array.isArray(limitNode.value) ? limitNode.value : []
      const countNode =
        limitNode.seperator === ','
          ? (vals[1] as Record<string, unknown> | undefined)
          : (vals[0] as Record<string, unknown> | undefined)
      if (!countNode || countNode.type !== 'number' || typeof countNode.value !== 'number') {
        throw new DbSqlGuardError('QUERY_REJECTED', 'LIMIT 行数必须为正整数字面量')
      }
      if (!Number.isInteger(countNode.value) || countNode.value <= 0) {
        throw new DbSqlGuardError('QUERY_REJECTED', 'LIMIT 行数必须大于 0')
      }
      userLimit = countNode.value
    }
  } else {
    const topNode = ast.top as Record<string, unknown> | null | undefined
    const limitNode = ast.limit as Record<string, unknown> | null | undefined
    if (topNode) {
      if (topNode.percent) {
        throw new DbSqlGuardError('QUERY_REJECTED', '不支持 TOP PERCENT 语法')
      }
      if (
        typeof topNode.value !== 'number' ||
        !Number.isInteger(topNode.value) ||
        topNode.value <= 0
      ) {
        throw new DbSqlGuardError('QUERY_REJECTED', 'TOP 行数必须为正整数字面量')
      }
      userLimit = topNode.value
    } else if (limitNode?.fetch) {
      const fetchNode = (limitNode.fetch as Record<string, unknown>).value as
        | Record<string, unknown>
        | undefined
      if (!fetchNode || fetchNode.type !== 'number' || typeof fetchNode.value !== 'number') {
        throw new DbSqlGuardError('QUERY_REJECTED', 'FETCH NEXT 行数必须为正整数字面量')
      }
      if (!Number.isInteger(fetchNode.value) || fetchNode.value <= 0) {
        throw new DbSqlGuardError('QUERY_REJECTED', 'FETCH NEXT 行数必须大于 0')
      }
      userLimit = fetchNode.value
    }
  }

  const effectiveMaxRows = userLimit !== null ? Math.min(userLimit, maxRows) : maxRows
  const probeLimit = effectiveMaxRows + 1

  const normalizedAst = structuredClone(ast)
  const executionAst = structuredClone(ast)

  if (engine === 'mysql') {
    const setMysqlLimit = (targetAst: Record<string, unknown>, count: number): void => {
      const existing = targetAst.limit as Record<string, unknown> | null | undefined
      if (!existing) {
        targetAst.limit = { seperator: '', value: [{ type: 'number', value: count }] }
        return
      }
      const vals = existing.value as Array<Record<string, unknown>>
      if (existing.seperator === ',' && vals[1]) {
        vals[1].value = count
      } else if (vals[0]) {
        vals[0].value = count
      }
    }
    setMysqlLimit(normalizedAst, effectiveMaxRows)
    setMysqlLimit(executionAst, probeLimit)
  } else {
    const setTsqlLimit = (targetAst: Record<string, unknown>, count: number): void => {
      const existingLimit = targetAst.limit as Record<string, unknown> | null | undefined
      if (existingLimit?.fetch) {
        const fetchVal = (existingLimit.fetch as Record<string, unknown>).value as Record<
          string,
          unknown
        >
        fetchVal.value = count
      } else {
        targetAst.top = { value: count, percent: null, parentheses: true }
      }
    }
    setTsqlLimit(normalizedAst, effectiveMaxRows)
    setTsqlLimit(executionAst, probeLimit)
  }

  return { effectiveMaxRows, normalizedAst, executionAst }
}

/**
 * 对来自外部客户端的 SQL 与绑定参数执行确定性只读审查，并通过 AST 重建规范化执行语句。
 * @param options 审查参数（引擎、原始 SQL、绑定参数、数据源配置及行数上限）。
 * @returns 审查通过后的重建 SQL、校验后绑定参数及列元数据。
 * @throws 命中安全拦截或结构漂移时抛出 DbSqlGuardError。
 */
export function reviewAndRebuildSql(options: {
  engine: DbEngine
  sql: string
  params?: DbQueryParams
  source: DbSourceConfig
  maxRows?: number
}): ReviewedSqlResult {
  const { engine, sql, params, source, maxRows = DB_MCP_DEFAULT_LIMITS.maxRows } = options

  runPreParseChecks(sql)

  const parser = engine === 'mssql' ? new TsqlParser() : new MysqlParser()
  const database = engine === 'mssql' ? 'TransactSQL' : 'MySQL'

  let parsedRaw: unknown
  try {
    parsedRaw = parser.astify(sql, { database })
  } catch {
    throw new DbSqlGuardError('QUERY_REJECTED', 'SQL 语法无法完整解析，已被安全拒绝')
  }

  if (Array.isArray(parsedRaw)) {
    if (parsedRaw.length !== 1) {
      throw new DbSqlGuardError('QUERY_REJECTED', '仅允许单条只读查询，禁止多语句执行')
    }
    parsedRaw = parsedRaw[0]
  }

  if (!parsedRaw || typeof parsedRaw !== 'object') {
    throw new DbSqlGuardError('QUERY_REJECTED', '无法解析的 SQL 语句结构')
  }

  const ast = structuredClone(parsedRaw) as Record<string, unknown>
  const ctx: WalkContext = {
    engine,
    source,
    scopeTables: new Map(),
    referencedTableNames: new Set(),
    referencedObjects: new Set(),
    projectedRules: [],
    positionalPlaceholderCount: 0,
    namedParamNames: new Set()
  }

  const projectedColumns = reviewSelectAst(ast, ctx, true)

  // 严格校验绑定参数形式与数量是否与审查后占位符完全一致。
  let boundParams: DbScalarParam[] | Record<string, DbScalarParam>
  if (engine === 'mysql') {
    const rawArray = params === undefined ? [] : params
    if (!Array.isArray(rawArray)) {
      throw new DbSqlGuardError('QUERY_REJECTED', 'MySQL 绑定参数必须为位置参数数组')
    }
    if (rawArray.length !== ctx.positionalPlaceholderCount) {
      throw new DbSqlGuardError('QUERY_REJECTED', 'MySQL 绑定参数个数与 SQL 占位符不匹配')
    }
    boundParams = rawArray.map((item) =>
      assertScalarParam(item, DB_MCP_DEFAULT_LIMITS.maxParamStringBytes)
    )
  } else {
    const rawObj = params === undefined ? {} : params
    if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
      throw new DbSqlGuardError('QUERY_REJECTED', 'SQL Server 绑定参数必须为命名参数对象')
    }
    const normalizedInput = new Map<string, DbScalarParam>()
    for (const [rawKey, rawVal] of Object.entries(rawObj)) {
      const cleanKey = rawKey.startsWith('@') ? rawKey.slice(1) : rawKey
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) {
        throw new DbSqlGuardError('QUERY_REJECTED', 'SQL Server 命名参数名包含非法字符')
      }
      normalizedInput.set(
        cleanKey,
        assertScalarParam(rawVal, DB_MCP_DEFAULT_LIMITS.maxParamStringBytes)
      )
    }

    const expectedParams = new Map<string, DbScalarParam>()
    for (const paramName of ctx.namedParamNames) {
      if (!normalizedInput.has(paramName)) {
        throw new DbSqlGuardError('QUERY_REJECTED', 'SQL Server 缺少必需的命名绑定参数')
      }
      expectedParams.set(paramName, normalizedInput.get(paramName)!)
    }
    if (normalizedInput.size !== ctx.namedParamNames.size) {
      throw new DbSqlGuardError('QUERY_REJECTED', '存在未被 SQL 引用的多余命名绑定参数')
    }
    boundParams = Object.fromEntries(expectedParams)
  }

  const { effectiveMaxRows, normalizedAst, executionAst } = applyRowLimit(ast, engine, maxRows)

  let normalizedSql: string
  let executionSql: string
  try {
    normalizedSql = parser.sqlify(normalizedAst, { database })
    // 仅修改执行投影。Tedious 会把 DECIMAL 解码成 JS number，直接列在服务器侧转为精确文本。
    const selectItems = executionAst.columns as Array<Record<string, unknown>>
    for (const [index, projection] of projectedColumns.entries()) {
      const item = selectItems[index]
      if (engine === 'mssql' && ctx.projectedRules[index]?.typeFamily === 'decimal') {
        const money = /^(?:small)?money\b/i.test(ctx.projectedRules[index]?.dataType || '')
        item.expr = {
          type: 'cast',
          keyword: 'cast',
          expr: money
            ? {
                type: 'cast',
                keyword: 'cast',
                expr: item.expr,
                symbol: 'as',
                target: [{ dataType: 'DECIMAL', length: 19, scale: 4, parentheses: true }]
              }
            : item.expr,
          symbol: 'as',
          target: [{ dataType: 'VARCHAR', length: 64, parentheses: true }]
        }
        item.as = projection.name
      } else if (!projection.sourceColumn && !item.as) {
        item.as = projection.name
      }
    }
    executionSql = parser.sqlify(executionAst, { database })
  } catch {
    throw new DbSqlGuardError('QUERY_REJECTED', '无法将通过审查的 AST 重建为安全规范化 SQL')
  }

  return {
    normalizedSql,
    executionSql,
    boundParams,
    effectiveMaxRows,
    referencedTables: [...ctx.referencedTableNames],
    projectedColumns,
    referencedObjects: [...ctx.referencedObjects],
    projectedRules: ctx.projectedRules
  }
}
