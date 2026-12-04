import {
  BrowserWindow,
  clipboard,
  ipcMain,
  powerMonitor,
  type IpcMainInvokeEvent,
  type WebContents
} from 'electron'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PluginManager } from '../../managers/pluginManager'
import clipboardManager from '../../managers/clipboardManager'
import windowManager from '../../managers/windowManager'
import { getInternalPluginPath } from '../internalPlugins'
import { isDevelopmentRuntime } from '../runtimeMode'
import { parseCredentialText, type CredentialDraft } from './parseCredentialText'
import { passwordVaultService, type PasswordVaultService } from './service'
import { PasswordVaultError } from './types'

const PLUGIN_NAME = 'password-vault'
const CANDIDATE_TTL_MS = 60_000
const CANDIDATE_EXPIRED = '识别结果已失效，请重新粘贴并填充'

interface PendingPaste {
  requestId: string
  ownerId: number
  drafts: CredentialDraft[]
  expiresAt: number
  dispose: () => void
}

let activeCleanup: (() => void) | null = null

/**
 * 校验输入为非数组普通对象，供 IPC 请求参数解析使用。
 * @param value 调用方传入的载荷。
 * @returns 校验后的键值对对象。
 * @throws 当载荷不是合法对象时抛错。
 */
function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PasswordVaultError('密码箱请求参数无效')
  }
  return value as Record<string, unknown>
}

/**
 * 注册密码箱专用 IPC 接口，仅授权随包内置密码箱插件的顶层页面。
 * @param pluginManager 用于识别调用方 WebContents 身份的插件管理器。
 * @param service 可选密码箱服务实例（测试可注入）。
 * @returns 无返回值。
 */
