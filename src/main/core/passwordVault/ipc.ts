import {
  BrowserWindow,
  ipcMain,
  powerMonitor,
  type IpcMainInvokeEvent,
  type WebContents
} from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PluginManager } from '../../managers/pluginManager'
import clipboardManager from '../../managers/clipboardManager'
import windowManager from '../../managers/windowManager'
import { getInternalPluginPath } from '../internalPlugins'
import { isDevelopmentRuntime } from '../runtimeMode'
import { passwordVaultService, type PasswordVaultService } from './service'
import { PasswordVaultError } from './types'

const PLUGIN_NAME = 'password-vault'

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
    sender.once('destroyed', () => {
      if (authorizedViews.delete(sender)) service.handlePluginHidden()
    })
  }

  /**
   * 识别当前可见且承载本次请求视图的主窗口或分离窗口。
   * @param sender 发起认证的密码箱页面。
   * @returns 当前可见的宿主窗口。
   * @throws 页面已隐藏或不再挂载时抛错，避免后台发起新的认证。
   */
  function requireVisibleOwner(sender: WebContents): BrowserWindow {
    const owner = BrowserWindow.getAllWindows().find(
      (window) =>
        window.isVisible() &&
        !window.isMinimized() &&
        window.contentView.children.some(
          (view) => 'webContents' in view && view.webContents === sender
        )
    )
    if (!owner) {
      throw new PasswordVaultError('请在可见的密码箱窗口中操作', 'VAULT_VIEW_HIDDEN')
    }
    return owner
  }

  const unsubscribeLocked = service.onLocked(() => {
    for (const view of authorizedViews) {
      if (!view.isDestroyed()) {
        view.send('password-vault:locked')
      }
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
        console.error('[PasswordVault] 操作失败:', error instanceof Error ? error.message : error)
        return { success: false, reason: '密码箱操作失败，请重试' }
      }
    }
  )

  activeCleanup = () => {
    unsubscribeLocked()
    powerMonitor?.off?.('lock-screen', handleSystemLock)
    powerMonitor?.off?.('suspend', handleSystemLock)
    ipcMain.removeHandler('password-vault:invoke')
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
