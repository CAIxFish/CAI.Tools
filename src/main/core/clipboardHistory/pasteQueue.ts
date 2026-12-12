import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { BrowserWindow, globalShortcut, screen } from 'electron'
import clipboardManager, { ClipboardHistoryError } from '../../managers/clipboardManager'
import doubleTapManager from '../doubleTapManager'
import { WindowManager } from '../native'

let stopActive: (() => void) | undefined

/**
 * 结束当前会话并释放仅由队列注册的快捷键。
 * @returns 无返回值。
 */
export function cancelPasteQueue(): void {
  stopActive?.()
}

/**
 * 在原窗口内按用户每次点选或 Ctrl+V 逐条发送文本，不预写下一条。
 * @param ids 已验证的有序文本记录。
 * @param revision 进入队列前的外部复制版本。
 * @param foreground 检查原始目标是否仍在前台。
 * @param board 可选的自由点选数据和内置资源目录。
 * @returns 悬浮提示加载并注册快捷键后结束的 Promise。
 * @throws 快捷键不可用、前台变化或提示窗加载失败时抛错。
 */
export async function startPasteQueue(
  ids: string[],
  revision: number,
  foreground: () => boolean,
  board?: { values: string[]; pluginPath: string }
): Promise<void> {
  cancelPasteQueue()
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const height = board ? Math.min(488, area.height - 40) : 88
  const panel = new BrowserWindow({
    x: area.x + area.width - 340,
    y: area.y + area.height - height - 20,
    width: board ? 320 : 300,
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
  let index = 0
  let busy = false
  let deadline = Date.now() + 60000
  let timer: ReturnType<typeof setInterval> | undefined

  /**
   * 只释放本次会话成功注册的按键，避免影响用户其他快捷键。
   * @returns 无返回值。
   */
  function stop(): void {
    if (stopActive !== stop) return
    stopActive = undefined
    clearInterval(timer)
    for (const key of owned) globalShortcut.unregister(key)
    owned.clear()
    if (!panel.isDestroyed()) panel.destroy()
  }

  /**
   * 检查前台、复制版本及超时，遇到原生接口异常立即失效。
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
   * 更新下一条序号。悬浮窗不接触剪贴板正文。
   * @param delta 前进或后退步数。
   * @returns 无返回值。
   */
  function move(delta: number): void {
    if (!valid()) return stop()
    if (busy) return
    index = Math.max(0, index + delta)
    if (index >= ids.length) return stop()
    deadline = Date.now() + 60000
    void panel.webContents
      .executeJavaScript("document.querySelector('b').textContent=" + (index + 1))
      .catch(stop)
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
   * 仅响应当前板的显式点选。自由模式不接管 Ctrl+V 或自动切换字段。
   * @param pick 当前会话的行号或关闭指令。
   * @returns 原生粘贴按键是否已经发送。
   */
  async function choose(pick: unknown): Promise<boolean> {
    if (!board || pick === 'exit' || !valid()) {
      stop()
      return false
    }
    if (
      busy ||
      typeof pick !== 'number' ||
      !Number.isInteger(pick) ||
      pick < 0 ||
      pick >= board.values.length
    )
      return false
    busy = true
    let sent = false
    try {
      // 等待期间窗口、剪贴板或会话改变时不再写入。
      if (!(await doubleTapManager.waitForModifierKeysReleased()) || !valid()) return false
      await clipboardManager.useHistoryItems(
        ids,
        {
          canPaste: valid,
          /**
           * 在原生按键发送前最后一次核对剪贴板和目标窗口。
           * @param current 取用内容是否仍与系统剪贴板匹配。
           * @returns 按键分发后结束的 Promise。
           */
          async paste(current) {
            if (!current() || !valid()) return
            sent = WindowManager.simulatePaste()
            if (sent) await new Promise((resolve) => setTimeout(resolve, 80))
          }
        },
        board.values[pick]
      )
      if (sent) deadline = Date.now() + 60000
      return sent
    } catch {
      return false
    } finally {
      busy = false
      if (!valid()) stop()
    }
  }

  stopActive = stop
  panel.once('closed', stop)
  try {
    if (board) {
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
      if (!valid()) throw new ClipboardHistoryError('窗口或剪贴板已变化，请重试')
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
      if (!valid()) throw new ClipboardHistoryError('窗口或剪贴板已变化，请重试')
      // 关闭按钮始终可用，Esc 已有绑定时不覆盖。
      if (!globalShortcut.isRegistered('Escape') && globalShortcut.register('Escape', stop))
        owned.add('Escape')
    } else {
      // 固定页面只接收队列长度，不插入任何用户提供的文本。
      panel.setIgnoreMouseEvents(true)
      await panel.loadURL(
        'data:text/html;charset=utf-8,' +
          encodeURIComponent(`<!doctype html>
      <meta charset="utf-8"><style>body{font:13px system-ui;color:#cbd5e1;margin:13px 17px}
      div{font-size:15px;color:white;margin-bottom:11px}b{color:#5eead4}span{float:right}</style>
      <div>连续粘贴 · <b>1</b> / ${ids.length}<span>Ctrl + V 粘贴</span></div>
      Alt + ↑ 回退&emsp;Alt + ↓ 跳过&emsp;Esc 退出`)
      )
      if (!valid()) throw new ClipboardHistoryError('窗口或剪贴板已变化，请重试')
      bind('Escape', stop)
      bind('Alt+Up', () => move(-1))
      bind('Alt+Down', () => move(1))
      bind('Ctrl+V', paste)
    }
    timer = setInterval(() => {
      if (!valid()) stop()
    }, 150)
    panel.showInactive()
  } catch (error) {
    stop()
    throw error
  }
}
