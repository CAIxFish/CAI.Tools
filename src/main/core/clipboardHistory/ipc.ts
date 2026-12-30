import { app, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PluginManager } from '../../managers/pluginManager'
import clipboardManager, {
  ClipboardHistoryError,
  type ClipboardHistoryQuery
} from '../../managers/clipboardManager'
import windowManager from '../../managers/windowManager'
import doubleTapManager from '../doubleTapManager'
import { getInternalPluginPath } from '../internalPlugins'
import { WindowManager } from '../native'
import { isDevelopmentRuntime } from '../runtimeMode'
import { sleep } from '../../utils/common'
import { cancelPasteQueue, startPasteQueue } from './pasteQueue'

const PLUGIN_NAME = 'clipboard-history'
const MAX_SELECTION = 100
const MAX_PAGE_SIZE = 100
const MAX_QUERY_LENGTH = 4096

type PasteTarget = NonNullable<ReturnType<typeof windowManager.getPreviousActiveWindow>>

/**
 * 校验记录 ID，拒绝路径分隔符、空字符串和超长输入。
 * @param id 页面传来的记录 ID。
 * @returns 合法的单段记录 ID。
 * @throws 输入不是合法记录 ID 时抛错。
 */
function parseId(id: unknown): string {
  if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) {
    throw new ClipboardHistoryError('剪贴板记录编号无效')
  }
  return id
}

/**
 * 校验批量选择并按首次出现顺序去重。
 * @param value 页面传来的记录 ID 列表。
 * @returns 有效且有序的记录 ID。
 * @throws 选择为空、超限或含非法 ID 时抛错。
 */
function parseIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_SELECTION) {
    throw new ClipboardHistoryError('请选择 1 到 100 条记录')
  }
  return [...new Set(value.map(parseId))]
}

/**
 * 校验分页、关键词和筛选类型。
 * @param input 页面传来的筛选参数。
 * @returns 校验后的列表查询选项。
 * @throws 参数不满足约束时抛错。
 */
function parseQuery(input: Record<string, unknown>): ClipboardHistoryQuery {
  const { view, type, query, offset, limit } = input
  if (
    (view !== 'history' && view !== 'favorites') ||
    (type !== 'all' && type !== 'text' && type !== 'image' && type !== 'file') ||
    typeof query !== 'string' ||
    query.length > MAX_QUERY_LENGTH ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_PAGE_SIZE
  ) {
    throw new ClipboardHistoryError('剪贴板查询条件无效')
  }
  return { view, type, query, offset, limit }
}

/**
 * 判断目标是否是可由原生前台窗口信息验证的外部应用。
 * @param target 启动器打开前记录的应用窗口。
 * @returns 当前平台能够验证目标身份时返回 true。
 */
function canVerifyTarget(target: PasteTarget | null): target is PasteTarget {
  if (!target?.pid || target.pid === process.pid) return false
  if (process.platform === 'win32') return !!target.hwnd
  return process.platform === 'darwin' && !!target.bundleId
}

/**
 * 核对系统当前前台是否仍是这次操作选定的窗口。
 * @param target 启动器打开前记录的外部目标。
 * @returns 进程与平台窗口标识吻合时返回 true。
 */
function isTargetForeground(target: PasteTarget): boolean {
  const active = WindowManager.getActiveWindow()
  if (!active || (active.pid ?? active.processId) !== target.pid) return false
  if (process.platform === 'win32') return active.hwnd === target.hwnd
  return active.bundleId === target.bundleId && (!target.title || active.title === target.title)
}

/**
 * 判断系统当前前台是否为任意可用的外部应用窗口（非 CAI.Tools 自身）。
 * @returns 当前前台可安全接收粘贴按键时返回 true。
 */
function isExternalWindowForeground(): boolean {
  const active = WindowManager.getActiveWindow()
  const pid = active?.pid ?? active?.processId
  if (!active || !pid || pid === process.pid) return false
  if (process.platform === 'win32') return !!active.hwnd
  return process.platform === 'darwin' && !!active.bundleId
}

/**
 * 注册剪贴板历史专用接口，仅授权随包插件的指定文件入口。
 * @param pluginManager 用于核对 WebContents 归属的插件管理器。
 * @returns 无返回值。
 */
