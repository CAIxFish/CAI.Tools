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
import {
  PasswordVaultError,
  type ConnectionCopyFormat,
  type VaultCategory,
  type VaultEnvironment,
  type VaultServiceEngine
} from './types'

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
 * 收集 Windows 认证期间需要临时取消置顶的可见窗口列表。
 * @param owner 承载当前密码箱视图的可见宿主窗口。
 * @returns 认证前处于置顶状态的窗口数组（去重）。
 */
function collectAlwaysOnTopWindowsForAuth(owner: BrowserWindow): BrowserWindow[] {
  const seen = new Set<BrowserWindow>()
  const windows: BrowserWindow[] = []
  /**
   * 去重记录认证前处于可见置顶状态的窗口。
   * @param candidate 待检查窗口。
   * @returns 无返回值。
   */
  const pushIfAlwaysOnTop = (candidate: BrowserWindow | null | undefined): void => {
    if (
      !candidate ||
      seen.has(candidate) ||
      (typeof candidate.isDestroyed === 'function' && candidate.isDestroyed()) ||
      (typeof candidate.isVisible === 'function' && !candidate.isVisible()) ||
      typeof candidate.isAlwaysOnTop !== 'function' ||
      !candidate.isAlwaysOnTop()
    ) {
      return
    }
    seen.add(candidate)
    windows.push(candidate)
  }

  pushIfAlwaysOnTop(owner)

  // 当密码箱位于独立分离窗口时，若主窗口仍可见且置顶，也需一并临时退让层级。
  const mainWindow =
    typeof windowManager.getMainWindow === 'function' ? windowManager.getMainWindow() : null
  pushIfAlwaysOnTop(mainWindow)

  // 降级其余处于置顶层的可见宿主窗口，确保系统 Windows 认证弹窗不会被应用窗口遮挡。
  if (typeof BrowserWindow.getAllWindows === 'function') {
    for (const win of BrowserWindow.getAllWindows()) {
      pushIfAlwaysOnTop(win)
    }
  }

  return windows
}

/**
 * 在 Windows 身份认证期间协调宿主窗口置顶层级与父窗口句柄，并在结束后可靠恢复。
 * @param owner 承载密码箱视图的可见宿主窗口。
 * @param task 需在降级置顶状态下执行的异步认证任务。
 * @returns 认证任务的返回值。
 */
