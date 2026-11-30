import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import type {
  McpAuditDecision,
  McpAuditRecord,
  McpClientCreateInput,
  McpClientProfile,
  McpClientPublicInfo,
  McpClientSecretResult,
  McpClientUpdatePatch,
  McpDataGuardConfig,
  McpServerConfig,
  McpToolDescriptor
} from '../../../shared/mcp/mcpTypes'
import { McpAuditLogger } from './mcpAuditLogger'
import { constantTimeEqual, McpClientStore } from './mcpClientStore'
import { DbSqlGuardError } from './db/dbSqlGuard'
import { McpDataGuardStore, sanitizeToolOutput, summarizeArgs } from './mcpDataGuard'
import { McpPolicyEngine, McpRateLimiter } from './mcpPolicyEngine'
import { generateLegacyMcpApiKey, McpServerConfigStore } from './mcpServerConfigStore'
import type { McpKeyValueStore } from './mcpStorageAdapter'
import {
  McpToolRegistry,
  type BuiltinMcpToolDefinition,
  type PluginToolSourceEntry
} from './mcpToolRegistry'

const MCP_PROTOCOL_VERSION = '2025-06-18'
const MAX_BODY_SIZE_BYTES = 1024 * 1024
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i

/**
 * MCP 当前使用的 JSON-RPC 请求结构。
 */
interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

/**
 * JSON-RPC 响应结构。
 */
interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

/**
 * 外部插件工具桥接接口。
 */
export interface McpPluginToolsBridge {
  getAllDeclaredToolEntries(options?: { includeDisabled?: boolean }): PluginToolSourceEntry[]
  ensurePluginToolReady(pluginPath: string, toolName: string): Promise<unknown>
  executeRegisteredTool(webContents: unknown, toolName: string, input: unknown): Promise<unknown>
}

/**
 * 电源锁屏/休眠监听最小接口，便于在纯 Node 测试中替换 Electron powerMonitor。
 */
export interface McpPowerMonitorLike {
  on(event: 'suspend' | 'lock-screen', listener: () => void): void
  removeListener?(event: 'suspend' | 'lock-screen', listener: () => void): void
  off?(event: 'suspend' | 'lock-screen', listener: () => void): void
}

/**
 * 交互审批回调契约（供 M2 审批协调器接入，M1 未注册时默认 fail-closed 拒绝）。
 */
export type McpApprovalHandler = (params: {
  client: McpClientProfile
  tool: McpToolDescriptor
  args: Record<string, unknown>
  signal: AbortSignal
  safePreview?: string
}) => Promise<{
  outcome: 'approved_once' | 'approved_session' | 'denied' | 'timeout' | 'aborted'
  allowRawSecretOnce?: boolean
}>

/**
 * 复用主进程统一插件启动入口的回调契约。
 */
export type McpPluginLauncher = (options: {
  path: string
  type: 'plugin'
  featureCode?: string
  param?: {
    payload?: unknown
    type: string
    code: string
  }
  name?: string
  cmdType?: string
}) => Promise<{
  success?: boolean
  error?: string
  [key: string]: unknown
}>

/**
 * McpHttpServer 构造依赖。
 */
export interface McpServerDependencies {
  store: McpKeyValueStore
  pluginTools: McpPluginToolsBridge
  getAppVersion?: () => string
  powerMonitor?: McpPowerMonitorLike | null
  now?: () => number
  approvalHandler?: McpApprovalHandler | null
  onStopProtectedTools?: () => void
  onClientRevoked?: (clientId: string) => void
}

/**
 * 用于将协议校验与安全拒绝映射为标准 JSON-RPC error。
 */
class McpProtocolError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown
  ) {
    super(message)
  }
}

/**
 * CAI Desktop MCP Hub 服务端核心实现。
 * 负责本地回环传输加固、多客户端鉴权、策略求值、数据脱敏与调用审计。
 */
export class McpHttpServer {
  private server: Server | null = null
  private readonly protectedCalls = new Map<AbortController, string>()
  private config: McpServerConfig
  private readonly configStore: McpServerConfigStore
  private readonly clientStore: McpClientStore
  private readonly dataGuardStore: McpDataGuardStore
  private readonly policyEngine: McpPolicyEngine
  private readonly rateLimiter: McpRateLimiter
  private readonly auditLogger: McpAuditLogger
  private readonly toolRegistry: McpToolRegistry
  private readonly pluginTools: McpPluginToolsBridge
  private readonly getAppVersion: () => string
  private readonly powerMonitor: McpPowerMonitorLike | null
  private readonly now: () => number
  private approvalHandler: McpApprovalHandler | null
  private approvalCancelHandler: (() => void) | null = null
  private pluginLauncher: McpPluginLauncher | null = null
  private powerListenersAttached = false

