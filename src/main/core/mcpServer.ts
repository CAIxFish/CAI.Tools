import fsSync from 'fs'
import path from 'path'
import { app, BrowserWindow, dialog, powerMonitor } from 'electron'
import {
  AGENT_QUOTA_PROVIDERS,
  type AgentQuotaId,
  type AgentQuotaState
} from '../../shared/agentQuota'
import type {
  McpCompanionCueEvent,
  McpOnboardingAgentId,
  McpOnboardingAgentInfo,
  McpOnboardingPreview,
  McpOnboardingProbeResult
} from '../../shared/mcp/mcpTypes'
import pluginToolsAPI from '../api/plugin/tools'
import databaseAPI from '../api/shared/database'
import { manageAgentQuota } from './agentQuota/agentQuota'
import agentUpdates from './agentUpdates/agentUpdatesMonitor'
import { hybridFlowService } from './hybridFlow/hybridFlowService'
import lmdbInstance from './lmdb/lmdbInstance'
import {
  registerDatabaseBuiltinTools,
  registerMvpBuiltinTools,
  registerV2BuiltinTools
} from './mcp/builtinTools'
import { DbCredentialStore } from './mcp/db/dbCredentialStore'
import { DbSourceStore } from './mcp/db/dbSourceStore'
import { DbQueryExecutor } from './mcp/db/dbQueryExecutor'
import { DbSettingsService } from './mcp/db/dbSettingsService'
import type { McpDesktopWindowInfo, McpRegionCaptureOutput } from './mcp/builtinTools/desktopTools'
import { McpAgentOnboarding } from './mcp/mcpAgentOnboarding'
import { McpApprovalCoordinator } from './mcp/mcpApprovalCoordinator'
import { McpApprovalWindow } from './mcp/mcpApprovalWindow'
import { emitMcpCompanionCue, mcpCompanionEvents } from './mcp/mcpCompanionEvents'
import { McpHttpServer, type McpServerDependencies } from './mcp/mcpHttpServer'
import type { McpKeyValueStore } from './mcp/mcpStorageAdapter'
import { ScreenCapture, WindowManager } from './native'
import { isDevelopmentRuntime } from './runtimeMode'
import { handleLinuxScreenShot, screenWindow } from './screenCapture'
import translationManager from './translationManager'
import zbrowserManager from './zbrowser/zbrowserManager'

const ZBROWSER_MCP_NAMESPACE = 'cai-mcp'

export { mcpCompanionEvents }

/**
 * 基于主进程 LMDB databaseAPI 的默认键值存储适配器。
 */
const defaultDatabaseStore: McpKeyValueStore = {
  /**
   * 从 ZTOOLS 设备库读取文档。
   * @param key 不含 `ZTOOLS/` 前缀的文档键。
   * @returns 存储的数据或 null。
   */
  get<T = unknown>(key: string): T | null {
    return (databaseAPI.dbGet(key) as T | null) ?? null
  },

  /**
   * 写入文档到 ZTOOLS 设备库。
   * @param key 不含 `ZTOOLS/` 前缀的文档键。
   * @param value 待持久化数据。
   * @returns 无返回值。
   */
  put<T = unknown>(key: string, value: T): void {
    databaseAPI.dbPut(key, value)
  }
}

export { McpHttpServer as McpServer, type McpServerDependencies }

