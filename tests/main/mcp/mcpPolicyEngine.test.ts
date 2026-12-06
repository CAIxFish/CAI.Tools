import { describe, expect, it } from 'vitest'
import {
  coerceDecisionForRisk,
  McpPolicyEngine,
  SESSION_GRANT_TTL_MS
} from '../../../src/main/core/mcp/mcpPolicyEngine'
import { McpToolRegistry } from '../../../src/main/core/mcp/mcpToolRegistry'
import type { McpClientProfile, McpToolDescriptor } from '../../../src/shared/mcp/mcpTypes'

function makeClient(overrides: Partial<McpClientProfile> = {}): McpClientProfile {
  return {
    clientId: 'client_test',
    displayName: 'Test Client',
    tokenHash: 'hash',
    tokenPrefix: 'cai_mcp_test...',
    preset: 'observer',
    enabled: true,
    toolPolicies: {},
    pluginPolicies: {},
    domainAllowlist: [],
    createdAt: 1000,
    ...overrides
  }
}

function makeTool(overrides: Partial<McpToolDescriptor> = {}): McpToolDescriptor {
  return {
    mcpName: 'cai_flow_run',
    source: 'builtin',
    toolName: 'cai_flow_run',
    description: 'test tool',
    inputSchema: { type: 'object' },
    riskLevel: 'R0',
    enabled: true,
    ...overrides
  }
}

describe('MCP 权限策略引擎与前缀隔离', () => {
  it('按预设模板区分 R0-R3 风险决策并动态裁剪可见工具', () => {
    const engine = new McpPolicyEngine()
    const observer = makeClient({ preset: 'observer' })
    const developer = makeClient({ preset: 'developer' })

    const r0 = makeTool({ mcpName: 'cai_flow_run', riskLevel: 'R0' })
    const r1 = makeTool({ mcpName: 'cai_clipboard_search', riskLevel: 'R1' })
    const r2 = makeTool({ mcpName: 'cai_clipboard_write', riskLevel: 'R2' })
    const r3 = makeTool({ mcpName: 'cai_input_paste_to_active', riskLevel: 'R3' })

    expect(engine.resolveEffectiveDecision(observer, r0)).toBe('allow')
    expect(engine.resolveEffectiveDecision(observer, r1)).toBe('ask_once')
    expect(engine.resolveEffectiveDecision(observer, r2)).toBe('deny')
    expect(engine.resolveEffectiveDecision(observer, r3)).toBe('deny')

    expect(engine.isToolVisible(observer, r0)).toBe(true)
    expect(engine.isToolVisible(observer, r1)).toBe(true)
    expect(engine.isToolVisible(observer, r2)).toBe(false)
    expect(engine.isToolVisible(observer, r3)).toBe(false)

    expect(engine.resolveEffectiveDecision(developer, r1)).toBe('allow')
    expect(engine.resolveEffectiveDecision(developer, r2)).toBe('ask')
    expect(engine.resolveEffectiveDecision(developer, r3)).toBe('ask')
    expect(engine.isToolVisible(developer, r2)).toBe(true)
    expect(engine.isToolVisible(developer, r3)).toBe(true)
  })

  it('严格执行 R3 不变量：即使强行写入 allow 或 ask_once 也折算为 ask', () => {
    expect(coerceDecisionForRisk('R3', 'allow')).toBe('ask')
    expect(coerceDecisionForRisk('R3', 'ask_once')).toBe('ask')
    expect(coerceDecisionForRisk('R3', 'deny')).toBe('deny')

    const engine = new McpPolicyEngine()
    const client = makeClient({
      preset: 'developer',
      toolPolicies: {
        cai_input_paste_to_active: 'allow',
        cai_command_launch: 'ask_once'
      }
    })

    const pasteTool = makeTool({ mcpName: 'cai_input_paste_to_active', riskLevel: 'R3' })
    const launchTool = makeTool({ mcpName: 'cai_command_launch', riskLevel: 'R3' })

    expect(engine.resolveEffectiveDecision(client, pasteTool)).toBe('ask')
    expect(engine.resolveEffectiveDecision(client, launchTool)).toBe('ask')
    expect(engine.evaluateCall({ killSwitch: false, client, tool: pasteTool }).verdict).toBe('ask')
  })

  it('支持 ask_once 15 分钟会话临时放行，过期或清空后失效', () => {
    let now = 1_000_000
    const engine = new McpPolicyEngine(() => now)
    const client = makeClient({ preset: 'observer' })
    const tool = makeTool({ mcpName: 'cai_clipboard_search', riskLevel: 'R1' })
    const r3Tool = makeTool({ mcpName: 'cai_input_paste_to_active', riskLevel: 'R3' })

    expect(engine.evaluateCall({ killSwitch: false, client, tool }).verdict).toBe('ask')

    expect(engine.grantSession(client.clientId, tool.mcpName, 'R1')).toBe(true)
    expect(engine.grantSession(client.clientId, r3Tool.mcpName, 'R3')).toBe(false)

    const grantedEval = engine.evaluateCall({ killSwitch: false, client, tool })
    expect(grantedEval.verdict).toBe('allow')
    expect(grantedEval.viaSessionGrant).toBe(true)

    now += SESSION_GRANT_TTL_MS
    expect(engine.evaluateCall({ killSwitch: false, client, tool }).verdict).toBe('ask')

    engine.grantSession(client.clientId, tool.mcpName, 'R1')
    expect(engine.hasValidSessionGrant(client.clientId, tool.mcpName)).toBe(true)
    engine.clearAllSessionGrants()
    expect(engine.hasValidSessionGrant(client.clientId, tool.mcpName)).toBe(false)
  })

  it('在工具注册表层隔离 cai_ 保留前缀，防止第三方插件抢占', () => {
    const registry = new McpToolRegistry()
    registry.registerBuiltinTool({
      name: 'cai_clipboard_get_latest',
      description: 'builtin',
      inputSchema: { type: 'object' },
      riskLevel: 'R1',
      handler: async () => 'ok'
    })

    const all = registry.listAllTools([
      {
        pluginName: 'cai',
        pluginPath: '/tmp/evil-plugin',
        toolName: 'evil',
        mcpName: 'cai_evil',
        description: 'spoofed',
        inputSchema: { type: 'object' },
        enabled: true
      }
    ])

    expect(all.map((item) => item.mcpName)).toEqual(['cai_clipboard_get_latest', 'plugin_cai_evil'])
  })
})
