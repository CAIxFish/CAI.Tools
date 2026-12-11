import { randomUUID } from 'crypto'
import type {
  McpApprovalOutcome,
  McpApprovalQueueSnapshot,
  McpApprovalRequest,
  McpApprovalResolution,
  McpClientProfile,
  McpToolDescriptor
} from '../../../shared/mcp/mcpTypes'
import { summarizeArgs } from './mcpDataGuard'

export const DEFAULT_APPROVAL_TIMEOUT_MS = 30_000

/**
 * 桌面审批展示器抽象（主进程由无焦点 BrowserWindow 实现，单测可用内存桩替换）。
 */
export interface McpApprovalPresenter {
  /**
   * 展示或刷新当前审批卡片内容。
   * @param snapshot 队列队首与剩余排队数量。
   * @returns 无返回值。
   */
  show(snapshot: McpApprovalQueueSnapshot): void

  /**
   * 队列清空后隐藏审批浮窗。
   * @returns 无返回值。
   */
  hide(): void

  /**
   * 宿主退出时销毁底层窗口资源。
   * @returns 无返回值。
   */
  destroy(): void
}

/**
 * 构造审批协调器所需的参数。
 */
export interface McpApprovalCoordinatorOptions {
  presenter: McpApprovalPresenter
  timeoutMs?: number
  now?: () => number
}

interface PendingApprovalEntry {
  request: McpApprovalRequest
  signal: AbortSignal
  onAbort: () => void
  timer: ReturnType<typeof setTimeout> | null
  settled: boolean
  resolve: (result: { outcome: McpApprovalOutcome; allowRawSecretOnce?: boolean }) => void
}

/**
 * 生成包含客户端、插件与工具名称的审批摘要和风险提示。
 * @param clientDisplayName 发起调用的客户端展示名。
 * @param tool 目标工具描述符。
 * @returns 可读摘要与告警提示数组。
 */
export function buildToolHumanSummary(
  clientDisplayName: string,
  tool: McpToolDescriptor
): { humanSummary: string; warnings: string[] } {
  const warnings: string[] = []
  if (tool.riskLevel === 'R3') {
    warnings.push('高风险工具，仅允许单次授权')
  }

  const toolLabel = tool.pluginName ? `插件 ${tool.pluginName} 的工具` : '工具'
  return {
    humanSummary: `${clientDisplayName} 请求调用${toolLabel} ${tool.mcpName}`,
    warnings
  }
}

/**
 * 串行管理 MCP 工具交互审批队列，支持 30 秒 fail-closed 超时与客户端断连自动取消。
 */
export class McpApprovalCoordinator {
  private readonly presenter: McpApprovalPresenter
  private readonly timeoutMs: number
  private readonly now: () => number
  private active: PendingApprovalEntry | null = null
  private readonly queue: PendingApprovalEntry[] = []

