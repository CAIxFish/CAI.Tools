import crypto from 'node:crypto'
import { isDevelopmentPluginName } from '../../../shared/pluginRuntimeNamespace'
import {
  DEFAULT_PLUGIN_SYNC_PORT,
  MAX_PLUGIN_SYNC_PORT,
  MIN_PLUGIN_SYNC_PORT,
  PLUGIN_SYNC_MANIFEST_FORMAT,
  PLUGIN_SYNC_MANIFEST_SCHEMA_VERSION,
  type PluginSyncDiffAction,
  type PluginSyncDiffItem,
  type PluginSyncManifest,
  type PluginSyncManifestEntry,
  type PluginSyncSource
} from '../../../shared/pluginSync'
import { comparePluginVersions } from '../../../shared/pluginVersion'

/**
 * 本地已安装插件记录中参与局域网同步计算的最小字段集。
 */
export interface SyncableLocalPlugin {
  name: string
  title?: string
  version: string
  path?: string
  storageKind?: 'asar' | 'directory'
  isDevelopment?: boolean
  installedFrom?: string
  npmPackage?: string
  useChinaMirror?: boolean
  sourceType?: 'open_source' | 'closed_source'
  installedAt?: string
}

/**
 * 参与多对端差异计算的单个远端清单上下文。
 */
export interface PeerManifestSource {
  host: string
  port: number
  manifest: PluginSyncManifest
}

/**
 * 由同步口令派生出的分组哈希与接口认证令牌。
 */
export interface DerivedSyncCredentials {
  /** 用于局域网 UDP 广播分组匹配，不泄露明文口令。 */
  groupHash: string
  /** 用于局域网 HTTP 请求鉴权。 */
  authToken: string
}

/**
 * 解析后的对端地址结构。
 */
export interface ParsedPeerAddress {
  host: string
  port: number
  normalized: string
}

const VALID_SOURCES = new Set<PluginSyncSource>(['market', 'npm', 'local'])
const ACTION_SORT_ORDER: Record<PluginSyncDiffAction, number> = {
  install: 0,
  upgrade: 1
}

/**
 * 根据共享同步口令派生分组哈希与 HTTP 认证令牌。
 * @param passphrase 用户设置的共享同步口令。
 * @returns 派生的分组哈希与认证令牌；口令为空时返回 null。
 */
export function deriveSyncCredentials(passphrase: string): DerivedSyncCredentials | null {
  const normalized = passphrase.trim()
  if (!normalized) return null
  const groupHash = crypto
    .createHash('sha256')
    .update(`cai-tools-lan-group:${normalized}`)
    .digest('hex')
    .slice(0, 16)
  const authToken = crypto
    .createHash('sha256')
    .update(`cai-tools-lan-auth:${normalized}`)
    .digest('hex')
  return { groupHash, authToken }
}

/**
 * 使用常量时间比对验证请求令牌，防止时序侧信道泄露。
 * @param actual 请求携带的令牌字符串。
 * @param expected 当前本机期望的令牌字符串。
 * @returns 两者是否完全一致。
 */
export function verifyAuthToken(actual: string, expected: string): boolean {
  if (!actual || !expected) return false
  const actualBuf = Buffer.from(actual, 'utf8')
  const expectedBuf = Buffer.from(expected, 'utf8')
  if (actualBuf.length !== expectedBuf.length) return false
  return crypto.timingSafeEqual(actualBuf, expectedBuf)
}

/**
 * 解析并规范化手动输入的局域网对端地址（支持 `ip`、`ip:port` 或 `http://ip:port`）。
 * @param raw 用户输入的对端地址字符串。
 * @param defaultPort 未显式指定端口时使用的默认端口。
 * @returns 规范化的对端地址对象；格式不合法时返回 null。
 */
export function parsePeerAddress(
  raw: unknown,
  defaultPort: number = DEFAULT_PLUGIN_SYNC_PORT
): ParsedPeerAddress | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) return null

  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }

  // 仅允许纯主机与端口，不允许附带路径、查询参数或用户信息。
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
  if (parsed.pathname && parsed.pathname !== '/') return null

  const host = parsed.hostname.trim().toLowerCase()
  if (!host || !/^[a-z0-9.-]+$/.test(host)) return null

  const port = parsed.port ? Number(parsed.port) : defaultPort
  if (!Number.isInteger(port) || port < MIN_PLUGIN_SYNC_PORT || port > MAX_PLUGIN_SYNC_PORT) {
    return null
  }

  return {
    host,
    port,
    normalized: `${host}:${port}`
  }
}

