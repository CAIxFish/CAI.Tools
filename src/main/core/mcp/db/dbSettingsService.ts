import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  DB_ERROR_MESSAGES,
  DB_MCP_DEFAULT_LIMITS,
  type DbSourceConfig,
  type DbTableConfig
} from '../../../../shared/mcp/mcpDbTypes'
import type { McpClientPublicInfo } from '../../../../shared/mcp/mcpTypes'
import { DbAiFieldAdvisor } from './dbAiFieldAdvisor'
import type { DbCredentialStore } from './dbCredentialStore'
import {
  mergeTableSchemasWithRules,
  parseLocalDdlTables,
  type ParsedTableSchema
} from './dbDdlParser'
import { enforceFieldRuleInvariants } from './dbFieldClassifier'
import { dbError, type DbQueryExecutor } from './dbQueryExecutor'
import { matchesDbSchema } from './dbSchemaInspector'
import type { DbSourceStore } from './dbSourceStore'
import { DbSqlGuardError, reviewAndRebuildSql } from './dbSqlGuard'
import { classifyDbConnectionError } from './engines/types'

const id = z.string().trim().min(1).max(160)
const name = z.string().trim().min(1).max(128)
const password = z.string().min(1).max(4096)
const sourceId = z.strictObject({ datasourceId: id })
const objectName = z.strictObject({ schemaName: name.optional(), tableName: name })
const refreshRequest = sourceId.extend({ tables: z.array(objectName).max(64).optional() })
const sourceInput = z.strictObject({
  datasourceId: id.optional(),
  displayName: name,
  engine: z.enum(['mysql', 'mssql']),
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65535).optional(),
  database: name,
  username: name,
  tlsEnabled: z.boolean(),
  enabled: z.boolean(),
  caCertPem: z.string().trim().max(65_536).optional(),
  password: password.optional()
})
const fieldReview = z.object({
  columnName: name,
  action: z.enum(['allow', 'mask_partial', 'mask_full', 'deny']),
  reviewStatus: z.enum(['pending', 'confirmed']),
  comment: z.string().max(4096).optional(),
  partialMaskType: z.enum(['phone', 'email', 'id_card', 'bank_card', 'name', 'generic']).optional()
})
const tableReview = z.object({
  ...objectName.shape,
  enabled: z.boolean(),
  fingerprint: z.string().length(24),
  fields: z.array(fieldReview).max(2048)
})
const scalar = z.union([
  z.string().max(DB_MCP_DEFAULT_LIMITS.maxParamStringBytes),
  z.number(),
  z.boolean(),
  z.null()
])
const trialRequest = sourceId.extend({
  sql: z.string().min(1).max(DB_MCP_DEFAULT_LIMITS.maxSqlBytes),
  params: z.union([z.array(scalar).max(512), z.record(z.string().max(128), scalar)]).optional()
})

export class DbSettingsError extends Error {
  /**
   * 保存可展示给设置页的固定错误文本。
   * @param message 受控错误说明。
   * @returns 设置页异常。
   */
  constructor(message: string) {
    super(message)
  }
}

/**
 * 从已确认的查询目标生成仅用于元数据探测的对象。
 * @param names 已选择的表及可选 schema。
 * @returns 没有任何字段权限的新目标。
 */
function probeObjects(names: z.infer<typeof objectName>[]): DbTableConfig[] {
  return names.map((target) => ({
    ...target,
    objectType: 'table',
    enabled: false,
    fingerprint: '',
    lastVerifiedAt: 0,
    fields: []
  }))
}

/**
 * 生成实际 schema 和表的匹配键。
 * @param table 数据库对象。
 * @param engine 数据源引擎。
 * @returns 物理对象匹配键。
 */
function objectKey(
  table: { tableName: string; schemaName?: string },
  engine: DbSourceConfig['engine']
): string {
  return JSON.stringify([engine === 'mssql' ? table.schemaName || 'dbo' : '', table.tableName])
}

export class DbSettingsService {
  private readonly advisor = new DbAiFieldAdvisor()
  private readonly pendingConnections = new Set<string>()

  /**
   * 复用 MCP 宿主的凭据、数据源与查询安全链路。
   * @param sources 数据源存储。
   * @param credentials 设备加密凭据存储。
   * @param executor 宿主查询执行器。
   * @param listClients 读取公开客户端档案。
   * @param responseBudget 读取当前响应预算。
   * @returns 设置服务。
   */
  constructor(
    private readonly sources: DbSourceStore,
    private readonly credentials: DbCredentialStore,
    private readonly executor: DbQueryExecutor,
    private readonly listClients: () => McpClientPublicInfo[],
    private readonly responseBudget: () => number
  ) {}

