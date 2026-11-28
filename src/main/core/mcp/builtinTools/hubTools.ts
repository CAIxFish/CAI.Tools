import {
  AGENT_QUOTA_PROVIDERS,
  type AgentQuotaId,
  type AgentQuotaState
} from '../../../../shared/agentQuota'
import type { AgentUpdatesSnapshot } from '../../../../shared/agentUpdates'
import type { BuiltinMcpToolDefinition } from '../mcpToolRegistry'

const MAX_TRANSLATE_CHARS = 16384
const MAX_TITLE_CHARS = 80
const MAX_MESSAGE_CHARS = 300
const NOTIFY_COOLDOWN_WINDOW_MS = 60_000
const MAX_NOTIFIES_PER_MINUTE = 6

/**
 * 翻译、Agent 态势与桌面通知工具所需的宿主能力适配器。
 */
export interface McpHubAdapter {
  getTranslationStatus(): { status: string; error?: string }
  translateOffline(text: string): Promise<string | null>
  getAgentUpdatesSnapshot(): Promise<AgentUpdatesSnapshot>
  getAgentQuotaStates(): Promise<Record<AgentQuotaId, AgentQuotaState>>
  showToast(title: string, message: string): void
  emitCompanionNotify?(title: string, message: string): void
  now?: () => number
}

/**
 * 构建离线翻译、多 Agent 态势与桌面通知 3 个 MVP 内置 MCP 工具定义。
 * @param adapter Hub 域宿主适配器。
 * @returns 内置工具定义数组。
 */
export function createHubBuiltinTools(adapter: McpHubAdapter): BuiltinMcpToolDefinition[] {
  const getNow = adapter.now ?? (() => Date.now())
  const notifyBuckets = new Map<string, number[]>()

  return [
    {
      name: 'cai_translate_offline',
      description: '使用内置 Bergamot WASM 引擎执行离线文本翻译（不访问任何外部网络）。',
      riskLevel: 'R0',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string', minLength: 1, maxLength: MAX_TRANSLATE_CHARS },
          from: { type: 'string', enum: ['en'], default: 'en' },
          to: { type: 'string', enum: ['zh'], default: 'zh' }
        }
      },
      handler: async (args) => {
        const text = typeof args.text === 'string' ? args.text.trim() : ''
        if (!text || text.length > MAX_TRANSLATE_CHARS) {
          return {
            content: [{ type: 'text', text: `待翻译文本需在 1-${MAX_TRANSLATE_CHARS} 字符内` }],
            isError: true
          }
        }

        const status = adapter.getTranslationStatus()
        if (status.status !== 'ready') {
          return {
            content: [
              {
                type: 'text',
                text: `离线翻译引擎尚未就绪（当前状态: ${status.status}），请在设置中开启并完成模型初始化`
              }
            ],
            isError: true
          }
        }

        const translated = await adapter.translateOffline(text)
        if (!translated) {
          return {
            content: [{ type: 'text', text: '离线翻译未生成有效译文（原文可能已是中文或引擎忙）' }],
            isError: true
          }
        }

        return {
          translatedText: translated,
          from: 'en',
          to: 'zh',
          engine: 'bergamot-offline'
        }
      }
    },
    {
      name: 'cai_agents_status',
      description: '读取本机已安装的受支持 AI 应用列表、更新状态及当前缓存的额度与重置倒计时。',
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
          includeUpdates: { type: 'boolean', default: true },
          includeQuotas: { type: 'boolean', default: true }
        }
      },
      handler: async (args) => {
        const includeUpdates = args.includeUpdates !== false
        const includeQuotas = args.includeQuotas !== false
        const payload: Record<string, unknown> = {}

        if (includeUpdates) {
          const snapshot = await adapter.getAgentUpdatesSnapshot()
          payload.updates = {
            lastAttempt: snapshot.lastAttempt,
            checking: snapshot.checking,
            apps: snapshot.rows.map((row) => ({
              id: row.id,
              name: row.name,
              channel: row.channel,
              installedVersion: row.installedVersion,
              availableVersion: row.availableVersion,
              status: row.status
            }))
          }
        }

        if (includeQuotas) {
          const states = await adapter.getAgentQuotaStates()
          payload.quotas = (Object.keys(AGENT_QUOTA_PROVIDERS) as AgentQuotaId[]).map((id) => {
            const state = states[id] ?? { status: 'idle', reading: null }
            return {
              id,
              name: AGENT_QUOTA_PROVIDERS[id].name,
              status: state.status,
              checkedAt: state.reading?.checkedAt ?? null,
              metrics: state.reading?.metrics ?? [],
              message: state.message
            }
          })
        }

        return payload
      }
    },
    {
      name: 'cai_notify_user',
      description: '通过桌面轻提醒或桌宠气泡向用户发送任务完成/状态通知。',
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
          title: { type: 'string', minLength: 1, maxLength: MAX_TITLE_CHARS },
          message: { type: 'string', minLength: 1, maxLength: MAX_MESSAGE_CHARS },
          channel: { type: 'string', enum: ['auto', 'toast', 'companion'], default: 'auto' }
        }
      },
      handler: async (args, context) => {
        const title =
          typeof args.title === 'string' ? args.title.trim().slice(0, MAX_TITLE_CHARS) : ''
        const message =
          typeof args.message === 'string' ? args.message.trim().slice(0, MAX_MESSAGE_CHARS) : ''
        const channel =
          typeof args.channel === 'string' && ['auto', 'toast', 'companion'].includes(args.channel)
            ? args.channel
            : 'auto'

        if (!title || !message) {
          return { content: [{ type: 'text', text: '通知标题与正文不能为空' }], isError: true }
        }

        // 防止外部 Agent 在长任务循环中高频刷屏提醒用户。
        const now = getNow()
        const cutoff = now - NOTIFY_COOLDOWN_WINDOW_MS
        const recent = (notifyBuckets.get(context.clientId) || []).filter((ts) => ts > cutoff)
        if (recent.length >= MAX_NOTIFIES_PER_MINUTE) {
          notifyBuckets.set(context.clientId, recent)
          return {
            content: [{ type: 'text', text: '通知频率过高（每分钟最多 6 条），请稍后再试' }],
            isError: true
          }
        }
        recent.push(now)
        notifyBuckets.set(context.clientId, recent)

        if (channel === 'toast' || channel === 'auto') {
          adapter.showToast(title, message)
        }
        if (channel === 'companion' || channel === 'auto') {
          adapter.emitCompanionNotify?.(title, message)
        }

        return {
          delivered: true,
          channel,
          title
        }
      }
    }
  ]
}
