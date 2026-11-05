import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import aiProviderService from '../aiProviderService'
import { createAdapter } from '../../api/plugin/aiProtocol/adapters'
import {
  streamSingleAiProtocolChat,
  type AiChatMessage,
  type AiTextContentPart,
  type AiImageContentPart
} from '../aiChatTransport'
import {
  normalizeAiModelCapabilities,
  type AiApiFormat,
  type AiProvider,
  type AiProviderModel
} from '../../../shared/aiProviderShared'

/** 上游独立 AI 门面；设置、密钥和余额仍由该门面独立持有，仅作只读回退。 */
export interface DshPetFallbackAi {
  currentSelection(): { provider: string; model: string }
  listProviders(): Array<{ id: string; name: string }>
  listModels(provider: string): Promise<Array<{ id: string; name: string }>>
  resolveModelInfo(provider?: string, model?: string, signal?: AbortSignal): Promise<unknown>
  stream(options: unknown): AsyncIterable<{ type: 'text'; text: string }>
  getSettings(): unknown
  saveSettings(input: unknown): Promise<unknown>
  testConnection(input: unknown): Promise<unknown>
  discoverModels(input: unknown): Promise<unknown>
  queryBalance(): Promise<unknown>
  balanceAuth(): { provider: string; apiKey: string }
  isReady(): boolean
  dispose(): void
}

export interface DshPetModelServiceOptions {
  fallback: DshPetFallbackAi
  /** 仅解析附件库已保存的 ID；不得由页面直接指定路径。 */
  imagePath?: (attachmentId: string) => string | undefined
}

const CAI_PROVIDER = 'cai'
const MAX_INPUT = 32_768
const MAX_OUTPUT = 16_384
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** 旧设置页的兼容默认值；只稳定字段形状，不参与任何能力判断。 */
const COMPAT_WHISPER_INTERVAL_SEC = 300
const COMPAT_MAX_TOKENS = 1024
const COMPAT_TIMEOUT_MS = 30_000

/** 余额服务商映射；按供应商名称与地址中的已知标识归类，映射不到返回空串。 */
const BALANCE_PROVIDER_HINTS: ReadonlyArray<readonly [string, string]> = [
  ['deepseek', 'deepseek-official'],
  ['opencode', 'opencode-go'],
  ['commandcode', 'commandcode'],
  ['command-code', 'commandcode']
]

/** 旧页只读错误的稳定错误码；页面与服务端据此区分“拒绝写入”而非普通失败。 */
const SETTINGS_READONLY_CODE = 'settings-readonly'

/**
 * 构造旧设置页的只读拒绝错误，避免兼容页改写 CAI 全局模型顺序。
 * @returns 带稳定错误码且不含任何凭据的错误。
 */
function settingsReadonlyError(): Error & { code: string } {
  const error = new Error('本页为只读：模型与密钥在 CAI 设置中管理') as Error & { code: string }
  error.code = SETTINGS_READONLY_CODE
  return error
}

/**
 * 把 CAI 供应商映射为引擎认识的余额服务商。
 * @param provider 当前 CAI 供应商。
 * @returns 余额服务商标识；映射不到时为空串，轮询直接跳过。
 */
function balanceProviderFor(provider: Pick<AiProvider, 'name' | 'apiUrl'>): string {
  const hint = `${provider.name} ${provider.apiUrl}`.toLowerCase()
  return BALANCE_PROVIDER_HINTS.find(([token]) => hint.includes(token))?.[1] ?? ''
}

/**
 * 把 CAI 接口格式收敛为旧设置页认识的协议名。
 * @param format 当前供应商接口格式。
 * @returns `anthropic` 或 `openai-compatible`。
 */
function publicProtocol(format: AiApiFormat): 'anthropic' | 'openai-compatible' {
  return format === 'anthropic-messages' ? 'anthropic' : 'openai-compatible'
}

/** 旧设置页公开视图；只含脱敏字段，不携带任何凭据。 */
interface DshPetPublicSettings {
  protocol: 'anthropic' | 'openai-compatible'
  baseUrl: string
  model: string
  balanceProvider: string
  automaticWhispers: boolean
  whisperIntervalSec: number
  maxTokens: number
  timeoutMs: number
  hasKey: boolean
  enabled: boolean
}

