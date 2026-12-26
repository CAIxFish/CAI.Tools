import { app, dialog, IpcMainInvokeEvent, ipcMain } from 'electron'
import type { PluginManager } from '../../managers/pluginManager'
import windowManager from '../../managers/windowManager.js'
import dndManager from '../../core/dndManager.js'
import logCollector from '../../core/logCollector.js'
import { NativeLogger } from '../../core/native/index.js'
import clipboardManager from '../../managers/clipboardManager.js'
import detachedWindowManager from '../../core/detachedWindowManager.js'
import httpServer from '../../core/httpServer.js'
import mcpServer, { mcpOnboarding } from '../../core/mcpServer.js'
import superPanelManager from '../../core/superPanelManager.js'
import translationManager from '../../core/translationManager.js'
import { localNeuralVoiceManager } from '../../core/voice/voiceProviderRegistry'
import type { LocalNeuralVoiceKind } from '../../core/voice/localNeuralVoiceManager'
import providerManager from '../../core/provider/providerManager.js'
import aiModelsAPI from '../renderer/aiModels.js'
import commandsAPI from '../renderer/commands.js'
import pluginsAPI from '../renderer/plugins.js'
import type { DeletePluginOptions } from '../renderer/plugins'
import { promises as fs } from 'fs'
import settingsAPI from '../renderer/settings.js'
import systemAPI from '../renderer/system.js'
import windowAPI from '../renderer/window.js'
import databaseAPI from '../shared/database'
import { analyzeImage } from '../shared/imageAnalysis'
import { unavailableOfficialCapability } from '../../../shared/localEdition'
import { GITHUB_RELEASES_PRIVATE } from '../../../shared/updateSource'
import updater from '../updater'
import {
  COMMAND_ALIASES_KEY,
  normalizeCommandAliases,
  type CommandAliasStore
} from '@shared/commandShared'
import { normalizeSearchWallpaperConfig, type SearchWallpaperConfig } from '@shared/searchWallpaper'
import type {
  McpClientCreateInput,
  McpClientUpdatePatch,
  McpDataGuardConfig,
  McpOnboardingAgentId,
  McpServerConfig
} from '../../../shared/mcp/mcpTypes'
import agentUpdates from '../../core/agentUpdates/agentUpdatesMonitor'
import { manageAgentQuota } from '../../core/agentQuota/agentQuota'
import pluginSyncManager from '../../core/pluginSync/pluginSyncManager'
import type {
  ApplyPluginSyncChangesRequest,
  PluginSyncConfigPatch
} from '../../../shared/pluginSync'
import snippetManager from '../../core/snippets/snippetManager'
import type { SnippetCategory, SnippetSettings, SnippetUpsertInput } from '../../../shared/snippets'

/**
 * 权限错误类
 */
class PermissionDeniedError extends Error {
  constructor(apiName: string) {
    super(`API "${apiName}" 仅限内置插件调用`)
    this.name = 'PermissionDeniedError'
  }
}

/**
 * 检查是否为内置插件调用
 * @param pluginManager 插件管理器实例
 * @param event IPC 事件对象
 * @returns 是否允许调用（内置插件或主渲染进程）
 */
export function requireInternalPlugin(
  pluginManager: PluginManager | null,
  event: IpcMainInvokeEvent
): boolean {
  if (!pluginManager) return true // 没有 pluginManager，允许通过
  const pluginInfo = pluginManager.getPluginInfoByWebContents(event.sender)

  if (!pluginInfo) {
    // 不是插件调用（可能是主渲染进程），允许通过
    return true
  }

  // 检查是否拥有内部 API 权限
  return pluginInfo.canUseInternalApi
}

/**
 * 内置插件专用 API 类
 * 提供与主渲染进程相同的 API，但仅限内置插件调用
 * 采用转发策略：将内置插件的 API 调用转发到已有的 renderer API
 */
export class InternalPluginAPI {
  /** 当前用于鉴权和插件查询的插件管理器。 */
  private pluginManager: PluginManager | null = null
  /** 当前主窗口实例，供部分内部能力复用。 */
  private mainWindow: Electron.BrowserWindow | null = null

  /**
   * 初始化内置插件专用 API，并注册对应的 IPC 通道。
   * @param mainWindow 宿主主窗口。
   * @param pluginManager 插件管理及授权信息。
   * @returns 无返回值。
   */
  public init(mainWindow: Electron.BrowserWindow, pluginManager: PluginManager): void {
    this.mainWindow = mainWindow
    this.pluginManager = pluginManager
    this.setupIPC()
  }

  /**
   * 设备设置能力只授予可信宿主和 setting 顶层。
   * @param event 当前调用事件。
   * @param capability 被调用的能力名称。
   * @returns 无返回值。
   * @throws 身份或 frame 不符合时抛错。
   */
  private requireSettingsPage(event: IpcMainInvokeEvent, capability = 'settings-page'): void {
    const plugin = this.pluginManager?.getPluginInfoByWebContents(event.sender)
    const allowed =
      event.sender === this.mainWindow?.webContents ||
      (plugin?.name === 'setting' && plugin.canUseInternalApi === true)
    if (!allowed || event.senderFrame !== event.sender.mainFrame)
      throw new PermissionDeniedError(capability)
  }

  /**
   * 为设置页注册第三方应用检查和官方页面交接。
   * @returns 无返回值。
   */
  private registerAgentUpdatesIPC(): void {
    ipcMain.handle(
      'internal:get-agent-updates',
      /**
       * 返回当前设备的 AI 应用列表。
       * @param event 当前顶层 IPC 事件。
       * @returns 应用更新快照。
       * @throws 未经授权时拒绝。
       */
      (event) => {
        this.requireSettingsPage(event, 'agent-updates')
        return agentUpdates.inspect()
      }
    )
    ipcMain.handle(
      'internal:check-agent-updates',
      /**
       * 为本机已装应用检查更新。
       * @param event 当前顶层 IPC 事件。
       * @returns 已完成检查的快照。
       * @throws 未经授权时拒绝。
       */
      (event) => {
        this.requireSettingsPage(event, 'agent-updates')
        return agentUpdates.check()
      }
    )
    ipcMain.handle(
      'internal:set-agent-updates-auto-check',
      /**
       * 记录后台检查偏好。
       * @param event 当前顶层 IPC 事件。
       * @param enabled 新的开关状态。
       * @returns 设置生效后的快照。
       * @throws 未经授权或开关无效时拒绝。
       */
      (event, enabled: unknown) => {
        this.requireSettingsPage(event, 'agent-updates')
        return agentUpdates.setAutoCheck(enabled)
      }
    )
    ipcMain.handle(
      'internal:open-agent-update-page',
      /**
       * 按已识别应用的标识打开官方更新入口。
       * @param event 当前顶层 IPC 事件。
       * @param id 本机应用标识。
       * @returns 系统处理链接请求后的 Promise。
       * @throws 未经授权或应用不可用时拒绝。
       */
      (event, id: unknown) => {
        this.requireSettingsPage(event, 'agent-updates')
        return agentUpdates.openUpdatePage(id)
      }
    )
  }

