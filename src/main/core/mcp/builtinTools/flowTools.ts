import type { BuiltinMcpToolDefinition } from '../mcpToolRegistry'
import {
  BUILTIN_FLOW_TOOL_NAMES,
  parseSavedFlowsDoc,
  runFlowChain,
  type FlowStepInput
} from './stringFlowRunner'

const MAX_FLOW_TEXT_CHARS = 262144

/**
 * 字符串处理流工具所需的数据源适配器。
 */
export interface McpFlowAdapter {
  readSavedFlowsDoc(): unknown
}

/**
 * 构建字符串处理流的内置 MCP 工具定义。
 * @param adapter 已保存字符串处理流的文档读取适配器。
 * @returns 内置工具定义数组。
 */
export function createFlowBuiltinTools(adapter: McpFlowAdapter): BuiltinMcpToolDefinition[] {
  // 只读取字符串工具的已保存流程。
  return [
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
}
