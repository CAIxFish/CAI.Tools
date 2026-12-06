import { randomUUID } from 'crypto'
import type {
  HybridAiStep,
  HybridFlowPreset,
  HybridFlowRunResult,
  HybridFlowStep,
  HybridFlowStepTrace
} from '../../../shared/hybridFlow/hybridFlowTypes'
import { HOST_STORAGE_KEYS } from '../../../shared/storageKeys'
import { runFlowStep } from '../mcp/builtinTools/stringFlowRunner'
import { redactSecretsInText } from '../mcp/mcpDataGuard'
import type { McpKeyValueStore } from '../mcp/mcpStorageAdapter'

const MAX_INPUT_CHARS = 262_144
const MAX_HYBRID_STEPS = 12
const DEFAULT_AI_TIMEOUT_MS = 30_000

/**
 * 混合处理流 AI 步骤执行回调契约（主进程由 BYOK aiProviderService 实现，单测可注入桩）。
 */
export type HybridFlowAiCaller = (params: {
  input: string
  step: HybridAiStep
  signal: AbortSignal
}) => Promise<{ content: string; modelUsed: string }>

/**
 * 执行混合处理流所需的依赖项。
 */
export interface HybridFlowRunDeps {
  aiCaller: HybridFlowAiCaller
  now?: () => number
  aiTimeoutMs?: number
}

/**
 * 随应用内置的 3 条高频「确定性 + 本地脱敏 + BYOK AI」混合处理流预设。
 */
export const BUILTIN_HYBRID_FLOW_PRESETS: HybridFlowPreset[] = [
  {
    id: 'hybrid-redact-explain-log',
    name: '脱敏并分析报错',
    description: '先本地脱敏密钥与凭据，再调用本机 AI 定位根因并给出排查步骤',
    builtin: true,
    steps: [
      { kind: 'redact' },
      {
        kind: 'ai',
        systemPrompt:
          '你是资深系统排障工程师。请用简洁中文分析下方已脱敏日志或报错：1) 一句话根因；2) 最可能的触发条件；3) 按优先级列出 2-3 条可执行排查动作。',
        prompt: '请分析以下报错或日志上下文：'
      }
    ]
  },
  {
    id: 'hybrid-clean-sql-summary',
    name: '清洗转 SQL 并摘要',
    description: '本地毫秒级去重清洗并拼装 SQL IN 列表，附带 AI 生成的数据条数与使用提示',
    builtin: true,
    steps: [
      { kind: 'deterministic', tool: 'lines', options: { trim: true, unique: true } },
      { kind: 'deterministic', tool: 'sql', options: { mode: 'auto', wrap: true } },
      {
        kind: 'ai',
        systemPrompt:
          '保留用户提供的 SQL IN 列表原文，并在其下方用 2 行简洁中文说明元素数量、数据类型特征及查询性能注意事项。',
        prompt: '以下为清洗后的 SQL IN 列表：'
      }
    ]
  },
  {
    id: 'hybrid-redact-translate-zh',
    name: '脱敏并专业译中',
    description: '本地先脱敏敏感凭据，再保留代码块与技术术语准确译为简体中文',
    builtin: true,
    steps: [
      { kind: 'redact' },
      {
        kind: 'ai',
        systemPrompt:
          '你是专业技术文档翻译。将输入文本准确、自然地翻译为简体中文；保持代码、标识符、命令和 [REDACTED_SECRET] 占位符原样不翻译，只输出译文。',
        prompt: '请翻译以下内容：'
      }
    ]
  }
]

/**
 * 顺序执行包含确定性转换、本地脱敏与 BYOK AI 节点的混合处理流（不落盘任何原文与结果）。
 * @param text 起始原文。
 * @param steps 混合处理步骤链（1 至 12 步）。
 * @param deps AI 调用器、时钟与超时依赖。
 * @param signal 可选外部取消信号。
 * @returns 最终输出、逐步耗时轨迹及脱敏命中标记。
 * @throws 输入超限、步骤非法、被取消或任一步骤执行失败时抛出错误。
 */
