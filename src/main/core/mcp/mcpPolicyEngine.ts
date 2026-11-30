import type {
  McpClientPreset,
  McpClientProfile,
  McpPermissionDecision,
  McpRiskLevel,
  McpToolDescriptor
} from '../../../shared/mcp/mcpTypes'

export const SESSION_GRANT_TTL_MS = 15 * 60 * 1000
const RATE_LIMIT_WINDOW_MS = 60 * 1000

const PRESET_RISK_DEFAULTS: Record<McpClientPreset, Record<McpRiskLevel, McpPermissionDecision>> = {
  observer: {
    R0: 'allow',
    R1: 'ask_once',
    R2: 'deny',
    R3: 'deny'
  },
  developer: {
    R0: 'allow',
    R1: 'allow',
    R2: 'ask',
    R3: 'ask'
  },
  custom: {
    R0: 'allow',
    R1: 'ask_once',
    R2: 'deny',
    R3: 'deny'
  }
}

/**
 * 单次工具调用策略求值结果。
 */
export interface McpPolicyEvaluation {
  verdict: 'allow' | 'ask' | 'deny' | 'kill_switch'
  decision: McpPermissionDecision
  viaSessionGrant: boolean
}

/**
 * 强制执行风险不变量：R3 高危工具严禁配置为永久允许或会话免审。
 * @param riskLevel 工具风险等级。
 * @param decision 期望策略值。
 * @returns 收敛后的安全策略值。
 */
export function coerceDecisionForRisk(
  riskLevel: McpRiskLevel,
  decision: McpPermissionDecision
): McpPermissionDecision {
  if (riskLevel === 'R3' && (decision === 'allow' || decision === 'ask_once')) {
    return 'ask'
  }
  return decision
}

/**
 * MCP 权限策略求值器与会话级临时授权管理器。
 */
export class McpPolicyEngine {
  private readonly sessionGrants = new Map<string, number>()

  /**
   * 构造策略引擎。
   * @param now 可注入的时间戳函数（便于确定性测试）。
   */
  constructor(private readonly now: () => number = () => Date.now()) {}

  /**
   * 计算某客户端对指定工具的有效策略（含 R3 强制收窄）。
   * 优先级：单工具显式策略 > 插件级策略 > 客户端预设默认策略。
   * @param client 客户端档案。
   * @param tool 工具描述符。
   * @returns 生效的权限决策。
   */
  public resolveEffectiveDecision(
    client: McpClientProfile,
    tool: McpToolDescriptor
  ): McpPermissionDecision {
    if (tool.disallowLegacyShared && client.clientId === 'legacy-shared') return 'deny'
    const toolOverride = client.toolPolicies?.[tool.mcpName]
    if (toolOverride) {
      return coerceDecisionForRisk(tool.riskLevel, toolOverride)
    }
    if (tool.defaultDisabled) return 'deny'

    if (tool.source === 'plugin') {
      const pluginKey = tool.pluginPath || tool.pluginName
      const pluginOverride = pluginKey ? client.pluginPolicies?.[pluginKey] : undefined
      if (pluginOverride) {
        return coerceDecisionForRisk(tool.riskLevel, pluginOverride)
      }
    }

    const presetTable = PRESET_RISK_DEFAULTS[client.preset] ?? PRESET_RISK_DEFAULTS.observer
    return coerceDecisionForRisk(tool.riskLevel, presetTable[tool.riskLevel])
  }

  /**
   * 判断指定工具是否应在客户端的 `tools/list` 响应中可见。
   * @param client 客户端档案。
   * @param tool 工具描述符。
   * @returns 非 deny 且全局启用时返回 true。
   */
  public isToolVisible(client: McpClientProfile, tool: McpToolDescriptor): boolean {
    if (!client.enabled || !tool.enabled) return false
    return this.resolveEffectiveDecision(client, tool) !== 'deny'
  }

  /**
   * 对单次工具调用进行完整策略求值。
   * @param params 求值上下文（全局熔断状态、客户端档案、工具描述符）。
   * @returns 本次调用最终判决。
   */
  public evaluateCall(params: {
    killSwitch: boolean
    client: McpClientProfile
    tool: McpToolDescriptor
    sessionToolName?: string
  }): McpPolicyEvaluation {
    const { killSwitch, client, tool } = params
    if (killSwitch) {
      return { verdict: 'kill_switch', decision: 'deny', viaSessionGrant: false }
    }
    if (!client.enabled || !tool.enabled) {
      return { verdict: 'deny', decision: 'deny', viaSessionGrant: false }
    }

    const decision = this.resolveEffectiveDecision(client, tool)
    if (decision === 'deny') {
      return { verdict: 'deny', decision, viaSessionGrant: false }
    }
    if (decision === 'allow') {
      return { verdict: 'allow', decision, viaSessionGrant: false }
    }
    if (
      decision === 'ask_once' &&
      this.hasValidSessionGrant(client.clientId, params.sessionToolName ?? tool.mcpName)
    ) {
      return { verdict: 'allow', decision, viaSessionGrant: true }
    }

    return { verdict: 'ask', decision, viaSessionGrant: false }
  }