/**
 * 校验插件名是否允许纳入局域网同步清单。
 * @param name 待校验的插件名。
 * @param isBundledInternal 判断是否为随应用内置插件的回调。
 * @returns 是否允许纳入清单同步。
 */
export function isSyncablePluginName(
  name: unknown,
  isBundledInternal: (pluginName: string) => boolean
): name is string {
  if (typeof name !== 'string') return false
  const trimmed = name.trim()
  if (!trimmed || trimmed !== name) return false
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\')) {
    return false
  }
  if (isDevelopmentPluginName(trimmed)) return false
  return !isBundledInternal(trimmed)
}

/**
 * 推断本地已安装插件的来源渠道。
 * @param plugin 本机已安装插件记录。
 * @returns 规范化的插件来源。
 */
export function inferLocalPluginSource(plugin: SyncableLocalPlugin): PluginSyncSource {
  if (plugin.installedFrom === 'npm' || typeof plugin.npmPackage === 'string') {
    return 'npm'
  }
  if (plugin.installedFrom === 'local') {
    return 'local'
  }
  // 历史市场插件记录早期未写 installedFrom，默认按市场插件处理。
  return 'market'
}

/**
 * 将本地已安装插件列表转换为有序的对外清单条目列表。
 * @param localPlugins 本机数据库中的插件列表。
 * @param isBundledInternal 判断内置插件的回调。
 * @param nowIso 清单生成时间。
 * @returns 去重并按插件名升序排列的清单条目。
 */
export function buildManifestEntriesFromLocalPlugins(
  localPlugins: SyncableLocalPlugin[],
  isBundledInternal: (pluginName: string) => boolean,
  nowIso: string = new Date().toISOString()
): PluginSyncManifestEntry[] {
  const entryMap = new Map<string, PluginSyncManifestEntry>()

  for (const plugin of localPlugins) {
    if (!plugin || plugin.isDevelopment) continue
    if (!isSyncablePluginName(plugin.name, isBundledInternal)) continue

    const source = inferLocalPluginSource(plugin)
    const entry: PluginSyncManifestEntry = {
      name: plugin.name,
      title:
        typeof plugin.title === 'string' && plugin.title.trim() ? plugin.title.trim() : undefined,
      version:
        typeof plugin.version === 'string' && plugin.version.trim()
          ? plugin.version.trim()
          : '0.0.0',
      source,
      sourceType: plugin.sourceType === 'closed_source' ? 'closed_source' : 'open_source',
      updatedAt:
        typeof plugin.installedAt === 'string' && plugin.installedAt.trim()
          ? plugin.installedAt.trim()
          : nowIso
    }

    if (source === 'npm') {
      entry.npmPackage =
        typeof plugin.npmPackage === 'string' && plugin.npmPackage.trim()
          ? plugin.npmPackage.trim()
          : plugin.name
      if (typeof plugin.useChinaMirror === 'boolean') {
        entry.useChinaMirror = plugin.useChinaMirror
      }
    }

    if (source === 'local') {
      // 本地私有插件只要本机实体存在，即可通过局域网 HTTP 传输给信任对端。
      entry.hasLanPackage = Boolean(plugin.path)
    }

    entryMap.set(entry.name, stripUndefinedFields(entry))
  }

  return sortManifestEntries([...entryMap.values()])
}

/**
 * 构建本机对外发布的完整插件清单对象。
 * @param input 本机身份、修订号与已安装插件列表。
 * @param isBundledInternal 判断内置插件的回调。
 * @returns 规范排序后的插件清单。
 */
export function createLocalPluginManifest(
  input: {
    deviceId: string
    deviceName: string
    revision: number
    localPlugins: SyncableLocalPlugin[]
    nowIso?: string
  },
  isBundledInternal: (pluginName: string) => boolean
): PluginSyncManifest {
  const nowIso = input.nowIso ?? new Date().toISOString()
  return {
    format: PLUGIN_SYNC_MANIFEST_FORMAT,
    schemaVersion: PLUGIN_SYNC_MANIFEST_SCHEMA_VERSION,
    deviceId: input.deviceId,
    deviceName: input.deviceName,
    revision: input.revision,
    updatedAt: nowIso,
    plugins: buildManifestEntriesFromLocalPlugins(input.localPlugins, isBundledInternal, nowIso)
  }
}

/**
 * 解析并严格校验从局域网对端拉取到的插件清单 JSON。
 * @param raw 对端返回的原始对象或 JSON 字符串。
 * @param isBundledInternal 判断内置插件的回调。
 * @returns 校验通过的规范化清单对象。
 * @throws 格式无效或缺少必填字段时抛错。
 */
