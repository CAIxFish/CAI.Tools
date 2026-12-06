import type { AgentQuotaAdapter, AgentQuotaId, AgentQuotaState } from '@shared/agentQuota'

type Check = 'connect' | 'refresh'
type PendingCheck = {
  action: Check
  abort: AbortController
  previous: AgentQuotaState
}

const IDLE: AgentQuotaState = { status: 'idle', reading: null }

export class AgentQuotaController {
  private readonly states = new Map<AgentQuotaId, AgentQuotaState>()
  private readonly pending = new Map<AgentQuotaId, PendingCheck>()

  /**
   * 保存每个供应商独立的账户适配器。
   * @param adapters 四个供应商的登录与只读查询实现。
   */
  constructor(private readonly adapters: Record<AgentQuotaId, AgentQuotaAdapter>) {}

  /**
   * 提供本次应用运行期间获得的额度和操作状态。
   * @param id 需要回读的供应商。
   * @returns 当前状态。
   */
  inspect(id: AgentQuotaId): AgentQuotaState {
    return this.states.get(id) ?? IDLE
  }

  /**
   * 启动一次授权或查询，先发布进行中状态以便设置页关闭后重新回读。
   * @param id 当前供应商。
   * @param action 本轮操作。
   * @returns 合并并发请求后的当前状态。
   */
  start(id: AgentQuotaId, action: Check): AgentQuotaState {
    const previous = this.inspect(id)
    if (this.pending.has(id)) return previous

    // 重新授权可能换账号，先清除原账户的读数。
    const pending = { action, abort: new AbortController(), previous }
    const reading = action === 'refresh' ? previous.reading : null
    const state: AgentQuotaState = {
      status: action === 'connect' ? 'connecting' : 'checking',
      reading
    }
    this.pending.set(id, pending)
    this.states.set(id, state)
    void this.finish(id, pending, reading)
    return state
  }

  /**
   * 取消当前请求并立即使晚到的结果失效。
   * @param id 当前供应商。
   * @returns 取消后的状态。
   */
  cancel(id: AgentQuotaId): AgentQuotaState {
    const current = this.pending.get(id)
    if (!current) return this.inspect(id)

    // 先撤销发布资格，再通知适配器停止回调、网络或子进程。
    this.pending.delete(id)
    current.abort.abort()
    const next = current.action === 'refresh' ? current.previous : IDLE
    this.states.set(id, next)
    return next
  }

  /**
   * 丢弃当前读数，供切换 CLI 或清除本机授权时使用。
   * @param id 当前供应商。
   * @returns 重置后的状态。
   */
  reset(id: AgentQuotaId): AgentQuotaState {
    this.cancel(id)
    this.states.delete(id)
    return IDLE
  }

  /**
   * 在宿主退出前取消尚未完成的供应商请求。
   * @returns 无返回值。
   */
  stop(): void {
    for (const id of this.pending.keys()) this.cancel(id)
  }

  /**
   * 发布当前操作的结果，瞬时查询失败时仍能看到上次读数。
   * @param id 当前供应商。
   * @param pending 本轮唯一的请求状态。
   * @param previousReading 刷新前可继续显示的读数。
   * @returns 操作清理完成后的 Promise。
   */
  private async finish(
    id: AgentQuotaId,
    pending: PendingCheck,
    previousReading: AgentQuotaState['reading']
  ): Promise<void> {
    let next: AgentQuotaState
    try {
      const result = await this.adapters[id][pending.action](pending.abort.signal)
      next =
        result.status === 'unavailable' && !result.reading
          ? { ...result, reading: previousReading }
          : result
    } catch {
      next = {
        status: 'unavailable',
        reading: previousReading,
        message: '额度查询未完成，请稍后重试。'
      }
    }

    // 取消后即使旧适配器晚到，也不能覆盖新的登录或查询结果。
    if (this.pending.get(id) !== pending) return
    this.states.set(id, next)
    this.pending.delete(id)
  }
}
