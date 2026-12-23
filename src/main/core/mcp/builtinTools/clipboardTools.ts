import type { McpDataGuardConfig } from '../../../../shared/mcp/mcpTypes'
import { isPrivacyApp } from '../mcpDataGuard'
import type { BuiltinMcpToolDefinition } from '../mcpToolRegistry'

/**
 * 剪贴板历史条目公开视图（供内置 MCP 工具消费）。
 */
export interface McpClipboardRecord {
  id: string
  type: 'text' | 'image' | 'file'
  timestamp: number
  appName?: string
  bundleId?: string
  content?: string
  files?: Array<{ path: string; name: string; isDirectory: boolean; exists?: boolean }>
  resolution?: string
  preview?: string
  favorite?: boolean
  private?: boolean
}

/**
 * 剪贴板工具域所需的宿主适配器契约。
 */
export interface McpClipboardAdapter {
  getHistory(page: number, pageSize: number): Promise<{ items: McpClipboardRecord[] }>
  getItemById(id: string): Promise<McpClipboardRecord | null>
  previewHistoryImage(id: string): Promise<string>
  writeContent(data: { type: 'text' | 'file'; content: string | string[] }): boolean
  getDataGuardConfig(): McpDataGuardConfig
  now?: () => number
}

const DEFAULT_LATEST_MAX_CHARS = 8192
const MAX_TEXT_CHARS = 32768
const DEFAULT_SEARCH_HOURS = 24
const DEFAULT_SEARCH_LIMIT = 10
const PREVIEW_MAX_CHARS = 160

/**
 * 判断剪贴板记录是否受隐私标记或隐私应用黑名单保护。
 * @param item 剪贴板历史记录。
 * @param config Data Guard 配置。
 * @returns 受保护（不可对 MCP 暴露）返回 true。
 */
function isProtectedClipboardItem(item: McpClipboardRecord, config: McpDataGuardConfig): boolean {
  return item.private === true || isPrivacyApp(item.appName, item.bundleId, config)
}

/**
 * 从 PNG Data URL 中剥离头部并提取纯 base64 字符串。
 * @param dataUrl 完整 Data URL。
 * @returns 纯 base64 字符串。
 */
function extractPngBase64(dataUrl: string): string {
  const prefix = 'data:image/png;base64,'
  return dataUrl.startsWith(prefix) ? dataUrl.slice(prefix.length) : dataUrl
}

/**
 * 按上限裁剪文本，并附带截断提示。
 * @param text 原始文本。
 * @param maxChars 最大字符数。
 * @returns 裁剪后文本。
 */
function capChars(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  return { text: `${text.slice(0, maxChars)}\n...[TRUNCATED]`, truncated: true }
}

/**
 * 构建剪贴板域 4 个 MVP 内置 MCP 工具定义。
 * @param adapter 剪贴板宿主能力适配器。
 * @returns 内置工具定义数组。
 */
