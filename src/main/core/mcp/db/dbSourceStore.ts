import { randomUUID } from 'node:crypto'
import type {
  DbCredentialStatus,
  DbEngine,
  DbErrorCode,
  DbRecentBlockRecord,
  DbSourceChangeEvent,
  DbSourceConfig,
  DbTableConfig
} from '../../../../shared/mcp/mcpDbTypes'
import { HOST_STORAGE_KEYS } from '../../../../shared/storageKeys'
import type { McpKeyValueStore } from '../mcpStorageAdapter'
import type { DbCredentialStore } from './dbCredentialStore'

const MAX_RECENT_BLOCKS = 100
const DEFAULT_MYSQL_PORT = 3306
const DEFAULT_MSSQL_PORT = 1433

/**
 * 创建或更新数据源时的输入结构（密码单独走凭据仓，绝不落入元信息仓）。
 */
export interface DbSourceUpsertInput {
  datasourceId?: string
  displayName: string
  engine: DbEngine
  host: string
  port?: number
  database: string
  username: string
  tlsEnabled?: boolean
  caCertPem?: string
  enabled?: boolean
  authorizedClientIds?: string[]
  tables?: DbTableConfig[]
}

/**
 * 判断主机名是否指向本机回环地址。
 * @param host 主机名或 IP。
 * @returns 属于回环地址返回 true。
 */
export function isLoopbackDbHost(host: string): boolean {
  const normalized = host
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1'
}

/**
 * 管理数据库数据源元信息、授权清单、表结构规则与近期受控拦截记录（均驻留设备本地存储）。
 */
export class DbSourceStore {
  private readonly listeners = new Set<(event: DbSourceChangeEvent) => void>()
  private readonly revisions = new Map<string, number>()

  /**
   * 读取数据源与指定客户端的授权代数，识别审批期间撤权后重新授权。
   * @param datasourceId 数据源 ID。
   * @param clientId 客户端 ID。
   * @returns 当前作用域代数。
   */
  public getAccessRevision(datasourceId: string, clientId: string): string {
    return `${this.revisions.get(JSON.stringify([datasourceId])) ?? 0}:${this.revisions.get(JSON.stringify([datasourceId, clientId])) ?? 0}`
  }

  /**
   * 构造数据源仓储实例。
   * @param store 设备键值存储适配器。
   * @param credentialStore 可选凭据仓储（用于同步计算 credentialStatus 与级联删除）。
   * @param now 可注入的时间戳函数。
   */
  constructor(
    private readonly store: McpKeyValueStore,
    private readonly credentialStore?: DbCredentialStore,
    private readonly now: () => number = () => Date.now()
  ) {}

