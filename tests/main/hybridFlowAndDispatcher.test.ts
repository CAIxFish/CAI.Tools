import { describe, expect, it, vi } from 'vitest'
import type { AgentQuotaId, AgentQuotaState } from '../../src/shared/agentQuota'
import type { AgentUpdatesSnapshot } from '../../src/shared/agentUpdates'
import {
  AgentContextDispatcher,
  buildAgentContextEnvelope
} from '../../src/main/core/agentDispatcher/agentContextDispatcher'
import {
  BUILTIN_HYBRID_FLOW_PRESETS,
  HybridFlowStore,
  runHybridFlow,
  type HybridFlowAiCaller
} from '../../src/main/core/hybridFlow/hybridFlowEngine'
import { createFlowBuiltinTools } from '../../src/main/core/mcp/builtinTools/flowTools'
import type { McpKeyValueStore } from '../../src/main/core/mcp/mcpStorageAdapter'
import { getStorageScopeForKey, isAccountSyncDoc } from '../../src/main/core/storage/storageRouting'

/**
 * 构造内存键值存储，用于隔离测试 HybridFlowStore 持久化逻辑。
 * @returns 内存实现的 McpKeyValueStore。
 */
function createMemoryStore(): McpKeyValueStore {
  const data = new Map<string, unknown>()
  return {
    get<T = unknown>(key: string): T | null {
      return data.has(key) ? (structuredClone(data.get(key)) as T) : null
    },
    put<T = unknown>(key: string, value: T): void {
      data.set(key, structuredClone(value))
    }
  }
}

/**
 * 构造用于单测的虚拟 Agent 额度状态映射。
 * @param overrides 需要覆盖的供应商额度状态。
 * @returns 完整的供应商额度状态表。
 */
function createQuotaStates(
  overrides: Partial<Record<AgentQuotaId, AgentQuotaState>> = {}
): Record<AgentQuotaId, AgentQuotaState> {
  const idle = (): AgentQuotaState => ({
    status: 'idle',
    reading: null
  })
  return {
    'trae-cn': idle(),
    qoder: idle(),
    'deepseek-harness': idle(),
    codex: idle(),
    antigravity: idle(),
    ...overrides
  }
}

