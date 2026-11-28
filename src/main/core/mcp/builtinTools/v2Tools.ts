import TurndownService from 'turndown'
import type { McpDataGuardConfig } from '../../../../shared/mcp/mcpTypes'
import { isPrivacyApp, validateBrowserUrl } from '../mcpDataGuard'
import type { BuiltinMcpToolDefinition } from '../mcpToolRegistry'

const DEFAULT_FETCH_WAIT_MS = 1200
const MAX_FETCH_WAIT_MS = 10_000
const DEFAULT_MARKDOWN_CHARS = 16384
const MAX_MARKDOWN_CHARS = 32768
const MAX_BROWSER_STEPS = 10

/**
 * ZBrowser 受限结构化动作步骤（禁止任意代码注入）。
 */
export interface McpBrowserStep {
  action: 'click' | 'fill' | 'wait' | 'extract_text'
  selector?: string
  value?: string
  ms?: number
}

/**
 * V2 进阶内置桌面工具所需的宿主能力适配器。
 */
export interface McpV2ToolsAdapter {
  activateWindow(target: { pid?: number; bundleId?: string; appName?: string }): boolean
  askUserConfirm(params: {
    title: string
    message: string
    options: string[]
    signal?: AbortSignal
  }): Promise<{ cancelled: boolean; selectedIndex: number; selectedOption?: string }>
  fetchBrowserPageHtml(
    url: string,
    waitMs: number,
    signal?: AbortSignal
  ): Promise<{ url: string; title: string; html: string }>
  openInteractiveBrowser(
    url: string,
    options?: { width?: number; height?: number }
  ): Promise<{ windowId: number; url: string; title: string }>
  runBrowserSteps(
    windowId: number,
    steps: McpBrowserStep[],
    validateUrl: (url: string) => { allowed: boolean; reason?: string }
  ): Promise<{ url: string; results: unknown[] }>
  launchCommand(params: {
    pluginName: string
    featureCode?: string
    payload?: string
  }): Promise<{ success: boolean; error?: string }>
  pasteToActiveWindow(text: string): Promise<boolean>
  getActiveWindow(): { app?: string; title?: string; bundleId?: string; pid?: number } | null
  getDataGuardConfig(): McpDataGuardConfig
  getClientDomainAllowlist(clientId: string): string[]
}

/**
 * 合并客户端级与全局 Data Guard 级浏览器域名白名单。
 * @param adapter V2 工具适配器。
 * @param clientId 调用客户端 ID。
 * @returns 去重小写后的白名单数组。
 */
function resolveMergedDomainAllowlist(adapter: McpV2ToolsAdapter, clientId: string): string[] {
  const globalList = adapter.getDataGuardConfig().browserDomainAllowlist || []
  const clientList = adapter.getClientDomainAllowlist(clientId) || []
  return [
    ...new Set([...globalList, ...clientList].map((d) => d.trim().toLowerCase()).filter(Boolean))
  ]
}

/**
 * 构建 7 个 V2 进阶内置 MCP 工具定义（含窗口唤醒、用户确认、ZBrowser 与受控写回）。
 * @param adapter V2 工具域宿主适配器。
 * @returns 内置工具定义数组。
 */
