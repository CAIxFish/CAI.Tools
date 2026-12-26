import { UiohookKey, type UiohookKeyboardEvent } from 'uiohook-napi'
import globalInputManager from '../globalInputManager'
import { WindowManager } from '../native/index.js'
import clipboardManager from '../../managers/clipboardManager'
import { hasInteractiveVariables, type SnippetItem } from '../../../shared/snippets'
import snippetManager from './snippetManager'

const SNIPPET_EXPANDER_CONSUMER = 'snippet-expander'
const MAX_BUFFER_LENGTH = 36
const SELF_APP_PATTERNS = ['cai.tools', 'ztools', 'electron']

// 常见 ASCII 按键映射表（正常态与 Shift 态），覆盖触发词常用前缀与字母数字。
const KEYCODE_TO_CHAR: Record<number, [string, string]> = {
  [UiohookKey.A]: ['a', 'A'],
  [UiohookKey.B]: ['b', 'B'],
  [UiohookKey.C]: ['c', 'C'],
  [UiohookKey.D]: ['d', 'D'],
  [UiohookKey.E]: ['e', 'E'],
  [UiohookKey.F]: ['f', 'F'],
  [UiohookKey.G]: ['g', 'G'],
  [UiohookKey.H]: ['h', 'H'],
  [UiohookKey.I]: ['i', 'I'],
  [UiohookKey.J]: ['j', 'J'],
  [UiohookKey.K]: ['k', 'K'],
  [UiohookKey.L]: ['l', 'L'],
  [UiohookKey.M]: ['m', 'M'],
  [UiohookKey.N]: ['n', 'N'],
  [UiohookKey.O]: ['o', 'O'],
  [UiohookKey.P]: ['p', 'P'],
  [UiohookKey.Q]: ['q', 'Q'],
  [UiohookKey.R]: ['r', 'R'],
  [UiohookKey.S]: ['s', 'S'],
  [UiohookKey.T]: ['t', 'T'],
  [UiohookKey.U]: ['u', 'U'],
  [UiohookKey.V]: ['v', 'V'],
  [UiohookKey.W]: ['w', 'W'],
  [UiohookKey.X]: ['x', 'X'],
  [UiohookKey.Y]: ['y', 'Y'],
  [UiohookKey.Z]: ['z', 'Z'],
  [UiohookKey[0]]: ['0', ')'],
  [UiohookKey[1]]: ['1', '!'],
  [UiohookKey[2]]: ['2', '@'],
  [UiohookKey[3]]: ['3', '#'],
  [UiohookKey[4]]: ['4', '$'],
  [UiohookKey[5]]: ['5', '%'],
  [UiohookKey[6]]: ['6', '^'],
  [UiohookKey[7]]: ['7', '&'],
  [UiohookKey[8]]: ['8', '*'],
  [UiohookKey[9]]: ['9', '('],
  [UiohookKey.Semicolon]: [';', ':'],
  [UiohookKey.Minus]: ['-', '_'],
  [UiohookKey.Equal]: ['=', '+'],
  [UiohookKey.Slash]: ['/', '?'],
  [UiohookKey.Period]: ['.', '>'],
  [UiohookKey.Comma]: [',', '<'],
  [UiohookKey.Backquote]: ['`', '~'],
  [UiohookKey.Quote]: ["'", '"'],
  [UiohookKey.BracketLeft]: ['[', '{'],
  [UiohookKey.BracketRight]: [']', '}'],
  [UiohookKey.Backslash]: ['\\', '|']
}

const BUFFER_RESET_KEYS = new Set<number>([
  UiohookKey.Escape,
  UiohookKey.Tab,
  UiohookKey.ArrowLeft,
  UiohookKey.ArrowRight,
  UiohookKey.ArrowUp,
  UiohookKey.ArrowDown,
  UiohookKey.Home,
  UiohookKey.End,
  UiohookKey.PageUp,
  UiohookKey.PageDown,
  UiohookKey.Delete
])

/**
 * 全局文本自动展开器：复用 GlobalInputManager 监听键盘输入，
 * 在外部应用输入已配置的触发词（如 `;dk-ps`）时自动退格并粘贴渲染结果。
 */
export class SnippetExpander {
  private started = false
  private buffer = ''
  private isExpanding = false
  private expandCooldownTimer: ReturnType<typeof setTimeout> | null = null

  /**
   * 启动全局触发词监听。
   * @returns 是否成功注册并启动底层监听。
   */
  public start(): boolean {
    if (this.started) return true

    // 注册键盘与鼠标按下事件：鼠标点击意味着焦点或光标切换，应立即清空缓冲。
    globalInputManager.on(SNIPPET_EXPANDER_CONSUMER, 'keydown', (event) => {
      this.handleKeyDown(event)
    })
    globalInputManager.on(SNIPPET_EXPANDER_CONSUMER, 'mousedown', () => {
      this.buffer = ''
    })

    const acquired = globalInputManager.acquire(SNIPPET_EXPANDER_CONSUMER)
    this.started = acquired
    return acquired
  }

