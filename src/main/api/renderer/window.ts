import { ipcMain, screen } from 'electron'
import { WINDOW_WIDTH } from '../../common/constants.js'
import windowManager from '../../managers/windowManager.js'

// 窗口材质类型
type WindowMaterial = 'mica' | 'acrylic' | 'none'

/**
 * 窗口管理API - 主程序专用
 */
export class WindowAPI {
  private mainWindow: Electron.BrowserWindow | null = null
  private lockedSize: { width: number; height: number } | null = null
  private currentAssemblyTarget: string | null = null
  private moveTimeout: NodeJS.Timeout | null = null

  /**
   * 判断主窗口引用是否仍然有效且未被销毁。
   * @returns 主窗口存在且未销毁时返回 true，否则返回 false。
   */
  private isMainWindowAlive(): boolean {
    return Boolean(this.mainWindow && !this.mainWindow.isDestroyed())
  }

  /**
   * 清理窗口移动防抖定时器，避免窗口销毁后回调继续执行。
   * @returns 无返回值。
   */
  private clearMoveTimeout(): void {
    if (this.moveTimeout) {
      clearTimeout(this.moveTimeout)
      this.moveTimeout = null
    }
  }

  public init(mainWindow: Electron.BrowserWindow): void {
    this.mainWindow = mainWindow
    this.setupIPC()
    this.setupWindowEvents()
  }