  /**
   * 返回设置所需的公开状态。
   * @returns 数据源、客户端和密钥链可用性。
   */
  public list() {
    return {
      sources: this.sources.listSources(),
      clients: this.listClients(),
      secureStorageAvailable: this.credentials.isSecureStorageAvailable()
    }
  }

  /**
   * 验证候选连接，避免保存无法建连的连接信息。
   * @param raw 表单输入。
   * @returns 连接测试结论。
   */
  public async testConnection(raw: unknown) {
    const input = sourceInput.parse(raw)
    const previous = input.datasourceId ? this.requireSource(input.datasourceId) : undefined
    const candidate = this.candidate(input, previous)
    const sameConnection = previous && this.sameConnection(candidate, previous)
    const secret = this.resolvePassword(input.password, sameConnection ? previous : undefined)
    const tables = sameConnection ? previous.tables.filter((table) => table.enabled) : []
    const result = await this.executor.testConnection(candidate, secret, tables)
    if (previous && !input.password && sameConnection) {
      this.sources.updateConnectionStatus(
        previous.datasourceId,
        result.ok ? result : { ok: false, error: result.kind }
      )
    }
    return result
  }

  /**
   * 建连验证后保存设置，为新数据源单独持久化加密密码。
   * @param raw 新建或编辑表单输入。
   * @returns 保存后的公开数据源。
   * @throws 数据在验证期间更改或无法安全保存时抛错。
   */
  public async save(raw: unknown): Promise<DbSourceConfig> {
    const input = sourceInput.parse(raw)
    const previous = input.datasourceId ? this.requireSource(input.datasourceId) : undefined
    const datasourceId = previous?.datasourceId ?? `db_${randomUUID()}`
    if (this.pendingConnections.has(datasourceId))
      throw new DbSettingsError('此数据源的连接设置正在保存')
    this.pendingConnections.add(datasourceId)
    try {
      const candidate = this.candidate(input, previous)
      const sameConnection = previous && this.sameConnection(candidate, previous)
      const checkConnection = Boolean(input.password) || !sameConnection
      const oldPassword = previous ? this.credentials.getPassword(datasourceId) : null
      if (checkConnection) {
        const secret = this.resolvePassword(input.password, sameConnection ? previous : undefined)
        const result = await this.executor.testConnection(candidate, secret, [])
        if (!result.ok) throw new DbSettingsError(connectionFailure(result.kind))
      }
      if (previous) this.assertCurrent(previous)
      if (input.password) this.credentials.setPassword(datasourceId, input.password)
      try {
        const { password: _password, ...settings } = input
        this.sources.saveSource({
          ...settings,
          datasourceId,
          port: candidate.port,
          caCertPem: candidate.caCertPem ?? ''
        })
      } catch (error) {
        // 源记录写入失败时撤回凭据变更。
        if (input.password && oldPassword?.status === 'ok')
          this.credentials.setPassword(datasourceId, oldPassword.password)
        else if (input.password) this.credentials.deletePassword(datasourceId)
        throw error
      }
      if (previous && input.password) this.sources.notifyCredentialsRotated(datasourceId)
      if (checkConnection) this.sources.updateConnectionStatus(datasourceId, { ok: true })
      return this.requireSource(datasourceId)
    } finally {
      this.pendingConnections.delete(datasourceId)
    }
  }

  /**
   * 使用执行器的换密校验和池替换逻辑。
   * @param raw 数据源和新密码。
   * @returns 换密后的公开状态。
   * @throws 验证失败时抛出受控提示。
   */
  public async rotatePassword(raw: unknown) {
    const input = sourceId.extend({ password }).parse(raw)
    if (this.pendingConnections.has(input.datasourceId))
      throw new DbSettingsError('此数据源的连接设置正在保存')
    this.pendingConnections.add(input.datasourceId)
    try {
      const result = await this.executor.rotatePassword(input.datasourceId, input.password)
      if (!result.ok) throw new DbSettingsError(connectionFailure(result.kind))
      this.sources.updateConnectionStatus(input.datasourceId, { ok: true })
      return this.requireSource(input.datasourceId)
    } finally {
      this.pendingConnections.delete(input.datasourceId)
    }
  }

  /**
   * 删除本机数据源和加密凭据。
   * @param raw 数据源标识。
   * @returns 是否已删除。
   */
  public deleteSource(raw: unknown): boolean {
    return this.sources.deleteSource(sourceId.parse(raw).datasourceId)
  }

