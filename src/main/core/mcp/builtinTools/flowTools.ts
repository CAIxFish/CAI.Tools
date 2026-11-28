import type {
  HybridFlowPreset,
  HybridFlowRunResult
} from '../../../../shared/hybridFlow/hybridFlowTypes'
import type { BuiltinMcpToolDefinition } from '../mcpToolRegistry'
import {
  BUILTIN_FLOW_TOOL_NAMES,
  parseSavedFlowsDoc,
  runFlowChain,
  type FlowStepInput
} from './stringFlowRunner'

const MAX_FLOW_TEXT_CHARS = 262144

/**
 * 混合处理流工具适配器（将用户配置好的确定性 + 本地脱敏 + BYOK AI 流按预设暴露给外部 Agent）。
 */
export interface McpHybridFlowAdapter {
  listPresets(): HybridFlowPreset[]
  runPreset(
    params: { text: string; presetId: string },
    signal?: AbortSignal
  ): Promise<HybridFlowRunResult>
}

/**
 * 字符串处理流工具所需的数据源适配器。
 */
export interface McpFlowAdapter {
  readSavedFlowsDoc(): unknown
  hybridFlow?: McpHybridFlowAdapter
}

/**
 * 构建确定性处理流域与混合处理流的内置 MCP 工具定义。
 * @param adapter 已保存处理流文档读取适配器与可选混合处理流适配器。
 * @returns 内置工具定义数组。
 */
export function createFlowBuiltinTools(adapter: McpFlowAdapter): BuiltinMcpToolDefinition[] {
  const tools: BuiltinMcpToolDefinition[] = [
    {
      name: 'cai_flow_list',
      description: '列出用户在字符串工具中保存的常用处理流预设（仅元数据与步骤摘要）。',
      riskLevel: 'R0',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {}
      },
      handler: async () => {
        const flows = parseSavedFlowsDoc(adapter.readSavedFlowsDoc())
        return {
          flows: flows.map((flow) => ({
            id: flow.id,
            name: flow.name,
            steps: flow.steps.map((step) => ({ tool: step.tool, options: step.options }))
          })),
          availableTools: [...BUILTIN_FLOW_TOOL_NAMES]
        }
      }
    },
    {
      name: 'cai_flow_run',
      description:
        '对输入文本执行已保存的处理流预设或临时确定性步骤链（纯本地执行，不保存输入历史）。',
      riskLevel: 'R0',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string', maxLength: MAX_FLOW_TEXT_CHARS },
          flowId: { type: 'string', minLength: 1, maxLength: 128 },
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 12,
            items: {
              type: 'object',
              required: ['tool'],
              properties: {
                tool: { type: 'string', minLength: 1, maxLength: 64 },
                options: { type: 'object' }
              }
            }
          }
        }
      },
      handler: async (args) => {
        if (typeof args.text !== 'string') {
          return {
            content: [{ type: 'text', text: '缺少待处理的 text 字符串参数' }],
            isError: true
          }
        }
        if (args.text.length > MAX_FLOW_TEXT_CHARS) {
          return {
            content: [{ type: 'text', text: `输入文本超过上限 (${MAX_FLOW_TEXT_CHARS} 字符)` }],
            isError: true
          }
        }

        let targetSteps: FlowStepInput[] | null = null
        let flowName: string | undefined

        if (typeof args.flowId === 'string' && args.flowId.trim()) {
          const savedFlows = parseSavedFlowsDoc(adapter.readSavedFlowsDoc())
          const matched = savedFlows.find((item) => item.id === args.flowId)
          if (!matched) {
            return {
              content: [{ type: 'text', text: `未找到处理流预设: ${args.flowId}` }],
              isError: true
            }
          }
          targetSteps = matched.steps
          flowName = matched.name
        } else if (Array.isArray(args.steps) && args.steps.length > 0) {
          targetSteps = args.steps.filter(
            (step): step is FlowStepInput =>
              Boolean(step) &&
              typeof step === 'object' &&
              typeof (step as FlowStepInput).tool === 'string'
          )
        }

        if (!targetSteps || targetSteps.length === 0) {
          return {
            content: [{ type: 'text', text: '必须提供有效的 flowId 或 steps 步骤数组' }],
            isError: true
          }
        }

        try {
          const output = runFlowChain(args.text, targetSteps)
          return {
            output,
            stepCount: targetSteps.length,
            ...(flowName ? { flowName } : {})
          }
        } catch (error) {
          return {
            content: [
              {
                type: 'text',
                text: error instanceof Error ? error.message : '执行处理流失败'
              }
            ],
            isError: true
          }
        }
      }
    }
  ]

  if (adapter.hybridFlow) {
    const hybrid = adapter.hybridFlow
    tools.push(
      {
        name: 'cai_hybrid_flow_list',
        description:
          '列出本机内置及用户自定义的混合处理流预设（确定性转换 + 本地凭据脱敏 + BYOK AI，仅返回元数据与步骤类型摘要）。',
        riskLevel: 'R0',
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        },
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {}
        },
        handler: async () => {
          const presets = hybrid.listPresets()
          return {
            presets: presets.map((preset) => ({
              id: preset.id,
              name: preset.name,
              description: preset.description,
              builtin: preset.builtin,
              stepCount: preset.steps.length,
              stepKinds: preset.steps.map((step) =>
                step.kind === 'deterministic' ? `deterministic:${step.tool}` : step.kind
              )
            }))
          }
        }
      },
      {
        name: 'cai_hybrid_flow_run',
        description:
          '按预设 ID 执行本机混合处理流（支持零 Token 确定性清洗、本地密钥脱敏与本机 BYOK AI 推理；仅允许调用已配置预设，不接受任意 Prompt 注入）。',
        riskLevel: 'R1',
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true
        },
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['text', 'presetId'],
          properties: {
            text: { type: 'string', maxLength: MAX_FLOW_TEXT_CHARS },
            presetId: { type: 'string', minLength: 1, maxLength: 128 }
          }
        },
        handler: async (args, context) => {
          if (typeof args.text !== 'string') {
            return {
              content: [{ type: 'text', text: '缺少待处理的 text 字符串参数' }],
              isError: true
            }
          }
          if (args.text.length > MAX_FLOW_TEXT_CHARS) {
            return {
              content: [{ type: 'text', text: `输入文本超过上限 (${MAX_FLOW_TEXT_CHARS} 字符)` }],
              isError: true
            }
          }
          const presetId = typeof args.presetId === 'string' ? args.presetId.trim() : ''
          if (!presetId) {
            return {
              content: [{ type: 'text', text: '必须提供有效的 presetId 预设标识' }],
              isError: true
            }
          }

          const preset = hybrid.listPresets().find((item) => item.id === presetId)
          if (!preset) {
            return {
              content: [{ type: 'text', text: `未找到混合处理流预设: ${presetId}` }],
              isError: true
            }
          }

          try {
            const result = await hybrid.runPreset({ text: args.text, presetId }, context.signal)
            return {
              presetId,
              presetName: preset.name,
              output: result.output,
              redactedAny: result.redactedAny,
              totalDurationMs: result.totalDurationMs,
              stepResults: result.stepResults
            }
          } catch (error) {
            return {
              content: [
                {
                  type: 'text',
                  text: error instanceof Error ? error.message : '执行混合处理流失败'
                }
              ],
              isError: true
            }
          }
        }
      }
    )
  }

  return tools
}