  /**
   * 为设置页注册局域网插件互联配置、手动对端管理、检查与确认执行接口。
   * @returns 无返回值。
   */
  private registerPluginSyncIPC(): void {
    // 将同步状态变化实时推送给已打开的设置插件视图。
    pluginSyncManager.setStateChangedListener?.((snapshot) => {
      const settingWebContents = this.pluginManager?.getPluginWebContentsByName('setting')
      if (settingWebContents && !settingWebContents.isDestroyed()) {
        settingWebContents.send('plugin-sync-state-changed', snapshot)
      }
    })

    ipcMain.handle(
      'internal:plugin-sync-get-snapshot',
      /**
       * 获取当前设备的局域网插件互联状态与待确认差异快照。
       * @param event 当前顶层 IPC 事件。
       * @returns 插件同步状态快照。
       * @throws 未经授权时拒绝。
       */
      (event) => {
        this.requireSettingsPage(event, 'plugin-sync')
        return pluginSyncManager.getSnapshot()
      }
    )

    ipcMain.handle(
      'internal:plugin-sync-update-config',
      /**
       * 保存局域网插件互联配置并按需启停本机监听服务。
       * @param event 当前顶层 IPC 事件。
       * @param patch 需要更新的配置字段。
       * @returns 更新后的同步状态快照。
       * @throws 未经授权或配置无效时拒绝。
       */
      (event, patch: PluginSyncConfigPatch) => {
        this.requireSettingsPage(event, 'plugin-sync')
        return pluginSyncManager.updateConfig(patch)
      }
    )

    ipcMain.handle(
      'internal:plugin-sync-add-manual-peer',
      /**
       * 手动添加局域网对端地址（用于禁广播或跨网段环境兜底）。
       * @param event 当前顶层 IPC 事件。
       * @param address 对端地址字符串（如 `192.168.1.25:27183`）。
       * @returns 添加并检查后的状态快照。
       * @throws 未经授权或地址格式无效时拒绝。
       */
      (event, address: string) => {
        this.requireSettingsPage(event, 'plugin-sync')
        return pluginSyncManager.addManualPeer(address)
      }
    )

    ipcMain.handle(
      'internal:plugin-sync-remove-manual-peer',
      /**
       * 移除一个手动添加的对端地址。
       * @param event 当前顶层 IPC 事件。
       * @param address 待移除的对端地址字符串。
       * @returns 更新后的状态快照。
       * @throws 未经授权时拒绝。
       */
      (event, address: string) => {
        this.requireSettingsPage(event, 'plugin-sync')
        return pluginSyncManager.removeManualPeer(address)
      }
    )

    ipcMain.handle(
      'internal:plugin-sync-check-now',
      /**
       * 手动触发一次局域网对端探测与只读清单比对，返回待确认新增/更新差异。
       * @param event 当前顶层 IPC 事件。
       * @returns 检查完成后的状态快照。
       * @throws 未经授权时拒绝。
       */
      (event) => {
        this.requireSettingsPage(event, 'plugin-sync')
        return pluginSyncManager.checkNow(false)
      }
    )

    ipcMain.handle(
      'internal:plugin-sync-apply-changes',
      /**
       * 执行用户勾选确认后的插件新增安装与版本更新操作。
       * @param event 当前顶层 IPC 事件。
       * @param request 用户勾选确认的变更集合。
       * @returns 逐项执行结果及刷新后的快照。
       * @throws 未经授权时拒绝。
       */
      (event, request: ApplyPluginSyncChangesRequest) => {
        this.requireSettingsPage(event, 'plugin-sync')
        return pluginSyncManager.applySelectedChanges(request)
      }
    )

    ipcMain.handle(
      'internal:plugin-sync-dismiss-changes',
      /**
       * 暂缓当前批次的插件变更提醒。
       * @param event 当前顶层 IPC 事件。
       * @returns 更新后的状态快照。
       * @throws 未经授权时拒绝。
       */
      (event) => {
        this.requireSettingsPage(event, 'plugin-sync')
        return pluginSyncManager.dismissPendingNotification()
      }
    )
  }

  /**
   * 为设置页注册快捷短语与提示词库管理、aihot.news 同步、导入导出及执行接口。
   * @returns 无返回值。
   */
  private registerSnippetsIPC(): void {
    // 使用可选链兼容单元测试中的模块桩，将短语变更实时广播给设置页。
    snippetManager.setStateChangedListener?.((snapshot) => {
      const settingWebContents = this.pluginManager?.getPluginWebContentsByName('setting')
      if (settingWebContents && !settingWebContents.isDestroyed()) {
        settingWebContents.send('snippets-state-changed', snapshot)
      }
    })

    ipcMain.handle(
      'internal:snippets-get-snapshot',
      /**
       * 获取短语库完整快照（全部短语与全局设置）。
       * @param event 当前顶层 IPC 事件。
       * @returns 短语库快照。
       * @throws 未经授权时拒绝。
       */
      (event) => {
        this.requireSettingsPage(event, 'snippets')
        return snippetManager.getSnapshot()
      }
    )

    ipcMain.handle(
      'internal:snippets-upsert',
      /**
       * 新增或更新一条快捷短语。
       * @param event 当前顶层 IPC 事件。
       * @param input 短语表单数据。
       * @returns 保存后的短语条目。
       * @throws 未经授权或参数不合法时拒绝。
       */
      (event, input: SnippetUpsertInput) => {
        this.requireSettingsPage(event, 'snippets')
        return snippetManager.upsertSnippet(input)
      }
    )

    ipcMain.handle(
      'internal:snippets-delete',
      /**
       * 按 ID 删除指定短语。
       * @param event 当前顶层 IPC 事件。
       * @param id 短语 ID。
       * @returns 是否删除成功。
       * @throws 未经授权时拒绝。
       */
      (event, id: string) => {
        this.requireSettingsPage(event, 'snippets')
        return { success: snippetManager.deleteSnippet(id) }
      }
    )

    ipcMain.handle(
      'internal:snippets-update-settings',
      /**
       * 更新全局展开设置（总开关、分隔符要求、排除应用等）。
       * @param event 当前顶层 IPC 事件。
       * @param patch 设置补丁。
       * @returns 更新后的设置对象。
       * @throws 未经授权时拒绝。
       */
      (event, patch: Partial<SnippetSettings>) => {
        this.requireSettingsPage(event, 'snippets')
        return snippetManager.updateSettings(patch)
      }
    )

    ipcMain.handle(
      'internal:snippets-sync-aihot',
      /**
       * 在线拉取 https://aihot.news/prompts 最新提示词并幂等合并到本地库。
       * @param event 当前顶层 IPC 事件。
       * @returns 同步统计结果。
       * @throws 未经授权或网络抓取失败时拒绝。
       */
      async (event) => {
        this.requireSettingsPage(event, 'snippets')
        return snippetManager.syncAihotPrompts()
      }
    )

    ipcMain.handle(
      'internal:snippets-restore-builtins',
      /**
       * 补回已删除的内置短语包（aihot、Docker、SQL Server）。
       * @param event 当前顶层 IPC 事件。
       * @param categories 可选分类过滤列表。
       * @returns 补回条数。
       * @throws 未经授权时拒绝。
       */
      (event, categories?: SnippetCategory[]) => {
        this.requireSettingsPage(event, 'snippets')
        return snippetManager.restoreBuiltinPacks(categories)
      }
    )

    ipcMain.handle(
      'internal:snippets-execute',
      /**
       * 在设置页渲染并复制或粘贴指定短语到上一个活动窗口。
       * @param event 当前顶层 IPC 事件。
       * @param id 短语 ID。
       * @param variableValues 用户填写的变量键值表。
       * @param mode 执行模式（`'copy'` 或 `'paste'`）。
       * @returns 执行结果。
       * @throws 未经授权或短语不存在时拒绝。
       */
      (
        event,
        id: string,
        variableValues: Record<string, string> = {},
        mode: 'copy' | 'paste' = 'paste'
      ) => {
        this.requireSettingsPage(event, 'snippets')
        return snippetManager.executeSnippet(id, variableValues, mode, {
          hideMainWindow: mode === 'paste'
        })
      }
    )

    ipcMain.handle(
      'internal:snippets-export-pack',
      /**
       * 导出指定分类或全部短语为 JSON 文件。
       * @param event 当前顶层 IPC 事件。
       * @param category 导出的分类过滤，默认 `'all'`。
       * @returns 导出结果（包含文件路径或取消状态）。
       * @throws 未经授权时拒绝。
       */
      async (event, category: SnippetCategory | 'all' = 'all') => {
        this.requireSettingsPage(event, 'snippets')
        const targetWindow =
          detachedWindowManager.getWindowByPluginWebContents(event.sender.id) || this.mainWindow
        if (!targetWindow) {
          return { success: false, error: '未找到窗口' }
        }

        const saveResult = await windowManager.withBlurHideSuppressed(() =>
          dialog.showSaveDialog(targetWindow, {
            title: '导出快捷短语包',
            defaultPath: `cai-tools-snippets-${category}.json`,
            filters: [{ name: 'JSON', extensions: ['json'] }]
          })
        )
        if (saveResult.canceled || !saveResult.filePath) {
          return { success: false, canceled: true }
        }

        const jsonContent = snippetManager.exportPackJson(category)
        await fs.writeFile(saveResult.filePath, jsonContent, 'utf-8')
        return { success: true, exportPath: saveResult.filePath }
      }
    )

    ipcMain.handle(
      'internal:snippets-import-pack',
      /**
       * 从 JSON 文本或本地 JSON 文件导入短语包。
       * @param event 当前顶层 IPC 事件。
       * @param rawJson 可选 JSON 文本；省略时弹出文件选择框。
       * @returns 导入统计结果或取消状态。
       * @throws 未经授权或 JSON 无效时拒绝。
       */
      async (event, rawJson?: string) => {
        this.requireSettingsPage(event, 'snippets')
        if (typeof rawJson === 'string' && rawJson.trim().length > 0) {
          const result = snippetManager.importPackJson(rawJson)
          return { success: true, ...result }
        }

        const targetWindow =
          detachedWindowManager.getWindowByPluginWebContents(event.sender.id) || this.mainWindow
        if (!targetWindow) {
          return { success: false, error: '未找到窗口' }
        }

        const openResult = await windowManager.withBlurHideSuppressed(() =>
          dialog.showOpenDialog(targetWindow, {
            title: '导入快捷短语包',
            properties: ['openFile'],
            filters: [{ name: 'JSON', extensions: ['json'] }]
          })
        )
        if (openResult.canceled || openResult.filePaths.length === 0) {
          return { success: false, canceled: true }
        }

        const fileContent = await fs.readFile(openResult.filePaths[0], 'utf-8')
        const result = snippetManager.importPackJson(fileContent)
        return { success: true, ...result }
      }
    )
  }

