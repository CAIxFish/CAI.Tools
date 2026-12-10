import type { AgentQuotaId, AgentQuotaStatus } from './agentQuota'

/**
 * 多 Agent 上下文派发候选目标（结合本机安装态与缓存额度态势）。
 */
export interface AgentDispatchTarget {
  id: AgentQuotaId
  name: string
  installed: boolean
  quotaStatus: AgentQuotaStatus
  quotaSummary: string
  recommended: boolean
}

/**
 * 派发上下文到指定 Agent 的执行结果。
 */
export interface AgentDispatchResult {
  success: boolean
  targetId: AgentQuotaId
  targetName: string
  redacted: boolean
  launched: boolean
  message: string
}