  private readonly handleSystemLockOrSuspend = (): void => {
    // 系统锁屏或休眠后立即清空全部临时会话授权并中断在途审批。
    this.policyEngine.clearAllSessionGrants()
    this.approvalCancelHandler?.()
  }

  /**
   * 构造 Desktop MCP Hub 服务实例。
   * @param deps 注入的存储、插件工具桥接及系统监听依赖。
   */
  constructor(private readonly deps: McpServerDependencies) {
    this.now = deps.now ?? (() => Date.now())
    this.configStore = new McpServerConfigStore(deps.store)
    this.clientStore = new McpClientStore(deps.store, this.now)
    this.dataGuardStore = new McpDataGuardStore(deps.store)
    this.policyEngine = new McpPolicyEngine(this.now)
    this.rateLimiter = new McpRateLimiter(this.now)
    this.auditLogger = new McpAuditLogger(deps.store, this.now)
    this.toolRegistry = new McpToolRegistry()
    this.pluginTools = deps.pluginTools
    this.getAppVersion = deps.getAppVersion ?? (() => '0.0.0')
    this.powerMonitor = deps.powerMonitor ?? null
    this.approvalHandler = deps.approvalHandler ?? null
    this.config = this.configStore.load(this.clientStore.hasAnyClient())
  }

  /**
   * 初始化配置与系统锁屏监听，并在启用状态下启动监听服务。
   * @returns 初始化完成后的 Promise。
   */
  public async init(): Promise<void> {
    await this.loadConfig()
    this.attachPowerListeners()
    if (this.config.enabled) {
      this.start()
    }
  }

  /**
   * 从设备库加载并规范化 MCP 服务端配置。
   * @returns 当前服务端配置。
   */
  public async loadConfig(): Promise<McpServerConfig> {
    try {
      this.config = this.configStore.load(this.clientStore.hasAnyClient())
    } catch (error) {
      console.error('[McpServer] 加载配置失败:', error)
    }
    return { ...this.config }
  }

  /**
   * 保存 MCP 服务端配置，并在禁用或开启熔断时清理临时会话授权。
   * @param config 待更新的配置字段。
   * @returns 保存后的完整配置。
   */
  public async saveConfig(config: Partial<McpServerConfig>): Promise<McpServerConfig> {
    this.config = this.configStore.save(config, this.clientStore.hasAnyClient())
    if (!this.config.enabled || this.config.killSwitch) {
      this.policyEngine.clearAllSessionGrants()
      this.approvalCancelHandler?.()
      this.cancelProtectedCalls()
    }
    return { ...this.config }
  }

  /**
   * 获取当前服务端配置；仅在开启旧版共享密钥兼容且缺少密钥时补齐旧密钥。
   * @returns 当前服务端配置副本。
   */
  public getConfig(): McpServerConfig {
    if (this.config.allowLegacyApiKey && !this.config.apiKey) {
      this.config = this.configStore.save(
        { apiKey: this.generateApiKey() },
        this.clientStore.hasAnyClient()
      )
    }
    return { ...this.config }
  }

  /**
   * 生成随机旧版兼容密钥（32 位十六进制字符）。
   * @returns 随机密钥字符串。
   */
  public generateApiKey(): string {
    return generateLegacyMcpApiKey()
  }

  /**
   * 设置全局紧急熔断开关；开启时立即使所有临时会话授权失效。
   * @param enabled 是否开启紧急熔断。
   * @returns 更新后的服务端配置。
   */
  public setKillSwitch(enabled: boolean): McpServerConfig {
    this.config = this.configStore.save({ killSwitch: enabled }, this.clientStore.hasAnyClient())
    if (enabled) {
      this.cancelProtectedCalls()
      this.policyEngine.clearAllSessionGrants()
      this.approvalCancelHandler?.()
    }
    return { ...this.config }
  }

  /**
   * 列出所有客户端公开档案（不含 tokenHash）。
   * @returns 客户端公开信息数组。
   */
  public listClients(): McpClientPublicInfo[] {
    return this.clientStore.listClients()
  }

  /**
   * 创建新客户端并签发一次性明文 Token。
   * @param input 客户端名称与权限预设。
   * @returns 公开档案与一次性明文 Token。
   */
  public createClient(input: McpClientCreateInput): McpClientSecretResult {
    const result = this.clientStore.createClient(input)
    // 创建独立客户端后，自动重新同步配置，确保新系统保持严格模式。
    this.config = this.configStore.load(true)
    return result
  }

