import type { VoiceAudioMimeType } from '@shared/providerShared'

/** 单次语音合成允许的最大文本字符数。 */
export const MAX_TTS_TEXT_CHARS = 500
/** 单次语音合成允许的最大输出音频字节数（5 MiB）。 */
export const MAX_TTS_AUDIO_BYTES = 5 * 1024 * 1024
/** 单次语音识别允许的最大输入音频字节数（768 KiB）。 */
export const MAX_STT_AUDIO_BYTES = 768 * 1024
/** 语速百分比下限。 */
export const TTS_RATE_MIN_PERCENT = -50
/** 语速百分比上限。 */
export const TTS_RATE_MAX_PERCENT = 100

const RATE_PATTERN = /^[+-]\d{1,3}%$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/
const LANGUAGE_PATTERN = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/

/**
 * 检查字符串是否包含控制字符或路径分隔符，避免污染音色标识与缓存路径。
 * @param value 待检查字符串。
 * @returns 包含非法字符时为 true。
 */
function hasUnsafeVoiceChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f || code === 0x2f || code === 0x5c) {
      return true
    }
  }
  return false
}

/**
 * 校验并规整语音合成输入文本。
 * @param text 原始待合成文本。
 * @returns 去除首尾空白后的合法文本。
 * @throws 文本为空或超出字符上限时抛错。
 */
export function normalizeTtsText(text: unknown): string {
  if (typeof text !== 'string') throw new Error('语音合成文本必须是字符串')
  const trimmed = text.trim()
  if (!trimmed) throw new Error('语音合成文本不能为空')
  if (trimmed.length > MAX_TTS_TEXT_CHARS) {
    throw new Error(`语音合成文本不能超过 ${MAX_TTS_TEXT_CHARS} 字`)
  }
  return trimmed
}

/**
 * 校验可选音色标识，防止控制字符或路径分隔符注入。
 * @param voice 原始音色标识。
 * @returns 规整后的音色标识；缺省或空串返回 undefined。
 * @throws 音色类型非法、过长或包含非法字符时抛错。
 */
export function normalizeVoiceId(voice: unknown): string | undefined {
  if (voice === undefined || voice === null || voice === '') return undefined
  if (typeof voice !== 'string') throw new Error('音色标识必须是字符串')
  const trimmed = voice.trim()
  if (!trimmed) return undefined
  if (trimmed.length > 128 || hasUnsafeVoiceChars(trimmed)) {
    throw new Error('音色标识格式无效')
  }
  return trimmed
}

/**
 * 解析并校验语速百分比表达式（如 "+0%"、"-20%"、"+50%"）。
 * @param rate 原始语速参数。
 * @returns 区间内的百分比整数值。
 * @throws 格式错误或超出上下限时抛错。
 */
export function parseRatePercent(rate: unknown): number {
  if (rate === undefined || rate === null || rate === '') return 0
  if (typeof rate !== 'string') throw new Error('语速参数必须是百分比字符串')
  const trimmed = rate.trim()
  if (!RATE_PATTERN.test(trimmed)) {
    throw new Error('语速格式必须形如 +0% 或 -10%')
  }
  const value = Number(trimmed.slice(0, -1))
  if (!Number.isFinite(value) || value < TTS_RATE_MIN_PERCENT || value > TTS_RATE_MAX_PERCENT) {
    throw new Error(`语速超出允许范围（${TTS_RATE_MIN_PERCENT}%..+${TTS_RATE_MAX_PERCENT}%）`)
  }
  return value
}

/**
 * 将语速百分比换算为播放倍率（1.0 为默认语速）。
 * @param rate 语速百分比字符串。
 * @returns 收敛到 [0.5, 2.0] 的语速倍率。
 */
export function rateToSpeedMultiplier(rate: unknown): number {
  const percent = parseRatePercent(rate)
  const raw = 1 + percent / 100
  return Math.min(2, Math.max(0.5, Number(raw.toFixed(2))))
}

/**
 * 将语速百分比换算为 Windows SAPI5 语速档位（-10 到 10）。
 * @param rate 语速百分比字符串。
 * @returns 收敛到 [-10, 10] 的整数档位。
 */
export function rateToSapiRate(rate: unknown): number {
  const percent = parseRatePercent(rate)
  return Math.max(-10, Math.min(10, Math.round(percent / 10)))
}

/**
 * 校验可选语言标签（BCP-47）。
 * @param language 原始语言参数。
 * @returns 规整后的语言代码；缺省或空串返回 undefined。
 * @throws 语言参数格式非法时抛错。
 */
export function normalizeSpeechLanguage(language: unknown): string | undefined {
  if (language === undefined || language === null || language === '') return undefined
  if (typeof language !== 'string') throw new Error('语言参数必须是字符串')
  const trimmed = language.trim()
  if (!trimmed) return undefined
  if (!LANGUAGE_PATTERN.test(trimmed)) throw new Error('语言参数格式无效')
  return trimmed
}

