import {
  dialog,
  ipcMain,
  powerMonitor,
  screen,
  type IpcMainEvent,
  type IpcMainInvokeEvent
} from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import databaseAPI from '../api/shared/database'
import windowManager from '../managers/windowManager'
import { RunnerGameManager } from './desktopPet/runnerGameManager'
import { CompanionManager } from './desktopPet/companionManager'
import { DshPetRuntime } from './desktopPet/dshPetRuntime'
import {
  legacyCompanionGeometry,
  legacyCompanionPosition,
  migrateDesktopCompanionSettings,
  type CompanionMigrationRecord
} from './desktopPet/companionMigration'
import { normalizeDesktopPetConfig, type PetSnapshot } from '../../shared/desktopPetTypes'
import type {
  CompanionConfigurationInput,
  CompanionConfigurationResult,
  CompanionConfigurationSnapshot
} from '../../shared/desktopCompanionContracts'

type SettingsEvent = IpcMainEvent | IpcMainInvokeEvent

/** 保留旧宿主入口标识，常驻伙伴只使用完整 dsh 引擎。 */
class FloatingBallManager {
  private enabled = false
  private letter = 'Z'
  private doubleClickCommand = ''
  private config = normalizeDesktopPetConfig(null)
  private error: string | null = null
  private initialized = false
  private quitting = false
  private locked = false
  private suspended = false
  private revision = 0
  private cleanupPromise: Promise<void> | null = null
  private migrationPromise: Promise<void> | null = null
  private authorizeSettings: ((event: SettingsEvent) => boolean) | null = null
  private deliveries = new Set<ReturnType<typeof setTimeout>>()
  private companion = new CompanionManager()
  private fullPet = new DshPetRuntime(
    /**
     * 接收沙箱提取的真实文件路径。
     * @param files 待验证文件路径。
     * @returns 交付安排完成后的 Promise。
     */
    (files) => this.handleFileDrop(files),
    /**
     * 兼容关闭动作只隐藏伙伴。
     * @returns 显示偏好保存后的 Promise。
     */
    () => this.setEnabled(false)
  )
  private runner = new RunnerGameManager({
    /**
     * 保留独立快跑的结算短评。
     * @param distance 本次距离。
     * @param bestBefore 之前成绩。
     * @returns 短评结果。
     */
    review: (distance, bestBefore) => this.companion.review(distance, bestBefore),
    /**
     * 结束过期游戏短评。
     * @returns 无返回值。
     */
    cancelReview: () => this.companion.cancel(),
    /**
     * 游戏准备完成时暂时隐藏，不保存显示偏好。
     * @returns 无返回值。
     */
    hide: () => {
      void this.fullPet.setSurfaceVisible(false).catch(console.error)
    },
    /**
     * 游戏结束后按最新偏好恢复。
     * @returns 无返回值。
     */
    restore: () => {
      if (!this.quitting) void this.syncFullPet().catch(console.error)
    },
    /**
     * 提示独立游戏启动失败。
     * @param message 失败说明。
     * @returns 无返回值。
     */
    failed: (message) => {
      if (!this.quitting)
        void dialog.showMessageBox({ type: 'info', title: 'CAI · 桌面快跑', message })
    }
  })

  /**
   * 注入宿主与可信设置插件身份检查。
   * @param authorize 授权函数。
   * @returns 无返回值。
   */
  public setSettingsAuthorizer(authorize: (event: SettingsEvent) => boolean): void {
    this.authorizeSettings = authorize
  }

