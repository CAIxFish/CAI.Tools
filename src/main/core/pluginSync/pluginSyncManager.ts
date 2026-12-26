import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Notification, powerMonitor } from 'electron'
import {
  createDefaultPluginSyncConfig,
  normalizePluginSyncIntervalMinutes,
  normalizePluginSyncPort,
  type ApplyPluginSyncChangesRequest,
  type ApplyPluginSyncChangesResult,
  type ApplyPluginSyncItemResult,
  type PluginSyncConfig,
  type PluginSyncConfigPatch,
  type PluginSyncDiffItem,
  type PluginSyncManifest,
  type PluginSyncPeerInfo,
  type PluginSyncSnapshot
} from '../../../shared/pluginSync'
import { HOST_STORAGE_KEYS, toHostDocId } from '../../../shared/storageKeys'
import { getTempPath, getZToolsRoot } from '../appData/appDataPaths'
import { isBundledInternalPlugin } from '../internalPlugins'
import lmdb from '../lmdb/lmdbInstance'
import {
  LanSyncTransport,
  listLocalIpv4Addresses,
  packInstalledLocalPluginToTempZip,
  type DiscoveredLanPeer,
  type LocalPackagePayload
} from './lanTransport'
import {
  computeDiffFingerprint,
  computePeerSyncDiff,
  createLocalPluginManifest,
  deriveSyncCredentials,
  inferLocalPluginSource,
  isSyncablePluginName,
  parsePeerAddress,
  parsePeerPluginManifest,
  type PeerManifestSource,
  type SyncableLocalPlugin
} from './manifestCore'

const STORE_KEY = toHostDocId(HOST_STORAGE_KEYS.pluginSync)
const STARTUP_CHECK_DELAY_MS = 10_000
const DISCOVERY_WAIT_MS = 350
const LOCAL_PACKAGE_CACHE_DIRNAME = 'plugin-sync-cache'

/**
 * 持久化在设备库中的局域网插件互联状态。
 */
interface SavedPluginSyncState {
  deviceId: string
  config: PluginSyncConfig
  manifestRevision: number
  lastCheckedAt: number | null
  lastSyncedAt: number | null
  lastNotifiedFingerprint: string | null
  dismissedFingerprint: string | null
}

/**
 * 供同步管理器执行的插件读写与安装适配器。
 */
export interface PluginSyncHostAdapter {
  readInstalledPlugins(): SyncableLocalPlugin[]
  installFromMarket(pluginName: string): Promise<{ success: boolean; error?: string }>
  installFromNpm(
    packageName: string,
    useChinaMirror?: boolean
  ): Promise<{ success: boolean; error?: string }>
  installFromPath(filePath: string): Promise<{ success: boolean; error?: string }>
}

/**
 * 供测试或宿主覆盖的运行环境依赖。
 */
export interface PluginSyncEnvironment {
  getDefaultDeviceName?: () => string
  getPackageCacheDir?: () => string
  getTempRootDir?: () => string
  isBundledInternal?: (pluginName: string) => boolean
  showNotification?: (title: string, body: string, onClick: () => void) => void
  onStateChanged?: (snapshot: PluginSyncSnapshot) => void
  loadSavedState?: () => Partial<SavedPluginSyncState> | null
  saveState?: (state: SavedPluginSyncState) => void
  now?: () => number
  startupDelayMs?: number
  discoveryWaitMs?: number
  discoveryPort?: number
  bindHost?: string
  allowPortZero?: boolean
}

/**
 * 从设备 LMDB 加载已保存的局域网同步状态。
 * @returns 已保存的状态对象；首次运行时返回 null。
 */
function defaultLoadSavedState(): Partial<SavedPluginSyncState> | null {
  const doc = lmdb.get(STORE_KEY)
  if (!doc || typeof doc.data !== 'object' || !doc.data) return null
  return doc.data as Partial<SavedPluginSyncState>
}

/**
 * 将局域网同步状态持久化到设备 LMDB。
 * @param state 待持久化的状态对象。
 * @returns 无返回值。
 * @throws 设备库写入失败时抛错。
 */
function defaultSaveState(state: SavedPluginSyncState): void {
  const existing = lmdb.get(STORE_KEY)
  const result = lmdb.put({
    _id: STORE_KEY,
    _rev: existing?._rev,
    data: state
  })
  if (!result.ok) {
    throw new Error('局域网插件同步配置保存失败')
  }
}

/**
 * 生成安全的本地插件缓存文件名（不含路径分隔符）。
 * @param pluginName 插件名。
 * @param ext 安装包扩展名。
 * @returns 单层缓存文件名。
 */
function buildCacheFileName(pluginName: string, ext: '.zpx' | '.zip'): string {
  const safeName = pluginName.replace(/[^a-zA-Z0-9._-]+/g, '_')
  return `${safeName}${ext}`
}

/**
 * 局域网多设备插件互联管理器。
 * 负责维护本机对外插件清单（新装/更新/移除自动刷新）、UDP 广播发现 + 手动地址兜底、
 * 15 分钟定时检查与手动触发，并在检测到新增或更新时提醒用户确认后执行安装。
 */
export class PluginSyncManager {
  private saved: SavedPluginSyncState | null = null
  private adapter: PluginSyncHostAdapter | null = null
  private readonly transport = new LanSyncTransport()
  private readonly env: Required<
    Pick<
      PluginSyncEnvironment,
      | 'getDefaultDeviceName'
      | 'getPackageCacheDir'
      | 'getTempRootDir'
      | 'isBundledInternal'
      | 'loadSavedState'
      | 'saveState'
      | 'now'
      | 'startupDelayMs'
      | 'discoveryWaitMs'
    >
  > &
    Pick<
      PluginSyncEnvironment,
      'showNotification' | 'onStateChanged' | 'discoveryPort' | 'bindHost' | 'allowPortZero'
    >

