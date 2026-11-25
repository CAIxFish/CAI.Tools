import { net, Notification, powerMonitor, shell } from 'electron'
import type { AgentUpdateRow, AgentUpdatesSnapshot } from '../../../shared/agentUpdates'
import lmdb from '../lmdb/lmdbInstance'
import {
  AGENT_CATALOG,
  compareAgentVersions,
  isAgentAppId,
  type AgentInstallation
} from './agentCatalog'
import { scanAgentInstallations, type AgentInventory } from './agentInventory'
import { queryAgentRelease } from './agentReleaseSources'

const STORE_KEY = 'ZTOOLS/agent-updates'
const CHECK_INTERVAL = 6 * 60 * 60 * 1000
const STARTUP_DELAY = 12_000

interface SavedAgentUpdates {
  autoCheck: boolean
  lastAttempt: number | null
  rows: AgentUpdateRow[]
  notified: Record<string, string>
}

class AgentUpdatesMonitor {
  private saved: SavedAgentUpdates | null = null
  private inventoryWarning = false
  private hasInventory = false
  private timer: ReturnType<typeof setInterval> | null = null
  private startup: ReturnType<typeof setTimeout> | null = null
  private active: Promise<void> | null = null
  private remoteCheck = false
  private pendingInventory = false
  private readonly lifetime = new AbortController()
  private showPage: (() => void) | null = null
  private notification: Notification | null = null

  /**
   * 读取一次本机设备库中的检查状态和通知历史。
   * @returns 本进程维护的版本监控状态。
   */
  private getSaved(): SavedAgentUpdates {
    if (this.saved) return this.saved
    const data = lmdb.get(STORE_KEY)?.data as Partial<SavedAgentUpdates> | undefined
    this.saved = {
      autoCheck: data?.autoCheck !== false,
      lastAttempt: typeof data?.lastAttempt === 'number' ? data.lastAttempt : null,
      rows: Array.isArray(data?.rows) ? data.rows.filter((row) => isAgentAppId(row?.id)) : [],
      notified: data?.notified ?? {}
    }
    return this.saved
  }

  /**
   * 把一轮待发布状态完整写入设备库后替换内存视图。
   * @param next 使用最新开关值和已检查数据的状态。
   * @returns 无返回值。
   * @throws 设备库写入失败时抛错并保留旧快照。
   */
  private persist(next: SavedAgentUpdates): void {
    const revision = lmdb.get(STORE_KEY)?._rev
    if (!lmdb.put({ _id: STORE_KEY, _rev: revision, data: next }).ok) {
      throw new Error('AI 应用更新记录保存失败')
    }
    this.saved = next
  }

  /**
   * 为正常启动的 Windows 实例注册定时检查和系统唤醒监听。
   * @param showPage 通知被点击时打开内置设置页。
   * @returns 无返回值。
   */
  public start(showPage: () => void): void {
    if (process.platform !== 'win32' || this.timer) return
    this.showPage = showPage
    // 等待宿主启动完成，再读取 Windows 安装登记和版本源。
    this.startup = setTimeout(this.runAutomatic, STARTUP_DELAY)
    this.timer = setInterval(this.runAutomatic, CHECK_INTERVAL)
    powerMonitor.on('resume', this.checkWhenDue)
  }

  /**
   * 撤销后台监控并终止当前远端查询，退出时不再写入设备库。
   * @returns 无返回值。
   */
  public stop(): void {
    this.lifetime.abort()
    if (this.startup) clearTimeout(this.startup)
    if (this.timer) clearInterval(this.timer)
    this.startup = this.timer = null
    if (this.showPage) powerMonitor.removeListener('resume', this.checkWhenDue)
    this.notification?.close()
    this.notification = null
    this.showPage = null
  }

  /**
   * 休眠唤醒时补查过期状态，复用正在执行的手动检查。
   * @returns 无返回值。
   */
  private readonly checkWhenDue = (): void => {
    const lastAttempt = this.getSaved().lastAttempt
    if (!lastAttempt || Date.now() - lastAttempt >= CHECK_INTERVAL) this.runAutomatic()
  }

  /**
   * 在用户启用后台检查时启动一次自动检查。
   * @returns 无返回值。
   */
  private readonly runAutomatic = (): void => {
    if (this.getSaved().autoCheck) void this.refresh(true, true)
  }

