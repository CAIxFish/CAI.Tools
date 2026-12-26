/**
 * 局域网多设备插件清单互联共享协议与界面快照类型定义。
 */

export const PLUGIN_SYNC_MANIFEST_FORMAT = 'cai-tools-lan-plugin-manifest' as const
export const PLUGIN_SYNC_MANIFEST_SCHEMA_VERSION = 1 as const
export const PLUGIN_SYNC_DISCOVERY_MAGIC = 'CAI_PLUGIN_SYNC_V1' as const

export const DEFAULT_PLUGIN_SYNC_INTERVAL_MINUTES = 15
export const MIN_PLUGIN_SYNC_INTERVAL_MINUTES = 1
export const MAX_PLUGIN_SYNC_INTERVAL_MINUTES = 1440

export const DEFAULT_PLUGIN_SYNC_PORT = 27183
export const DEFAULT_PLUGIN_SYNC_DISCOVERY_PORT = 27184
export const MIN_PLUGIN_SYNC_PORT = 1024
export const MAX_PLUGIN_SYNC_PORT = 65535

/**
 * 插件来源类型。
 */
export type PluginSyncSource = 'market' | 'npm' | 'local'

/**
 * 同步差异操作类型（只同步新增与更新，不提示也不执行移除）。
 */
export type PluginSyncDiffAction = 'install' | 'upgrade'

/**
 * 对外公布的单个插件清单条目。
 */
export interface PluginSyncManifestEntry {
  /** 插件稳定标识（plugin.json 的 name）。 */
  name: string
  /** 插件展示名称。 */
  title?: string
  /** 插件版本号。 */
  version: string
  /** 插件来源渠道。 */
  source: PluginSyncSource
  /** npm 安装时的包名。 */
  npmPackage?: string
  /** npm 安装时是否使用国内镜像。 */
  useChinaMirror?: boolean
  /** 本地私有插件是否支持直接走局域网传输安装包。 */
  hasLanPackage?: boolean
  /** 开源或闭源标识。 */
  sourceType?: 'open_source' | 'closed_source'
  /** 该条目最近一次更新时间（ISO 字符串）。 */
  updatedAt: string
}

/**
 * 本机通过局域网 HTTP 服务对外公布的插件清单。
 */
export interface PluginSyncManifest {
  format: typeof PLUGIN_SYNC_MANIFEST_FORMAT
  schemaVersion: typeof PLUGIN_SYNC_MANIFEST_SCHEMA_VERSION
  deviceId: string
  deviceName: string
  revision: number
  updatedAt: string
  plugins: PluginSyncManifestEntry[]
}

/**
 * 本机保存的局域网插件互联配置（每台设备独立）。
 */
export interface PluginSyncConfig {
  /** 是否启用局域网插件互联。 */
  enabled: boolean
  /** 本机在局域网中的展示名称。 */
  deviceName: string
  /** 同步口令/配对码（两台电脑配置相同口令即可互信）。 */
  syncPassphrase: string
  /** 本机局域网同步 HTTP 服务监听端口。 */
  port: number
  /** 是否启用局域网 UDP 广播自动发现。 */
  enableDiscovery: boolean
  /** 手动添加的对端地址列表（格式：host:port，用于跨网段或禁广播环境兜底）。 */
  manualPeers: string[]
  /** 定时同步检查间隔（分钟），默认 15 分钟。 */
  intervalMinutes: number
  /** 新装、更新、移除插件时是否自动更新本机对外清单。 */
  autoUpdateManifest: boolean
  /** 定时检查发现新变更时是否发送系统桌面通知。 */
  notifyOnChanges: boolean
}

/**
 * 允许设置页提交的配置增量更新参数。
 */
export type PluginSyncConfigPatch = Partial<PluginSyncConfig>

/**
 * 局域网中发现或手动添加的对端设备状态。
 */
export interface PluginSyncPeerInfo {
  /** 对端设备唯一标识（首次未连接成功时使用地址占位）。 */
  deviceId: string
  /** 对端设备名称。 */
  deviceName: string
  /** 对端 IP 或主机名。 */
  host: string
  /** 对端同步端口。 */
  port: number
  /** 设备来源：UDP 自动发现或用户手动添加。 */
  origin: 'discovered' | 'manual'
  /** 最近一次拉取清单是否在线可达。 */
  online: boolean
  /** 最近一次发现或通信时间戳（毫秒）。 */
  lastSeenAt: number
  /** 对端清单最近更新时间。 */
  manifestUpdatedAt: string | null
  /** 对端清单中的可同步插件数量。 */
  pluginCount: number
  /** 最近一次通信失败时的错误说明。 */
  lastError: string | null
}