describe('HybridFlowEngine 与 HybridFlowStore', () => {
  it('纯确定性步骤链应零 Token 毫秒级执行且不触发 AI 调用器', async () => {
    const aiCaller = vi.fn<HybridFlowAiCaller>()
    const result = await runHybridFlow(
      '  alice  \nbob\nalice\n',
      [
        { kind: 'deterministic', tool: 'lines', options: { trim: true, unique: true } },
        { kind: 'deterministic', tool: 'sql', options: { mode: 'text', wrap: true } }
      ],
      { aiCaller }
    )

    expect(aiCaller).not.toHaveBeenCalled()
    expect(result.redactedAny).toBe(false)
    expect(result.output).toBe("('alice','bob')")
    expect(result.stepResults).toHaveLength(2)
    expect(result.stepResults.map((step) => step.kind)).toEqual(['deterministic', 'deterministic'])
  })

  it('混合流在执行 AI 节点前应先在本地脱敏密钥，确保原文密钥不传给 AI', async () => {
    const rawSecret = 'sk-proj-1234567890abcdefghijklmnop'
    const ghToken = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz1234'
    let capturedAiInput = ''

    const aiCaller = vi.fn<HybridFlowAiCaller>(async ({ input }) => {
      capturedAiInput = input
      return { content: '根因：上游鉴权超时', modelUsed: 'local/deepseek-chat' }
    })

    const result = await runHybridFlow(
      `Authorization: Bearer ${rawSecret}\nGitHub: ${ghToken}\nError: 504 Gateway Timeout`,
      [{ kind: 'redact' }, { kind: 'ai', prompt: '请分析报错原因' }],
      { aiCaller }
    )

    expect(aiCaller).toHaveBeenCalledTimes(1)
    expect(capturedAiInput).not.toContain(rawSecret)
    expect(capturedAiInput).not.toContain(ghToken)
    expect(capturedAiInput).toContain('[REDACTED_SECRET]')
    expect(result.redactedAny).toBe(true)
    expect(result.output).toBe('根因：上游鉴权超时')
    expect(result.stepResults[0]).toMatchObject({ kind: 'redact', redacted: true })
    expect(result.stepResults[1]).toMatchObject({
      kind: 'ai',
      modelUsed: 'local/deepseek-chat'
    })
  })

  it('应支持通过 AbortSignal 取消运行并校验空步骤与超长文本', async () => {
    const controller = new AbortController()
    controller.abort()
    const aiCaller = vi.fn<HybridFlowAiCaller>()

    await expect(
      runHybridFlow('hello', [{ kind: 'redact' }], { aiCaller }, controller.signal)
    ).rejects.toThrow('混合处理流已被取消')

    await expect(runHybridFlow('hello', [], { aiCaller })).rejects.toThrow('至少需要一个步骤')
    await expect(
      runHybridFlow('a'.repeat(262_145), [{ kind: 'redact' }], { aiCaller })
    ).rejects.toThrow('超过上限')
  })

  it('HybridFlowStore 应提供 3 条内置预设，支持自定义增删改并禁止修改或删除内置预设', () => {
    const store = new HybridFlowStore(createMemoryStore(), () => 1700000000000)

    const initial = store.listPresets()
    expect(initial).toHaveLength(BUILTIN_HYBRID_FLOW_PRESETS.length)
    expect(initial.every((item) => item.builtin)).toBe(true)

    const created = store.savePreset({
      name: '日志去重脱敏',
      description: '本地去重并脱敏',
      steps: [
        { kind: 'deterministic', tool: 'lines', options: { unique: true } },
        { kind: 'redact' }
      ]
    })
    expect(created.builtin).toBe(false)
    expect(store.getPreset(created.id)?.name).toBe('日志去重脱敏')

    const updated = store.savePreset({
      id: created.id,
      name: '日志去重脱敏 v2',
      steps: [{ kind: 'redact' }]
    })
    expect(updated.name).toBe('日志去重脱敏 v2')
    expect(store.listPresets()).toHaveLength(BUILTIN_HYBRID_FLOW_PRESETS.length + 1)

    expect(() =>
      store.savePreset({
        id: BUILTIN_HYBRID_FLOW_PRESETS[0].id,
        name: '篡改内置',
        steps: [{ kind: 'redact' }]
      })
    ).toThrow('内置预设不允许直接覆盖')

    expect(() => store.deletePreset(BUILTIN_HYBRID_FLOW_PRESETS[0].id)).toThrow('内置预设不可删除')
    expect(store.deletePreset(created.id)).toBe(true)
    expect(store.deletePreset(created.id)).toBe(false)
  })
})