  /**
   * 复用已有应用事件更新安装状态，例如清除自行更新后的待更新项。
   * @param source 已去抖的快捷方式路径或 MSIX 包名。
   * @returns 无返回值。
   */
  public applicationsChanged(source: string): void {
    if (!this.showPage || !this.getSaved().autoCheck) return
    if (
      !/(?:DeepSeek Harness|Trae|Qoder|Antigravity).*\.lnk$|^OpenAI\.(?:Codex|ChatGPT-Desktop)_/i.test(
        source
      )
    )
      return
    if (this.active) this.pendingInventory = true
    else void this.refresh(false, false)
  }

  /**
   * 返回设置页所需的检查结果，首次打开时读取本地安装清单。
   * @returns 去除内部文件路径和通知历史后的状态快照。
   */
  public async inspect(): Promise<AgentUpdatesSnapshot> {
    if (!this.hasInventory && !this.active) await this.refresh(false, false)
    return this.snapshot()
  }

  /**
   * 由用户主动重新扫描并检查，不产生额外的系统通知。
   * @returns 本轮检查完成后的页面快照。
   */
  public async check(): Promise<AgentUpdatesSnapshot> {
    await this.refresh(true, false)
    return this.snapshot()
  }

  /**
   * 保存后台检查偏好，开启后按当前安装立即检查一次。
   * @param enabled 是否开启后台检查。
   * @returns 开关生效后的页面快照。
   * @throws 参数无效或设备库无法保存时抛错。
   */
  public setAutoCheck(enabled: unknown): AgentUpdatesSnapshot {
    if (typeof enabled !== 'boolean') throw new Error('后台检查设置无效')
    const saved = this.getSaved()
    if (saved.autoCheck !== enabled) {
      this.persist({ ...saved, autoCheck: enabled })
      if (enabled && this.showPage) this.runAutomatic()
    }
    return this.snapshot()
  }

  /**
   * 打开由主进程固定的厂商发布或商店页面。
   * @param id 设置页选中的已安装应用。
   * @returns 操作系统接收打开请求后的 Promise。
   * @throws 应用标识非法、已卸载或链接无法打开时抛错。
   */
  public async openUpdatePage(id: unknown): Promise<void> {
    if (!isAgentAppId(id) || !this.getSaved().rows.some((row) => row.id === id)) {
      throw new Error('未识别到此应用')
    }
    // 不接受设置页或更新源传入的可执行文件或地址。
    await shell.openExternal(AGENT_CATALOG[id].url)
  }

  /**
   * 生成设置页可读的检查状态。
   * @returns 当前开关、安装清单与检查进度。
   */
  private snapshot(): AgentUpdatesSnapshot {
    const { rows, autoCheck, lastAttempt } = this.getSaved()
    return {
      rows,
      autoCheck,
      lastAttempt,
      checking: this.active !== null,
      inventoryWarning: this.inventoryWarning
    }
  }

  /**
   * 合并并发扫描，确保手动检查不会被正在执行的本机刷新吞掉。
   * @param remote 是否同时检查远端版本。
   * @param notify 是否在本轮自动检查后弹出通知。
   * @returns 扫描以及状态发布完成后的 Promise。
   */
  private async refresh(remote: boolean, notify: boolean): Promise<void> {
    if (process.platform !== 'win32' || this.lifetime.signal.aborted) return
    if (this.active) {
      const wasRemote = this.remoteCheck
      await this.active
      if (remote && !wasRemote) await this.refresh(remote, notify)
      return
    }

    this.remoteCheck = remote
    const job = this.applyInventory(remote, notify).catch(
      /**
       * 保留上轮结果并让所有合并到本轮的调用安全退出。
       * @param error 本轮异常。
       * @returns 无返回值。
       */
      (error) => {
        if (!this.lifetime.signal.aborted) {
          this.inventoryWarning = true
          console.warn('[AgentUpdates] 检查状态保存失败', error)
        }
      }
    )
    this.active = job
    try {
      await job
    } finally {
      this.active = null
      this.remoteCheck = false
      if (this.pendingInventory) {
        this.pendingInventory = false
        void this.refresh(notify && this.getSaved().autoCheck, notify)
      }
    }
  }

