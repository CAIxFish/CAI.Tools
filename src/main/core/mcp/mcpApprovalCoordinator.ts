import { randomUUID } from 'crypto'
import type {
  McpApprovalOutcome,
  McpApprovalQueueSnapshot,
  McpApprovalRequest,
  McpApprovalResolution,
  McpClientProfile,
  McpCompanionCueEvent,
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
  onCompanionCue?: (event: McpCompanionCueEvent) => void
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
 * 将工具调用参数翻译成人类可读的中文动作摘要与风险提示，避免用户面对原始 JSON。
 * @param clientDisplayName 发起调用的客户端展示名。
 * @param tool 目标工具描述符。
 * @param args 原始调用参数。
 * @returns 可读摘要与告警提示数组。
 */
export function buildToolHumanSummary(
  clientDisplayName: string,
  tool: McpToolDescriptor,
  args: Record<string, unknown>
): { humanSummary: string; warnings: string[] } {
  const warnings: string[] = []
  if (tool.riskLevel === 'R3') {
    warnings.push('高危桌面交互，仅允许单次授权')
  }

  switch (tool.mcpName) {
    case 'cai_db_list_sources':
      return { humanSummary: `${clientDisplayName} 请求列出已授权的数据库`, warnings }
    case 'cai_db_describe_schema':
      return { humanSummary: `${clientDisplayName} 请求查看已授权的数据库结构`, warnings }
    case 'cai_db_query':
      return { humanSummary: `${clientDisplayName} 请求执行只读数据库查询`, warnings }
    case 'cai_clipboard_get_latest': {
      const includeImage = args.includeImageData === true ? '（含图片数据）' : ''
      return {
        humanSummary: `${clientDisplayName} 请求读取当前系统剪贴板最新内容${includeImage}`,
        warnings
      }
    }
    case 'cai_clipboard_search': {
      const query =
        typeof args.query === 'string' && args.query.trim() ? `“${args.query.trim()}”` : '全部记录'
      const limit = typeof args.limit === 'number' ? Math.trunc(args.limit) : 10
      const sinceHours = typeof args.sinceHours === 'number' ? Math.trunc(args.sinceHours) : 24
      if (args.includeFavorites === true) {
        warnings.push('包含剪贴板收藏夹检索请求')
      }
      return {
        humanSummary: `${clientDisplayName} 请求搜索最近 ${sinceHours} 小时内 ${query} 的剪贴板摘要（最多 ${limit} 条）`,
        warnings
      }
    }
    case 'cai_clipboard_get_item':
      return {
        humanSummary: `${clientDisplayName} 请求读取单条剪贴板历史详情（ID: ${String(args.id || '')}）`,
        warnings
      }
    case 'cai_clipboard_write': {
      const writeType = args.type === 'file' ? '文件路径列表' : '文本内容'
      return {
        humanSummary: `${clientDisplayName} 请求向系统剪贴板写入${writeType}（不触发自动粘贴）`,
        warnings
      }
    }
    case 'cai_desktop_active_context':
      return {
        humanSummary: `${clientDisplayName} 请求获取当前桌面活动窗口与应用路径上下文`,
        warnings
      }
    case 'cai_desktop_capture_region': {
      const reason =
        typeof args.reason === 'string' && args.reason.trim() ? `：${args.reason.trim()}` : ''
      return {
        humanSummary: `${clientDisplayName} 请求唤起桌面区域截图框（需由您手动框选出图）${reason}`,
        warnings
      }
    }
    case 'cai_flow_list':
      return {
        humanSummary: `${clientDisplayName} 请求读取已保存的字符串常用处理流列表`,
        warnings
      }
    case 'cai_flow_run':
      return {
        humanSummary: `${clientDisplayName} 请求执行本地确定性字符串处理流`,
        warnings
      }
    case 'cai_translate_offline':
      return {
        humanSummary: `${clientDisplayName} 请求使用本地离线引擎翻译文本`,
        warnings
      }
    case 'cai_agents_status':
      return {
        humanSummary: `${clientDisplayName} 请求读取本机 AI 客户端版本与缓存额度状态`,
        warnings
      }
    case 'cai_notify_user':
      return {
        humanSummary: `${clientDisplayName} 请求向桌面发送一条提醒通知`,
        warnings
      }
    case 'cai_desktop_activate_window':
      return {
        humanSummary: `${clientDisplayName} 请求将指定桌面窗口前置激活`,
        warnings
      }
    case 'cai_user_ask_confirm':
      return {
        humanSummary: `${clientDisplayName} 请求弹出桌面确认选择框：${String(args.title || '')}`,
        warnings
      }
    case 'cai_browser_fetch_markdown':
      return {
        humanSummary: `${clientDisplayName} 请求通过隔离浏览器抓取白名单网页正文：${String(args.url || '')}`,
        warnings
      }
    case 'cai_browser_open_interactive':
      return {
        humanSummary: `${clientDisplayName} 请求打开可见的隔离浏览器窗口：${String(args.url || '')}`,
        warnings
      }
    case 'cai_browser_run_steps':
      return {
        humanSummary: `${clientDisplayName} 请求在隔离浏览器窗口 #${String(args.windowId || '')} 执行结构化页面交互`,
        warnings
      }
    case 'cai_command_launch':
      return {
        humanSummary: `${clientDisplayName} 请求启动本机插件指令：${String(args.pluginName || '')}`,
        warnings
      }
    case 'cai_input_paste_to_active':
      return {
        humanSummary: `${clientDisplayName} 请求向应用「${String(args.expectedApp || '')}」写入并自动粘贴文本`,
        warnings
      }
    default:
      return {
        humanSummary: `${clientDisplayName} 请求调用${tool.source === 'plugin' ? `插件 ${tool.pluginName || ''} 的 ` : ''}工具 ${tool.mcpName}`,
        warnings
      }
  }
}

/**
 * 串行管理桌面 MCP 交互审批队列，支持 30 秒 fail-closed 超时与客户端断连自动取消。
 */
export class McpApprovalCoordinator {
  private readonly presenter: McpApprovalPresenter
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly onCompanionCue?: (event: McpCompanionCueEvent) => void
  private active: PendingApprovalEntry | null = null
  private readonly queue: PendingApprovalEntry[] = []

  /**
   * 构造审批协调器。
   * @param options 展示器、超时时间与事件回调选项。
   */
  constructor(options: McpApprovalCoordinatorOptions) {
    this.presenter = options.presenter
    this.timeoutMs = options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
    this.now = options.now ?? (() => Date.now())
    this.onCompanionCue = options.onCompanionCue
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
    const { humanSummary, warnings } = buildToolHumanSummary(client.displayName, tool, args)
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
      this.emitCue('approval-resolved', current.request, outcome)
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
    this.emitCue('approval-pending', next.request)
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
    this.emitCue('approval-resolved', entry.request, result.outcome)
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

  /**
   * 向桌面伙伴或宿主广播状态驱动型通知事件（无交互按钮）。
   * @param type 事件类型。
   * @param request 关联的审批请求。
   * @param outcome 审批结束时的结果（可选）。
   * @returns 无返回值。
   */
  private emitCue(
    type: 'approval-pending' | 'approval-resolved',
    request: McpApprovalRequest,
    outcome?: McpApprovalOutcome
  ): void {
    if (!this.onCompanionCue) return
    this.onCompanionCue({
      type,
      title: type === 'approval-pending' ? 'MCP 待确认' : 'MCP 审批完成',
      message:
        type === 'approval-pending'
          ? request.humanSummary
          : `${request.clientDisplayName} · ${request.toolName} (${outcome || 'done'})`,
      requestId: request.requestId,
      clientDisplayName: request.clientDisplayName,
      toolName: request.toolName
    })
  }
}