export function parsePeerPluginManifest(
  raw: unknown,
  isBundledInternal: (pluginName: string) => boolean
): PluginSyncManifest {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error('对端插件清单 JSON 格式无效')
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('对端插件清单根节点必须是对象')
  }

  const obj = parsed as Record<string, unknown>
  if (obj.format !== PLUGIN_SYNC_MANIFEST_FORMAT) {
    throw new Error('对端插件清单格式不匹配')
  }
  if (obj.schemaVersion !== PLUGIN_SYNC_MANIFEST_SCHEMA_VERSION) {
    throw new Error(`不支持的对端插件清单版本: ${String(obj.schemaVersion)}`)
  }
  if (typeof obj.deviceId !== 'string' || !obj.deviceId.trim()) {
    throw new Error('对端插件清单缺少 deviceId')
  }
  if (!Array.isArray(obj.plugins)) {
    throw new Error('对端插件清单缺少 plugins 数组')
  }

  const deduped = new Map<string, PluginSyncManifestEntry>()
  for (const rawItem of obj.plugins) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new Error('对端插件清单包含无效条目')
    }
    const item = rawItem as Record<string, unknown>
    if (!isSyncablePluginName(item.name, isBundledInternal)) {
      continue
    }
    const version =
      typeof item.version === 'string' && item.version.trim() ? item.version.trim() : ''
    if (!version) {
      throw new Error(`对端插件条目 ${item.name} 缺少有效的 version 字段`)
    }

    const source: PluginSyncSource = VALID_SOURCES.has(item.source as PluginSyncSource)
      ? (item.source as PluginSyncSource)
      : 'market'

    const normalized: PluginSyncManifestEntry = {
      name: item.name,
      title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : undefined,
      version,
      source,
      sourceType: item.sourceType === 'closed_source' ? 'closed_source' : 'open_source',
      updatedAt:
        typeof item.updatedAt === 'string' && item.updatedAt.trim()
          ? item.updatedAt.trim()
          : new Date(0).toISOString()
    }

    if (source === 'npm') {
      normalized.npmPackage =
        typeof item.npmPackage === 'string' && item.npmPackage.trim()
          ? item.npmPackage.trim()
          : item.name
      if (typeof item.useChinaMirror === 'boolean') {
        normalized.useChinaMirror = item.useChinaMirror
      }
    }

    if (source === 'local') {
      normalized.hasLanPackage = item.hasLanPackage !== false
    }

    deduped.set(normalized.name, stripUndefinedFields(normalized))
  }

  return {
    format: PLUGIN_SYNC_MANIFEST_FORMAT,
    schemaVersion: PLUGIN_SYNC_MANIFEST_SCHEMA_VERSION,
    deviceId: obj.deviceId.trim(),
    deviceName:
      typeof obj.deviceName === 'string' && obj.deviceName.trim()
        ? obj.deviceName.trim()
        : obj.deviceId.trim(),
    revision:
      typeof obj.revision === 'number' && Number.isInteger(obj.revision) && obj.revision >= 0
        ? obj.revision
        : 0,
    updatedAt:
      typeof obj.updatedAt === 'string' && obj.updatedAt.trim()
        ? obj.updatedAt.trim()
        : new Date().toISOString(),
    plugins: sortManifestEntries([...deduped.values()])
  }
}

/**
 * 对比本机插件与所有在线同组对端的插件清单，计算待用户确认的新增与更新差异。
 * 遵循「只同步新增和更新，不提示也不执行移除」原则，不会生成 remove 项。
 * @param localPlugins 本机已安装插件列表。
 * @param peerSources 在线同组对端的清单集合。
 * @param isBundledInternal 判断内置插件的回调。
 * @returns 按 install → upgrade 排序的待确认差异列表。
 */