  /**
   * 原子备份旧宿主配置后初始化，未启用的用户保持隐藏。
   * @returns 初始化完成后的 Promise。
   * @throws 迁移持久化失败时拒绝且不启动窗口。
   */
  public async init(): Promise<void> {
    if (this.initialized) return
    const current = databaseAPI.dbGet('settings-general') || {}
    const migration = migrateDesktopCompanionSettings(current, Date.now())
    if (migration.changed) {
      const result = databaseAPI.dbPut('settings-general', migration.settings)
      if (!result?.ok) throw new Error(result?.message || '伙伴配置迁移保存失败')
    }
    this.enabled = migration.settings.floatingBallEnabled === true
    this.config = normalizeDesktopPetConfig(migration.settings.desktopPet)
    this.letter =
      typeof migration.settings.floatingBallLetter === 'string'
        ? migration.settings.floatingBallLetter.slice(0, 8)
        : 'Z'
    this.doubleClickCommand =
      typeof migration.settings.floatingBallDoubleClickCommand === 'string'
        ? migration.settings.floatingBallDoubleClickCommand
        : ''
    // 持久化完成后才发布入口，失败不会留下半初始化的监听。
    this.setupIPC()
    this.initialized = true
    powerMonitor.on('suspend', this.onSuspend)
    powerMonitor.on('resume', this.onResume)
    powerMonitor.on('lock-screen', this.onLock)
    powerMonitor.on('unlock-screen', this.onUnlock)
    windowManager.setDesktopCompanionTrayItems(this.trayItems)
    if (this.enabled) void this.syncFullPet().catch(console.error)
  }

  /**
   * 动态生成唯一 CAI 托盘中的伙伴入口。
   * @returns 菜单项数组。
   */
  private trayItems = (): Electron.MenuItemConstructorOptions[] => [
    { label: this.enabled ? '隐藏桌面伙伴' : '显示桌面伙伴', click: this.toggleVisible },
    { label: '伙伴设置', click: this.openNativeSettings },
    { label: '对话与待办（兼容视图）', click: this.openCompatibility },
    { label: '桌面快跑', click: this.startRunner }
  ]
  /**
   * 从托盘切换显示偏好。
   * @returns 无返回值。
   */
  private toggleVisible = (): void => {
    void this.setEnabled(!this.enabled).catch(console.error)
  }
  /**
   * 从托盘进入 CAI 原生伙伴设置。
   * @returns 无返回值。
   */
  private openNativeSettings = (): void => {
    void windowManager.showSettings('DesktopCompanion').catch(console.error)
  }
  /**
   * 保留尚未替代的日常功能入口。
   * @returns 无返回值。
   */
  private openCompatibility = (): void => {
    void this.openFullPetSettings().catch(console.error)
  }

  /**
   * 验证旧设置 IPC 背后的可信顶层身份。
   * @param event 当前调用事件。
   * @returns 无返回值。
   * @throws 未授权或子 frame 时抛错。
   */
  private requireSettings(event: SettingsEvent): void {
    if (event.senderFrame !== event.sender.mainFrame || !this.authorizeSettings?.(event))
      throw new Error('伙伴设置调用未授权')
  }

  /**
   * 保留宿主兼容设置通道，不再接收旧 renderer 手势或采样。
   * @returns 无返回值。
   */
  private setupIPC(): void {
    ipcMain.handle(
      'floating-ball:set-enabled',
      /**
       * 校验并保存显示开关。
       * @param event 当前事件。
       * @param value 显示意图。
       * @returns 保存结果。
       * @throws 未授权或参数无效时抛错。
       */ (event, value: unknown) => {
        this.requireSettings(event)
        if (typeof value !== 'boolean') throw new Error('开关无效')
        return this.setEnabled(value)
      }
    )
    ipcMain.handle(
      'floating-ball:get-enabled',
      /**
       * 返回显示偏好。
       * @param event 当前事件。
       * @returns 显示开关。
       * @throws 未授权时抛错。
       */ (event) => {
        this.requireSettings(event)
        return this.enabled
      }
    )
    ipcMain.handle(
      'floating-ball:set-letter',
      /**
       * 保存历史字母字段。
       * @param event 当前事件。
       * @param letter 字母偏好。
       * @returns 保存结果。
       * @throws 未授权或参数无效时抛错。
       */ (event, letter: string) => {
        this.requireSettings(event)
        return this.setLetter(letter)
      }
    )
    ipcMain.handle(
      'floating-ball:get-letter',
      /**
       * 读取历史字母字段。
       * @param event 当前事件。
       * @returns 字母偏好。
       * @throws 未授权时抛错。
       */ (event) => {
        this.requireSettings(event)
        return this.letter
      }
    )
    ipcMain.handle(
      'floating-ball:set-double-click-command',
      /**
       * 保存历史双击目标，完整引擎手势保持原语义。
       * @param event 当前事件。
       * @param command 历史目标。
       * @returns 保存结果。
       * @throws 未授权或参数无效时抛错。
       */ (event, command: string) => {
        this.requireSettings(event)
        return this.setDoubleClickCommand(command)
      }
    )
    ipcMain.handle(
      'floating-ball:get-double-click-command',
      /**
       * 返回历史双击目标。
       * @param event 当前事件。
       * @returns 目标文本。
       * @throws 未授权时抛错。
       */ (event) => {
        this.requireSettings(event)
        return this.doubleClickCommand
      }
    )
  }

