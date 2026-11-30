import {
  DB_ERROR_MESSAGES,
  DB_MCP_DEFAULT_LIMITS,
  type DbErrorCode,
  type DbSourceChangeEvent,
  type DbSourceConfig,
  type DbTableConfig
} from '../../../../shared/mcp/mcpDbTypes'
import type { DbCredentialStore } from './dbCredentialStore'
import { sanitizeAndBudgetDbRows } from './dbResultSanitizer'
import { DbSchemaInspector, matchesDbSchema } from './dbSchemaInspector'
import type { DbSourceStore } from './dbSourceStore'
import { DbSqlGuardError, type ReviewedSqlResult } from './dbSqlGuard'
import { openMssqlPool } from './engines/mssqlAdapter'
import { openMysqlPool } from './engines/mysqlAdapter'
import {
  classifyDbConnectionError,
  DbConnectionError,
  type DbEnginePool,
  type OpenDbPool
} from './engines/types'

interface DbExecution {
  datasourceId: string
  clientId: string | null
  controller: AbortController
}

/**
 * 构造不会包含驱动细节的数据库异常。
 * @param code 稳定数据库错误码。
 * @returns 适合工具响应的错误。
 */
export function dbError(code: DbErrorCode): DbSqlGuardError {
  return new DbSqlGuardError(code, DB_ERROR_MESSAGES[code])
}

export class DbQueryExecutor {
  private readonly pools = new Map<string, Promise<DbEnginePool>>()
  private readonly active = new Set<DbExecution>()
  private readonly inspector = new DbSchemaInspector()
  private readonly rotating = new Set<string>()
  private generation = 0

  /**
   * 创建查询执行器并订阅本地数据源权限变更。
   * @param sources 数据源仓。
   * @param credentials 系统加密凭据仓。
   * @param adapters 驱动连接工厂。
   * @param timeoutMs 单次查询上限，测试可覆盖。
   * @returns 查询执行器。
   */
  constructor(
    private readonly sources: DbSourceStore,
    private readonly credentials: DbCredentialStore,
    private readonly adapters: Record<DbSourceConfig['engine'], OpenDbPool> = {
      mysql: openMysqlPool,
      mssql: openMssqlPool
    },
    private readonly timeoutMs: number = DB_MCP_DEFAULT_LIMITS.queryTimeoutMs
  ) {
    sources.subscribe((event) => this.onSourceChange(event))
  }

  /**
   * 复核已审批的数据源及规则版本。
   * @param previous 审批前的数据源快照。
   * @param clientId 当前客户端，null 表示已鉴权的本机设置页。
   * @returns 当前授权且版本一致的数据源。
   * @throws 数据源失效或规则版本变化时抛出受控错误。
   */
  public recheck(previous: DbSourceConfig, clientId: string | null): DbSourceConfig {
    const current =
      clientId === null
        ? this.sources.getSourceById(previous.datasourceId)
        : this.sources.getAuthorizedSourceForClient(previous.datasourceId, clientId)
    if (!current || current.credentialStatus !== 'ok') throw dbError('DB_SOURCE_UNAVAILABLE')
    if (current.ruleVersion !== previous.ruleVersion) throw dbError('DB_SCHEMA_STALE')
    return current
  }