const dbStore: McpKeyValueStore = {
  get: defaultDatabaseStore.get,
  /**
   * 持久化数据库设置，写入失败交由调用方回滚。
   * @param key 设备存储键。
   * @param value 要保存的数据。
   * @returns 无返回值。
   * @throws 存储拒绝或写入失败时抛错。
   */
  put(key, value) {
    if (!databaseAPI.dbPut(key, value)?.ok) throw new Error('数据库设置写入失败')
  }
}
const dbCredentials = new DbCredentialStore(dbStore)
const dbSources = new DbSourceStore(dbStore, dbCredentials)
const dbExecutor = new DbQueryExecutor(dbSources, dbCredentials)
const server = new McpHttpServer({
  store: defaultDatabaseStore,
  pluginTools: pluginToolsAPI,
  getAppVersion: () => app.getVersion(),
  powerMonitor,
  /**
   * 停服和熔断时先撤销查询，再异步回收连接。
   * @returns 无返回值。
   */
  onStopProtectedTools: () => {
    void dbExecutor.close()
  },
  /**
   * 全局禁用或删除客户端时移除其数据库授权。
   * @param clientId 被吊销的客户端。
   * @returns 无返回值。
   */
  onClientRevoked: (clientId) => dbSources.revokeClientAcrossAllSources(clientId)
})
registerDatabaseBuiltinTools(server, dbSources, dbExecutor)
export const mcpDatabaseSettings = new DbSettingsService(
  dbSources,
  dbCredentials,
  dbExecutor,
  () => server.listClients(),
  () => server.getDataGuardConfig().maxTextResponseBytes
)

let approvalWindow: McpApprovalWindow | null = null
const approvalCoordinator = new McpApprovalCoordinator({
  presenter: {
    /**
     * 延迟创建非抢焦审批窗口并显示当前队列快照。
     * @param snapshot 当前审批队首与等待数。
     * @returns 无返回值。
     */
    show: (snapshot) => {
      if (!approvalWindow) {
        approvalWindow = new McpApprovalWindow((resolution) => {
          approvalCoordinator.resolve(resolution)
        })
      }
      approvalWindow.show(snapshot)
    },
    /**
     * 队列清空后隐藏审批浮窗。
     * @returns 无返回值。
     */
    hide: () => {
      approvalWindow?.hide()
    },
    /**
     * 销毁审批浮窗资源。
     * @returns 无返回值。
     */
    destroy: () => {
      approvalWindow?.destroy()
      approvalWindow = null
    }
  },
  onCompanionCue: (event: McpCompanionCueEvent) => {
    emitMcpCompanionCue(event)
  }
})

server.setApprovalHandler(
  (params) => approvalCoordinator.requestApproval(params),
  () => approvalCoordinator.cancelAll('denied')
)

app.once('will-quit', () => {
  void dbExecutor.close()
  approvalCoordinator.destroy()
})

/**
 * 解析开发态与打包态下的 `cai-mcp-bridge.mjs` 绝对路径。
 * 打包后 `resources/**` 会解包至 `app.asar.unpacked/resources/`，外部 Node 进程只能执行解包路径。
 * @returns bridge 脚本绝对路径。
 */
function resolveBridgeScriptPath(): string {
  if (isDevelopmentRuntime()) {
    return path.resolve(app.getAppPath(), 'resources', 'cai-mcp-bridge.mjs')
  }
  if (typeof process.resourcesPath === 'string') {
    const unpackedCandidate = path.join(
      process.resourcesPath,
      'app.asar.unpacked',
      'resources',
      'cai-mcp-bridge.mjs'
    )
    if (fsSync.existsSync(unpackedCandidate)) return unpackedCandidate
    const directCandidate = path.join(process.resourcesPath, 'cai-mcp-bridge.mjs')
    if (fsSync.existsSync(directCandidate)) return directCandidate
    return unpackedCandidate
  }
  return path.resolve(app.getAppPath(), 'resources', 'cai-mcp-bridge.mjs')
}

const onboardingService = new McpAgentOnboarding({
  bridgeScriptPath: resolveBridgeScriptPath(),
  detectInstalledAppIds: async () => {
    const snapshot = await agentUpdates.inspect()
    return snapshot.rows.filter((row) => row.installedVersion !== null).map((row) => row.id)
  }
})

/**
 * 解析本机回环 MCP 端点地址。
 * @returns 指向当前监听端口的 HTTP 端点 URL。
 */
function getLoopbackEndpoint(): string {
  return `http://127.0.0.1:${server.getListeningPort()}/mcp`
}

/**
 * 面向内置设置插件暴露的一键接入向导门面。
 */