export function createV2BuiltinTools(adapter: McpV2ToolsAdapter): BuiltinMcpToolDefinition[] {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced'
  })

  return [
    {
      name: 'cai_desktop_activate_window',
      description: '按进程 PID、Bundle ID 或应用名唤醒并前置目标桌面窗口（不附带任何键鼠操作）。',
      riskLevel: 'R2',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pid: { type: 'integer', minimum: 1 },
          bundleId: { type: 'string', minLength: 1, maxLength: 160 },
          appName: { type: 'string', minLength: 1, maxLength: 160 }
        }
      },
      handler: async (args) => {
        const pid =
          typeof args.pid === 'number' && Number.isInteger(args.pid) ? args.pid : undefined
        const bundleId = typeof args.bundleId === 'string' ? args.bundleId.trim() : undefined
        const appName = typeof args.appName === 'string' ? args.appName.trim() : undefined

        if (!pid && !bundleId && !appName) {
          return {
            content: [{ type: 'text', text: '必须至少提供 pid、bundleId 或 appName 之一' }],
            isError: true
          }
        }

        const activated = adapter.activateWindow({ pid, bundleId, appName })
        if (!activated) {
          return {
            content: [{ type: 'text', text: '未能唤醒目标窗口，请确认应用正在运行' }],
            isError: true
          }
        }
        return { activated: true, pid, bundleId, appName }
      }
    },
    {
      name: 'cai_user_ask_confirm',
      description: '在桌面端弹出带选项的交互确认框，等待用户选择后将结果回传给无头 Agent。',
      riskLevel: 'R2',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'message'],
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 80 },
          message: { type: 'string', minLength: 1, maxLength: 500 },
          options: {
            type: 'array',
            minItems: 2,
            maxItems: 5,
            items: { type: 'string', minLength: 1, maxLength: 60 }
          }
        }
      },
      handler: async (args, context) => {
        const title = typeof args.title === 'string' ? args.title.trim() : ''
        const message = typeof args.message === 'string' ? args.message.trim() : ''
        if (!title || !message) {
          return { content: [{ type: 'text', text: '确认框标题与正文不能为空' }], isError: true }
        }

        const rawOptions = Array.isArray(args.options)
          ? args.options
              .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
              .map((o) => o.trim())
          : []
        const options = rawOptions.length >= 2 ? rawOptions.slice(0, 5) : ['确认', '取消']

        return await adapter.askUserConfirm({
          title,
          message,
          options,
          signal: context.signal
        })
      }
    },
    {
      name: 'cai_browser_fetch_markdown',
      description:
        '通过受控隔离 ZBrowser 会话打开白名单域名页面并转换为 Markdown 返回（防 SSRF）。',
      riskLevel: 'R2',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['url'],
        properties: {
          url: { type: 'string', minLength: 8, maxLength: 2048 },
          waitMs: { type: 'integer', minimum: 0, maximum: MAX_FETCH_WAIT_MS, default: 1200 },
          maxChars: { type: 'integer', minimum: 200, maximum: MAX_MARKDOWN_CHARS, default: 16384 }
        }
      },
      handler: async (args, context) => {
        const url = typeof args.url === 'string' ? args.url.trim() : ''
        const allowlist = resolveMergedDomainAllowlist(adapter, context.clientId)
        const check = validateBrowserUrl(url, allowlist)
        if (!check.allowed) {
          return {
            content: [{ type: 'text', text: check.reason || 'URL 未通过浏览器安全校验' }],
            isError: true
          }
        }

        const waitMs =
          typeof args.waitMs === 'number' && Number.isFinite(args.waitMs)
            ? Math.min(MAX_FETCH_WAIT_MS, Math.max(0, Math.trunc(args.waitMs)))
            : DEFAULT_FETCH_WAIT_MS
        const maxChars =
          typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)
            ? Math.min(MAX_MARKDOWN_CHARS, Math.max(200, Math.trunc(args.maxChars)))
            : DEFAULT_MARKDOWN_CHARS

        const page = await adapter.fetchBrowserPageHtml(url, waitMs, context.signal)
        // 页面加载完成后再次核对最终 URL（防止白名单域名 302 重定向到内网地址）。
        const finalCheck = validateBrowserUrl(page.url, allowlist)
        if (!finalCheck.allowed) {
          return {
            content: [{ type: 'text', text: `重定向目标被拦截: ${finalCheck.reason}` }],
            isError: true
          }
        }

        const markdownFull = turndown.turndown(page.html || '').trim()
        const truncated = markdownFull.length > maxChars
        const markdown = truncated
          ? `${markdownFull.slice(0, maxChars)}\n...[TRUNCATED]`
          : markdownFull

        return {
          url: page.url,
          title: page.title,
          markdown,
          truncated
        }
      }
    },
    {
      name: 'cai_browser_open_interactive',
      description: '打开可见的 ZBrowser 隔离浏览器窗口供用户手动登录或核验，返回会话 windowId。',
      riskLevel: 'R2',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['url'],
        properties: {
          url: { type: 'string', minLength: 8, maxLength: 2048 },
          width: { type: 'integer', minimum: 400, maximum: 2560 },
          height: { type: 'integer', minimum: 300, maximum: 1600 }
        }
      },
      handler: async (args, context) => {
        const url = typeof args.url === 'string' ? args.url.trim() : ''
        const allowlist = resolveMergedDomainAllowlist(adapter, context.clientId)
        const check = validateBrowserUrl(url, allowlist)
        if (!check.allowed) {
          return {
            content: [{ type: 'text', text: check.reason || 'URL 未通过浏览器安全校验' }],
            isError: true
          }
        }

        const width = typeof args.width === 'number' ? Math.trunc(args.width) : undefined
        const height = typeof args.height === 'number' ? Math.trunc(args.height) : undefined
        return await adapter.openInteractiveBrowser(url, { width, height })
      }
    },
    {
      name: 'cai_browser_run_steps',
      description:
        '在已授权的 ZBrowser 窗口内执行结构化步骤（click / fill / wait / extract_text），严禁注入任意脚本。',
      riskLevel: 'R3',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['windowId', 'steps'],
        properties: {
          windowId: { type: 'integer', minimum: 1 },
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BROWSER_STEPS,
            items: {
              type: 'object',
              required: ['action'],
              additionalProperties: false,
              properties: {
                action: { type: 'string', enum: ['click', 'fill', 'wait', 'extract_text'] },
                selector: { type: 'string', maxLength: 300 },
                value: { type: 'string', maxLength: 2000 },
                ms: { type: 'integer', minimum: 50, maximum: 10_000 }
              }
            }
          }
        }
      },
      handler: async (args, context) => {
        const windowId = typeof args.windowId === 'number' ? Math.trunc(args.windowId) : 0
        if (windowId <= 0) {
          return { content: [{ type: 'text', text: '无效的 windowId' }], isError: true }
        }

        const rawSteps = Array.isArray(args.steps) ? args.steps : []
        const validSteps: McpBrowserStep[] = []
        for (const item of rawSteps) {
          if (!item || typeof item !== 'object') continue
          const step = item as McpBrowserStep
          if (!['click', 'fill', 'wait', 'extract_text'].includes(step.action)) {
            return {
              content: [{ type: 'text', text: `不支持的浏览器动作: ${String(step.action)}` }],
              isError: true
            }
          }
          if (step.action !== 'wait' && (!step.selector || typeof step.selector !== 'string')) {
            return {
              content: [{ type: 'text', text: `动作 ${step.action} 缺少 selector` }],
              isError: true
            }
          }
          validSteps.push(step)
        }

        if (validSteps.length === 0 || validSteps.length > MAX_BROWSER_STEPS) {
          return {
            content: [{ type: 'text', text: `步骤数必须在 1-${MAX_BROWSER_STEPS} 之间` }],
            isError: true
          }
        }

        const allowlist = resolveMergedDomainAllowlist(adapter, context.clientId)
        try {
          return await adapter.runBrowserSteps(windowId, validSteps, (currentUrl) =>
            validateBrowserUrl(currentUrl, allowlist)
          )
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: error instanceof Error ? error.message : '浏览器步骤执行失败'
              }
            ],
            isError: true
          }
        }
      }
    },
    {
      name: 'cai_command_launch',
      description: '启动本机已安装的指定 CAI 插件或功能指令（强制单次审批）。',
      riskLevel: 'R3',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pluginName'],
        properties: {
          pluginName: { type: 'string', minLength: 1, maxLength: 120 },
          featureCode: { type: 'string', minLength: 1, maxLength: 120 },
          payload: { type: 'string', maxLength: 8192 }
        }
      },
      handler: async (args) => {
        const pluginName = typeof args.pluginName === 'string' ? args.pluginName.trim() : ''
        if (!pluginName) {
          return { content: [{ type: 'text', text: 'pluginName 不能为空' }], isError: true }
        }
        const featureCode =
          typeof args.featureCode === 'string' && args.featureCode.trim()
            ? args.featureCode.trim()
            : undefined
        const payload = typeof args.payload === 'string' ? args.payload : undefined

        const result = await adapter.launchCommand({ pluginName, featureCode, payload })
        if (!result.success) {
          return {
            content: [{ type: 'text', text: result.error || `启动插件 ${pluginName} 失败` }],
            isError: true
          }
        }
        return { launched: true, pluginName, featureCode }
      }
    },
    {
      name: 'cai_input_paste_to_active',
      description: '将文本写入剪贴板并向预期前台窗口执行一次粘贴（强制匹配目标应用且每次审批）。',
      riskLevel: 'R3',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'expectedApp'],
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 65536 },
          expectedApp: {
            type: 'string',
            minLength: 1,
            maxLength: 120,
            description: '预期的当前前台应用名，用于防止粘贴到错误窗口'
          }
        }
      },
      handler: async (args) => {
        const text = typeof args.text === 'string' ? args.text : ''
        const expectedApp = typeof args.expectedApp === 'string' ? args.expectedApp.trim() : ''
        if (!text || !expectedApp) {
          return {
            content: [{ type: 'text', text: 'text 与 expectedApp 均不能为空' }],
            isError: true
          }
        }

        const active = adapter.getActiveWindow()
        const guard = adapter.getDataGuardConfig()
        if (active && isPrivacyApp(active.app, active.bundleId, guard)) {
          return {
            content: [{ type: 'text', text: '当前前台窗口属于隐私应用黑名单，禁止自动粘贴' }],
            isError: true
          }
        }

        const activeName = (active?.app || '').toLowerCase()
        if (!activeName || !activeName.includes(expectedApp.toLowerCase())) {
          return {
            content: [
              {
                type: 'text',
                text: `前台窗口与预期不符（当前: ${active?.app || '未知'}，预期: ${expectedApp}），已拒绝粘贴`
              }
            ],
            isError: true
          }
        }

        const ok = await adapter.pasteToActiveWindow(text)
        if (!ok) {
          return {
            content: [{ type: 'text', text: '写入或模拟粘贴失败' }],
            isError: true
          }
        }
        return { pasted: true, targetApp: active?.app, length: text.length }
      }
    }
  ]
}
