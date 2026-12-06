import aiProviderService from '../aiProviderService'
import type { AiProvider } from '@shared/aiProviderShared'
import type { TtsInput, TtsOutput, TtsVoiceInfo } from '@shared/providerShared'
import {
  assertValidTtsAudio,
  MAX_TTS_AUDIO_BYTES,
  normalizeTtsText,
  normalizeVoiceId,
  rateToSpeedMultiplier
} from './audioUtils'

/** OpenAI 语音合成默认模型。 */
export const DEFAULT_OPENAI_TTS_MODEL = 'tts-1'
/** OpenAI 语音合成默认音色。 */
export const DEFAULT_OPENAI_TTS_VOICE = 'alloy'
/** OpenAI 语音合成请求超时（ms）。 */
const OPENAI_TTS_TIMEOUT_MS = 15_000

/** OpenAI 兼容接口常用标准音色列表。 */
export const OPENAI_TTS_VOICES: readonly TtsVoiceInfo[] = [
  { id: 'alloy', name: 'Alloy', locale: 'multi', tag: '中性 · 均衡', default: true },
  { id: 'nova', name: 'Nova', locale: 'multi', tag: '女 · 自然' },
  { id: 'shimmer', name: 'Shimmer', locale: 'multi', tag: '女 · 清亮' },
  { id: 'coral', name: 'Coral', locale: 'multi', tag: '女 · 温暖' },
  { id: 'sage', name: 'Sage', locale: 'multi', tag: '中性 · 柔和' },
  { id: 'echo', name: 'Echo', locale: 'multi', tag: '男 · 清晰' },
  { id: 'onyx', name: 'Onyx', locale: 'multi', tag: '男 · 沉稳' },
  { id: 'fable', name: 'Fable', locale: 'multi', tag: '叙事 · 表现力' },
  { id: 'ash', name: 'Ash', locale: 'multi', tag: '男 · 低沉' }
]

/** OpenAI 兼容 TTS 提供者配置选项。 */
export interface OpenAiTtsProviderOptions {
  getProviders?: () => readonly AiProvider[]
  getParams?: () => Record<string, unknown>
  fetch?: typeof globalThis.fetch
}

/**
 * 逐块读取有体积上限的二进制音频响应，避免恶意或异常上游耗尽内存。
 * @param response HTTP 响应对象。
 * @returns 完整音频字节数组。
 * @throws 响应体为空或超过最大字节上限时抛错。
 */
async function readBoundedAudio(response: Response): Promise<Uint8Array> {
  if (!response.body) throw new Error('语音合成未返回音频正文')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > MAX_TTS_AUDIO_BYTES) {
        throw new Error('语音合成音频超过大小限制')
      }
      chunks.push(chunk.value)
    }
    return new Uint8Array(Buffer.concat(chunks))
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/**
 * 判断 AI 供应商是否可用于 OpenAI 兼容音频端点。
 * @param provider 待检测的 AI 供应商。
 * @returns 已启用、具备密钥且使用合法 HTTP(S) OpenAI 兼容地址时为 true。
 */
export function isOpenAiAudioCompatibleProvider(provider: AiProvider): boolean {
  if (
    !provider.enabled ||
    !provider.apiKey.trim() ||
    !['openai-chat', 'openai-responses'].includes(provider.apiFormat)
  ) {
    return false
  }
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
}

/**
 * 复用 CAI 统一 AI 供应商凭据的 OpenAI 兼容语音合成提供者（POST /audio/speech）。
 */
export class OpenAiTtsProvider {
  private readonly getProviders: () => readonly AiProvider[]
  private readonly getParams: () => Record<string, unknown>
  private readonly fetcher: typeof globalThis.fetch

