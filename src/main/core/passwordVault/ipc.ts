import {
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  powerMonitor,
  type IpcMainInvokeEvent,
  type WebContents
} from 'electron'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PluginManager } from '../../managers/pluginManager'
import clipboardManager from '../../managers/clipboardManager'
import windowManager from '../../managers/windowManager'
import { getInternalPluginPath } from '../internalPlugins'
import { isDevelopmentRuntime } from '../runtimeMode'
import { parseCredentialText, type CredentialDraft } from './parseCredentialText'
import { convertDatabaseDraft } from './convertDatabaseDraft'
import { testVaultConnection } from './testConnection'
import {
  buildEncryptedFileVaultItemInput,
  decryptVaultFileToMemory,
  ENCRYPTED_FILE_EXTENSION,
  encryptMemoryContentToNewVaultFile,
  encryptMemoryContentToVaultFile,
  getEncryptedCopyOutputSuggestion,
  getFileOutputSuggestion,
  MAX_MEMORY_EDIT_BYTES,
  transformVaultFile,
  validateFilePassword,
  type FileEncryptionMode
} from './fileEncryption'
import {
  passwordVaultService,
  type PasswordVaultService,
  type StagedPasswordUpdate
} from './service'
import {
  PasswordVaultError,
  type ConnectionCopyFormat,
  type VaultCategory,
  type VaultEnvironment,
  type VaultItemSummary,
  type VaultRecentEncryptedFileRecord,
  type VaultRecentEncryptedFileSummary,
  type VaultServiceEngine
} from './types'

const PLUGIN_NAME = 'password-vault'
const CANDIDATE_TTL_MS = 60_000
const CANDIDATE_EXPIRED = '识别结果已失效，请重新粘贴并填充'

interface PendingPaste {
  requestId: string
  ownerId: number
  drafts: CredentialDraft[]
  fromClipboard: boolean
  rotation?: StagedPasswordUpdate
  expiresAt: number
  dispose: () => void
}

interface FileSelection {
  mode: FileEncryptionMode
  path: string | null
  lifetime: AbortController
}