describe('AgentContextDispatcher 与设备级存储路由', () => {
  it('buildAgentContextEnvelope 默认脱敏密钥并附带来源窗口上下文，关闭脱敏时保留原文', () => {
    const rawSecret = 'sk-proj-9999888877776666555544443333'
    const redactedEnv = buildAgentContextEnvelope({
      text: `OPENAI_API_KEY=${rawSecret}\nTypeError: Cannot read properties of undefined`,
      activeWindow: { app: 'Code.exe', title: 'app.ts - Visual Studio Code', path: 'C:\\repo' },
      actionPrompt: '请定位空指针异常'
    })

    expect(redactedEnv.redacted).toBe(true)
    expect(redactedEnv.content).toContain('请定位空指针异常')
    expect(redactedEnv.content).toContain('来源应用: Code.exe')
    expect(redactedEnv.content).toContain('CAI Data Guard')
    expect(redactedEnv.content).not.toContain(rawSecret)

    const rawEnv = buildAgentContextEnvelope({
      text: `OPENAI_API_KEY=${rawSecret}`,
      redactSecrets: false
    })
    expect(rawEnv.redacted).toBe(false)
    expect(rawEnv.content).toContain(rawSecret)
  })

  it('listTargets 应优先推荐“已安装 + 额度充足”的 Agent，dispatch 应脱敏写入剪贴板并唤醒客户端', async () => {
    const updatesSnapshot = {
      checkedAt: Date.now(),
      rows: [
        {
          id: 'chatgpt',
          name: 'Codex',
          installedVersion: '0.1.0',
          latestVersion: '0.1.0',
          status: 'up-to-date',
          hasUpdate: false
        },
        {
          id: 'antigravity',
          name: 'Antigravity',
          installedVersion: '1.0.0',
          latestVersion: '1.0.0',
          status: 'up-to-date',
          hasUpdate: false
        }
      ]
    } as unknown as AgentUpdatesSnapshot

    const quotas = createQuotaStates({
      antigravity: {
        status: 'ready',
        reading: {
          checkedAt: Date.now(),
          metrics: [{ label: 'Gemini 5h', remaining: '82', unit: '%' }]
        }
      },
      codex: {
        status: 'sign-in-required',
        reading: null
      }
    })

    let copiedText = ''
    const launchAgentApp = vi.fn(async () => true)
    const showToast = vi.fn()

    const dispatcher = new AgentContextDispatcher({
      getUpdatesSnapshot: async () => updatesSnapshot,
      getQuotaStates: async () => quotas,
      writeClipboardText: (text) => {
        copiedText = text
        return true
      },
      launchAgentApp,
      showToast
    })

    const targets = await dispatcher.listTargets()
    expect(targets[0].id).toBe('antigravity')
    expect(targets[0].recommended).toBe(true)
    expect(targets[0].quotaSummary).toContain('82%')
    expect(targets.filter((item) => item.recommended)).toHaveLength(1)

    const rawSecret = 'sk-live-secret1234567890abcdef123456'
    const dispatchRes = await dispatcher.dispatch({
      targetId: 'antigravity',
      text: `token=${rawSecret}\nfix build error`,
      activeWindow: { app: 'WindowsTerminal.exe', title: 'pwsh' }
    })

    expect(dispatchRes.success).toBe(true)
    expect(dispatchRes.redacted).toBe(true)
    expect(dispatchRes.launched).toBe(true)
    expect(copiedText).not.toContain(rawSecret)
    expect(copiedText).toContain('[REDACTED_SECRET]')
    expect(copiedText).toContain('来源应用: WindowsTerminal.exe')
    expect(launchAgentApp).toHaveBeenCalledWith('antigravity')
    expect(showToast).toHaveBeenCalledTimes(1)
  })

  it('ZTOOLS/hybrid-flows 必须路由到 device 本地库且禁止同步到账户镜像', () => {
    expect(getStorageScopeForKey('ZTOOLS/hybrid-flows')).toBe('device')
    expect(isAccountSyncDoc('ZTOOLS/hybrid-flows')).toBe(false)
  })

  it('内置 MCP 工具 cai_hybrid_flow_list (R0) 与 cai_hybrid_flow_run (R1) 应按预设安全暴露混合处理流', async () => {
    const store = new HybridFlowStore(createMemoryStore(), () => 1700000000000)
    const custom = store.savePreset({
      name: 'MCP 去重脱敏',
      description: '去重并脱敏密钥',
      steps: [
        { kind: 'deterministic', tool: 'lines', options: { trim: true, unique: true } },
        { kind: 'redact' }
      ]
    })

    const tools = createFlowBuiltinTools({
      readSavedFlowsDoc: () => null,
      hybridFlow: {
        listPresets: () => store.listPresets(),
        runPreset: async ({ text, presetId }, signal) => {
          const preset = store.getPreset(presetId)
          if (!preset) throw new Error('未找到预设')
          return await runHybridFlow(
            text,
            preset.steps,
            { aiCaller: vi.fn<HybridFlowAiCaller>() },
            signal
          )
        }
      }
    })

    const listTool = tools.find((tool) => tool.name === 'cai_hybrid_flow_list')
    const runTool = tools.find((tool) => tool.name === 'cai_hybrid_flow_run')
    expect(listTool?.riskLevel).toBe('R0')
    expect(runTool?.riskLevel).toBe('R1')

    const listed = (await listTool!.handler(
      {},
      { clientId: 'c1', clientDisplayName: 'Agent' }
    )) as {
      presets: Array<{ id: string; name: string }>
    }
    expect(listed.presets.some((item) => item.id === custom.id)).toBe(true)

    const rawSecret = 'sk-proj-mcp1234567890abcdefghijklmnop'
    const runOut = (await runTool!.handler(
      { text: `dup\ndup\nkey=${rawSecret}`, presetId: custom.id },
      { clientId: 'c1', clientDisplayName: 'Agent' }
    )) as { output: string; redactedAny: boolean; presetName: string }

    expect(runOut.presetName).toBe('MCP 去重脱敏')
    expect(runOut.redactedAny).toBe(true)
    expect(runOut.output).toBe('dup\nkey=[REDACTED_SECRET]')
    expect(runOut.output).not.toContain(rawSecret)

    const missingOut = (await runTool!.handler(
      { text: 'hello', presetId: 'non-existent' },
      { clientId: 'c1', clientDisplayName: 'Agent' }
    )) as { isError?: boolean }
    expect(missingOut.isError).toBe(true)
  })
})
