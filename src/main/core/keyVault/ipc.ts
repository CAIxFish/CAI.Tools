import {
  BrowserWindow,
  dialog,
  ipcMain,
  powerMonitor,
  type IpcMainInvokeEvent,
  type WebContents
} from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import clipboardManager from '../../managers/clipboardManager'
import type { PluginManager } from '../../managers/pluginManager'
import windowManager from '../../managers/windowManager'
import { getInternalPluginPath } from '../internalPlugins'
import { isDevelopmentRuntime } from '../runtimeMode'
import { keyVaultService, type KeyVaultService } from './service'
import {
  KeyVaultError,
  type KeyCategory,
  type KeyScope,
  type PreflightCiphertextEntry,
  type VaultUnlockMode
} from './types'

const PLUGIN_NAME = 'key-vault'
const MAX_IMPORT_JSON_BYTES = 16 * 1024 * 1024

let activeCleanup: (() => void) | null = null

/**
 * 校验输入载荷为非数组普通对象，供 IPC 请求参数解析使用。
 * @param value 调用方传入的参数载荷。
 * @returns 校验后的键值对对象。
 * @throws 当载荷不是合法对象时抛错。
 */
function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new KeyVaultError('密钥保险箱请求参数无效')
  }
  return value as Record<string, unknown>
}

/**
 * 校验并读取本地导入 JSON 文件，强制限制常规文件类型与 16 MiB 体积上限。
 * @param filePath 待读取的 JSON 文件路径。
 * @returns 文件 UTF-8 文本内容。
 * @throws 当路径非常规文件、读取失败或文件超过 16 MiB 上限时抛错。
 */
function readValidatedImportJsonFile(filePath: string): string {
  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    throw new KeyVaultError('导入 JSON 文件无效或超过 16 MiB 限制', 'INVALID_IMPORT_JSON')
  }
  if (!stat.isFile() || stat.size > MAX_IMPORT_JSON_BYTES) {
    throw new KeyVaultError('导入 JSON 文件无效或超过 16 MiB 限制', 'INVALID_IMPORT_JSON')
  }
  const rawBuf = fs.readFileSync(filePath)
  if (rawBuf.length > MAX_IMPORT_JSON_BYTES) {
    throw new KeyVaultError('导入 JSON 文件无效或超过 16 MiB 限制', 'INVALID_IMPORT_JSON')
  }
  return rawBuf.toString('utf8')
}

/**
 * 注册离线密钥保险箱专用 IPC 接口，严格限定随包内置 key-vault 插件的顶层主页面可调用。
 * @param pluginManager 用于识别调用方 WebContents 身份的插件管理器。
 * @param service 可选密钥保险箱服务实例（便于单元测试注入）。
 * @returns 无返回值。
 */