  /**
   * 停止全局触发词监听并清理内部状态与定时器。
   * @returns 无返回值。
   */
  public stop(): void {
    if (this.expandCooldownTimer) {
      clearTimeout(this.expandCooldownTimer)
      this.expandCooldownTimer = null
    }
    this.buffer = ''
    this.isExpanding = false
    if (!this.started) return

    globalInputManager.release(SNIPPET_EXPANDER_CONSUMER)
    this.started = false
  }

  /**
   * 处理单次全局键盘按下事件，更新输入缓冲并在命中触发词时执行自动展开。
   * @param event uiohook 键盘事件对象。
   * @returns 无返回值。
   */
  private handleKeyDown(event: UiohookKeyboardEvent): void {
    if (this.isExpanding) return

    const settings = snippetManager.getSettings()
    if (!settings.globalExpandEnabled) {
      this.buffer = ''
      return
    }

    // 组合快捷键（Ctrl/Alt/Meta）不属于正常连续打字，直接清空缓冲。
    if (event.ctrlKey || event.altKey || event.metaKey) {
      this.buffer = ''
      return
    }

    if (event.keycode === UiohookKey.Backspace) {
      this.buffer = this.buffer.slice(0, -1)
      return
    }

    if (BUFFER_RESET_KEYS.has(event.keycode)) {
      this.buffer = ''
      return
    }

    const isDelimiter = event.keycode === UiohookKey.Space || event.keycode === UiohookKey.Enter
    if (isDelimiter) {
      if (settings.requireDelimiter && this.buffer.length > 0) {
        const matched = this.findMatchingSnippet(this.buffer)
        if (matched && this.isCurrentAppAllowed(settings.excludedApps)) {
          // 需要多删一个刚按下的空格/回车分隔符。
          this.triggerExpansion(matched, matched.keyword.length + 1)
          return
        }
      }
      this.buffer = ''
      return
    }

    const pair = KEYCODE_TO_CHAR[event.keycode]
    if (!pair) return

    const ch = event.shiftKey ? pair[1] : pair[0]
    this.buffer = (this.buffer + ch).slice(-MAX_BUFFER_LENGTH)

    if (!settings.requireDelimiter) {
      const matched = this.findMatchingSnippet(this.buffer)
      if (matched && this.isCurrentAppAllowed(settings.excludedApps)) {
        this.triggerExpansion(matched, matched.keyword.length)
      }
    }
  }

  /**
   * 在当前缓冲尾部查找满足自动展开条件的最长触发词条目。
   * @param currentBuffer 当前已累计的输入尾串。
   * @returns 命中的短语条目；未命中返回 null。
   */
  private findMatchingSnippet(currentBuffer: string): SnippetItem | null {
    const items = snippetManager.getItems()
    let bestMatch: SnippetItem | null = null

    for (const item of items) {
      const keyword = item.keyword.trim()
      if (!item.autoExpand || keyword.length < 2) continue
      // 含交互式填空的模板需要用户填参，不走无界面全局自动展开。
      if (hasInteractiveVariables(item.content)) continue
      if (!currentBuffer.endsWith(keyword)) continue

      // 纯字母数字触发词要求前置为空或非字母数字边界，防止英文单词尾缀误触。
      if (/^[a-z0-9]/i.test(keyword) && currentBuffer.length > keyword.length) {
        const charBefore = currentBuffer[currentBuffer.length - keyword.length - 1]
        if (/[a-z0-9_]/i.test(charBefore)) continue
      }

      if (!bestMatch || keyword.length > bestMatch.keyword.length) {
        bestMatch = item
      }
    }

    return bestMatch
  }

  /**
   * 判断当前前台应用是否允许全局自动展开（排除 CAI.Tools 自身及密码管理器等黑名单）。
   * @param excludedApps 小写应用名称黑名单。
   * @returns 允许展开返回 true。
   */
  private isCurrentAppAllowed(excludedApps: string[]): boolean {
    const active = clipboardManager.getCurrentWindow()
    const appName = (active?.app ?? '').toLowerCase()
    if (!appName) return true

    if (SELF_APP_PATTERNS.some((pattern) => appName.includes(pattern))) {
      return false
    }
    return !excludedApps.some((blocked) => blocked && appName.includes(blocked.toLowerCase()))
  }

  /**
   * 退格擦除触发词并调用 SnippetManager 粘贴渲染文本，同时进入短暂冷却期防重入。
   * @param item 命中的短语条目。
   * @param deleteChars 需要模拟退格的字符数。
   * @returns 无返回值。
   */
  private triggerExpansion(item: SnippetItem, deleteChars: number): void {
    this.isExpanding = true
    this.buffer = ''

    try {
      for (let i = 0; i < deleteChars; i += 1) {
        WindowManager.simulateKeyboardTap('backspace')
      }
      snippetManager.executeSnippet(item.id, {}, 'paste', { hideMainWindow: false })
    } catch (error) {
      console.warn('[SnippetExpander] 自动展开短语失败:', error)
    } finally {
      if (this.expandCooldownTimer) {
        clearTimeout(this.expandCooldownTimer)
      }
      // 留出退格与模拟粘贴完成的冷却窗口，避免自身模拟按键重新写入缓冲区。
      this.expandCooldownTimer = setTimeout(() => {
        this.isExpanding = false
        this.expandCooldownTimer = null
      }, 280)
    }
  }
}

export default new SnippetExpander()