  /**
   * 订阅数据源启停、撤权或规则变更事件。
   * @param listener 事件监听器。
   * @returns 取消订阅函数。
   */
  public subscribe(listener: (event: DbSourceChangeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * 列出所有数据源配置（自动同步凭据可用状态，不含任何密码原文或密文）。
   * @returns 数据源配置数组。
   */
  public listSources(): DbSourceConfig[] {
    return this.readAllSources().map((item) => this.withLiveCredentialStatus(item))
  }

  /**
   * 列出指定 MCP 客户端已获准访问且处于启用状态的数据源。
   * @param clientId MCP 客户端 ID。
   * @returns 可见数据源列表。
   */
  public listAuthorizedSourcesForClient(clientId: string): DbSourceConfig[] {
    if (!clientId) return []
    return this.listSources().filter(
      (source) => source.enabled && source.authorizedClientIds.includes(clientId)
    )
  }

  /**
   * 按 ID 查询单个数据源配置。
   * @param datasourceId 数据源唯一标识。
   * @returns 匹配的数据源配置，不存在时返回 null。
   */
  public getSourceById(datasourceId: string): DbSourceConfig | null {
    const found = this.readAllSources().find((item) => item.datasourceId === datasourceId)
    return found ? this.withLiveCredentialStatus(found) : null
  }

  /**
   * 校验指定客户端是否有权访问某启用的数据源。
   * @param datasourceId 数据源唯一标识。
   * @param clientId 客户端唯一标识。
   * @returns 已启用且已授权时返回数据源配置，否则返回 null（调用方统一报不可用）。
   */
  public getAuthorizedSourceForClient(
    datasourceId: string,
    clientId: string
  ): DbSourceConfig | null {
    const source = this.getSourceById(datasourceId)
    if (!source || !source.enabled) return null
    if (!clientId || !source.authorizedClientIds.includes(clientId)) {
      return null
    }
    return source
  }

  /**
   * 新增或更新数据源基础配置（强制远程连接开启 TLS）。
   * @param input 数据源配置输入。
   * @returns 保存后的完整数据源配置。
   * @throws 参数非法或远程连接试图关闭 TLS 时抛出错误。
   */
  public saveSource(input: DbSourceUpsertInput): DbSourceConfig {
    const displayName = input.displayName.trim()
    const host = input.host.trim()
    const database = input.database.trim()
    const username = input.username.trim()
    if (!displayName) throw new Error('数据源名称不能为空')
    if (!host) throw new Error('数据库主机地址不能为空')
    if (!database) throw new Error('数据库名称不能为空')
    if (!username) throw new Error('只读账号不能为空')

    const engine: DbEngine = input.engine === 'mssql' ? 'mssql' : 'mysql'
    const defaultPort = engine === 'mssql' ? DEFAULT_MSSQL_PORT : DEFAULT_MYSQL_PORT
    const port =
      typeof input.port === 'number' && Number.isInteger(input.port) && input.port > 0
        ? input.port
        : defaultPort

    const tlsEnabled = input.tlsEnabled !== undefined ? input.tlsEnabled === true : true
    // 仅允许本地回环隔离测试库显式关闭 TLS，远程数据库必须开启加密传输与证书校验。
    if (!tlsEnabled && !isLoopbackDbHost(host)) {
      throw new Error('远程数据库连接必须开启 TLS 加密与服务器证书校验')
    }

    const currentTime = this.now()
    const sources = this.readAllSources()
    const existingIndex = input.datasourceId
      ? sources.findIndex((item) => item.datasourceId === input.datasourceId)
      : -1

    if (existingIndex === -1) {
      const created: DbSourceConfig = {
        datasourceId:
          input.datasourceId?.trim() || `db_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        displayName,
        engine,
        host,
        port,
        database,
        username,
        tlsEnabled,
        caCertPem: input.caCertPem?.trim() || undefined,
        enabled: input.enabled ?? true,
        ruleVersion: 1,
        authorizedClientIds: this.normalizeStringList(input.authorizedClientIds || []),
        tables: input.tables ? structuredClone(input.tables) : [],
        credentialStatus: 'missing',
        createdAt: currentTime,
        updatedAt: currentTime
      }
      sources.push(created)
      this.writeAllSources(sources)
      return this.withLiveCredentialStatus(created)
    }

    const previous = sources[existingIndex]
    const nextAuthorizedClients =
      input.authorizedClientIds !== undefined
        ? this.normalizeStringList(input.authorizedClientIds)
        : previous.authorizedClientIds
    const nextEnabled = input.enabled !== undefined ? input.enabled === true : previous.enabled
    const caCertPem =
      input.caCertPem !== undefined ? input.caCertPem.trim() || undefined : previous.caCertPem
    const targetChanged =
      previous.engine !== engine ||
      previous.host !== host ||
      previous.port !== port ||
      previous.database !== database
    const connectionChanged =
      targetChanged ||
      previous.username !== username ||
      previous.tlsEnabled !== tlsEnabled ||
      previous.caCertPem !== caCertPem
    // 复用旧规则时要求用户确认新目标上的表，即使两个库的列定义相同。
    const nextTables =
      input.tables !== undefined
        ? structuredClone(input.tables)
        : targetChanged
          ? previous.tables.map((table) => ({ ...table, staleReason: '数据源连接目标已变更' }))
          : previous.tables

    const updated: DbSourceConfig = {
      ...previous,
      displayName,
      engine,
      host,
      port,
      database,
      username,
      tlsEnabled,
      caCertPem,
      enabled: nextEnabled,
      ruleVersion:
        input.tables !== undefined || connectionChanged
          ? previous.ruleVersion + 1
          : previous.ruleVersion,
      authorizedClientIds: nextAuthorizedClients,
      tables: nextTables,
      updatedAt: currentTime
    }

    sources[existingIndex] = updated
    this.writeAllSources(sources)

    // 更换连接目标后，旧查询和连接池均不可继续使用。
    if (connectionChanged)
      this.emitChange({ type: 'connection_changed', datasourceId: updated.datasourceId })
    if (previous.enabled && !updated.enabled) {
      this.emitChange({ type: 'disabled', datasourceId: updated.datasourceId })
    }
    for (const prevClient of previous.authorizedClientIds) {
      if (!updated.authorizedClientIds.includes(prevClient)) {
        this.emitChange({
          type: 'client_revoked',
          datasourceId: updated.datasourceId,
          clientId: prevClient
        })
      }
    }
    if (input.tables !== undefined) {
      this.emitChange({
        type: 'rules_changed',
        datasourceId: updated.datasourceId,
        ruleVersion: updated.ruleVersion
      })
    }

    return this.withLiveCredentialStatus(updated)
  }

  /**
   * 启停指定数据源；停用时立即广播事件以终止在途查询与清理连接池。
   * @param datasourceId 数据源唯一标识。
   * @param enabled 是否启用。
   * @returns 更新后的配置，不存在时返回 null。
   */
  public setSourceEnabled(datasourceId: string, enabled: boolean): DbSourceConfig | null {
    const sources = this.readAllSources()
    const index = sources.findIndex((item) => item.datasourceId === datasourceId)
    if (index === -1) return null

    const previous = sources[index]
    const updated: DbSourceConfig = {
      ...previous,
      enabled: enabled === true,
      updatedAt: this.now()
    }
    sources[index] = updated
    this.writeAllSources(sources)

    if (previous.enabled && !updated.enabled) {
      this.emitChange({ type: 'disabled', datasourceId })
    }
    return this.withLiveCredentialStatus(updated)
  }

  /**
   * 保存数据源的表与字段脱敏规则，并递增 ruleVersion 通知在途查询校验。
   * @param datasourceId 数据源唯一标识。
   * @param tables 最新确认与待确认表结构列表。
   * @returns 更新后的数据源配置，不存在时返回 null。
   */
  public updateTablesAndRules(
    datasourceId: string,
    tables: DbTableConfig[]
  ): DbSourceConfig | null {
    const sources = this.readAllSources()
    const index = sources.findIndex((item) => item.datasourceId === datasourceId)
    if (index === -1) return null

    const previous = sources[index]
    const nextRuleVersion = previous.ruleVersion + 1
    const updated: DbSourceConfig = {
      ...previous,
      tables: structuredClone(tables),
      ruleVersion: nextRuleVersion,
      updatedAt: this.now()
    }
    sources[index] = updated
    this.writeAllSources(sources)
    this.emitChange({
      type: 'rules_changed',
      datasourceId,
      ruleVersion: nextRuleVersion
    })
    return this.withLiveCredentialStatus(updated)
  }

  /**
   * 更新某客户端对指定数据源的授权状态；撤权时立即广播中断事件。
   * @param datasourceId 数据源唯一标识。
   * @param clientId 客户端唯一标识。
   * @param authorized 是否授权访问。
   * @returns 更新后的数据源配置，不存在时返回 null。
   */
  public setClientAuthorization(
    datasourceId: string,
    clientId: string,
    authorized: boolean
  ): DbSourceConfig | null {
    const sources = this.readAllSources()
    const index = sources.findIndex((item) => item.datasourceId === datasourceId)
    if (index === -1) return null

    const previous = sources[index]
    const set = new Set(previous.authorizedClientIds)
    const hadAccess = set.has(clientId)
    if (authorized) {
      set.add(clientId)
    } else {
      set.delete(clientId)
    }

    const updated: DbSourceConfig = {
      ...previous,
      authorizedClientIds: [...set],
      updatedAt: this.now()
    }
    sources[index] = updated
    this.writeAllSources(sources)

    if (hadAccess && !authorized) {
      this.emitChange({ type: 'client_revoked', datasourceId, clientId })
    }
    return this.withLiveCredentialStatus(updated)
  }

  /**
   * 当全局删除或禁用 MCP 客户端时，同步移除其在所有数据源下的授权并通知中断。
   * @param clientId 被移除或停用的客户端 ID。
   * @returns 无返回值。
   */
  public revokeClientAcrossAllSources(clientId: string): void {
    const sources = this.readAllSources()
    let changed = false
    const revokedSourceIds: string[] = []

    const next = sources.map((source) => {
      if (!source.authorizedClientIds.includes(clientId)) {
        return source
      }
      changed = true
      revokedSourceIds.push(source.datasourceId)
      return {
        ...source,
        authorizedClientIds: source.authorizedClientIds.filter((id) => id !== clientId),
        updatedAt: this.now()
      }
    })

    if (!changed) return
    this.writeAllSources(next)
    for (const datasourceId of revokedSourceIds) {
      this.emitChange({ type: 'client_revoked', datasourceId, clientId })
    }
  }

  /**
   * 标记检测到结构漂移的目标表为过期状态，暂停其受影响查询。
   * @param datasourceId 数据源唯一标识。
   * @param tables 发生结构不一致的对象，兼容仅提供旧表名的调用。
   * @param reason 漂移说明。
   * @returns 更新后的数据源配置，未命中返回 null。
   */
  public markTablesStale(
    datasourceId: string,
    tables: Array<string | Pick<DbTableConfig, 'schemaName' | 'tableName'>>,
    reason: string
  ): DbSourceConfig | null {
    if (!tables.length) return this.getSourceById(datasourceId)

    const sources = this.readAllSources()
    const index = sources.findIndex((item) => item.datasourceId === datasourceId)
    if (index === -1) return null

    const previous = sources[index]
    let anyChanged = false
    const updatedTables = previous.tables.map((table) => {
      const matched = tables.some((target) =>
        typeof target === 'string'
          ? target.toLowerCase() === table.tableName.toLowerCase()
          : target.schemaName === table.schemaName && target.tableName === table.tableName
      )
      if (!matched || table.staleReason === reason) return table
      anyChanged = true
      return {
        ...table,
        staleReason: reason
      }
    })

    if (!anyChanged) return this.withLiveCredentialStatus(previous)

    const nextRuleVersion = previous.ruleVersion + 1
    const updated: DbSourceConfig = {
      ...previous,
      tables: updatedTables,
      ruleVersion: nextRuleVersion,
      updatedAt: this.now()
    }
    sources[index] = updated
    this.writeAllSources(sources)
    this.emitChange({
      type: 'rules_changed',
      datasourceId,
      ruleVersion: nextRuleVersion
    })
    return this.withLiveCredentialStatus(updated)
  }

  /**
   * 记录最近一次连接测试结果元数据。
   * @param datasourceId 数据源唯一标识。
   * @param result 成功或失败说明（严禁包含凭据）。
   * @returns 无返回值。
   */
  public updateConnectionStatus(
    datasourceId: string,
    result: { ok: boolean; error?: string }
  ): void {
    const sources = this.readAllSources()
    const index = sources.findIndex((item) => item.datasourceId === datasourceId)
    if (index === -1) return

    const current = sources[index]
    sources[index] = {
      ...current,
      lastConnectedAt: result.ok ? this.now() : current.lastConnectedAt,
      lastConnectionError: result.ok ? undefined : result.error || '连接失败'
    }
    this.writeAllSources(sources)
  }

  /**
   * 删除指定数据源并同步清理对应加密凭据、释放连接池。
   * @param datasourceId 数据源唯一标识。
   * @returns 删除成功返回 true。
   */
  public deleteSource(datasourceId: string): boolean {
    const sources = this.readAllSources()
    const next = sources.filter((item) => item.datasourceId !== datasourceId)
    if (next.length === sources.length) return false

    this.writeAllSources(next)
    this.emitChange({ type: 'deleted', datasourceId })
    this.credentialStore?.deletePassword(datasourceId)
    return true
  }

  /**
   * 通知连接池换密完成（触发关闭旧连接池）。
   * @param datasourceId 数据源唯一标识。
   * @returns 无返回值。
   */
  public notifyCredentialsRotated(datasourceId: string): void {
    this.emitChange({ type: 'credentials_rotated', datasourceId })
  }

  /**
   * 记录一条脱敏的数据库拦截事件（绝不记录 SQL、参数值或行数据）。
   * @param entry 受控拦截摘要字段。
   * @returns 落盘后的拦截记录。
   */
  public recordRecentBlock(entry: {
    datasourceId: string
    datasourceName: string
    clientId?: string
    errorCode: DbErrorCode
    reason: string
    referencedTables?: string[]
  }): DbRecentBlockRecord {
    const record: DbRecentBlockRecord = {
      id: randomUUID(),
      timestamp: this.now(),
      datasourceId: entry.datasourceId,
      datasourceName: entry.datasourceName,
      clientId: entry.clientId,
      errorCode: entry.errorCode,
      reason: entry.reason,
      referencedTables: entry.referencedTables ? [...entry.referencedTables] : undefined
    }
    const existing = this.listRecentBlocks()
    const next = [record, ...existing].slice(0, MAX_RECENT_BLOCKS)
    this.store.put(HOST_STORAGE_KEYS.mcpDbRecentBlocks, next)
    return record
  }

  /**
   * 查询近期受控拦截记录。
   * @param datasourceId 可选按数据源过滤。
   * @returns 按时间倒序排列的拦截记录列表。
   */
  public listRecentBlocks(datasourceId?: string): DbRecentBlockRecord[] {
    const raw = this.store.get<unknown>(HOST_STORAGE_KEYS.mcpDbRecentBlocks)
    if (!Array.isArray(raw)) return []
    const valid = raw.filter(
      (item): item is DbRecentBlockRecord =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as DbRecentBlockRecord).id === 'string' &&
        typeof (item as DbRecentBlockRecord).datasourceId === 'string'
    )
    return datasourceId ? valid.filter((item) => item.datasourceId === datasourceId) : valid
  }

  /**
   * 结合实时凭据仓状态返回安全数据源对象。
   * @param source 原始数据源元信息。
   * @returns 带实时 credentialStatus 的数据源副本。
   */
  private withLiveCredentialStatus(source: DbSourceConfig): DbSourceConfig {
    const credentialStatus: DbCredentialStatus = this.credentialStore
      ? this.credentialStore.getCredentialStatus(source.datasourceId)
      : source.credentialStatus
    return {
      ...source,
      authorizedClientIds: [...(source.authorizedClientIds || [])],
      tables: structuredClone(source.tables || []),
      credentialStatus
    }
  }

  /**
   * 触发变更监听，隔离单个监听器异常。
   * @param event 变更事件。
   * @returns 无返回值。
   */
  private emitChange(event: DbSourceChangeEvent): void {
    // 区分单客户端撤权与整个数据源失效，保留其他客户端的授权。
    if (event.type !== 'rules_changed') {
      const scope =
        event.type === 'client_revoked'
          ? [event.datasourceId, event.clientId]
          : [event.datasourceId]
      const key = JSON.stringify(scope)
      this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1)
    }
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[DbSourceStore] 事件监听处理失败:', error)
      }
    }
  }

  /**
   * 规范化去重字符串列表。
   * @param list 原始字符串列表。
   * @returns 去除空白和重复后的列表。
   */
  private normalizeStringList(list: string[]): string[] {
    const seen = new Set<string>()
    for (const item of list) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (trimmed) seen.add(trimmed)
    }
    return [...seen]
  }

  /**
   * 从设备存储读取全部数据源配置并剔除异常条目。
   * @returns 数据源数组。
   */
  private readAllSources(): DbSourceConfig[] {
    const raw = this.store.get<unknown>(HOST_STORAGE_KEYS.mcpDbSources)
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (item): item is DbSourceConfig =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as DbSourceConfig).datasourceId === 'string' &&
        typeof (item as DbSourceConfig).displayName === 'string'
    )
  }

  /**
   * 将全量数据源元信息写回设备存储。
   * @param sources 数据源配置列表。
   * @returns 无返回值。
   */
  private writeAllSources(sources: DbSourceConfig[]): void {
    this.store.put(HOST_STORAGE_KEYS.mcpDbSources, sources)
  }
}
