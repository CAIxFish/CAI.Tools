import {
  AGENT_QUOTA_APP_IDS,
  AGENT_QUOTA_PROVIDERS,
  type AgentQuotaId,
  type AgentQuotaMetric,
  type AgentQuotaState
} from '../../../shared/agentQuota'
import type { AgentUpdatesSnapshot } from '../../../shared/agentUpdates'
import type {
  AgentDispatchResult,
  AgentDispatchTarget
} from '../../../shared/hybridFlow/hybridFlowTypes'
import { redactSecretsInText } from '../mcp/mcpDataGuard'

/**
 * 派发上下文附带的来源窗口摘要。
 */
export interface DispatchWindowContext {
  app?: string
  title?: string
  path?: string
}

/**
 * 多 Agent 上下文派发器所需的宿主能力适配器。
 */
export interface AgentContextDispatcherDeps {
  getUpdatesSnapshot(): Promise<AgentUpdatesSnapshot>
  getQuotaStates(): Promise<Record<AgentQuotaId, AgentQuotaState>>
  writeClipboardText(text: string): boolean
  launchAgentApp(targetId: AgentQuotaId): Promise<boolean>
  showToast(message: string): void
}

/**
 * 将供应商的额度指标压缩为适合超级面板展示的单行摘要。
 * @param state 供应商当前缓存额度状态。
 * @param installed 本机是否检测到对应应用安装。
 * @returns 单行中文状态摘要及是否具备可用余额的评分。
 */
function summarizeQuotaState(
  state: AgentQuotaState | undefined,
  installed: boolean
): { summary: string; score: number } {
  if (!state || state.status === 'idle') {
    return {
      summary: installed ? '已安装 · 待查额度' : '未检测到客户端',
      score: installed ? 20 : 0
    }
  }

  if (state.status === 'ready' && state.reading?.metrics?.length) {
    const primary: AgentQuotaMetric = state.reading.metrics[0]
    const numericRemain =
      primary.remaining !== undefined ? Number.parseFloat(primary.remaining) : Number.NaN
    const hasQuota = primary.unlimited === true || Number.isNaN(numericRemain) || numericRemain > 0
    const metricText = primary.unlimited
      ? `${primary.label} 无限`
      : primary.remaining !== undefined
        ? `${primary.label} 余 ${primary.remaining}${primary.unit}`
        : primary.label
    return {
      summary: metricText,
      score: (installed ? 60 : 10) + (hasQuota ? 40 : 5)
    }
  }

  if (state.status === 'sign-in-required') {
    return { summary: installed ? '已安装 · 需登录' : '未登录', score: installed ? 15 : 0 }
  }

  return {
    summary: installed ? '已安装 · 额度暂不可用' : '不可用',
    score: installed ? 10 : 0
  }
}

/**
 * 将选区/剪贴板正文与来源窗口上下文封装为结构化 Markdown 派发包，默认先执行本地敏感脱敏。
 * @param params 上下文输入参数。
 * @returns 封装后的文本与是否命中脱敏。
 */
export function buildAgentContextEnvelope(params: {
  text: string
  activeWindow?: DispatchWindowContext | null
  actionPrompt?: string
  redactSecrets?: boolean
}): { content: string; redacted: boolean } {
  const shouldRedact = params.redactSecrets !== false
  const bodyCheck = shouldRedact
    ? redactSecretsInText(params.text)
    : { text: params.text, redacted: false }

  const headerLines: string[] = []
  if (params.actionPrompt?.trim()) {
    headerLines.push(params.actionPrompt.trim())
  }
  const contextMeta: string[] = []
  if (params.activeWindow?.app) contextMeta.push(`来源应用: ${params.activeWindow.app}`)
  if (params.activeWindow?.title) contextMeta.push(`窗口标题: ${params.activeWindow.title}`)
  if (params.activeWindow?.path) contextMeta.push(`当前目录: ${params.activeWindow.path}`)

  if (contextMeta.length > 0) {
    headerLines.push(`> ${contextMeta.join(' | ')}`)
  }
  if (bodyCheck.redacted) {
    headerLines.push('> [CAI Data Guard 已自动脱敏敏感密钥]')
  }

  const sections = [...headerLines, '```text', bodyCheck.text, '```']
  return {
    content: sections.join('\n'),
    redacted: bodyCheck.redacted
  }
}