  /**
   * 更新指定客户端的配置，并在禁用客户端时清除其临时授权。
   * @param clientId 客户端唯一标识。
   * @param patch 允许更新的字段补丁。
   * @returns 更新后的公开档案，未找到返回 null。
   */
  public updateClient(clientId: string, patch: McpClientUpdatePatch): McpClientPublicInfo | null {
    const updated = this.clientStore.updateClient(clientId, patch)
    if (
      updated &&
      (!updated.enabled || patch.preset !== undefined || patch.toolPolicies !== undefined)
    ) {
      this.policyEngine.clearClientSessionGrants(clientId)
      this.cancelProtectedCalls(clientId)
    }
    if (updated && !updated.enabled) this.deps.onClientRevoked?.(clientId)
    return updated
  }

  /**
   * 轮换指定客户端 Token 并清除其旧临时会话授权。
   * @param clientId 客户端唯一标识。
   * @returns 新公开档案与一次性明文 Token，未找到返回 null。
   */
  public rotateClientToken(clientId: string): McpClientSecretResult | null {
    const rotated = this.clientStore.rotateToken(clientId)
    if (rotated) {
      this.policyEngine.clearClientSessionGrants(clientId)
      this.cancelProtectedCalls(clientId)
    }
    return rotated
  }

  /**
   * 删除并吊销指定客户端档案。
   * @param clientId 客户端唯一标识。
   * @returns 删除成功返回 true。
   */
  public deleteClient(clientId: string): boolean {
    const deleted = this.clientStore.deleteClient(clientId)
    if (deleted) {
      this.policyEngine.clearClientSessionGrants(clientId)
      this.cancelProtectedCalls(clientId)
      this.deps.onClientRevoked?.(clientId)
    }
    return deleted
  }

  /**
   * 读取 Data Guard 防护配置。
   * @returns 当前 Data Guard 配置。
   */
  public getDataGuardConfig(): McpDataGuardConfig {
    return this.dataGuardStore.load()
  }

  /**
   * 保存 Data Guard 防护配置。
   * @param patch 需要更新的字段。
   * @returns 保存后的完整配置。
   */
  public saveDataGuardConfig(patch: Partial<McpDataGuardConfig>): McpDataGuardConfig {
    return this.dataGuardStore.save(patch)
  }

  /**
   * 查询本机脱敏审计日志。
   * @param options 数量上限与客户端过滤条件。
   * @returns 审计记录列表。
   */
  public listAuditLogs(options?: { limit?: number; clientId?: string }): McpAuditRecord[] {
    return this.auditLogger.list(options)
  }

  /**
   * 清空本机审计日志。
   * @returns 无返回值。
   */
  public clearAuditLogs(): void {
    this.auditLogger.clear()
  }

  /**
   * 注册内置桌面 MCP 工具。
   * @param definition 工具定义与处理器。
   * @returns 无返回值。
   */
  public registerBuiltinTool(definition: BuiltinMcpToolDefinition): void {
    this.toolRegistry.registerBuiltinTool(definition)
  }

  /**
   * 注册交互审批处理器（供 M2 审批浮窗模块注入）。
   * @param handler 审批回调或 null。
   * @param onCancel 熔断、锁屏或停服时用于批量取消待审批队列的回调。
   * @returns 无返回值。
   */
  public setApprovalHandler(
    handler: McpApprovalHandler | null,
    onCancel?: (() => void) | null
  ): void {
    this.approvalHandler = handler
    this.approvalCancelHandler = onCancel ?? null
  }

  /**
   * 注入统一插件启动器，供 V2 受控动作工具复用应用内启动链路。
   * @param launcher 负责启动指定插件功能的异步函数。
   * @returns 无返回值。
   */
  public setPluginLauncher(launcher: McpPluginLauncher | null): void {
    this.pluginLauncher = launcher
  }

  /**
   * 调用已注入的插件启动器执行受控启动。
   * @param options 启动参数。
   * @returns 启动结果。
   */
  public async launchPluginCommand(options: Parameters<McpPluginLauncher>[0]): Promise<{
    success?: boolean
    error?: string
    [key: string]: unknown
  }> {
    if (!this.pluginLauncher) {
      return { success: false, error: '插件启动器尚未就绪' }
    }
    return await this.pluginLauncher(options)
  }

  /**
   * 获取指定客户端配置的浏览器域名白名单。
   * @param clientId 客户端唯一标识。
   * @returns 域名白名单数组。
   */
  public getClientDomainAllowlist(clientId: string): string[] {
    return this.clientStore.getClientById(clientId)?.domainAllowlist ?? []
  }

  /**
   * 汇总所有内置与插件工具描述符，兼容管理页面工具总览。
   * @returns 工具描述符列表。
   */
  public listAllTools(): McpToolDescriptor[] {
    return this.toolRegistry.listAllTools(this.pluginTools.getAllDeclaredToolEntries())
  }