/**
 * 根据二进制魔数检测音频 MIME 类型。
 * @param bytes 音频字节数组。
 * @returns 合法音频 MIME 类型；无法识别时返回 null。
 */
export function detectAudioMimeType(bytes: Uint8Array): VoiceAudioMimeType | null {
  if (bytes.byteLength < 4) return null
  // RIFF....WAVE 为标准 WAV 容器。
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return 'audio/wav'
  }
  // OggS 容器（Opus / Vorbis）。
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return 'audio/ogg'
  }
  // WebM / EBML 容器。
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'audio/webm'
  }
  // MP3：ID3 标签头或 MPEG 音频帧同步字（0xFF 0xE0 掩码）。
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
    (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
  ) {
    return 'audio/mpeg'
  }
  return null
}

/**
 * 解码并校验 Base64 音频字节的长度边界。
 * @param encoded Base64 编码字符串（不含 data: 前缀）。
 * @param maxBytes 允许的最大字节数。
 * @returns 解码后的字节数组。
 * @throws 非法 Base64、空数据或超出字节上限时抛错。
 */
export function decodeBoundedBase64(encoded: unknown, maxBytes: number): Uint8Array {
  if (typeof encoded !== 'string') throw new Error('音频数据必须是 Base64 字符串')
  const compact = encoded.replace(/\s+/g, '')
  if (!compact || !BASE64_PATTERN.test(compact) || compact.replace(/=+$/, '').length % 4 === 1) {
    throw new Error('音频数据不是合法的 Base64 编码')
  }
  // 解码前先按长度上界预判，避免超大字符串分配内存。
  const estimatedBytes = Math.floor((compact.length * 3) / 4)
  if (estimatedBytes > maxBytes + 3) {
    throw new Error(`音频体积超过上限（最大 ${maxBytes} 字节）`)
  }
  const decoded = new Uint8Array(Buffer.from(compact, 'base64'))
  if (decoded.byteLength === 0) throw new Error('音频数据为空')
  if (decoded.byteLength > maxBytes) {
    throw new Error(`音频体积超过上限（最大 ${maxBytes} 字节）`)
  }
  return decoded
}

/**
 * 校验语音合成输出的音频字节与 MIME 类型。
 * @param bytes 合成得到的音频字节。
 * @param declaredMime 提供商声明的 MIME 类型（可选）。
 * @returns 已确认的合法音频 MIME 类型。
 * @throws 体积越界或音频头非法时抛错。
 */
export function assertValidTtsAudio(bytes: Uint8Array, declaredMime?: string): VoiceAudioMimeType {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new Error('语音合成返回空音频')
  }
  if (bytes.byteLength > MAX_TTS_AUDIO_BYTES) {
    throw new Error(`语音合成音频超过上限（最大 ${MAX_TTS_AUDIO_BYTES} 字节）`)
  }
  const detected = detectAudioMimeType(bytes)
  if (!detected) {
    throw new Error('语音合成返回了不支持或已损坏的音频格式')
  }
  if (declaredMime && declaredMime !== detected) {
    // 魔数反映真实格式，优先采用魔数判定避免错误 Content-Type。
    return detected
  }
  return detected
}

/**
 * 校验语音识别输入的 WAV 音频字节。
 * @param bytes 待识别音频字节。
 * @returns 无返回值。
 * @throws 非法 WAV 头或体积越界时抛错。
 */
export function assertValidSttWav(bytes: Uint8Array): void {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength < 44 ||
    bytes.byteLength > MAX_STT_AUDIO_BYTES ||
    detectAudioMimeType(bytes) !== 'audio/wav'
  ) {
    throw new Error('语音识别需要不超过 768 KiB 的 WAV 音频')
  }
}

/**
 * 将声道单声道 PCM16 样本编码为标准 WAV 字节（供测试与本地推理输出复用）。
 * @param pcm 16 位有符号整型 PCM 样本。
 * @param sampleRate 采样率（Hz）。
 * @returns 完整 WAV 字节数组。
 */
export function encodePcm16Wav(pcm: Int16Array, sampleRate = 16000): Uint8Array {
  const dataBytes = pcm.length * 2
  const bytes = new Uint8Array(44 + dataBytes)
  const view = new DataView(bytes.buffer)
  bytes.set(Buffer.from('RIFF'), 0)
  view.setUint32(4, 36 + dataBytes, true)
  bytes.set(Buffer.from('WAVE'), 8)
  bytes.set(Buffer.from('fmt '), 12)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  bytes.set(Buffer.from('data'), 36)
  view.setUint32(40, dataBytes, true)
  for (let i = 0; i < pcm.length; i += 1) {
    view.setInt16(44 + i * 2, pcm[i], true)
  }
  return bytes
}