  /**
   * 实地读取已选择的表。空列表时发现当前数据库可读表。
   * @param raw 数据源和选定对象。
   * @returns 待确认结构及其版本。
   */
  public async refresh(raw: unknown) {
    const input = refreshRequest.parse(raw)
    return this.buildDraft(this.requireSource(input.datasourceId), input.tables)
  }

  /**
   * 本地解析 DDL，仅把它作为探针结果的字段复核线索。
   * @param raw 数据源、DDL 文本和可选对象。
   * @returns 实地可读且匹配的结构。
   */
  public async parseDdl(raw: unknown) {
    const input = refreshRequest.extend({ ddl: z.string().min(1).max(262_144) }).parse(raw)
    const source = this.requireSource(input.datasourceId)
    let ddl: ParsedTableSchema[]
    try {
      ddl = parseLocalDdlTables(source.engine, input.ddl)
    } catch {
      throw new DbSettingsError('无法解析 DDL')
    }
    if (!ddl.length || ddl.length > 64)
      throw new DbSettingsError('请输入包含 1 到 64 个表的建表 DDL')
    const targets = input.tables?.length
      ? input.tables
      : ddl.map(({ schemaName, tableName }) => ({ schemaName, tableName }))
    return this.buildDraft(source, targets, ddl)
  }

  /**
   * 只保存和当前数据库实地结构一致的字段选择。
   * @param raw 字段复核稿与预览时的规则版本。
   * @returns 更新后的数据源。
   * @throws 结构、客户端授权或规则发生并发变更时抛错。
   */
  public async saveRules(raw: unknown) {
    const input = sourceId
      .extend({
        ruleVersion: z.number().int().positive(),
        tables: z.array(tableReview).max(64),
        affectedClientIds: z.array(id).max(500)
      })
      .parse(raw)
    const source = this.requireSource(input.datasourceId)
    if (source.ruleVersion !== input.ruleVersion) throw dbError('DB_SCHEMA_STALE')
    if (
      JSON.stringify([...source.authorizedClientIds].sort()) !==
      JSON.stringify([...input.affectedClientIds].sort())
    ) {
      throw new DbSettingsError('受影响的客户端已改变，请重新查看规则确认')
    }
    const actual = await this.readSchema(
      source,
      probeObjects(input.tables.map(({ schemaName, tableName }) => ({ schemaName, tableName }))),
      false
    )
    this.assertCurrent(source)
    const seen = new Set<string>()
    const next = input.tables.map((review, index) => {
      const key = objectKey(review, source.engine)
      const table = this.merge(source, actual[index])
      if (seen.has(key) || !table.fields.length || table.fingerprint !== review.fingerprint)
        throw dbError('DB_SCHEMA_STALE')
      seen.add(key)
      const choices = new Map(review.fields.map((field) => [field.columnName, field]))
      if (choices.size !== review.fields.length || table.fields.length !== choices.size)
        throw dbError('DB_SCHEMA_STALE')
      const fields = table.fields.map((field) => {
        const choice = choices.get(field.columnName)
        if (!choice) throw dbError('DB_SCHEMA_STALE')
        return enforceFieldRuleInvariants({ ...field, ...choice, dataType: field.dataType })
      })
      return { ...table, fields, enabled: review.enabled }
    })
    this.sources.updateTablesAndRules(source.datasourceId, next)
    return this.requireSource(source.datasourceId)
  }

  /**
   * 按用户确认的当前规则版本新增或撤回客户端授权。
   * @param raw 数据源、客户端及授权标志。
   * @returns 更新后的数据源。
   * @throws 客户端失效或授权预览已过期时抛错。
   */
  public setGrant(raw: unknown) {
    const input = sourceId
      .extend({ clientId: id, authorized: z.boolean(), ruleVersion: z.number().int().positive() })
      .parse(raw)
    const source = this.requireSource(input.datasourceId)
    if (source.ruleVersion !== input.ruleVersion) throw dbError('DB_SCHEMA_STALE')
    if (
      input.authorized &&
      (!source.enabled ||
        !source.tables.some(
          (table) =>
            table.enabled &&
            !table.staleReason &&
            table.fields.some(
              (field) =>
                field.reviewStatus === 'confirmed' &&
                enforceFieldRuleInvariants(field).action !== 'deny'
            )
        ) ||
        !this.listClients().some((client) => client.clientId === input.clientId && client.enabled))
    ) {
      throw new DbSettingsError('请先启用数据源、确认可读字段，并选择启用中的客户端')
    }
    this.sources.setClientAuthorization(source.datasourceId, input.clientId, input.authorized)
    return this.requireSource(source.datasourceId)
  }

