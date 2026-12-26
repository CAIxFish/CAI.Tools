import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { BrowserWindow, globalShortcut, screen } from 'electron'
import clipboardManager, { ClipboardHistoryError } from '../../managers/clipboardManager'
import doubleTapManager from '../doubleTapManager'
import { WindowManager } from '../native'

const QUEUE_IDLE_TIMEOUT_MS = 60_000
const BOARD_IDLE_TIMEOUT_MS = 15 * 60_000
const BOARD_WIDTH = 320
const HUD_WIDTH = 344
const HUD_HEIGHT = 124

let stopActive: (() => void) | undefined

/**
 * 结束当前会话并释放仅由队列注册的快捷键。
 * @returns 无返回值。
 */
export function cancelPasteQueue(): void {
  stopActive?.()
}

/**
 * 计算悬浮粘贴板窗口的初始坐标：优先使用上次记忆位置并确保落在可见显示器工作区内。
 * @param width 悬浮窗宽度。
 * @param height 悬浮窗高度。
 * @param fallbackArea 光标所在显示器工作区。
 * @returns 安全的窗口左上角坐标。
 */
function resolveBoardPosition(
  width: number,
  height: number,
  fallbackArea: Electron.Rectangle
): { x: number; y: number } {
  const defaultPos = {
    x: fallbackArea.x + fallbackArea.width - width - 20,
    y: fallbackArea.y + fallbackArea.height - height - 20
  }
  const saved = clipboardManager.getFloatingBoardPosition?.()
  if (!saved) return defaultPos

  // 若外接显示器断开，自动钳位回光标所在显示器，防止窗口落到屏幕外不可见区域。
  const displays = typeof screen.getAllDisplays === 'function' ? screen.getAllDisplays() : []
  const matchedDisplay = displays.find(
    (d) =>
      saved.x >= d.workArea.x - 40 &&
      saved.x <= d.workArea.x + d.workArea.width - 40 &&
      saved.y >= d.workArea.y - 20 &&
      saved.y <= d.workArea.y + d.workArea.height - 40
  )
  const targetArea = matchedDisplay ? matchedDisplay.workArea : fallbackArea
  const maxX = Math.max(targetArea.x, targetArea.x + targetArea.width - width)
  const maxY = Math.max(targetArea.y, targetArea.y + targetArea.height - height)
  return {
    x: Math.min(Math.max(saved.x, targetArea.x), maxX),
    y: Math.min(Math.max(saved.y, targetArea.y), maxY)
  }
}

/**
 * 启动连续粘贴（Ctrl+V 队列）或悬浮粘贴板（跨窗口持久化自由点选面板）。
 * @param ids 已验证的有序文本记录。
 * @param revision 进入队列前的外部复制版本。
 * @param foreground 检查目标窗口是否可用于本次粘贴。
 * @param board 可选的自由点选数据和内置资源目录。
 * @returns 悬浮窗加载并就绪后结束的 Promise。
 * @throws 快捷键不可用、前台变化或窗口加载失败时抛错。
 */