export const mcpOnboarding = {
  /**
   * 扫描本机已安装的 AI 客户端及配置状态。
   * @returns 客户端列表。
   */
  detect: async (): Promise<McpOnboardingAgentInfo[]> => {
    return await onboardingService.detectAgents()
  },
  /**
   * 生成指定客户端的配置片段与合并差异预览。
   * @param agentId 目标客户端 ID。
   * @param plainToken 可选客户端 Bearer Token。
   * @returns 配置预览载荷。
   */
  preview: async (
    agentId: McpOnboardingAgentId,
    plainToken?: string
  ): Promise<McpOnboardingPreview> => {
    return await onboardingService.previewConfig(agentId, getLoopbackEndpoint(), plainToken)
  },
  /**
   * 校验哈希并安全备份后原子写入配置文件。
   * @param agentId 目标客户端 ID。
   * @param plainToken 客户端明文 Token。
   * @param expectedHash 预览期获取的文件哈希。
   * @returns 更新后的预览信息。
   */
  apply: async (
    agentId: McpOnboardingAgentId,
    plainToken: string,
    expectedHash: string | null
  ): Promise<McpOnboardingPreview> => {
    return await onboardingService.applyConfig(
      agentId,
      getLoopbackEndpoint(),
      plainToken,
      expectedHash
    )
  },
  /**
   * 从 `.cai-mcp.bak` 快照恢复目标配置文件。
   * @param agentId 目标客户端 ID。
   * @returns 回滚是否成功。
   */
  rollback: async (agentId: McpOnboardingAgentId): Promise<boolean> => {
    return await onboardingService.rollbackConfig(agentId)
  },
  /**
   * 使用客户端 Token 对本机 MCP 服务发起真实探测。
   * @param plainToken 客户端明文 Token。
   * @returns 探测结果。
   */
  probe: async (plainToken: string): Promise<McpOnboardingProbeResult> => {
    return await onboardingService.probeEndpoint(getLoopbackEndpoint(), plainToken)
  }
}

/**
 * 触发用户交互式区域截图并兼容 AbortSignal 提前取消。
 * @param signal 请求级取消信号。
 * @returns 截图结果与 PNG base64。
 */
async function captureRegionInteractive(signal?: AbortSignal): Promise<McpRegionCaptureOutput> {
  if (signal?.aborted) {
    return { success: false }
  }

  return await new Promise<McpRegionCaptureOutput>((resolve) => {
    let settled = false
    const finish = (output: McpRegionCaptureOutput): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      resolve(output)
    }
    const onAbort = (): void => {
      finish({ success: false })
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    if (process.platform === 'linux') {
      handleLinuxScreenShot((image) => {
        finish({ success: Boolean(image), base64: image || undefined })
      })
      return
    }

    ScreenCapture.start({ autoConfirm: true }, (result) => {
      if (result.success && result.base64) {
        finish({
          success: true,
          base64: result.base64,
          width: result.width,
          height: result.height,
          x: result.x,
          y: result.y
        })
        return
      }
      // 部分环境下原生回调不直接携带 base64，回退到 screenWindow 从剪贴板读出刚截取的图像。
      if (result.success) {
        screenWindow(
          (image, bounds) => {
            finish({
              success: Boolean(image),
              base64: image || undefined,
              width: bounds?.width ?? result.width,
              height: bounds?.height ?? result.height,
              x: bounds?.x ?? result.x,
              y: bounds?.y ?? result.y
            })
          },
          { autoConfirm: true }
        )
        return
      }
      finish({ success: false })
    })
  })
}

/**
 * 创建绑定到 CAI MCP 专用隔离 Session 的受控 ZBrowser 窗口。
 * @param options 窗口显示与尺寸配置。
 * @returns BrowserWindow 实例。
 */
