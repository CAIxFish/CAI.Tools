import {
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  powerMonitor,
  screen,
  type IpcMainEvent,
  type IpcMainInvokeEvent
} from 'electron'
import { is } from '@electron-toolkit/utils'
import { promises as fs } from 'fs'
import path from 'path'
import databaseAPI from '../api/shared/database'
import windowManager from '../managers/windowManager'
import { getPreloadPath, getRendererPath } from '../utils/appBundlePath'
import { clampPetBounds } from './desktopPet/windowGeometry'
import { RunnerGameManager } from './desktopPet/runnerGameManager'
import { PetIdleCycle } from './desktopPet/idleCycle'
import { DSH_PET_HEAD, PetStrokeRecognizer } from './desktopPet/naturalInteraction'
import { CompanionManager } from './desktopPet/companionManager'
import { DshPetAiAdapter } from './desktopPet/dshPetAiAdapter'
import { DshPetRuntime } from './desktopPet/dshPetRuntime'
import { DSH_PET_BUBBLE_SPACE, getDesktopPetViewport } from '../../shared/desktopPetLayout'
import {
  normalizeDesktopPetConfig,
  type DesktopPetConfig,
  type PetIntent,
  type PetNaturalEvent,
  type PetSnapshot
} from '../../shared/desktopPetTypes'

type PetEvent = IpcMainEvent | IpcMainInvokeEvent

/** 管理球与宠物共用的浮窗、受控交互和设备配置。 */
class FloatingBallManager {
  private ballWindow: BrowserWindow | null = null
  private enabled = false
  private letter = 'Z'
  private doubleClickCommand = ''
  private config = normalizeDesktopPetConfig(null)
  private error: string | null = null
  private initialized = false
  private dragging: { x: number; y: number } | null = null
  private menuOpen = false
  private pressed = false
  private fileHover = false
  private masks: Uint8Array[] = []
  private frame = 0
  private lastGaze = ''
  private stroke = new PetStrokeRecognizer()
  private ignoring = false
  private poll: ReturnType<typeof setTimeout> | undefined
  private idlePoll: ReturnType<typeof setTimeout> | undefined
  private idleCycle = new PetIdleCycle(
    /**
     * 只在主进程读取系统鼠标与键盘的共同空闲时间。
     * @returns 系统空闲秒数；测试可以替换 powerMonitor 的来源。
     */
    () => powerMonitor.getSystemIdleTime(),
    Number(process.env.ZTOOLS_DESKTOP_PET_IDLE_SCALE || 1)
  )
  private deliveries = new Set<ReturnType<typeof setTimeout>>()
  private authorizeSettings: ((event: PetEvent) => boolean) | null = null
  private quitting = false
  private suspended = false
  private locked = false
  private companion = new CompanionManager()
  private dshAi = new DshPetAiAdapter()
  private fullPet = new DshPetRuntime(
    /**
     * 将完整桌宠接收的真实文件交给已有启动器流程。
     * @param files 真实 File 对应的路径列表。
     * @returns 文件验证及交付完成后的 Promise。
     */
    (files) => this.handleFileDrop(files),
    /**
     * 托盘关闭仅影响桌宠，不退出 CAI。
     * @returns 显示开关保存完成后的 Promise。
     */
    () => this.setEnabled(false)
  )
  private runner = new RunnerGameManager({
    /**
     * 将实际结算交给桌宠台词服务。
     * @param distance 本局距离。
     * @param bestBefore 之前纪录。
     * @returns 结算台词 Promise。
     */
    review: (distance, bestBefore) => this.companion.review(distance, bestBefore),
    /**
     * 新一局或退出时立即结束旧短评。
     * @returns 无返回值。
     */
    cancelReview: () => this.companion.cancel(),
    /**
     * 游戏准备完成后释放宠物手势并临时隐藏，不保存开关。
     * @returns 无返回值。
     */
    hide: () => {
      this.dragging = null
      this.pressed = this.fileHover = false
      for (const timer of this.deliveries) clearTimeout(timer)
      this.deliveries.clear()
      this.ballWindow?.hide()
    },
    /**
     * 按最新设置恢复桌宠，应用退出时不再显示。
     * @returns 无返回值。
     */
    restore: () => {
      if (!this.enabled || this.quitting) return
      // 游戏期间切换角色可能销毁旧浮窗，恢复时按最新配置补建页面。
      this.createBallWindow()
      this.fitWindow()
      this.ballWindow?.showInactive()
    },
    /**
     * 提示游戏失败，保留宠物素材状态以便重试。
     * @param message 可读错误说明。
     * @returns 无返回值。
     */
    failed: (message) => {
      if (!this.quitting)
        void dialog.showMessageBox({ type: 'info', title: '小屁豚 · 桌面快跑', message })
    }
  })

  /**
   * 注入设置授权检查，未注册时默认拒绝。
   * @param authorize 主窗口及已授权插件检查。
   * @returns 无返回值。
   */
  public setSettingsAuthorizer(authorize: (event: PetEvent) => boolean): void {
    this.authorizeSettings = authorize
  }

