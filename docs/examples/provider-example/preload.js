/**
 * Provider 示例插件 preload
 *
 * 演示如何按契约注册 translation / ocr 两个 provider。
 * 这里用 mock 实现演示接入流程；真实插件请替换为对自身服务的调用。
 */

// 翻译 provider：入参 { text, from?, to? }，返回 { text, detectedFrom? }
ztools.registerProvider('translation', async (input) => {
  const { text } = input
  // === mock：真实场景替换为你的翻译 API 调用 ===
  return {
    text: `[示例翻译] ${text}`,
    detectedFrom: 'auto'
  }
})

// OCR provider：入参 { image, lang? }，返回 { text, blocks?, confidence? }
ztools.registerProvider('ocr', async (input) => {
  const { image } = input
  // === mock：真实场景替换为你的 OCR API 调用（image 可为路径/dataURI/URL） ===
  console.log('[provider-example] ocr called with image:', image)
  return {
    text: '[示例 OCR 结果] 此处为识别到的文本',
    blocks: ['[示例 OCR 结果] 此处为识别到的文本'],
    confidence: 0.99
  }
})

// TTS provider：入参 { text, voice?, rate? }，返回合法音频的 { audioBase64, mimeType, voiceId? }
ztools.registerProvider('tts', async (input) => {
  console.log('[provider-example] tts called with:', input.text, input.voice, input.rate)
  // === mock：返回最小静音 WAV（44 字节头 + 2 字节样本），真实插件请替换为合成结果 ===
  const wav = Buffer.alloc(46)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(38, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16000, 24)
  wav.writeUInt32LE(32000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(2, 40)
  return {
    audioBase64: wav.toString('base64'),
    mimeType: 'audio/wav',
    voiceId: input.voice || 'mock-default'
  }
})

// STT provider：入参 { audioBase64, mimeType?, language? }，返回 { text, detectedLanguage? }
ztools.registerProvider('stt', async (input) => {
  console.log('[provider-example] stt called, base64 length:', input.audioBase64?.length || 0)
  return {
    text: '[示例转写结果]',
    detectedLanguage: input.language || 'zh'
  }
})