  /**
   * 将本机和远端结果合并，单一渠道故障时保留其上次成功时间。
   * @param remote 是否执行网络查询。
   * @param notify 是否允许为新发现的候选发系统通知。
   * @returns 持久化结束后的 Promise。
   */
  private async applyInventory(remote: boolean, notify: boolean): Promise<void> {
    const signal = this.lifetime.signal
    let inventory: AgentInventory
    try {
      inventory = await scanAgentInstallations(signal)
    } catch {
      inventory = { installations: [], registryFailed: true, packagesFailed: true }
    }
    if (signal.aborted) return

    const oldRows = this.getSaved().rows
    const rows = await Promise.all(
      inventory.installations.map((app) =>
        this.checkInstallation(
          app,
          oldRows.find((row) => row.id === app.id),
          remote
        )
      )
    )
    if (signal.aborted) return

    // 采集失败时保留相关记录并显示状态未知，成功扫描确认卸载后才移除。
    for (const old of oldRows) {
      const packaged = old.id === 'chatgpt' || old.id === 'chatgpt-classic'
      if (!(packaged ? inventory.packagesFailed : inventory.registryFailed)) continue
      if (rows.some((row) => row.id === old.id)) continue
      rows.push({ ...old, availableVersion: null, status: 'unavailable' })
    }
    rows.sort((a, b) => Number(b.status === 'update') - Number(a.status === 'update'))
    this.inventoryWarning = inventory.registryFailed || inventory.packagesFailed
    this.hasInventory = true

    // 读取最新的开关值，允许用户在网络查询期间关闭通知。
    const saved = this.getSaved()
    const notified = { ...saved.notified }
    const updates: AgentUpdateRow[] = []
    // 如果扫描期间又收到了安装变更，等下一轮重新核对本机版本再提醒。
    if (
      remote &&
      notify &&
      !this.pendingInventory &&
      saved.autoCheck &&
      Notification.isSupported()
    ) {
      for (const row of rows) {
        if (row.status !== 'update' || !row.availableVersion) continue
        const key = `${row.id}/${row.channel}`
        const previous = notified[key]
        if (previous && compareAgentVersions(row.availableVersion, previous) <= 0) continue
        notified[key] = row.availableVersion
        updates.push(row)
      }
    }
    this.persist({ ...saved, rows, notified, lastAttempt: remote ? Date.now() : saved.lastAttempt })
    if (updates.length) this.notifyUpdates(updates)
  }

  /**
   * 判断一个安装的当前版本，必要时从已匹配的官方渠道查询。
   * @param app 本机安装信息。
   * @param previous 上轮对应应用的结果。
   * @param remote 是否执行网络查询。
   * @returns 该应用本轮的结果。
   */
  private async checkInstallation(
    app: AgentInstallation,
    previous: AgentUpdateRow | undefined,
    remote: boolean
  ): Promise<AgentUpdateRow> {
    const sameChannel = previous?.channel === app.channel
    const row: AgentUpdateRow = {
      id: app.id,
      name: AGENT_CATALOG[app.id].name,
      channel: app.channel,
      installedVersion: app.version,
      availableVersion: null,
      lastSuccessfulCheck: sameChannel ? previous.lastSuccessfulCheck : null,
      status: app.version ? 'unchecked' : 'unknown-version'
    }
    if (!app.version) return row
    if (!remote) {
      if (sameChannel && previous.installedVersion === app.version) return previous
      return row
    }
    try {
      const version = await queryAgentRelease(app, net.fetch, this.lifetime.signal)
      return {
        ...row,
        availableVersion: version,
        status: compareAgentVersions(version, app.version) > 0 ? 'update' : 'current',
        lastSuccessfulCheck: Date.now()
      }
    } catch (error) {
      if (!this.lifetime.signal.aborted) {
        console.warn(
          '[AgentUpdates] 版本查询失败',
          app.id,
          error instanceof Error ? error.message : error
        )
      }
      return { ...row, status: 'unavailable' }
    }
  }

  /**
   * 将本轮确认的新版本合并成一条系统通知。
   * @param updates 本轮首次提示的应用。
   * @returns 无返回值。
   */
  private notifyUpdates(updates: AgentUpdateRow[]): void {
    const first = updates[0]
    const notice = new Notification({
      title: updates.length === 1 ? `${first.name} 有新版本` : `${updates.length} 款 AI 应用有更新`,
      body:
        updates.length === 1
          ? `${first.installedVersion} → ${first.availableVersion}`
          : updates.map((row) => row.name).join('、')
    })
    this.notification?.close()
    this.notification = notice
    // 点击只打开统一设置页，更新交给应用自身的分发渠道。
    notice.on(
      'click',
      /**
       * 将通知交接给设置页。
       * @returns 无返回值。
       */
      () => this.showPage?.()
    )
    notice.show()
  }
}

export default new AgentUpdatesMonitor()
