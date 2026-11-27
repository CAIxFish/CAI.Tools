import type { AgentAppId } from './agentUpdates'

export type AgentQuotaId = 'trae-cn' | 'qoder' | 'deepseek-harness' | 'codex' | 'antigravity'

export const AGENT_QUOTA_PROVIDERS = {
  'trae-cn': { name: 'TRAE CN', usageUrl: 'https://www.trae.cn/dashboard#usage' },
  qoder: { name: 'Qoder 国际版', usageUrl: 'https://qoder.com/account/usage' },
  'deepseek-harness': {
    name: 'DeepSeek Harness',
    usageUrl: 'https://platform.deepseek.com/usage'
  },
  codex: { name: 'Codex', usageUrl: 'https://chatgpt.com/codex/settings/usage' },
  antigravity: { name: 'Antigravity', usageUrl: 'https://antigravity.google/docs/plans' }
} satisfies Record<AgentQuotaId, { name: string; usageUrl: string }>

export const AGENT_QUOTA_APP_IDS: Record<AgentQuotaId, AgentAppId[]> = {
  'deepseek-harness': ['dsh'],
  qoder: ['qoder', 'qoder-ide'],
  codex: ['chatgpt'],
  'trae-cn': ['trae-cn'],
  antigravity: ['antigravity', 'antigravity-ide']
}

export type AgentQuotaAction =
  | 'inspect'
  | 'connect'
  | 'refresh'
  | 'cancel'
  | 'disconnect'
  | 'open-official'

export interface AgentQuotaMetric {
  label: string
  unit: string
  remaining?: string
  total?: string
  used?: string
  expiresAt?: number
  unlimited?: boolean
}

export interface AgentQuotaReading {
  checkedAt: number
  metrics: AgentQuotaMetric[]
}

export type AgentQuotaStatus =
  | 'idle'
  | 'connecting'
  | 'checking'
  | 'ready'
  | 'sign-in-required'
  | 'prerequisite'
  | 'unavailable'

export interface AgentQuotaState {
  status: AgentQuotaStatus
  reading: AgentQuotaReading | null
  message?: string
}

export interface AgentQuotaAdapter {
  connect(signal: AbortSignal): Promise<AgentQuotaState>
  refresh(signal: AbortSignal): Promise<AgentQuotaState>
  disconnect?(): Promise<void> | void
}
