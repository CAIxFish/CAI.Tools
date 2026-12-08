/**
 * CAI.Tools 为标准 DeepSeek Harness (Cordis) 插件提供的宿主服务标识。
 */
export type DshHostServiceName =
  | 'cordis'
  | 'webServer'
  | 'connection'
  | 'homePaths'
  | 'commands'
  | 'agentDefaultModel'
  | 'llm'
  | 'credentials'

/**
 * 插件 peerDependencies 与宿主能力映射后的单条兼容性说明。
 */
export interface DshPluginCapabilityItem {
  peer: string
  service: DshHostServiceName | null
  supported: boolean
}

/**
 * 解析后的标准 DeepSeek Harness 插件清单。
 */
export interface DshPluginManifest {
  name: string
  version: string
  description: string
  entryRelative: string
  clientRelative?: string
  patchRelative?: string
  iconDataUrl?: string
  keywords: string[]
  compatibilityReleases: Record<string, string>
  capabilities: DshPluginCapabilityItem[]
}

/**
 * 持久化到设备本地数据库的 DeepSeek 插件登记记录。
 */
export interface DshPluginRecord {
  id: string
  dirPath: string
  enabled: boolean
  installedAt: number
  updatedAt: number
  manifest: DshPluginManifest
}

/**
 * 插件通过 ctx.commands 注册的斜杠命令摘要。
 */
export interface DshPluginCommandInfo {
  name: string
  description: string
}

/**
 * 插件通过 ctx.webServer 注册的路由摘要。
 */
export interface DshPluginRouteInfo {
  kind: 'exact' | 'prefix'
  path: string
}

/**
 * DeepSeek 插件运行时与持久状态的合并快照。
 */
export interface DshPluginRuntimeSnapshot extends DshPluginRecord {
  status: 'stopped' | 'running' | 'error'
  error?: string
  failures: string[]
  commands: DshPluginCommandInfo[]
  routes: DshPluginRouteInfo[]
  clientUrl?: string
  httpPort?: number
}

/**
 * 宿主向外宣称的标准 DeepSeek Harness 兼容能力摘要。
 */
export interface DshHostCapabilitiesSummary {
  protocol: 'dsh-cordis-v1'
  services: Array<{
    name: DshHostServiceName
    peerPackage: string
    description: string
  }>
}
