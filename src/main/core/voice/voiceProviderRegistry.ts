import providerManager from '../provider/providerManager'
import type { SttInput, TtsInput } from '@shared/providerShared'
import { LocalNeuralVoiceManager } from './localNeuralVoiceManager'
import { OpenAiSttProvider } from './openaiSttProvider'
import { OpenAiTtsProvider } from './openaiTtsProvider'
import { SystemTtsProvider } from './systemTtsProvider'

/** 内置语音提供商标识常量。 */
export const BUILTIN_VOICE_PROVIDER_IDS = {
  systemTts: 'builtin-system-tts',
  localTts: 'builtin-local-tts',
  openaiTts: 'builtin-openai-tts',
  localStt: 'builtin-local-stt',
  openaiStt: 'builtin-openai-stt'
} as const

/** 全局本地神经语音管理器单例（按需下载，不随包分发模型）。 */
export const localNeuralVoiceManager = new LocalNeuralVoiceManager({
  getParams: (kind) =>
    providerManager.getParams(
      kind === 'tts' ? BUILTIN_VOICE_PROVIDER_IDS.localTts : BUILTIN_VOICE_PROVIDER_IDS.localStt
    )
})

const systemTtsProvider = new SystemTtsProvider({
  getParams: () => providerManager.getParams(BUILTIN_VOICE_PROVIDER_IDS.systemTts)
})

const openaiTtsProvider = new OpenAiTtsProvider({
  getParams: () => providerManager.getParams(BUILTIN_VOICE_PROVIDER_IDS.openaiTts)
})

const openaiSttProvider = new OpenAiSttProvider({
  getParams: () => providerManager.getParams(BUILTIN_VOICE_PROVIDER_IDS.openaiStt)
})

/**
 * 初始化本地神经语音状态并向 providerManager 注册全部内置语音（TTS / STT）通道。
 * @returns 无返回值。
 */
export function registerVoiceProviders(): void {
  // 异步探测本地磁盘已有模型，不阻塞应用主进程启动。
  void localNeuralVoiceManager.init().catch((error) => {
    console.warn('[Voice] 本地神经语音状态探测失败:', error)
  })

  // 1. 系统原生离线 TTS（零依赖、免配置兜底，排在最前供新用户开箱即用）。
  providerManager.registerBuiltinProvider({
    name: 'system-tts',
    type: 'tts',
    label: '系统原生语音（离线）',
    description: '使用操作系统自带语音引擎（Windows OneCore / macOS say），免配置离线可用',
    isReady: () => systemTtsProvider.isSupported(),
    listVoices: () => systemTtsProvider.listVoices(),
    invoke: async (input) => await systemTtsProvider.synthesize(input as TtsInput)
  })

  // 2. 本地开源神经语音 TTS（Kokoro-82M v1.1-zh，Apache-2.0，按需下载）。
  providerManager.registerBuiltinProvider({
    name: 'local-tts',
    type: 'tts',
    label: '本地神经语音（Kokoro）',
    description:
      '免费离线高自然度中英语音（Apache-2.0），首次使用按需下载约 165 MB 模型与独立运行时',
    isReady: () => localNeuralVoiceManager.isReady('tts'),
    getStatus: () => localNeuralVoiceManager.getStatus('tts'),
    listVoices: () => localNeuralVoiceManager.listTtsVoices(),
    invoke: async (input) => await localNeuralVoiceManager.synthesize(input as TtsInput)
  })

  // 3. OpenAI 兼容云端/本地网关 TTS（复用 CAI 现有 AI 供应商密钥）。
  providerManager.registerBuiltinProvider({
    name: 'openai-tts',
    type: 'tts',
    label: 'OpenAI 兼容语音合成',
    description: '复用 CAI 已配置的 OpenAI 兼容 AI 供应商，调用 /audio/speech 合成语音',
    isReady: () => openaiTtsProvider.isReady(),
    listVoices: () => openaiTtsProvider.listVoices(),
    invoke: async (input) => await openaiTtsProvider.synthesize(input as TtsInput)
  })

  // 4. OpenAI 兼容 STT（复用 CAI 现有 AI 供应商密钥）。
  providerManager.registerBuiltinProvider({
    name: 'openai-stt',
    type: 'stt',
    label: 'OpenAI 兼容语音识别',
    description: '复用 CAI 已配置的 OpenAI 兼容 AI 供应商，调用 /audio/transcriptions 转写录音',
    isReady: () => openaiSttProvider.isReady(),
    invoke: async (input) => await openaiSttProvider.transcribe(input as SttInput)
  })

  // 5. 本地开源离线 STT（SenseVoice-Small，Apache-2.0，按需下载）。
  providerManager.registerBuiltinProvider({
    name: 'local-stt',
    type: 'stt',
    label: '本地离线语音识别（SenseVoice）',
    description: '免费离线多语种语音识别（Apache-2.0），首次使用按需下载约 245 MB 模型与独立运行时',
    isReady: () => localNeuralVoiceManager.isReady('stt'),
    getStatus: () => localNeuralVoiceManager.getStatus('stt'),
    invoke: async (input) => await localNeuralVoiceManager.transcribe(input as SttInput)
  })
}

/**
 * 在应用退出时释放本地神经语音下载与定时器资源。
 * @returns 无返回值。
 */
export function cleanupVoiceProviders(): void {
  localNeuralVoiceManager.dispose()
}