export async function runHybridFlow(
  text: string,
  steps: HybridFlowStep[],
  deps: HybridFlowRunDeps,
  signal?: AbortSignal
): Promise<HybridFlowRunResult> {
  if (typeof text !== 'string') {
    throw new Error('处理流输入必须为文本字符串')
  }
  if (text.length > MAX_INPUT_CHARS) {
    throw new Error(`输入文本超过上限（最多 ${MAX_INPUT_CHARS} 字符）`)
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error('混合处理流至少需要一个步骤')
  }
  if (steps.length > MAX_HYBRID_STEPS) {
    throw new Error(`混合处理流最多支持 ${MAX_HYBRID_STEPS} 个步骤`)
  }

  const getNow = deps.now ?? (() => Date.now())
  const aiTimeoutMs = deps.aiTimeoutMs ?? DEFAULT_AI_TIMEOUT_MS
  const startedAt = getNow()

  let current = text
  let redactedAny = false
  const stepResults: HybridFlowStepTrace[] = []

  for (let index = 0; index < steps.length; index++) {
    if (signal?.aborted) {
      throw new Error('混合处理流已被取消')
    }

    const step = steps[index]
    const stepStart = getNow()

    if (step.kind === 'deterministic') {
      current = runFlowStep(current, { tool: step.tool, options: step.options })
      stepResults.push({
        index,
        kind: 'deterministic',
        label: `本地步骤 · ${step.tool}`,
        durationMs: Math.max(0, getNow() - stepStart)
      })
      continue
    }

    if (step.kind === 'redact') {
      const redacted = redactSecretsInText(current)
      current = redacted.text
      if (redacted.redacted) redactedAny = true
      stepResults.push({
        index,
        kind: 'redact',
        label: '本地凭据脱敏',
        durationMs: Math.max(0, getNow() - stepStart),
        redacted: redacted.redacted
      })
      continue
    }

    if (step.kind === 'ai') {
      // 为每个 AI 步骤绑定独立超时，并与外部取消信号联动，防止网络悬挂。
      const stepController = new AbortController()
      const onExternalAbort = (): void => stepController.abort()
      signal?.addEventListener('abort', onExternalAbort, { once: true })
      const timer = setTimeout(() => stepController.abort(), aiTimeoutMs)

      try {
        const aiResult = await deps.aiCaller({
          input: current,
          step,
          signal: stepController.signal
        })
        current = aiResult.content
        stepResults.push({
          index,
          kind: 'ai',
          label: `AI 节点 · ${aiResult.modelUsed}`,
          durationMs: Math.max(0, getNow() - stepStart),
          modelUsed: aiResult.modelUsed
        })
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onExternalAbort)
      }
      continue
    }

    throw new Error('未知的混合处理流步骤类型')
  }

  return {
    output: current,
    stepResults,
    totalDurationMs: Math.max(0, getNow() - startedAt),
    redactedAny
  }
}

/**
 * 管理内置与用户自定义混合处理流预设（仅保存步骤规则，绝不保存原文与运行结果）。
 */
export class HybridFlowStore {
  /**
   * 构造混合处理流存储器。
   * @param store 底层设备键值存储。
   * @param now 可注入时钟。
   */
  constructor(
    private readonly store: McpKeyValueStore,
    private readonly now: () => number = () => Date.now()
  ) {}

  /**
   * 列出全部内置预设与用户自定义预设。
   * @returns 预设列表（内置排在前面）。
   */
  public listPresets(): HybridFlowPreset[] {
    return [
      ...BUILTIN_HYBRID_FLOW_PRESETS.map((item) => structuredClone(item)),
      ...this.readCustomPresets()
    ]
  }

  /**
   * 按 ID 查找指定预设。
   * @param id 预设唯一标识。
   * @returns 匹配的预设或 null。
   */
  public getPreset(id: string): HybridFlowPreset | null {
    return this.listPresets().find((item) => item.id === id) ?? null
  }

  /**
   * 新增或更新一条用户自定义混合处理流预设（内置预设不可覆盖）。
   * @param input 预设名称、描述与步骤数组。
   * @returns 保存后的预设对象。
   * @throws 名称/步骤非法或试图修改内置预设时抛出错误。
   */
  public savePreset(input: {
    id?: string
    name: string
    description?: string
    steps: HybridFlowStep[]
  }): HybridFlowPreset {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name) throw new Error('处理流名称不能为空')
    if (
      !Array.isArray(input.steps) ||
      input.steps.length === 0 ||
      input.steps.length > MAX_HYBRID_STEPS
    ) {
      throw new Error(`处理流步骤数必须在 1-${MAX_HYBRID_STEPS} 之间`)
    }
    if (input.id && BUILTIN_HYBRID_FLOW_PRESETS.some((item) => item.id === input.id)) {
      throw new Error('内置预设不允许直接覆盖，请另存为自定义流')
    }

    const custom = this.readCustomPresets()
    const now = this.now()
    const targetId = input.id || `hybrid_custom_${randomUUID().slice(0, 8)}`
    const existingIdx = custom.findIndex((item) => item.id === targetId)

    const next: HybridFlowPreset = {
      id: targetId,
      name: name.slice(0, 48),
      description: (input.description || '').trim().slice(0, 160),
      builtin: false,
      steps: structuredClone(input.steps),
      createdAt: existingIdx >= 0 ? (custom[existingIdx].createdAt ?? now) : now,
      updatedAt: now
    }

    if (existingIdx >= 0) {
      custom[existingIdx] = next
    } else {
      custom.push(next)
    }

    this.store.put(HOST_STORAGE_KEYS.hybridFlows, custom)
    return next
  }

  /**
   * 删除一条用户自定义预设（拒绝删除内置预设）。
   * @param id 预设标识。
   * @returns 删除成功返回 true。
   * @throws 试图删除内置预设时抛出错误。
   */
  public deletePreset(id: string): boolean {
    if (BUILTIN_HYBRID_FLOW_PRESETS.some((item) => item.id === id)) {
      throw new Error('内置预设不可删除')
    }
    const custom = this.readCustomPresets()
    const filtered = custom.filter((item) => item.id !== id)
    if (filtered.length === custom.length) return false
    this.store.put(HOST_STORAGE_KEYS.hybridFlows, filtered)
    return true
  }

  /**
   * 读取用户自定义预设列表。
   * @returns 合法自定义预设数组。
   */
  private readCustomPresets(): HybridFlowPreset[] {
    const raw = this.store.get<unknown>(HOST_STORAGE_KEYS.hybridFlows)
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (item): item is HybridFlowPreset =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as HybridFlowPreset).id === 'string' &&
        typeof (item as HybridFlowPreset).name === 'string' &&
        Array.isArray((item as HybridFlowPreset).steps)
    )
  }
}
