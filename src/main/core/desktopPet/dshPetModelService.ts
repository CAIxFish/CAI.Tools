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
import { normalizeAiModelCapabilities } from '../../../shared/aiProviderShared'

/** 上游独立 AI 门面；设置、密钥和余额仍由该门面独立持有。 */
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
 * 包装独立模型服务，在未配置独立模型时复用 CAI 已开启的模型。
 * @param options 独立模型服务及可信附件解析器。
 * @returns 与上游独立 AI 门面兼容的服务；CAI 凭据始终留在主进程。
 */
export function createDshPetModelService(options: DshPetModelServiceOptions) {
  const { fallback, imagePath } = options
  let disposed = false
  let active: AbortController | undefined
  let requests: number[] = []

  /**
   * 读取具备本机密钥的 CAI 模型，不向外返回供应商对象。
   * @returns 可用模型选择。
   */
  function choices() {
    if (disposed) return []
    return aiProviderService.getModelChoices().filter(
      /**
       * 转换当前步骤的数据或确认处理条件。
       * @param choice 当前步骤使用的参数。
       * @returns 当前步骤的执行结果。
       */
      (choice) => Boolean(aiProviderService.resolveModel(choice.value)?.provider.apiKey.trim())
    )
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
     * 优先选独立配置，否则选首个可用 CAI 模型。
     * @returns 当前模型身份，不包含凭据。
     */
    currentSelection() {
      return !disposed && fallback.isReady()
        ? fallback.currentSelection()
        : { provider: CAI_PROVIDER, model: choices()[0]?.value ?? '' }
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
      if (provider !== CAI_PROVIDER && (provider || fallback.isReady()))
        return fallback.resolveModelInfo(provider, model, signal)
      const choice = choices().find(
        /**
         * 转换当前步骤的数据或确认处理条件。
         * @param candidate 当前步骤使用的参数。
         * @returns 当前步骤的执行结果。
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
      if (provider === CAI_PROVIDER || (!provider && !fallback.isReady())) return caiStream(input)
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
     * 读取独立服务已脱敏的设置，绝不复制 CAI 供应商密钥。
     * @returns 独立服务设置。
     */
    getSettings() {
      return fallback.getSettings()
    },
    /**
     * 保存独立服务设置，不改写 CAI 的全局模型配置。
     * @param input 独立设置补丁。
     * @returns 保存后的公开设置。
     */
    saveSettings(input: unknown) {
      return fallback.saveSettings(input)
    },
    /**
     * 执行用户主动要求的独立配置连接测试。
     * @param input 测试草稿。
     * @returns 原服务的测试结果。
     */
    testConnection(input: unknown) {
      return fallback.testConnection(input)
    },
    /**
     * 按独立设置主动发现模型。
     * @param input 发现草稿。
     * @returns 原服务的发现结果。
     */
    discoverModels(input: unknown) {
      return fallback.discoverModels(input)
    },
    /**
     * 查询显式配置的独立余额服务，不能猜测 CAI 密钥归属。
     * @returns 原服务的余额结果。
     */
    queryBalance() {
      return fallback.queryBalance()
    },
    /**
     * 仅为主进程余额轮询读取专用凭据。
     * @returns 独立服务的余额凭据。
     */
    balanceAuth() {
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