export function createClipboardBuiltinTools(
  adapter: McpClipboardAdapter
): BuiltinMcpToolDefinition[] {
  const getNow = adapter.now ?? (() => Date.now())

  return [
    {
      name: 'cai_clipboard_get_latest',
      description: '读取当前系统剪贴板最新一条非隐私记录（文本、文件列表或图片摘要）。',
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
          maxTextChars: { type: 'integer', minimum: 100, maximum: MAX_TEXT_CHARS, default: 8192 },
          includeImageData: { type: 'boolean', default: false }
        }
      },
      handler: async (args) => {
        const guard = adapter.getDataGuardConfig()
        const maxTextChars =
          typeof args.maxTextChars === 'number' && Number.isFinite(args.maxTextChars)
            ? Math.min(MAX_TEXT_CHARS, Math.max(100, Math.trunc(args.maxTextChars)))
            : DEFAULT_LATEST_MAX_CHARS
        const includeImageData = args.includeImageData === true

        const history = await adapter.getHistory(1, 30)
        const latest = history.items.find(
          (item) =>
            !isProtectedClipboardItem(item, guard) &&
            (item.favorite !== true || guard.allowFavoriteClipboardSearch)
        )

        if (!latest) {
          return { empty: true, message: '暂无可读取的非隐私剪贴板记录' }
        }

        if (latest.type === 'text') {
          const capped = capChars(latest.content || '', maxTextChars)
          return {
            id: latest.id,
            type: latest.type,
            timestamp: latest.timestamp,
            appName: latest.appName,
            text: capped.text,
            truncated: capped.truncated
          }
        }

        if (latest.type === 'file') {
          return {
            id: latest.id,
            type: latest.type,
            timestamp: latest.timestamp,
            appName: latest.appName,
            files: latest.files || []
          }
        }

        const meta = {
          id: latest.id,
          type: latest.type,
          timestamp: latest.timestamp,
          appName: latest.appName,
          resolution: latest.resolution,
          preview: latest.preview
        }

        if (includeImageData) {
          const dataUrl = await adapter.previewHistoryImage(latest.id)
          return {
            content: [
              { type: 'image', mimeType: 'image/png', data: extractPngBase64(dataUrl) },
              { type: 'text', text: JSON.stringify(meta) }
            ]
          }
        }

        return meta
      }
    },
    {
      name: 'cai_clipboard_search',
      description: '按关键词、类型与时间范围检索本地剪贴板历史，仅返回摘要与记录 ID。',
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
          query: { type: 'string', maxLength: 200 },
          type: { type: 'string', enum: ['all', 'text', 'image', 'file'], default: 'all' },
          sinceHours: { type: 'integer', minimum: 1, maximum: 168, default: 24 },
          limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
          includeFavorites: { type: 'boolean', default: false }
        }
      },
      handler: async (args) => {
        const guard = adapter.getDataGuardConfig()
        const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
        const typeFilter =
          typeof args.type === 'string' && ['all', 'text', 'image', 'file'].includes(args.type)
            ? args.type
            : 'all'
        const sinceHours =
          typeof args.sinceHours === 'number' && Number.isFinite(args.sinceHours)
            ? Math.min(168, Math.max(1, Math.trunc(args.sinceHours)))
            : DEFAULT_SEARCH_HOURS
        const limit =
          typeof args.limit === 'number' && Number.isFinite(args.limit)
            ? Math.min(20, Math.max(1, Math.trunc(args.limit)))
            : DEFAULT_SEARCH_LIMIT
        const includeFavorites =
          args.includeFavorites === true && guard.allowFavoriteClipboardSearch

        const cutoff = getNow() - sinceHours * 60 * 60 * 1000
        const history = await adapter.getHistory(1, 500)

        const matched = history.items.filter((item) => {
          if (isProtectedClipboardItem(item, guard)) return false
          if (item.favorite === true && !includeFavorites) return false
          if (item.timestamp < cutoff) return false
          if (typeFilter !== 'all' && item.type !== typeFilter) return false
          if (!query) return true

          const textHaystack =
            `${item.content || ''} ${item.preview || ''} ${item.appName || ''}`.toLowerCase()
          const fileHaystack = (item.files || [])
            .map((f) => `${f.name} ${f.path}`)
            .join(' ')
            .toLowerCase()
          return textHaystack.includes(query) || fileHaystack.includes(query)
        })

        return {
          total: matched.length,
          items: matched.slice(0, limit).map((item) => ({
            id: item.id,
            type: item.type,
            timestamp: item.timestamp,
            appName: item.appName,
            favorite: item.favorite === true,
            preview: (item.preview || item.content || '').slice(0, PREVIEW_MAX_CHARS)
          }))
        }
      }
    },
    {
      name: 'cai_clipboard_get_item',
      description: '根据记录 ID 读取单条剪贴板历史的完整文本、文件路径或图片内容。',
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
        required: ['id'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 128 },
          maxTextChars: { type: 'integer', minimum: 100, maximum: MAX_TEXT_CHARS, default: 16384 }
        }
      },
      handler: async (args) => {
        const id = typeof args.id === 'string' ? args.id.trim() : ''
        if (!id) {
          return { content: [{ type: 'text', text: '缺少剪贴板记录 id' }], isError: true }
        }

        const guard = adapter.getDataGuardConfig()
        const item = await adapter.getItemById(id)
        if (!item) {
          return { content: [{ type: 'text', text: `未找到剪贴板记录: ${id}` }], isError: true }
        }
        if (isProtectedClipboardItem(item, guard)) {
          return {
            content: [{ type: 'text', text: '该剪贴板记录受隐私保护规则限制，禁止读取' }],
            isError: true
          }
        }
        if (item.favorite === true && !guard.allowFavoriteClipboardSearch) {
          return {
            content: [{ type: 'text', text: '当前 Data Guard 禁止外部读取收藏夹剪贴板' }],
            isError: true
          }
        }

        if (item.type === 'text') {
          const maxTextChars =
            typeof args.maxTextChars === 'number' && Number.isFinite(args.maxTextChars)
              ? Math.min(MAX_TEXT_CHARS, Math.max(100, Math.trunc(args.maxTextChars)))
              : 16384
          const capped = capChars(item.content || '', maxTextChars)
          return {
            id: item.id,
            type: item.type,
            timestamp: item.timestamp,
            appName: item.appName,
            text: capped.text,
            truncated: capped.truncated
          }
        }

        if (item.type === 'file') {
          return {
            id: item.id,
            type: item.type,
            timestamp: item.timestamp,
            appName: item.appName,
            files: item.files || []
          }
        }

        const dataUrl = await adapter.previewHistoryImage(item.id)
        return {
          content: [
            { type: 'image', mimeType: 'image/png', data: extractPngBase64(dataUrl) },
            {
              type: 'text',
              text: JSON.stringify({
                id: item.id,
                type: item.type,
                timestamp: item.timestamp,
                appName: item.appName,
                resolution: item.resolution
              })
            }
          ]
        }
      }
    },
    {
      name: 'cai_clipboard_write',
      description: '将文本或本地文件路径写入系统剪贴板（仅写入，不自动模拟粘贴）。',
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
        required: ['type'],
        properties: {
          type: { type: 'string', enum: ['text', 'file'] },
          text: { type: 'string', maxLength: 131072 },
          files: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
            minItems: 1,
            maxItems: 20
          }
        }
      },
      handler: async (args) => {
        const writeType = args.type
        if (writeType === 'text') {
          if (typeof args.text !== 'string' || args.text.length === 0) {
            return { content: [{ type: 'text', text: '写入文本不能为空' }], isError: true }
          }
          const ok = adapter.writeContent({ type: 'text', content: args.text })
          if (!ok) {
            return { content: [{ type: 'text', text: '写入系统剪贴板失败' }], isError: true }
          }
          return { written: true, type: 'text', length: args.text.length }
        }

        if (writeType === 'file') {
          const files = Array.isArray(args.files)
            ? args.files.filter(
                (item): item is string => typeof item === 'string' && item.trim().length > 0
              )
            : []
          if (files.length === 0) {
            return { content: [{ type: 'text', text: '文件路径列表不能为空' }], isError: true }
          }
          const ok = adapter.writeContent({ type: 'file', content: files })
          if (!ok) {
            return {
              content: [{ type: 'text', text: '写入文件到系统剪贴板失败，请确认路径存在' }],
              isError: true
            }
          }
          return { written: true, type: 'file', count: files.length }
        }

        return { content: [{ type: 'text', text: '仅支持 text 或 file 类型写入' }], isError: true }
      }
    }
  ]
}