  /**
   * 注册浮窗通道并加载设备配置，不重复订阅。
   * @returns 初始化完成的 Promise。
   */
  public async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    this.setupIPC()
    const data = databaseAPI.dbGet('settings-general') || {}
    this.enabled = data.floatingBallEnabled === true
    this.letter =
      typeof data.floatingBallLetter === 'string' ? data.floatingBallLetter.slice(0, 8) : 'Z'
    this.doubleClickCommand =
      typeof data.floatingBallDoubleClickCommand === 'string'
        ? data.floatingBallDoubleClickCommand
        : ''
    this.config = normalizeDesktopPetConfig(data.desktopPet)
    screen.on('display-added', this.onDisplaysChanged)
    screen.on('display-removed', this.onDisplaysChanged)
    screen.on('display-metrics-changed', this.onDisplaysChanged)
    powerMonitor.on('suspend', this.onSuspend)
    powerMonitor.on('lock-screen', this.onLock)
    powerMonitor.on('resume', this.onResume)
    powerMonitor.on('unlock-screen', this.onUnlock)
    if (this.enabled) this.createBallWindow()
  }

  /**
   * 验证当前浮窗主 frame。
   * @param event IPC 事件。
   * @returns 是否可信。
   */
  private isPet(event: PetEvent): boolean {
    return (
      !!this.ballWindow &&
      event.sender === this.ballWindow.webContents &&
      event.senderFrame === event.sender.mainFrame
    )
  }

  /**
   * 验证设置入口来源。
   * @param event IPC 事件。
   * @returns 无返回值。
   * @throws 未授权调用时抛错。
   */
  private requireSettings(event: PetEvent): void {
    if (event.senderFrame !== event.sender.mainFrame || !this.authorizeSettings?.(event))
      throw new Error('浮窗设置调用未授权')
  }

  /**
   * 注册页面专用通道和兼容设置入口。
   * @returns 无返回值。
   */
  private setupIPC(): void {
    ipcMain.handle(
      'desktop-pet:ready',
      /**
       * 处理 desktop-pet:ready 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @returns 当前操作的处理结果。
       * @throws 调用身份不满足时拒绝请求。
       */
      (event) => {
        if (!this.isPet(event)) throw new Error('浮窗调用未授权')
        this.lastGaze = ''
        return this.getSnapshot()
      }
    )
    ipcMain.on(
      'desktop-pet:intent',
      /**
       * 处理 desktop-pet:intent 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @param intent 当前回调输入。
       * @returns 无返回值。
       */
      (event, intent: PetIntent) => {
        if (this.isPet(event)) this.handleIntent(intent)
      }
    )
    ipcMain.on(
      'desktop-pet:masks',
      /**
       * 处理 desktop-pet:masks 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @param data 当前回调输入。
       * @returns 无返回值。
       */
      (event, data) => {
        if (
          !this.isPet(event) ||
          !data ||
          data.width !== 48 ||
          data.height !== 64 ||
          !Array.isArray(data.masks) ||
          data.masks.length < 1 ||
          data.masks.length > 128 ||
          data.masks.some(
            /**
             * 判断当前元素是否触及输入校验边界。
             * @param mask 当前回调输入。
             * @returns 是否满足检查条件。
             */
            (mask: unknown) => !(mask instanceof Uint8Array) || mask.length !== 3072
          )
        )
          return
        this.masks = data.masks
      }
    )
    ipcMain.on(
      'desktop-pet:drop',
      /**
       * 处理 desktop-pet:drop 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @param paths 当前回调输入。
       * @returns 无返回值。
       */
      (event, paths: unknown) => {
        if (this.isPet(event)) void this.handleFileDrop(paths)
      }
    )
    ipcMain.handle(
      'floating-ball:set-enabled',
      /**
       * 处理 floating-ball:set-enabled 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @param enabled 当前回调输入。
       * @returns 当前操作的处理结果。
       * @throws 调用身份不满足时拒绝请求。
       */
      (event, enabled: unknown) => {
        this.requireSettings(event)
        if (typeof enabled !== 'boolean') throw new Error('开关无效')
        return this.setEnabled(enabled)
      }
    )
    ipcMain.handle(
      'floating-ball:get-enabled',
      /**
       * 处理 floating-ball:get-enabled 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @returns 当前操作的处理结果。
       */
      (event) => {
        this.requireSettings(event)
        return this.enabled
      }
    )
    ipcMain.handle(
      'floating-ball:set-letter',
      /**
       * 处理 floating-ball:set-letter 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @param letter 当前回调输入。
       * @returns 当前操作的处理结果。
       */
      (event, letter: string) => {
        this.requireSettings(event)
        return this.setLetter(letter)
      }
    )
    ipcMain.handle(
      'floating-ball:get-letter',
      /**
       * 处理 floating-ball:get-letter 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @returns 当前操作的处理结果。
       */
      (event) => {
        this.requireSettings(event)
        return this.letter
      }
    )
    ipcMain.handle(
      'floating-ball:set-double-click-command',
      /**
       * 处理 floating-ball:set-double-click-command 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @param command 当前回调输入。
       * @returns 当前操作的处理结果。
       */
      (event, command: string) => {
        this.requireSettings(event)
        return this.setDoubleClickCommand(command)
      }
    )
    ipcMain.handle(
      'floating-ball:get-double-click-command',
      /**
       * 处理 floating-ball:get-double-click-command 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @returns 当前操作的处理结果。
       */
      (event) => {
        this.requireSettings(event)
        return this.doubleClickCommand
      }
    )
  }

  /**
   * 执行白名单交互，先校验坐标与帧号。
   * @param intent 页面交互意图。
   * @returns 无返回值。
   */
  private handleIntent(intent: PetIntent): void {
    if (!intent || typeof intent !== 'object' || !this.ballWindow) return
    switch (intent.type) {
      case 'press': {
        this.pressed = intent.active === true
        if (this.pressed) {
          const resting = this.idleCycle.snapshot().action !== 'idle'
          this.interruptStroke()
          // 合成手势也视作明确的交互，取消尚未确认的饮用动作。
          this.idleCycle.reset()
          this.publishIdle()
          this.setIgnoring(false)
          if (resting) this.emitNatural('wake')
        }
        break
      }
      case 'fileHover':
        this.fileHover = intent.active === true
        if (this.fileHover) this.interruptStroke()
        if (this.fileHover) this.setIgnoring(false)
        break
      case 'click':
        this.handleBallClick()
        break
      case 'doubleClick':
        this.handleBallDoubleClick()
        break
      case 'contextMenu':
        this.interruptStroke()
        this.showContextMenu()
        break
      case 'dragStart': {
        if (!Number.isFinite(intent.x) || !Number.isFinite(intent.y)) return
        const bounds = this.ballWindow.getBounds()
        this.dragging = { x: intent.x - bounds.x, y: intent.y - bounds.y }
        this.interruptStroke()
        this.setIgnoring(false)
        break
      }
      case 'dragEnd': {
        const moved = this.dragging !== null
        this.pressed = false
        this.dragging = null
        this.fitWindow()
        this.savePosition()
        if (moved && intent.cancelled !== true) this.emitNatural('settle')
        break
      }
      case 'frame':
        if (
          Number.isInteger(intent.index) &&
          intent.index >= 0 &&
          intent.index < (this.config.petId === 'dsh-pet' ? 2 : this.masks.length)
        )
          this.frame = intent.index
        break
      case 'coffeeFinished':
        // 暂停、隐藏或交互期间不接收旧动画完成确认。
        if (
          this.canPollIdle() &&
          !this.pressed &&
          !this.dragging &&
          this.idleCycle.finish(intent.cycle, intent.drink)
        )
          this.publishIdle()
        break
      case 'failure':
        this.interruptStroke()
        this.error =
          typeof intent.message === 'string' ? intent.message.slice(0, 240) : '宠物加载失败'
        this.dragging = null
        this.resizeWindow()
        this.publish()
        break
    }
  }

  /**
   * 返回设置及运行时降级原因。
   * @returns 可序列化快照。
   */
  public getSnapshot(): PetSnapshot {
    return {
      config: { ...this.config },
      letter: this.letter,
      error: this.error,
      idle: this.idleCycle.snapshot()
    }
  }

  /**
   * 合并设备设置，数据库返回错误时不更新运行态。
   * @param patch 待合并字段。
   * @returns 无返回值。
   * @throws 写入失败时抛错。
   */
  private persist(patch: Record<string, unknown>): void {
    const data = databaseAPI.dbGet('settings-general') || {}
    const result = databaseAPI.dbPut('settings-general', { ...data, ...patch })
    if (!result?.ok) throw new Error(result?.message || '浮窗设置保存失败')
  }

  /**
   * 保存宠物设置，重新选择时允许重试素材加载。
   * @param value 设置页配置。
   * @returns 最新快照。
   * @throws 参数或持久化无效时抛错。
   */
  public setPetConfig(value: unknown): PetSnapshot {
    const data = value as DesktopPetConfig
    if (
      !data ||
      !['ball', 'pet'].includes(data.mode) ||
      !['small', 'medium', 'large'].includes(data.size) ||
      typeof data.paused !== 'boolean' ||
      data.version !== 1 ||
      !['builtin-default', 'dsh-pet'].includes(data.petId) ||
      (data.aiReactions !== undefined && typeof data.aiReactions !== 'boolean') ||
      data.lookEnabled !== false
    )
      throw new Error('宠物配置无效')
    const next = normalizeDesktopPetConfig(data)
    const rendererChanged =
      this.config.petId !== next.petId || (next.petId === 'dsh-pet' && this.error !== null)
    const geometryChanged =
      this.config.mode !== next.mode || this.config.size !== next.size || this.error !== null
    this.persist({ desktopPet: next })
    this.config = next
    this.interruptStroke()
    this.error = null
    // 完整桌宠独立管理多窗口；角色切换时先关闭另一种运行时。
    if (next.petId !== 'dsh-pet')
      void this.fullPet
        .update(false)
        .then(
          /**
           * 完整桌宠释放后恢复默认角色，防止无旧球窗口时遗漏重建。
           * @returns 无返回值。
           */
          () => {
            if (this.enabled && this.config.petId === 'builtin-default' && !this.quitting)
              this.createBallWindow()
          }
        )
        .catch(console.error)
    if (next.petId === 'dsh-pet') {
      if (this.ballWindow) this.destroyBallWindow()
      this.syncFullPet()
      return this.getSnapshot()
    }
    // 不同角色拥有独立页面与媒体资源；销毁旧页面后再恢复位置及受控 preload。
    if (rendererChanged && this.ballWindow) {
      this.savePosition()
      this.destroyBallWindow()
      if (this.enabled) this.createBallWindow()
    } else if (geometryChanged) {
      this.dragging = null
      this.resizeWindow()
    }
    this.publish()
    // 暂停取消系统采样，恢复时保留被冻结的循环进度。
    this.updateIdlePolling()
    return this.getSnapshot()
  }

  /**
   * 向页面发布配置。
   * @returns 无返回值。
   */
  private publish(): void {
    this.ballWindow?.webContents.send('desktop-pet:snapshot', this.getSnapshot())
  }

  /**
   * 判断当前是否允许采样系统空闲，游戏窗口不得驱动桌宠循环。
   * @returns 是否为可见、未暂停的有效宠物。
   */
  private canPollIdle(): boolean {
    return (
      !!this.ballWindow?.isVisible() &&
      this.enabled &&
      !this.quitting &&
      !this.suspended &&
      !this.locked &&
      this.config.mode === 'pet' &&
      !this.config.paused &&
      !this.error &&
      !this.runner.isActive()
    )
  }

  /**
   * 发布空闲动作，不重复发送完整配置以免重建画布。
   * @returns 无返回值。
   */
  private publishIdle(): void {
    this.ballWindow?.webContents.send('desktop-pet:idle', this.idleCycle.snapshot())
  }

  /**
   * 丢弃未完成的轻抚轨迹但保留冷却，避免状态切换拼接旧手势。
   * @returns 无返回值。
   */
  private interruptStroke(): void {
    this.stroke.sample(0, 0, performance.now(), false)
    this.dshAi.cancel()
  }

  /**
   * 交付已确认自然事件，用户开启 AI 后通过现有提供方补充有界短反馈。
   * @param kind 已由真实动作或状态变化确认的事件。
   * @returns 无返回值。
   */
  private emitNatural(kind: PetNaturalEvent): void {
    if (!this.canPollIdle()) return
    const source = this.ballWindow
    source?.webContents.send('desktop-pet:natural', kind)
    if (this.config.petId !== 'dsh-pet' || !this.config.aiReactions) return
    // 适配器持有取消代号；窗口、设置和运行状态仍须在异步交付前重新校验。
    void this.dshAi.react(kind).then(
      /**
       * 只将正文台词送往发起本次事件的有效窗口。
       * @param line 已过滤的台词；取消或模型不可用时为空。
       * @returns 无返回值。
       */
      (line) => {
        if (
          line &&
          source === this.ballWindow &&
          this.canPollIdle() &&
          this.config.petId === 'dsh-pet' &&
          this.config.aiReactions &&
          !this.dragging &&
          !this.menuOpen &&
          !this.fileHover
        )
          source?.webContents.send('desktop-pet:reaction', line)
      }
    )
  }

  /**
   * 锁屏或挂起时停止采样及 AI，防止在用户离开后交付过期反应。
   * @returns 无返回值。
   */
  private onSuspend = (): void => {
    this.suspended = true
    this.stopPetActivity()
    this.syncFullPet()
  }

  /**
   * 单独记录锁屏状态，系统恢复事件不得提前解除锁屏门控。
   * @returns 无返回值。
   */
  private onLock = (): void => {
    this.locked = true
    this.stopPetActivity()
    this.syncFullPet()
  }

  /**
   * 释放用户离开时的输入、识别状态和网络请求。
   * @returns 无返回值。
   */
  private stopPetActivity(): void {
    this.interruptStroke()
    clearTimeout(this.poll)
    clearTimeout(this.idlePoll)
    this.idleCycle.suspend()
    this.dragging = null
    this.pressed = this.fileHover = false
    this.ballWindow?.webContents.send('desktop-pet:reset-input')
  }

  /**
   * 恢复或解锁后重新采样，旧会话反馈保持取消。
   * @returns 无返回值。
   */
  private onResume = (): void => {
    this.suspended = false
    this.sampleCursor()
    this.updateIdlePolling()
    this.syncFullPet()
  }

  /**
   * 用户解锁后恢复可用采样，挂起状态仍由系统恢复事件解除。
   * @returns 无返回值。
   */
  private onUnlock = (): void => {
    this.locked = false
    this.sampleCursor()
    this.updateIdlePolling()
    this.syncFullPet()
  }

  /**
   * 在有效宠物窗口中每 750ms 采样一次，冻结期间不调用 powerMonitor。
   * @returns 无返回值。
   */
  private updateIdlePolling = (): void => {
    clearTimeout(this.idlePoll)
    if (!this.canPollIdle()) {
      this.idleCycle.suspend()
      return
    }
    // 拖动、按压和原生菜单优先于自动动作；结束后重新积累空闲时间。
    if (this.pressed || this.dragging || this.menuOpen || this.fileHover) this.idleCycle.suspend()
    else {
      const previous = this.idleCycle.snapshot().action
      if (this.idleCycle.sample()) {
        this.publishIdle()
        if (previous !== 'idle' && this.idleCycle.snapshot().action === 'idle')
          this.emitNatural('wake')
      }
    }
    this.idlePoll = setTimeout(this.updateIdlePolling, 750)
  }

  /**
   * 计算有效模式尺寸，为视频宠物保留顶部气泡区，错误时恢复球入口。
   * @returns DIP 尺寸。
   */
  private windowSize(): { width: number; height: number } {
    if (this.config.mode === 'ball' || this.error) return { width: 48, height: 48 }
    const width = { small: 96, medium: 144, large: 192 }[this.config.size]
    const height = Math.round((width * 4) / 3)
    // dsh 保留原画布尺寸；额外气泡区位于头顶，拖动仍使用原生窗口锚点。
    const reserveBubble = this.config.petId === 'dsh-pet'
    return {
      width: reserveBubble ? Math.round((height * 8) / 9) * 2 : width,
      height: height + (reserveBubble ? DSH_PET_BUBBLE_SPACE : 0)
    }
  }

  /**
   * 创建隔离浮窗并恢复屏幕内位置。
   * @returns 无返回值。
   */
  private createBallWindow(): void {
    if (this.config.petId === 'dsh-pet') {
      this.syncFullPet()
      return
    }
    // 重复启用设置不能让游戏中的宠物重新出现。
    if (this.runner.isActive()) return
    if (this.ballWindow) {
      this.ballWindow.showInactive()
      return
    }
    const area = screen.getPrimaryDisplay().workArea
    const saved = databaseAPI.dbGet('settings-general')?.floatingBallPosition
    const size = this.windowSize()
    const bounds = {
      ...size,
      x: area.x + area.width - size.width - 30,
      y: area.y + Math.floor(area.height / 2)
    }
    if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) {
      bounds.x = saved.x
      bounds.y = saved.y
    }
    const win = new BrowserWindow({
      ...bounds,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      type: 'panel',
      webPreferences: {
        preload: getPreloadPath('desktop-pet.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    })
    this.ballWindow = win
    this.ignoring = false
    this.fitWindow()
    win.setAlwaysOnTop(true, 'floating')
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true
    })
    win.webContents.setWindowOpenHandler(
      /**
       * 处理当前回调并同步桌面入口状态。
       * @returns 当前表达式的计算结果。
       */
      () => ({ action: 'deny' })
    )
    win.webContents.on(
      'will-navigate',
      /**
       * 处理 will-navigate 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @returns 当前表达式的计算结果。
       */
      (event) => event.preventDefault()
    )
    win.once(
      'ready-to-show',
      /**
       * 处理 ready-to-show 事件，维护对应的窗口或页面状态。
       * @returns 当前表达式的计算结果。
       */
      () => {
        if (!this.runner.isActive() && !this.quitting) win.showInactive()
      }
    )
    win.on(
      'hide',
      /**
       * 隐藏时立即中断手势与采样，不把跨隐藏边界的光标轨迹拼接为轻抚。
       * @returns 无返回值。
       */
      () => {
        clearTimeout(this.poll)
        clearTimeout(this.idlePoll)
        this.interruptStroke()
        this.pressed = this.fileHover = this.menuOpen = false
        // 显式清理不依赖 visibilitychange；快速隐藏再显示也不能留下待交付点击。
        win.webContents.send('desktop-pet:reset-input')
        // 隐藏（包括游戏）不推进循环；恢复时从正常待机重新开始。
        this.idleCycle.reset()
        this.idleCycle.suspend()
        this.publishIdle()
        this.dragging = null
      }
    )
    win.on(
      'show',
      /**
       * 恢复光标采样和系统空闲循环。
       * @returns 无返回值。
       */
      () => {
        // 两种采样采用独立时钟，避免以光标高频采样调用系统空闲 API。
        this.sampleCursor()
        this.updateIdlePolling()
      }
    )
    win.on(
      'close',
      /**
       * 处理 close 事件，维护对应的窗口或页面状态。
       * @param event 当前事件及其调用上下文。
       * @returns 无返回值。
       */
      (event) => {
        // 日常关闭仍保持浮窗常驻；退出清理必须放行窗口销毁，避免阻塞应用退出。
        if (this.enabled && !this.quitting) event.preventDefault()
      }
    )
    // 页面主动请求快照，避免 did-finish-load 之前的配置消息丢失。
    const page = 'desktop-pet.html'
    const loading =
      is.dev && process.env.ELECTRON_RENDERER_URL
        ? win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/${page}`)
        : win.loadFile(getRendererPath(page))
    void loading.catch(
      /**
       * 处理异步失败并记录可恢复的错误状态。
       * @param error 当前回调输入。
       * @returns 无返回值。
       */
      (error) => {
        console.error('[DesktopPet] 页面加载失败', error)
        this.error = '浮窗页面加载失败，请重启应用'
      }
    )
  }

  /**
   * 调整尺寸后夹取并保存最终位置，再恢复点击。
   * @returns 无返回值。
   */
  private resizeWindow(): void {
    if (!this.ballWindow) return
    this.ballWindow.setBounds({ ...this.ballWindow.getBounds(), ...this.windowSize() })
    this.fitWindow()
    // 大尺寸可能被工作区边界推移，重启时必须恢复夹取后的实际位置。
    this.savePosition()
    this.setIgnoring(false)
  }

  /**
   * 屏幕变化后恢复可操作位置。
   * @returns 无返回值。
   */
  private onDisplaysChanged = (): void => {
    this.interruptStroke()
    this.fitWindow()
    this.savePosition()
  }

  /**
   * 用当前工作区夹取窗口。
   * @returns 无返回值。
   */
  private fitWindow(): void {
    if (!this.ballWindow) return
    const primary = screen.getPrimaryDisplay()
    const areas = [
      primary,
      ...screen.getAllDisplays().filter(
        /**
         * 筛选需要处理的显示器。
         * @param display 当前回调输入。
         * @returns 是否保留当前元素。
         */
        (display) => display.id !== primary.id
      )
    ].map(
      /**
       * 转换当前元素，构造后续处理需要的数据。
       * @param display 当前回调输入。
       * @returns 转换后的元素。
       */
      (display) => display.workArea
    )
    this.ballWindow.setBounds(clampPetBounds(this.ballWindow.getBounds(), areas), false)
  }

  /**
   * 仅在命中改变时调用鼠标穿透接口。
   * @param ignore 是否穿透。
   * @returns 无返回值。
   */
  private setIgnoring(ignore: boolean): void {
    if (!this.ballWindow || ignore === this.ignoring) return
    this.ignoring = ignore
    this.ballWindow.setIgnoreMouseEvents(ignore, { forward: true })
  }

  /**
   * 用实际画布区域更新拖动、视线及透明命中，排除气泡区并在远离时降低采样频率。
   * @returns 无返回值。
   */
  private sampleCursor = (): void => {
    clearTimeout(this.poll)
    const win = this.ballWindow
    if (!win || win.isDestroyed() || !win.isVisible() || this.suspended || this.locked) {
      this.interruptStroke()
      return
    }
    const cursor = screen.getCursorScreenPoint()
    if (this.dragging) {
      const current = win.getBounds()
      const target = {
        x: Math.round(cursor.x - this.dragging.x),
        y: Math.round(cursor.y - this.dragging.y),
        ...this.windowSize()
      }
      // 不继承原生移窗后的尺寸偏差；光标停止时避免重复提交窗口布局。
      if (
        current.x !== target.x ||
        current.y !== target.y ||
        current.width !== target.width ||
        current.height !== target.height
      )
        win.setBounds(target, false)
    }
    const bounds = win.getBounds()
    // 先扣除头顶文字区偏移，alpha 掩码和抚摸坐标才与原始宠物画布一致。
    const viewport = getDesktopPetViewport(
      bounds,
      this.config.mode === 'pet' && this.config.petId === 'dsh-pet' && !this.error
    )
    const x = cursor.x - bounds.x - viewport.x
    const y = cursor.y - bounds.y - viewport.y
    // 复用命中采样，仅发送变化的相对方向；暂停时停止眼睛跟随。
    if (this.config.mode === 'pet' && !this.error && !this.config.paused) {
      const dx = (x - viewport.width * (104 / 192)) / (viewport.width * 1.5)
      const dy = (y - viewport.height * (157 / 256)) / (viewport.height * 1.5)
      const length = Math.max(1, Math.hypot(dx, dy))
      const gaze = {
        x: Math.round((dx / length) * 20) / 20,
        y: Math.round((dy / length) * 20) / 20
      }
      const key = `${gaze.x},${gaze.y}`
      if (key !== this.lastGaze) {
        this.lastGaze = key
        win.webContents.send('desktop-pet:gaze', gaze)
      }
    } else this.lastGaze = ''
    // 即使首帧掩码尚未发布，文字区也不能拦截桌面鼠标或形成可抚摸区域。
    const inside = x >= 0 && y >= 0 && x < viewport.width && y < viewport.height
    if (!inside) this.fileHover = false
    let hit = inside
    const mask = this.masks[this.config.petId === 'dsh-pet' ? 0 : this.frame]
    if (inside && this.config.mode === 'pet' && !this.error && mask) {
      hit = false
      const mx = Math.floor((x * 48) / viewport.width)
      const my = Math.floor((y * 64) / viewport.height)
      const radius = Math.max(1, Math.ceil((2 * 48) / viewport.width))
      for (let dy = -radius; dy <= radius && !hit; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          if (
            mx + dx >= 0 &&
            mx + dx < 48 &&
            my + dy >= 0 &&
            my + dy < 64 &&
            mask[(my + dy) * 48 + mx + dx] > 0
          ) {
            hit = true
            break
          }
        }
      }
    }
    // 图集限定待机/张望帧；视频由页面声明当前是否为待机，仍须实际 alpha 命中。
    const eligible =
      hit &&
      !!mask &&
      this.canPollIdle() &&
      (this.config.petId === 'dsh-pet' ? this.frame === 0 : this.frame < 8 || this.frame >= 72) &&
      !this.pressed &&
      !this.dragging &&
      !this.menuOpen &&
      !this.fileHover
    if (
      this.stroke.sample(
        (x * 192) / viewport.width,
        (y * 256) / viewport.height,
        performance.now(),
        eligible,
        this.config.petId === 'dsh-pet' ? DSH_PET_HEAD : undefined
      )
    ) {
      this.idleCycle.reset()
      this.publishIdle()
      this.emitNatural('stroke')
    }
    // 按下与系统拖放悬停期间固定命中，避免动画轮廓变化打断手势。
    this.setIgnoring(!(hit || this.dragging || this.menuOpen || this.pressed || this.fileHover))
    const near =
      x > -64 - viewport.x &&
      y > -64 - viewport.y &&
      x < bounds.width + 64 - viewport.x &&
      y < bounds.height + 64 - viewport.y
    this.poll = setTimeout(this.sampleCursor, near ? 16 : 33)
  }

  /**
   * 切换主窗口可见性。
   * @returns 无返回值。
   */
  private handleBallClick(): void {
    const win = windowManager.getMainWindow()
    if (!win) return
    if (win.isVisible()) windowManager.hideWindow(false)
    else windowManager.showWindow()
  }

  /**
   * 跟踪延迟交付，关闭浮窗时可统一取消。
   * @param callback 交付操作。
   * @param delay 等待主窗口焦点处理的毫秒数。
   * @returns 无返回值。
   */
  private deliver(callback: () => void, delay: number): void {
    const timer = setTimeout(
      /**
       * 完成延迟操作并清理对应计时状态。
       * @returns 无返回值。
       */
      () => {
        this.deliveries.delete(timer)
        callback()
      },
      delay
    )
    this.deliveries.add(timer)
  }

  /**
   * 执行双击目标，未配置时只切换一次。
   * @returns 无返回值。
   */
  private handleBallDoubleClick(): void {
    if (!this.doubleClickCommand) {
      this.handleBallClick()
      return
    }
    const command = this.doubleClickCommand
    windowManager.showWindow()
    this.deliver(
      /**
       * 处理当前回调并同步桌面入口状态。
       * @returns 当前表达式的计算结果。
       */
      () =>
        windowManager
          .getMainWindow()
          ?.webContents.send('floating-ball-double-click-command', command),
      100
    )
  }

  /**
   * 验证系统文件路径后交付主窗口。
   * @param value 从真实 File 对象取得的路径列表。
   * @returns 交付安排完成的 Promise。
   */
  private async handleFileDrop(value: unknown): Promise<void> {
    if (!Array.isArray(value) || value.length > 100) return
    const source = this.ballWindow
    const files: Array<{ path: string; name: string; isDirectory: boolean }> = []
    for (const item of value) {
      if (typeof item !== 'string' || !path.isAbsolute(item)) continue
      try {
        const stat = await fs.stat(item)
        files.push({ path: item, name: path.basename(item), isDirectory: stat.isDirectory() })
      } catch {
        /* 拖放期间已删除的文件不再交付。 */
      }
    }
    if (!files.length || source !== this.ballWindow || !this.enabled) return
    windowManager.showWindow()
    this.deliver(
      /**
       * 处理当前回调并同步桌面入口状态。
       * @returns 当前表达式的计算结果。
       */
      () => windowManager.getMainWindow()?.webContents.send('floating-ball-files', files),
      500
    )
  }

  /**
   * 保存位置，失败时保留可用窗口并记录原因。
   * @returns 无返回值。
   */
  private savePosition(): void {
    if (!this.ballWindow) return
    const { x, y } = this.ballWindow.getBounds()
    try {
      this.persist({ floatingBallPosition: { x, y } })
    } catch (error) {
      console.error('[DesktopPet] 位置保存失败', error)
    }
  }

  /**
   * 显示游戏及窗口管理入口，菜单期间保持鼠标事件。
   * @returns 无返回值。
   */
  private showContextMenu(): void {
    if (!this.ballWindow) return
    this.dragging = null
    this.menuOpen = true
    this.setIgnoring(false)
    // 情感互动由动作和行为触发，菜单只提供功能入口。
    const menu = Menu.buildFromTemplate([
      {
        label: '开始桌面快跑',
        enabled: this.config.mode === 'pet' && !this.error,
        /**
         * 从当前宠物所在屏幕进入快跑。
         * @returns 无返回值。
         */
        click: () => this.startRunner()
      },
      { type: 'separator' },
      {
        label: '显示/隐藏 CAI',
        /**
         * 处理当前回调并同步桌面入口状态。
         * @returns 当前表达式的计算结果。
         */
        click: () => this.handleBallClick()
      },
      { type: 'separator' },
      {
        label: '隐藏桌面入口',
        /**
         * 处理当前回调并同步桌面入口状态。
         * @returns 无返回值。
         */
        click: () => {
          void this.setEnabled(false).catch(console.error)
        }
      }
    ])
    menu.popup({
      window: this.ballWindow,
      /**
       * 处理当前回调并同步桌面入口状态。
       * @returns 无返回值。
       */
      callback: () => {
        this.menuOpen = false
      }
    })
  }

  /**
   * 保存开关后创建或销毁浮窗，关闭时同时结束游戏。
   * @param enabled 是否启用。
   * @returns 成功结果 Promise。
   * @throws 数据库写入失败时抛错。
   */
  public async setEnabled(enabled: boolean): Promise<{ success: boolean }> {
    this.persist({ floatingBallEnabled: enabled })
    this.enabled = enabled
    if (enabled) this.createBallWindow()
    else {
      await this.fullPet.update(false)
      // 先关闭开关再结束游戏，阻止恢复回调重新显示宠物。
      this.runner.close()
      this.companion.cancel()
      this.destroyBallWindow()
    }
    return { success: true }
  }

  /**
   * 保存球文字并同步页面。
   * @param letter 显示文字。
   * @returns 成功结果。
   * @throws 参数或持久化无效时抛错。
   */
  public setLetter(letter: string): { success: boolean } {
    if (typeof letter !== 'string' || letter.length > 8) throw new Error('悬浮球文字无效')
    this.persist({ floatingBallLetter: letter || 'Z' })
    this.letter = letter || 'Z'
    this.publish()
    return { success: true }
  }

  /**
   * 保存已有双击目标。
   * @param command 指令文本。
   * @returns 成功结果。
   * @throws 参数或持久化无效时抛错。
   */
  public setDoubleClickCommand(command: string): { success: boolean } {
    if (typeof command !== 'string' || command.length > 1000) throw new Error('双击指令无效')
    this.persist({ floatingBallDoubleClickCommand: command })
    this.doubleClickCommand = command
    return { success: true }
  }

  /**
   * 释放窗口、采样和延迟操作。
   * @returns 无返回值。
   */
  private destroyBallWindow(): void {
    this.dshAi.cancel()
    // 先停止两种采样，销毁后的窗口不能接收旧循环消息。
    clearTimeout(this.poll)
    clearTimeout(this.idlePoll)
    this.stroke.reset()
    this.idleCycle.reset()
    for (const timer of this.deliveries) clearTimeout(timer)
    this.deliveries.clear()
    this.dragging = null
    this.menuOpen = false
    this.pressed = false
    this.fileHover = false
    this.masks = []
    this.frame = 0
    this.ballWindow?.destroy()
    this.ballWindow = null
  }

  /**
   * 查询启用状态。
   * @returns 当前开关。
   */
  public isEnabled(): boolean {
    return this.enabled
  }

  /**
   * 退出时释放游戏、宠物窗口和屏幕监听，不再恢复桌宠。
   * @returns 无返回值。
   */
  public cleanup(): void {
    this.quitting = true
    void this.fullPet.update(false).catch(console.error)
    this.runner.close()
    this.companion.cleanup()
    this.dshAi.cleanup()
    this.destroyBallWindow()
    screen.removeListener('display-added', this.onDisplaysChanged)
    screen.removeListener('display-removed', this.onDisplaysChanged)
    screen.removeListener('display-metrics-changed', this.onDisplaysChanged)
    powerMonitor.removeListener('suspend', this.onSuspend)
    powerMonitor.removeListener('lock-screen', this.onLock)
    powerMonitor.removeListener('resume', this.onResume)
    powerMonitor.removeListener('unlock-screen', this.onUnlock)
  }

  /**
   * 从有效桌宠启动单例游戏，不改变持久化偏好。
   * @returns 无返回值。
   */
  private startRunner(): void {
    if (
      !this.enabled ||
      this.quitting ||
      !this.ballWindow ||
      this.error ||
      this.config.mode !== 'pet'
    )
      return
    this.companion.cancel()
    this.runner.open(this.ballWindow.getBounds())
  }

  /**
   * 依据角色及系统状态协调完整桌宠，不允许锁屏期间继续网络和动画。
   * @returns 无返回值。
   */
  private syncFullPet(): void {
    void this.fullPet
      .update(
        this.enabled &&
          this.config.petId === 'dsh-pet' &&
          !this.quitting &&
          !this.locked &&
          !this.suspended,
        this.config.paused
      )
      .catch((error: unknown) => {
        this.error = error instanceof Error ? error.message : '完整桌宠启动失败'
        this.publish()
      })
  }

  /**
   * 打开完整桌宠的模型、多宠物、语音和互动设置。
   * @returns 设置页面打开后的 Promise。
   * @throws 未启用完整桌宠或启动失败时抛错。
   */
  public async openFullPetSettings(): Promise<void> {
    await this.fullPet.openSettings()
  }
}
export default new FloatingBallManager()