  /**
   * 注册仅允许内置插件访问的 IPC 能力。
   * @returns 无返回值
   */
  private setupIPC(): void {
    this.registerAgentUpdatesIPC()
    this.registerPluginSyncIPC()
    this.registerSnippetsIPC()
    ipcMain.handle(
      'internal:agent-quota',
      /**
       * 在设备设置中管理第三方应用的浏览器授权和只读额度查询。
       * @param event 当前顶层 IPC 事件。
       * @param id 当前服务商标识。
       * @param action 用户触发的额度操作。
       * @returns 去除账号凭据后的额度状态。
       * @throws 未经授权或操作无效时拒绝。
       */
      (event, id: unknown, action: unknown) => {
        this.requireSettingsPage(event, 'agent-quota')
        return manageAgentQuota(id, action)
      }
    )
    // ==================== 数据库 API (ZTOOLS/ 命名空间) ====================
    ipcMain.handle(
      'internal:db-put',
      /**
       * 保存宿主设置，保护由专用接口更新的剪贴板配置。
       * @param event 当前 IPC 事件。
       * @param key 宿主数据键。
       * @param value 待保存的数据。
       * @returns 数据库写入结果。
       * @throws 未授权或数据库写入异常时抛错。
       */
      (event, key: string, value: any) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:db-put')
        }
        // 在同一主进程调用内保留专用设置，避免过期表单覆盖新值。
        if (key === 'settings-general' && value && typeof value === 'object') {
          const current = databaseAPI.dbGet(key)
          // 剪贴板暂停状态和保留天数由专用接口保存，旧的通用设置草稿不能覆盖它们。
          value = { ...value }
          for (const field of ['clipboardHistoryPaused', 'clipboardRetentionDays'] as const) {
            if (current?.[field] !== undefined) value[field] = current[field]
            else delete value[field]
          }
        }
        return databaseAPI.dbPut(key, value)
      }
    )

    ipcMain.handle('internal:db-get', (event, key: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:db-get')
      }
      return databaseAPI.dbGet(key)
    })

    // ==================== 应用启动 API ====================
    ipcMain.handle('internal:launch', async (event, options: any) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:launch')
      }
      console.log('[Internal] 启动应用', options)
      return await commandsAPI.launch(options)
    })

    ipcMain.handle('internal:quit-app', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:quit-app')
      }
      // 与托盘「退出」一致：设置退出标志后再 quit，否则 before-quit 会阻止并只隐藏窗口
      windowManager.setQuitting(true)
      app.quit()
      return { success: true }
    })

    // ==================== 指令管理 API ====================
    ipcMain.handle('internal:get-commands', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-commands')
      }

      // 设置页使用这份 canonical commands 构建 alias 目标列表，不在这里展开 alias 搜索字段。
      // 强制刷新缓存，确保获取最新的指令列表（包括本地启动项）
      console.log('[Internal] 收到获取指令列表请求（设置页 alias 目标），强制刷新缓存')
      commandsAPI.invalidateCommandsCache(false)
      const result = await commandsAPI.getCommands()
      console.log('[Internal] 返回指令列表摘要:', {
        commands: result.commands?.length || 0,
        regexCommands: result.regexCommands?.length || 0,
        plugins: result.plugins?.length || 0
      })
      return result
    })

    ipcMain.handle('internal:update-command-aliases', async (event, aliases: CommandAliasStore) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-command-aliases')
      }

      const inputCommandCount = Object.keys(aliases || {}).length
      const inputAliasCount = Object.values(aliases || {}).reduce(
        (count, entries) => count + (Array.isArray(entries) ? entries.length : 0),
        0
      )
      console.log('[Internal] 收到更新指令别名请求:', {
        commandCount: inputCommandCount,
        aliasCount: inputAliasCount
      })

      // alias 保存链路：归一化 -> 持久化 -> 通知主窗口按当前缓存重建 alias 搜索索引。
      const normalizedAliases = normalizeCommandAliases(aliases)
      const normalizedCommandCount = Object.keys(normalizedAliases).length
      const normalizedAliasEntries = Object.values(normalizedAliases).flat()
      console.log('[Internal] 指令别名归一化完成:', {
        commandCount: normalizedCommandCount,
        aliasCount: normalizedAliasEntries.length,
        aliasWithIconCount: normalizedAliasEntries.filter((entry) => Boolean(entry.icon)).length
      })

      try {
        const saveResult = databaseAPI.dbPut(COMMAND_ALIASES_KEY, normalizedAliases)
        if (!saveResult?.ok) {
          console.error('[Internal] 指令别名写入数据库失败:', saveResult)
          throw new Error(saveResult?.message || '指令别名写入数据库失败')
        }

        console.log('[Internal] 指令别名已写入数据库:', {
          key: COMMAND_ALIASES_KEY,
          commandCount: normalizedCommandCount,
          aliasCount: normalizedAliasEntries.length
        })
        this.mainWindow?.webContents.send('command-aliases-changed')
        console.log('[Internal] 已通知主窗口按当前缓存刷新 alias 搜索索引')

        return { success: true }
      } catch (error) {
        console.error('[Internal] 更新指令别名失败:', error)
        throw error
      }
    })

    // ==================== 插件管理 API ====================
    ipcMain.handle('internal:get-plugins', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-plugins')
      }
      return await pluginsAPI.getPlugins()
    })

    ipcMain.handle('internal:get-disabled-plugins', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-disabled-plugins')
      }
      return pluginsAPI.getDisabledPlugins()
    })

    ipcMain.handle(
      'internal:set-plugin-disabled',
      async (event, pluginPath: string, disabled: boolean) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:set-plugin-disabled')
        }
        return await pluginsAPI.setPluginDisabled(pluginPath, disabled)
      }
    )

    ipcMain.handle('internal:get-all-plugins', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-all-plugins')
      }
      return await pluginsAPI.getAllPlugins()
    })

    ipcMain.handle(
      'internal:set-plugin-main-push-enabled',
      async (event, pluginName: string, enabled: boolean) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:set-plugin-main-push-enabled')
        }
        return await pluginsAPI.setPluginMainPushEnabled(pluginName, enabled)
      }
    )

    ipcMain.handle('internal:select-plugin-file', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:select-plugin-file')
      }
      return await pluginsAPI.installer.selectPluginFile()
    })

    ipcMain.handle('internal:import-plugin', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:import-plugin')
      }
      return await pluginsAPI.installer.importPlugin()
    })

    ipcMain.handle('internal:read-plugin-info-from-zpx', async (event, zpxPath: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:read-plugin-info-from-zpx')
      }
      return await pluginsAPI.installer.readPluginInfoFromZpx(zpxPath)
    })

    ipcMain.handle('internal:install-plugin-from-path', async (event, zpxPath: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:install-plugin-from-path')
      }
      return await pluginsAPI.installer.installPluginFromPath(zpxPath)
    })

    ipcMain.handle('internal:import-dev-plugin', async (event, pluginJsonPath?: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:import-dev-plugin')
      }
      return await pluginsAPI.devProjects.importDevPlugin(pluginJsonPath)
    })

    ipcMain.handle(
      'internal:update-dev-project-meta',
      async (
        event,
        projectName: string,
        meta: { title?: string; description?: string; platform?: string[]; author?: string }
      ) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-dev-project-meta')
        }
        return await pluginsAPI.devProjects.updateDevProjectMeta(projectName, meta)
      }
    )

    ipcMain.handle(
      'internal:upsert-dev-project-by-config-path',
      async (event, pluginJsonPath: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:upsert-dev-project-by-config-path')
        }
        return await pluginsAPI.devProjects.upsertDevProjectByConfigPath(pluginJsonPath)
      }
    )

    ipcMain.handle('internal:get-dev-projects', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-dev-projects')
      }
      return await pluginsAPI.devProjects.getDevProjects()
    })

    ipcMain.handle('internal:update-dev-projects-order', async (event, pluginNames: string[]) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-dev-projects-order')
      }
      return await pluginsAPI.devProjects.updateDevProjectsOrder(pluginNames)
    })

    ipcMain.handle('internal:remove-dev-project', async (event, pluginName: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:remove-dev-project')
      }
      return await pluginsAPI.devProjects.removeDevProject(pluginName)
    })

    ipcMain.handle('internal:install-dev-plugin', async (event, pluginName: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:install-dev-plugin')
      }
      return await pluginsAPI.devProjects.installDevPlugin(pluginName)
    })

    ipcMain.handle('internal:uninstall-dev-plugin', async (event, pluginName: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:uninstall-dev-plugin')
      }
      return await pluginsAPI.devProjects.uninstallDevPlugin(pluginName)
    })

    ipcMain.handle('internal:validate-dev-project', async (event, pluginName: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:validate-dev-project')
      }
      return await pluginsAPI.devProjects.validateDevProject(pluginName)
    })

    ipcMain.handle(
      'internal:select-dev-project-config',
      async (event, pluginName: string, configPath?: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:select-dev-project-config')
        }
        return await pluginsAPI.devProjects.selectDevProjectConfig(pluginName, configPath)
      }
    )

    ipcMain.handle(
      'internal:package-dev-project',
      async (
        event,
        pluginName: string,
        packagePath?: string,
        version?: string,
        outputMode?: 'save' | 'temporary'
      ) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:package-dev-project')
        }
        return await pluginsAPI.devProjects.packageDevProject(
          pluginName,
          packagePath,
          version,
          outputMode
        )
      }
    )

    ipcMain.handle(
      'internal:delete-plugin',
      async (event, pluginPath: string, options?: DeletePluginOptions) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:delete-plugin')
        }
        return await pluginsAPI.deletePlugin(pluginPath, options)
      }
    )

    ipcMain.handle('internal:get-running-plugins', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-running-plugins')
      }
      return pluginsAPI.getRunningPlugins()
    })

    ipcMain.handle('internal:kill-plugin', async (event, pluginPath: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:kill-plugin')
      }
      return pluginsAPI.killPlugin(pluginPath)
    })

    ipcMain.handle('internal:fetch-plugin-market', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:fetch-plugin-market')
      }
      return await pluginsAPI.market.fetchPluginMarket()
    })

    ipcMain.handle(
      'internal:fetch-plugin-market-recommendations',
      async (event, limit?: number) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:fetch-plugin-market-recommendations')
        }
        return await pluginsAPI.market.fetchPluginMarketRecommendations(limit)
      }
    )

    ipcMain.handle(
      'internal:fetch-plugin-market-comments',
      async (event, pluginName: string, page?: number, pageSize?: number, anchorId?: number) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:fetch-plugin-market-comments')
        }
        return await pluginsAPI.market.fetchComments(pluginName, page, pageSize, anchorId)
      }
    )

    ipcMain.handle(
      'internal:create-plugin-market-comment',
      async (event, input: { pluginName: string; content: string; parentId?: number | null }) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:create-plugin-market-comment')
        }
        return await pluginsAPI.market.createComment(input)
      }
    )

    ipcMain.handle(
      'internal:toggle-plugin-market-comment-like',
      async (event, commentId: number) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:toggle-plugin-market-comment-like')
        }
        return await pluginsAPI.market.toggleCommentLike(commentId)
      }
    )

    ipcMain.handle('internal:delete-plugin-market-comment', async (event, commentId: number) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:delete-plugin-market-comment')
      }
      return await pluginsAPI.market.deleteComment(commentId)
    })

    // 旧通知入口仍先核验调用者，再返回本地版明确的失败结果。
    ipcMain.handle('internal:notification-summary', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:notification-summary')
      }
      return unavailableOfficialCapability('官方通知摘要')
    })

    ipcMain.handle('internal:notification-list', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:notification-list')
      }
      return unavailableOfficialCapability('官方通知列表')
    })

    ipcMain.handle('internal:notification-mark-read', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:notification-mark-read')
      }
      return unavailableOfficialCapability('官方通知已读')
    })

    ipcMain.handle('internal:notification-mark-all-read', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:notification-mark-all-read')
      }
      return unavailableOfficialCapability('官方通知全部已读')
    })

    ipcMain.handle('internal:notification-archive', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:notification-archive')
      }
      return unavailableOfficialCapability('官方通知归档')
    })

    ipcMain.handle('internal:install-plugin-from-market', async (event, plugin: any) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:install-plugin-from-market')
      }
      return await pluginsAPI.installer.installPluginFromMarket(plugin, event.sender)
    })

    ipcMain.handle(
      'internal:cancel-plugin-market-download',
      async (event, pluginNameOrTaskId: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:cancel-plugin-market-download')
        }
        return pluginsAPI.installer.cancelPluginMarketDownload(pluginNameOrTaskId)
      }
    )

    ipcMain.handle(
      'internal:install-plugin-from-npm',
      async (event, options: { packageName: string; useChinaMirror?: boolean }) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:install-plugin-from-npm')
        }
        return await pluginsAPI.installer.installPluginFromNpm(
          options.packageName,
          options.useChinaMirror
        )
      }
    )

    ipcMain.handle(
      'internal:get-plugin-readme',
      async (event, pluginPathOrName: string, pluginName?: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:get-plugin-readme')
        }
        return await pluginsAPI.getPluginReadme(pluginPathOrName, pluginName)
      }
    )

    ipcMain.handle(
      'internal:get-plugin-release-history',
      async (event, pluginName: string, offset?: number) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:get-plugin-release-history')
        }
        return await pluginsAPI.market.fetchReleaseHistory(pluginName, offset)
      }
    )

    ipcMain.handle('internal:get-plugin-doc-keys', async (event, pluginName: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-plugin-doc-keys')
      }
      return await databaseAPI.getPluginDocKeys(pluginName)
    })

    ipcMain.handle('internal:get-plugin-doc', async (event, pluginName: string, docKey: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-plugin-doc')
      }
      return await databaseAPI.getPluginDoc(pluginName, docKey)
    })

    ipcMain.handle(
      'internal:delete-plugin-doc',
      async (event, pluginName: string, docKey: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:delete-plugin-doc')
        }
        return await databaseAPI.deletePluginDoc(pluginName, docKey)
      }
    )

    ipcMain.handle(
      'internal:export-plugin-doc',
      async (event, pluginName: string, docKey: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:export-plugin-doc')
        }

        const result = await databaseAPI.getPluginDoc(pluginName, docKey)
        if (!result.success) return result

        const targetWindow =
          detachedWindowManager.getWindowByPluginWebContents(event.sender.id) || this.mainWindow
        if (!targetWindow) {
          return { success: false, error: '未找到窗口' }
        }

        const safePluginName = pluginName.replace(/[\\/:*?"<>|]/g, '_')
        const safeDocKey = docKey.replace(/[\\/:*?"<>|]/g, '_')
        const saveResult = await windowManager.withBlurHideSuppressed(() =>
          dialog.showSaveDialog(targetWindow, {
            title: '导出文档',
            defaultPath: `${safePluginName}-${safeDocKey}.json`,
            filters: [{ name: 'JSON', extensions: ['json'] }]
          })
        )

        if (saveResult.canceled || !saveResult.filePath) {
          return { success: false, canceled: true }
        }

        await fs.writeFile(saveResult.filePath, JSON.stringify(result.data, null, 2), 'utf-8')
        return { success: true, exportPath: saveResult.filePath }
      }
    )

    ipcMain.handle('internal:get-plugin-data-stats', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-plugin-data-stats')
      }
      return await databaseAPI.getPluginDataStats()
    })

    ipcMain.handle('internal:clear-plugin-data', async (event, pluginName: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:clear-plugin-data')
      }
      return await databaseAPI.clearPluginData(pluginName)
    })

    ipcMain.handle('internal:export-all-plugins', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:export-all-plugins')
      }
      return await pluginsAPI.installer.exportAllPlugins()
    })

    ipcMain.handle('internal:get-plugin-memory-info', async (event, pluginPath: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-plugin-memory-info')
      }
      try {
        const memoryInfo = await this.pluginManager?.getPluginMemoryInfo(pluginPath)
        return { success: true, data: memoryInfo }
      } catch (error: unknown) {
        console.error('[Internal API] 获取内存信息失败:', error)
        return { success: false, error: error instanceof Error ? error.message : '获取失败' }
      }
    })

    // ==================== AI 供应商管理 API ====================
    ipcMain.handle('internal:ai-providers-get-all', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:ai-providers-get-all')
      }
      try {
        const providers = aiModelsAPI.getAllProviders()
        return { success: true, data: providers }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '未知错误'
        }
      }
    })

    /**
     * 向受信任的内置插件返回官方 AI 能力限制，保持原始失败结果。
     * @param event 用于验证插件身份的 IPC 事件。
     * @returns 官方能力不可用的失败结果。
     * @throws 调用方不是内置插件时拒绝访问。
     */
    ipcMain.handle('internal:ai-providers-get-official', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:ai-providers-get-official')
      }
      try {
        // 保留能力错误码，禁止将本地版失败结果再次包装成成功。
        return await aiModelsAPI.getOfficialProvider()
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '获取官方模型失败'
        }
      }
    })

    ipcMain.handle('internal:ai-providers-add', async (event, provider: any) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:ai-providers-add')
      }
      return aiModelsAPI.addProvider(provider)
    })

    ipcMain.handle('internal:ai-providers-update', async (event, provider: any): Promise<any> => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:ai-providers-update')
      }
      return aiModelsAPI.updateProvider(provider)
    })

    ipcMain.handle('internal:ai-providers-delete', async (event, providerId: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:ai-providers-delete')
      }
      return aiModelsAPI.deleteProvider(providerId)
    })

    ipcMain.handle(
      'internal:ai-providers-set-enabled',
      async (event, providerId: string, enabled: boolean) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:ai-providers-set-enabled')
        }
        return aiModelsAPI.setProviderEnabled(providerId, enabled)
      }
    )

    ipcMain.handle(
      'internal:ai-providers-fetch-models',
      async (event, apiUrl: string, apiKey: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:ai-providers-fetch-models')
        }
        try {
          const data = await aiModelsAPI.fetchModels(apiUrl, apiKey)
          return { success: true, data }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '获取模型列表失败'
          }
        }
      }
    )

    // ==================== Provider（翻译 / OCR 等）管理 API ====================
    ipcMain.handle('internal:providers-get-all', async (event, type?: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:providers-get-all')
      }
      try {
        const data = providerManager.getAllProviders(type as never)
        return { success: true, data }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '未知错误'
        }
      }
    })

    ipcMain.handle('internal:providers-get-settings', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:providers-get-settings')
      }
      try {
        return { success: true, data: providerManager.getSettings() }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '未知错误'
        }
      }
    })

    ipcMain.handle(
      'internal:providers-set-enabled',
      async (event, providerId: string, enabled: boolean) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:providers-set-enabled')
        }
        try {
          const data = providerManager.setEnabled(providerId, enabled)
          return { success: true, data }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '未知错误'
          }
        }
      }
    )

    ipcMain.handle(
      'internal:providers-set-default',
      async (event, type: string, providerId: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:providers-set-default')
        }
        try {
          const data = providerManager.setDefault(type as never, providerId)
          return { success: true, data }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '未知错误'
          }
        }
      }
    )

    ipcMain.handle('internal:providers-get-params', async (event, providerId: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:providers-get-params')
      }
      try {
        return { success: true, data: providerManager.getParams(providerId) }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '未知错误'
        }
      }
    })

    ipcMain.handle(
      'internal:providers-set-params',
      async (event, providerId: string, params: Record<string, unknown>) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:providers-set-params')
        }
        try {
          const data = providerManager.setParams(providerId, params)
          return { success: true, data }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '未知错误'
          }
        }
      }
    )

    // 超级面板翻译状态（供翻译 tab 展示内置 Bergamot 引擎状态）
    ipcMain.handle('internal:providers-translation-status', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:providers-translation-status')
      }
      return translationManager.getStatus()
    })

    ipcMain.handle(
      'internal:providers-translation-set-enabled',
      async (event, enabled: boolean) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:providers-translation-set-enabled')
        }
        translationManager.updateEnabled(enabled)
        return { success: true }
      }
    )

    // 语音提供商音色枚举、试听与本地神经语音生命周期管理（仅限设置内置插件）。
    ipcMain.handle('internal:providers-list-voices', async (event, providerId?: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:providers-list-voices')
      }
      try {
        const data = await providerManager.listVoices(providerId)
        return { success: true, data }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '获取音色列表失败'
        }
      }
    })

    ipcMain.handle(
      'internal:providers-test-voice',
      async (
        event,
        payload?: { providerId?: string; text?: string; voice?: string; rate?: string }
      ) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:providers-test-voice')
        }
        try {
          const text =
            typeof payload?.text === 'string' && payload.text.trim()
              ? payload.text.trim()
              : '你好，这是 CAI 语音合成试听测试。'
          const data = await providerManager.invoke(
            'tts',
            {
              text,
              ...(payload?.voice ? { voice: payload.voice } : {}),
              ...(payload?.rate ? { rate: payload.rate } : {})
            },
            payload?.providerId ? { providerId: payload.providerId } : undefined
          )
          return { success: true, data }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '语音试听失败'
          }
        }
      }
    )

    ipcMain.handle('internal:providers-local-voice-status', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:providers-local-voice-status')
      }
      try {
        await localNeuralVoiceManager.init()
        return {
          success: true,
          data: {
            ...localNeuralVoiceManager.getAllStatus(),
            manifests: {
              tts: {
                engineName: localNeuralVoiceManager.getManifest('tts').engineName,
                license: localNeuralVoiceManager.getManifest('tts').license,
                approxSizeLabel: localNeuralVoiceManager.getManifest('tts').approxSizeLabel
              },
              stt: {
                engineName: localNeuralVoiceManager.getManifest('stt').engineName,
                license: localNeuralVoiceManager.getManifest('stt').license,
                approxSizeLabel: localNeuralVoiceManager.getManifest('stt').approxSizeLabel
              }
            }
          }
        }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '读取本地语音引擎状态失败'
        }
      }
    })

    ipcMain.handle(
      'internal:providers-local-voice-download',
      async (event, kind: LocalNeuralVoiceKind) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:providers-local-voice-download')
        }
        if (kind !== 'tts' && kind !== 'stt') {
          return { success: false, error: '不支持的本地语音能力类型' }
        }
        // 后台启动下载，设置页通过轮询状态展示实时进度与最终结果。
        void localNeuralVoiceManager.downloadAndInstall(kind).catch((error) => {
          console.warn(`[Voice] 本地语音(${kind})下载失败:`, error)
        })
        return { success: true, data: localNeuralVoiceManager.getStatus(kind) }
      }
    )

    ipcMain.handle(
      'internal:providers-local-voice-cancel',
      async (event, kind: LocalNeuralVoiceKind) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:providers-local-voice-cancel')
        }
        if (kind !== 'tts' && kind !== 'stt') {
          return { success: false, error: '不支持的本地语音能力类型' }
        }
        localNeuralVoiceManager.cancelDownload(kind)
        return { success: true, data: localNeuralVoiceManager.getStatus(kind) }
      }
    )

    ipcMain.handle(
      'internal:providers-local-voice-uninstall',
      async (event, kind: LocalNeuralVoiceKind) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:providers-local-voice-uninstall')
        }
        if (kind !== 'tts' && kind !== 'stt') {
          return { success: false, error: '不支持的本地语音能力类型' }
        }
        try {
          const data = await localNeuralVoiceManager.uninstall(kind)
          return { success: true, data }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '卸载本地语音模型失败'
          }
        }
      }
    )

    // ==================== 全局快捷键 API ====================
    ipcMain.handle(
      'internal:register-global-shortcut',
      async (
        event,
        shortcut: string,
        target: string,
        autoCopy?: boolean,
        preScreenshotOptimization?: boolean
      ) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:register-global-shortcut')
        }
        return settingsAPI.registerGlobalShortcut(
          shortcut,
          target,
          autoCopy ?? false,
          preScreenshotOptimization ?? false
        )
      }
    )

    ipcMain.handle('internal:unregister-global-shortcut', async (event, shortcut: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:unregister-global-shortcut')
      }
      return settingsAPI.unregisterGlobalShortcut(shortcut)
    })

    ipcMain.handle('internal:start-hotkey-recording', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:start-hotkey-recording')
      }
      return settingsAPI.startHotkeyRecording(event.sender)
    })

    ipcMain.handle('internal:stop-hotkey-recording', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:stop-hotkey-recording')
      }
      return settingsAPI.stopHotkeyRecording()
    })

    ipcMain.handle('internal:get-current-shortcut', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-current-shortcut')
      }
      return settingsAPI.getCurrentShortcutValue()
    })

    ipcMain.handle('internal:update-shortcut', async (event, shortcut: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-shortcut')
      }
      return await settingsAPI.updateShortcut(shortcut)
    })

    ipcMain.handle(
      'internal:update-global-shortcut-config',
      async (
        event,
        shortcut: string,
        config: { autoCopy: boolean; preScreenshotOptimization: boolean }
      ) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-global-shortcut-config')
        }
        return await settingsAPI.updateGlobalShortcutConfig(shortcut, config)
      }
    )

    // ==================== 应用快捷键 API ====================
    ipcMain.handle(
      'internal:register-app-shortcut',
      async (event, shortcut: string, target: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:register-app-shortcut')
        }
        return settingsAPI.registerAppShortcut(shortcut, target)
      }
    )

    ipcMain.handle('internal:unregister-app-shortcut', async (event, shortcut: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:unregister-app-shortcut')
      }
      return settingsAPI.unregisterAppShortcut(shortcut)
    })

    // ==================== 系统设置 API ====================
    ipcMain.handle('internal:set-window-opacity', async (event, opacity: number) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:set-window-opacity')
      }
      return await windowAPI.setWindowOpacity(opacity)
    })

    ipcMain.handle('internal:set-window-default-height', async (event, height: number) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:set-window-default-height')
      }
      return await settingsAPI.setWindowDefaultHeight(height)
    })

    ipcMain.handle('internal:set-compact-main-window-header', async (event, enabled: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:set-compact-main-window-header')
      }
      return settingsAPI.setCompactMainWindowHeader(enabled)
    })

    ipcMain.handle('internal:select-avatar', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:select-avatar')
      }
      return await systemAPI.selectAvatar()
    })

    ipcMain.handle('internal:select-image-file', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:select-image-file')
      }
      return await systemAPI.selectImageFile()
    })

    ipcMain.handle('internal:select-search-wallpaper', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:select-search-wallpaper')
      }
      return await systemAPI.selectSearchWallpaper()
    })

    ipcMain.handle('internal:set-theme', async (event, theme: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:set-theme')
      }
      return await settingsAPI.setTheme(theme)
    })

    ipcMain.handle('internal:set-tray-icon-visible', async (event, visible: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:set-tray-icon-visible')
      }
      return await windowAPI.setTrayIconVisible(visible)
    })

    ipcMain.handle(
      'internal:set-window-material',
      async (event, material: 'mica' | 'acrylic' | 'none') => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:set-window-material')
        }
        return await windowAPI.setWindowMaterial(material)
      }
    )

    ipcMain.handle('internal:get-window-material', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-window-material')
      }
      return await windowAPI.getWindowMaterial()
    })

    ipcMain.handle('internal:set-launch-at-login', async (event, enabled: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:set-launch-at-login')
      }
      return await settingsAPI.setLaunchAtLogin(enabled)
    })

    ipcMain.handle('internal:get-launch-at-login', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-launch-at-login')
      }
      return await settingsAPI.getLaunchAtLogin()
    })

    // 设置代理配置
    ipcMain.handle(
      'internal:set-proxy-config',
      async (event, config: { enabled: boolean; url: string }) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:set-proxy-config')
        }
        return await settingsAPI.setProxyConfig(config)
      }
    )

    // 通知主渲染进程更新搜索框提示文字
    ipcMain.handle('internal:update-placeholder', async (event, placeholder: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-placeholder')
      }
      // 广播到主渲染进程
      this.mainWindow?.webContents.send('update-placeholder', placeholder)
      return { success: true }
    })

    // 通知主渲染进程更新头像
    ipcMain.handle('internal:update-avatar', async (event, avatar: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-avatar')
      }
      // 广播到主渲染进程
      this.mainWindow?.webContents.send('update-avatar', avatar)

      // 广播到超级面板窗口
      superPanelManager.broadcastToSuperPanel('update-avatar', avatar)

      return { success: true }
    })

    // 主搜索壁纸只属于宿主搜索视图，不向超级面板或分离窗口广播。
    ipcMain.handle(
      'internal:update-search-wallpaper',
      async (event, wallpaper: SearchWallpaperConfig | null) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-search-wallpaper')
        }

        // 在跨进程边界再次规范化，避免无效路径配置进入主渲染进程。
        const normalizedWallpaper = normalizeSearchWallpaperConfig(wallpaper)
        this.mainWindow?.webContents.send('update-search-wallpaper', normalizedWallpaper)
        return { success: true }
      }
    )

    // 通知主渲染进程更新自动粘贴配置
    ipcMain.handle('internal:update-auto-paste', async (event, autoPaste: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-auto-paste')
      }
      // 广播到主渲染进程
      this.mainWindow?.webContents.send('update-auto-paste', autoPaste)
      return { success: true }
    })

    // 通知主渲染进程更新自动清空配置
    ipcMain.handle('internal:update-auto-clear', async (event, autoClear: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-auto-clear')
      }
      // 广播到主渲染进程
      this.mainWindow?.webContents.send('update-auto-clear', autoClear)
      return { success: true }
    })

    // 更新自动返回搜索配置（直接通知主进程）
    ipcMain.handle(
      'internal:update-auto-back-to-search',
      async (event, autoBackToSearch: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-auto-back-to-search')
        }
        // 直接通知 windowManager 更新配置
        await windowAPI.updateAutoBackToSearch(autoBackToSearch)
        return { success: true }
      }
    )

    ipcMain.handle(
      'internal:update-hide-main-window-on-plugin-esc',
      async (event, enabled: boolean) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-hide-main-window-on-plugin-esc')
        }

        const hideMainWindowOnPluginEsc = enabled === true
        // 主渲染层处理顶部栏获得焦点时的 ESC，插件 WebContents 路径由主进程读取持久化配置。
        this.mainWindow?.webContents.send(
          'update-hide-main-window-on-plugin-esc',
          hideMainWindowOnPluginEsc
        )
        if (hideMainWindowOnPluginEsc) {
          // 直接隐藏后必须立即退出插件，保证下次呼出显示搜索页。
          await windowAPI.updateAutoBackToSearch('immediately')
        }
        return { success: true }
      }
    )

    // 更新窗口呼出位置策略（直接通知主进程）
    ipcMain.handle('internal:update-window-position-strategy', async (event, strategy: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-window-position-strategy')
      }
      await windowAPI.updateWindowPositionStrategy(strategy)
      return { success: true }
    })

    // 通知主渲染进程更新显示最近使用配置
    ipcMain.handle(
      'internal:update-show-recent-in-search',
      async (event, showRecentInSearch: boolean) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-show-recent-in-search')
        }
        // 广播到主渲染进程
        this.mainWindow?.webContents.send('update-show-recent-in-search', showRecentInSearch)
        return { success: true }
      }
    )

    // 通知主渲染进程更新匹配推荐配置
    ipcMain.handle(
      'internal:update-match-recommendation',
      async (event, showMatchRecommendation: boolean) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-match-recommendation')
        }
        this.mainWindow?.webContents.send('update-match-recommendation', showMatchRecommendation)
        return { success: true }
      }
    )

    // 通知主渲染进程更新最近使用行数
    ipcMain.handle('internal:update-recent-rows', async (event, rows: number) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-recent-rows')
      }
      // 广播到主渲染进程
      this.mainWindow?.webContents.send('update-recent-rows', rows)
      return { success: true }
    })

    // 通知主渲染进程更新固定栏行数
    ipcMain.handle('internal:update-pinned-rows', async (event, rows: number) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-pinned-rows')
      }
      // 广播到主渲染进程
      this.mainWindow?.webContents.send('update-pinned-rows', rows)
      return { success: true }
    })

    // 通知主渲染进程更新搜索框模式
    ipcMain.handle('internal:update-search-mode', async (event, mode: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-search-mode')
      }
      // 广播到主渲染进程
      this.mainWindow?.webContents.send('update-search-mode', mode)
      return { success: true }
    })

    // 通知主渲染进程更新 Tab 键目标指令
    ipcMain.handle('internal:update-tab-target', async (event, target: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-tab-target')
      }
      // 广播到主渲染进程
      this.mainWindow?.webContents.send('update-tab-target', target)
      return { success: true }
    })

    // 通知主渲染进程更新 Tab 键功能配置
    ipcMain.handle(
      'internal:update-tab-key-function',
      async (event, mode: 'navigate' | 'target-command') => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-tab-key-function')
        }
        // 广播到主渲染进程
        this.mainWindow?.webContents.send('update-tab-key-function', mode)
        return { success: true }
      }
    )

    // 通知主渲染进程更新空格打开指令配置
    ipcMain.handle('internal:update-space-open-command', async (event, enabled: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-space-open-command')
      }
      // 广播到主渲染进程
      this.mainWindow?.webContents.send('update-space-open-command', enabled)
      return { success: true }
    })

    // 通知主渲染进程更新本地应用搜索配置
    ipcMain.handle('internal:update-local-app-search', async (event, enabled: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-local-app-search')
      }
      // 更新 commandsAPI 中的配置
      commandsAPI.setLocalAppSearch(enabled)
      return { success: true }
    })

    // 通知主渲染进程更新主题色
    ipcMain.handle(
      'internal:update-primary-color',
      async (event, primaryColor: string, customColor?: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-primary-color')
        }
        const data = { primaryColor, customColor }
        // 广播到主渲染进程
        this.mainWindow?.webContents.send('update-primary-color', data)

        // 广播到所有分离窗口
        detachedWindowManager.broadcastToAllWindows('update-primary-color', data)

        // 通知插件主题信息变更
        windowManager.notifyThemeInfoChanged()

        return { success: true }
      }
    )

    // 通知主渲染进程更新亚克力透明度
    ipcMain.handle(
      'internal:update-acrylic-opacity',
      async (event, lightOpacity: number, darkOpacity: number) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-acrylic-opacity')
        }
        // 广播到主渲染进程
        this.mainWindow?.webContents.send('update-acrylic-opacity', { lightOpacity, darkOpacity })

        // 广播到所有分离窗口
        detachedWindowManager.broadcastToAllWindows('update-acrylic-opacity', {
          lightOpacity,
          darkOpacity
        })

        return { success: true }
      }
    )

    ipcMain.on('internal:get-platform', (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        event.returnValue = null
        return
      }
      event.returnValue = process.platform
    })

    // ==================== 应用更新 API ====================
    // 保留发送方权限检查，所有更新操作只交给自有 GitHub 更新器。
    /**
     * 为受信任的内置插件检查 CAI 自有预发布版本。
     * @param event 用于验证插件身份的 IPC 事件。
     * @returns 自有版本检查结果。
     * @throws 调用方不是内置插件时拒绝访问。
     */
    ipcMain.handle('internal:updater-check-update', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:updater-check-update')
      }
      return updater.checkUpdate()
    })

    /**
     * 在校验内置插件权限后下载并安装已检查的自有更新。
     * @param event 用于验证插件身份的 IPC 事件。
     * @param sourceID 旧调用方提供的下载源编号。
     * @returns 下载与安装启动结果。
     * @throws 调用方不是内置插件时拒绝访问。
     */
    ipcMain.handle('internal:updater-start-update', async (event, sourceID?: number) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:updater-start-update')
      }
      return updater.startUpdate(sourceID)
    })

    /**
     * 应用受信任插件请求的自动检查开关；私有分发返回实际关闭状态。
     * @param event 用于验证插件身份的 IPC 事件。
     * @param enabled 旧调用方请求的开关状态。
     * @returns 已应用的开关状态。
     * @throws 调用方不是内置插件时拒绝访问。
     */
    ipcMain.handle('internal:updater-set-auto-check', async (event, enabled: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:updater-set-auto-check')
      }
      // 私有分发不允许启用自动检查，响应必须与宿主实际执行的策略一致。
      const appliedEnabled = enabled && !GITHUB_RELEASES_PRIVATE
      updater.setAutoCheck(appliedEnabled)
      return { success: true, enabled: appliedEnabled }
    })

    /**
     * 应用受信任插件请求的预览更新通道开关；私有分发返回实际关闭状态。
     * @param event 用于验证插件身份的 IPC 事件。
     * @param enabled 是否接收预览通道更新。
     * @returns 已应用的预览通道状态。
     * @throws 调用方不是内置插件时拒绝访问。
     */
    ipcMain.handle('internal:updater-set-preview-channel', async (event, enabled: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:updater-set-preview-channel')
      }
      // 私有分发不允许启用预览通道联网更新，返回实际生效状态。
      const appliedEnabled = Boolean(enabled) && !GITHUB_RELEASES_PRIVATE
      updater.setPreviewChannel(appliedEnabled)
      return { success: true, enabled: appliedEnabled }
    })

    // ==================== 其他 API ====================
    ipcMain.handle('internal:reveal-in-finder', async (event, path: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:reveal-in-finder')
      }
      return await systemAPI.revealInFinder(path)
    })

    // 通知主渲染进程禁用指令列表已更改
    ipcMain.handle('internal:notify-disabled-commands-changed', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:notify-disabled-commands-changed')
      }
      this.mainWindow?.webContents.send('disabled-commands-changed')
      return { success: true }
    })

    // 固定指令到搜索窗口
    ipcMain.handle('internal:pin-app', async (event, app: any) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:pin-app')
      }
      return commandsAPI.pinApp(app)
    })

    // 取消固定指令
    ipcMain.handle(
      'internal:unpin-app',
      async (event, appPath: string, featureCode?: string, name?: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:unpin-app')
        }
        return commandsAPI.unpinApp(appPath, featureCode, name)
      }
    )

    // ==================== 超级面板 API ====================
    ipcMain.handle(
      'internal:update-super-panel-config',
      async (event, config: { enabled: boolean; mouseButton: string; longPressMs: number }) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-super-panel-config')
        }
        // 转发给 superPanelManager
        superPanelManager.updateConfig(config)
        return { success: true }
      }
    )

    ipcMain.handle(
      'internal:update-super-panel-blocked-apps',
      async (event, blockedApps: Array<{ app: string; bundleId?: string; label?: string }>) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-super-panel-blocked-apps')
        }
        superPanelManager.updateBlockedApps(blockedApps)
        return { success: true }
      }
    )

    ipcMain.handle(
      'internal:update-wakeup-blacklist',
      async (event, blacklist: Array<{ app: string; bundleId?: string; label?: string }>) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:update-wakeup-blacklist')
        }
        windowManager.updateWakeupBlacklist(blacklist)
        return { success: true }
      }
    )

    ipcMain.handle('internal:set-game-mode', async (event, v: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:set-game-mode')
      }
      dndManager.manualEnabled = v
      windowManager.refreshTrayMenu()
      return { success: true }
    })

    ipcMain.handle('internal:set-ignore-hotkeys-on-fullscreen', async (event, v: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:set-ignore-hotkeys-on-fullscreen')
      }
      dndManager.setIgnoreOnFullscreen(v)
      return { success: true }
    })

    ipcMain.handle('internal:get-current-window-info', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-current-window-info')
      }
      return clipboardManager.getCurrentWindow()
    })

    // ==================== 超级面板翻译 API ====================
    ipcMain.handle('internal:update-super-panel-translate', async (event, enabled: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:update-super-panel-translate')
      }
      translationManager.updateEnabled(enabled)
      return { success: true }
    })

    ipcMain.handle('internal:get-translation-status', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:get-translation-status')
      }
      return translationManager.getStatus()
    })

    // ==================== 图片分析 API ====================
    ipcMain.handle('internal:analyze-image', async (event, imagePath: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:analyze-image')
      }
      return await analyzeImage(imagePath)
    })

    // ==================== 调试日志 API ====================
    ipcMain.handle('internal:log-enable', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:log-enable')
      }
      logCollector.enable(event.sender)
      // 联动原生层日志：调试控制台开启后原生日志才写入临时目录
      NativeLogger.setEnabled(true)
      return { success: true }
    })

    ipcMain.handle('internal:log-disable', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:log-disable')
      }
      logCollector.disable(event.sender)
      // 联动原生层日志：调试控制台关闭后停止向临时目录写入
      NativeLogger.setEnabled(false)
      return { success: true }
    })

    ipcMain.handle('internal:log-get-buffer', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:log-get-buffer')
      }
      return logCollector.getBufferedLogs()
    })

    ipcMain.handle('internal:log-is-enabled', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:log-is-enabled')
      }
      return logCollector.isEnabled()
    })

    ipcMain.handle('internal:log-subscribe', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:log-subscribe')
      }
      logCollector.addSubscriber(event.sender)
      return { success: true }
    })

    // ==================== HTTP 服务 API ====================
    ipcMain.handle('internal:http-server-get-config', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:http-server-get-config')
      }
      try {
        const config = httpServer.getConfig()
        return { success: true, config }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '获取配置失败'
        }
      }
    })

    ipcMain.handle(
      'internal:http-server-save-config',
      async (event, config: { enabled: boolean; port: number; apiKey: string }) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:http-server-save-config')
        }
        try {
          const wasRunning = httpServer.isRunning()
          const savedConfig = await httpServer.saveConfig(config)

          if (savedConfig.enabled && !wasRunning) {
            httpServer.start()
          } else if (!savedConfig.enabled && wasRunning) {
            httpServer.stop()
          } else if (savedConfig.enabled && wasRunning) {
            httpServer.stop()
            httpServer.start()
          }

          return { success: true, config: savedConfig }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '保存配置失败'
          }
        }
      }
    )

    ipcMain.handle('internal:http-server-regenerate-key', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:http-server-regenerate-key')
      }
      try {
        const newKey = httpServer.generateApiKey()
        await httpServer.saveConfig({ apiKey: newKey })
        return { success: true, apiKey: newKey }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '重新生成密钥失败'
        }
      }
    })

    ipcMain.handle('internal:http-server-status', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:http-server-status')
      }
      return { success: true, running: httpServer.isRunning() }
    })

    // ==================== MCP 服务 API ====================
    ipcMain.handle('internal:mcp-server-get-config', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-server-get-config')
      }
      try {
        // 读取当前 MCP 服务配置；缺失 API Key 时会在 getConfig 内补齐。
        const config = mcpServer.getConfig()
        return { success: true, config }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '获取配置失败'
        }
      }
    })

    ipcMain.handle(
      'internal:mcp-server-save-config',
      async (event, config: Partial<McpServerConfig>) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:mcp-server-save-config')
        }
        try {
          const wasRunning = mcpServer.isRunning()
          const prevConfig = mcpServer.getConfig()
          const savedConfig = await mcpServer.saveConfig(config)
          const bindChanged =
            prevConfig.bindHost !== savedConfig.bindHost || prevConfig.port !== savedConfig.port

          // 配置变更后按运行状态决定启动、停止或重启服务。
          if (savedConfig.enabled && !wasRunning) {
            mcpServer.start()
          } else if (!savedConfig.enabled && wasRunning) {
            mcpServer.stop()
          } else if (savedConfig.enabled && wasRunning && bindChanged) {
            mcpServer.stop()
            mcpServer.start()
          }

          return { success: true, config: savedConfig }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '保存配置失败'
          }
        }
      }
    )

    ipcMain.handle('internal:mcp-server-regenerate-key', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-server-regenerate-key')
      }
      try {
        // 仅更新旧版兼容密钥，不直接改动启停状态。
        const newKey = mcpServer.generateApiKey()
        await mcpServer.saveConfig({ apiKey: newKey })
        return { success: true, apiKey: newKey }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '重新生成密钥失败'
        }
      }
    })

    // 查询 MCP 服务运行状态
    ipcMain.handle('internal:mcp-server-status', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-server-status')
      }
      return { success: true, running: mcpServer.isRunning() }
    })

    // 获取全部内置与已安装插件声明的 MCP 工具列表
    ipcMain.handle('internal:mcp-server-tools', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-server-tools')
      }
      return {
        success: true,
        data: mcpServer.listAllTools()
      }
    })

    // 切换 MCP 全局紧急熔断开关
    ipcMain.handle('internal:mcp-set-kill-switch', async (event, enabled: boolean) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-set-kill-switch')
      }
      try {
        const config = mcpServer.setKillSwitch(enabled === true)
        return { success: true, config }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '更新紧急熔断状态失败'
        }
      }
    })

    // 列出全部 MCP 客户端公开档案
    ipcMain.handle('internal:mcp-clients-list', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-clients-list')
      }
      return { success: true, data: mcpServer.listClients() }
    })

    // 创建 MCP 客户端并签发一次性明文 Token
    ipcMain.handle('internal:mcp-client-create', async (event, input: McpClientCreateInput) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-client-create')
      }
      try {
        const data = mcpServer.createClient(input)
        return { success: true, data }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '创建客户端失败'
        }
      }
    })

    // 更新指定 MCP 客户端配置
    ipcMain.handle(
      'internal:mcp-client-update',
      async (event, clientId: string, patch: McpClientUpdatePatch) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:mcp-client-update')
        }
        try {
          const client = mcpServer.updateClient(clientId, patch)
          if (!client) {
            return { success: false, error: '未找到指定客户端' }
          }
          return { success: true, data: client }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '更新客户端失败'
          }
        }
      }
    )

    // 轮换指定 MCP 客户端的 Bearer Token
    ipcMain.handle('internal:mcp-client-rotate-token', async (event, clientId: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-client-rotate-token')
      }
      try {
        const data = mcpServer.rotateClientToken(clientId)
        if (!data) {
          return { success: false, error: '未找到指定客户端' }
        }
        return { success: true, data }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '轮换密钥失败'
        }
      }
    })

    // 删除指定 MCP 客户端档案
    ipcMain.handle('internal:mcp-client-delete', async (event, clientId: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-client-delete')
      }
      const deleted = mcpServer.deleteClient(clientId)
      return deleted ? { success: true } : { success: false, error: '未找到指定客户端' }
    })

    // 读取 Data Guard 数据守卫配置
    ipcMain.handle('internal:mcp-data-guard-get', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-data-guard-get')
      }
      return { success: true, data: mcpServer.getDataGuardConfig() }
    })

    // 保存 Data Guard 数据守卫配置
    ipcMain.handle(
      'internal:mcp-data-guard-save',
      async (event, patch: Partial<McpDataGuardConfig>) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:mcp-data-guard-save')
        }
        try {
          const data = mcpServer.saveDataGuardConfig(patch)
          return { success: true, data }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '保存数据守卫配置失败'
          }
        }
      }
    )

    // 查询本机 MCP 调用审计日志
    ipcMain.handle(
      'internal:mcp-audit-list',
      async (event, options?: { limit?: number; clientId?: string }) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:mcp-audit-list')
        }
        return { success: true, data: mcpServer.listAuditLogs(options) }
      }
    )

    // 清空本机 MCP 调用审计日志
    ipcMain.handle('internal:mcp-audit-clear', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-audit-clear')
      }
      mcpServer.clearAuditLogs()
      return { success: true }
    })

    // 探测本机支持一键接入的 AI 客户端及配置状态
    ipcMain.handle('internal:mcp-onboarding-detect', async (event) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-onboarding-detect')
      }
      try {
        const data = await mcpOnboarding.detect()
        return { success: true, data }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '探测本机 Agent 失败'
        }
      }
    })

    // 生成指定客户端的 MCP 接入配置预览与原文件哈希
    ipcMain.handle(
      'internal:mcp-onboarding-preview',
      async (event, agentId: McpOnboardingAgentId, plainToken?: string) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:mcp-onboarding-preview')
        }
        try {
          const data = await mcpOnboarding.preview(agentId, plainToken)
          return { success: true, data }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '生成接入配置预览失败'
          }
        }
      }
    )

    // 校验原文件哈希后安全备份并写入目标客户端配置
    ipcMain.handle(
      'internal:mcp-onboarding-apply',
      async (
        event,
        agentId: McpOnboardingAgentId,
        plainToken: string,
        expectedHash: string | null
      ) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:mcp-onboarding-apply')
        }
        try {
          const data = await mcpOnboarding.apply(agentId, plainToken, expectedHash)
          return { success: true, data }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '写入配置失败'
          }
        }
      }
    )

    // 从备份快照回滚目标客户端配置
    ipcMain.handle(
      'internal:mcp-onboarding-rollback',
      async (event, agentId: McpOnboardingAgentId) => {
        if (!requireInternalPlugin(this.pluginManager, event)) {
          throw new PermissionDeniedError('internal:mcp-onboarding-rollback')
        }
        try {
          await mcpOnboarding.rollback(agentId)
          return { success: true }
        } catch (error: unknown) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '回滚配置失败'
          }
        }
      }
    )

    // 向本机 MCP 服务发起真实连通性探测
    ipcMain.handle('internal:mcp-onboarding-probe', async (event, plainToken: string) => {
      if (!requireInternalPlugin(this.pluginManager, event)) {
        throw new PermissionDeniedError('internal:mcp-onboarding-probe')
      }
      try {
        const data = await mcpOnboarding.probe(plainToken)
        return { success: true, data }
      } catch (error: unknown) {
        return {
          success: false,
          error: error instanceof Error ? error.message : '连通性探测失败'
        }
      }
    })
  }
}

export default new InternalPluginAPI()
