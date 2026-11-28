import type { McpDataGuardConfig } from '../../../../shared/mcp/mcpTypes'
import { isPrivacyApp } from '../mcpDataGuard'
import type { BuiltinMcpToolDefinition } from '../mcpToolRegistry'

/**
 * 桌面活动窗口上下文信息（复用 Native WindowManager / ClipboardManager 字段）。
 */
export interface McpDesktopWindowInfo {
  app?: string
  title?: string
  bundleId?: string
  pid?: number
  path?: string
  url?: string
  kind?: string
  platform?: string
  className?: string
}

/**
 * 交互式区域截图返回值。
 */
export interface McpRegionCaptureOutput {
  success: boolean
  base64?: string
  width?: number
  height?: number
  x?: number
  y?: number
}

/**
 * 桌面上下文与区域截图工具所需宿主适配器。
 */
export interface McpDesktopAdapter {
  getActiveWindow(): McpDesktopWindowInfo | null
  getLastWindow(): McpDesktopWindowInfo | null
  captureRegion(signal?: AbortSignal): Promise<McpRegionCaptureOutput>
  getDataGuardConfig(): McpDataGuardConfig
}

/**
 * 构建桌面上下文与区域截图域 2 个 MVP 内置 MCP 工具定义。
 * @param adapter 桌面感知与截图适配器。
 * @returns 内置工具定义数组。
 */
export function createDesktopBuiltinTools(adapter: McpDesktopAdapter): BuiltinMcpToolDefinition[] {
  return [
    {
      name: 'cai_desktop_active_context',
      description:
        '获取当前（或切入代理前最近一个）桌面活动窗口的应用名、窗口标题及文件管理器当前目录路径。',
      riskLevel: 'R1',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          preferLastNonAgentWindow: { type: 'boolean', default: true }
        }
      },
      handler: async (args) => {
        const preferLast = args.preferLastNonAgentWindow !== false
        const target = preferLast
          ? (adapter.getLastWindow() ?? adapter.getActiveWindow())
          : (adapter.getActiveWindow() ?? adapter.getLastWindow())

        if (!target) {
          return { available: false, message: '暂未检测到活动桌面窗口' }
        }

        const guard = adapter.getDataGuardConfig()
        if (isPrivacyApp(target.app, target.bundleId, guard)) {
          return {
            available: true,
            masked: true,
            reason: '当前活动窗口属于隐私应用黑名单'
          }
        }

        return {
          available: true,
          masked: false,
          app: target.app,
          title: target.title,
          bundleId: target.bundleId,
          pid: target.pid,
          path: target.path,
          url: target.url,
          kind: target.kind,
          platform: target.platform,
          className: target.className
        }
      }
    },
    {
      name: 'cai_desktop_capture_region',
      description: '在桌面上唤起区域截图框，由用户手动框选确认后返回 PNG 图片内容。',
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
        properties: {
          reason: {
            type: 'string',
            maxLength: 160,
            description: '向用户说明此次截图用途的简短提示'
          }
        }
      },
      handler: async (args, context) => {
        const capture = await adapter.captureRegion(context.signal)
        if (!capture.success || !capture.base64) {
          return {
            content: [{ type: 'text', text: '用户取消了区域截图或截图未返回图像' }],
            isError: true
          }
        }

        const cleanBase64 = capture.base64.startsWith('data:image/png;base64,')
          ? capture.base64.slice('data:image/png;base64,'.length)
          : capture.base64

        return {
          content: [
            { type: 'image', mimeType: 'image/png', data: cleanBase64 },
            {
              type: 'text',
              text: JSON.stringify({
                width: capture.width,
                height: capture.height,
                x: capture.x,
                y: capture.y,
                reason: typeof args.reason === 'string' ? args.reason : undefined
              })
            }
          ]
        }
      }
    }
  ]
}
