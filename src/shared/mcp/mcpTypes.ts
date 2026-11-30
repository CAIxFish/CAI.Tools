/**
 * MCP 工具风险等级。
 * - R0: 确定性本地计算（无状态、无外网）
 * - R1: 敏感桌面上下文只读
 * - R2: 受控写入、交互采集或白名单外部访问
 * - R3: 高危桌面交互（严禁设置为永久自动放行）
 */
export type McpRiskLevel = 'R0' | 'R1' | 'R2' | 'R3'

/**
 * 权限策略决策类型。
 */
export type McpPermissionDecision = 'allow' | 'ask' | 'ask_once' | 'deny'

/**
 * 客户端权限预设模板。
 */
export type McpClientPreset = 'observer' | 'developer' | 'custom'

/**
 * MCP 工具来源分类。
 */
export type McpToolSource = 'builtin' | 'plugin'

/**
 * MCP 协议 2025-06-18 标准工具注解。
 */
export interface McpToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

/**
 * MCP 服务持久化配置。
 */
export interface McpServerConfig {
  enabled: boolean
  port: number
  apiKey: string
  bindHost: '127.0.0.1' | '0.0.0.0'
  allowLan: boolean
  killSwitch: boolean
  allowLegacyApiKey: boolean
}

/**
 * MCP 调用方身份档案（持久化于设备库）。
 */
export interface McpClientProfile {
  clientId: string
  displayName: string
  tokenHash: string
  tokenPrefix: string
  preset: McpClientPreset
  enabled: boolean
  toolPolicies: Record<string, McpPermissionDecision>
  pluginPolicies: Record<string, McpPermissionDecision>
  domainAllowlist: string[]
  createdAt: number
  lastSeenAt?: number
}

/**
 * 暴露给设置界面的客户端公开信息（不含 tokenHash）。
 */
export type McpClientPublicInfo = Omit<McpClientProfile, 'tokenHash'>

/**
 * 创建 MCP 客户端的请求参数。
 */
export interface McpClientCreateInput {
  displayName: string
  preset?: McpClientPreset
}

/**
 * 更新 MCP 客户端配置的补丁参数。
 */
export type McpClientUpdatePatch = Partial<
  Pick<
    McpClientProfile,
    'displayName' | 'preset' | 'enabled' | 'toolPolicies' | 'pluginPolicies' | 'domainAllowlist'
  >
>

/**
 * 创建或轮换 Token 后返回的一次性明文结果。
 */
export interface McpClientSecretResult {
  client: McpClientPublicInfo
  plainToken: string
}

/**
 * Data Guard 数据守卫配置。
 */
export interface McpDataGuardConfig {
  redactSecrets: boolean
  privacyAppBlacklist: string[]
  allowFavoriteClipboardSearch: boolean
  maxTextResponseBytes: number
  rateLimitPerMinute: number
  browserDomainAllowlist: string[]
}

/**
 * 审计记录决策结果。
 */
export type McpAuditDecision =
  | 'allow'
  | 'approved_once'
  | 'approved_session'
  | 'denied'
  | 'timeout'
  | 'aborted'
  | 'rate_limited'
  | 'kill_switch'
  | 'failed'

/**
 * MCP 调用审计日志记录（仅保存脱敏后的摘要）。
 */
export interface McpAuditRecord {
  id: string
  timestamp: number
  clientId: string
  clientDisplayName: string
  toolName: string
  riskLevel: McpRiskLevel
  decision: McpAuditDecision
  redacted: boolean
  durationMs: number
  argSummary: string
  rowCount?: number
}

/**
 * 供管理界面与 MCP 路由统一消费的工具描述符。
 */
export interface McpToolDescriptor {
  mcpName: string
  source: McpToolSource
  toolName: string
  pluginName?: string
  pluginPath?: string
  pluginLogo?: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: McpToolAnnotations
  riskLevel: McpRiskLevel
  enabled: boolean
  defaultDisabled?: boolean
  disallowLegacyShared?: boolean
  disallowRawSecretOnce?: boolean
}

/**
 * 交互式审批结果枚举。
 */
export type McpApprovalOutcome =
  | 'approved_once'
  | 'approved_session'
  | 'denied'
  | 'timeout'
  | 'aborted'

/**
 * 呈现给桌面审批浮窗的脱敏请求载荷。
 */
export interface McpApprovalRequest {
  requestId: string
  clientId: string
  clientDisplayName: string
  toolName: string
  riskLevel: McpRiskLevel
  humanSummary: string
  sanitizedArgsPreview: string
  warnings: string[]
  allowSessionGrant: boolean
  disallowRawSecretOnce?: boolean
  createdAt: number
  expiresAt: number
}

/**
 * 审批浮窗提交或超时后返回的决策结构。
 */
export interface McpApprovalResolution {
  requestId: string
  outcome: McpApprovalOutcome
  allowRawSecretOnce?: boolean
}

/**
 * 当前排队审批浮窗队列快照。
 */
export interface McpApprovalQueueSnapshot {
  current: McpApprovalRequest | null
  pendingCount: number
}

/**
 * 面向桌面伙伴状态联动与通知的轻量只读事件。
 */
export interface McpCompanionCueEvent {
  type: 'approval-pending' | 'approval-resolved' | 'tool-notify'
  title: string
  message: string
  requestId?: string
  clientDisplayName?: string
  toolName?: string
}

/**
 * 支持一键接入向导的本机 AI 客户端标识。
 */
export type McpOnboardingAgentId = 'antigravity' | 'codex' | 'trae' | 'qoder'

/**
 * 探测到的本机 AI 客户端与 MCP 配置状态。
 */
export interface McpOnboardingAgentInfo {
  agentId: McpOnboardingAgentId
  displayName: string
  installed: boolean
  configPath: string
  configFormat: 'json' | 'toml'
  configured: boolean
  supportsAutoApply: boolean
  hasBackup: boolean
}

/**
 * 接入配置预览与并发冲突校验载荷。
 */
export interface McpOnboardingPreview {
  agentId: McpOnboardingAgentId
  configPath: string
  expectedHash: string | null
  httpSnippet: string
  stdioSnippet: string
  mergedConfigPreview: string
  supportsAutoApply: boolean
}

/**
 * MCP 连通性自检探测结果。
 */
export interface McpOnboardingProbeResult {
  ok: boolean
  latencyMs: number
  toolCount: number
  protocolVersion?: string
  error?: string
}
