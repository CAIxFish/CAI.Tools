import type { AgentQuotaId, AgentQuotaStatus } from '../agentQuota'

/**
 * 确定性本地字符串转换步骤（0 Token、毫秒级执行）。
 */
export interface HybridDeterministicStep {
  kind: 'deterministic'
  tool: string
  options?: Record<string, unknown>
}

/**
 * 本地隐私脱敏步骤（在任何 AI 调用前将高熵密钥/JWT/PEM 替换为占位符）。
 */
export interface HybridRedactStep {
  kind: 'redact'
}

/**
 * 本机 BYOK AI 语义步骤（凭据严格留在主进程设备库）。
 */
export interface HybridAiStep {
  kind: 'ai'
  prompt: string
  systemPrompt?: string
  modelRef?: string
  temperature?: number
  maxTokens?: number
}

/**
 * 混合处理流单个步骤联合类型。
 */
export type HybridFlowStep = HybridDeterministicStep | HybridRedactStep | HybridAiStep

/**
 * 混合处理流预设定义。
 */
export interface HybridFlowPreset {
  id: string
  name: string
  description: string
  builtin: boolean
  steps: HybridFlowStep[]
  createdAt?: number
  updatedAt?: number
}

/**
 * 混合处理流单步执行轨迹（不含原文与敏感内容）。
 */
export interface HybridFlowStepTrace {
  index: number
  kind: HybridFlowStep['kind']
  label: string
  durationMs: number
  redacted?: boolean
  modelUsed?: string
}

/**
 * 混合处理流完整执行结果。
 */
export interface HybridFlowRunResult {
  output: string
  stepResults: HybridFlowStepTrace[]
  totalDurationMs: number
  redactedAny: boolean
}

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
