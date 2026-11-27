import { app, shell } from 'electron'
import {
  AGENT_QUOTA_PROVIDERS,
  type AgentQuotaAction,
  type AgentQuotaAdapter,
  type AgentQuotaId,
  type AgentQuotaState
} from '@shared/agentQuota'
import { AgentQuotaController } from './agentQuotaController'
import { antigravityQuotaAdapter, readCachedAntigravityQuota } from './antigravityQuota'
import { codexQuotaAdapter } from './codexQuota'
import { harnessQuotaAdapter } from './harnessQuota'
import { qoderQuotaAdapter } from './qoderQuota'
import { traeQuotaAdapter } from './traeQuota'

const adapters: Record<AgentQuotaId, AgentQuotaAdapter> = {
  'trae-cn': traeQuotaAdapter,
  qoder: qoderQuotaAdapter,
  'deepseek-harness': harnessQuotaAdapter,
  codex: codexQuotaAdapter,
  antigravity: antigravityQuotaAdapter
}
const controller = new AgentQuotaController(adapters)

app.once(
  'before-quit',
  /**
   * 在宿主退出时关闭临时授权监听器和子进程。
   * @returns 无返回值。
   */
  () => controller.stop()
)

/**
 * 接收可信设置页指令，向渲染层交接额度状态。
 * @param provider 未校验的供应商标识。
 * @param action 未校验的操作。
 * @returns 操作后的额度状态。
 * @throws 标识或操作非法时拒绝。
 */
export async function manageAgentQuota(
  provider: unknown,
  action: unknown
): Promise<AgentQuotaState> {
  if (typeof provider !== 'string' || !Object.hasOwn(AGENT_QUOTA_PROVIDERS, provider)) {
    throw new Error('无效的 AI 应用标识')
  }
  const id = provider as AgentQuotaId
  const command = action as AgentQuotaAction
  switch (command) {
    case 'inspect': {
      const current = controller.inspect(id)
      // Antigravity 在终端运行 agy 时会持续更新本地快照，非查询中优先呈现更新的读数。
      if (
        id === 'antigravity' &&
        current.status !== 'checking' &&
        current.status !== 'connecting'
      ) {
        const cached = readCachedAntigravityQuota()
        if (
          cached?.reading &&
          (!current.reading || cached.reading.checkedAt > current.reading.checkedAt)
        ) {
          return cached
        }
      }
      return current
    }
    case 'connect':
    case 'refresh':
      return controller.start(id, command)
    case 'cancel':
      return controller.cancel(id)
    case 'disconnect':
      if (id !== 'trae-cn' && id !== 'qoder' && id !== 'antigravity') {
        throw new Error('此应用由官方客户端管理登录')
      }
      // 先撤销在途操作，清除授权或移除桥接期间不显示旧余额。
      controller.reset(id)
      await adapters[id].disconnect?.()
      return controller.reset(id)
    case 'open-official':
      await shell.openExternal(AGENT_QUOTA_PROVIDERS[id].usageUrl)
      return controller.inspect(id)
    default:
      throw new Error('无效的额度操作')
  }
}