export function registerKeyVaultIPC(
  pluginManager: Pick<PluginManager, 'getPluginInfoByWebContents'>,
  service: KeyVaultService = keyVaultService
): void {
  // 若重复初始化，先清理旧监听器与 IPC 通道。
  cleanupKeyVault()

  if (service === keyVaultService) {
    service.setClipboardAdapter(clipboardManager)
  }

  const pluginPath = path.join(
    getInternalPluginPath(PLUGIN_NAME),
    isDevelopmentRuntime() ? 'public' : ''
  )
  const entryUrl = pathToFileURL(path.join(pluginPath, 'index.html')).href
  const authorizedViews = new Set<WebContents>()
  const devToolsListeners = new Map<WebContents, () => void>()
  const protectedOwners = new Set<BrowserWindow>()

  /**
   * 校验调用方是否为随包内置 key-vault 插件的顶层主页面。
   * @param event 当前 IPC 调用事件。
   * @returns 来源受信任时返回 true。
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
   * 记录已授权视图、在生产环境挂载 DevTools 打开即锁定守卫并在视图销毁时回收监听。
   * @param sender 调用方 WebContents。
   * @returns 无返回值。
   */
  function trackAuthorizedView(sender: WebContents): void {
    if (authorizedViews.has(sender)) return
    authorizedViews.add(sender)

    let onDevToolsOpened: (() => void) | undefined
    if (!isDevelopmentRuntime()) {
      // 生产环境检测到开发者工具打开时立即撤销内存密钥会话，防止运行时提取秘密。
      onDevToolsOpened = () => {
        service.lockSession()
      }
      sender.on?.('devtools-opened', onDevToolsOpened)
      devToolsListeners.set(sender, onDevToolsOpened)
    }

    sender.once('destroyed', () => {
      if (onDevToolsOpened) {
        sender.off?.('devtools-opened', onDevToolsOpened)
        devToolsListeners.delete(sender)
      }
      if (authorizedViews.delete(sender)) {
        service.handlePluginHidden()
      }
    })
  }

  /**
   * 查找当前承载指定视图的可见且未最小化宿主窗口。
   * @param sender 调用方 WebContents。
   * @returns 可见宿主窗口，未找到时返回 undefined。
   */
  function findVisibleOwner(sender: WebContents): BrowserWindow | undefined {
    return BrowserWindow.getAllWindows().find(
      (win) =>
        win.isVisible() &&
        !win.isMinimized() &&
        win.contentView.children.some(
          (view) => 'webContents' in view && view.webContents === sender && view.getVisible()
        )
    )
  }

  /**
   * 确保当前发起敏感操作的视图挂载在可见窗口中，避免后台静默执行操作。
   * @param sender 调用方 WebContents。
   * @returns 承载该视图的可见宿主窗口。
   * @throws 视图不可见或未挂载时抛错。
   */
  function requireVisibleOwner(sender: WebContents): BrowserWindow {
    const owner = findVisibleOwner(sender)
    if (!owner) {
      throw new KeyVaultError('请在可见的密钥保险箱窗口中操作', 'VAULT_VIEW_HIDDEN')
    }
    return owner
  }

  /**
   * 在非 E2E 环境下为已解锁保险箱的宿主窗口启用系统级防截屏与防录屏保护。
   * @param owner 承载密钥保险箱视图的宿主窗口。
   * @returns 无返回值。
   */
  function enableContentProtection(owner: BrowserWindow): void {
    if (process.env.ZTOOLS_E2E === '1') return
    if (owner.isDestroyed?.()) return
    owner.setContentProtection?.(true)
    if (!protectedOwners.has(owner)) {
      protectedOwners.add(owner)
      owner.once?.('closed', () => {
        protectedOwners.delete(owner)
      })
    }
  }

  /**
   * 撤销所有已记录宿主窗口的防截屏保护并清空追踪集合。
   * @returns 无返回值。
   */
  function clearContentProtection(): void {
    for (const win of protectedOwners) {
      try {
        if (!win.isDestroyed?.()) {
          win.setContentProtection?.(false)
        }
      } catch {
        // 忽略已销毁窗口恢复内容保护失败。
      }
    }
    protectedOwners.clear()
  }

  const unsubscribeLocked = service.onLocked(() => {
    clearContentProtection()
    for (const view of authorizedViews) {
      if (!view.isDestroyed()) {
        view.send('key-vault:locked')
      }
    }
  })

  /**
   * 系统锁屏或休眠时同步撤销内存密钥会话。
   * @returns 无返回值。
   */
  const handleSystemLock = (): void => {
    service.lockSession()
  }

  powerMonitor?.on?.('lock-screen', handleSystemLock)
  powerMonitor?.on?.('suspend', handleSystemLock)

  ipcMain.removeHandler('key-vault:invoke')
  ipcMain.handle(
    'key-vault:invoke',
    /**
     * 校验调用来源与操作参数并分发到密钥保险箱核心服务。
     * @param event Electron IPC 调用事件。
     * @param operation 操作名称。
     * @param payload 操作参数。
     * @returns 统一格式的成功或失败响应对象。
     */
    async (event: IpcMainInvokeEvent, operation: unknown, payload: unknown = {}) => {
      try {
        if (!isAuthorized(event)) {
          return { success: false, reason: '此页面无权访问密钥保险箱' }
        }
        trackAuthorizedView(event.sender)

        const input = payload === undefined ? {} : asRecord(payload)

        switch (operation) {
          case 'status': {
            const status = service.getStatus()
            if (status.unlocked) {
              const owner = findVisibleOwner(event.sender)
              if (owner) {
                enableContentProtection(owner)
              }
            }
            return { success: true, status }
          }

          case 'pickSaveVaultPath': {
            const owner = requireVisibleOwner(event.sender)
            const defaultName =
              typeof input.defaultName === 'string' && input.defaultName.trim()
                ? input.defaultName.trim()
                : 'team-keys.kvault'
            const res = await windowManager.withBlurHideSuppressed(() =>
              dialog.showSaveDialog(owner, {
                title: '选择离线密钥保险箱保存位置',
                defaultPath: defaultName.endsWith('.kvault')
                  ? defaultName
                  : `${defaultName}.kvault`,
                filters: [{ name: 'CAI 离线密钥保险箱 (*.kvault)', extensions: ['kvault'] }]
              })
            )
            return {
              success: true,
              canceled: res.canceled,
              filePath: res.canceled ? undefined : res.filePath
            }
          }

          case 'pickOpenVaultPath': {
            const owner = requireVisibleOwner(event.sender)
            const res = await windowManager.withBlurHideSuppressed(() =>
              dialog.showOpenDialog(owner, {
                title: '打开离线密钥保险箱文件',
                properties: ['openFile'],
                filters: [{ name: 'CAI 离线密钥保险箱 (*.kvault)', extensions: ['kvault'] }]
              })
            )
            return {
              success: true,
              canceled: res.canceled,
              filePath: res.canceled ? undefined : res.filePaths[0]
            }
          }

          case 'pickKeyfilePath': {
            const owner = requireVisibleOwner(event.sender)
            if (input.mode === 'save') {
              const defaultName =
                typeof input.defaultName === 'string' && input.defaultName.trim()
                  ? input.defaultName.trim()
                  : 'vault-keyfile.kvkey'
              const res = await windowManager.withBlurHideSuppressed(() =>
                dialog.showSaveDialog(owner, {
                  title: '选择 Keyfile (.kvkey) 保存位置',
                  defaultPath: defaultName.endsWith('.kvkey')
                    ? defaultName
                    : `${defaultName}.kvkey`,
                  filters: [{ name: 'CAI 保险箱密钥文件 (*.kvkey)', extensions: ['kvkey'] }]
                })
              )
              return {
                success: true,
                canceled: res.canceled,
                filePath: res.canceled ? undefined : res.filePath
              }
            }

            const res = await windowManager.withBlurHideSuppressed(() =>
              dialog.showOpenDialog(owner, {
                title: '选择 Keyfile (.kvkey) 双因素密钥文件',
                properties: ['openFile'],
                filters: [{ name: 'CAI 保险箱密钥文件 (*.kvkey)', extensions: ['kvkey'] }]
              })
            )
            return {
              success: true,
              canceled: res.canceled,
              filePath: res.canceled ? undefined : res.filePaths[0]
            }
          }

          case 'generateKeyfile': {
            const owner = requireVisibleOwner(event.sender)
            const directPath = typeof input.filePath === 'string' ? input.filePath.trim() : ''
            if (directPath) {
              const filePath = service.generateKeyfile(directPath)
              return { success: true, canceled: false, filePath }
            }

            const defaultName =
              typeof input.defaultName === 'string' && input.defaultName.trim()
                ? input.defaultName.trim()
                : 'vault-keyfile.kvkey'
            const res = await windowManager.withBlurHideSuppressed(() =>
              dialog.showSaveDialog(owner, {
                title: '生成 256 位 Keyfile (.kvkey) 密钥文件',
                defaultPath: defaultName.endsWith('.kvkey') ? defaultName : `${defaultName}.kvkey`,
                filters: [{ name: 'CAI 保险箱密钥文件 (*.kvkey)', extensions: ['kvkey'] }]
              })
            )
            if (res.canceled || !res.filePath) {
              return { success: true, canceled: true }
            }
            const filePath = service.generateKeyfile(res.filePath)
            return { success: true, canceled: false, filePath }
          }

          case 'readImportJsonFile': {
            const owner = requireVisibleOwner(event.sender)
            const res = await windowManager.withBlurHideSuppressed(() =>
              dialog.showOpenDialog(owner, {
                title: '选择待导入的 JSON 分片台账文件',
                properties: ['openFile'],
                filters: [{ name: 'JSON 文件 (*.json)', extensions: ['json'] }]
              })
            )
            if (res.canceled || !res.filePaths[0]) {
              return { success: true, canceled: true }
            }
            const rawJson = readValidatedImportJsonFile(res.filePaths[0])
            return { success: true, canceled: false, filePath: res.filePaths[0], rawJson }
          }

          case 'createVault': {
            const owner = requireVisibleOwner(event.sender)
            const result = await service.createVault({
              filePath: String(input.filePath ?? ''),
              vaultName: String(input.vaultName ?? ''),
              unlockMode: input.unlockMode === 'shamir-2of3' ? 'shamir-2of3' : 'password',
              masterPassword:
                typeof input.masterPassword === 'string' ? input.masterPassword : undefined,
              confirmPassword:
                typeof input.confirmPassword === 'string' ? input.confirmPassword : undefined,
              keyfilePath: typeof input.keyfilePath === 'string' ? input.keyfilePath : undefined
            })
            if (result.status.unlocked) {
              enableContentProtection(owner)
            }
            return {
              success: true,
              ...result
            }
          }

          case 'openVault':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              status: service.openVaultFile(String(input.filePath ?? ''))
            }

          case 'closeVault': {
            const status = service.closeVault()
            clearContentProtection()
            return {
              success: true,
              status
            }
          }

          case 'removeRecent':
            return {
              success: true,
              status: service.removeRecentFile(String(input.filePath ?? ''))
            }

          case 'unlockPassword': {
            const owner = requireVisibleOwner(event.sender)
            const status = await service.unlockWithPassword(
              String(input.masterPassword ?? ''),
              typeof input.keyfilePath === 'string' ? input.keyfilePath : undefined
            )
            if (status.unlocked) {
              enableContentProtection(owner)
            }
            return {
              success: true,
              status
            }
          }

          case 'unlockShares': {
            const owner = requireVisibleOwner(event.sender)
            const status = service.unlockWithCustodianShares(
              Array.isArray(input.shares) ? input.shares.map((s) => String(s ?? '')) : []
            )
            if (status.unlocked) {
              enableContentProtection(owner)
            }
            return {
              success: true,
              status
            }
          }

          case 'lock': {
            const status = service.lock()
            clearContentProtection()
            return { success: true, status }
          }

          case 'getAuditLog':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              entries: service.getAuditLog()
            }

          case 'list':
            return {
              success: true,
              ...service.listRecords({
                query: typeof input.query === 'string' ? input.query : '',
                env: typeof input.env === 'string' ? input.env : 'all',
                mode: (typeof input.mode === 'string' ? input.mode : 'all') as
                  | 'all'
                  | 'shamir-3of5'
                  | 'xor-3of3',
                scope: (typeof input.scope === 'string' ? input.scope : 'all') as 'all' | KeyScope
              })
            }

          case 'getSecrets':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              secret: service.getRecordSecrets(String(input.id ?? ''))
            }

          case 'generateSystem':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              record: service.generateSystemRecord({
                systemName: String(input.systemName ?? ''),
                env: String(input.env ?? ''),
                scope: typeof input.scope === 'string' ? (input.scope as KeyScope) : 'root-hkdf',
                keyVersion: typeof input.keyVersion === 'string' ? input.keyVersion : 'v1',
                tags: Array.isArray(input.tags) ? input.tags.map((t) => String(t ?? '')) : [],
                notes: typeof input.notes === 'string' ? input.notes : ''
              })
            }

          case 'createRecord':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              record: service.createRecord({
                systemName: String(input.systemName ?? ''),
                env: String(input.env ?? ''),
                scope: typeof input.scope === 'string' ? (input.scope as KeyScope) : 'root-hkdf',
                keyVersion: typeof input.keyVersion === 'string' ? input.keyVersion : 'v1',
                shares: Array.isArray(input.shares) ? input.shares.map((s) => String(s ?? '')) : [],
                tags: Array.isArray(input.tags) ? input.tags.map((t) => String(t ?? '')) : [],
                notes: typeof input.notes === 'string' ? input.notes : ''
              })
            }

          case 'updateRecord':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              record: service.updateRecord(String(input.id ?? ''), {
                systemName: String(input.systemName ?? ''),
                env: String(input.env ?? ''),
                scope: typeof input.scope === 'string' ? (input.scope as KeyScope) : 'root-hkdf',
                keyVersion: typeof input.keyVersion === 'string' ? input.keyVersion : 'v1',
                shares: Array.isArray(input.shares) ? input.shares.map((s) => String(s ?? '')) : [],
                tags: Array.isArray(input.tags) ? input.tags.map((t) => String(t ?? '')) : [],
                notes: typeof input.notes === 'string' ? input.notes : ''
              })
            }

          case 'deleteRecord':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              deleted: service.deleteRecord(String(input.id ?? ''))
            }

          case 'upgradeToShamir':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              record: service.upgradeRecordToShamir(String(input.id ?? ''))
            }

          case 'encryptWithRecord':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              ...service.encryptWithRecord({
                id: String(input.id ?? ''),
                plaintext: String(input.plaintext ?? ''),
                category: String(input.category ?? '') as KeyCategory
              })
            }

          case 'verifyWithRecord':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              ...service.verifyWithRecord({
                id: String(input.id ?? ''),
                ciphertext: String(input.ciphertext ?? ''),
                category: String(input.category ?? '') as KeyCategory
              })
            }

          case 'preflightWithRecord':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              report: service.preflightWithRecord({
                id: String(input.id ?? ''),
                category: String(input.category ?? '') as KeyCategory,
                entries: Array.isArray(input.entries)
                  ? (input.entries as PreflightCiphertextEntry[])
                  : []
              })
            }

          case 'batchImport':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              ...service.batchImportRecords({
                rawJson: String(input.rawJson ?? ''),
                conflictStrategy: input.conflictStrategy === 'overwrite' ? 'overwrite' : 'skip'
              })
            }

          case 'previewAdoExport':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              ...service.exportAzureDevOpsVariableGroups({
                ids: Array.isArray(input.ids) ? input.ids.map((v) => String(v ?? '')) : undefined,
                env: typeof input.env === 'string' ? input.env : 'all'
              })
            }

          case 'saveAdoExport': {
            const owner = requireVisibleOwner(event.sender)
            const exported = service.exportAzureDevOpsVariableGroups({
              ids: Array.isArray(input.ids) ? input.ids.map((v) => String(v ?? '')) : undefined,
              env: typeof input.env === 'string' ? input.env : 'all'
            })
            const res = await windowManager.withBlurHideSuppressed(() =>
              dialog.showSaveDialog(owner, {
                title: '保存 Azure DevOps 线上分片导出 JSON',
                defaultPath: 'azure-devops-variable-groups.json',
                filters: [{ name: 'JSON 文件 (*.json)', extensions: ['json'] }]
              })
            )
            if (res.canceled || !res.filePath) {
              return { success: true, canceled: true }
            }
            // 使用 0o600 严格权限保存含线上部署分片的导出 JSON。
            fs.writeFileSync(res.filePath, exported.jsonText, { encoding: 'utf8', mode: 0o600 })
            return { success: true, canceled: false, filePath: res.filePath, count: exported.count }
          }

          case 'exportBackupCopy': {
            const owner = requireVisibleOwner(event.sender)
            const targetRes = await windowManager.withBlurHideSuppressed(() =>
              dialog.showSaveDialog(owner, {
                title: '导出独立加密备份副本',
                defaultPath: 'team-keys-backup.kvault',
                filters: [{ name: 'CAI 离线密钥保险箱 (*.kvault)', extensions: ['kvault'] }]
              })
            )
            if (targetRes.canceled || !targetRes.filePath) {
              return { success: true, canceled: true }
            }
            const copyResult = await service.exportVaultCopy({
              targetPath: targetRes.filePath,
              unlockMode: (input.unlockMode === 'shamir-2of3'
                ? 'shamir-2of3'
                : 'password') as VaultUnlockMode,
              masterPassword:
                typeof input.masterPassword === 'string' ? input.masterPassword : undefined,
              confirmPassword:
                typeof input.confirmPassword === 'string' ? input.confirmPassword : undefined,
              keyfilePath: typeof input.keyfilePath === 'string' ? input.keyfilePath : undefined
            })
            return { success: true, canceled: false, ...copyResult }
          }

          case 'rekeyVault':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              ...(await service.rekeyVault({
                currentPassword:
                  typeof input.currentPassword === 'string' ? input.currentPassword : undefined,
                currentKeyfilePath:
                  typeof input.currentKeyfilePath === 'string'
                    ? input.currentKeyfilePath
                    : undefined,
                currentShares: Array.isArray(input.currentShares)
                  ? input.currentShares.map((s) => String(s ?? ''))
                  : undefined,
                nextUnlockMode: input.nextUnlockMode === 'shamir-2of3' ? 'shamir-2of3' : 'password',
                newPassword: typeof input.newPassword === 'string' ? input.newPassword : undefined,
                confirmPassword:
                  typeof input.confirmPassword === 'string' ? input.confirmPassword : undefined,
                nextKeyfilePath:
                  typeof input.nextKeyfilePath === 'string' ? input.nextKeyfilePath : undefined
              }))
            }

          case 'exportRecoveryScript': {
            const owner = requireVisibleOwner(event.sender)
            const res = await windowManager.withBlurHideSuppressed(() =>
              dialog.showSaveDialog(owner, {
                title: '导出零依赖应急解密脚本',
                defaultPath: 'decrypt-kvault.mjs',
                filters: [{ name: 'Node.js ESM 脚本 (*.mjs)', extensions: ['mjs'] }]
              })
            )
            if (res.canceled || !res.filePath) {
              return { success: true, canceled: true }
            }
            const written = service.exportRecoveryScript(res.filePath)
            return { success: true, canceled: false, filePath: written }
          }

          case 'copyShare':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              ...service.copyShare(String(input.id ?? ''), Number(input.shareIndex))
            }

          case 'copySensitive':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              ...service.copySensitiveText(String(input.text ?? ''))
            }

          case 'updateSettings':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              status: service.updateSettings({
                ...(input.autoLockMinutes !== undefined
                  ? { autoLockMinutes: Number(input.autoLockMinutes) }
                  : {}),
                ...(input.lockOnHide !== undefined
                  ? { lockOnHide: Boolean(input.lockOnHide) }
                  : {}),
                ...(input.clipboardClearSeconds !== undefined
                  ? { clipboardClearSeconds: Number(input.clipboardClearSeconds) }
                  : {})
              })
            }

          case 'toolbox':
            requireVisibleOwner(event.sender)
            return {
              success: true,
              result: service.runToolbox(
                String(input.action ?? '') as 'xorToShamir' | 'generateShamir' | 'verifyAndDecrypt',
                input
              )
            }

          default:
            return { success: false, reason: '不支持此密钥保险箱操作' }
        }
      } catch (error) {
        if (error instanceof KeyVaultError) {
          return { success: false, reason: error.message, code: error.code }
        }
        console.error('[KeyVault] 操作失败:', error instanceof Error ? error.message : error)
        return { success: false, reason: '密钥保险箱操作失败，请重试' }
      }
    }
  )

  activeCleanup = () => {
    unsubscribeLocked()
    clearContentProtection()
    powerMonitor?.off?.('lock-screen', handleSystemLock)
    powerMonitor?.off?.('suspend', handleSystemLock)
    ipcMain.removeHandler('key-vault:invoke')
    for (const [view, listener] of devToolsListeners) {
      if (!view.isDestroyed?.()) {
        view.off?.('devtools-opened', listener)
      }
    }
    devToolsListeners.clear()
    authorizedViews.clear()
    service.cleanup()
  }
}

/**
 * 清理密钥保险箱 IPC 监听、防截屏保护、系统锁屏订阅及内存密钥。
 * @returns 无返回值。
 */
export function cleanupKeyVault(): void {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
}