  /**
   * 合并设备设置，失败不发布新运行状态。
   * @param patch 待保存字段。
   * @returns 无返回值。
   * @throws 数据库写入失败时抛错。
   */
  private persist(patch: Record<string, unknown>): void {
    const current = databaseAPI.dbGet('settings-general') || {}
    const result = databaseAPI.dbPut('settings-general', { ...current, ...patch })
    if (!result?.ok) throw new Error(result?.message || '伙伴设置保存失败')
  }
  /**
   * 返回兼容宿主快照与真实加载错误。
   * @returns 配置快照。
   */
  public getSnapshot(): PetSnapshot {
    return {
      config: { ...this.config },
      letter: this.letter,
      error: this.error,
      idle: { action: 'idle', drink: 0, cycle: 0 }
    }
  }
  /**
   * 接收旧配置形状，只规范到完整引擎，不回落旧角色。
   * @param value 宿主配置草稿。
   * @returns 保存后的快照。
   * @throws 参数或持久化无效时抛错。
   */
  public setPetConfig(value: unknown): PetSnapshot {
    if (!this.initialized || this.quitting) throw new Error('伙伴迁移尚未完成，请重新读取伙伴设置')
    const input = value as Record<string, unknown> | null
    if (
      !input ||
      input.version !== 1 ||
      !['pet', 'ball'].includes(String(input.mode)) ||
      !['builtin-default', 'dsh-pet'].includes(String(input.petId)) ||
      !['small', 'medium', 'large'].includes(String(input.size)) ||
      typeof input.paused !== 'boolean' ||
      input.lookEnabled !== false ||
      (input.aiReactions !== undefined && typeof input.aiReactions !== 'boolean')
    )
      throw new Error('伙伴配置无效')
    const next = normalizeDesktopPetConfig(value)
    this.persist({ desktopPet: next })
    this.config = next
    this.error = null
    this.revision += 1
    void this.syncFullPet().catch(console.error)
    return this.getSnapshot()
  }
  /**
   * 隐藏保留后台已受理工作与独立游戏。
   * @param enabled 目标显示偏好。
   * @returns 保存结果。
   * @throws 参数、持久化或同步失败时抛错。
   */
  public async setEnabled(enabled: boolean): Promise<{ success: boolean }> {
    if (this.quitting) throw new Error('CAI 正在退出')
    if (!this.initialized) await this.init()
    if (typeof enabled !== 'boolean') throw new Error('开关无效')
    this.persist({ floatingBallEnabled: enabled })
    this.enabled = enabled
    this.revision += 1
    if (enabled) await this.syncFullPet()
    else {
      this.clearDeliveries()
      await this.fullPet.setSurfaceVisible(false)
    }
    windowManager.refreshTrayMenu()
    return { success: true }
  }
  /**
   * 查询显示偏好。
   * @returns 显示开关。
   */
  public isEnabled(): boolean {
    return this.enabled
  }
  /**
   * 保留旧字母，不创建旧窗口。
   * @param letter 旧字母文本。
   * @returns 保存结果。
   * @throws 参数或持久化无效时抛错。
   */
  public setLetter(letter: string): { success: boolean } {
    if (typeof letter !== 'string') throw new Error('字母无效')
    this.persist({ floatingBallLetter: letter.slice(0, 8) })
    this.letter = letter.slice(0, 8)
    return { success: true }
  }
  /**
   * 保留历史指令数据，完整引擎双击继续使用弹弓动作。
   * @param command 旧指令文本。
   * @returns 保存结果。
   * @throws 参数或持久化无效时抛错。
   */
  public setDoubleClickCommand(command: string): { success: boolean } {
    if (typeof command !== 'string') throw new Error('指令无效')
    this.persist({ floatingBallDoubleClickCommand: command })
    this.doubleClickCommand = command
    return { success: true }
  }