  private setupIPC(): void {
    ipcMain.on('hide-window', () => this.hideWindow())
    ipcMain.on('resize-window', (_event, height: number) => this.resizeWindow(height))
    ipcMain.on('update-launch-context', (_event, context: any) => this.updateLaunchContext(context))
    ipcMain.handle('get-window-position', () => this.getWindowPosition())
    ipcMain.handle('get-window-material', () => this.getWindowMaterial())
    ipcMain.on('set-window-position', (_event, x: number, y: number) =>
      this.setWindowPosition(x, y)
    )
    // 拖动控制：锁定/解锁窗口尺寸
    ipcMain.on('set-window-size-lock', (_event, lock: boolean) => {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) return

      if (lock) {
        // 锁定：记录当前尺寸（宽度使用固定常量，避免多显示器 DPI 缩放导致尺寸漂移）
        const [, height] = this.mainWindow.getSize()
        this.lockedSize = { width: WINDOW_WIDTH, height }
      } else {
        // 解锁：验证并恢复尺寸（用 setBounds 保留位置，避免 Windows 下 x 轴偏移）
        if (this.lockedSize) {
          const [currentX, currentY] = this.mainWindow.getPosition()
          const [, height] = this.mainWindow.getSize()
          if (WINDOW_WIDTH !== this.lockedSize.width || height !== this.lockedSize.height) {
            this.mainWindow.setBounds({
              x: currentX,
              y: currentY,
              width: this.lockedSize.width,
              height: this.lockedSize.height
            })
          }
          this.lockedSize = null
        }
      }
    })
    ipcMain.on('set-window-opacity', (_event, opacity: number) => this.setWindowOpacity(opacity))
    ipcMain.handle('set-tray-icon-visible', (_event, visible: boolean) =>
      this.setTrayIconVisible(visible)
    )
    ipcMain.handle('set-assembly-target', (_event, token: string) => {
      this.currentAssemblyTarget = token
      return true
    })
    ipcMain.handle('end-assembly-plugin', () => {
      return this.currentAssemblyTarget
    })
    ipcMain.on('open-settings', () => this.openSettings())
  }

  /**
   * 绑定主窗口移动防抖与关闭清理事件，防止销毁后访问窗口位置抛错。
   * @returns 无返回值。
   */
  private setupWindowEvents(): void {
    // 窗口已失效时跳过绑定，避免对销毁对象注册事件。
    if (!this.isMainWindowAlive()) return

    this.mainWindow?.on('move', () => {
      this.clearMoveTimeout()
      // 延迟记录窗口位置，触发时先确认窗口仍未销毁。
      this.moveTimeout = setTimeout(() => {
        this.moveTimeout = null
        if (!this.mainWindow || this.mainWindow.isDestroyed()) return
        const [x, y] = this.mainWindow.getPosition()
        const displayId = windowManager.getCurrentDisplayId()
        if (displayId !== null) {
          windowManager.saveWindowPosition(displayId, x, y)
        }
      }, 500)
    })

    // 窗口关闭后立即取消待执行定时器并释放引用。
    this.mainWindow?.on('closed', () => {
      this.clearMoveTimeout()
      this.mainWindow = null
    })
  }

  private hideWindow(isRestorePreWindow: boolean = true): void {
    windowManager.hideWindow(isRestorePreWindow)
  }

  /**
   * 调整主窗口高度，并按当前顶部栏密度和屏幕工作区约束结果。
   * @param height 目标窗口高度，单位为像素。
   * @returns 无返回值。
   */
  public resizeWindow(height: number): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      // 使用固定宽度常量，避免多显示器 DPI 缩放导致 getSize() 返回被缩放的值
      const width = WINDOW_WIDTH
      // 限制高度范围：最小为当前顶部栏高度，最大不超过当前屏幕可用高度。
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      const maxHeight = display.workAreaSize.height
      const minHeight = windowManager.getMainWindowHeaderHeight()
      const newHeight = Math.max(minHeight, Math.min(height, maxHeight))

      this.mainWindow.setBounds({
        width,
        height: newHeight
      })

      // 如果当前处于锁定状态，更新锁定的尺寸
      if (this.lockedSize) {
        this.lockedSize = { width, height: newHeight }
        console.log('[WindowAPI] 更新锁定尺寸:', this.lockedSize)
      }
    }
  }

  /**
   * 获取主窗口当前坐标。
   * @returns 窗口左上角坐标；窗口不存在或已销毁时返回原点坐标。
   */
  public getWindowPosition(): { x: number; y: number } {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const [x, y] = this.mainWindow.getPosition()
      return { x, y }
    }
    return { x: 0, y: 0 }
  }

  /**
   * 更新主窗口坐标，拖动锁定时同时保持锁定尺寸。
   * @param x 目标左上角横坐标。
   * @param y 目标左上角纵坐标。
   * @returns 无返回值。
   */
  public setWindowPosition(x: number, y: number): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return

    if (this.lockedSize) {
      // 拖动时强制保持锁定的尺寸
      this.mainWindow.setBounds({
        x: Math.round(x),
        y: Math.round(y),
        width: this.lockedSize.width,
        height: this.lockedSize.height
      })
    } else {
      this.mainWindow.setPosition(x, y)
    }
  }

  /**
   * 设置主窗口不透明度并限制在安全范围内。
   * @param opacity 目标不透明度，范围为 0.3 到 1。
   * @returns 无返回值。
   */
  public setWindowOpacity(opacity: number): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const clampedOpacity = Math.max(0.3, Math.min(1, opacity))
      this.mainWindow.setOpacity(clampedOpacity)
      console.log('[WindowAPI] 设置窗口不透明度:', clampedOpacity)
    }
  }

  public setTrayIconVisible(visible: boolean): void {
    windowManager.setTrayIconVisible(visible)
    console.log('[WindowAPI] 设置托盘图标可见性:', visible)
  }

  public setWindowMaterial(material: WindowMaterial): { success: boolean } {
    const result = windowManager.setWindowMaterial(material)
    console.log('[WindowAPI] 设置窗口材质:', material, '结果:', result)
    return result
  }

  public async getWindowMaterial(): Promise<WindowMaterial> {
    const material = await windowManager.getWindowMaterial()
    return material
  }

  private openSettings(): void {
    windowManager.showSettings()
    console.log('[WindowAPI] 打开设置插件')
  }

  /**
   * 更新主窗口当前输入上下文，供应用快捷键启动时复用
   */
  private updateLaunchContext(context: any): void {
    windowManager.updateAppShortcutLaunchContext(context || {})
  }

  public async updateAutoBackToSearch(autoBackToSearch: string): Promise<void> {
    await windowManager.updateAutoBackToSearch(autoBackToSearch)
    console.log('[WindowAPI] 更新自动返回搜索配置:', autoBackToSearch)
  }

  public async updateWindowPositionStrategy(strategy: string): Promise<void> {
    await windowManager.updateWindowPositionStrategy(strategy)
    console.log('[WindowAPI] 更新窗口呼出位置策略:', strategy)
  }
}

export default new WindowAPI()
