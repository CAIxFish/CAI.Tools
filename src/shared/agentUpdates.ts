export type AgentAppId =
  | 'dsh'
  | 'qoder'
  | 'qoder-cn'
  | 'qoder-ide'
  | 'qoder-cn-ide'
  | 'trae-cn'
  | 'trae'
  | 'chatgpt'
  | 'chatgpt-classic'
  | 'antigravity'
  | 'antigravity-ide'

export type AgentUpdateStatus =
  | 'unchecked'
  | 'update'
  | 'current'
  | 'unknown-version'
  | 'unavailable'

export interface AgentUpdateRow {
  id: AgentAppId
  name: string
  channel: string
  installedVersion: string | null
  availableVersion: string | null
  lastSuccessfulCheck: number | null
  status: AgentUpdateStatus
}

export interface AgentUpdatesSnapshot {
  autoCheck: boolean
  checking: boolean
  inventoryWarning: boolean
  lastAttempt: number | null
  rows: AgentUpdateRow[]
}