function createMcpZBrowserWindow(options: {
  show: boolean
  width?: number
  height?: number
}): BrowserWindow {
  const sess = zbrowserManager.getOrCreateSession(ZBROWSER_MCP_NAMESPACE, 'CAI MCP')
  const win = new BrowserWindow({
    width: options.width ?? 1100,
    height: options.height ?? 760,
    show: options.show,
    webPreferences: {
      session: sess,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  return win
}

// 延迟加载 clipboardManager 与 pluginToastAPI，避免与 api/index 初始化产生循环依赖。
registerMvpBuiltinTools(server, {
  clipboard: {
    getHistory: async (page, pageSize) => {
      const { default: clipboardManager } = await import('../managers/clipboardManager')
      return await clipboardManager.getHistory(page, pageSize)
    },
    getItemById: async (id) => {
      const { default: clipboardManager } = await import('../managers/clipboardManager')
      return await clipboardManager.getItemById(id)
    },
    previewHistoryImage: async (id) => {
      const { default: clipboardManager } = await import('../managers/clipboardManager')
      return await clipboardManager.previewHistoryImage(id)
    },
    writeContent: (data) => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const clipboardManager = require('../managers/clipboardManager').default
      return clipboardManager.writeContent(data)
    },
    getDataGuardConfig: () => server.getDataGuardConfig()
  },
  desktop: {
    getActiveWindow: (): McpDesktopWindowInfo | null => {
      const active = WindowManager.getActiveWindow()
      if (!active) return null
      return {
        app: active.app,
        title: active.title,
        bundleId: active.bundleId,
        pid: active.pid,
        className: active.className
      }
    },
    getLastWindow: (): McpDesktopWindowInfo | null => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const clipboardManager = require('../managers/clipboardManager').default
      return clipboardManager.getCurrentWindow()
    },
    captureRegion: captureRegionInteractive,
    getDataGuardConfig: () => server.getDataGuardConfig()
  },
  flow: {
    readSavedFlowsDoc: () => lmdbInstance.get('PLUGIN/string-tools/string-flows-v1'),
    hybridFlow: {
      listPresets: () => hybridFlowService.listPresets(),
      runPreset: (params, signal) => hybridFlowService.run(params, signal)
    }
  },
  hub: {
    getTranslationStatus: () => translationManager.getStatus(),
    translateOffline: (text) => translationManager.translate(text),
    getAgentUpdatesSnapshot: () => agentUpdates.inspect(),
    getAgentQuotaStates: async () => {
      const entries = await Promise.all(
        (Object.keys(AGENT_QUOTA_PROVIDERS) as AgentQuotaId[]).map(async (id) => [
          id,
          await manageAgentQuota(id, 'inspect')
        ])
      )
      return Object.fromEntries(entries) as Record<AgentQuotaId, AgentQuotaState>
    },
    showToast: (title, message) => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pluginToastAPI = require('../api/plugin/toast').default
      pluginToastAPI.showToast({ message: `${title}：${message}`, type: 'info' })
    },
    emitCompanionNotify: (title, message) => {
      emitMcpCompanionCue({
        type: 'tool-notify',
        title,
        message
      })
    }
  }
})