  /**
   * 同步启动 MCP HTTP 服务（默认绑定 127.0.0.1，支持测试通过 portOverride 绑定端口 0）。
   * @param portOverride 可选覆盖端口（仅用于测试分配随机端口）。
   * @returns 成功创建并发起监听返回 true。
   */
  public start(portOverride?: number): boolean {
    if (this.server) {
      this.stop()
    }

    const listenPort = portOverride !== undefined ? portOverride : this.config.port

    try {
      this.server = createServer((req, res) => {
        void this.handleRequest(req, res)
      })

      this.server.on('error', (error: NodeJS.ErrnoException) => {
        console.error('[McpServer] 服务器错误:', error)
        if (error.code === 'EADDRINUSE') {
          console.error(`[McpServer] 端口 ${listenPort} 已被占用`)
        }
        this.server = null
      })

      this.server.listen(listenPort, this.config.bindHost, () => {
        console.log(
          `[McpServer] 服务已启动: http://${this.config.bindHost}:${this.getListeningPort()}/mcp`
        )
      })

      return true
    } catch (error) {
      console.error('[McpServer] 启动失败:', error)
      this.server = null
      return false
    }
  }

  /**
   * 异步启动服务并等待 TCP 监听就绪，返回实际绑定端口号。
   * @param portOverride 可选覆盖端口（传入 0 可分配系统临时端口）。
   * @returns 实际监听端口号。
   * @throws 启动或绑定失败时抛出错误。
   */
  public async startAndWait(portOverride?: number): Promise<number> {
    if (this.server) {
      this.stop()
    }

    const listenPort = portOverride !== undefined ? portOverride : this.config.port

    return await new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res)
      })

      const onError = (error: Error): void => {
        this.server = null
        reject(error)
      }

      server.once('error', onError)
      server.listen(listenPort, this.config.bindHost, () => {
        server.removeListener('error', onError)
        server.on('error', (error) => {
          console.error('[McpServer] 服务器错误:', error)
        })
        this.server = server
        resolve(this.getListeningPort())
      })
    })
  }

  /**
   * 停止 MCP HTTP 服务并清理系统监听与会话授权。
   * @returns 无返回值。
   */
  public stop(): void {
    this.cancelProtectedCalls()
    this.policyEngine.clearAllSessionGrants()
    this.approvalCancelHandler?.()
    this.rateLimiter.reset()
    this.detachPowerListeners()
    if (this.server) {
      this.server.close(() => {
        console.log('[McpServer] 服务已停止')
      })
      this.server = null
    }
  }

  /**
   * 返回服务当前是否处于监听状态。
   * @returns 监听中返回 true。
   */
  public isRunning(): boolean {
    return this.server !== null && this.server.listening
  }

  /**
   * 返回当前实际绑定的监听端口。
   * @returns 实际绑定端口或配置端口。
   */
  public getListeningPort(): number {
    const address = this.server?.address()
    if (address && typeof address === 'object') {
      return (address as AddressInfo).port
    }
    return this.config.port
  }

  /**
   * 挂载系统锁屏与休眠监听，确保离席后自动回收会话临时授权。
   * @returns 无返回值。
   */
  private attachPowerListeners(): void {
    if (this.powerListenersAttached || !this.powerMonitor) return
    this.powerMonitor.on('lock-screen', this.handleSystemLockOrSuspend)
    this.powerMonitor.on('suspend', this.handleSystemLockOrSuspend)
    this.powerListenersAttached = true
  }

  /**
   * 卸载系统锁屏与休眠监听。
   * @returns 无返回值。
   */
  private detachPowerListeners(): void {
    if (!this.powerListenersAttached || !this.powerMonitor) return
    if (this.powerMonitor.removeListener) {
      this.powerMonitor.removeListener('lock-screen', this.handleSystemLockOrSuspend)
      this.powerMonitor.removeListener('suspend', this.handleSystemLockOrSuspend)
    } else if (this.powerMonitor.off) {
      this.powerMonitor.off('lock-screen', this.handleSystemLockOrSuspend)
      this.powerMonitor.off('suspend', this.handleSystemLockOrSuspend)
    }
    this.powerListenersAttached = false
  }

  /**
   * 发送 JSON 响应（不再输出任何通配 CORS 头）。
   * @param res HTTP 响应对象。
   * @param statusCode HTTP 状态码。
   * @param body 响应 JSON 载荷。
   * @returns 无返回值。
   */
  private sendRawJson(res: ServerResponse, statusCode: number, body: unknown): void {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    })
    res.end(JSON.stringify(body))
  }

  /**
   * 发送 204 无内容响应，禁止暴露浏览器跨域放行头。
   * @param res HTTP 响应对象。
   * @returns 无返回值。
   */
  private sendNoContent(res: ServerResponse): void {
    res.writeHead(204, {
      Allow: 'GET, POST, OPTIONS',
      'Cache-Control': 'no-store'
    })
    res.end()
  }

  /**
   * 校验 Origin 与 Host 请求头，阻断浏览器跨站探测及 DNS Rebinding 攻击。
   * @param req HTTP 请求对象。
   * @param res HTTP 响应对象。
   * @returns 校验通过返回 true，被拦截返回 false。
   */
  private enforceTransportGuards(req: IncomingMessage, res: ServerResponse): boolean {
    const originHeader = req.headers['origin']
    if (
      (typeof originHeader === 'string' && originHeader.trim().length > 0) ||
      (Array.isArray(originHeader) && originHeader.length > 0)
    ) {
      this.sendMcpError(res, null, -32001, 'Forbidden Origin', undefined, 403)
      return false
    }

    if (!this.config.allowLan) {
      const hostHeader = typeof req.headers['host'] === 'string' ? req.headers['host'].trim() : ''
      if (!hostHeader || !LOOPBACK_HOST_RE.test(hostHeader)) {
        this.sendMcpError(res, null, -32001, 'Forbidden Host', undefined, 403)
        return false
      }
    }

    return true
  }

  /**
   * 对请求进行 Bearer Token 鉴权，必要时在兼容开关开启时回退检查旧版共享密钥。
   * @param req HTTP 请求对象。
   * @param requestUrl 已解析的请求 URL。
   * @returns 通过鉴权的客户端档案；未通过返回 null。
   */
  private authenticateRequest(req: IncomingMessage, requestUrl: URL): McpClientProfile | null {
    const authHeader = req.headers['authorization']
    const bearerToken =
      typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : null

    const client = this.clientStore.authenticateBearerToken(bearerToken)
    if (client) {
      return client
    }

    if (this.config.allowLegacyApiKey && this.config.apiKey) {
      const queryToken = requestUrl.searchParams.get('key')?.trim() || null
      const legacyCandidate = bearerToken || queryToken || ''
      if (constantTimeEqual(legacyCandidate, this.config.apiKey)) {
        return {
          clientId: 'legacy-shared',
          displayName: '旧版共享密钥',
          tokenHash: '',
          tokenPrefix: 'legacy',
          preset: 'developer',
          enabled: true,
          toolPolicies: {},
          pluginPolicies: {},
          domainAllowlist: [],
          createdAt: 0
        }
      }
    }

    return null
  }

  /**
   * 处理所有进入 MCP 服务的 HTTP 请求。
   * @param req HTTP 请求对象。
   * @param res HTTP 响应对象。
   * @returns 请求处理完成的 Promise。
   */
  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.enforceTransportGuards(req, res)) {
      return
    }

    if (req.method === 'OPTIONS') {
      this.sendNoContent(res)
      return
    }

    const requestUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = requestUrl.pathname

    if (req.method === 'GET' && pathname === '/mcp') {
      this.sendRawJson(res, 200, {
        name: 'CAI MCP',
        protocolVersion: MCP_PROTOCOL_VERSION,
        message: 'Use POST /mcp with JSON-RPC 2.0'
      })
      return
    }

    if (req.method !== 'POST' || pathname !== '/mcp') {
      this.sendMcpError(res, null, -32601, 'Method not found')
      return
    }

    const client = this.authenticateRequest(req, requestUrl)
    if (!client) {
      this.sendMcpError(res, null, -32001, 'API 密钥无效')
      return
    }

    if (!client.enabled) {
      this.sendMcpError(res, null, -32003, '该 MCP 客户端已被禁用')
      return
    }

    const abortController = new AbortController()
    const onResponseClose = (): void => {
      if (!res.writableFinished) {
        abortController.abort()
      }
    }
    res.on('close', onResponseClose)

    try {
      const body = await this.readBody(req)
      await this.handleMcpRequest(res, body, client, abortController.signal)
    } catch (error) {
      console.error('[McpServer] 请求处理失败:', error)
      this.sendMcpError(
        res,
        null,
        -32603,
        error instanceof Error ? error.message : 'Internal error'
      )
    } finally {
      res.removeListener('close', onResponseClose)
    }
  }

  /**
   * 读取并解析 HTTP JSON 请求体，限制最大 1 MiB 载荷。
   * @param req HTTP 请求对象。
   * @returns 解析后的 JSON 对象。
   * @throws 请求体过大或非合法 JSON 对象时抛出错误。
   */
  private readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0

      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BODY_SIZE_BYTES) {
          reject(new Error('请求体过大'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })

      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8')
        if (!raw) {
          resolve({})
          return
        }
        try {
          const parsed = JSON.parse(raw)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            reject(new Error('请求体必须为 JSON 对象'))
            return
          }
          resolve(parsed as Record<string, unknown>)
        } catch {
          reject(new Error('无效的 JSON 格式'))
        }
      })

      req.on('error', reject)
    })
  }

  /**
   * 校验 JSON-RPC 基础结构并调度路由。
   * @param res HTTP 响应对象。
   * @param body 解析后的 JSON 请求体。
   * @param client 已通过认证的客户端档案。
   * @param signal 请求级取消信号。
   * @returns 处理完成的 Promise。
   */
  private async handleMcpRequest(
    res: ServerResponse,
    body: Record<string, unknown>,
    client: McpClientProfile,
    signal: AbortSignal
  ): Promise<void> {
    const request = body as JsonRpcRequest
    const id = request.id ?? null

    try {
      // 只接受标准 JSON-RPC 2.0 对象，避免把非协议请求混入路由层。
      if (request.jsonrpc !== '2.0' || typeof request.method !== 'string' || !request.method) {
        this.sendMcpError(res, id, -32600, 'Invalid Request')
        return
      }

      const result = await this.routeMcpRequest(request, client, signal)
      if (request.id === undefined) {
        this.sendNoContent(res)
        return
      }
      this.sendMcpResult(res, id, result)
    } catch (error: unknown) {
      if (error instanceof McpProtocolError) {
        this.sendMcpError(res, id, error.code, error.message, error.data)
        return
      }
      this.sendMcpError(res, id, -32603, error instanceof Error ? error.message : 'Internal error')
    }
  }

  /**
   * 按 MCP 方法名分发处理逻辑。
   * @param request JSON-RPC 请求。
   * @param client 当前调用客户端。
   * @param signal 请求级取消信号。
   * @returns JSON-RPC result 字段内容。
   * @throws 遇到未知方法、熔断或限频时抛出 McpProtocolError。
   */
  private async routeMcpRequest(
    request: JsonRpcRequest,
    client: McpClientProfile,
    signal: AbortSignal
  ): Promise<unknown> {
    switch (request.method) {
      case 'initialize':
        return {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: 'cai-tools-mcp',
            version: this.getAppVersion()
          }
        }
      case 'notifications/initialized':
      case 'ping':
        return {}
      case 'tools/list': {
        if (this.config.killSwitch) {
          throw new McpProtocolError(-32003, 'MCP 服务已启用紧急熔断')
        }
        const visibleTools = this.listAllTools().filter(
          (tool) =>
            this.policyEngine.isToolVisible(client, tool) &&
            (this.toolRegistry.getBuiltinTool(tool.mcpName)?.isVisible?.(client.clientId) ?? true)
        )
        return {
          tools: visibleTools.map((tool) => ({
            name: tool.mcpName,
            title:
              tool.source === 'builtin'
                ? `CAI / ${tool.mcpName}`
                : `${tool.pluginName} / ${tool.toolName}`,
            description: tool.description,
            inputSchema: tool.inputSchema,
            ...(tool.annotations ? { annotations: tool.annotations } : {})
          }))
        }
      }
      case 'tools/call':
        return await this.handleToolCall(request.params, client, signal)
      default:
        throw new McpProtocolError(-32601, `Method not found: ${request.method}`)
    }
  }

  /**
   * 执行 `tools/call`：依次执行熔断检查、限频、工具查找、策略判决、审批、执行、数据脱敏与审计记录。
   * @param params MCP tools/call 参数。
   * @param client 当前调用客户端。
   * @param signal 请求级取消信号。
   * @returns 符合 MCP 规范的结果对象。
   * @throws 缺少工具名、工具不存在、熔断或限频时抛出 McpProtocolError。
   */
  private async handleToolCall(
    params: Record<string, unknown> | undefined,
    client: McpClientProfile,
    signal: AbortSignal
  ): Promise<unknown> {
    const startTime = this.now()
    const toolName = typeof params?.name === 'string' ? params.name : ''
    if (!toolName) {
      throw new McpProtocolError(-32602, 'tools/call 缺少 name 参数')
    }

    const args =
      params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {}
    const pluginEntries = this.pluginTools.getAllDeclaredToolEntries({ includeDisabled: false })
    const tool = this.toolRegistry.findTool(toolName, pluginEntries)
    const prepare = this.toolRegistry.getBuiltinTool(toolName)?.prepare
    // 受保护工具在预检成功前使用固定摘要，连限流或熔断也不扫描原参数。
    let argSummary = prepare ? '数据库工具调用' : summarizeArgs(args)
    /**
     * 记录本次调用的最终结论及实际交付信息。
     * @param decision 审计结论。
     * @param redacted 是否发生脱敏。
     * @param rowCount 实际交付查询行数。
     * @returns 无返回值。
     */
    const audit = (decision: McpAuditDecision, redacted = false, rowCount?: number): void => {
      this.auditLogger.record({
        clientId: client.clientId,
        clientDisplayName: client.displayName,
        toolName,
        riskLevel: tool?.riskLevel ?? 'R2',
        decision,
        argSummary,
        redacted,
        rowCount,
        durationMs: this.now() - startTime
      })
    }

    if (this.config.killSwitch) {
      audit('kill_switch')
      throw new McpProtocolError(-32003, 'MCP 服务已启用紧急熔断')
    }

    const dataGuardConfig = this.dataGuardStore.load()
    const rate = this.rateLimiter.consume(client.clientId, dataGuardConfig.rateLimitPerMinute)
    if (!rate.allowed) {
      audit('rate_limited')
      throw new McpProtocolError(-32004, '请求频率超出限制', { retryAfterMs: rate.retryAfterMs })
    }

    if (!tool || !tool.enabled) {
      throw new McpProtocolError(-32602, `未找到工具: ${toolName}`)
    }

    if (!this.policyEngine.isToolVisible(client, tool)) {
      audit('denied')
      return this.buildToolErrorResult(`Permission denied for tool "${toolName}"`)
    }

    const controller = prepare ? new AbortController() : undefined
    if (controller) this.protectedCalls.set(controller, client.clientId)
    const callSignal = controller ? AbortSignal.any([controller.signal, signal]) : signal

    try {
      // 预检先于审批，审批阶段只接收由工具从已授权对象生成的摘要。
      const prepared = prepare?.(args, {
        clientId: client.clientId,
        clientDisplayName: client.displayName,
        signal: callSignal
      })
      if (prepared) argSummary = prepared.summary
      const sessionToolName = prepared ? `${toolName}:${prepared.sessionScope}` : toolName
      const decision = this.policyEngine.resolveEffectiveDecision(client, tool)
      const evaluation = this.policyEngine.evaluateCall({
        killSwitch: this.config.killSwitch,
        client,
        tool,
        sessionToolName
      })
      let auditDecision: McpAuditDecision = evaluation.viaSessionGrant
        ? 'approved_session'
        : 'allow'
      let allowRawSecretOnce = false
      let grantSession = false

      if (evaluation.verdict === 'ask') {
        if (!this.approvalHandler) {
          audit('denied')
          return this.buildToolErrorResult(
            `Tool "${toolName}" requires interactive approval (denied fail-closed)`
          )
        }

        const resolution = await this.approvalHandler({
          client,
          tool,
          args: prepared ? {} : args,
          signal: callSignal,
          safePreview: prepared?.summary
        })
        if (
          resolution.outcome === 'denied' ||
          resolution.outcome === 'timeout' ||
          resolution.outcome === 'aborted'
        ) {
          audit(resolution.outcome)
          return this.buildToolErrorResult(
            `Tool "${toolName}" execution blocked (${resolution.outcome})`
          )
        }

        auditDecision = resolution.outcome
        allowRawSecretOnce = !tool.disallowRawSecretOnce && resolution.allowRawSecretOnce === true
        grantSession = resolution.outcome === 'approved_session'
      }

      if (prepared) {
        /**
         * 复核全局客户端权限及数据源规则，防止审批期间或执行期间的吊销。
         * @returns 无返回值。
         * @throws 客户端、服务或数据源权限过期时抛出异常。
         */
        const validate = (): void => {
          const current = this.clientStore.getClientById(client.clientId)
          if (
            callSignal.aborted ||
            this.config.killSwitch ||
            !current?.enabled ||
            current.tokenHash !== client.tokenHash ||
            this.policyEngine.resolveEffectiveDecision(current, tool) !== decision
          ) {
            throw new Error('Protected tool access expired')
          }
          prepared.validate()
        }
        validate()
        const result = await prepared.execute(callSignal, dataGuardConfig.maxTextResponseBytes)
        validate()
        if (grantSession)
          this.policyEngine.grantSession(client.clientId, sessionToolName, tool.riskLevel)
        // 数据库工具已经按最终响应结构脱敏和控制预算。
        const response = this.formatToolSuccessResult(result.value)
        audit('isError' in response ? 'failed' : auditDecision, result.redacted, result.rowCount)
        return response
      }

      if (grantSession) this.policyEngine.grantSession(client.clientId, toolName, tool.riskLevel)
      const rawResult = await this.executeTool(tool, args, client, signal)
      const effectiveGuardConfig = allowRawSecretOnce
        ? { ...dataGuardConfig, redactSecrets: false }
        : dataGuardConfig
      const sanitized = sanitizeToolOutput(rawResult, effectiveGuardConfig)
      const response = this.formatToolSuccessResult(sanitized.value)
      const failed =
        rawResult &&
        typeof rawResult === 'object' &&
        'isError' in rawResult &&
        rawResult.isError === true
      audit(failed ? 'failed' : auditDecision, sanitized.redacted)
      return response
    } catch (error) {
      // 在工具边界收敛异常，避免进入外层 HTTP 请求的原始异常日志。
      audit(callSignal.aborted ? 'aborted' : 'failed')
      const message =
        prepare && error instanceof DbSqlGuardError
          ? `${error.errorCode}: ${error.safeReason}`
          : 'Tool execution failed'
      return this.buildToolErrorResult(message)
    } finally {
      if (controller) this.protectedCalls.delete(controller)
    }
  }

  /**
   * 取消客户端或整个服务当前的受保护调用。
   * @param clientId 可选的客户端 ID。
   * @returns 无返回值。
   */
  private cancelProtectedCalls(clientId?: string): void {
    for (const [controller, owner] of this.protectedCalls) {
      if (clientId === undefined || clientId === owner) controller.abort()
    }
    if (clientId === undefined) this.deps.onStopProtectedTools?.()
  }

  /**
   * 按工具来源分派执行内置处理器或第三方插件工具。
   * @param tool 工具描述符。
   * @param args 调用参数。
   * @param client 当前调用客户端。
   * @param signal 请求级取消信号。
   * @returns 原始工具返回结果。
   * @throws 工具未就绪或执行异常时抛出错误。
   */
  private async executeTool(
    tool: McpToolDescriptor,
    args: Record<string, unknown>,
    client: McpClientProfile,
    signal: AbortSignal
  ): Promise<unknown> {
    if (tool.source === 'builtin') {
      const builtin = this.toolRegistry.getBuiltinTool(tool.mcpName)
      if (!builtin?.handler) {
        throw new McpProtocolError(-32602, `内置工具未注册: ${tool.mcpName}`)
      }
      return await builtin.handler(args, {
        clientId: client.clientId,
        clientDisplayName: client.displayName,
        signal
      })
    }

    if (!tool.pluginPath) {
      throw new McpProtocolError(-32000, `插件 "${tool.mcpName}" 缺少路径`)
    }

    const webContents = await this.pluginTools.ensurePluginToolReady(tool.pluginPath, tool.toolName)
    if (!webContents) {
      throw new McpProtocolError(-32000, `插件 "${tool.pluginName || tool.mcpName}" 未能就绪`)
    }

    return await this.pluginTools.executeRegisteredTool(webContents, tool.toolName, args)
  }

  /**
   * 构造符合 MCP 规范的工具级错误响应（isError: true）。
   * @param message 错误说明。
   * @returns MCP 工具错误响应对象。
   */
  private buildToolErrorResult(message: string): {
    content: Array<{ type: 'text'; text: string }>
    isError: true
  } {
    return {
      content: [{ type: 'text', text: message }],
      isError: true
    }
  }

  /**
   * 将工具结果包装为 MCP 标准多模态内容与结构化内容格式。
   * @param result 已脱敏处理的工具返回值。
   * @returns MCP tools/call 成功结果。
   */
  private formatToolSuccessResult(result: unknown): Record<string, unknown> {
    if (
      result &&
      typeof result === 'object' &&
      Array.isArray((result as { content?: unknown }).content)
    ) {
      const typed = result as { content: unknown[]; isError?: unknown }
      return {
        content: typed.content,
        ...(typed.isError === true ? { isError: true } : {})
      }
    }

    return {
      content: [
        {
          type: 'text',
          text: this.stringifyToolResult(result)
        }
      ],
      ...(result !== undefined ? { structuredContent: result } : {})
    }
  }

  /**
   * 将任意工具返回值转为文本形式。
   * @param result 返回值。
   * @returns 文本表示。
   */
  private stringifyToolResult(result: unknown): string {
    if (typeof result === 'string') return result
    if (result === undefined) return ''
    return JSON.stringify(result)
  }

  /**
   * 发送 JSON-RPC 成功响应。
   * @param res HTTP 响应对象。
   * @param id JSON-RPC 请求 ID。
   * @param result 结果对象。
   * @returns 无返回值。
   */
  private sendMcpResult(res: ServerResponse, id: string | number | null, result: unknown): void {
    const response: JsonRpcResponse = {
      jsonrpc: '2.0',
      id,
      result
    }
    this.sendRawJson(res, 200, response)
  }

  /**
   * 发送 JSON-RPC 错误响应。
   * @param res HTTP 响应对象。
   * @param id JSON-RPC 请求 ID。
   * @param code 错误码。
   * @param message 错误描述。
   * @param data 可选附加信息。
   * @param statusCode HTTP 状态码（默认 200）。
   * @returns 无返回值。
   */
  private sendMcpError(
    res: ServerResponse,
    id: string | number | null,
    code: number,
    message: string,
    data?: unknown,
    statusCode = 200
  ): void {
    const response: JsonRpcResponse = {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {})
      }
    }
    this.sendRawJson(res, statusCode, response)
  }
}