export function computePeerSyncDiff(
  localPlugins: SyncableLocalPlugin[],
  peerSources: PeerManifestSource[],
  isBundledInternal: (pluginName: string) => boolean
): PluginSyncDiffItem[] {
  if (peerSources.length === 0) return []

  const localMap = new Map<string, SyncableLocalPlugin>()
  for (const plugin of localPlugins) {
    if (!plugin || plugin.isDevelopment) continue
    if (!isSyncablePluginName(plugin.name, isBundledInternal)) continue
    localMap.set(plugin.name, plugin)
  }

  // 多台对端设备同时在线时，按插件名合并并优先选择最新版本与可执行来源。
  const bestRemoteMap = new Map<
    string,
    {
      entry: PluginSyncManifestEntry
      source: PeerManifestSource
      canApply: boolean
      reason?: string
    }
  >()

  for (const peerSource of peerSources) {
    for (const entry of peerSource.manifest.plugins) {
      const availability = evaluatePeerEntryAvailability(entry)
      const existing = bestRemoteMap.get(entry.name)
      if (!existing) {
        bestRemoteMap.set(entry.name, {
          entry,
          source: peerSource,
          canApply: availability.canApply,
          reason: availability.reason
        })
        continue
      }

      const cmp = comparePluginVersions(existing.entry.version, entry.version)
      const shouldReplace =
        (cmp !== null && cmp < 0) || (cmp === 0 && !existing.canApply && availability.canApply)
      if (shouldReplace) {
        bestRemoteMap.set(entry.name, {
          entry,
          source: peerSource,
          canApply: availability.canApply,
          reason: availability.reason
        })
      }
    }
  }

  const diffs: PluginSyncDiffItem[] = []
  for (const { entry, source, canApply, reason } of bestRemoteMap.values()) {
    const local = localMap.get(entry.name)
    if (!local) {
      diffs.push({
        action: 'install',
        name: entry.name,
        title: entry.title || entry.name,
        localVersion: null,
        remoteVersion: entry.version,
        source: entry.source,
        npmPackage: entry.npmPackage,
        useChinaMirror: entry.useChinaMirror,
        peerDeviceId: source.manifest.deviceId,
        peerDeviceName: source.manifest.deviceName,
        peerHost: source.host,
        peerPort: source.port,
        canApply,
        reason
      })
      continue
    }

    const versionCmp = comparePluginVersions(local.version || '0.0.0', entry.version)
    if (versionCmp !== null && versionCmp < 0) {
      diffs.push({
        action: 'upgrade',
        name: entry.name,
        title: entry.title || local.title || entry.name,
        localVersion: local.version,
        remoteVersion: entry.version,
        source: entry.source,
        npmPackage: entry.npmPackage,
        useChinaMirror: entry.useChinaMirror,
        peerDeviceId: source.manifest.deviceId,
        peerDeviceName: source.manifest.deviceName,
        peerHost: source.host,
        peerPort: source.port,
        canApply,
        reason
      })
    }
  }

  return diffs.sort((left, right) => {
    const actionDiff = ACTION_SORT_ORDER[left.action] - ACTION_SORT_ORDER[right.action]
    if (actionDiff !== 0) return actionDiff
    return left.name.localeCompare(right.name)
  })
}

/**
 * 计算待确认变更列表的稳定指纹，用于桌面通知去重与暂缓提醒判断。
 * @param diffs 待确认差异列表。
 * @returns SHA-256 十六进制指纹；无差异时返回 null。
 */
export function computeDiffFingerprint(diffs: PluginSyncDiffItem[]): string | null {
  if (diffs.length === 0) return null
  const normalized = diffs.map((item) => ({
    action: item.action,
    name: item.name,
    localVersion: item.localVersion,
    remoteVersion: item.remoteVersion,
    source: item.source
  }))
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}

/**
 * 评估远端插件条目是否可以由当前设备自动拉取并安装。
 * @param entry 远端清单条目。
 * @returns 可执行状态及原因说明。
 */
function evaluatePeerEntryAvailability(entry: PluginSyncManifestEntry): {
  canApply: boolean
  reason?: string
} {
  if (entry.source === 'market') {
    return { canApply: true }
  }
  if (entry.source === 'npm') {
    if (!entry.npmPackage) {
      return { canApply: false, reason: '清单缺少 npm 包名' }
    }
    return { canApply: true }
  }
  if (entry.hasLanPackage === false) {
    return { canApply: false, reason: '对端暂未提供该本地插件安装包' }
  }
  return { canApply: true }
}

/**
 * 按插件名升序稳定排列清单条目。
 * @param entries 待排序条目数组。
 * @returns 新建的有序数组。
 */
function sortManifestEntries(entries: PluginSyncManifestEntry[]): PluginSyncManifestEntry[] {
  return [...entries].sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * 清除对象中值为 undefined 的可选字段，确保输出整洁稳定。
 * @param entry 原始条目对象。
 * @returns 清理后的新条目对象。
 */
function stripUndefinedFields(entry: PluginSyncManifestEntry): PluginSyncManifestEntry {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(entry)) {
    if (value !== undefined) {
      result[key] = value
    }
  }
  return result as unknown as PluginSyncManifestEntry
}