  /**
   * 准备后台服务并先交付系统门控，再执行可重入的几何迁移。
   * @returns 准备完成的 Promise。
   * @throws 退出中、启动或迁移失败时抛错。
   */
  private async prepareService(): Promise<void> {
    if (this.quitting) throw new Error('CAI 正在退出')
    // 启动失败后从明确入口重试备份，不能绕过迁移直接改引擎配置。
    if (!this.initialized) await this.init()
    if (this.quitting) throw new Error('CAI 正在退出')
    await this.fullPet.setSuppressed(this.locked || this.suspended)
    if (this.quitting) throw new Error('CAI 正在退出')
    await this.fullPet.setPaused(this.config.paused)
    if (this.quitting) throw new Error('CAI 正在退出')
    await this.fullPet.startService()
    // 退出会使 runtime 启动代次失效；这里不得继续创建页面或写迁移标记。
    if (this.quitting) throw new Error('CAI 正在退出')
    if (!this.migrationPromise)
      this.migrationPromise = this.migrateGeometry().catch(
        /**
         * 失败后保留备份并允许明确重试。
         * @param error 失败原因。
         * @returns 拒绝的 Promise。
         * @throws 保留原错误。
         */ (error: unknown) => {
          this.migrationPromise = null
          throw error
        }
      )
    await this.migrationPromise
    if (this.quitting) throw new Error('CAI 正在退出')
  }
  /**
   * 仅在没有既有主配置时映射旧画框和有效位置，保留已有多伙伴设置。
   * @returns 迁移或保留后结束的 Promise。
   * @throws 读取、写入或保存标记失败时拒绝，原备份保留。
   */
  private async migrateGeometry(): Promise<void> {
    const record = databaseAPI.dbGet('settings-general')?.desktopCompanionMigration as
      | CompanionMigrationRecord
      | undefined
    if (!record || record.geometryStatus !== 'pending') return
    const meta = (await this.fullPet.request('/config/meta')) as { user?: string }
    if (this.quitting) return
    if (typeof meta.user !== 'string' || !path.isAbsolute(meta.user))
      throw new Error('伙伴配置位置无效')
    try {
      await fs.stat(meta.user)
      if (!this.quitting)
        this.persist({
          desktopCompanionMigration: { ...record, geometryStatus: 'preserved-existing' }
        })
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const snapshot = await this.fullPet.getConfiguration()
    if (this.quitting) return
    const layer = snapshot.config.main
    const pet = layer?.pets?.[0]
    if (!pet) throw new Error('没有可迁移的默认伙伴')
    const geometry = legacyCompanionGeometry(record.previousDesktopPet)
    const value = structuredClone(layer)
    const migrated = value.pets![0]
    migrated.size = geometry.size
    delete migrated.sizePercent
    const position = record.previousPosition as { x?: unknown; y?: unknown } | null
    if (position && Number.isFinite(position.x) && Number.isFinite(position.y)) {
      const area = screen.getDisplayMatching({
        x: Number(position.x),
        y: Number(position.y),
        width: geometry.width,
        height: geometry.height
      }).workArea
      migrated.position = legacyCompanionPosition(
        { x: Number(position.x), y: Number(position.y) },
        geometry,
        area,
        screen.getPrimaryDisplay().workArea
      )
    }
    const result = await this.fullPet.saveConfiguration({
      revision: snapshot.revision,
      entry: 'main',
      value
    })
    if (this.quitting) return
    if (!result.ok) throw new Error(result.error)
    this.persist({
      desktopCompanionMigration: { ...record, geometryStatus: 'applied', targetPetId: pet.id }
    })
  }
  /**
   * 合并最新显示和系统意图，迟到结果不能污染新状态。
   * @returns 同步完成的 Promise。
   * @throws 当前代次失败时记录错误并抛出。
   */
  private async syncFullPet(): Promise<void> {
    const revision = ++this.revision
    try {
      if (this.quitting) return
      if (this.enabled) await this.prepareService()
      else {
        await this.fullPet.setSuppressed(this.locked || this.suspended)
        await this.fullPet.setPaused(this.config.paused)
      }
      if (revision !== this.revision || this.quitting) return
      await this.fullPet.setSurfaceVisible(
        this.enabled && !this.locked && !this.suspended && !this.runner.isActive()
      )
      if (revision === this.revision) this.error = null
    } catch (error) {
      if (revision !== this.revision || this.quitting) return
      this.error = error instanceof Error ? error.message : '伙伴服务启动失败'
      throw error
    }
  }
  /**
   * 挂起只抑制表现与新自主生成。
   * @returns 无返回值。
   */
  private onSuspend = (): void => {
    this.suspended = true
    this.clearDeliveries()
    void this.syncFullPet().catch(console.error)
  }
  /**
   * 解除挂起，锁屏门控独立保留。
   * @returns 无返回值。
   */
  private onResume = (): void => {
    this.suspended = false
    void this.syncFullPet().catch(console.error)
  }
  /**
   * 锁屏抑制表现，保持后台服务。
   * @returns 无返回值。
   */
  private onLock = (): void => {
    this.locked = true
    this.clearDeliveries()
    void this.syncFullPet().catch(console.error)
  }
  /**
   * 解锁按用户最新显示偏好恢复。
   * @returns 无返回值。
   */
  private onUnlock = (): void => {
    this.locked = false
    void this.syncFullPet().catch(console.error)
  }

  /**
   * 打开尚未替代的日常兼容功能，不隐式显示伙伴。
   * @returns 页面打开后的 Promise。
   * @throws 启动或迁移失败时抛错。
   */
  public async openFullPetSettings(): Promise<void> {
    await this.prepareService()
    await this.fullPet.openSettings()
  }
  /**
   * 读取统一配置快照，不改变显示偏好。
   * @returns 版本化配置。
   * @throws 服务或读取失败时抛错。
   */
  public async getCompanionConfiguration(): Promise<CompanionConfigurationSnapshot> {
    await this.prepareService()
    return this.fullPet.getConfiguration()
  }
  /**
   * 保存可信页面的版本化草稿。
   * @param input 配置与读取版本。
   * @returns 保存或冲突结果。
   * @throws 服务或参数无效时抛错。
   */
  public async saveCompanionConfiguration(
    input: CompanionConfigurationInput
  ): Promise<CompanionConfigurationResult> {
    await this.prepareService()
    return this.fullPet.saveConfiguration(input)
  }
  /**
   * 读取同一后台服务的全局待办。
   * @returns 服务原始响应。
   * @throws 服务不可用或正在退出时抛错。
   */
  public async listCompanionTodos(): Promise<unknown> {
    await this.prepareService()
    return this.fullPet.request('/todos')
  }
  /**
   * 在全局待办中新增一项。
   * @param input 已校验的内容和期限。
   * @returns 服务原始响应。
   * @throws 服务不可用或正在退出时抛错。
   */
  public async createCompanionTodo(input: { text: string; dueAt: number | null }): Promise<unknown> {
    await this.prepareService()
    return this.fullPet.request('/todos', 'POST', input)
  }
  /**
   * 更新一条已校验的全局待办。
   * @param id 已校验的待办标识。
   * @param patch 已校验的更新字段。
   * @returns 服务原始响应。
   * @throws 服务不可用或正在退出时抛错。
   */
  public async updateCompanionTodo(id: string, patch: Record<string, unknown>): Promise<unknown> {
    await this.prepareService()
    return this.fullPet.request(`/todos/${id}`, 'PATCH', patch)
  }
  /**
   * 删除一条已校验的全局待办。
   * @param id 已校验的待办标识。
   * @returns 服务原始响应。
   * @throws 服务不可用或正在退出时抛错。
   */
  public async removeCompanionTodo(id: string): Promise<unknown> {
    await this.prepareService()
    return this.fullPet.request(`/todos/${id}`, 'DELETE')
  }
  /**
   * 独立启动快跑，不要求旧角色窗口或显示开关存在。
   * @returns 无返回值。
   */
  public startRunner = (): void => {
    if (!this.quitting && !this.locked && !this.suspended)
      this.runner.open(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea)
  }

  /**
   * 验证真实文件后交付 CAI 文件匹配流程，过期交付作废。
   * @param value 沙箱提取的 OS 文件路径集合。
   * @returns 交付安排完成的 Promise。
   */
  private async handleFileDrop(value: unknown): Promise<void> {
    if (
      !Array.isArray(value) ||
      value.length > 100 ||
      !this.enabled ||
      this.locked ||
      this.suspended ||
      this.quitting
    )
      return
    const revision = this.revision
    const files: Array<{ path: string; name: string; isDirectory: boolean }> = []
    for (const item of value) {
      if (typeof item !== 'string' || !path.isAbsolute(item)) continue
      try {
        const info = await fs.stat(item)
        files.push({ path: item, name: path.basename(item), isDirectory: info.isDirectory() })
      } catch {
        /* 拖放期间消失的文件不交付。 */
      }
    }
    if (!files.length || revision !== this.revision || !this.enabled || this.quitting) return
    windowManager.showWindow()
    const timer = setTimeout(
      /**
       * 只交付同一显示代次的文件。
       * @returns 无返回值。
       */ () => {
        this.deliveries.delete(timer)
        if (revision === this.revision && !this.quitting)
          windowManager.getMainWindow()?.webContents.send('floating-ball-files', files)
      },
      500
    )
    this.deliveries.add(timer)
  }
  /**
   * 取消尚未交付的文件事件，不取消后台对话。
   * @returns 无返回值。
   */
  private clearDeliveries(): void {
    for (const timer of this.deliveries) clearTimeout(timer)
    this.deliveries.clear()
  }
  /**
   * 同步释放游戏与监听，再等待后台排空，退出重入共享同一结果。
   * @returns 后台清理完成的 Promise。
   * @throws 后台清理失败时拒绝，宿主资源仍已释放。
   */
  public cleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise
    this.quitting = true
    this.revision += 1
    this.clearDeliveries()
    this.runner.close()
    this.companion.cleanup()
    powerMonitor.removeListener('suspend', this.onSuspend)
    powerMonitor.removeListener('resume', this.onResume)
    powerMonitor.removeListener('lock-screen', this.onLock)
    powerMonitor.removeListener('unlock-screen', this.onUnlock)
    windowManager.setDesktopCompanionTrayItems(null)
    this.cleanupPromise = this.fullPet.shutdown()
    return this.cleanupPromise
  }
}

export default new FloatingBallManager()