  /**
   * 以本机设置身份执行与 MCP 同样的只读审查和出站脱敏。
   * @param raw 待试运行的输入。
   * @param signal 设置页生命周期信号。
   * @returns 已脱敏数据。
   * @throws 查询被拦截或无法执行时抛出稳定错误。
   */
  public async trial(raw: unknown, signal: AbortSignal) {
    const input = trialRequest.parse(raw)
    const source = this.requireSource(input.datasourceId)
    try {
      const plan = reviewAndRebuildSql({ ...input, engine: source.engine, source })
      return (await this.executor.execute(source, plan, null, signal, this.responseBudget()))
        .payload
    } catch (error) {
      if (error instanceof DbSqlGuardError)
        this.sources.recordRecentBlock({
          datasourceId: source.datasourceId,
          datasourceName: source.displayName,
          errorCode: error.errorCode,
          reason: DB_ERROR_MESSAGES[error.errorCode]
        })
      throw error
    }
  }

  /**
   * 读取数据源相关的脱敏拦截记录。
   * @param raw 数据源标识。
   * @returns 最近的拦截记录。
   */
  public recentBlocks(raw: unknown) {
    return this.sources.listRecentBlocks(sourceId.parse(raw).datasourceId)
  }

  /**
   * 列出可选模型和目标域名。
   * @returns 公开供应商信息。
   */
  public aiModels() {
    return this.advisor.listModels()
  }

  /**
   * 生成待用户确认的 AI 元数据预览。
   * @param raw 数据源、模型和字段范围。
   * @returns 不触发网络请求的预览。
   */
  public aiPreview(raw: unknown) {
    const input = sourceId
      .extend({
        modelRef: z.string().min(1).max(512),
        fields: z
          .array(objectName.extend({ columnName: name }))
          .max(512)
          .optional()
      })
      .parse(raw)
    return this.advisor.preview(
      this.requireSource(input.datasourceId),
      input.modelRef,
      input.fields
    )
  }

  /**
   * 在显式确认后提交预览范围，并防止旧建议覆盖已改变的规则。
   * @param raw 数据源和预览标识。
   * @param signal 设置页生命周期信号。
   * @returns 仅针对原字段的建议。
   */
  public async aiSuggest(raw: unknown, signal: AbortSignal) {
    const input = sourceId.extend({ previewId: id }).parse(raw)
    const source = this.requireSource(input.datasourceId)
    const result = await this.advisor.suggest(source, input.previewId, signal)
    this.assertCurrent(source)
    return result
  }

  /**
   * 生成刷新草稿，仅使用账号实际可见的字段。
   * @param source 当前数据源。
   * @param names 显式要读取的对象。
   * @param ddl 可选本地 DDL 解析数据。
   * @returns 可在设置页复核的草稿。
   */
  private async buildDraft(
    source: DbSourceConfig,
    names?: z.infer<typeof objectName>[],
    ddl?: ParsedTableSchema[]
  ) {
    const targets = names?.length ? probeObjects(names) : []
    const actual = await this.readSchema(source, targets, !targets.length)
    this.assertCurrent(source)
    const found = new Map(actual.map((table) => [objectKey(table, source.engine), table]))
    const requested = new Set(targets.map((table) => objectKey(table, source.engine)))
    const stale = source.tables.filter((table) => {
      const key = objectKey(table, source.engine)
      const current = found.get(key)
      return current ? !matchesDbSchema(table, current) : !targets.length || requested.has(key)
    })
    if (stale.length)
      this.sources.markTablesStale(source.datasourceId, stale, DB_ERROR_MESSAGES.DB_SCHEMA_STALE)
    const saved = this.requireSource(source.datasourceId)
    const retained = targets.length
      ? saved.tables.filter((table) => !requested.has(objectKey(table, source.engine)))
      : []
    const tables = [
      ...retained,
      ...actual
        .filter((table) => table.columns.length)
        .map((table) => this.merge(source, table, ddl))
    ]
    return { tables, ruleVersion: saved.ruleVersion }
  }

