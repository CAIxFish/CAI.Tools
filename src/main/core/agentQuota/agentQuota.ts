import { app, shell } from 'electron'
import {
  AGENT_QUOTA_PROVIDERS,
  type AgentQuotaAction,
  type AgentQuotaAdapter,
  type AgentQuotaId,
  type AgentQuotaState
} from '@shared/agentQuota'
import { AgentQuotaController } from './agentQuotaController'
import { configureQoderQuotaCli, qoderQuotaAdapter } from './cliQuota'
import { codexQuotaAdapter } from './codexQuota'
import { harnessQuotaAdapter } from './harnessQuota'
import { traeQuotaAdapter } from './traeQuota'

const adapters: Record<AgentQuotaId, AgentQuotaAdapter> = {
  'trae-cn': traeQuotaAdapter,
  qoder: qoderQuotaAdapter,
  'deepseek-harness': harnessQuotaAdapter,
  codex: codexQuotaAdapter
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
 * @param chooseExecutable 宿主提供的选择本机 CLI 对话框。
 * @returns 操作后的额度状态。
 * @throws 标识、操作或 CLI 路径非法时拒绝。
 */
export async function manageAgentQuota(
  provider: unknown,
  action: unknown,
  chooseExecutable: () => Promise<string | undefined>
): Promise<AgentQuotaState> {
  if (typeof provider !== 'string' || !Object.hasOwn(AGENT_QUOTA_PROVIDERS, provider)) {
    throw new Error('无效的 AI 应用标识')
  }
  const id = provider as AgentQuotaId
  const command = action as AgentQuotaAction
  switch (command) {
    case 'inspect':
      return controller.inspect(id)
    case 'connect':
    case 'refresh':
      return controller.start(id, command)
    case 'cancel':
      return controller.cancel(id)
    case 'disconnect':
      if (id !== 'trae-cn') throw new Error('此应用由官方客户端管理登录')
      // 先撤销在途操作，清除授权期间不显示旧余额。
      controller.reset(id)
      await adapters[id].disconnect?.()
      return controller.reset(id)
    case 'open-official':
      await shell.openExternal(AGENT_QUOTA_PROVIDERS[id].usageUrl)
      return controller.inspect(id)
    case 'choose-cli': {
      if (id !== 'qoder') throw new Error('此应用无需配置 CLI')
      const filename = await chooseExecutable()
      if (!filename) return controller.inspect(id)
      // 在切换运行环境前撤销依赖旧 CLI 的查询。
      controller.cancel(id)
      await configureQoderQuotaCli(filename)
      return controller.reset(id)
    }
    default:
      throw new Error('无效的额度操作')
  }
}