interface MemoryFileSession {
  sessionId: string
  ownerId: number
  source: string
  name: string
  passwordBuf: Buffer
  vaultItemId?: string
  hadBom: boolean
  initialSize: number
  initialMtimeMs: number
  lifetime: AbortController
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
    // 在应用启动时移除历史快捷解锁配置，无需用户先进入密码箱。
    service.getStatus()
  }

  const pluginPath = path.join(
    getInternalPluginPath(PLUGIN_NAME),
    isDevelopmentRuntime() ? 'public' : ''
  )
  const entryUrl = pathToFileURL(path.join(pluginPath, 'index.html')).href
  const authorizedViews = new Set<WebContents>()
  const devToolsCleanupByView = new Map<WebContents, () => void>()
  const protectedOwners = new Map<BrowserWindow, number>()
  const protectedOwnerCloseListeners = new WeakSet<BrowserWindow>()
  const pendingPastes = new Map<WebContents, PendingPaste>()
  const connectionTests = new Map<WebContents, AbortController>()
  const fileSelections = new Map<WebContents, FileSelection>()
  const memoryFileSessions = new Map<WebContents, MemoryFileSession>()
  let activeFileJob: FileSelection | null = null

  /**
   * 撤销视图的文件授权并取消尚未发布的输出。
   * @param sender 当前密码箱视图。
   * @returns 无返回值。
   */
  function cancelFileSelection(sender: WebContents): void {
    const selection = fileSelections.get(sender)
    fileSelections.delete(sender)
    selection?.lifetime.abort()
  }

  /**
   * 结束并清理指定视图的内存编辑会话，擦除内存中的文件密码缓冲区。
   * @param sender 当前密码箱视图。
   * @returns 无返回值。
   */
  function closeMemoryFileSession(sender: WebContents): void {
    const session = memoryFileSessions.get(sender)
    if (!session) return
    memoryFileSessions.delete(sender)
    session.lifetime.abort()
    session.passwordBuf.fill(0)
    session.dispose()
  }

  /**
   * 解析解密所需的独立文件密码：支持直接从已解锁的密码箱条目读取（仅限主进程）。
   * @param input 渲染层传入的解密参数。
   * @returns 校验通过的文件密码文本及所用的密码箱条目 ID（手动输入时为空字符串）。
   * @throws 密码箱锁定、条目无效或密码格式不合法时抛错。
   */
  function resolveDecryptionSecret(input: Record<string, unknown>): {
    password: string
    vaultItemId: string
  } {
    const vaultItemId = typeof input.vaultItemId === 'string' ? input.vaultItemId.trim() : ''
    if (vaultItemId) {
      const secret = service.getItemPasswordForFileDecryption(vaultItemId)
      return {
        password: validateFilePassword('decrypt', secret.password),
        vaultItemId
      }
    }
    return {
      password: validateFilePassword('decrypt', input.password),
      vaultItemId: ''
    }
  }

  /**
   * 将成功加密或解密的文件记录到密码箱加密最近列表，写入异常不掩盖主流程结果。
   * @param input 最近文件记录载荷。
   * @returns 无返回值。
   */
  function recordRecentFileSafely(input: {
    filePath: string
    lastMode: 'memory' | 'disk'
    lastAction: 'encrypt' | 'decrypt'
    lastVaultItemId?: string
  }): void {
    if (typeof service.recordRecentEncryptedFile !== 'function' || !service.isUnlocked()) return
    try {
      service.recordRecentEncryptedFile(input)
    } catch {
      // 最近文件持久化异常不应覆盖已完成的加解密成功结果。
    }
  }

  /**
   * 检查最近文件是否存在并构造面向渲染层的脱敏摘要。
   * @param record 主进程解密持有的最近文件记录。
   * @returns 附带目录提示与存在性标记的最近文件摘要。
   */
  async function toRecentFileSummary(
    record: VaultRecentEncryptedFileRecord
  ): Promise<VaultRecentEncryptedFileSummary> {
    let exists = false
    try {
      const info = await stat(record.path)
      exists = info.isFile()
    } catch {
      exists = false
    }
    return {
      id: record.id,
      name: record.name,
      dirHint: path.dirname(record.path),
      lastOpenedAt: record.lastOpenedAt,
      lastMode: record.lastMode,
      lastAction: record.lastAction,
      ...(record.lastVaultItemId ? { lastVaultItemId: record.lastVaultItemId } : {}),
      exists
    }
  }

  /**
   * 撤销一个视图的连接探测，并阻止旧结果污染后续会话。
   * @param sender 发起测试的密码箱视图。
   * @returns 无返回值。
   */
  function cancelConnectionTest(sender: WebContents): void {
    const controller = connectionTests.get(sender)
    connectionTests.delete(sender)
    controller?.abort()
  }

  /**
   * 在非 E2E 模式下为解锁态承载密码箱视图的窗口开启 OS 内容保护（防截屏与屏幕共享）。
   * @param owner 可见宿主窗口。
   * @param viewId 受保护的密码箱视图 ID。
   * @returns 无返回值。
   */
  function applyOwnerContentProtection(owner: BrowserWindow, viewId: number): void {
    if (process.env.ZTOOLS_E2E === '1' || typeof owner.setContentProtection !== 'function') {
      return
    }
    if (protectedOwners.get(owner) === viewId) return
    owner.setContentProtection(true)
    if (!protectedOwnerCloseListeners.has(owner)) {
      /**
       * 窗口关闭时释放保护状态的记录。
       * @returns 无返回值。
       */
      const onOwnerClosed = (): void => {
        protectedOwners.delete(owner)
      }
      owner.once('closed', onOwnerClosed)
      protectedOwnerCloseListeners.add(owner)
    }
    protectedOwners.set(owner, viewId)
  }

  /**
   * 撤销指定密码箱视图或整个密码箱会话的宿主窗口内容保护。
   * @param viewId 需要恢复的视图 ID，省略时恢复全部。
   * @returns 无返回值。
   */
  function clearContentProtection(viewId?: number): void {
    for (const [owner, protectedViewId] of protectedOwners) {
      if (viewId !== undefined && viewId !== protectedViewId) continue
      if (!owner.isDestroyed() && typeof owner.setContentProtection === 'function') {
        owner.setContentProtection(false)
      }
      protectedOwners.delete(owner)
    }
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
   * 在同一发起视图的有效期内保留草稿及可选换密目标。
   * @param sender 发起粘贴的视图。
   * @param ownerId 初次发起读取时承载视图的窗口 ID。
   * @param drafts 本次解析得到的完整候选草稿。
   * @param fromClipboard 是否来自「粘贴并填充」。
   * @param rotation 已匹配的换密确认信息。
   * @param expiresAt 本次识别结果的过期时间。
   * @returns 一次性请求标识。
   */
  function storePendingPaste(
    sender: WebContents,
    ownerId: number,
    drafts: CredentialDraft[],
    fromClipboard: boolean,
    rotation?: StagedPasswordUpdate,
    expiresAt = Date.now() + CANDIDATE_TTL_MS
  ): string {
    const requestId = randomUUID()

    // 视图重新导航时，即使 WebContents 被复用，原页面的候选也应失效。
    /**
     * 撤销本次候选选择。
     * @returns 无返回值。
     */
    const expire = (): void => {
      if (pendingPastes.get(sender)?.requestId === requestId) clearPendingPaste(sender)
    }
    const timer = setTimeout(expire, Math.max(0, expiresAt - Date.now()))
    timer.unref()
    sender.once('did-start-navigation', expire)
    pendingPastes.set(sender, {
      requestId,
      ownerId,
      drafts,
      fromClipboard,
      rotation,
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
    return requestId
  }

  /**
   * 暂存需要先选择的草稿，仅向发起视图返回不含账号和密码的摘要。
   * @param sender 发起粘贴的视图。
   * @param ownerId 初次发起读取时承载视图的窗口 ID。
   * @param drafts 本次解析得到的完整候选草稿。
   * @param fromClipboard 是否来自「粘贴并填充」。
   * @returns 模态框使用的一次性请求标识和脱敏候选摘要。
   */
  function stagePaste(
    sender: WebContents,
    ownerId: number,
    drafts: CredentialDraft[],
    fromClipboard: boolean
  ): { success: true; requestId: string; candidates: StagedCandidateSummary[] } {
    // 只发布显式允许显示的非敏感元数据，未选择的凭据留在主进程。
    return {
      success: true,
      requestId: storePendingPaste(sender, ownerId, drafts, fromClipboard),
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
   * 打开一条剪贴板草稿。匹配到旧条目时只发布换密摘要，并保留原识别期限。
   * @param sender 发起粘贴的视图。
   * @param ownerId 当前视图所属的窗口 ID。
   * @param draft 用户单独粘贴或选中的草稿。
   * @param expiresAt 原识别结果的过期时间。
   * @returns 换密确认摘要，或用于新建条目的草稿。
   */
  function openClipboardDraft(
    sender: WebContents,
    ownerId: number,
    draft: CredentialDraft,
    expiresAt?: number
  ):
    | { success: true; draft: CredentialDraft }
    | {
        success: true
        requestId: string
        rotation: Pick<StagedPasswordUpdate, 'targets' | 'suggestedId'>
      } {
    const rotation = service.preparePastedPasswordUpdate(draft)
    if (!rotation) return { success: true, draft }
    return {
      success: true,
      requestId: storePendingPaste(sender, ownerId, [draft], true, rotation, expiresAt),
      rotation: { targets: rotation.targets, suggestedId: rotation.suggestedId }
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
      cancelConnectionTest(sender)
      cancelFileSelection(sender)
      closeMemoryFileSession(sender)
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
    clearContentProtection()
    for (const sender of pendingPastes.keys()) clearPendingPaste(sender)
    for (const sender of connectionTests.keys()) cancelConnectionTest(sender)
    for (const sender of fileSelections.keys()) cancelFileSelection(sender)
    for (const sender of memoryFileSessions.keys()) closeMemoryFileSession(sender)
    for (const view of authorizedViews) {
      if (!view.isDestroyed()) {
        view.send('password-vault:locked')
      }
    }
  })

  const unsubscribeHidden = service.onViewHidden((viewId) => {
    clearContentProtection(viewId)
    for (const view of authorizedViews) {
      if (viewId !== undefined && view.id !== viewId) continue
      clearPendingPaste(view)
      cancelConnectionTest(view)
      cancelFileSelection(view)
      closeMemoryFileSession(view)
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
        // 保留的免密会话只向当前可见视图开放条目操作，隐藏视图可继续撤销或读取锁定状态。
        if (
          operation !== 'status' &&
          operation !== 'lock' &&
          operation !== 'cancelConnectionTest' &&
          operation !== 'cancelFileEncryption' &&
          operation !== 'cancelMemoryEncryptedFile' &&
          operation !== 'cancelClipboardCandidates'
        ) {
          requireVisibleOwner(event.sender)
        }

        switch (operation) {
          case 'status': {
            const status = await service.getStatus()
            if (status.unlocked) {
              try {
                applyOwnerContentProtection(requireVisibleOwner(event.sender), event.sender.id)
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
              confirmPassword: String(input.confirmPassword ?? '')
            })
            if (
              status.unlocked &&
              !owner.isDestroyed() &&
              owner.isVisible() &&
              !owner.isMinimized()
            ) {
              applyOwnerContentProtection(owner, event.sender.id)
            }
            return { success: true, status }
          }
          case 'unlockPassword': {
            const owner = requireVisibleOwner(event.sender)
            const status = await service.unlockWithPassword(String(input.masterPassword ?? ''))
            if (
              status.unlocked &&
              !owner.isDestroyed() &&
              owner.isVisible() &&
              !owner.isMinimized()
            ) {
              applyOwnerContentProtection(owner, event.sender.id)
            }
            return { success: true, status }
          }
          case 'lock':
            clearContentProtection()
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
              ? openClipboardDraft(sender, owner.id, drafts[0])
              : stagePaste(sender, owner.id, drafts, true)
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
            return stagePaste(sender, owner.id, drafts, false)
          }
          case 'importClipboardCandidates': {
            const sender = event.sender
            const owner = requireVisibleOwner(sender)
            if (!service.isUnlocked()) {
              throw new PasswordVaultError('密码箱已锁定，请先解锁', 'VAULT_LOCKED')
            }
            const pending = pendingPastes.get(sender)
            if (!pending || pending.rotation || pending.requestId !== input.requestId) {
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
            if (!pending || pending.rotation || pending.requestId !== input.requestId) {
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
            if (!draft) return { success: false, reason: CANDIDATE_EXPIRED }
            return pending.fromClipboard
              ? openClipboardDraft(sender, owner.id, draft, pending.expiresAt)
              : { success: true, draft }
          }
          case 'updateClipboardPassword':
          case 'openClipboardUpdateAsNew': {
            const sender = event.sender
            const owner = requireVisibleOwner(sender)
            if (!service.isUnlocked()) {
              throw new PasswordVaultError('密码箱已锁定，请先解锁', 'VAULT_LOCKED')
            }
            const pending = pendingPastes.get(sender)
            if (
              !pending?.rotation ||
              pending.requestId !== input.requestId ||
              pending.ownerId !== owner.id ||
              Date.now() >= pending.expiresAt
            ) {
              return { success: false, reason: CANDIDATE_EXPIRED }
            }

            // 只允许确认一次，避免重试旧请求把密码覆盖到已经变化的条目。
            clearPendingPaste(sender)
            if (operation === 'openClipboardUpdateAsNew') {
              return { success: true, draft: pending.drafts[0] }
            }
            return {
              success: true,
              item: pending.rotation.commit(typeof input.id === 'string' ? input.id : '')
            }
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
          case 'getSecret': {
            const owner = requireVisibleOwner(event.sender)
            const secret = service.getItemSecret(String(input.id ?? ''))
            applyOwnerContentProtection(owner, event.sender.id)
            return { success: true, secret }
          }
          case 'getTotp': {
            const owner = requireVisibleOwner(event.sender)
            const totp = service.getItemTotp(String(input.id ?? ''))
            if (totp) applyOwnerContentProtection(owner, event.sender.id)
            return { success: true, totp }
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
          case 'setDatabasePinned': {
            if (typeof input.pinned !== 'boolean') {
              throw new PasswordVaultError('置顶状态无效')
            }
            return {
              success: true,
              item: service.setDatabasePinned(String(input.id ?? ''), input.pinned)
            }
          }
          case 'convertDatabaseDraft': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            return { success: true, draft: convertDatabaseDraft(input) }
          }
          case 'testConnection': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            const sender = event.sender
            cancelConnectionTest(sender)
            const controller = new AbortController()
            connectionTests.set(sender, controller)
            try {
              return await testVaultConnection(input, controller.signal)
            } finally {
              if (connectionTests.get(sender) === controller) connectionTests.delete(sender)
            }
          }
          case 'cancelConnectionTest':
            cancelConnectionTest(event.sender)
            return { success: true }
          case 'selectEncryptionFile': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            if (input.mode !== 'encrypt' && input.mode !== 'decrypt') {
              throw new PasswordVaultError('文件操作类型无效。')
            }
            const sender = event.sender
            const owner = requireVisibleOwner(sender)
            cancelFileSelection(sender)
            const selection: FileSelection = {
              mode: input.mode,
              path: null,
              lifetime: new AbortController()
            }
            fileSelections.set(sender, selection)
            const result = await windowManager.withBlurHideSuppressed(() =>
              dialog.showOpenDialog(owner, {
                title: selection.mode === 'encrypt' ? '选择要加密的文件' : '选择要解密的文件',
                properties: ['openFile'],
                ...(selection.mode === 'decrypt'
                  ? {
                      filters: [
                        { name: 'CAI 加密文件', extensions: [ENCRYPTED_FILE_EXTENSION.slice(1)] },
                        { name: '所有文件', extensions: ['*'] }
                      ]
                    }
                  : {})
              })
            )
            // 始终由系统选择器发放路径授权，渲染层只收到用于显示的名称。
            if (result.canceled || !result.filePaths[0] || selection.lifetime.signal.aborted) {
              if (fileSelections.get(sender) === selection) cancelFileSelection(sender)
              return { success: true, cancelled: true }
            }
            requireVisibleOwner(sender)
            selection.path = result.filePaths[0]
            return {
              success: true,
              name: path.basename(selection.path),
              dirHint: path.dirname(selection.path)
            }
          }
          case 'listRecentEncryptedFiles': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            requireVisibleOwner(event.sender)
            const records =
              typeof service.listRecentEncryptedFiles === 'function'
                ? service.listRecentEncryptedFiles()
                : []
            const files = await Promise.all(records.map((record) => toRecentFileSummary(record)))
            return { success: true, files }
          }
          case 'selectRecentEncryptedFile': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            const sender = event.sender
            requireVisibleOwner(sender)
            const id = typeof input.id === 'string' ? input.id.trim() : ''
            if (!id || typeof service.getRecentEncryptedFile !== 'function') {
              throw new PasswordVaultError('未找到该最近文件记录。', 'RECENT_FILE_NOT_FOUND')
            }
            const record = service.getRecentEncryptedFile(id)
            if (!record) {
              throw new PasswordVaultError('未找到该最近文件记录。', 'RECENT_FILE_NOT_FOUND')
            }
            // 由主进程校验已记录文件仍存在且为普通文件，始终不接受渲染层传入任意路径。
            let exists = false
            try {
              const info = await stat(record.path)
              exists = info.isFile()
            } catch {
              exists = false
            }
            if (!exists) {
              throw new PasswordVaultError(
                '该加密文件已移动或被删除，请重新选择文件或移除此记录。',
                'RECENT_FILE_MISSING'
              )
            }
            cancelFileSelection(sender)
            fileSelections.set(sender, {
              mode: 'decrypt',
              path: record.path,
              lifetime: new AbortController()
            })
            return {
              success: true,
              id: record.id,
              name: record.name,
              dirHint: path.dirname(record.path),
              lastMode: record.lastMode,
              lastAction: record.lastAction,
              lastVaultItemId: record.lastVaultItemId || ''
            }
          }
          case 'removeRecentEncryptedFile': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            requireVisibleOwner(event.sender)
            const id = typeof input.id === 'string' ? input.id.trim() : ''
            const removed =
              typeof service.removeRecentEncryptedFile === 'function'
                ? service.removeRecentEncryptedFile(id)
                : false
            return { success: true, removed }
          }
          case 'clearRecentEncryptedFiles': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            requireVisibleOwner(event.sender)
            if (typeof service.clearRecentEncryptedFiles === 'function') {
              service.clearRecentEncryptedFiles()
            }
            return { success: true }
          }
          case 'runFileEncryption': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            const sender = event.sender
            const owner = requireVisibleOwner(sender)
            const selection = fileSelections.get(sender)
            const source = selection?.path
            if (!selection || !source) throw new PasswordVaultError('请先选择要处理的文件。')
            if (activeFileJob) throw new PasswordVaultError('已有文件正在处理，请稍后重试。')
            const decryptSecret =
              selection.mode === 'decrypt' ? resolveDecryptionSecret(input) : null
            const password = decryptSecret
              ? decryptSecret.password
              : validateFilePassword('encrypt', input.password, input.confirmation)
            activeFileJob = selection
            try {
              const result = await windowManager.withBlurHideSuppressed(() =>
                dialog.showSaveDialog(owner, {
                  title: selection.mode === 'encrypt' ? '保存加密副本' : '保存解密后的文件',
                  defaultPath: getFileOutputSuggestion(selection.mode, source),
                  ...(selection.mode === 'encrypt'
                    ? {
                        filters: [
                          { name: 'CAI 加密文件', extensions: [ENCRYPTED_FILE_EXTENSION.slice(1)] }
                        ]
                      }
                    : {})
                })
              )
              if (result.canceled || !result.filePath || selection.lifetime.signal.aborted) {
                return { success: true, cancelled: true }
              }
              requireVisibleOwner(sender)
              const target =
                selection.mode === 'encrypt' &&
                !result.filePath.toLowerCase().endsWith(ENCRYPTED_FILE_EXTENSION)
                  ? result.filePath + ENCRYPTED_FILE_EXTENSION
                  : result.filePath
              await transformVaultFile(
                selection.mode,
                source,
                target,
                password,
                selection.lifetime.signal
              )
              const outputName = path.basename(target)
              let item: VaultItemSummary | undefined
              let itemWarning: string | undefined
              // 仅在加密成功且用户明确勾选时写入密码箱，保存失败不掩盖已完成的加密结果。
              if (selection.mode === 'encrypt' && input.saveToVault === true) {
                try {
                  item = service.createItem(
                    buildEncryptedFileVaultItemInput(source, target, password)
                  )
                } catch {
                  itemWarning = `已保存加密副本 ${outputName}，但自动添加密码项失败，请手动记录密码。`
                }
              }
              // 新生成的加密文件与成功解密的加密文件均记入最近列表，方便下次快捷打开。
              if (selection.mode === 'encrypt') {
                recordRecentFileSafely({
                  filePath: target,
                  lastMode: 'memory',
                  lastAction: 'encrypt',
                  ...(item?.id ? { lastVaultItemId: item.id } : {})
                })
              } else {
                recordRecentFileSafely({
                  filePath: source,
                  lastMode: 'disk',
                  lastAction: 'decrypt',
                  lastVaultItemId: decryptSecret?.vaultItemId ?? ''
                })
              }
              return {
                success: true,
                name: outputName,
                ...(item ? { item } : {}),
                ...(itemWarning ? { itemWarning } : {})
              }
            } finally {
              activeFileJob = null
            }
          }
          case 'cancelFileEncryption':
            cancelFileSelection(event.sender)
            return { success: true }
          case 'openMemoryEncryptedFile': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            const sender = event.sender
            const owner = requireVisibleOwner(sender)
            const selection = fileSelections.get(sender)
            const source = selection?.path
            if (!selection || selection.mode !== 'decrypt' || !source) {
              throw new PasswordVaultError('请先选择要解密的文件。')
            }
            if (activeFileJob) throw new PasswordVaultError('已有文件正在处理，请稍后重试。')
            const { password, vaultItemId } = resolveDecryptionSecret(input)
            closeMemoryFileSession(sender)
            activeFileJob = selection
            let passwordBuf: Buffer | undefined
            try {
              const decrypted = await decryptVaultFileToMemory(
                source,
                password,
                selection.lifetime.signal
              )
              if (selection.lifetime.signal.aborted) {
                throw new PasswordVaultError('文件操作已取消。', 'FILE_CANCELLED')
              }
              requireVisibleOwner(sender)
              const sessionId = randomUUID()
              const lifetime = new AbortController()
              passwordBuf = Buffer.from(password, 'utf8')
              /**
               * 页面重新导航时销毁当前内存编辑会话并擦除密码缓冲区。
               * @returns 无返回值。
               */
              const onNavigate = (): void => {
                if (memoryFileSessions.get(sender)?.sessionId === sessionId) {
                  closeMemoryFileSession(sender)
                }
              }
              sender.once('did-start-navigation', onNavigate)
              memoryFileSessions.set(sender, {
                sessionId,
                ownerId: owner.id,
                source,
                name: path.basename(source),
                passwordBuf,
                ...(vaultItemId ? { vaultItemId } : {}),
                hadBom: decrypted.hadBom,
                initialSize: decrypted.initialSize,
                initialMtimeMs: decrypted.initialMtimeMs,
                lifetime,
                /**
                 * 解绑当前内存编辑会话的导航监听。
                 * @returns 无返回值。
                 */
                dispose: () => {
                  sender.removeListener('did-start-navigation', onNavigate)
                }
              })
              passwordBuf = undefined
              recordRecentFileSafely({
                filePath: source,
                lastMode: 'memory',
                lastAction: 'decrypt',
                lastVaultItemId: vaultItemId
              })
              applyOwnerContentProtection(owner, sender.id)
              return {
                success: true,
                sessionId,
                name: path.basename(source),
                content: decrypted.content,
                byteLength: decrypted.byteLength
              }
            } finally {
              passwordBuf?.fill(0)
              activeFileJob = null
            }
          }
          case 'saveMemoryEncryptedFile': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            const sender = event.sender
            const owner = requireVisibleOwner(sender)
            const session = memoryFileSessions.get(sender)
            const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
            const keepOpen = input.keepOpen === true
            if (
              !session ||
              !sessionId ||
              session.sessionId !== sessionId ||
              session.ownerId !== owner.id ||
              session.lifetime.signal.aborted
            ) {
              throw new PasswordVaultError(
                '内存编辑会话已失效，请重新解密文件。',
                'MEMORY_SESSION_EXPIRED'
              )
            }
            if (typeof input.content !== 'string') {
              throw new PasswordVaultError('文件内容无效。')
            }
            if (Buffer.byteLength(input.content, 'utf8') > MAX_MEMORY_EDIT_BYTES) {
              throw new PasswordVaultError(
                '文本内容超过内存模式 10 MB 大小上限。',
                'FILE_TOO_LARGE'
              )
            }
            if (activeFileJob) throw new PasswordVaultError('已有文件正在处理，请稍后重试。')
            activeFileJob = {
              mode: 'decrypt',
              path: session.source,
              lifetime: session.lifetime
            }
            try {
              const saved = await encryptMemoryContentToVaultFile(
                session.source,
                input.content,
                session.passwordBuf.toString('utf8'),
                {
                  hadBom: session.hadBom,
                  expectedSize: session.initialSize,
                  expectedMtimeMs: session.initialMtimeMs
                },
                session.lifetime.signal
              )
              session.initialSize = saved.size
              session.initialMtimeMs = saved.mtimeMs
              const fileName = session.name
              if (keepOpen) {
                return { success: true, name: fileName, keptOpen: true }
              }
              // 回写并退出后立即销毁内存会话，确保文件密码缓冲及时擦除。
              closeMemoryFileSession(sender)
              return { success: true, name: fileName }
            } finally {
              activeFileJob = null
            }
          }
          case 'saveAsMemoryEncryptedFile': {
            if (!service.isUnlocked()) throw new PasswordVaultError('请先解锁密码箱')
            const sender = event.sender
            const owner = requireVisibleOwner(sender)
            const session = memoryFileSessions.get(sender)
            const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
            const keepOpen = input.keepOpen === true
            if (
              !session ||
              !sessionId ||
              session.sessionId !== sessionId ||
              session.ownerId !== owner.id ||
              session.lifetime.signal.aborted
            ) {
              throw new PasswordVaultError(
                '内存编辑会话已失效，请重新解密文件。',
                'MEMORY_SESSION_EXPIRED'
              )
            }
            if (typeof input.content !== 'string') {
              throw new PasswordVaultError('文件内容无效。')
            }
            if (Buffer.byteLength(input.content, 'utf8') > MAX_MEMORY_EDIT_BYTES) {
              throw new PasswordVaultError(
                '文本内容超过内存模式 10 MB 大小上限。',
                'FILE_TOO_LARGE'
              )
            }
            if (activeFileJob) throw new PasswordVaultError('已有文件正在处理，请稍后重试。')
            activeFileJob = {
              mode: 'encrypt',
              path: session.source,
              lifetime: session.lifetime
            }
            try {
              const result = await windowManager.withBlurHideSuppressed(() =>
                dialog.showSaveDialog(owner, {
                  title: '另存为新加密文件',
                  defaultPath: getEncryptedCopyOutputSuggestion(session.source),
                  filters: [
                    { name: 'CAI 加密文件', extensions: [ENCRYPTED_FILE_EXTENSION.slice(1)] }
                  ]
                })
              )
              if (result.canceled || !result.filePath || session.lifetime.signal.aborted) {
                return { success: true, cancelled: true }
              }
              requireVisibleOwner(sender)
              const target = !result.filePath.toLowerCase().endsWith(ENCRYPTED_FILE_EXTENSION)
                ? result.filePath + ENCRYPTED_FILE_EXTENSION
                : result.filePath
              const saved = await encryptMemoryContentToNewVaultFile(
                target,
                input.content,
                session.passwordBuf.toString('utf8'),
                session.hadBom,
                session.lifetime.signal
              )
              const outputName = path.basename(target)
              // 将另存生成的新加密文件也加入最近列表，方便后续直接打开。
              recordRecentFileSafely({
                filePath: target,
                lastMode: 'memory',
                lastAction: 'encrypt',
                ...(session.vaultItemId ? { lastVaultItemId: session.vaultItemId } : {})
              })
              if (keepOpen) {
                session.source = target
                session.name = outputName
                session.initialSize = saved.size
                session.initialMtimeMs = saved.mtimeMs
                return { success: true, name: outputName, keptOpen: true }
              }
              closeMemoryFileSession(sender)
              return { success: true, name: outputName }
            } finally {
              activeFileJob = null
            }
          }
          case 'cancelMemoryEncryptedFile': {
            const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
            const current = memoryFileSessions.get(event.sender)
            if (current && (!sessionId || current.sessionId === sessionId)) {
              closeMemoryFileSession(event.sender)
            }
            return { success: true }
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
        if (
          operation === 'selectEncryptionFile' ||
          operation === 'listRecentEncryptedFiles' ||
          operation === 'selectRecentEncryptedFile' ||
          operation === 'removeRecentEncryptedFile' ||
          operation === 'clearRecentEncryptedFiles' ||
          operation === 'runFileEncryption' ||
          operation === 'openMemoryEncryptedFile' ||
          operation === 'saveMemoryEncryptedFile' ||
          operation === 'saveAsMemoryEncryptedFile'
        ) {
          return { success: false, reason: '无法处理文件，请检查路径和权限。' }
        }
        if (operation === 'convertDatabaseDraft' || operation === 'testConnection') {
          return { success: false, reason: '无法处理当前连接，请检查填写的字段后重试' }
        }
        if (operation === 'parseClipboard' || operation === 'parseText') {
          return { success: false, reason: '读取或识别连接配置失败，请检查内容后重试' }
        }
        console.error('[PasswordVault] 操作失败:', error instanceof Error ? error.message : error)
        return { success: false, reason: '密码箱操作失败，请重试' }
      }
    }
  )

  activeCleanup = () => {
    clearContentProtection()
    unsubscribeLocked()
    unsubscribeHidden()
    powerMonitor?.off?.('lock-screen', handleSystemLock)
    powerMonitor?.off?.('suspend', handleSystemLock)
    ipcMain.removeHandler('password-vault:invoke')
    for (const detach of devToolsCleanupByView.values()) detach()
    devToolsCleanupByView.clear()
    for (const sender of pendingPastes.keys()) clearPendingPaste(sender)
    for (const sender of connectionTests.keys()) cancelConnectionTest(sender)
    for (const sender of fileSelections.keys()) cancelFileSelection(sender)
    for (const sender of memoryFileSessions.keys()) closeMemoryFileSession(sender)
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