  /**
   * 将一个物理对象的探针结果和历史规则及本地 DDL 合并。
   * @param source 当前配置。
   * @param actual 数据库返回结构。
   * @param ddl 可选 DDL 解析结果。
   * @returns 待复核的表。
   */
  private merge(source: DbSourceConfig, actual: ParsedTableSchema, ddl?: ParsedTableSchema[]) {
    const key = objectKey(actual, source.engine)
    return mergeTableSchemasWithRules({
      actualTables: [actual],
      existingTables: source.tables.filter((table) => objectKey(table, source.engine) === key),
      ddlTables: ddl?.filter((table) => objectKey(table, source.engine) === key)
    })[0]
  }

  /**
   * 构造连接测试快照，隔离密码和持久化字段。
   * @param input 校验后的表单。
   * @param previous 现有配置。
   * @returns 临时连接配置。
   */
  private candidate(input: z.infer<typeof sourceInput>, previous?: DbSourceConfig): DbSourceConfig {
    const { password: _secret, ...info } = input
    return {
      ...info,
      datasourceId: input.datasourceId ?? '',
      port: input.port ?? (input.engine === 'mysql' ? 3306 : 1433),
      caCertPem: input.caCertPem || undefined,
      authorizedClientIds: [],
      tables: [],
      credentialStatus: previous?.credentialStatus ?? 'missing',
      ruleVersion: previous?.ruleVersion ?? 1,
      createdAt: 0,
      updatedAt: 0
    }
  }

  /**
   * 比较连接身份和 TLS 选项。
   * @param a 候选连接配置。
   * @param b 基准连接配置。
   * @returns 物理连接配置相同时返回 true。
   */
  private sameConnection(a: DbSourceConfig, b: DbSourceConfig): boolean {
    return (
      a.engine === b.engine &&
      a.host === b.host &&
      a.port === b.port &&
      a.database === b.database &&
      a.username === b.username &&
      a.tlsEnabled === b.tlsEnabled &&
      a.caCertPem === b.caCertPem
    )
  }

  /**
   * 获取主进程内的密码，设置页只接收可用状态。
   * @param entered 当前表单密码。
   * @param source 现有数据源。
   * @returns 用于本次连接的密码。
   * @throws 未提供可用密码时提示重新录入。
   */
  private resolvePassword(entered?: string, source?: DbSourceConfig): string {
    if (entered !== undefined) return entered
    const stored = source && this.credentials.getPassword(source.datasourceId)
    if (stored?.status !== 'ok') throw new DbSettingsError('请输入数据库密码')
    return stored.password
  }

  /**
   * 探查可见结构，收敛连接器错误。
   * @param source 已配置的数据源。
   * @param tables 目标结构。
   * @param discover 是否在未指定目标时发现对象。
   * @returns 当前账号可读结构。
   * @throws 探查失败时抛出受控提示。
   */
  private async readSchema(source: DbSourceConfig, tables: DbTableConfig[], discover: boolean) {
    try {
      return await this.executor.inspect(
        source,
        this.resolvePassword(undefined, source),
        tables,
        discover
      )
    } catch (error) {
      if (error instanceof DbSqlGuardError || error instanceof DbSettingsError) throw error
      throw new DbSettingsError(connectionFailure(classifyDbConnectionError(error).kind))
    }
  }

  /**
   * 防止异步响应覆盖更新中的数据源配置。
   * @param source 操作开始时的快照。
   * @returns 无返回值。
   * @throws 配置或授权变更时需要重新读取。
   */
  private assertCurrent(source: DbSourceConfig): void {
    const current = this.requireSource(source.datasourceId)
    if (
      current.ruleVersion !== source.ruleVersion ||
      current.updatedAt !== source.updatedAt ||
      JSON.stringify(current.authorizedClientIds) !== JSON.stringify(source.authorizedClientIds)
    )
      throw dbError('DB_SCHEMA_STALE')
  }

  /**
   * 读取现有数据源。
   * @param datasourceId 数据源标识。
   * @returns 公开的配置快照。
   * @throws 数据源已删除或不存在时抛错。
   */
  private requireSource(datasourceId: string): DbSourceConfig {
    const source = this.sources.getSourceById(datasourceId)
    if (!source) throw dbError('DB_SOURCE_UNAVAILABLE')
    return source
  }
}

/**
 * 将探针故障类别转成设置页诊断。
 * @param kind 稳定故障类别。
 * @returns 可展示的诊断文字。
 */
function connectionFailure(kind: ReturnType<typeof classifyDbConnectionError>['kind']): string {
  return {
    network: '无法连接数据库，请核对地址和端口',
    certificate: 'TLS 证书或服务器名称校验失败',
    authentication: '数据库账号或密码验证失败',
    permission: '数据库账号无法读取选择的对象',
    unknown: '无法完成数据库连接测试'
  }[kind]
}