// 注册 V2 进阶内置桌面工具（窗口激活、交互确认、ZBrowser、指令启动与受控粘贴）。
registerV2BuiltinTools(server, {
  activateWindow: (target) => {
    const id = process.platform === 'win32' ? target.pid : target.bundleId || target.appName
    if (!id) return false
    try {
      return WindowManager.activateWindow(id)
    } catch {
      return false
    }
  },
  askUserConfirm: async ({ title, message, options, signal }) => {
    if (signal?.aborted) {
      return { cancelled: true, selectedIndex: -1 }
    }
    const cancelId = options.length
    const result = await dialog.showMessageBox({
      type: 'question',
      title,
      message,
      buttons: [...options, '取消'],
      cancelId
    })
    if (result.response >= options.length || result.response < 0) {
      return { cancelled: true, selectedIndex: -1 }
    }
    return {
      cancelled: false,
      selectedIndex: result.response,
      selectedOption: options[result.response]
    }
  },
  fetchBrowserPageHtml: async (url, waitMs, signal) => {
    const win = createMcpZBrowserWindow({ show: false })
    const onAbort = (): void => {
      if (!win.isDestroyed()) win.destroy()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await win.loadURL(url)
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs))
      }
      const currentUrl = win.webContents.getURL()
      const title = win.getTitle()
      const html = (await win.webContents.executeJavaScript(
        'document.documentElement ? document.documentElement.outerHTML : ""'
      )) as string
      return { url: currentUrl, title, html }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (!win.isDestroyed()) win.destroy()
    }
  },
  openInteractiveBrowser: async (url, options) => {
    const win = createMcpZBrowserWindow({
      show: true,
      width: options?.width,
      height: options?.height
    })
    zbrowserManager.addIdleWindow(ZBROWSER_MCP_NAMESPACE, win.id)
    win.on('closed', () => {
      zbrowserManager.removeIdleWindow(ZBROWSER_MCP_NAMESPACE, win.id)
    })
    await win.loadURL(url)
    return {
      windowId: win.id,
      url: win.webContents.getURL(),
      title: win.getTitle()
    }
  },
  runBrowserSteps: async (windowId, steps, validateUrl) => {
    const win = BrowserWindow.fromId(windowId)
    if (!win || win.isDestroyed()) {
      throw new Error(`ZBrowser 窗口不存在或已关闭: ${windowId}`)
    }
    const currentUrl = win.webContents.getURL()
    const check = validateUrl(currentUrl)
    if (!check.allowed) {
      throw new Error(check.reason || '当前页面不在白名单内，拒绝执行步骤')
    }

    const results: unknown[] = []
    for (const step of steps) {
      if (step.action === 'wait') {
        await new Promise((r) => setTimeout(r, step.ms ?? 300))
        results.push({ action: 'wait', ms: step.ms ?? 300 })
        continue
      }
      if (step.action === 'click') {
        const clicked = await win.webContents.executeJavaScript(
          `(() => { const el = document.querySelector(${JSON.stringify(step.selector)}); if (!el) return false; el.click(); return true; })()`
        )
        results.push({ action: 'click', selector: step.selector, ok: Boolean(clicked) })
        continue
      }
      if (step.action === 'fill') {
        const filled = await win.webContents.executeJavaScript(
          `(() => { const el = document.querySelector(${JSON.stringify(step.selector)}); if (!el) return false; el.value = ${JSON.stringify(step.value ?? '')}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`
        )
        results.push({ action: 'fill', selector: step.selector, ok: Boolean(filled) })
        continue
      }
      if (step.action === 'extract_text') {
        const text = await win.webContents.executeJavaScript(
          `(() => { const el = document.querySelector(${JSON.stringify(step.selector)}); return el ? (el.innerText || el.textContent || '') : null; })()`
        )
        results.push({ action: 'extract_text', selector: step.selector, text })
      }
    }

    return { url: win.webContents.getURL(), results }
  },
  launchCommand: async ({ pluginName, featureCode, payload }) => {
    const plugins = databaseAPI.dbGet('plugins')
    if (!Array.isArray(plugins)) {
      return { success: false, error: '未读取到已安装插件列表' }
    }
    const matched = plugins.find(
      (item: { name?: string; path?: string }) => item?.name === pluginName
    ) as { name: string; path: string } | undefined
    if (!matched?.path) {
      return { success: false, error: `未找到已安装插件: ${pluginName}` }
    }
    const res = await server.launchPluginCommand({
      path: matched.path,
      type: 'plugin',
      name: matched.name,
      featureCode,
      ...(payload !== undefined
        ? {
            cmdType: 'over',
            param: { type: 'over', code: featureCode || '', payload }
          }
        : {})
    })
    return {
      success: res?.success !== false,
      error: typeof res?.error === 'string' ? res.error : undefined
    }
  },
  pasteToActiveWindow: async (text) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const clipboardManager = require('../managers/clipboardManager').default
    clipboardManager.temporaryCancelWatch()
    const written = clipboardManager.writeContent({ type: 'text', content: text })
    if (!written) return false
    return WindowManager.simulatePaste()
  },
  getActiveWindow: () => {
    const active = WindowManager.getActiveWindow()
    if (!active) return null
    return {
      app: active.app,
      title: active.title,
      bundleId: active.bundleId,
      pid: active.pid
    }
  },
  getDataGuardConfig: () => server.getDataGuardConfig(),
  getClientDomainAllowlist: (clientId) => server.getClientDomainAllowlist(clientId)
})

export default server