export async function startPasteQueue(
  ids: string[],
  revision: number,
  foreground: () => boolean,
  board?: { values: string[]; pluginPath: string }
): Promise<void> {
  cancelPasteQueue()
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const width = board ? BOARD_WIDTH : HUD_WIDTH
  const height = board ? Math.min(488, area.height - 40) : HUD_HEIGHT
  const pos = board
    ? resolveBoardPosition(width, height, area)
    : {
        x: area.x + area.width - width - 20,
        y: area.y + area.height - height - 20
      }

  const panel = new BrowserWindow({
    x: pos.x,
    y: pos.y,
    width,
    height,
    show: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    frame: false,
    resizable: false,
    backgroundColor: '#172136',
    webPreferences: {
      preload: board ? path.join(board.pluginPath, 'board-preload.js') : undefined,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  const owned = new Set<string>()
  const idleTimeoutMs = board ? BOARD_IDLE_TIMEOUT_MS : QUEUE_IDLE_TIMEOUT_MS
  let index = 0
  let busy = false
  let deadline = Date.now() + idleTimeoutMs
  let timer: ReturnType<typeof setInterval> | undefined
  let savePosTimer: ReturnType<typeof setTimeout> | undefined
  let hudPreviews: string[] = []

  /**
   * 只释放本次会话成功注册的按键并清理定时器与窗口，避免影响用户其他快捷键。
   * @returns 无返回值。
   */
  function stop(): void {
    if (stopActive !== stop) return
    stopActive = undefined
    clearInterval(timer)
    if (savePosTimer) clearTimeout(savePosTimer)
    for (const key of owned) globalShortcut.unregister(key)
    owned.clear()
    if (!panel.isDestroyed()) panel.destroy()
  }

  /**
   * 检查悬浮板会话是否仍在有效期内（切窗口与外部复制不再销毁悬浮板）。
   * @returns 悬浮板仍可继续保持时返回真。
   */
  function boardAlive(): boolean {
    return stopActive === stop && Date.now() < deadline
  }

  /**
   * 检查连续粘贴会话的前台、复制版本及超时，遇到原生接口异常立即失效。
   * @returns 可以继续操作时返回真。
   */
  function valid(): boolean {
    try {
      return (
        stopActive === stop &&
        Date.now() < deadline &&
        revision === clipboardManager.getClipboardRevision() &&
        foreground()
      )
    } catch {
      return false
    }
  }

  /**
   * 检查当前目标窗口是否允许悬浮板执行本次粘贴（不销毁悬浮板，仅拒绝写入本应用自身）。
   * @returns 当前前台是可用外部应用时返回真。
   */
  function canBoardPaste(): boolean {
    try {
      return boardAlive() && foreground()
    } catch {
      return false
    }
  }

  /**
   * 注册会话按键，不覆盖已有绑定。
   * @param key Electron 快捷键。
   * @param handler 按键操作。
   * @returns 无返回值。
   * @throws 快捷键冲突时抛错。
   */
  function bind(key: string, handler: () => void): void {
    if (globalShortcut.isRegistered(key) || !globalShortcut.register(key, handler)) {
      throw new ClipboardHistoryError('连续粘贴快捷键不可用：' + key)
    }
    owned.add(key)
  }

  /**
   * 安全刷新连续粘贴 HUD 的进度序号、当前待贴摘要与下一项摘要（仅写入 textContent）。
   * @returns 无返回值。
   */
  function paintHud(): void {
    if (panel.isDestroyed()) return
    const currentText = hudPreviews[index] ?? ''
    const nextText = index + 1 < ids.length ? (hudPreviews[index + 1] ?? '') : '（最后一项）'
    const script = `(() => {
      const idx = document.getElementById('idx')
      const cur = document.getElementById('cur')
      const nxt = document.getElementById('nxt')
      if (idx) idx.textContent = ${JSON.stringify(String(index + 1))}
      if (cur) cur.textContent = ${JSON.stringify(currentText)}
      if (nxt) nxt.textContent = ${JSON.stringify(nextText)}
    })()`
    void panel.webContents.executeJavaScript(script).catch(stop)
  }

  /**
   * 更新下一条序号并同步 HUD 摘要显示。
   * @param delta 前进或后退步数。
   * @returns 无返回值。
   */
  function move(delta: number): void {
    if (!valid()) return stop()
    if (busy) return
    index = Math.max(0, index + delta)
    if (index >= ids.length) return stop()
    deadline = Date.now() + idleTimeoutMs
    paintHud()
  }

  /**
   * 串行处理一次粘贴，模拟按键期间临时释放 Ctrl+V 以避免递归。
   * @returns 本次操作完成或取消后结束的 Promise。
   */
  async function paste(): Promise<void> {
    if (!valid()) return stop()
    if (busy) return
    busy = true
    try {
      // 避免用户按住 Ctrl 导致原生模拟按键影响其他快捷键。
      if (!(await doubleTapManager.waitForModifierKeysReleased()) || !valid()) return stop()
      await clipboardManager.useHistoryItems([ids[index]], {
        canPaste: valid,
        /**
         * 在最后一次内容及焦点核对之后发送原生粘贴。
         * @param current 校验系统剪贴板与刚才的写入一致。
         * @returns 发送完成后结束的 Promise。
         */
        async paste(current) {
          if (!valid() || !current()) return stop()
          globalShortcut.unregister('Ctrl+V')
          owned.delete('Ctrl+V')
          if (!WindowManager.simulatePaste()) return stop()
          // 给系统分发模拟输入的时间，避免再次捕获合成的 Ctrl+V。
          await new Promise((resolve) => setTimeout(resolve, 80))
          if (valid() && index + 1 < ids.length) bind('Ctrl+V', paste)
        }
      })
      busy = false
      move(1)
    } catch {
      stop()
    }
  }

  /**
   * 仅响应当前悬浮板的显式点选；若当前前台不是可用外部窗口则拒绝本次发送但保持悬浮板存活。
   * @param pick 当前会话的行号或关闭指令。
   * @returns 原生粘贴按键是否已经发送。
   */
  async function choose(pick: unknown): Promise<boolean> {
    if (!board || pick === 'exit' || !boardAlive()) {
      stop()
      return false
    }
    if (
      busy ||
      typeof pick !== 'number' ||
      !Number.isInteger(pick) ||
      pick < 0 ||
      pick >= board.values.length
    ) {
      return false
    }
    if (!canBoardPaste()) return false
    busy = true
    let sent = false
    try {
      // 等待期间若焦点切回本应用或会话过期则取消本次发送，仍保留悬浮板待重试。
      if (!(await doubleTapManager.waitForModifierKeysReleased()) || !canBoardPaste()) return false
      await clipboardManager.useHistoryItems(
        ids,
        {
          canPaste: canBoardPaste,
          /**
           * 在原生按键发送前最后一次核对剪贴板和目标窗口。
           * @param current 取用内容是否仍与系统剪贴板匹配。
           * @returns 按键分发后结束的 Promise。
           */
          async paste(current) {
            if (!current() || !canBoardPaste()) return
            sent = WindowManager.simulatePaste()
            if (sent) await new Promise((resolve) => setTimeout(resolve, 80))
          }
        },
        board.values[pick]
      )
      if (sent) deadline = Date.now() + idleTimeoutMs
      return sent
    } catch {
      return false
    } finally {
      busy = false
      if (!boardAlive()) stop()
    }
  }

  stopActive = stop
  panel.once('closed', stop)
  try {
    if (board) {
      // 拖拽悬浮板后防抖保存屏幕位置，下次打开直接恢复。
      if (typeof panel.on === 'function') {
        panel.on('moved', () => {
          if (panel.isDestroyed() || typeof panel.getPosition !== 'function') return
          if (savePosTimer) clearTimeout(savePosTimer)
          savePosTimer = setTimeout(() => {
            if (panel.isDestroyed()) return
            const [x, y] = panel.getPosition()
            clipboardManager.saveFloatingBoardPosition?.(x, y)
          }, 250)
        })
      }

      // 专属 IPC 仅接收可信顶层页面的索引，完整编辑内容不放入页面 URL。
      const entry = path.join(board.pluginPath, 'board.html')
      const wc = panel.webContents
      wc.ipc.handle('board:pick', (event, pick: unknown) => {
        if (
          !event.senderFrame ||
          event.senderFrame !== wc.mainFrame ||
          event.senderFrame.url !== pathToFileURL(entry).href
        )
          return false
        return choose(pick)
      })
      panel.setContentProtection(true)
      await panel.loadFile(entry)
      if (!boardAlive()) throw new ClipboardHistoryError('悬浮板启动已取消，请重试')
      // loadFile 成功不代表 preload 和列表脚本已执行。等待当前页面确认，超时保留编辑器。
      const previews = board.values.map((v) => (v.length > 120 ? v.slice(0, 120) + '…' : v))
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new ClipboardHistoryError('悬浮板未就绪，请重试')),
          3000
        )
        wc.ipc.once('board:ready', (event) => {
          clearTimeout(timeout)
          if (
            !event.senderFrame ||
            event.senderFrame !== wc.mainFrame ||
            event.senderFrame.url !== pathToFileURL(entry).href
          ) {
            reject(new ClipboardHistoryError('悬浮板页面已变化'))
            return
          }
          resolve()
        })
        wc.send('board:init', previews)
      })
      if (!boardAlive()) throw new ClipboardHistoryError('悬浮板启动已取消，请重试')
      // 悬浮板支持跨窗口持久使用，不劫持全局 Escape，由面板右上角关闭按钮显式关闭。
      timer = setInterval(() => {
        if (!boardAlive()) stop()
      }, 1000)
    } else {
      // 读取队列单行摘要，让用户始终能看到当前待贴与下一条内容。
      hudPreviews = (await clipboardManager.getQueueTextPreviews?.(ids).catch(() => [])) ?? []
      panel.setContentProtection(true)
      panel.setIgnoreMouseEvents(true)
      await panel.loadURL(
        'data:text/html;charset=utf-8,' +
          encodeURIComponent(`<!doctype html>
      <meta charset="utf-8"><style>
      *{box-sizing:border-box}
      body{font:12px/1.45 system-ui,'Microsoft YaHei',sans-serif;color:#cbd5e1;margin:10px 14px;overflow:hidden}
      .top{display:flex;justify-content:space-between;align-items:center;font-size:13px;color:#fff;margin-bottom:6px}
      .top b{color:#5eead4}
      .top span{font-size:11px;color:#94a3b8}
      .row{display:flex;gap:6px;white-space:nowrap;overflow:hidden;margin-bottom:3px}
      .row label{flex:none;color:#94a3b8}
      .row span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .row.cur span{color:#f8fafc;font-weight:600}
      .row.nxt span{color:#94a3b8}
      .foot{margin-top:6px;font-size:11px;color:#64748b}
      </style>
      <div class="top"><div>连续粘贴 · <b id="idx">1</b> / ${ids.length}</div><span>Ctrl + V 粘贴</span></div>
      <div class="row cur"><label>当前</label><span id="cur"></span></div>
      <div class="row nxt"><label>下一项</label><span id="nxt"></span></div>
      <div class="foot">Alt + ↑ 回退&emsp;Alt + ↓ 跳过&emsp;Esc 退出</div>`)
      )
      if (!valid()) throw new ClipboardHistoryError('窗口或剪贴板已变化，请重试')
      paintHud()
      bind('Escape', stop)
      bind('Alt+Up', () => move(-1))
      bind('Alt+Down', () => move(1))
      bind('Ctrl+V', paste)
      timer = setInterval(() => {
        if (!valid()) stop()
      }, 150)
    }
    panel.showInactive()
  } catch (error) {
    stop()
    throw error
  }
}
