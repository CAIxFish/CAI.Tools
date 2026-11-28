import {
  Notification,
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
import { CompanionIdleController } from './desktopPet/companionIdle'
import {
  applyCompanionBaseline,
  legacyCompanionGeometry,
  legacyCompanionPosition,
  migrateDesktopCompanionSettings,
  resolveCompanionTarget,
  verifyCompanionBaseline,
  type CompanionMigrationRecord
} from './desktopPet/companionMigration'
import type { CompanionOfflineConfiguration } from './desktopPet/dshPetRuntime'
import { HOST_STORAGE_KEYS } from '../../shared/storageKeys'
import type { McpCompanionCueEvent } from '../../shared/mcp/mcpTypes'
import { mcpCompanionEvents } from './mcp/mcpCompanionEvents'
import { getZToolsRoot } from './appData/appDataPaths'
import {
  companionUserConfigPath,
  deleteCompanionSnapshot as deleteSnapshotFile,
  listCompanionSnapshots as listSnapshotFiles,
  restoreCompanionSnapshot as restoreSnapshotFile,
  type CompanionSnapshotEntry,
  type CompanionSnapshotRestoreResult
} from './desktopPet/companionSnapshots'
import { normalizeDesktopPetConfig, type PetSnapshot } from '../../shared/desktopPetTypes'
import type {
  CompanionConfigLayer,
  CompanionConfigurationInput,
  CompanionConfigurationResult,
  CompanionConfigurationSnapshot,
  CompanionPet,
  CompanionTodoChange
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
  private serviceStarted = false
  private cleanupPromise: Promise<void> | null = null
  private migrationPromise: Promise<void> | null = null
  private authorizeSettings: ((event: SettingsEvent) => boolean) | null = null
  private deliveries = new Set<ReturnType<typeof setTimeout>>()
  private idleTimer: ReturnType<typeof setInterval> | null = null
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
      this.sampleIdle()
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
  private idle = new CompanionIdleController({
    readIdleSeconds: () => powerMonitor.getSystemIdleTime(),
    nowMs: () => Date.now(),
    isAllowed: () =>
      !this.quitting &&
      this.enabled &&
      !this.locked &&
      !this.suspended &&
      !this.config.paused &&
      !this.runner.isActive() &&
      this.fullPet.canAutoSleep(),
    adapter: {
      listEligibleIds: () => this.fullPet.getAutoSleepAdapter()?.listEligibleIds() ?? [],
      enter: (petId, token, allowed) =>
        this.fullPet.getAutoSleepAdapter()?.enter(petId, token, allowed) ?? false,
      owns: (petId, token) => this.fullPet.getAutoSleepAdapter()?.owns(petId, token) ?? false,
      wake: (petId, token) => this.fullPet.getAutoSleepAdapter()?.wake(petId, token) ?? false
    }
  })

  /**
   * 采样系统输入，异常时不影响主程序与伙伴生命周期。
   * @returns 无返回值。
   */
  private sampleIdle(): void {
    try {
      this.idle.sample()
      void this.checkHiddenTodoReminders().catch(() => {})
    } catch (error) {
      console.warn('[DesktopPet] 空闲采样失败', error)
    }
  }

  /**
   * 注入宿主与可信设置插件身份检查。
   * @param authorize 授权函数。
   * @returns 无返回值。
   */
  private lastHiddenTodoCheck = 0

  /**
   * 角色在桌面隐藏时定期检查到期待办，通过系统通知提醒用户。
   * @returns 检查结束的 Promise。
   */
  private async checkHiddenTodoReminders(): Promise<void> {
    if (this.enabled || this.quitting || !this.serviceStarted) return
    const now = Date.now()
    if (now - this.lastHiddenTodoCheck < 30_000) return
    this.lastHiddenTodoCheck = now
    try {
      const raw = (await this.fullPet.request('/todos')) as {
        ok?: boolean
        todos?: Array<{
          id: string
          text: string
          dueAt: number | null
          done: boolean
          lastRemindedAt?: number
        }>
      }
      if (!raw?.ok || !Array.isArray(raw.todos)) return
      for (const todo of raw.todos) {
        if (todo.done || !todo.dueAt) continue
        if (todo.dueAt <= now) {
          const last = todo.lastRemindedAt ?? 0
          if (now - last > 5 * 60 * 1000) {
            new Notification({
              title: '伙伴待办提醒',
              body: `待办事项到期：${todo.text}`
            }).show()
            await this.fullPet.request(`/todos/${todo.id}`, 'PATCH', { lastRemindedAt: now })
            break
          }
        }
      }
    } catch {
      // 检查失败静默忽略
    }
  }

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
    // 旧 AI 反应文档只读归档，绝不把其中的 modelRef 当作聊天或碎碎念模型。
    const reactions = databaseAPI.dbGet(HOST_STORAGE_KEYS.desktopPetReactions)
    const migration = migrateDesktopCompanionSettings(current, Date.now(), { reactions })
    // 迁移判定必须可观测：输出原因与字段存在性，不输出任何凭据或模型值。
    console.info('[DesktopPet] 伙伴迁移判定', migration.report)
    let settings = migration.settings
    if (migration.changed) {
      const result = databaseAPI.dbPut('settings-general', settings)
      if (!result?.ok) throw new Error(result?.message || '伙伴配置迁移保存失败')
    } else if (
      current.desktopPet &&
      typeof current.desktopPet === 'object' &&
      Object.prototype.hasOwnProperty.call(current.desktopPet, 'aiReactions')
    ) {
      // 终态迁移默认不重写；这里只清理已退役 aiReactions，避免遗留值继续留在活跃配置。
      settings = { ...current, desktopPet: normalizeDesktopPetConfig(current.desktopPet) }
      const result = databaseAPI.dbPut('settings-general', settings)
      if (!result?.ok) throw new Error(result?.message || '桌面伙伴遗留字段清理失败')
    }
    this.enabled = settings.floatingBallEnabled === true
    this.config = normalizeDesktopPetConfig(settings.desktopPet)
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
    // 后台采样不阻止进程退出；隐藏或系统抑制时控制器冻结累计。
    this.idleTimer = setInterval(() => this.sampleIdle(), 1000)
    this.idleTimer.unref()
    powerMonitor.on('suspend', this.onSuspend)
    powerMonitor.on('resume', this.onResume)
    powerMonitor.on('lock-screen', this.onLock)
    powerMonitor.on('unlock-screen', this.onUnlock)
    mcpCompanionEvents.on('cue', this.onMcpCue)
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
   * 已退役的 `aiReactions` 不再校验或读取：旧调用方仍可携带，按契约接受并忽略。
   * @param value 宿主配置草稿。
   * @returns 保存后的快照。
   * @throws 参数或持久化无效时抛错。
   */
  public setPetConfig(value: unknown): PetSnapshot {
    if (!this.initialized || this.quitting) throw new Error('伙伴迁移尚未完成，请重新读取伙伴设置')
    const input = value as Record<string, unknown> | null
    // 白名单只校验仍被运行时消费的字段，退役键不得成为保存失败的新来源。
    if (
      !input ||
      input.version !== 1 ||
      !['pet', 'ball'].includes(String(input.mode)) ||
      !['builtin-default', 'dsh-pet'].includes(String(input.petId)) ||
      !['small', 'medium', 'large'].includes(String(input.size)) ||
      typeof input.paused !== 'boolean' ||
      input.lookEnabled !== false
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
    this.sampleIdle()
    this.revision += 1
    if (enabled) await this.syncFullPet()
    else {
      this.clearDeliveries()
      await this.fullPet.setSurfaceVisible(false)
      // 隐藏后再补写 display，失败时至少不会把已关闭的伙伴重新显示出来。
      await this.deriveCompanionDisplay(false)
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
   * 准备后台服务：先交付系统门控，再在引擎启动前完成显式基线，最后才启动引擎。
   * @returns 准备完成的 Promise。
   * @throws 退出中、基线或启动失败时抛错；基线失败时不启动，保持隐藏并可重试。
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
    if (!this.migrationPromise)
      this.migrationPromise = this.fullPet
        .openOfflineConfiguration()
        .then((config) => this.migrateGeometry(config))
        .catch(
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
    // 基线必须先落盘：引擎读到默认值就会启动碎碎念与余额轮询，失败时不得继续启动。
    await this.migrationPromise
    if (this.quitting) throw new Error('CAI 正在退出')
    await this.fullPet.startService()
    // 记录后台服务已就绪，后续显示派生才能在开关关闭时补写引擎层状态。
    this.serviceStarted = true
    // 退出会使 runtime 启动代次失效；这里不得继续创建页面或写迁移标记。
    if (this.quitting) throw new Error('CAI 正在退出')
  }
  /**
   * 仅在没有既有主配置时映射旧画框和有效位置；pending 重试时先校验再补写。
   * 读取与写入均走离线配置门面，保证基线先于引擎启动落盘。
   * @param config 启动前配置门面。
   * @returns 迁移或保留后结束的 Promise。
   * @throws 读取、写入或保存标记失败时拒绝，可恢复快照与 pending 记录保留。
   */
  private async migrateGeometry(config: CompanionOfflineConfiguration): Promise<void> {
    const record = databaseAPI.dbGet('settings-general')?.desktopCompanionMigration as
      | CompanionMigrationRecord
      | undefined
    if (!record || record.geometryStatus !== 'pending') return
    const meta = (await config.request('/config/meta')) as { user?: string }
    if (this.quitting) return
    if (typeof meta.user !== 'string' || !path.isAbsolute(meta.user))
      throw new Error('伙伴配置位置无效')
    const userPath = meta.user
    let userExists = false
    try {
      await fs.stat(userPath)
      userExists = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (this.quitting) return
    let snapshot: CompanionConfigurationSnapshot
    try {
      snapshot = await config.getConfiguration()
    } catch (error) {
      // 解析失败：不覆盖原文件，保留 pending 记录并提示用户选择恢复。
      this.persist({ desktopCompanionMigration: { ...record, reason: 'failed-parse' } })
      console.warn('[DesktopPet] 伙伴迁移读取失败，保留原配置', { reason: 'failed-parse' })
      throw error
    }
    if (this.quitting) return
    const layer = snapshot.config.main
    const pets = layer?.pets
    if (!Array.isArray(pets) || pets.length === 0) throw new Error('没有可迁移的默认伙伴')
    // 只有 id 唯一命中或单实例才能确定目标；歧义时禁止默认改 pets[0]。
    const target = resolveCompanionTarget(pets, record.targetPetId)
    if (target.status !== 'resolved') {
      this.persist({ desktopCompanionMigration: { ...record, reason: 'skipped-ambiguous' } })
      console.warn('[DesktopPet] 伙伴迁移跳过：无法唯一确定目标实例', {
        detail: target.detail,
        count: pets.length,
        targetPetId: typeof record.targetPetId === 'string' ? record.targetPetId : null
      })
      return
    }
    const geometry = legacyCompanionGeometry(record.previousDesktopPet)
    const position = record.previousPosition as { x?: unknown; y?: unknown } | null
    let mappedPosition: { corner: string; marginX: number; marginY: number } | undefined
    if (position && Number.isFinite(position.x) && Number.isFinite(position.y)) {
      const area = screen.getDisplayMatching({
        x: Number(position.x),
        y: Number(position.y),
        width: geometry.width,
        height: geometry.height
      }).workArea
      mappedPosition = legacyCompanionPosition(
        { x: Number(position.x), y: Number(position.y) },
        geometry,
        area,
        screen.getPrimaryDisplay().workArea
      )
    }
    // 显示开关是唯一真相；旧值只作归档，基线按当前开关显式派生 display。
    const displayEnabled = databaseAPI.dbGet('settings-general')?.floatingBallEnabled === true
    const baseline = applyCompanionBaseline(
      layer,
      { id: target.id, index: target.index },
      {
        legacySize: (record.previousDesktopPet as { size?: unknown } | null)?.size,
        displayEnabled,
        mappedPosition
      }
    )
    if (userExists) {
      // pending 重试必须先校验：已与显式基线一致时直接完成，不重复写 L2。
      const current = verifyCompanionBaseline(layer, { index: target.index }, baseline.expected)
      if (current.length === 0) {
        this.markApplied(record, target.id)
        return
      }
      // 从未写过 L2 的 pending 属于首次发现既有用户层，禁止覆盖，按保留处理。
      if (!record.baselineAttemptAt) {
        this.persist({
          desktopCompanionMigration: {
            ...record,
            geometryStatus: 'preserved-existing',
            reason: 'preserved-existing'
          }
        })
        console.info('[DesktopPet] 伙伴迁移保留已有配置', { targetPetId: record.targetPetId })
        return
      }
    }
    const stamp = isoFileStamp(Date.now())
    const pendingPath = `${userPath}.pending-${stamp}`
    let backupPath = record.baselineBackupSnapshot
    // 补写既有用户层前保留当前内容，校验失败时据此回溯。
    if (userExists) {
      backupPath = `${userPath}.bak-${stamp}`
      await fs.copyFile(userPath, backupPath)
    }
    if (this.quitting) return
    // 先写记录再写 L2：记录失败则整体不写，避免出现无标记的配置变更。
    const attemptAt = Date.now()
    this.persist({
      desktopCompanionMigration: {
        ...record,
        baselineAttemptAt: attemptAt,
        baselineBackupSnapshot: backupPath
      }
    })
    const result = await config.saveConfiguration({
      revision: snapshot.revision,
      entry: 'main',
      value: baseline.value
    })
    if (this.quitting) return
    if (!result.ok) throw new Error(result.error)
    // 校验前保留本次写入结果，保证校验失败现场可回溯。
    await fs.copyFile(userPath, pendingPath)
    if (this.quitting) return
    const saved = result.snapshot?.config.main ?? (await config.getConfiguration()).config.main
    const mismatches = verifyCompanionBaseline(saved, { index: target.index }, baseline.expected)
    if (mismatches.length) {
      this.persist({
        desktopCompanionMigration: {
          ...record,
          baselineAttemptAt: attemptAt,
          baselinePendingSnapshot: pendingPath,
          baselineBackupSnapshot: backupPath
        }
      })
      console.error('[DesktopPet] 伙伴基线校验失败', { fields: mismatches })
      throw new Error(`伙伴配置迁移校验失败: ${mismatches.join(',')}`)
    }
    this.persist({
      desktopCompanionMigration: {
        ...record,
        geometryStatus: 'applied',
        targetPetId: target.id,
        reason: record.reason === 'no-legacy' ? 'no-legacy' : 'legacy-host',
        baselineAttemptAt: attemptAt,
        baselinePendingSnapshot: pendingPath,
        baselineBackupSnapshot: backupPath
      }
    })
  }
  /**
   * 将迁移记录标记为已完成，保留已存在的快照与回滚字段。
   * @param record 当前 pending 记录。
   * @param petId 命中的目标实例 id。
   * @returns 无返回值。
   */
  private markApplied(record: CompanionMigrationRecord, petId: string): void {
    this.persist({
      desktopCompanionMigration: {
        ...record,
        geometryStatus: 'applied',
        targetPetId: petId,
        reason: record.reason === 'no-legacy' ? 'no-legacy' : 'legacy-host'
      }
    })
  }
  /**
   * 以 CAI 显示开关为唯一真相派生目标实例 display，并通过统一配置队列写回。
   * @param enabled 当前显示开关。
   * @returns 写回完成或无需更新时结束的 Promise。
   * @throws 服务未启动、读取失败、实例缺失或重试用尽时拒绝，避免状态静默分叉。
   */
  private async deriveCompanionDisplay(enabled: boolean): Promise<void> {
    // 从未启动的服务没有可写回的引擎层配置，首次基线由迁移入口负责。
    if (!this.serviceStarted) return
    const desired = enabled ? 'desktop' : 'none'
    // 读改写可能与其他入口竞争，按契约最多重试三次后仍冲突才失败。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await this.fullPet.getConfiguration()
      const layer = snapshot.config.main
      const pets = layer?.pets
      if (!Array.isArray(pets) || pets.length === 0) return
      const record = databaseAPI.dbGet('settings-general')?.desktopCompanionMigration as
        | CompanionMigrationRecord
        | undefined
      // 只有唯一目标才写 display；缺目标或多实例时宁可跳过，也不猜测 pets[0]。
      const resolution = resolveCompanionTarget(pets, record?.targetPetId)
      if (resolution.status !== 'resolved') {
        this.logAmbiguousDisplay(desired, resolution.detail, pets.length)
        return
      }
      const index = resolution.index
      const target = pets[index]
      if (!target) throw new Error('伙伴实例缺少有效 id')
      if (target.display === desired) return
      // 只改目标实例的 display，其余顶层与实例字段原样回传以保留上游扩展。
      const value = structuredClone(layer) as CompanionConfigLayer
      ;(value.pets as CompanionPet[])[index].display = desired
      const result = await this.fullPet.saveConfiguration({
        revision: snapshot.revision,
        entry: 'main',
        value
      })
      if (result.ok) return
      // 版本被其他写入推进时重读最新快照，开关仍是唯一意图来源。
      if (result.code !== 'conflict' || attempt === 2) throw new Error(result.error)
    }
  }
  /**
   * 记录可见性派生因目标不唯一而跳过的可观测告警，不落任何猜测写入。
   * @param desired 期望形态。
   * @param detail 歧义原因。
   * @param count 当前实例数量。
   * @returns 无返回值。
   */
  private logAmbiguousDisplay(desired: 'desktop' | 'none', detail: string, count: number): void {
    console.warn('[DesktopPet] 显示派生跳过：无法唯一确定目标实例', {
      desired,
      detail,
      count
    })
  }
  /**
   * 合并最新显示和系统意图，迟到结果不能污染新状态。
   * @returns 同步完成的 Promise。
   * @throws 当前代次失败时记录错误并抛出。
   */
  private async syncFullPet(): Promise<void> {
    this.sampleIdle()
    const revision = ++this.revision
    try {
      if (this.quitting) return
      if (this.enabled) await this.prepareService()
      else {
        await this.fullPet.setSuppressed(this.locked || this.suspended)
        await this.fullPet.setPaused(this.config.paused)
      }
      if (revision !== this.revision || this.quitting) return
      // 显示前以 CAI 开关重新派生 display，避免引擎层残留值决定是否有窗口。
      if (this.enabled) await this.deriveCompanionDisplay(true)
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
    this.sampleIdle()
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
    this.sampleIdle()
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
   * 供内部调用打开只读兼容页，不隐式显示伙伴。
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
   * 只读列出迁移与校验快照；不需要启动伙伴服务，配置损坏时仍可查看。
   * @returns 按时间倒序的快照描述。
   * @throws 数据根或快照目录不可读时抛错。
   */
  public async listCompanionSnapshots(): Promise<CompanionSnapshotEntry[]> {
    return listSnapshotFiles(companionUserConfigPath(getZToolsRoot()))
  }
  /**
   * 用指定快照恢复主配置：先备份当前层，再经引擎单一配置队列写回。
   * @param name 快照文件名，必须来自列表结果。
   * @returns 已恢复快照与恢复前备份路径。
   * @throws 未授权由 IPC 层拒绝；文件名非法、快照损坏、服务不可用或写入失败时抛错，且不删除源快照。
   */
  public async restoreCompanionSnapshot(name: string): Promise<CompanionSnapshotRestoreResult> {
    await this.prepareService()
    // 在备份前固定配置版本；期间任何入口写入都必须使恢复失败。
    const original = await this.fullPet.getConfiguration()
    return restoreSnapshotFile(
      companionUserConfigPath(getZToolsRoot()),
      name,
      /**
       * 用备份前版本执行条件恢复，冲突时保留其他入口的修改。
       * @param layer 快照解析出的用户层。
       * @returns 写入完成后的 Promise。
       * @throws 冲突或写入失败时抛错，源快照与恢复前备份保留。
       */
      async (layer) => {
        const result = await this.fullPet.restoreConfiguration({
          revision: original.revision,
          entry: 'main',
          value: layer
        })
        // 不重读并覆盖新版本；用户需重新确认恢复操作。
        if (!result.ok) throw new Error(result.error)
      }
    )
  }
  /**
   * 显式删除一个快照；不提供清空全部，也没有默认目标。
   * @param name 快照文件名，必须来自列表结果。
   * @returns 被删除的快照描述。
   * @throws 文件名非法、目标不是普通文件或删除失败时抛错，源快照保持原样。
   */
  public async deleteCompanionSnapshot(name: string): Promise<CompanionSnapshotEntry> {
    return deleteSnapshotFile(companionUserConfigPath(getZToolsRoot()), name)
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
  public async createCompanionTodo(input: {
    text: string
    dueAt: number | null
  }): Promise<unknown> {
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
   * 订阅后台服务的待办变更；不隐式启动服务，事件只来自成功落盘的写入。
   * @param listener 收到完整快照的回调。
   * @returns 取消订阅函数（幂等）。
   */
  public subscribeCompanionTodos(listener: (change: CompanionTodoChange) => void): () => void {
    return this.fullPet.subscribeCompanionTodos(listener)
  }

  /**
   * 读取指定伙伴的对话历史。
   * @param petId 伙伴标识（可选）。
   * @param rounds 读取轮数（默认 200）。
   * @returns 历史记录列表。
   */
  public async getCompanionChatHistory(
    petId?: string,
    rounds = 200
  ): Promise<Array<{ role: 'user' | 'assistant'; content: string; ts: number }>> {
    await this.prepareService()
    const targetPet = petId || (await this.fullPet.getDefaultPetId())
    return this.fullPet.readChatMessages(targetPet, rounds)
  }

  /**
   * 清空指定伙伴的对话历史。
   * @param petId 伙伴标识（可选）。
   * @returns 清空完成的 Promise。
   */
  public async clearCompanionChatHistory(petId?: string): Promise<void> {
    await this.prepareService()
    const targetPet = petId || (await this.fullPet.getDefaultPetId())
    await this.fullPet.clearChatMessages(targetPet)
  }

  /**
   * 发起桌面伙伴对话并流式返回正文增量，成功后将结果持久化至记忆。
   * @param options 请求参数（正文与可选伙伴 ID）。
   * @param signal 中止信号。
   * @param onChunk 增量文本回调。
   * @returns 完整回复正文。
   * @throws 模型未就绪、请求过于频繁或取消时抛错。
   */
  public async streamCompanionChat(
    options: { requestId: string; text: string; petId?: string },
    signal: AbortSignal,
    onChunk: (chunk: string) => void
  ): Promise<string> {
    await this.prepareService()
    const targetPet = options.petId || (await this.fullPet.getDefaultPetId())
    const modelService = this.fullPet.getModelService()
    if (!modelService) throw new Error('桌面伙伴模型服务未就绪')
    const persona = await this.fullPet.getPetPersona(targetPet)
    const history = await this.fullPet.readChatMessages(targetPet, 10)
    const contextMessages: Array<{ role: 'user' | 'assistant'; content: string }> = history.map(
      (m) => ({
        role: m.role,
        content: m.content
      })
    )
    contextMessages.push({ role: 'user', content: options.text })

    let fullText = ''
    const iterator = modelService.stream({
      system: persona,
      messages: contextMessages,
      signal
    })

    try {
      for await (const chunk of iterator) {
        if (signal.aborted) throw new Error('桌宠模型请求已取消')
        if (chunk.text) {
          fullText += chunk.text
          onChunk(chunk.text)
        }
      }
    } catch (error) {
      // 失败或取消时绝不写入未完成或伪造的正文
      throw error
    }

    // 最后一个增量之后发生的取消也不得落盘为完成回复。
    if (signal.aborted) throw new Error('桌宠模型请求已取消')
    if (fullText) {
      await this.fullPet.appendChatTurn(targetPet, options.text, fullText, signal)
    }
    return fullText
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
   * 响应来自 Desktop MCP Hub 的只读状态事件（纯状态驱动，不在桌宠上提供交互按钮）。
   * @param event MCP 审批等待或通知提示事件。
   * @returns 无返回值。
   */
  private readonly onMcpCue = (event: McpCompanionCueEvent): void => {
    if (this.quitting || this.locked || this.suspended) return
    if (event.type === 'approval-pending') {
      // 有桌面 MCP 审批待确认时，若伙伴处于自动睡眠则温和唤醒。
      if (this.enabled) {
        this.idle.reset()
      }
      return
    }
    if (event.type === 'tool-notify') {
      if (this.enabled) {
        this.idle.reset()
      } else {
        // 伙伴隐藏时回退到系统原生通知，确保外部 Agent 的任务完成提醒不丢失。
        new Notification({
          title: event.title,
          body: event.message
        }).show()
      }
    }
  }

  /**
   * 同步释放游戏与监听，再等待后台排空，退出重入共享同一结果。
   * @returns 后台清理完成的 Promise。
   * @throws 后台清理失败时拒绝，宿主资源仍已释放。
   */
  public cleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise
    this.quitting = true
    if (this.idleTimer) clearInterval(this.idleTimer)
    this.idleTimer = null
    this.idle.dispose()
    // 退出即将销毁整个引擎；仍未完成的条件唤醒需明确记录，不中断关闭。
    const pendingWake = this.idle.retryPendingWake()
    if (pendingWake) console.warn(`[DesktopPet] 退出前仍有 ${pendingWake} 个自动睡眠未能唤醒`)
    this.revision += 1
    this.clearDeliveries()
    this.runner.close()
    this.companion.cleanup()
    mcpCompanionEvents.removeListener('cue', this.onMcpCue)
    powerMonitor.removeListener('suspend', this.onSuspend)
    powerMonitor.removeListener('resume', this.onResume)
    powerMonitor.removeListener('lock-screen', this.onLock)
    powerMonitor.removeListener('unlock-screen', this.onUnlock)
    windowManager.setDesktopCompanionTrayItems(null)
    this.cleanupPromise = this.fullPet.shutdown()
    return this.cleanupPromise
  }
}

/**
 * 生成可用于 Windows 文件名的 ISO8601 时间戳（冒号与毫秒点替换为连字符）。
 * @param now 毫秒时间戳。
 * @returns 形如 2026-11-04T14-30-00-000Z 的文件名片段。
 */
function isoFileStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-')
}

export default new FloatingBallManager()