  /**
   * 为指定客户端的某工具授予一次 15 分钟内存态临时放行（R3 工具不可授予）。
   * @param clientId 客户端唯一标识。
   * @param toolName MCP 工具名。
   * @param riskLevel 工具风险等级。
   * @returns 成功授予返回 true，R3 工具拒绝授予返回 false。
   */
  public grantSession(clientId: string, toolName: string, riskLevel: McpRiskLevel): boolean {
    // 防御式校验：即使调用方误传 R3，也绝不缓存会话级放行。
    if (riskLevel === 'R3') return false
    for (const [key, expiresAt] of this.sessionGrants) {
      if (expiresAt <= this.now()) this.sessionGrants.delete(key)
    }
    this.sessionGrants.set(
      this.buildGrantKey(clientId, toolName),
      this.now() + SESSION_GRANT_TTL_MS
    )
    return true
  }

  /**
   * 检查是否存在未过期的会话级放行记录，过期记录会顺带清理。
   * @param clientId 客户端唯一标识。
   * @param toolName MCP 工具名。
   * @returns 存在有效授权返回 true。
   */
  public hasValidSessionGrant(clientId: string, toolName: string): boolean {
    const key = this.buildGrantKey(clientId, toolName)
    const expiresAt = this.sessionGrants.get(key)
    if (expiresAt === undefined) return false
    if (this.now() >= expiresAt) {
      this.sessionGrants.delete(key)
      return false
    }
    return true
  }

  /**
   * 立即清空所有客户端的临时会话授权（锁屏、休眠、熔断或退出时调用）。
   * @returns 无返回值。
   */
  public clearAllSessionGrants(): void {
    this.sessionGrants.clear()
  }

  /**
   * 清理指定客户端的临时会话授权（禁用或删除客户端时调用）。
   * @param clientId 客户端唯一标识。
   * @returns 无返回值。
   */
  public clearClientSessionGrants(clientId: string): void {
    const prefix = `${clientId}:`
    for (const key of this.sessionGrants.keys()) {
      if (key.startsWith(prefix)) {
        this.sessionGrants.delete(key)
      }
    }
  }

  /**
   * 构造会话授权映射键。
   * @param clientId 客户端唯一标识。
   * @param toolName MCP 工具名。
   * @returns 组合键。
   */
  private buildGrantKey(clientId: string, toolName: string): string {
    return `${clientId}:${toolName}`
  }
}

/**
 * 基于 60 秒滑动窗口的每客户端调用限频器。
 */
export class McpRateLimiter {
  private readonly buckets = new Map<string, number[]>()

  /**
   * 构造限频器。
   * @param now 可注入的时间戳函数（便于测试）。
   */
  constructor(private readonly now: () => number = () => Date.now()) {}

  /**
   * 消费一次调用配额并判定是否放行。
   * @param clientId 客户端唯一标识。
   * @param limitPerMinute 每分钟允许的最大调用次数。
   * @returns 放行结果及受限时的建议等待毫秒数。
   */
  public consume(
    clientId: string,
    limitPerMinute: number
  ): { allowed: boolean; retryAfterMs: number } {
    const current = this.now()
    const cutoff = current - RATE_LIMIT_WINDOW_MS
    const timestamps = (this.buckets.get(clientId) || []).filter((ts) => ts > cutoff)

    if (timestamps.length >= limitPerMinute) {
      this.buckets.set(clientId, timestamps)
      const oldest = timestamps[0] ?? current
      return {
        allowed: false,
        retryAfterMs: Math.max(1000, oldest + RATE_LIMIT_WINDOW_MS - current)
      }
    }

    timestamps.push(current)
    this.buckets.set(clientId, timestamps)
    return { allowed: true, retryAfterMs: 0 }
  }

  /**
   * 清空所有客户端的限频计数状态。
   * @returns 无返回值。
   */
  public reset(): void {
    this.buckets.clear()
  }
}