  /**
   * 构造 OpenAI 兼容语音合成提供者。
   * @param options 供应商列表、参数读取与网络请求替身。
   * @returns 新的 OpenAI 兼容 TTS 提供者实例。
   */
  constructor(options: OpenAiTtsProviderOptions = {}) {
    this.getProviders = options.getProviders ?? (() => aiProviderService.getStore().providers)
    this.getParams = options.getParams ?? (() => ({}))
    this.fetcher = options.fetch ?? globalThis.fetch
  }

  /**
   * 判断当前是否存在至少一个可用的 OpenAI 兼容供应商。
   * @returns 可发起合成时返回 true。
   */
  public isReady(): boolean {
    return this.resolveProvider() !== null
  }

  /**
   * 返回可用音色清单；若用户填写了自定义音色名也会包含在列表中。
   * @returns 音色元数据数组。
   */
  public async listVoices(): Promise<TtsVoiceInfo[]> {
    const params = this.getParams()
    const configuredVoice = normalizeVoiceId(params.voice)
    if (configuredVoice && !OPENAI_TTS_VOICES.some((item) => item.id === configuredVoice)) {
      return [
        { id: configuredVoice, name: configuredVoice, tag: '自定义', default: true },
        ...OPENAI_TTS_VOICES.map((item) => ({ ...item, default: false }))
      ]
    }
    return OPENAI_TTS_VOICES.map((item) => ({
      ...item,
      default: configuredVoice ? item.id === configuredVoice : item.default
    }))
  }

  /**
   * 调用选定的 OpenAI 兼容 `/audio/speech` 接口合成语音。
   * @param input 文本、可选音色与语速。
   * @returns Base64 音频与 MIME 类型。
   * @throws 无可用供应商、参数非法、请求超时或返回损坏音频时抛脱敏错误。
   */
  public async synthesize(input: TtsInput): Promise<TtsOutput> {
    const text = normalizeTtsText(input.text)
    const params = this.getParams()
    const provider = this.resolveProvider()
    if (!provider) {
      throw new Error('没有已启用的 OpenAI 兼容供应商，请先在「设置 → 提供商 → AI」中配置')
    }
    const model =
      typeof params.model === 'string' && params.model.trim()
        ? params.model.trim().slice(0, 128)
        : DEFAULT_OPENAI_TTS_MODEL
    const voice =
      normalizeVoiceId(input.voice) ?? normalizeVoiceId(params.voice) ?? DEFAULT_OPENAI_TTS_VOICE
    const rateSource = input.rate ?? (typeof params.rate === 'string' ? params.rate : '+0%')
    const speed = rateToSpeedMultiplier(rateSource)
    const signal = AbortSignal.timeout(OPENAI_TTS_TIMEOUT_MS)

    try {
      // 密钥只保留在主进程请求头内，禁止重定向防止凭据外泄。
      const response = await this.fetcher(`${provider.apiUrl.replace(/\/+$/, '')}/audio/speech`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          input: text,
          voice,
          speed,
          response_format: 'mp3'
        }),
        signal,
        redirect: 'error'
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error(`HTTP ${response.status}`)
      }
      const bytes = await readBoundedAudio(response)
      const mimeType = assertValidTtsAudio(bytes, 'audio/mpeg')
      return {
        audioBase64: Buffer.from(bytes).toString('base64'),
        mimeType,
        voiceId: voice
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('音频')) {
        throw error
      }
      throw new Error(
        'OpenAI 兼容语音合成失败，请确认供应商支持 /audio/speech 且模型与音色配置正确'
      )
    }
  }

  /**
   * 按用户参数解析目标 AI 供应商，未指定时回退首个可用的 OpenAI 兼容供应商。
   * @returns 可用的供应商对象或 null。
   */
  private resolveProvider(): AiProvider | null {
    const candidates = this.getProviders().filter(isOpenAiAudioCompatibleProvider)
    if (candidates.length === 0) return null
    const params = this.getParams()
    const targetId = typeof params.aiProviderId === 'string' ? params.aiProviderId.trim() : ''
    if (!targetId) return candidates[0]
    return candidates.find((item) => item.id === targetId) ?? null
  }
}
