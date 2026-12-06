import aiProviderService from '../aiProviderService'
import { OpenAiTranscriptionService } from './openaiTranscriptionService'
import type { AiProvider } from '@shared/aiProviderShared'
import type { SttInput, SttOutput } from '@shared/providerShared'
import {
  assertValidSttWav,
  decodeBoundedBase64,
  MAX_STT_AUDIO_BYTES,
  normalizeSpeechLanguage
} from './audioUtils'
import { isOpenAiAudioCompatibleProvider } from './openaiTtsProvider'

/** OpenAI 语音识别默认模型。 */
export const DEFAULT_OPENAI_STT_MODEL = 'whisper-1'

/** OpenAI 兼容 STT 提供者配置选项。 */
export interface OpenAiSttProviderOptions {
  getProviders?: () => readonly AiProvider[]
  getParams?: () => Record<string, unknown>
  fetch?: typeof globalThis.fetch
}

/**
 * 复用 CAI 统一 AI 供应商凭据的 OpenAI 兼容语音识别提供者（POST /audio/transcriptions）。
 */
export class OpenAiSttProvider {
  private readonly getProviders: () => readonly AiProvider[]
  private readonly getParams: () => Record<string, unknown>
  private readonly fetcher: typeof globalThis.fetch

  /**
   * 构造 OpenAI 兼容语音识别提供者。
   * @param options 供应商列表、参数读取与网络请求替身。
   * @returns 新的 OpenAI 兼容 STT 提供者实例。
   */
  constructor(options: OpenAiSttProviderOptions = {}) {
    this.getProviders = options.getProviders ?? (() => aiProviderService.getStore().providers)
    this.getParams = options.getParams ?? (() => ({}))
    this.fetcher = options.fetch ?? globalThis.fetch
  }

  /**
   * 判断是否存在满足当前配置的 OpenAI 兼容转写供应商。
   * @returns 可执行转写时返回 true。
   */
  public isReady(): boolean {
    const params = this.getParams()
    const targetId = typeof params.aiProviderId === 'string' ? params.aiProviderId.trim() : ''
    const candidates = this.getProviders().filter(isOpenAiAudioCompatibleProvider)
    if (candidates.length === 0) return false
    return targetId ? candidates.some((item) => item.id === targetId) : true
  }

  /**
   * 将 Base64 WAV 音频发送至用户配置的 OpenAI 兼容音频转写端点。
   * @param input Base64 WAV 音频及可选语言参数。
   * @param signal 可选调用方中止信号。
   * @returns 转写得到的纯文本。
   * @throws 音频无效、供应商不可用或远端请求失败时抛错。
   */
  public async transcribe(input: SttInput, signal?: AbortSignal): Promise<SttOutput> {
    const wavBytes = decodeBoundedBase64(input.audioBase64, MAX_STT_AUDIO_BYTES)
    assertValidSttWav(wavBytes)
    const params = this.getParams()
    const providerId =
      typeof params.aiProviderId === 'string' && params.aiProviderId.trim()
        ? params.aiProviderId.trim()
        : undefined
    const model =
      typeof params.model === 'string' && params.model.trim()
        ? params.model.trim().slice(0, 128)
        : DEFAULT_OPENAI_STT_MODEL
    const language =
      normalizeSpeechLanguage(input.language) ?? normalizeSpeechLanguage(params.language)
    // 复用 OpenAiTranscriptionService 的凭据隔离、防重定向与响应限长边界。
    const service = new OpenAiTranscriptionService({
      providerId,
      model,
      getProviders: this.getProviders,
      fetch: this.fetcher
    })
    const spec = service.resolve({ audio: wavBytes, ...(language ? { language } : {}) })
    const result = await service.transcribe(spec, signal ?? new AbortController().signal)
    return { text: result.text }
  }
}