  private started = false
  private showSyncPage: (() => void) | null = null
  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private intervalTimer: ReturnType<typeof setInterval> | null = null
  private activeNotification: Notification | null = null
  private onStateChangedListener: ((snapshot: PluginSyncSnapshot) => void) | null = null

  private localManifest: PluginSyncManifest | null = null
  private readonly discoveredPeers = new Map<string, DiscoveredLanPeer & { lastSeenAt: number }>()
  private readonly peerStates = new Map<string, PluginSyncPeerInfo>()
  private readonly peerManifestCache = new Map<string, PeerManifestSource>()

  private checking = false
  private applying = false
  private suppressAutoUpdate = false
  private lastError: string | null = null
  private pendingChanges: PluginSyncDiffItem[] = []
  private checkQueue: Promise<void> = Promise.resolve()

  /**
   * 创建局域网插件互联管理器实例。
   * @param env 可选的运行环境依赖覆盖（用于单元测试隔离）。
   */
  constructor(env: PluginSyncEnvironment = {}) {
    this.env = {
      getDefaultDeviceName: env.getDefaultDeviceName ?? (() => os.hostname()),
      getPackageCacheDir:
        env.getPackageCacheDir ?? (() => path.join(getZToolsRoot(), LOCAL_PACKAGE_CACHE_DIRNAME)),
      getTempRootDir: env.getTempRootDir ?? (() => getTempPath()),
      isBundledInternal: env.isBundledInternal ?? isBundledInternalPlugin,
      loadSavedState: env.loadSavedState ?? defaultLoadSavedState,
      saveState: env.saveState ?? defaultSaveState,
      now: env.now ?? (() => Date.now()),
      startupDelayMs: env.startupDelayMs ?? STARTUP_CHECK_DELAY_MS,
      discoveryWaitMs: env.discoveryWaitMs ?? DISCOVERY_WAIT_MS,
      discoveryPort: env.discoveryPort,
      bindHost: env.bindHost,
      allowPortZero: env.allowPortZero,
      showNotification: env.showNotification,
      onStateChanged: env.onStateChanged
    }
  }

  /**
   * 绑定插件读写与安装宿主适配器。
   * @param adapter 宿主插件能力适配器。
   * @returns 无返回值。
   */
  public bindHostAdapter(adapter: PluginSyncHostAdapter): void {
    this.adapter = adapter
    this.rebuildLocalManifest(false)
  }

  /**
   * 设置状态变化广播回调，用于通知设置页实时更新设备与待确认变更列表。
   * @param listener 状态快照监听器；传 null 可清除。
   * @returns 无返回值。
   */
  public setStateChangedListener(listener: ((snapshot: PluginSyncSnapshot) => void) | null): void {
    this.onStateChangedListener = listener
  }

  /**
   * 启动局域网插件互联后台服务、UDP 自动发现、15 分钟定时检查与休眠唤醒监听。
   * @param showSyncPage 用户点击变更通知时打开插件同步界面的回调。
   * @returns 无返回值。
   */
  public start(showSyncPage: () => void): void {
    if (this.started) return
    this.started = true
    this.showSyncPage = showSyncPage
    powerMonitor.on('resume', this.handlePowerResume)
    this.rebuildLocalManifest(false)

    const state = this.getSavedState()
    if (state.config.enabled && state.config.syncPassphrase) {
      void this.ensureTransportRunning()
        .then(() => {
          this.rescheduleTimers(true)
        })
        .catch((error) => {
          this.lastError = error instanceof Error ? error.message : '启动局域网同步服务失败'
          this.emitSnapshot()
        })
    }
  }

  /**
   * 停止局域网服务、UDP 发现套接字、定时器并释放系统监听。
   * @returns 全部资源停止完成后结束的 Promise。
   */
  public async stop(): Promise<void> {
    this.started = false
    this.clearTimers()
    powerMonitor.removeListener('resume', this.handlePowerResume)
    this.activeNotification?.close()
    this.activeNotification = null
    this.showSyncPage = null
    await this.transport.stop()
  }

  /**
   * 获取当前局域网插件互联状态快照。
   * @returns 供设置页展示的最新状态快照。
   */
  public async getSnapshot(): Promise<PluginSyncSnapshot> {
    if (!this.localManifest) {
      this.rebuildLocalManifest(false)
    }
    return this.buildSnapshot()
  }

  /**
   * 更新局域网互联配置并按需启停本机监听服务与定时器。
   * 启用后自动执行一次只读探测检查，绝不自动安装或修改本机插件。
   * @param patch 需要修改的配置字段。
   * @returns 更新并应用后的最新状态快照。
   * @throws 启用时缺少同步口令或服务端口监听失败时抛错。
   */
  public async updateConfig(patch: PluginSyncConfigPatch): Promise<PluginSyncSnapshot> {
    const state = this.getSavedState()
    const nextPort =
      patch.port !== undefined
        ? this.env.allowPortZero && patch.port === 0
          ? 0
          : normalizePluginSyncPort(patch.port)
        : state.config.port

    const nextManualPeers =
      patch.manualPeers !== undefined
        ? normalizeManualPeerList(patch.manualPeers, nextPort || state.config.port)
        : state.config.manualPeers

    const nextConfig: PluginSyncConfig = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : state.config.enabled,
      deviceName:
        typeof patch.deviceName === 'string' && patch.deviceName.trim()
          ? patch.deviceName.trim()
          : state.config.deviceName,
      syncPassphrase:
        typeof patch.syncPassphrase === 'string'
          ? patch.syncPassphrase.trim()
          : state.config.syncPassphrase,
      port: nextPort,
      enableDiscovery:
        typeof patch.enableDiscovery === 'boolean'
          ? patch.enableDiscovery
          : state.config.enableDiscovery,
      manualPeers: nextManualPeers,
      intervalMinutes:
        patch.intervalMinutes !== undefined
          ? normalizePluginSyncIntervalMinutes(patch.intervalMinutes)
          : state.config.intervalMinutes,
      autoUpdateManifest:
        typeof patch.autoUpdateManifest === 'boolean'
          ? patch.autoUpdateManifest
          : state.config.autoUpdateManifest,
      notifyOnChanges:
        typeof patch.notifyOnChanges === 'boolean'
          ? patch.notifyOnChanges
          : state.config.notifyOnChanges
    }