/**
 * 单条待用户确认的插件同步差异项（仅新增与更新）。
 */
export interface PluginSyncDiffItem {
  action: PluginSyncDiffAction
  name: string
  title: string
  localVersion: string | null
  remoteVersion: string
  source: PluginSyncSource
  npmPackage?: string
  useChinaMirror?: boolean
  /** 提供该插件条目的来源设备信息（本地私有插件会直接从此设备拉取安装包）。 */
  peerDeviceId: string
  peerDeviceName: string
  peerHost: string
  peerPort: number
  /** 当前设备是否具备自动执行该变更的条件。 */
  canApply: boolean
  /** 无法自动执行时的原因说明。 */
  reason?: string
}

/**
 * 设置页消费的局域网插件互联完整状态快照。
 */
export interface PluginSyncSnapshot {
  config: PluginSyncConfig
  deviceId: string
  /** 本机局域网 IPv4 地址列表，便于复制到另一台电脑手动添加。 */
  localAddresses: string[]
  /** 实际监听中的端口号；服务未启动时为 null。 */
  listeningPort: number | null
  /** 局域网服务是否正在运行。 */
  serverRunning: boolean
  localPluginCount: number
  manifestRevision: number
  manifestUpdatedAt: string | null
  /** 已发现或手动添加的对端设备列表。 */
  peers: PluginSyncPeerInfo[]
  checking: boolean
  applying: boolean
  lastCheckedAt: number | null
  lastSyncedAt: number | null
  lastError: string | null
  pendingChanges: PluginSyncDiffItem[]
  hasPendingChanges: boolean
  /** 待确认变更的稳定指纹；无变更时为 null。 */
  diffFingerprint: string | null
}

/**
 * 用户在确认界面提交的执行请求（仅新增与更新）。
 */
export interface ApplyPluginSyncChangesRequest {
  /** 用户确认安装的新增插件名列表。 */
  installNames: string[]
  /** 用户确认更新的插件名列表。 */
  upgradeNames: string[]
}

/**
 * 单条变更执行结果。
 */
export interface ApplyPluginSyncItemResult {
  action: PluginSyncDiffAction
  name: string
  title: string
  success: boolean
  error?: string
}

/**
 * 执行用户确认同步后的汇总结果。
 */
export interface ApplyPluginSyncChangesResult {
  success: boolean
  appliedCount: number
  failedCount: number
  results: ApplyPluginSyncItemResult[]
  snapshot: PluginSyncSnapshot
  error?: string
}

/**
 * 创建默认的本机局域网插件互联配置。
 * @param defaultDeviceName 默认设备展示名称。
 * @returns 默认插件互联配置对象。
 */
export function createDefaultPluginSyncConfig(defaultDeviceName = ''): PluginSyncConfig {
  return {
    enabled: false,
    deviceName: defaultDeviceName,
    syncPassphrase: '',
    port: DEFAULT_PLUGIN_SYNC_PORT,
    enableDiscovery: true,
    manualPeers: [],
    intervalMinutes: DEFAULT_PLUGIN_SYNC_INTERVAL_MINUTES,
    autoUpdateManifest: true,
    notifyOnChanges: true
  }
}

/**
 * 规范化定时同步检查间隔，限制在合法分钟区间内。
 * @param value 外部传入的间隔分钟数。
 * @returns 合法的整数分钟数；无效时回退默认值 15。
 */
export function normalizePluginSyncIntervalMinutes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_PLUGIN_SYNC_INTERVAL_MINUTES
  }
  const rounded = Math.round(value)
  if (rounded < MIN_PLUGIN_SYNC_INTERVAL_MINUTES) return MIN_PLUGIN_SYNC_INTERVAL_MINUTES
  if (rounded > MAX_PLUGIN_SYNC_INTERVAL_MINUTES) return MAX_PLUGIN_SYNC_INTERVAL_MINUTES
  return rounded
}

/**
 * 规范化局域网服务监听端口，超出合法范围时回退默认端口。
 * @param value 外部传入的端口号。
 * @returns 合法的监听端口号。
 */
export function normalizePluginSyncPort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_PLUGIN_SYNC_PORT
  }
  const rounded = Math.round(value)
  if (rounded < MIN_PLUGIN_SYNC_PORT || rounded > MAX_PLUGIN_SYNC_PORT) {
    return DEFAULT_PLUGIN_SYNC_PORT
  }
  return rounded
}
