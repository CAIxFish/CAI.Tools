import aiProviderService from '../aiProviderService'
import type { AiProvider } from '../../../shared/aiProviderShared'

const MAX_AUDIO_BYTES = 768 * 1024
const MAX_RESPONSE_BYTES = 128 * 1024

export interface OpenAiTranscriptionOptions {
  providerId?: string
  model?: string
  getProviders?: () => readonly AiProvider[]
  fetch?: typeof globalThis.fetch
}

export interface OpenAiTranscriptionInput {
  audio: Uint8Array
  language?: string
}

/** 解析产物仅携带音频；凭据保存在服务私有映射内。 */
export interface OpenAiTranscriptionSpec {
  readonly audio: Uint8Array
  readonly language?: string
}

/**
 * 读取有大小上限的供应商 JSON，避免将任意响应正文留在内存或错误信息中。
 * @param response 转写请求响应。
 * @returns 已解析的响应对象。
 * @throws 响应过大、格式错误或缺少正文时抛错。
 */
async function readTranscript(response: Response): Promise<string> {
  if (!response.body) throw new Error('语音识别未返回正文')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    // 逐块限长，不能先完整读取再检查大小。
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new Error('语音识别响应过大')
      chunks.push(chunk.value)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text?: unknown }
    if (typeof body.text !== 'string') throw new Error('语音识别响应无效')
    return Array.from(body.text.trim()).slice(0, 8192).join('')
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/** 在主进程通过 OpenAI 兼容端点转写调用方提交的 WAV 音频。 */
export class OpenAiTranscriptionService {
  private readonly getProviders: () => readonly AiProvider[]
  private readonly fetcher: typeof globalThis.fetch
  private readonly specs = new WeakMap<OpenAiTranscriptionSpec, AiProvider>()
  private readonly model: string

  /**
   * 设置转写模型和可替换的主进程依赖。
   * @param options 供应商、转写模型与测试替身；默认使用 whisper-1。
   * @returns 新的转写服务。
   * @throws 模型名称为空或过长时抛错。
   */
  constructor(private readonly options: OpenAiTranscriptionOptions = {}) {
    this.getProviders = options.getProviders ?? (() => aiProviderService.getStore().providers)
    this.fetcher = options.fetch ?? globalThis.fetch
    this.model = options.model?.trim() ?? 'whisper-1'
    if (!this.model || this.model.length > 128) throw new Error('语音识别模型名称无效')
  }

  /**
   * 筛选允许音频兼容端点的已启用供应商，不返回密钥。
   * @returns 可用于尝试转写的公开供应商清单；端点实际支持能力由请求结果确认。
   */
  public listProviders(): Array<{ id: string; name: string }> {
    return this.available().map(({ id, name }) => ({ id, name }))
  }

  /**
   * 固定当前供应商并复制一段有界 WAV，凭据不进入解析产物。
   * @param input 用户主动录音产生的 WAV 字节和可选语言。
   * @returns 仅能由本服务识别的请求产物。
   * @throws 无供应商、音频格式或语言参数无效时抛错。
   */
  public resolve(input: OpenAiTranscriptionInput): OpenAiTranscriptionSpec {
    // 校验调用方提供的 WAV 字节后再绑定提供商凭据。
    if (
      !(input?.audio instanceof Uint8Array) ||
      input.audio.byteLength < 44 ||
      input.audio.byteLength > MAX_AUDIO_BYTES ||
      Buffer.from(input.audio.subarray(0, 4)).toString('ascii') !== 'RIFF' ||
      Buffer.from(input.audio.subarray(8, 12)).toString('ascii') !== 'WAVE'
    )
      throw new Error('语音识别需要不超过 768 KiB 的 WAV 音频')
    if (
      input.language !== undefined &&
      (typeof input.language !== 'string' ||
        !/^[a-zA-Z]{2,3}(?:-[a-zA-Z]{2,8})?$/.test(input.language))
    )
      throw new Error('语音识别语言参数无效')
    const provider = this.available()[0]
    if (!provider) throw new Error('当前没有已启用的 OpenAI 兼容语音识别供应商')
    const spec: OpenAiTranscriptionSpec = Object.freeze({
      audio: Uint8Array.from(input.audio),
      ...(input.language ? { language: input.language } : {})
    })
    this.specs.set(spec, { ...provider })
    return spec
  }

  /**
   * 将已解析录音发送给供应商音频端点，所有异常均隐藏供应商正文与凭据。
   * @param spec 本服务解析得到的录音请求。
   * @param signal 上游调用方的取消信号。
   * @returns 转写出的纯文本。
   * @throws 请求未授权、取消、超时或供应商不支持转写时抛出脱敏错误。
   */
  public async transcribe(
    spec: OpenAiTranscriptionSpec,
    signal: AbortSignal
  ): Promise<{ text: string }> {
    const provider = this.specs.get(spec)
    if (!provider) throw new Error('语音识别请求无效')
    const combined = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    if (combined.aborted) throw new DOMException('语音识别已取消', 'AbortError')
    const body = new FormData()
    body.set(
      'file',
      new Blob([Uint8Array.from(spec.audio).buffer], { type: 'audio/wav' }),
      'recording.wav'
    )
    body.set('model', this.model)
    body.set('response_format', 'json')
    if (spec.language) body.set('language', spec.language)
    try {
      // 密钥仅进入主进程出站请求；禁止重定向把授权头带到其他地址。
      const response = await this.fetcher(
        `${provider.apiUrl.replace(/\/+$/, '')}/audio/transcriptions`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${provider.apiKey}` },
          body,
          signal: combined,
          redirect: 'error'
        }
      )
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`语音识别请求失败（HTTP ${response.status}）`)
      }
      const text = await readTranscript(response)
      if (combined.aborted) throw new DOMException('语音识别已取消', 'AbortError')
      return { text }
    } catch {
      // 不回显 fetch 错误、服务商错误正文或含密钥的端点信息。
      if (combined.aborted) throw new DOMException('语音识别已取消或超时', 'AbortError')
      throw new Error('语音识别失败，请确认供应商支持音频转写以及模型配置正确')
    }
  }

  /**
   * 获取主进程可用的供应商，只接受无嵌入凭据的 HTTP 地址。
   * @returns 符合配置约束的供应商，保持用户原有顺序。
   */
  private available(): AiProvider[] {
    return this.getProviders().filter((provider) => {
      if (
        !provider.enabled ||
        !provider.apiKey.trim() ||
        !['openai-chat', 'openai-responses'].includes(provider.apiFormat) ||
        (this.options.providerId && provider.id !== this.options.providerId)
      )
        return false
      try {
        const url = new URL(provider.apiUrl)
        return (
          ['https:', 'http:'].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        )
      } catch {
        return false
      }
    })
  }
}