    if (nextConfig.enabled && !nextConfig.syncPassphrase) {
      throw new Error('启用局域网互联前请先设置同步口令')
    }

    const credentialsChanged = nextConfig.syncPassphrase !== state.config.syncPassphrase
    const transportChanged =
      credentialsChanged ||
      nextConfig.enabled !== state.config.enabled ||
      nextConfig.port !== state.config.port ||
      nextConfig.enableDiscovery !== state.config.enableDiscovery ||
      nextConfig.deviceName !== state.config.deviceName

    this.persistState({
      ...state,
      config: nextConfig,
      ...(credentialsChanged ? { lastNotifiedFingerprint: null, dismissedFingerprint: null } : {})
    })
    this.lastError = null
    this.rebuildLocalManifest(false)

    if (!nextConfig.enabled) {
      this.clearTimers()
      await this.transport.stop()
      this.discoveredPeers.clear()
      this.peerStates.clear()
      this.peerManifestCache.clear()
      this.pendingChanges = []
      return this.emitSnapshot()
    }

    if (credentialsChanged) {
      this.discoveredPeers.clear()
      this.peerStates.clear()
      this.peerManifestCache.clear()
      this.pendingChanges = []
    }

    if (transportChanged || !this.transport.isRunning()) {
      await this.ensureTransportRunning()
    }