/**
 * 多 Agent 上下文派发器：结合本机安装与缓存额度推荐最佳目标，并完成脱敏打包与一键唤醒。
 */
export class AgentContextDispatcher {
  /**
   * 构造派发器实例。
   * @param deps 额度、版本、剪贴板与启动适配器。
   */
  constructor(private readonly deps: AgentContextDispatcherDeps) {}

  /**
   * 汇总本机受支持 Agent 列表，并按“已安装 + 额度充足”优先排序标记推荐项。
   * @returns 排序后的派发候选列表。
   */
  public async listTargets(): Promise<AgentDispatchTarget[]> {
    const [updates, quotas] = await Promise.all([
      this.deps.getUpdatesSnapshot(),
      this.deps.getQuotaStates()
    ])
    const installedAppIds = new Set(
      updates.rows.filter((row) => row.installedVersion !== null).map((row) => row.id)
    )

    const scored: Array<{ target: AgentDispatchTarget; score: number }> = (
      Object.keys(AGENT_QUOTA_PROVIDERS) as AgentQuotaId[]
    ).map((id) => {
      const appIds = AGENT_QUOTA_APP_IDS[id] || []
      const installed = appIds.some((appId) => installedAppIds.has(appId))
      const state = quotas[id]
      const { summary, score } = summarizeQuotaState(state, installed)
      return {
        target: {
          id,
          name: AGENT_QUOTA_PROVIDERS[id].name,
          installed,
          quotaStatus: state?.status ?? 'idle',
          quotaSummary: summary,
          recommended: false
        },
        score
      }
    })

    scored.sort((a, b) => b.score - a.score)
    if (scored.length > 0 && scored[0].score > 0) {
      scored[0].target.recommended = true
    }

    return scored.map((item) => item.target)
  }

  /**
   * 打包脱敏上下文写入剪贴板，并唤醒目标 AI Agent 客户端。
   * @param params 目标 Agent、正文与可选来源窗口上下文。
   * @returns 派发执行结果。
   */
  public async dispatch(params: {
    targetId: AgentQuotaId
    text: string
    activeWindow?: DispatchWindowContext | null
    actionPrompt?: string
    redactSecrets?: boolean
  }): Promise<AgentDispatchResult> {
    const providerMeta = AGENT_QUOTA_PROVIDERS[params.targetId]
    if (!providerMeta) {
      throw new Error(`不支持的派发目标 Agent: ${String(params.targetId)}`)
    }
    if (!params.text || !params.text.trim()) {
      throw new Error('待派发上下文文本不能为空')
    }

    const envelope = buildAgentContextEnvelope({
      text: params.text,
      activeWindow: params.activeWindow,
      actionPrompt: params.actionPrompt,
      redactSecrets: params.redactSecrets
    })

    const written = this.deps.writeClipboardText(envelope.content)
    if (!written) {
      return {
        success: false,
        targetId: params.targetId,
        targetName: providerMeta.name,
        redacted: envelope.redacted,
        launched: false,
        message: '写入剪贴板失败，未能派发上下文'
      }
    }

    const launched = await this.deps.launchAgentApp(params.targetId)
    const msg = launched
      ? `已${envelope.redacted ? '脱敏并' : ''}复制上下文并唤醒 ${providerMeta.name}，按 Ctrl+V 发送`
      : `已${envelope.redacted ? '脱敏并' : ''}复制上下文，请切换到 ${providerMeta.name} 粘贴发送`

    this.deps.showToast(msg)
    return {
      success: true,
      targetId: params.targetId,
      targetName: providerMeta.name,
      redacted: envelope.redacted,
      launched,
      message: msg
    }
  }
}