async function runWithWindowsAuthCoordination<T>(
  owner: BrowserWindow,
  task: (parentWindowHandle?: Buffer) => Promise<T>
): Promise<T> {
  const alwaysOnTopWindows = collectAlwaysOnTopWindowsForAuth(owner)
  const parentWindowHandle =
    typeof owner.getNativeWindowHandle === 'function' ? owner.getNativeWindowHandle() : undefined

  // 临时取消置顶，避免 WS_EX_TOPMOST 窗口遮挡非置顶的 Windows Hello 或安全凭据窗口。
  for (const win of alwaysOnTopWindows) {
    if (!win.isDestroyed() && typeof win.setAlwaysOnTop === 'function') {
      win.setAlwaysOnTop(false)
    }
  }

  try {
    return await task(parentWindowHandle)
  } finally {
    // 兜底恢复父窗口交互状态，防止原生模态弹窗期间子进程超时被强杀后窗口保持禁用。
    if (!owner.isDestroyed() && typeof owner.setEnabled === 'function') {
      owner.setEnabled(true)
    }
    // 仅恢复认证前原本置顶的窗口，不改变未置顶分离窗口的状态。
    for (const win of alwaysOnTopWindows) {
      if (!win.isDestroyed() && typeof win.setAlwaysOnTop === 'function') {
        win.setAlwaysOnTop(true)
      }
    }
  }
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
  const devToolsCleanupByView = new Map<WebContents, () => void>()
  const protectedOwners = new Set<BrowserWindow>()
  const pendingPastes = new Map<WebContents, PendingPaste>()

  /**
   * 在非 E2E 模式下为解锁态承载密码箱视图的窗口开启 OS 内容保护（防截屏与屏幕共享）。
   * @param owner 可见宿主窗口。
   * @returns 无返回值。
   */
  function applyOwnerContentProtection(owner: BrowserWindow): void {
    if (process.env.ZTOOLS_E2E === '1' || typeof owner.setContentProtection !== 'function') {
      return
    }
    owner.setContentProtection(true)
    if (!protectedOwners.has(owner)) {
      protectedOwners.add(owner)
      owner.once('closed', () => protectedOwners.delete(owner))
    }
  }

  /**
   * 撤销所有已开启内容保护的密码箱宿主窗口，恢复常规显示行为。
   * @returns 无返回值。
   */
  function clearAllContentProtection(): void {
    for (const owner of protectedOwners) {
      if (!owner.isDestroyed() && typeof owner.setContentProtection === 'function') {
        owner.setContentProtection(false)
      }
    }
    protectedOwners.clear()
  }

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
   * 候选草稿摘要（不含任何明文账号、密码或连接串）。
   */
  interface StagedCandidateSummary {
    name: string
    kind: string
    url: string
    suggestedCategory: VaultCategory
    engine: VaultServiceEngine
    environment: VaultEnvironment
    hasUsername: boolean
    hasPassword: boolean
    warnings: string[]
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
    candidates: StagedCandidateSummary[]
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

    // 只发布显式允许显示的非敏感元数据，未选择的凭据留在主进程。
    return {
      success: true,
      requestId,
      candidates: drafts.map((draft) => ({
        name: draft.name,
        kind: draft.kind,
        url: draft.url,
        suggestedCategory: draft.suggestedCategory ?? 'other',
        engine: draft.connectionHint?.engine ?? 'other',
        environment: draft.connectionHint?.environment ?? '',
        hasUsername: Boolean(draft.username),
        hasPassword: Boolean(draft.password),
        warnings: draft.warnings
      }))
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
   * 登记已授权的密码箱视图以便锁定状态广播与生产环境 DevTools 监听。
   * @param sender 调用方 WebContents。
   * @returns 无返回值。
   */
  function trackAuthorizedView(sender: WebContents): void {
    if (authorizedViews.has(sender)) return
    authorizedViews.add(sender)
    const viewId = sender.id

    // 生产模式下打开 DevTools 立即撤销会话并清零内存主密钥。
    let detachDevTools: (() => void) | undefined
    if (!isDevelopmentRuntime() && typeof sender.on === 'function') {
      /**
       * DevTools 开启时自动锁定密码箱会话。
       * @returns 无返回值。
       */
      const onDevToolsOpened = (): void => {
        service.lockSession()
      }
      sender.on('devtools-opened', onDevToolsOpened)
      detachDevTools = () => sender.removeListener('devtools-opened', onDevToolsOpened)
      devToolsCleanupByView.set(sender, detachDevTools)
    }

    /**
     * 撤销被销毁视图的候选及授权记录。
     * @returns 无返回值。
     */
    const onDestroyed = (): void => {
      clearPendingPaste(sender)
      detachDevTools?.()
      devToolsCleanupByView.delete(sender)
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
    clearAllContentProtection()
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
          case 'status': {
            const status = await service.getStatus()
            if (status.unlocked) {
              try {
                applyOwnerContentProtection(requireVisibleOwner(event.sender))
              } catch {
                // 视图尚未挂载或不可见时跳过内容保护设置。
              }
            }
            return { success: true, status }
          }
          case 'initialize': {
            const owner = requireVisibleOwner(event.sender)
            const status = await service.initialize({
              masterPassword: String(input.masterPassword ?? ''),
              confirmPassword: String(input.confirmPassword ?? ''),
              enableWindowsAuth: input.enableWindowsAuth === true
            })
            if (status.unlocked) applyOwnerContentProtection(owner)
            return { success: true, status }
          }
          case 'unlockPassword': {
            const owner = requireVisibleOwner(event.sender)
            const status = await service.unlockWithPassword(String(input.masterPassword ?? ''))
            if (status.unlocked) applyOwnerContentProtection(owner)
            return { success: true, status }
          }
          case 'unlockWindows': {
            const source = event.sender
            const owner = requireVisibleOwner(source)
            let unlocked: Awaited<ReturnType<PasswordVaultService['unlockWithWindowsAuth']>>
            try {
              // 抑制系统认证弹窗抢占焦点导致主启动器窗口自动隐藏，同时临时降级置顶层级并传递父窗口句柄。
              unlocked = await windowManager.withBlurHideSuppressed(() =>
                runWithWindowsAuthCoordination(owner, (parentWindowHandle) =>
                  service.unlockWithWindowsAuth(
                    parentWindowHandle ? { parentWindowHandle } : undefined
                  )
                )
              )
            } catch (error) {
              // 用户取消或认证失败后，若窗口仍可见则归还焦点以便直接输入主密码。
              if (
                error instanceof PasswordVaultError &&
                (error.code === 'WINDOWS_AUTH_CANCELED' || error.code === 'WINDOWS_AUTH_FAILED') &&
                !owner.isDestroyed() &&
                owner.isVisible() &&
                !owner.isMinimized()
              ) {
                owner.focus()
                if (!source.isDestroyed()) {
                  source.focus()
                }
              }
              throw error
            }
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
            if (unlocked.status.unlocked) applyOwnerContentProtection(owner)
            return { success: true, ...unlocked }
          }
          case 'lock':
            clearAllContentProtection()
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
          case 'parseText': {
            const sender = event.sender
            clearPendingPaste(sender)
            const owner = requireVisibleOwner(sender)
            if (!service.isUnlocked()) {
              throw new PasswordVaultError('密码箱已锁定，请先解锁', 'VAULT_LOCKED')
            }
            const rawText = typeof input.text === 'string' ? input.text : ''
            const { drafts, reason } = parseCredentialText(rawText)
            if (!drafts.length) {
              return { success: false, reason: reason || '未识别到可导入的连接或账号信息' }
            }
            return stagePaste(sender, owner.id, drafts)
          }
          case 'importClipboardCandidates': {
            const sender = event.sender
            const owner = requireVisibleOwner(sender)
            if (!service.isUnlocked()) {
              throw new PasswordVaultError('密码箱已锁定，请先解锁', 'VAULT_LOCKED')
            }
            const pending = pendingPastes.get(sender)
            if (!pending || pending.requestId !== input.requestId) {
              return { success: false, reason: CANDIDATE_EXPIRED }
            }
            clearPendingPaste(sender)
            if (pending.ownerId !== owner.id || Date.now() >= pending.expiresAt) {
              return { success: false, reason: CANDIDATE_EXPIRED }
            }

            const rawIndices = Array.isArray(input.indices)
              ? input.indices
              : pending.drafts.map((_d, i) => i)
            const uniqueIndices = Array.from(
              new Set(
                rawIndices.filter(
                  (idx): idx is number =>
                    typeof idx === 'number' &&
                    Number.isInteger(idx) &&
                    idx >= 0 &&
                    idx < pending.drafts.length
                )
              )
            )
            if (uniqueIndices.length === 0) {
              return { success: false, reason: '请至少选择一条要导入的连接' }
            }

            const selectedPayloads = uniqueIndices.map((idx) => {
              const draft = pending.drafts[idx]
              return {
                title: draft.name,
                username: draft.username,
                password: draft.password,
                url: draft.url,
                category: draft.suggestedCategory ?? 'other',
                ...(draft.connectionHint ? { connection: draft.connectionHint } : {})
              }
            })
            const imported = service.batchCreateItems(selectedPayloads)
            return { success: true, items: imported, count: imported.length }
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
                  : never,
                environment: (typeof input.environment === 'string'
                  ? input.environment
                  : 'all') as Parameters<PasswordVaultService['listItems']>[0] extends infer Q
                  ? Q extends { environment?: infer E }
                    ? E
                    : never
                  : never
              })
            }
          case 'getConnectionPreviews':
            return {
              success: true,
              previews: service.getConnectionPreviews(String(input.id ?? ''))
            }
          case 'copyConnection':
            return {
              success: true,
              ...service.copyConnection(
                String(input.id ?? ''),
                String(input.format ?? '') as ConnectionCopyFormat
              )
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
          case 'getAuditLog':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              entries: service.getAuditLog()
            }
          case 'resetVault':
            clearAllContentProtection()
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
        // 解析库的异常可能包含输入片段，剪贴板或文本解析路径只返回固定提示。
        if (operation === 'parseClipboard' || operation === 'parseText') {
          return { success: false, reason: '读取或识别连接配置失败，请检查内容后重试' }
        }
        console.error('[PasswordVault] 操作失败:', error instanceof Error ? error.message : error)
        return { success: false, reason: '密码箱操作失败，请重试' }
      }
    }
  )

  activeCleanup = () => {
    clearAllContentProtection()
    unsubscribeLocked()
    unsubscribeHidden()
    powerMonitor?.off?.('lock-screen', handleSystemLock)
    powerMonitor?.off?.('suspend', handleSystemLock)
    ipcMain.removeHandler('password-vault:invoke')
    for (const detach of devToolsCleanupByView.values()) detach()
    devToolsCleanupByView.clear()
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