  /**
   * 执行已审查的 SQL，并仅交付仍符合授权的脱敏结果。
   * @param snapshot 预检阶段的数据源快照。
   * @param plan 重建后的只读查询。
   * @param clientId 请求客户端，null 表示设置页试运行。
   * @param requestSignal HTTP 断连或宿主管理信号。
   * @param maxResponseBytes 当前客户端响应字节预算。
   * @returns 脱敏结果及审计元数据。
   * @throws 驱动错误与所有取消源映射为稳定错误码。
   */
  public async execute(
    snapshot: DbSourceConfig,
    plan: ReviewedSqlResult,
    clientId: string | null,
    requestSignal: AbortSignal,
    maxResponseBytes?: number
  ): Promise<ReturnType<typeof sanitizeAndBudgetDbRows>> {
    const source = this.recheck(snapshot, clientId)
    const datasourceId = source.datasourceId
    if (
      [...this.active].filter((item) => item.datasourceId === datasourceId).length >=
      DB_MCP_DEFAULT_LIMITS.maxConcurrencyPerSource
    ) {
      throw dbError('DB_CONCURRENCY_LIMITED')
    }
    const controller = new AbortController()
    const item = { datasourceId, clientId, controller }
    const signal = AbortSignal.any([
      requestSignal,
      controller.signal,
      AbortSignal.timeout(this.timeoutMs)
    ])
    if (signal.aborted) throw dbError('QUERY_TIMEOUT')
    this.active.add(item)

    // 客户端可立即得到取消结果。并发槽保留至驱动完成取消与连接回收。
    const work = this.runQuery(source, plan, clientId, signal, maxResponseBytes).finally(() =>
      this.active.delete(item)
    )
    let rejectOnAbort: () => void = () => undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectOnAbort = () =>
        reject(signal.reason instanceof DbSqlGuardError ? signal.reason : dbError('QUERY_TIMEOUT'))
      if (signal.aborted) rejectOnAbort()
      else signal.addEventListener('abort', rejectOnAbort, { once: true })
    })
    try {
      return await Promise.race([work, aborted])
    } finally {
      signal.removeEventListener('abort', rejectOnAbort)
    }
  }

  /**
   * 建立或复用连接，核对结构后执行查询并再次检查授权。
   * @param source 规则与授权快照。
   * @param plan 经审查的只读查询。
   * @param clientId 当前客户端或本机设置页。
   * @param signal 请求级取消信号。
   * @param maxResponseBytes 响应预算。
   * @returns 可交付的脱敏结果。
   * @throws 查询失败时抛出稳定数据库错误。
   */
  private async runQuery(
    source: DbSourceConfig,
    plan: ReviewedSqlResult,
    clientId: string | null,
    signal: AbortSignal,
    maxResponseBytes?: number
  ): Promise<ReturnType<typeof sanitizeAndBudgetDbRows>> {
    try {
      const pool = await this.getPool(source)
      signal.throwIfAborted()
      const stale = await this.inspector.findStaleTables(
        pool,
        plan.referencedObjects,
        source.ruleVersion,
        signal
      )
      signal.throwIfAborted()
      if (stale.length) {
        this.sources.markTablesStale(source.datasourceId, stale, DB_ERROR_MESSAGES.DB_SCHEMA_STALE)
        throw dbError('DB_SCHEMA_STALE')
      }
      this.recheck(source, clientId)
      const result = await pool.execute(plan.executionSql, plan.boundParams, signal)
      signal.throwIfAborted()
      try {
        this.inspector.verifyResult(result, plan, source.engine === 'mssql')
      } catch (error) {
        if (error instanceof DbSqlGuardError && error.errorCode === 'DB_SCHEMA_STALE') {
          this.sources.markTablesStale(
            source.datasourceId,
            plan.referencedObjects,
            DB_ERROR_MESSAGES.DB_SCHEMA_STALE
          )
        }
        throw error
      }
      const sanitized = sanitizeAndBudgetDbRows({
        rawRows: result.rows,
        columns: plan.projectedColumns,
        effectiveMaxRows: plan.effectiveMaxRows,
        maxResponseBytes,
        partialMaskTypesByColIndex: Object.fromEntries(
          plan.projectedRules.map((rule, index) => [index, rule?.partialMaskType])
        )
      })
      if (
        sanitized.serializedBytes >
        (maxResponseBytes ?? DB_MCP_DEFAULT_LIMITS.defaultMaxResponseBytes)
      ) {
        throw dbError('DB_EXECUTION_FAILED')
      }
      this.recheck(source, clientId)
      return sanitized
    } catch (error) {
      if (error instanceof DbSqlGuardError) throw error
      if (signal.aborted)
        throw signal.reason instanceof DbSqlGuardError ? signal.reason : dbError('QUERY_TIMEOUT')
      const driverError = error as { code?: string; number?: number } | null
      if (driverError?.code === 'ETIMEOUT' || driverError?.code === 'ER_QUERY_TIMEOUT')
        throw dbError('QUERY_TIMEOUT')
      if (
        driverError?.code === 'ER_BAD_FIELD_ERROR' ||
        driverError?.code === 'ER_NO_SUCH_TABLE' ||
        driverError?.number === 207 ||
        driverError?.number === 208
      ) {
        this.sources.markTablesStale(
          source.datasourceId,
          plan.referencedObjects,
          DB_ERROR_MESSAGES.DB_SCHEMA_STALE
        )
        throw dbError('DB_SCHEMA_STALE')
      }
      const { kind } = classifyDbConnectionError(error)
      throw dbError(kind === 'permission' ? 'DB_PERMISSION_DENIED' : 'DB_EXECUTION_FAILED')
    }
  }

  /**
   * 测试连接及选定对象的读取权限，供设置层调用。
   * @param source 待验证的连接配置。
   * @param password 明文密码，仅用于本次认证。
   * @param tables 要读取的对象。
   * @returns 探测成功或固定连接故障类别。
   */
  public async testConnection(
    source: DbSourceConfig,
    password: string,
    tables: DbTableConfig[] = source.tables
  ): Promise<{ ok: true } | { ok: false; kind: DbConnectionError['kind'] }> {
    try {
      const results = await this.inspect(source, password, tables)
      for (const [index, table] of tables.entries()) {
        const readable = new Set(
          results[index].columns.map((column) => column.columnName.toLowerCase())
        )
        if (
          !readable.size ||
          table.fields.some(
            (field) =>
              field.reviewStatus === 'confirmed' &&
              field.action !== 'deny' &&
              !readable.has(field.columnName.toLowerCase())
          )
        ) {
          throw new DbConnectionError('permission')
        }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, kind: classifyDbConnectionError(error).kind }
    }
  }

  /**
   * 使用独立连接探测当前可读结构，供设置刷新和建连验证复用。
   * @param source 待探测的数据源配置。
   * @param password 本次连接使用的密码。
   * @param tables 已选择的候选对象。
   * @returns 当前可读对象结构。
   * @throws 连接或探测失败。
   */
  public async inspect(
    source: DbSourceConfig,
    password: string,
    tables: DbTableConfig[],
    discoverWhenEmpty = false
  ): Promise<Awaited<ReturnType<DbEnginePool['inspect']>>[]> {
    const signal = AbortSignal.timeout(this.timeoutMs)
    const pool = await this.adapters[source.engine](source, password)
    try {
      const results: Awaited<ReturnType<DbEnginePool['inspect']>>[] = []
      const targets =
        tables.length || !discoverWhenEmpty
          ? tables
          : ((await pool.listObjects?.(signal)) ?? []).map((object) => ({
              ...object,
              enabled: false,
              fingerprint: '',
              lastVerifiedAt: 0,
              fields: []
            }))
      if (targets.length > 64)
        throw new DbSqlGuardError('QUERY_REJECTED', '可读对象超过 64 个，请指定要刷新或新增的表')
      for (const table of targets) results.push(await pool.inspect(table, signal))
      return results
    } finally {
      await pool.close().catch(() => undefined)
    }
  }

  /**
   * 主动刷新配置中的对象结构，将偏离已确认规则的对象标记过期。
   * @param datasourceId 要刷新的数据源 ID。
   * @returns 实际可读结构，供设置页重新确认。
   * @throws 数据源在刷新期变化或探针执行失败。
   */
  public async refreshSchema(
    datasourceId: string
  ): Promise<Awaited<ReturnType<DbEnginePool['inspect']>>[]> {
    const source = this.sources.getSourceById(datasourceId)
    const password = this.credentials.getPassword(datasourceId)
    if (!source || password.status !== 'ok') throw dbError('DB_SOURCE_UNAVAILABLE')
    const revision = this.sources.getAccessRevision(datasourceId, '')
    const actual = await this.inspect(source, password.password, source.tables).catch(
      (error: unknown) => {
        throw dbError(
          classifyDbConnectionError(error).kind === 'permission'
            ? 'DB_PERMISSION_DENIED'
            : 'DB_EXECUTION_FAILED'
        )
      }
    )
    // 防止异步探针用旧连接结构覆盖用户刚保存的规则。
    if (
      this.sources.getAccessRevision(datasourceId, '') !== revision ||
      this.sources.getSourceById(datasourceId)?.ruleVersion !== source.ruleVersion
    )
      throw dbError('DB_SCHEMA_STALE')
    const stale = source.tables.filter(
      (table, index) => table.enabled && !matchesDbSchema(table, actual[index])
    )
    if (stale.length)
      this.sources.markTablesStale(datasourceId, stale, DB_ERROR_MESSAGES.DB_SCHEMA_STALE)
    return actual
  }

  /**
   * 以新凭据完成独立验证后替换密文，成功后释放旧池。
   * @param datasourceId 数据源 ID。
   * @param password 新密码。
   * @returns 验证结果。
   * @throws 数据源已修改或密文无法安全持久化时抛出稳定错误。
   */
  public async rotatePassword(
    datasourceId: string,
    password: string
  ): Promise<Awaited<ReturnType<DbQueryExecutor['testConnection']>>> {
    const source = this.sources.getSourceById(datasourceId)
    if (!source || this.rotating.has(datasourceId)) throw dbError('DB_SOURCE_UNAVAILABLE')
    const generation = this.generation
    this.rotating.add(datasourceId)
    try {
      const result = await this.testConnection(
        source,
        password,
        source.tables.filter((table) => table.enabled)
      )
      if (!result.ok) return result
      const current = this.sources.getSourceById(datasourceId)
      if (
        !current ||
        generation !== this.generation ||
        current.updatedAt !== source.updatedAt ||
        current.ruleVersion !== source.ruleVersion
      )
        throw dbError('DB_SOURCE_UNAVAILABLE')
      try {
        this.credentials.setPassword(datasourceId, password)
      } catch {
        throw dbError('DB_SOURCE_UNAVAILABLE')
      }
      this.sources.notifyCredentialsRotated(datasourceId)
      return result
    } finally {
      this.rotating.delete(datasourceId)
    }
  }

  /**
   * 停止在途查询并释放池，停服后重启可重新建池。
   * @returns 所有现有池的清理操作。
   */
  public async close(): Promise<void> {
    this.generation += 1
    for (const item of this.active) item.controller.abort(dbError('DB_SOURCE_UNAVAILABLE'))
    await Promise.all([...this.pools.keys()].map((id) => this.closePool(id)))
  }

  /**
   * 复用同一数据源的建池操作，防止并发连接重复建立。
   * @param source 数据源快照。
   * @returns 当前连接池的 Promise。
   * @throws 凭据或池不可用时抛出受控错误。
   */
  private async getPool(source: DbSourceConfig): Promise<DbEnginePool> {
    const id = source.datasourceId
    const cached = this.pools.get(id)
    if (cached) return cached
    const password = this.credentials.getPassword(id)
    if (password.status !== 'ok') throw dbError('DB_SOURCE_UNAVAILABLE')
    const opening = this.adapters[source.engine](source, password.password)
    this.pools.set(id, opening)
    try {
      return await opening
    } catch {
      if (this.pools.get(id) === opening) this.pools.delete(id)
      throw dbError('DB_SOURCE_UNAVAILABLE')
    }
  }

  /**
   * 按影响范围中断查询，停用、删除、连接配置变化或换密时淘汰旧池。
   * @param event 仓储变更事件。
   * @returns 无返回值。
   */
  private onSourceChange(event: DbSourceChangeEvent): void {
    for (const item of this.active) {
      if (item.datasourceId !== event.datasourceId) continue
      if (event.type === 'client_revoked' && event.clientId !== item.clientId) continue
      const code = event.type === 'rules_changed' ? 'DB_SCHEMA_STALE' : 'QUERY_TIMEOUT'
      item.controller.abort(dbError(code))
    }
    if (event.type !== 'rules_changed' && event.type !== 'client_revoked')
      void this.closePool(event.datasourceId)
  }

  /**
   * 淘汰池后异步关闭，关闭失败也不允许旧池重新被借用。
   * @param id 数据源 ID。
   * @returns 池清理操作。
   */
  private async closePool(id: string): Promise<void> {
    const opening = this.pools.get(id)
    this.pools.delete(id)
    try {
      if (opening) await (await opening).close()
    } catch {
      // 驱动异常可能包含连接凭据，清理失败不写入宿主日志。
    }
  }
}
