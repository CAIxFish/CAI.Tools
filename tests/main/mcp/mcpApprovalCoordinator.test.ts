import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildToolHumanSummary,
  McpApprovalCoordinator,
  type McpApprovalPresenter
} from '../../../src/main/core/mcp/mcpApprovalCoordinator'
import type {
  McpApprovalQueueSnapshot,
  McpClientProfile,
  McpCompanionCueEvent,
  McpToolDescriptor
} from '../../../src/shared/mcp/mcpTypes'

function makeClient(): McpClientProfile {
  return {
    clientId: 'client_codex',
    displayName: 'Codex CLI',
    tokenHash: 'hash',
    tokenPrefix: 'cai_mcp_test...',
    preset: 'developer',
    enabled: true,
    toolPolicies: {},
    pluginPolicies: {},
    domainAllowlist: [],
    createdAt: 1000
  }
}

function makeTool(overrides: Partial<McpToolDescriptor> = {}): McpToolDescriptor {
  return {
    mcpName: 'cai_clipboard_write',
    source: 'builtin',
    toolName: 'cai_clipboard_write',
    description: 'write clipboard',
    inputSchema: { type: 'object' },
    riskLevel: 'R2',
    enabled: true,
    ...overrides
  }
}

function createSpyPresenter(): {
  presenter: McpApprovalPresenter
  shown: McpApprovalQueueSnapshot[]
  hideCount: () => number
  destroyCount: () => number
} {
  const shown: McpApprovalQueueSnapshot[] = []
  let hides = 0
  let destroys = 0
  return {
    presenter: {
      show: (snapshot) => {
        shown.push(structuredClone(snapshot))
      },
      hide: () => {
        hides += 1
      },
      destroy: () => {
        destroys += 1
      }
    },
    shown,
    hideCount: () => hides,
    destroyCount: () => destroys
  }
}

describe('MCP 桌面审批协调器（McpApprovalCoordinator）', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('按 FIFO 串行排队展示审批请求，推进并触发桌宠状态事件', async () => {
    const spy = createSpyPresenter()
    const cues: McpCompanionCueEvent[] = []
    const coordinator = new McpApprovalCoordinator({
      presenter: spy.presenter,
      timeoutMs: 30_000,
      onCompanionCue: (cue) => cues.push(cue)
    })

    const client = makeClient()
    const toolR1 = makeTool({ mcpName: 'cai_clipboard_search', riskLevel: 'R1' })
    const toolR2 = makeTool({ mcpName: 'cai_clipboard_write', riskLevel: 'R2' })

    const ac1 = new AbortController()
    const ac2 = new AbortController()

    const p1 = coordinator.requestApproval({
      client,
      tool: toolR1,
      args: { query: 'nginx' },
      signal: ac1.signal
    })
    const p2 = coordinator.requestApproval({
      client,
      tool: toolR2,
      args: { type: 'text', text: 'hello' },
      signal: ac2.signal
    })

    expect(spy.shown.length).toBe(1)
    const snap1 = coordinator.getSnapshot()
    expect(snap1.current?.toolName).toBe('cai_clipboard_search')
    expect(snap1.pendingCount).toBe(1)

    expect(
      coordinator.resolve({ requestId: snap1.current!.requestId, outcome: 'approved_session' })
    ).toBe(true)
    expect(await p1).toEqual({ outcome: 'approved_session', allowRawSecretOnce: false })

    const snap2 = coordinator.getSnapshot()
    expect(snap2.current?.toolName).toBe('cai_clipboard_write')
    expect(snap2.pendingCount).toBe(0)

    expect(coordinator.resolve({ requestId: snap2.current!.requestId, outcome: 'denied' })).toBe(
      true
    )
    expect(await p2).toEqual({ outcome: 'denied', allowRawSecretOnce: false })

    expect(spy.hideCount()).toBe(1)
    expect(cues.map((c) => c.type)).toEqual([
      'approval-pending',
      'approval-resolved',
      'approval-pending',
      'approval-resolved'
    ])
  })

  it('强制执行 R3 不可会话免审不变量', async () => {
    const spy = createSpyPresenter()
    const coordinator = new McpApprovalCoordinator({ presenter: spy.presenter })
    const r3Tool = makeTool({ mcpName: 'cai_input_paste_to_active', riskLevel: 'R3' })

    const { humanSummary, warnings } = buildToolHumanSummary('Codex CLI', r3Tool, {})
    expect(humanSummary).toContain('Codex CLI')
    expect(warnings.some((w) => w.includes('单次授权'))).toBe(true)

    const p = coordinator.requestApproval({
      client: makeClient(),
      tool: r3Tool,
      args: {},
      signal: new AbortController().signal
    })

    const snap = coordinator.getSnapshot()
    expect(snap.current?.allowSessionGrant).toBe(false)

    coordinator.resolve({
      requestId: snap.current!.requestId,
      outcome: 'approved_session'
    })
    expect(await p).toEqual({ outcome: 'approved_once', allowRawSecretOnce: false })
  })

  it('在 30s 超时、AbortSignal 断连与 cancelAll 时执行 fail-closed 收口', async () => {
    vi.useFakeTimers()
    const spy = createSpyPresenter()
    const coordinator = new McpApprovalCoordinator({
      presenter: spy.presenter,
      timeoutMs: 30_000
    })

    // 1. 超时自动拒绝
    const pTimeout = coordinator.requestApproval({
      client: makeClient(),
      tool: makeTool(),
      args: { type: 'text', text: 'x' },
      signal: new AbortController().signal
    })
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await pTimeout).toEqual({ outcome: 'timeout' })
    expect(spy.hideCount()).toBe(1)

    // 2. AbortSignal 取消当前与排队项
    const acActive = new AbortController()
    const acQueued = new AbortController()
    const pActive = coordinator.requestApproval({
      client: makeClient(),
      tool: makeTool(),
      args: {},
      signal: acActive.signal
    })
    const pQueued = coordinator.requestApproval({
      client: makeClient(),
      tool: makeTool(),
      args: {},
      signal: acQueued.signal
    })

    acQueued.abort()
    expect(await pQueued).toEqual({ outcome: 'aborted' })

    acActive.abort()
    expect(await pActive).toEqual({ outcome: 'aborted' })
    expect(spy.hideCount()).toBe(2)

    // 3. cancelAll 批量取消
    const pBulk = coordinator.requestApproval({
      client: makeClient(),
      tool: makeTool(),
      args: {},
      signal: new AbortController().signal
    })
    coordinator.cancelAll('denied')
    expect(await pBulk).toEqual({ outcome: 'denied' })
    expect(coordinator.getSnapshot().current).toBeNull()
  })
})
