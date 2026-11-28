import {
  AGENT_QUOTA_APP_IDS,
  AGENT_QUOTA_PROVIDERS,
  type AgentQuotaId,
  type AgentQuotaState
} from '../../../shared/agentQuota'
import type {
  AgentDispatchResult,
  AgentDispatchTarget
} from '../../../shared/hybridFlow/hybridFlowTypes'
import { manageAgentQuota } from '../agentQuota/agentQuota'
import agentUpdates from '../agentUpdates/agentUpdatesMonitor'
import { AGENT_CATALOG } from '../agentUpdates/agentCatalog'
import { launchApp } from '../commandLauncher'
import databaseAPI from '../../api/shared/database'
import pluginToastAPI from '../../api/plugin/toast'
import clipboardManager from '../../managers/clipboardManager'
import { AgentContextDispatcher, type DispatchWindowContext } from './agentContextDispatcher'

/**
 * 尝试在已扫描的本机应用列表中找到目标 AI 客户端并拉起。
 * @param targetId 目标 AI 供应商标识。
 * @returns 成功拉起客户端返回 true，未找到匹配可执行路径返回 false。
 */
async function launchInstalledAgentApp(targetId: AgentQuotaId): Promise<boolean> {
  const candidateAppIds = AGENT_QUOTA_APP_IDS[targetId] || []
  const candidateNames = new Set<string>([AGENT_QUOTA_PROVIDERS[targetId].name.toLowerCase()])
  for (const appId of candidateAppIds) {
    const def = AGENT_CATALOG[appId]
    if (def?.name) candidateNames.add(def.name.toLowerCase())
    if (def?.executable) {
      candidateNames.add(def.executable.replace(/\.exe$/i, '').toLowerCase())
    }
  }

  const cachedApps = databaseAPI.dbGet('apps')
  if (!Array.isArray(cachedApps)) return false

  const matched = cachedApps.find((entry: { name?: string; path?: string }) => {
    const name = typeof entry?.name === 'string' ? entry.name.toLowerCase() : ''
    if (!name || !entry?.path) return false
    for (const candidate of candidateNames) {
      if (name === candidate || name.includes(candidate)) return true
    }
    return false
  }) as { path: string } | undefined

  if (!matched?.path) return false

  try {
    await launchApp(matched.path)
    return true
  } catch {
    return false
  }
}

const dispatcher = new AgentContextDispatcher({
  getUpdatesSnapshot: () => agentUpdates.inspect(),
  getQuotaStates: async () => {
    const entries = await Promise.all(
      (Object.keys(AGENT_QUOTA_PROVIDERS) as AgentQuotaId[]).map(async (id) => [
        id,
        await manageAgentQuota(id, 'inspect')
      ])
    )
    return Object.fromEntries(entries) as Record<AgentQuotaId, AgentQuotaState>
  },
  writeClipboardText: (text) => {
    clipboardManager.temporaryCancelWatch()
    return clipboardManager.writeContent({ type: 'text', content: text })
  },
  launchAgentApp: launchInstalledAgentApp,
  showToast: (message) => {
    pluginToastAPI.showToast({ message, type: 'success', duration: 3500 })
  }
})

/**
 * 宿主多 Agent 上下文派发门面。
 */
export const agentDispatcherService = {
  /**
   * 列出结合缓存额度排序后的本机 AI Agent 派发候选。
   * @returns 候选列表。
   */
  listTargets: (): Promise<AgentDispatchTarget[]> => dispatcher.listTargets(),

  /**
   * 脱敏封装上下文并派发到指定 Agent。
   * @param params 目标 Agent、正文与可选窗口上下文。
   * @returns 派发结果。
   */
  dispatch: (params: {
    targetId: AgentQuotaId
    text: string
    activeWindow?: DispatchWindowContext | null
    actionPrompt?: string
    redactSecrets?: boolean
  }): Promise<AgentDispatchResult> => dispatcher.dispatch(params)
}