  /**
   * 构造审批协调器。
   * @param options 展示器与超时时间选项。
   */
  constructor(options: McpApprovalCoordinatorOptions) {
    this.presenter = options.presenter
    this.timeoutMs = options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * 发起一次阻塞式用户审批请求；并发请求进入 FIFO 队列串行展示。
   * @param params 调用客户端、工具、参数与 HTTP 断连 AbortSignal。
   * @returns 最终审批结果及单次原文放行标记。
   */
  public requestApproval(params: {
    client: McpClientProfile
    tool: McpToolDescriptor
    args: Record<string, unknown>
    signal: AbortSignal
    safePreview?: string
  }): Promise<{ outcome: McpApprovalOutcome; allowRawSecretOnce?: boolean }> {
    const { client, tool, args, signal } = params
    if (signal.aborted) {
      return Promise.resolve({ outcome: 'aborted' })
    }

    const createdAt = this.now()
    const { humanSummary, warnings } = buildToolHumanSummary(client.displayName, tool)
    const request: McpApprovalRequest = {
      requestId: randomUUID(),
      clientId: client.clientId,
      clientDisplayName: client.displayName,
      toolName: tool.mcpName,
      riskLevel: tool.riskLevel,
      humanSummary,
      sanitizedArgsPreview: params.safePreview ?? summarizeArgs(args),
      ...(tool.disallowRawSecretOnce ? { disallowRawSecretOnce: true } : {}),
      warnings,
      // R3 高危操作严禁在审批卡片提供“15 分钟内允许”选项。
      allowSessionGrant: tool.riskLevel !== 'R3',
      createdAt,
      expiresAt: createdAt + this.timeoutMs
    }

    return new Promise((resolve) => {
      const entry: PendingApprovalEntry = {
        request,
        signal,
        onAbort: () => {
          this.handleSignalAbort(entry)
        },
        timer: null,
        settled: false,
        resolve
      }

      signal.addEventListener('abort', entry.onAbort, { once: true })
      this.queue.push(entry)
      this.pumpQueue()
    })
  }

  /**
   * 获取当前正在展示的审批请求及等待队列长度。
   * @returns 队列快照。
   */
  public getSnapshot(): McpApprovalQueueSnapshot {
    return {
      current: this.active ? { ...this.active.request } : null,
      pendingCount: this.queue.length
    }
  }

  /**
   * 由审批浮窗提交用户决策，唤醒挂起的工具调用并推进队列。
   * @param resolution 用户提交的审批决议。
   * @returns 命中当前活动请求并处理成功返回 true，否则返回 false。
   */
  public resolve(resolution: McpApprovalResolution): boolean {
    if (!this.active || this.active.request.requestId !== resolution.requestId) {
      return false
    }

    const entry = this.active
    let finalOutcome = resolution.outcome
    // 二次兜底执行 R3 不变量：绝不允许把 R3 审批升级为会话级免审。
    if (entry.request.riskLevel === 'R3' && finalOutcome === 'approved_session') {
      finalOutcome = 'approved_once'
    }

    this.finishActiveEntry(entry, {
      outcome: finalOutcome,
      allowRawSecretOnce:
        !entry.request.disallowRawSecretOnce && resolution.allowRawSecretOnce === true
    })
    return true
  }

  /**
   * 紧急熔断、锁屏或退出时批量取消当前与排队中的全部审批请求。
   * @param outcome 统一回填的拒绝/中止结论（默认 denied）。
   * @returns 无返回值。
   */
  public cancelAll(outcome: 'denied' | 'aborted' = 'denied'): void {
    // 先摘除后续队列再收口当前项，避免 pumpQueue 重新弹出下一条。
    while (this.queue.length > 0) {
      const queued = this.queue.shift()
      if (!queued || queued.settled) continue
      this.cleanupEntry(queued)
      queued.settled = true
      queued.resolve({ outcome })
    }

    if (this.active && !this.active.settled) {
      const current = this.active
      this.active = null
      this.cleanupEntry(current)
      current.settled = true
      current.resolve({ outcome })
    }

    this.presenter.hide()
  }

  /**
   * 销毁审批协调器并释放展示器资源。
   * @returns 无返回值。
   */
  public destroy(): void {
    this.cancelAll('aborted')
    this.presenter.destroy()
  }

  /**
   * 若当前无活动审批项且队列非空，则提升队首为活动审批项并启动超时定时器。
   * @returns 无返回值。
   */
  private pumpQueue(): void {
    if (this.active || this.queue.length === 0) {
      return
    }

    const next = this.queue.shift()!
    if (next.settled || next.signal.aborted) {
      if (!next.settled) {
        this.cleanupEntry(next)
        next.settled = true
        next.resolve({ outcome: 'aborted' })
      }
      this.pumpQueue()
      return
    }

    const now = this.now()
    next.request = {
      ...next.request,
      createdAt: now,
      expiresAt: now + this.timeoutMs
    }
    this.active = next
    next.timer = setTimeout(() => {
      if (this.active === next && !next.settled) {
        this.finishActiveEntry(next, { outcome: 'timeout' })
      }
    }, this.timeoutMs)

    this.presenter.show(this.getSnapshot())
  }

  /**
   * 响应 HTTP 客户端断连导致的 AbortSignal 触发。
   * @param entry 对应的审批条目。
   * @returns 无返回值。
   */
  private handleSignalAbort(entry: PendingApprovalEntry): void {
    if (entry.settled) return

    if (this.active === entry) {
      this.finishActiveEntry(entry, { outcome: 'aborted' })
      return
    }

    const queueIndex = this.queue.indexOf(entry)
    if (queueIndex !== -1) {
      this.queue.splice(queueIndex, 1)
      this.cleanupEntry(entry)
      entry.settled = true
      entry.resolve({ outcome: 'aborted' })
      if (this.active) {
        this.presenter.show(this.getSnapshot())
      }
    }
  }

  /**
   * 收口当前活动审批项，推进下一项或隐藏窗口。
   * @param entry 正在收口的活动条目。
   * @param result 最终审批结论。
   * @returns 无返回值。
   */
  private finishActiveEntry(
    entry: PendingApprovalEntry,
    result: { outcome: McpApprovalOutcome; allowRawSecretOnce?: boolean }
  ): void {
    if (entry.settled) return
    this.active = null
    this.cleanupEntry(entry)
    entry.settled = true
    entry.resolve(result)

    if (this.queue.length > 0) {
      this.pumpQueue()
    } else {
      this.presenter.hide()
    }
  }

  /**
   * 清理单条审批的定时器与 AbortSignal 监听器。
   * @param entry 目标审批条目。
   * @returns 无返回值。
   */
  private cleanupEntry(entry: PendingApprovalEntry): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    entry.signal.removeEventListener('abort', entry.onAbort)
  }
}