export function registerClipboardHistoryIPC(
  pluginManager: Pick<PluginManager, 'getPluginInfoByWebContents'>
): void {
  const pluginPath = path.join(
    getInternalPluginPath(PLUGIN_NAME),
    isDevelopmentRuntime() ? 'public' : ''
  )
  const entryUrl = pathToFileURL(path.join(pluginPath, 'index.html')).href
  // 从插件可用时开始追踪修饰键，IPC 到达时 Alt 的按下事件可能已经发生。
  if (typeof doubleTapManager.setNativeModifierStateChecker === 'function') {
    doubleTapManager.setNativeModifierStateChecker(
      () => WindowManager.isAnyModifierKeyPressed?.() ?? null
    )
  }
  const releaseKeyboardState = doubleTapManager.acquireKeyboardState()
  const subscribers = new Set<WebContents>()
  const unsubscribeHistory = clipboardManager.onHistoryUpdated(() => {
    for (const sender of [...subscribers]) {
      if (sender.isDestroyed()) {
        subscribers.delete(sender)
        continue
      }
      const plugin = pluginManager.getPluginInfoByWebContents(sender)
      if (
        plugin?.isBundledInternal !== true ||
        plugin.name !== PLUGIN_NAME ||
        plugin.path !== pluginPath ||
        sender.mainFrame?.url !== entryUrl
      ) {
        subscribers.delete(sender)
        continue
      }
      try {
        sender.send('clipboard-history:changed')
      } catch {
        subscribers.delete(sender)
      }
    }
  })
  app.once('will-quit', releaseKeyboardState)
  app.once('will-quit', unsubscribeHistory)
  app.once('will-quit', cancelPasteQueue)

  /**
   * 验证插件身份、内置目录与发起请求的顶层文件。
   * @param event 当前 IPC 请求。
   * @returns 是可信插件入口时返回 true。
   */
  function isAuthorized(event: IpcMainInvokeEvent): boolean {
    const plugin = pluginManager.getPluginInfoByWebContents(event.sender)
    return (
      plugin?.isBundledInternal === true &&
      plugin.name === PLUGIN_NAME &&
      plugin.path === pluginPath &&
      !!event.senderFrame &&
      event.senderFrame === event.sender.mainFrame &&
      event.senderFrame.url === entryUrl
    )
  }

  /**
   * 写回历史，并按请求恢复本次启动前的可信目标。
   * @param event 发起取用操作的已授权插件入口。
   * @param ids 用户选择的历史记录。
   * @param shouldPaste 是否需要发送粘贴按键。
   * @param queue 是否只恢复原窗口并准备连续粘贴。
   * @param board 可选的悬浮板正文快照。
   * @returns 已发送粘贴按键时返回 true，单纯复制返回 false。
   * @throws 无法准备剪贴板内容或无法安全发送粘贴时抛错。
   */
  async function useItems(
    event: IpcMainInvokeEvent,
    ids: string[],
    shouldPaste: boolean,
    queue = false,
    board?: string[]
  ): Promise<boolean> {
    cancelPasteQueue()
    if (!shouldPaste) return clipboardManager.useHistoryItems(ids)

    const source = event.sender
    const mainWindow = windowManager.getMainWindow()
    const target = windowManager.getPreviousActiveWindow()
    if (!mainWindow || !canVerifyTarget(target)) {
      throw new ClipboardHistoryError('找不到可粘贴的原窗口，可先复制')
    }

    /**
     * 确认本次调用的页面、窗口和目标没有被切换。
     * @returns 本次操作仍可写入剪贴板时返回 true。
     */
    function canPaste(): boolean {
      return (
        !source.isDestroyed() &&
        !!mainWindow &&
        !mainWindow.isDestroyed() &&
        mainWindow.isVisible() &&
        mainWindow.isFocused() &&
        source.isFocused() &&
        isAuthorized(event) &&
        windowManager.getPreviousActiveWindow() === target
      )
    }

    // Alt 数字键触发时先等待修饰键释放，防止实际发出 Ctrl+Alt+V。
    if (!(await doubleTapManager.waitForModifierKeysReleased())) {
      throw new ClipboardHistoryError('请松开修饰键后重试')
    }
    if (!canPaste()) throw new ClipboardHistoryError('找不到可粘贴的原窗口，可先复制')

    const restoreError = queue
      ? '无法恢复原窗口，未启动连续粘贴'
      : '无法恢复原窗口，内容已复制，可手动粘贴'
    const revision = queue ? await clipboardManager.prepareTextQueue(ids) : 0
    const action = {
      canPaste,
      /**
       * 恢复指定目标并复核前台窗口和剪贴板，再启动队列或发送粘贴按键。
       * @param isCurrent 检查写入的剪贴板内容是否仍然有效。
       * @returns 队列启动或粘贴按键发送后结束的 Promise。
       * @throws 目标、剪贴板或系统按键模拟异常时抛错。
       */
      async paste(isCurrent: () => boolean) {
        let hidden = false
        try {
          await windowManager.withBlurHideSuppressed(async () => {
            // 先尝试恢复并确认前台。恢复失败时保持插件可见。
            if (!isTargetForeground(target)) {
              if (!(await windowManager.restorePreviousWindow())) {
                throw new ClipboardHistoryError(restoreError)
              }
              for (let attempt = 0; attempt < 6 && !isTargetForeground(target); attempt++) {
                await sleep(25)
              }
            }
            if (
              source.isDestroyed() ||
              !isAuthorized(event) ||
              windowManager.getPreviousActiveWindow() !== target ||
              !isTargetForeground(target)
            ) {
              throw new ClipboardHistoryError(restoreError)
            }
            if (!isCurrent()) throw new ClipboardHistoryError('剪贴板内容已变化，请重试')

            if (queue) {
              // 保持编辑页面可见，等独立悬浮窗加载并就绪后再交接；悬浮板允许跨外部窗口点选粘贴。
              await startPasteQueue(
                ids,
                revision,
                board ? isExternalWindowForeground : () => isTargetForeground(target),
                board ? { values: board, pluginPath } : undefined
              )
              if (
                source.isDestroyed() ||
                !isAuthorized(event) ||
                mainWindow.isDestroyed() ||
                !mainWindow.isVisible() ||
                windowManager.getPreviousActiveWindow() !== target ||
                !isTargetForeground(target) ||
                !isCurrent()
              ) {
                cancelPasteQueue()
                throw new ClipboardHistoryError('窗口或剪贴板已变化，未启动粘贴')
              }
              windowManager.hideWindow(false)
              return
            }
            // 单条粘贴仅在隐藏后发送，防止输入进入启动器。
            windowManager.hideWindow(false)
            hidden = true
            // 宿主窗口隐藏后留出短暂焦点交接窗口（最多 45ms），避免部分 Electron/UWP 应用丢粘贴。
            for (let attempt = 0; attempt < 3 && !isTargetForeground(target); attempt++) {
              await sleep(15)
            }
            if (!isCurrent()) throw new ClipboardHistoryError('剪贴板内容已变化，请重试')
            if (!isTargetForeground(target) || !WindowManager.simulatePaste()) {
              throw new ClipboardHistoryError('无法自动粘贴，内容已复制，可手动粘贴')
            }
          })
        } catch (error) {
          if (
            !source.isDestroyed() &&
            isAuthorized(event) &&
            mainWindow &&
            !mainWindow.isDestroyed()
          ) {
            // 隐藏失败后的重显会重新捕获窗口，保留此次操作原来的目标。
            if (hidden) {
              windowManager.showWindow()
              windowManager.setPreviousActiveWindow(target)
            } else if (mainWindow.isVisible()) {
              mainWindow.focus()
              source.focus()
            }
          }
          throw error
        }
      }
    }
    if (!queue) return clipboardManager.useHistoryItems(ids, action)
    // 仅准备队列，用户点选或按下 Ctrl+V 时才写入剪贴板。
    if (!canPaste()) throw new ClipboardHistoryError('原窗口已变化')
    await action.paste(() => revision === clipboardManager.getClipboardRevision())
    return false
  }

  ipcMain.handle(
    'clipboard-history:invoke',
    /**
     * 校验请求来源和操作参数，并转换成稳定的成功或失败返回。
     * @param event Electron IPC 事件。
     * @param operation 请求的操作名。
     * @param payload 此操作的可选参数。
     * @returns 供插件页面显示的操作结果。
     */
    async (event, operation: unknown, payload: unknown = {}) => {
      try {
        if (!isAuthorized(event)) return { success: false, reason: '此页面无权访问剪贴板历史' }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw new ClipboardHistoryError('剪贴板请求参数无效')
        }
        const input = payload as Record<string, unknown>
        switch (operation) {
          case 'editing': {
            if (typeof input.active !== 'boolean') throw new ClipboardHistoryError('编辑状态无效')
            if (!windowManager.setClipboardEditing(event.sender, input.active)) {
              throw new ClipboardHistoryError('当前窗口无法保持显示')
            }
            return { success: true }
          }
          case 'list': {
            if (!subscribers.has(event.sender)) {
              subscribers.add(event.sender)
              if (typeof event.sender.once === 'function') {
                event.sender.once('destroyed', () => subscribers.delete(event.sender))
              }
            }
            return { success: true, ...(await clipboardManager.listHistory(parseQuery(input))) }
          }
          case 'preview':
          case 'thumbnail':
            return {
              success: true,
              dataUrl: await clipboardManager.previewHistoryImage(
                parseId(input.id),
                operation === 'thumbnail'
              )
            }
          case 'text':
            return {
              success: true,
              content: await clipboardManager.getHistoryText(parseId(input.id))
            }
          case 'board':
          case 'queue': {
            if (process.platform !== 'win32')
              throw new ClipboardHistoryError('连续粘贴仅支持 Windows')
            if (
              !Array.isArray(input.ids) ||
              input.ids.length < 2 ||
              input.ids.length > MAX_SELECTION
            ) {
              throw new ClipboardHistoryError('请选择 2 到 100 条文本')
            }
            let board: string[] | undefined
            if (operation === 'board') {
              // 限制单次会话总大小，禁止无效索引绕过历史的类型检查。
              const values = input.values
              if (
                !Array.isArray(values) ||
                !values.length ||
                values.length > MAX_SELECTION ||
                values.some((v) => typeof v !== 'string' || !v || v.includes('\0')) ||
                values.reduce((n, v) => n + v.length, 0) > 1048576
              ) {
                throw new ClipboardHistoryError('悬浮板文本无效或过长')
              }
              board = values
            }
            await useItems(event, input.ids.map(parseId), true, true, board)
            return { success: true }
          }
          case 'use': {
            if (typeof input.paste !== 'boolean')
              throw new ClipboardHistoryError('请选择复制或粘贴')
            const pasted = await useItems(event, parseIds(input.ids), input.paste)
            return { success: true, pasted }
          }
          case 'favorite':
            if (typeof input.favorite !== 'boolean') throw new ClipboardHistoryError('收藏状态无效')
            await clipboardManager.setHistoryFavorite(parseIds(input.ids), input.favorite)
            return { success: true }
          case 'delete':
            return {
              success: true,
              count: await clipboardManager.deleteHistoryItems(parseIds(input.ids))
            }
          case 'clear':
            return { success: true, count: await clipboardManager.clear() }
          case 'settings':
            return { success: true, ...clipboardManager.getHistorySettings() }
          case 'imageUsage':
            return { success: true, ...(await clipboardManager.getHistoryImageUsage()) }
          case 'updateSettings': {
            const { paused } = input
            if (paused !== undefined && typeof paused !== 'boolean') {
              throw new ClipboardHistoryError('剪贴板暂停状态无效')
            }
            const settings = await clipboardManager.updateHistorySettings({
              ...(paused !== undefined ? { paused } : {})
            })
            return { success: true, ...settings }
          }
          default:
            return { success: false, reason: '不支持此剪贴板操作' }
        }
      } catch (error) {
        if (error instanceof ClipboardHistoryError) return { success: false, reason: error.message }
        console.error('[Clipboard] 历史接口失败:', error)
        return { success: false, reason: '剪贴板操作失败，请重试' }
      }
    }
  )
}
