import { describe, expect, it, vi } from 'vitest'
import type { AgentQuotaId, AgentQuotaState } from '../../src/shared/agentQuota'
import type { AgentUpdatesSnapshot } from '../../src/shared/agentUpdates'
import {
  AgentContextDispatcher,
  buildAgentContextEnvelope
} from '../../src/main/core/agentDispatcher/agentContextDispatcher'
import { getStorageScopeForKey, isAccountSyncDoc } from '../../src/main/core/storage/storageRouting'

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

  it.each(['hybrid-flows', 'dsh-plugins', 'dsh-plugin-credentials'])(
    '已移除功能的旧数据 %s 继续留在本机设备库',
    (key) => {
      const docId = `ZTOOLS/${key}`
      expect(getStorageScopeForKey(docId)).toBe('device')
      expect(isAccountSyncDoc(docId)).toBe(false)
    }
  )
})