    this.rescheduleTimers(false)
    await this.checkNow(false)
    return this.buildSnapshot()
  }

  /**
   * 手动添加一个局域网对端地址（`IP` 或 `IP:端口`），用于公司跨网段或禁用广播时兜底。
   * @param rawAddress 用户输入的对端地址。
   * @returns 添加并检查后的最新状态快照。
   * @throws 地址格式无效时抛错。
   */
  public async addManualPeer(rawAddress: string): Promise<PluginSyncSnapshot> {
    const state = this.getSavedState()
    const parsed = parsePeerAddress(rawAddress, state.config.port || undefined)
    if (!parsed) {
      throw new Error('对端地址格式无效，请输入如 192.168.1.25:27183 的地址')
    }

    if (state.config.manualPeers.includes(parsed.normalized)) {
      return this.checkNow(false)
    }

    return this.updateConfig({
      manualPeers: [...state.config.manualPeers, parsed.normalized]
    })
  }

  /**
   * 移除一个手动添加的对端地址并重新核对变更。
   * @param rawAddress 待移除的对端地址。
   * @returns 移除后的最新状态快照。
   */
  public async removeManualPeer(rawAddress: string): Promise<PluginSyncSnapshot> {
    const state = this.getSavedState()
    const trimmed = rawAddress.trim().toLowerCase()
    const nextManualPeers = state.config.manualPeers.filter((item) => item !== trimmed)
    this.peerStates.delete(`manual:${trimmed}`)
    this.peerManifestCache.delete(`manual:${trimmed}`)
    return this.updateConfig({ manualPeers: nextManualPeers })
  }

  /**
   * 手动或定时向同组局域网设备拉取最新插件清单并计算新增/更新差异。
   * 绝不自动执行任何插件安装或卸载操作。
   * @param allowNotification 是否允许在发现新变更指纹时触发系统桌面通知。
   * @returns 检查完成后的状态快照。
   */
  public async checkNow(allowNotification = false): Promise<PluginSyncSnapshot> {
    const state = this.getSavedState()
    if (!state.config.enabled || !state.config.syncPassphrase) {
      this.pendingChanges = []
      this.lastError = null
      return this.emitSnapshot()
    }

    await this.enqueueCheck(async () => {
      await this.performCheckInternal(allowNotification)
    })

    return this.buildSnapshot()
  }

  /**
   * 执行用户在确认面板中勾选的新增安装或版本更新。
   * 仅同步新增和更新，不执行任何移除操作。
   * @param request 用户勾选确认的安装与更新插件名列表。
   * @returns 逐项执行结果及刷新后的状态快照。
   */
  public async applySelectedChanges(
    request: ApplyPluginSyncChangesRequest
  ): Promise<ApplyPluginSyncChangesResult> {
    if (!this.adapter) {
      return {
        success: false,
        appliedCount: 0,
        failedCount: 0,
        results: [],
        snapshot: this.buildSnapshot(),
        error: '插件同步宿主适配器尚未初始化'
      }
    }

    if (this.applying) {
      return {
        success: false,
        appliedCount: 0,
        failedCount: 0,
        results: [],
        snapshot: this.buildSnapshot(),
        error: '当前已有同步任务正在执行，请稍候'
      }
    }

    const state = this.getSavedState()
    const credentials = deriveSyncCredentials(state.config.syncPassphrase)
    if (!state.config.enabled || !credentials) {
      return {
        success: false,
        appliedCount: 0,
        failedCount: 0,
        results: [],
        snapshot: this.buildSnapshot(),
        error: '局域网插件互联未启用或未设置同步口令'
      }
    }

    // 先按已缓存对端差异筛选用户确认的条目，避免执行已过期的选择。
    const currentDiffMap = new Map<string, PluginSyncDiffItem>(
      this.pendingChanges.map((item) => [`${item.action}:${item.name}`, item])
    )
    const installTargets = dedupeNames(request.installNames)
      .map((name) => currentDiffMap.get(`install:${name}`))
      .filter((item): item is PluginSyncDiffItem => Boolean(item))
    const upgradeTargets = dedupeNames(request.upgradeNames)
      .map((name) => currentDiffMap.get(`upgrade:${name}`))
      .filter((item): item is PluginSyncDiffItem => Boolean(item))

    const orderedTargets = [...installTargets, ...upgradeTargets]
    if (orderedTargets.length === 0) {
      return {
        success: true,
        appliedCount: 0,
        failedCount: 0,
        results: [],
        snapshot: this.buildSnapshot()
      }
    }

    const results: ApplyPluginSyncItemResult[] = []
    this.applying = true
    this.suppressAutoUpdate = true
    this.emitSnapshot()

    try {
      for (const item of orderedTargets) {
        const result = await this.executeDiffItem(item, credentials.authToken)
        results.push(result)
      }
    } finally {
      this.suppressAutoUpdate = false
      this.applying = false
    }

    // 执行完成后刷新本机对外清单并重算剩余差异。
    this.rebuildLocalManifest(true)
    this.recomputePendingChangesFromCache()
    const current = this.getSavedState()
    const nextFingerprint = computeDiffFingerprint(this.pendingChanges)
    this.persistState({
      ...current,
      lastSyncedAt: this.env.now(),
      dismissedFingerprint: null,
      lastNotifiedFingerprint: nextFingerprint === null ? null : current.lastNotifiedFingerprint
    })
    this.emitSnapshot()

    const appliedCount = results.filter((item) => item.success).length
    const failedCount = results.length - appliedCount
    return {
      success: failedCount === 0,
      appliedCount,
      failedCount,
      results,
      snapshot: this.buildSnapshot()
    }
  }

  /**
   * 暂缓当前批次变更提醒（抑制同一指纹重复弹窗，不修改本机插件）。
   * @returns 更新后的状态快照。
   */
  public dismissPendingNotification(): PluginSyncSnapshot {
    const fingerprint = computeDiffFingerprint(this.pendingChanges)
    const state = this.getSavedState()
    this.persistState({
      ...state,
      dismissedFingerprint: fingerprint,
      lastNotifiedFingerprint: fingerprint
    })
    this.activeNotification?.close()
    this.activeNotification = null
    return this.emitSnapshot()
  }

  /**
   * 当本机新装或更新正式插件时自动更新本机对外公布的插件清单，并缓存本地私有安装包。
   * @param plugin 本机刚安装或更新完成的插件记录。
   * @param sourcePackagePath 若为本地包安装，传入原安装包路径以便局域网传输。
   * @returns 清单与缓存更新完成后的 Promise。
   */
  public async onLocalPluginUpserted(
    plugin: SyncableLocalPlugin,
    sourcePackagePath?: string
  ): Promise<void> {
    if (this.suppressAutoUpdate) return
    if (!plugin || plugin.isDevelopment) return
    if (!isSyncablePluginName(plugin.name, this.env.isBundledInternal)) return

    const state = this.getSavedState()
    if (!state.config.autoUpdateManifest) return

    // 本地导入的私有插件缓存一份原包到本机缓存目录，便于对端确认同步时直接拉取。
    if (inferLocalPluginSource(plugin) === 'local' && sourcePackagePath) {
      await this.cacheLocalPluginPackage(plugin.name, sourcePackagePath).catch((error) => {
        console.warn('[PluginSync] 缓存本地插件包失败:', error)
      })
    }

    this.rebuildLocalManifest(true)
    this.recomputePendingChangesFromCache()
    this.emitSnapshot()
  }

  /**
   * 当本机移除正式插件时自动更新本机对外公布的插件清单，并清理对应缓存包。
   * @param pluginName 本机刚移除的插件名。
   * @returns 清单与缓存清理完成后的 Promise。
   */
  public async onLocalPluginRemoved(pluginName: string): Promise<void> {
    if (this.suppressAutoUpdate) return
    if (!isSyncablePluginName(pluginName, this.env.isBundledInternal)) return

    const state = this.getSavedState()
    if (!state.config.autoUpdateManifest) return

    await this.removeCachedLocalPluginPackage(pluginName).catch(() => undefined)
    this.rebuildLocalManifest(true)
    this.recomputePendingChangesFromCache()
    this.emitSnapshot()
  }

  /**
   * 确保局域网 HTTP 服务与 UDP 自动发现按当前配置正常运行。
   * @returns 启动完成后结束的 Promise。
   * @throws 同步口令为空或端口启动失败时抛错。
   */
  private async ensureTransportRunning(): Promise<void> {
    const state = this.getSavedState()
    const credentials = deriveSyncCredentials(state.config.syncPassphrase)
    if (!credentials) {
      throw new Error('请先设置同步口令')
    }

    if (!this.localManifest) {
      this.rebuildLocalManifest(false)
    }

    await this.transport.start({
      host: this.env.bindHost ?? '0.0.0.0',
      port: state.config.port,
      enableDiscovery: state.config.enableDiscovery,
      discoveryPort: this.env.discoveryPort,
      deviceId: state.deviceId,
      deviceName: state.config.deviceName,
      groupHash: credentials.groupHash,
      authToken: credentials.authToken,
      getManifest: () => this.getCurrentLocalManifest(),
      resolveLocalPackage: (pluginName) => this.resolveLocalPackageForPeer(pluginName),
      onPeerDiscovered: (peer) => this.handlePeerDiscovered(peer)
    })
  }

  /**
   * 登记通过 UDP 局域网广播发现的同组对端设备。
   * @param peer 新发现的对端信息。
   * @returns 无返回值。
   */
  private handlePeerDiscovered(peer: DiscoveredLanPeer): void {
    const now = this.env.now()
    const existing = this.discoveredPeers.get(peer.deviceId)
    this.discoveredPeers.set(peer.deviceId, { ...peer, lastSeenAt: now })

    const prevState = this.peerStates.get(peer.deviceId)
    this.peerStates.set(peer.deviceId, {
      deviceId: peer.deviceId,
      deviceName: peer.deviceName,
      host: peer.host,
      port: peer.port,
      origin: 'discovered',
      online: prevState?.online ?? true,
      lastSeenAt: now,
      manifestUpdatedAt: prevState?.manifestUpdatedAt ?? null,
      pluginCount: prevState?.pluginCount ?? 0,
      lastError: prevState?.lastError ?? null
    })

    // 首次发现新设备时广播状态，方便设置页及时展示局域网设备。
    if (!existing) {
      this.emitSnapshot()
    }
  }

  /**
   * 执行一轮完整的局域网对端探测、清单拉取、差异计算与桌面提醒判定。
   * @param allowNotification 是否允许发出系统桌面通知。
   * @returns 检查结束后的 Promise。
   */
  private async performCheckInternal(allowNotification: boolean): Promise<void> {
    const state = this.getSavedState()
    const credentials = deriveSyncCredentials(state.config.syncPassphrase)
    if (!state.config.enabled || !credentials) return

    this.checking = true
    this.emitSnapshot()

    try {
      if (!this.transport.isRunning()) {
        await this.ensureTransportRunning()
      }

      // 若启用了 UDP 自动发现，先发一次广播并短暂等待局域网内设备回应。
      if (state.config.enableDiscovery) {
        this.transport.sendDiscoveryProbe()
        if (this.env.discoveryWaitMs > 0) {
          await sleep(this.env.discoveryWaitMs)
        }
      }

      const targets = this.collectPollTargets(state.config.manualPeers)
      const now = this.env.now()
      const freshManifestSources = new Map<string, PeerManifestSource>()

      await Promise.all(
        targets.map(async (target) => {
          try {
            const rawJson = await this.transport.fetchPeerManifest(
              target.host,
              target.port,
              credentials.authToken
            )
            const manifest = parsePeerPluginManifest(rawJson, this.env.isBundledInternal)
            // 忽略指向本机自己的手动地址，避免自我比对。
            if (manifest.deviceId === state.deviceId) {
              this.peerStates.delete(target.key)
              return
            }

            const peerKey = target.origin === 'manual' ? target.key : manifest.deviceId
            freshManifestSources.set(manifest.deviceId, {
              host: target.host,
              port: target.port,
              manifest
            })
            this.peerStates.set(peerKey, {
              deviceId: manifest.deviceId,
              deviceName: manifest.deviceName,
              host: target.host,
              port: target.port,
              origin: target.origin,
              online: true,
              lastSeenAt: now,
              manifestUpdatedAt: manifest.updatedAt,
              pluginCount: manifest.plugins.length,
              lastError: null
            })
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : '连接对端失败'
            const prev = this.peerStates.get(target.key)
            this.peerStates.set(target.key, {
              deviceId: prev?.deviceId ?? target.deviceId,
              deviceName: prev?.deviceName ?? target.deviceName,
              host: target.host,
              port: target.port,
              origin: target.origin,
              online: false,
              lastSeenAt: prev?.lastSeenAt ?? now,
              manifestUpdatedAt: prev?.manifestUpdatedAt ?? null,
              pluginCount: prev?.pluginCount ?? 0,
              lastError: message
            })
          }
        })
      )

      this.peerManifestCache.clear()
      for (const [deviceId, source] of freshManifestSources.entries()) {
        this.peerManifestCache.set(deviceId, source)
      }

      this.lastError = null
      this.recomputePendingChangesFromCache()

      const fingerprint = computeDiffFingerprint(this.pendingChanges)
      const latestState = this.getSavedState()
      let nextNotifiedFingerprint = latestState.lastNotifiedFingerprint

      const shouldNotify =
        allowNotification &&
        latestState.config.notifyOnChanges &&
        fingerprint !== null &&
        fingerprint !== latestState.lastNotifiedFingerprint &&
        fingerprint !== latestState.dismissedFingerprint

      if (shouldNotify) {
        nextNotifiedFingerprint = fingerprint
        this.notifyPendingChanges(this.pendingChanges)
      }
      if (fingerprint === null) {
        nextNotifiedFingerprint = null
      }

      this.persistState({
        ...latestState,
        lastCheckedAt: now,
        lastNotifiedFingerprint: nextNotifiedFingerprint,
        dismissedFingerprint: fingerprint === null ? null : latestState.dismissedFingerprint
      })
    } catch (error: unknown) {
      this.lastError = error instanceof Error ? error.message : '局域网检查失败'
      console.warn('[PluginSync] 局域网插件同步检查失败:', error)
    } finally {
      this.checking = false
      this.emitSnapshot()
    }
  }

  /**
   * 合并 UDP 自动发现的对端与手动添加的对端，并按 `host:port` 去重。
   * @param manualPeers 手动配置的对端地址列表。
   * @returns 待拉取的对端目标列表。
   */
  private collectPollTargets(manualPeers: string[]): Array<{
    key: string
    deviceId: string
    deviceName: string
    host: string
    port: number
    origin: 'discovered' | 'manual'
  }> {
    const seenEndpoints = new Set<string>()
    const targets: Array<{
      key: string
      deviceId: string
      deviceName: string
      host: string
      port: number
      origin: 'discovered' | 'manual'
    }> = []

    for (const peer of this.discoveredPeers.values()) {
      const endpoint = `${peer.host.toLowerCase()}:${peer.port}`
      if (seenEndpoints.has(endpoint)) continue
      seenEndpoints.add(endpoint)
      targets.push({
        key: peer.deviceId,
        deviceId: peer.deviceId,
        deviceName: peer.deviceName,
        host: peer.host,
        port: peer.port,
        origin: 'discovered'
      })
    }

    for (const raw of manualPeers) {
      const parsed = parsePeerAddress(raw)
      if (!parsed || seenEndpoints.has(parsed.normalized)) continue
      seenEndpoints.add(parsed.normalized)
      const key = `manual:${parsed.normalized}`
      const existing = this.peerStates.get(key)
      targets.push({
        key,
        deviceId: existing?.deviceId ?? key,
        deviceName: existing?.deviceName ?? parsed.normalized,
        host: parsed.host,
        port: parsed.port,
        origin: 'manual'
      })
    }

    return targets
  }

  /**
   * 按单条确认差异项执行安装或升级：市场与 npm 在线安装，本地私有插件直接走局域网传输。
   * @param item 待执行的差异项。
   * @param authToken 局域网对端认证令牌。
   * @returns 单条执行结果。
   */
  private async executeDiffItem(
    item: PluginSyncDiffItem,
    authToken: string
  ): Promise<ApplyPluginSyncItemResult> {
    if (!this.adapter) {
      return {
        action: item.action,
        name: item.name,
        title: item.title,
        success: false,
        error: '宿主适配器未就绪'
      }
    }

    if (!item.canApply) {
      return {
        action: item.action,
        name: item.name,
        title: item.title,
        success: false,
        error: item.reason || '该插件暂不支持自动同步'
      }
    }

    try {
      if (item.source === 'npm') {
        const result = await this.adapter.installFromNpm(
          item.npmPackage || item.name,
          Boolean(item.useChinaMirror)
        )
        return {
          action: item.action,
          name: item.name,
          title: item.title,
          success: Boolean(result.success),
          error: result.success ? undefined : result.error || 'npm 安装失败'
        }
      }

      if (item.source === 'local') {
        const downloadDir = path.join(this.env.getTempRootDir(), `plugin-sync-dl-${randomUUID()}`)
        try {
          // 本地私有插件直接通过局域网 HTTP 从来源设备拉取安装包后走标准安装流程。
          const downloadedPath = await this.transport.downloadPeerPackage(
            item.peerHost,
            item.peerPort,
            item.name,
            authToken,
            downloadDir
          )
          const installResult = await this.adapter.installFromPath(downloadedPath)
          if (installResult.success) {
            await this.cacheLocalPluginPackage(item.name, downloadedPath).catch(() => undefined)
          }
          return {
            action: item.action,
            name: item.name,
            title: item.title,
            success: Boolean(installResult.success),
            error: installResult.success ? undefined : installResult.error || '本地包安装失败'
          }
        } finally {
          await fs.rm(downloadDir, { recursive: true, force: true }).catch(() => undefined)
        }
      }

      const marketResult = await this.adapter.installFromMarket(item.name)
      return {
        action: item.action,
        name: item.name,
        title: item.title,
        success: Boolean(marketResult.success),
        error: marketResult.success ? undefined : marketResult.error || '插件市场安装失败'
      }
    } catch (error: unknown) {
      return {
        action: item.action,
        name: item.name,
        title: item.title,
        success: false,
        error: error instanceof Error ? error.message : '同步安装失败'
      }
    }
  }

  /**
   * 为信任对端解析本地私有插件的安装包文件：优先返回本机缓存原包，缺失时实时打包已安装实体。
   * @param pluginName 对端请求的插件名。
   * @returns 待发送的安装包载荷；非本地插件或未安装时返回 null。
   */
  private async resolveLocalPackageForPeer(
    pluginName: string
  ): Promise<LocalPackagePayload | null> {
    if (!isSyncablePluginName(pluginName, this.env.isBundledInternal)) return null

    const plugin = this.readLocalPlugins().find(
      (item) => !item.isDevelopment && item.name === pluginName
    )
    if (!plugin || inferLocalPluginSource(plugin) !== 'local') {
      return null
    }

    // 1. 优先复用本机缓存目录中的原 `.zpx` 或 `.zip` 安装包。
    const cacheDir = this.env.getPackageCacheDir()
    for (const ext of ['.zpx', '.zip'] as const) {
      const candidate = path.join(cacheDir, buildCacheFileName(pluginName, ext))
      if (fsSync.existsSync(candidate)) {
        return { filePath: candidate, ext }
      }
    }

    // 2. 兼容历史早年已安装的本地插件：从已安装实体实时打包临时 `.zip`。
    if (!plugin.path) return null
    return packInstalledLocalPluginToTempZip(
      plugin.path,
      plugin.storageKind,
      this.env.getTempRootDir()
    )
  }

  /**
   * 将本地导入的私有插件原始安装包缓存到本机目录，便于后续局域网直传。
   * @param pluginName 插件名。
   * @param sourcePackagePath 原始安装包路径。
   * @returns 缓存完成后结束的 Promise。
   */
  private async cacheLocalPluginPackage(
    pluginName: string,
    sourcePackagePath: string
  ): Promise<void> {
    if (!fsSync.existsSync(sourcePackagePath)) return
    const ext: '.zpx' | '.zip' =
      path.extname(sourcePackagePath).toLowerCase() === '.zip' ? '.zip' : '.zpx'
    const cacheDir = this.env.getPackageCacheDir()
    await fs.mkdir(cacheDir, { recursive: true })
    await this.removeCachedLocalPluginPackage(pluginName)
    const destination = path.join(cacheDir, buildCacheFileName(pluginName, ext))
    await fs.copyFile(sourcePackagePath, destination)
  }

  /**
   * 清理指定插件在本机缓存目录中的安装包副本。
   * @param pluginName 插件名。
   * @returns 清理完成后结束的 Promise。
   */
  private async removeCachedLocalPluginPackage(pluginName: string): Promise<void> {
    const cacheDir = this.env.getPackageCacheDir()
    for (const ext of ['.zpx', '.zip'] as const) {
      const candidate = path.join(cacheDir, buildCacheFileName(pluginName, ext))
      await fs.rm(candidate, { force: true }).catch(() => undefined)
    }
  }

  /**
   * 根据当前已安装插件重建本机对外清单，按需递增修订号并持久化。
   * @param bumpRevision 是否递增清单修订号。
   * @returns 重建后的本机插件清单。
   */
  private rebuildLocalManifest(bumpRevision: boolean): PluginSyncManifest {
    const state = this.getSavedState()
    const nextRevision = bumpRevision ? state.manifestRevision + 1 : state.manifestRevision
    if (bumpRevision) {
      this.persistState({ ...state, manifestRevision: nextRevision })
    }
    this.localManifest = createLocalPluginManifest(
      {
        deviceId: state.deviceId,
        deviceName: state.config.deviceName,
        revision: nextRevision,
        localPlugins: this.readLocalPlugins(),
        nowIso: new Date(this.env.now()).toISOString()
      },
      this.env.isBundledInternal
    )
    return this.localManifest
  }

  /**
   * 获取当前对外公布的本机清单；尚未初始化时自动构建。
   * @returns 本机最新对外清单。
   */
  private getCurrentLocalManifest(): PluginSyncManifest {
    if (!this.localManifest) {
      return this.rebuildLocalManifest(false)
    }
    return this.localManifest
  }

  /**
   * 依据已缓存的对端清单与当前本机已安装插件重新计算待确认差异（仅新增与更新）。
   * @returns 无返回值。
   */
  private recomputePendingChangesFromCache(): void {
    this.pendingChanges = computePeerSyncDiff(
      this.readLocalPlugins(),
      [...this.peerManifestCache.values()],
      this.env.isBundledInternal
    )
  }

  /**
   * 按配置重建后台 15 分钟（或自定义分钟）定时检查计划。
   * @param scheduleStartupCheck 是否在应用启动后延迟执行一次首次检查。
   * @returns 无返回值。
   */
  private rescheduleTimers(scheduleStartupCheck: boolean): void {
    this.clearTimers()
    if (!this.started) return
    const { config } = this.getSavedState()
    if (!config.enabled || !config.syncPassphrase) return

    const intervalMs = normalizePluginSyncIntervalMinutes(config.intervalMinutes) * 60 * 1000
    if (scheduleStartupCheck) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null
        void this.checkNow(true)
      }, this.env.startupDelayMs)
    }

    this.intervalTimer = setInterval(() => {
      void this.checkNow(true)
    }, intervalMs)
  }

  /**
   * 清理全部后台检查定时器。
   * @returns 无返回值。
   */
  private clearTimers(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
  }

  /**
   * 系统休眠唤醒后，若距上次检查已超过设定间隔，则立即执行一次局域网同步检查。
   * @returns 无返回值。
   */
  private readonly handlePowerResume = (): void => {
    const state = this.getSavedState()
    if (!state.config.enabled || !state.config.syncPassphrase) return
    const intervalMs = normalizePluginSyncIntervalMinutes(state.config.intervalMinutes) * 60 * 1000
    if (!state.lastCheckedAt || this.env.now() - state.lastCheckedAt >= intervalMs) {
      void this.checkNow(true)
    }
  }

  /**
   * 发送系统桌面通知提醒用户确认局域网发现的新增或更新插件。
   * @param diffs 待确认的新增/更新差异列表。
   * @returns 无返回值。
   */
  private notifyPendingChanges(diffs: PluginSyncDiffItem[]): void {
    const installCount = diffs.filter((item) => item.action === 'install').length
    const upgradeCount = diffs.filter((item) => item.action === 'upgrade').length

    const parts: string[] = []
    if (installCount > 0) parts.push(`新增 ${installCount} 个`)
    if (upgradeCount > 0) parts.push(`更新 ${upgradeCount} 个`)

    const title = '局域网设备有插件可同步'
    const body = `${parts.join('、')}，请点击查看并确认同步`

    const handleClick = (): void => {
      this.showSyncPage?.()
    }

    if (this.env.showNotification) {
      this.env.showNotification(title, body, handleClick)
      return
    }

    if (!Notification.isSupported()) return
    this.activeNotification?.close()
    const notice = new Notification({ title, body })
    this.activeNotification = notice
    notice.on('click', handleClick)
    notice.show()
  }

  /**
   * 读取本机已安装的插件列表。
   * @returns 本机插件记录数组。
   */
  private readLocalPlugins(): SyncableLocalPlugin[] {
    if (!this.adapter) return []
    const list = this.adapter.readInstalledPlugins()
    return Array.isArray(list) ? list : []
  }

  /**
   * 懒加载并规范化保存在设备库中的局域网同步状态。
   * @returns 当前进程缓存的同步状态。
   */
  private getSavedState(): SavedPluginSyncState {
    if (this.saved) return this.saved

    const raw = this.env.loadSavedState()
    const defaultName = this.env.getDefaultDeviceName()
    const defaults = createDefaultPluginSyncConfig(defaultName)
    const rawConfig = raw?.config
    const port =
      this.env.allowPortZero && rawConfig?.port === 0 ? 0 : normalizePluginSyncPort(rawConfig?.port)

    this.saved = {
      deviceId:
        typeof raw?.deviceId === 'string' && raw.deviceId.trim()
          ? raw.deviceId.trim()
          : randomUUID(),
      config: {
        enabled: Boolean(rawConfig?.enabled),
        deviceName:
          typeof rawConfig?.deviceName === 'string' && rawConfig.deviceName.trim()
            ? rawConfig.deviceName.trim()
            : defaults.deviceName,
        syncPassphrase:
          typeof rawConfig?.syncPassphrase === 'string' ? rawConfig.syncPassphrase.trim() : '',
        port,
        enableDiscovery: rawConfig?.enableDiscovery !== false,
        manualPeers: normalizeManualPeerList(rawConfig?.manualPeers, port),
        intervalMinutes: normalizePluginSyncIntervalMinutes(rawConfig?.intervalMinutes),
        autoUpdateManifest: rawConfig?.autoUpdateManifest !== false,
        notifyOnChanges: rawConfig?.notifyOnChanges !== false
      },
      manifestRevision:
        typeof raw?.manifestRevision === 'number' && Number.isInteger(raw.manifestRevision)
          ? raw.manifestRevision
          : 1,
      lastCheckedAt: typeof raw?.lastCheckedAt === 'number' ? raw.lastCheckedAt : null,
      lastSyncedAt: typeof raw?.lastSyncedAt === 'number' ? raw.lastSyncedAt : null,
      lastNotifiedFingerprint:
        typeof raw?.lastNotifiedFingerprint === 'string' ? raw.lastNotifiedFingerprint : null,
      dismissedFingerprint:
        typeof raw?.dismissedFingerprint === 'string' ? raw.dismissedFingerprint : null
    }
    return this.saved
  }

  /**
   * 将同步状态持久化到设备库并刷新内存缓存。
   * @param next 新的同步状态。
   * @returns 无返回值。
   */
  private persistState(next: SavedPluginSyncState): void {
    this.env.saveState(next)
    this.saved = next
  }

  /**
   * 串行化局域网检查任务，避免手动点击与定时任务并发重叠。
   * @param task 需要串行执行的检查任务。
   * @returns 任务完成后结束的 Promise。
   */
  private enqueueCheck(task: () => Promise<void>): Promise<void> {
    const run = this.checkQueue.then(task, task)
    this.checkQueue = run.catch(() => undefined)
    return run
  }

  /**
   * 构造对外暴露的局域网插件互联状态快照。
   * @returns 供设置页渲染使用的完整快照。
   */
  private buildSnapshot(): PluginSyncSnapshot {
    const state = this.getSavedState()
    const manifest = this.getCurrentLocalManifest()
    const peers = [...this.peerStates.values()].sort((left, right) => {
      if (left.online !== right.online) return left.online ? -1 : 1
      return left.deviceName.localeCompare(right.deviceName)
    })

    return {
      config: {
        ...state.config,
        manualPeers: [...state.config.manualPeers]
      },
      deviceId: state.deviceId,
      localAddresses: listLocalIpv4Addresses(),
      listeningPort: this.transport.getListeningPort(),
      serverRunning: this.transport.isRunning(),
      localPluginCount: manifest.plugins.length,
      manifestRevision: manifest.revision,
      manifestUpdatedAt: manifest.updatedAt,
      peers,
      checking: this.checking,
      applying: this.applying,
      lastCheckedAt: state.lastCheckedAt,
      lastSyncedAt: state.lastSyncedAt,
      lastError: this.lastError,
      pendingChanges: this.pendingChanges.map((item) => ({ ...item })),
      hasPendingChanges: this.pendingChanges.length > 0,
      diffFingerprint: computeDiffFingerprint(this.pendingChanges)
    }
  }

  /**
   * 构造最新快照并推送给所有注册的监听器。
   * @returns 最新状态快照。
   */
  private emitSnapshot(): PluginSyncSnapshot {
    const snapshot = this.buildSnapshot()
    this.env.onStateChanged?.(snapshot)
    this.onStateChangedListener?.(snapshot)
    return snapshot
  }
}

/**
 * 规范化并去重手动添加的对端地址列表。
 * @param list 原始地址列表。
 * @param defaultPort 默认端口号。
 * @returns 去重且合法的 `host:port` 字符串数组。
 */
function normalizeManualPeerList(list: unknown, defaultPort: number): string[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of list) {
    const parsed = parsePeerAddress(item, defaultPort || undefined)
    if (!parsed || seen.has(parsed.normalized)) continue
    seen.add(parsed.normalized)
    result.push(parsed.normalized)
  }
  return result
}

/**
 * 过滤并按原始顺序去重插件名称数组。
 * @param names 待去重的插件名数组。
 * @returns 去重后的有效插件名数组。
 */
function dedupeNames(names: unknown): string[] {
  if (!Array.isArray(names)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of names) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

/**
 * 异步延迟等待指定毫秒数。
 * @param ms 等待毫秒数。
 * @returns 计时结束后的 Promise。
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const pluginSyncManager = new PluginSyncManager()
export default pluginSyncManager
