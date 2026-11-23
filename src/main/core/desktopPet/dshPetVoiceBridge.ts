import { createHash } from 'node:crypto'
import providerManager from '../provider/providerManager'
import type { SttInput, SttOutput, TtsInput, TtsOutput, TtsVoiceInfo } from '@shared/providerShared'

/** dsh-pet 宿主侧注册的语音合成提供者契约。 */
export interface DshPetVoiceProvider {
  readonly id: string
  readonly name: string
  synthesize(input: {
    readonly text: string
    readonly rate: string
    readonly voice?: string
  }): Promise<{ readonly audio: Uint8Array; readonly mimeType: string }>
  listVoices(): Promise<
    Array<{
      readonly id: string
      readonly name: string
      readonly tag: string
      readonly default: boolean
    }>
  >
  cacheScope(): string
}

/** dsh-pet 宿主侧注册的语音识别提供者契约。 */
export interface DshPetSpeechProvider {
  readonly id: string
  readonly name: string
  transcribe(
    input: { readonly audio: Uint8Array; readonly language?: string },
    signal?: AbortSignal
  ): Promise<string>
}

/** 可注入的 providerManager 最小子集，便于单元测试隔离。 */
export interface VoiceBridgeDeps {
  getDefaultProviderId(type: 'tts' | 'stt'): string | undefined
  getParams(providerId: string): Record<string, unknown>
  listVoices(providerId?: string): Promise<TtsVoiceInfo[]>
  invoke(type: 'tts', input: TtsInput): Promise<TtsOutput>
  invoke(type: 'stt', input: SttInput): Promise<SttOutput>
}

/**
 * 创建将 dsh-pet 语音合成与识别统一桥接到 CAI ProviderManager 的适配器。
 * @param deps 可选 providerManager 替身（缺省使用全局单例）。
 * @returns 可直接注册到 dsh-pet 的 voice 与 speech 提供者。
 */
export function createDshPetVoiceBridge(deps: VoiceBridgeDeps = providerManager): {
  voice: DshPetVoiceProvider
  speech: DshPetSpeechProvider
} {
  const voice: DshPetVoiceProvider = {
    id: 'cai-voice-provider',
    name: 'CAI 统一语音合成',
    /**
     * 计算当前默认 TTS 通道与非密钥参数的指纹，确保切换引擎或模型后自动隔离缓存。
     * @returns 缓存作用域标识。
     */
    cacheScope(): string {
      const targetId = deps.getDefaultProviderId('tts') ?? 'none'
      const params = targetId !== 'none' ? deps.getParams(targetId) : {}
      const hash = createHash('sha1')
        .update(JSON.stringify(params ?? {}))
        .digest('hex')
        .slice(0, 12)
      return `${targetId}:${hash}`
    },
    /**
     * 列出当前默认 TTS 提供商的可用音色。
     * @returns dsh-pet 期望格式的音色列表。
     */
    async listVoices() {
      const voices = await deps.listVoices()
      return voices.map((item, index) => ({
        id: item.id,
        name: item.name,
        tag: item.tag || item.locale || '默认',
        default: item.default === true || (index === 0 && !voices.some((v) => v.default === true))
      }))
    },
    /**
     * 转发 dsh-pet 朗读请求至 CAI 默认 TTS 提供商并返回原始音频字节与真实 MIME。
     * @param input 文本、语速与可选音色。
     * @returns 音频字节与 MIME 类型。
     * @throws 当前无可用提供商或合成失败时抛错。
     */
    async synthesize(input) {
      const result = await deps.invoke('tts', {
        text: input.text,
        rate: input.rate,
        ...(input.voice ? { voice: input.voice } : {})
      })
      return {
        audio: new Uint8Array(Buffer.from(result.audioBase64, 'base64')),
        mimeType: result.mimeType
      }
    }
  }

  const speech: DshPetSpeechProvider = {
    id: 'cai-speech-provider',
    name: 'CAI 统一语音识别',
    /**
     * 转发 dsh-pet 录音 WAV 至 CAI 默认 STT 提供商。
     * @param input 16kHz PCM16 WAV 音频与可选语言。
     * @param signal 调用方中止信号。
     * @returns 转写纯文本。
     * @throws 已中止、无可用提供商或识别失败时抛错。
     */
    async transcribe(input, signal) {
      if (signal?.aborted) {
        throw new DOMException('语音识别已取消', 'AbortError')
      }
      const result = await deps.invoke('stt', {
        audioBase64: Buffer.from(input.audio).toString('base64'),
        mimeType: 'audio/wav',
        ...(input.language ? { language: input.language } : {})
      })
      if (signal?.aborted) {
        throw new DOMException('语音识别已取消', 'AbortError')
      }
      return result.text
    }
  }

  return { voice, speech }
}
