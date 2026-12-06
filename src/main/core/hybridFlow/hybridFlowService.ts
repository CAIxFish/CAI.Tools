import { normalizeAiModelCapabilities } from '../../../shared/aiProviderShared'
import type {
  HybridFlowPreset,
  HybridFlowRunResult,
  HybridFlowStep
} from '../../../shared/hybridFlow/hybridFlowTypes'
import { createAdapter } from '../../api/plugin/aiProtocol/adapters'
import databaseAPI from '../../api/shared/database'
import { streamSingleAiProtocolChat } from '../aiChatTransport'
import aiProviderService from '../aiProviderService'
import { HybridFlowStore, runHybridFlow, type HybridFlowAiCaller } from './hybridFlowEngine'

const flowStore = new HybridFlowStore({
  get: <T = unknown>(key: string) => (databaseAPI.dbGet(key) as T | null) ?? null,
  put: <T = unknown>(key: string, value: T) => {
    databaseAPI.dbPut(key, value)
  }
})

/**
 * 复用 CAI 本机 BYOK AI 供应商执行单个 AI 节点（凭据严格留在主进程）。
 * @returns HybridFlowAiCaller 实现函数。
 */
export function createLocalByokAiCaller(): HybridFlowAiCaller {
  return async ({ input, step, signal }) => {
    const resolved = aiProviderService.resolveModel(step.modelRef)
    if (!resolved || !resolved.provider.apiKey.trim()) {
      throw new Error('未配置可用的本机 AI 模型，请先在「AI 模型」设置中配置供应商与密钥')
    }

    const capabilities = normalizeAiModelCapabilities(resolved.model)
    const messages = [
      ...(step.systemPrompt ? [{ role: 'system' as const, content: step.systemPrompt }] : []),
      { role: 'user' as const, content: `${step.prompt}\n\n${input}` }
    ]

    const result = await streamSingleAiProtocolChat(
      createAdapter(resolved.provider),
      resolved.model.modelId,
      {
        messages,
        maxTokens: step.maxTokens ?? 2048,
        timeout: 30_000,
        temperature: step.temperature,
        modelReasoning: capabilities.reasoning,
        modelTemperature: capabilities.temperature
      },
      signal,
      () => undefined
    )

    return {
      content: (result.content || '').trim(),
      modelUsed: `${resolved.provider.name} / ${resolved.model.modelId}`
    }
  }
}

/**
 * 宿主混合处理流服务门面。
 */
export const hybridFlowService = {
  /**
   * 列出全部内置与用户自定义混合处理流预设。
   * @returns 预设数组。
   */
  listPresets: (): HybridFlowPreset[] => flowStore.listPresets(),

  /**
   * 保存自定义混合处理流预设。
   * @param input 预设定义。
   * @returns 保存后的预设。
   */
  savePreset: (input: {
    id?: string
    name: string
    description?: string
    steps: HybridFlowStep[]
  }): HybridFlowPreset => flowStore.savePreset(input),

  /**
   * 删除自定义混合处理流预设。
   * @param id 预设 ID。
   * @returns 是否成功删除。
   */
  deletePreset: (id: string): boolean => flowStore.deletePreset(id),

  /**
   * 按预设 ID 或显式步骤链执行混合处理流。
   * @param params 原文及预设 ID / 步骤链。
   * @param signal 可选取消信号。
   * @returns 执行结果与步骤轨迹。
   */
  run: async (
    params: { text: string; presetId?: string; steps?: HybridFlowStep[] },
    signal?: AbortSignal
  ): Promise<HybridFlowRunResult> => {
    const resolvedSteps = params.presetId
      ? flowStore.getPreset(params.presetId)?.steps
      : params.steps
    if (!resolvedSteps || resolvedSteps.length === 0) {
      throw new Error(params.presetId ? `未找到混合处理流: ${params.presetId}` : '缺少执行步骤')
    }
    return await runHybridFlow(
      params.text,
      resolvedSteps,
      { aiCaller: createLocalByokAiCaller() },
      signal
    )
  }
}