export function registerPasswordVaultIPC(
  pluginManager: Pick<PluginManager, 'getPluginInfoByWebContents'>,
  service: PasswordVaultService = passwordVaultService
): void {
  // 若重复初始化，先清理旧的监听器与通道。
  cleanupPasswordVault()

  // 为默认宿主实例装配敏感剪贴板能力。
  if (service === passwordVaultService) {
    service.setClipboardAdapter(clipboardManager)
  }

  const pluginPath = path.join(
    getInternalPluginPath(PLUGIN_NAME),
    isDevelopmentRuntime() ? 'public' : ''
  )
  const entryUrl = pathToFileURL(path.join(pluginPath, 'index.html')).href
  const authorizedViews = new Set<WebContents>()
  const pendingPastes = new Map<WebContents, PendingPaste>()

  /**
   * 撤销当前视图的候选草稿并清理关联监听。
   * @param sender 发起粘贴的视图。
   * @returns 无返回值。
   */
  function clearPendingPaste(sender: WebContents): void {
    const pending = pendingPastes.get(sender)
    if (!pending) return
    pendingPastes.delete(sender)
    pending.dispose()
  }

  /**
   * 将多条草稿暂存在主进程，仅向发起方返回候选摘要。
   * @param sender 发起粘贴的视图。
   * @param ownerId 初次发起读取时承载视图的窗口 ID。
   * @param drafts 本次解析得到的完整候选草稿。
   * @returns 一次性请求标识，以及不含账号和密码的摘要。
   */
  function stagePaste(
    sender: WebContents,
    ownerId: number,
    drafts: CredentialDraft[]
  ): {
    success: true
    requestId: string
    candidates: Pick<CredentialDraft, 'name' | 'kind' | 'url'>[]
  } {
    const requestId = randomUUID()
    const expiresAt = Date.now() + CANDIDATE_TTL_MS

    // 视图重新导航时，即使 WebContents 被复用，原页面的候选也应失效。
    /**
     * 撤销本次候选选择。
     * @returns 无返回值。
     */
    const expire = (): void => clearPendingPaste(sender)
    const timer = setTimeout(expire, CANDIDATE_TTL_MS)
    timer.unref()
    sender.once('did-start-navigation', expire)
    pendingPastes.set(sender, {
      requestId,
      ownerId,
      drafts,
      expiresAt,
      /**
       * 解除当前候选的计时器和导航监听。
       * @returns 无返回值。
       */
      dispose(): void {
        clearTimeout(timer)
        sender.removeListener('did-start-navigation', expire)
      }
    })

    // 只发布显式允许显示的字段，未选择的凭据留在主进程。
    return {
      success: true,
      requestId,
      candidates: drafts.map(({ name, kind, url }) => ({ name, kind, url }))
    }
  }

  /**
   * 核对插件身份、随包路径与发起请求的顶层 frame URL。
   * @param event 当前 IPC 调用事件。
   * @returns 来自受信任密码箱插件主页面时返回 true。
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
   * 登记已授权的密码箱视图以便锁定状态广播。
   * @param sender 调用方 WebContents。
   * @returns 无返回值。
   */
  function trackAuthorizedView(sender: WebContents): void {
    if (authorizedViews.has(sender)) return
    authorizedViews.add(sender)
    const viewId = sender.id
    /**
     * 撤销被销毁视图的候选及授权记录。
     * @returns 无返回值。
     */
    const onDestroyed = (): void => {
      clearPendingPaste(sender)
      if (authorizedViews.delete(sender)) service.handlePluginHidden(viewId)
    }
    sender.once('destroyed', onDestroyed)
  }

  /**
   * 识别当前可见且承载本次请求视图的主窗口或分离窗口。
   * @param sender 发起敏感操作的密码箱页面。
   * @returns 当前可见的宿主窗口。
   * @throws 页面已隐藏或不再挂载时抛错，避免后台执行敏感操作。
   */
  function requireVisibleOwner(sender: WebContents): BrowserWindow {
    const owner = BrowserWindow.getAllWindows().find(
      (window) =>
        window.isVisible() &&
        !window.isMinimized() &&
        window.contentView.children.some(
          (view) => 'webContents' in view && view.webContents === sender && view.getVisible()
        )
    )
    if (!owner) {
      throw new PasswordVaultError('请在可见的密码箱窗口中操作', 'VAULT_VIEW_HIDDEN')
    }
    return owner
  }

  const unsubscribeLocked = service.onLocked(() => {
    for (const sender of pendingPastes.keys()) clearPendingPaste(sender)
    for (const view of authorizedViews) {
      if (!view.isDestroyed()) {
        view.send('password-vault:locked')
      }
    }
  })

  const unsubscribeHidden = service.onViewHidden((viewId) => {
    for (const view of authorizedViews) {
      if (viewId !== undefined && view.id !== viewId) continue
      clearPendingPaste(view)
      if (!view.isDestroyed()) view.send('password-vault:paste-hidden')
    }
  })

  /**
   * 系统进入锁屏或休眠时直接撤销会话及在途认证。
   * @returns 无返回值。
   */
  const handleSystemLock = (): void => {
    service.lockSession()
  }

  powerMonitor?.on?.('lock-screen', handleSystemLock)
  powerMonitor?.on?.('suspend', handleSystemLock)

  ipcMain.removeHandler('password-vault:invoke')
  ipcMain.handle(
    'password-vault:invoke',
    /**
     * 校验调用来源与操作参数并分发到密码箱核心服务。
     * @param event Electron IPC 调用事件。
     * @param operation 操作名称。
     * @param payload 操作参数。
     * @returns 统一格式的成功或失败响应对象。
     */
    async (event: IpcMainInvokeEvent, operation: unknown, payload: unknown = {}) => {
      try {
        if (!isAuthorized(event)) {
          return { success: false, reason: '此页面无权访问密码箱' }
        }
        trackAuthorizedView(event.sender)

        const input = payload === undefined ? {} : asRecord(payload)

        switch (operation) {
          case 'status':
            return { success: true, status: await service.getStatus() }
          case 'initialize':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              status: await service.initialize({
                masterPassword: String(input.masterPassword ?? ''),
                confirmPassword: String(input.confirmPassword ?? ''),
                enableWindowsAuth: input.enableWindowsAuth === true
              })
            }
          case 'unlockPassword':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              status: await service.unlockWithPassword(String(input.masterPassword ?? ''))
            }
          case 'unlockWindows': {
            const source = event.sender
            const owner = requireVisibleOwner(source)
            // 抑制系统认证弹窗抢占焦点导致主启动器窗口自动隐藏。
            const unlocked = await windowManager.withBlurHideSuppressed(async () => {
              return service.unlockWithWindowsAuth()
            })
            if (
              unlocked.status.unlocked &&
              !owner.isDestroyed() &&
              owner.isVisible() &&
              !owner.isMinimized()
            ) {
              owner.focus()
              if (!source.isDestroyed()) {
                source.focus()
              }
            }
            return { success: true, ...unlocked }
          }
          case 'lock':
            return { success: true, status: await service.lock() }
          case 'parseClipboard': {
            // 只允许可见且已解锁的密码箱显式读取本次剪贴板。
            const sender = event.sender
            clearPendingPaste(sender)
            const owner = requireVisibleOwner(sender)
            if (!service.isUnlocked()) {
              throw new PasswordVaultError('密码箱已锁定，请先解锁', 'VAULT_LOCKED')
            }
            const { drafts, reason } = parseCredentialText(clipboard.readText())
            if (!drafts.length) {
              return { success: false, reason: reason || '未识别到可填充的字段' }
            }
            return drafts.length === 1
              ? { success: true, draft: drafts[0] }
              : stagePaste(sender, owner.id, drafts)
          }
          case 'selectClipboardCandidate': {
            const sender = event.sender
            const owner = requireVisibleOwner(sender)
            if (!service.isUnlocked()) {
              throw new PasswordVaultError('密码箱已锁定，请先解锁', 'VAULT_LOCKED')
            }
            const pending = pendingPastes.get(sender)
            if (!pending || pending.requestId !== input.requestId) {
              return { success: false, reason: CANDIDATE_EXPIRED }
            }

            // 只消费当前视图的匹配请求。到期后即使定时器尚未执行也拒绝读取。
            clearPendingPaste(sender)
            const index = input.index
            const draft =
              pending.ownerId === owner.id &&
              Date.now() < pending.expiresAt &&
              typeof index === 'number' &&
              Number.isInteger(index)
                ? pending.drafts[index]
                : undefined
            return draft ? { success: true, draft } : { success: false, reason: CANDIDATE_EXPIRED }
          }
          case 'cancelClipboardCandidates': {
            const sender = event.sender
            if (pendingPastes.get(sender)?.requestId === input.requestId) clearPendingPaste(sender)
            return { success: true }
          }
          case 'list':
            return {
              success: true,
              ...service.listItems({
                query: typeof input.query === 'string' ? input.query : '',
                category: (typeof input.category === 'string'
                  ? input.category
                  : 'all') as Parameters<PasswordVaultService['listItems']>[0] extends infer Q
                  ? Q extends { category?: infer C }
                    ? C
                    : never
                  : never
              })
            }
          case 'getSecret':
            return {
              success: true,
              secret: service.getItemSecret(String(input.id ?? ''))
            }
          case 'getTotp':
            return {
              success: true,
              totp: service.getItemTotp(String(input.id ?? ''))
            }
          case 'create':
            return {
              success: true,
              item: service.createItem(
                input as unknown as Parameters<PasswordVaultService['createItem']>[0]
              )
            }
          case 'update':
            return {
              success: true,
              item: service.updateItem(
                String(input.id ?? ''),
                input as unknown as Parameters<PasswordVaultService['updateItem']>[1]
              )
            }
          case 'delete':
            return {
              success: true,
              deleted: service.deleteItem(String(input.id ?? ''))
            }
          case 'toggleFavorite':
            return {
              success: true,
              item: service.toggleFavorite(
                String(input.id ?? ''),
                typeof input.favorite === 'boolean' ? input.favorite : undefined
              )
            }
          case 'copyField':
            return {
              success: true,
              ...service.copyField(
                String(input.id ?? ''),
                String(input.field ?? '') as 'username' | 'password' | 'url' | 'totp'
              )
            }
          case 'copySelection':
            return { success: true, ...service.copySelection(input.text) }
          case 'generatePassword':
            return {
              success: true,
              password: service.generatePassword(input)
            }
          case 'changeMasterPassword':
            return {
              success: true,
              status: await service.changeMasterPassword({
                currentPassword: String(input.currentPassword ?? ''),
                newPassword: String(input.newPassword ?? ''),
                confirmPassword: String(input.confirmPassword ?? '')
              })
            }
          case 'updateSettings':
            return {
              success: true,
              status: await service.updateSettings(input)
            }
          case 'resetVault':
            return {
              success: true,
              status: await service.resetVault(String(input.confirmText ?? ''))
            }
          default:
            return { success: false, reason: '不支持此密码箱操作' }
        }
      } catch (error) {
        if (error instanceof PasswordVaultError) {
          return { success: false, reason: error.message, code: error.code }
        }
        // 解析库的异常可能包含输入片段，剪贴板路径只返回固定提示。
        if (operation === 'parseClipboard') {
          return { success: false, reason: '读取或识别剪贴板失败，请检查内容后重试' }
        }
        console.error('[PasswordVault] 操作失败:', error instanceof Error ? error.message : error)
        return { success: false, reason: '密码箱操作失败，请重试' }
      }
    }
  )

  activeCleanup = () => {
    unsubscribeLocked()
    unsubscribeHidden()
    powerMonitor?.off?.('lock-screen', handleSystemLock)
    powerMonitor?.off?.('suspend', handleSystemLock)
    ipcMain.removeHandler('password-vault:invoke')
    for (const sender of pendingPastes.keys()) clearPendingPaste(sender)
    authorizedViews.clear()
    service.cleanup()
  }
}

/**
 * 清理密码箱 IPC 监听、系统锁屏订阅及内存密钥。
 * @returns 无返回值。
 */
export function cleanupPasswordVault(): void {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
}