/**
 * 将 CAI 首选模型投影为旧设置页可读的脱敏设置。
 * @param provider 当前 CAI 供应商。
 * @param model 当前解析后的模型。
 * @returns 不含密钥、不读取设备库明文值的公开设置。
 */
function caiPublicSettings(provider: AiProvider, model: AiProviderModel): DshPetPublicSettings {
  return {
    protocol: publicProtocol(provider.apiFormat),
    baseUrl: provider.apiUrl,
    model: model.modelId,
    balanceProvider: balanceProviderFor(provider),
    // 旧键只做兼容展示，永远不参与门禁。
    automaticWhispers: false,
    whisperIntervalSec: COMPAT_WHISPER_INTERVAL_SEC,
    maxTokens: COMPAT_MAX_TOKENS,
    timeoutMs: COMPAT_TIMEOUT_MS,
    hasKey: provider.apiKey.trim().length > 0,
    enabled: true
  }
}

/**
 * 将未知输入收敛为普通对象，拒绝数组和原始值。
 * @param value 上游提供的未知值。
 * @returns 可读取字段的对象。
 */
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * 仅返回旧设置的公开字段，避免异常门面把凭据传给页面。
 * @param input 旧门面返回的设置。
 * @returns 不含凭据的设置对象。
 */
function legacyPublicSettings(input: unknown): Record<string, unknown> {
  const settings = record(input)
  // 仅复制确定公开的字段，不继承未知属性。
  return Object.fromEntries(
    [
      'protocol',
      'baseUrl',
      'model',
      'balanceProvider',
      'automaticWhispers',
      'whisperIntervalSec',
      'maxTokens',
      'timeoutMs',
      'hasKey',
      'enabled'
    ]
      .filter((key) => Object.hasOwn(settings, key))
      .map((key) => [key, settings[key]])
  )
}

/**
 * 转换有限文本及可信附件引用，不允许模型请求读取页面指定的文件路径。
 * @param raw 上游请求。
 * @param imagePath 仅由主进程提供的附件 ID 解析器。
 * @returns CAI 协议消息。
 * @throws 消息、附件或总输入超限时抛出安全错误。
 */
async function messagesFor(
  raw: Record<string, unknown>,
  imagePath: DshPetModelServiceOptions['imagePath']
): Promise<AiChatMessage[]> {
  const messages: AiChatMessage[] = []
  let chars = typeof raw.system === 'string' ? raw.system.length : 0
  if (chars > MAX_INPUT) throw new Error('桌宠模型输入过长')
  if (typeof raw.system === 'string') messages.push({ role: 'system', content: raw.system })
  if (!Array.isArray(raw.messages) || raw.messages.length > 64) throw new Error('桌宠模型消息无效')
  let images = 0
  // 仅转交正文和已保存附件；source、工具及其他宿主私有字段不进入模型。
  for (const value of raw.messages) {
    const message = record(value)
    if (message.role !== 'user' && message.role !== 'assistant')
      throw new Error('桌宠模型消息角色无效')
    if (typeof message.content === 'string') {
      chars += message.content.length
      messages.push({ role: message.role, content: message.content })
    } else {
      if (!Array.isArray(message.content) || message.content.length > 128)
        throw new Error('桌宠模型消息内容无效')
      const parts: Array<AiTextContentPart | AiImageContentPart> = []
      for (const value of message.content) {
        const part = record(value)
        if (part.type === 'text' && typeof part.text === 'string') {
          chars += part.text.length
          parts.push({ type: 'text', text: part.text })
        } else if (part.type === 'image') {
          const attachment = record(part.attachment)
          const id = attachment.attachmentId
          const mediaType = attachment.mediaType
          if (
            !imagePath ||
            typeof id !== 'string' ||
            !/^sha256:[a-f0-9]{64}$/.test(id) ||
            typeof mediaType !== 'string' ||
            !IMAGE_TYPES.has(mediaType) ||
            ++images > 4
          )
            throw new Error('桌宠图片附件无效')
          const file = imagePath(id)
          if (!file || !path.isAbsolute(file)) throw new Error('桌宠图片附件不存在')
          let data: Buffer
          try {
            const info = await stat(file)
            if (!info.isFile() || info.size > 2 * 1024 * 1024)
              throw new Error('invalid attachment size')
            data = await readFile(file)
            if (data.length > 2 * 1024 * 1024) throw new Error('invalid attachment size')
          } catch {
            // 文件系统原始错误可能含绝对路径，页面仅获得附件不可用的结论。
            throw new Error('桌宠图片附件不可用')
          }
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${mediaType};base64,${data.toString('base64')}` }
          })
        } else {
          throw new Error('桌宠模型消息包含不支持的内容')
        }
        if (chars > MAX_INPUT) throw new Error('桌宠模型输入过长')
      }
      messages.push({ role: message.role, content: parts })
    }
    if (chars > MAX_INPUT) throw new Error('桌宠模型输入过长')
  }
  return messages
}

/**
 * 包装模型服务：保留有效的旧独立选择，显式 CAI 选择始终可用。
 * @param options 独立模型服务及可信附件解析器。
 * @returns 与上游独立 AI 门面兼容的服务；CAI 凭据始终留在主进程。
 */
export function createDshPetModelService(options: DshPetModelServiceOptions): DshPetFallbackAi {
  const { fallback, imagePath } = options
  let disposed = false
  let active: AbortController | undefined
  let requests: number[] = []

  /**
   * 判断旧配置是否有用户绑定，不把临时暂停误认为用户选择了 CAI。
   * @returns 旧设置包含模型、地址或已保存凭据时为 true。
   */
  function hasLegacyBinding(): boolean {
    if (disposed) return false
    const settings = record(fallback.getSettings())
    // 仅查看已脱敏公开字段，空默认配置仍可使用 CAI。
    return (
      (typeof settings.model === 'string' && settings.model.trim().length > 0) ||
      (typeof settings.baseUrl === 'string' && settings.baseUrl.trim().length > 0) ||
      settings.hasKey === true
    )
  }

  /**
   * 读取具备本机密钥的 CAI 模型，不向外返回供应商对象。
   * @returns 可用模型选择。
   */
  function choices(): ReturnType<typeof aiProviderService.getModelChoices> {
    if (disposed) return []
    return aiProviderService.getModelChoices().filter(
      /**
       * 仅保留能在本进程解析出设备库密钥的选择。
       * @param choice CAI 仓库给出的模型选择。
       * @returns 该选择是否可用。
       */
      (choice) => {
        try {
          // 旧数据可能存在重复 ref；解析歧义按不可用处理，不阻断整个列表。
          return Boolean(aiProviderService.resolveModel(choice.value)?.provider.apiKey.trim())
        } catch {
          return false
        }
      }
    )
  }

  /**
   * 读取 CAI 首选模型及其供应商，凭据只留在主进程内部。
   * @returns 首选模型、供应商与模型元数据；未配置或已释放时为 null。
   */
  function caiSelection(): { ref: string; provider: AiProvider; model: AiProviderModel } | null {
    if (disposed) return null
    const choice = choices()[0]
    if (!choice) return null
    let resolved: ReturnType<typeof aiProviderService.resolveModel>
    try {
      resolved = aiProviderService.resolveModel(choice.value)
    } catch {
      // 选择值来自 CAI 仓库，解析失败说明数据异常，按不可用降级到只读回退。
      return null
    }
    if (!resolved || !resolved.provider.apiKey.trim()) return null
    return { ref: choice.value, provider: resolved.provider, model: resolved.model }
  }

  /**
   * 把主进程流式回调转成有界异步迭代器；取消无需供应商配合。
   * @param input 上游的模型、消息与中止信号。
   * @returns 仅包含正文增量的异步序列。
   * @throws 无可用模型、超限、取消或传输失败时抛出不含凭据的错误。
   */
  async function* caiStream(input: unknown): AsyncGenerator<{ type: 'text'; text: string }> {
    if (disposed) throw new Error('桌宠模型服务已关闭')
    if (active) throw new Error('桌宠模型正在处理其他请求')
    const raw = record(input)
    const ref = typeof raw.model === 'string' && raw.model ? raw.model : choices()[0]?.value
    const resolved = ref ? aiProviderService.resolveModel(ref) : null
    if (!resolved || !resolved.provider.apiKey.trim()) throw new Error('没有可用的 CAI 模型')
    const now = Date.now()
    requests = requests.filter(
      /**
       * 转换当前步骤的数据或确认处理条件。
       * @param time 当前步骤使用的参数。
       * @returns 当前步骤的执行结果。
       */
      (time) => now - time < 60_000
    )
    if (requests.length >= 6) throw new Error('桌宠模型请求过于频繁')
    requests.push(now)
    const controller = new AbortController()
    active = controller
    const signal = raw.signal instanceof AbortSignal ? raw.signal : undefined
    const queue: string[] = []
    let wake: (() => void) | undefined
    let done = false
    let error: Error | undefined
    let outputLength = 0
    let eventCount = 0
    let received = false
    /**
     * 唤醒正在等待的迭代器，并释放该次唤醒引用。
     * @returns 无返回值。
     */
    function notify(): void {
      const waiting = wake
      wake = undefined
      waiting?.()
    }
    /**
     * 取消本次生成并清空未发布正文，迟到结果不能重新进入队列。
     * @returns 无返回值。
     */
    function abort(): void {
      controller.abort()
      queue.length = 0
      done = true
      error = new Error('桌宠模型请求已取消')
      notify()
    }
    /**
     * 有界收集正文；超过限额时立即中止底层请求。
     * @param text 新增正文。
     * @returns 无返回值。
     */
    function enqueue(text: string): void {
      if (done || controller.signal.aborted || !text) return
      outputLength += text.length
      if (++eventCount > 4096 || outputLength > MAX_OUTPUT || queue.length >= 256) {
        abort()
        error = new Error('桌宠模型输出超过限制')
        return
      }
      received = true
      queue.push(text)
      notify()
    }
    const timer = setTimeout(abort, 60_000)
    signal?.addEventListener('abort', abort, { once: true })
    controller.signal.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) abort()
      if (!done) {
        const messages = await messagesFor(raw, imagePath)
        if (controller.signal.aborted) abort()
        if (!done) {
          const capabilities = normalizeAiModelCapabilities(resolved.model)
          if (
            messages.some(
              /**
               * 转换当前步骤的数据或确认处理条件。
               * @param message 当前步骤使用的参数。
               * @returns 当前步骤的执行结果。
               */
              (message) =>
                Array.isArray(message.content) &&
                message.content.some(
                  /**
                   * 转换当前步骤的数据或确认处理条件。
                   * @param part 当前步骤使用的参数。
                   * @returns 当前步骤的执行结果。
                   */
                  (part) => part.type === 'image_url'
                )
            ) &&
            !capabilities.inputModalities.includes('image')
          )
            throw new Error('桌宠当前 CAI 模型不支持图片，请选择支持视觉的模型')
          // 请求固定绑定已经解析的模型；页面不能改写供应商、密钥或协议。
          void streamSingleAiProtocolChat(
            createAdapter(resolved.provider),
            resolved.model.modelId,
            {
              messages,
              maxTokens: 4096,
              timeout: 60_000,
              modelReasoning: capabilities.reasoning,
              modelTemperature: capabilities.temperature,
              ...(raw.reasoningEffort === 'off' ? { reasoningEffort: 'off' as const } : {})
            },
            controller.signal,
            /**
             * 只接收正文，不向宠物发送思考、工具、用量及协议私有字段。
             * @param event CAI 统一协议事件。
             * @returns 无返回值。
             */
            (event) => {
              if (event.type === 'content') enqueue(event.delta)
            }
          ).then(
            /**
             * 补偿只有最终正文的供应商，避免与已有增量重复。
             * @param result 完整助手响应。
             * @returns 无返回值。
             */
            (result) => {
              if (!received) enqueue(result.content || '')
              done = true
              notify()
            },
            /**
             * 收敛错误，避免原始网络错误中的地址或凭据进入页面。
             * @returns 无返回值。
             */
            () => {
              if (!done) error = new Error('桌宠模型请求失败')
              done = true
              notify()
            }
          )
        }
      }
      while (!done || queue.length) {
        const text = queue.shift()
        if (text !== undefined) yield { type: 'text', text }
        else
          await new Promise<void>(
            /**
             * 留下单个等待者，下一次正文、失败或取消将其唤醒。
             * @param resolve 本次等待的完成回调。
             * @returns 无返回值。
             */
            (resolve) => {
              wake = resolve
            }
          )
      }
      if (error) throw error
    } catch (failure) {
      if (failure instanceof Error && failure.message.startsWith('桌宠')) throw failure
      throw new Error('桌宠模型请求失败')
    } finally {
      // 不等待忽略取消的供应商，停止发布并释放计时器和订阅。
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      controller.signal.removeEventListener('abort', abort)
      controller.abort()
      if (active === controller) active = undefined
      queue.length = 0
    }
  }

  return {
    /**
     * 有旧配置绑定时保留原选择，否则使用 CAI 默认模型。
     * @returns 当前模型身份，不包含凭据。
     */
    currentSelection() {
      if (hasLegacyBinding()) return fallback.currentSelection()
      const cai = caiSelection()
      return { provider: CAI_PROVIDER, model: cai?.ref ?? '' }
    },
    /**
     * 合并独立服务商与 CAI 虚拟服务商。
     * @returns 不含密钥的服务商列表。
     */
    listProviders() {
      if (disposed) return []
      return [
        ...fallback.listProviders(),
        ...(choices().length ? [{ id: CAI_PROVIDER, name: 'CAI 已配置模型' }] : [])
      ]
    },
    /**
     * 列出指定服务商的可用模型。
     * @param provider 服务商标识。
     * @returns 模型 ID 与显示名称。
     */
    async listModels(provider: string) {
      if (disposed) return []
      return provider === CAI_PROVIDER
        ? choices().map(
            /**
             * 转换当前步骤的数据或确认处理条件。
             * @param choice 当前步骤使用的参数。
             * @returns 当前步骤的执行结果。
             */
            (choice) => ({ id: choice.value, name: choice.label })
          )
        : fallback.listModels(provider)
    },
    /**
     * 解析模型能力，仅返回公开的模型元数据。
     * @param provider 服务商标识。
     * @param model 模型标识。
     * @param signal 调用方取消信号。
     * @returns 已知模型信息，取消或未知模型时为空。
     */
    async resolveModelInfo(provider?: string, model?: string, signal?: AbortSignal) {
      if (disposed || signal?.aborted) return undefined
      // 无显式供应商时按当前旧模型选择解析，显式 CAI 不受影响。
      if (provider && provider !== CAI_PROVIDER)
        return fallback.resolveModelInfo(provider, model, signal)
      if (!provider && hasLegacyBinding())
        return fallback.resolveModelInfo(undefined, model, signal)
      const cai = caiSelection()
      if (!provider && !cai) return fallback.resolveModelInfo(undefined, model, signal)
      if (provider && !cai) return undefined
      const choice = choices().find(
        /**
         * 匹配调用方指定的模型，未指定时使用 CAI 首选。
         * @param candidate CAI 仓库给出的模型选择。
         * @returns 是否为本次查询目标。
         */
        (candidate) => candidate.value === (model || choices()[0]?.value)
      )
      return choice
        ? { id: choice.value, name: choice.label, reasoning: choice.reasoning }
        : undefined
    },
    /**
     * 将显式 CAI 选择交给主进程桥，其余交给原独立服务。
     * @param input 上游请求对象。
     * @returns 正文异步序列。
     */
    stream(input: unknown) {
      const provider = record(input).provider
      // 旧绑定即使暂时不可用也不得切换；显式 CAI 选择仍可使用。
      if (provider === CAI_PROVIDER || (!provider && !hasLegacyBinding()))
        return caiStream(input)
      const messages = record(input).messages
      if (
        Array.isArray(messages) &&
        messages.some(
          /**
           * 转换当前步骤的数据或确认处理条件。
           * @param message 当前步骤使用的参数。
           * @returns 当前步骤的执行结果。
           */
          (message) => {
            const content = record(message).content
            return (
              Array.isArray(content) &&
              content.some(
                /**
                 * 转换当前步骤的数据或确认处理条件。
                 * @param part 当前步骤使用的参数。
                 * @returns 当前步骤的执行结果。
                 */
                (part) => record(part).type === 'image'
              )
            )
          }
        )
      ) {
        // 上游独立传输会静默丢弃图片，必须在边界明确拒绝，避免模型只看到文字。
        return {
          /**
           * 创建立即失败的迭代器，保持流式门面的返回形状。
           * @returns 明确说明图片能力限制的迭代器。
           */
          [Symbol.asyncIterator](): AsyncIterator<{ type: 'text'; text: string }> {
            return {
              /**
               * 拒绝不支持图片的独立通道请求。
               * @returns 拒绝的迭代结果 Promise。
               * @throws 始终提示选择 CAI 视觉模型。
               */
              next: async () => {
                throw new Error('桌宠独立模型暂不支持图片，请选择支持视觉的 CAI 模型')
              }
            }
          }
        }
      }
      return fallback.stream(input)
    },
    /**
     * 按默认选择返回脱敏设置，不把独立凭据传给页面。
     * @returns 脱敏设置，不含任何密钥。
     */
    getSettings() {
      if (hasLegacyBinding()) return legacyPublicSettings(fallback.getSettings())
      const cai = caiSelection()
      return cai
        ? caiPublicSettings(cai.provider, cai.model)
        : legacyPublicSettings(fallback.getSettings())
    },
    /**
     * 旧设置页在 CAI 下只读：保存一律拒绝，绝不改写 CAI 全局模型顺序。
     * @param _input 旧设置页提交的设置补丁；不读取任何字段。
     * @returns 永不完成，始终以只读错误拒绝的 Promise。
     * @throws 稳定错误 `settings-readonly`，提示模型与密钥到 CAI 设置中管理。
     */
    saveSettings(_input: unknown): Promise<unknown> {
      return Promise.reject(settingsReadonlyError())
    },
    /**
     * 执行用户主动要求的连接测试；草稿不落库，也不改写任何供应商。
     * @param input 测试草稿。
     * @returns 原独立服务的测试结果。
     */
    testConnection(input: unknown) {
      return fallback.testConnection(input)
    },
    /**
     * 按当前草稿发现模型；发现结果不落库。
     * @param input 发现草稿。
     * @returns 原独立服务的发现结果。
     */
    discoverModels(input: unknown) {
      return fallback.discoverModels(input)
    },
    /**
     * 旧模型使用原余额服务；CAI 模型没有手动查询适配时明确报告不支持。
     * @returns 余额查询结果或不支持结果。
     */
    queryBalance() {
      // 不要用旧账户余额冒充当前 CAI 模型的余额。
      return !disposed && fallback.isReady()
        ? fallback.queryBalance()
        : Promise.resolve({ ok: false, provider: '', reason: 'unsupported' })
    },
    /**
     * 余额凭据跟随当前选中的 provider，避免 CAI 模型被误判为缺凭据。
     * @returns 余额服务商及其凭据；映射不到时为空值，轮询直接跳过。
     */
    balanceAuth() {
      if (hasLegacyBinding()) return fallback.balanceAuth()
      const cai = caiSelection()
      if (cai) {
        const provider = balanceProviderFor(cai.provider)
        if (!provider) return { provider: '', apiKey: '' }
        return { provider, apiKey: cai.provider.apiKey }
      }
      return fallback.balanceAuth()
    },
    /**
     * 判断是否有任一可用模型通道。
     * @returns 是否可开始生成。
     */
    isReady() {
      return !disposed && (fallback.isReady() || choices().length > 0)
    },
    /**
     * 中止 CAI 请求并关闭独立服务，重复释放无副作用。
     * @returns 无返回值。
     */
    dispose() {
      if (disposed) return
      disposed = true
      active?.abort()
      fallback.dispose()
    }
  }
}
