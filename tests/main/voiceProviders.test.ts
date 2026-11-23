import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import AdmZip from 'adm-zip'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiProvider } from '../../src/shared/aiProviderShared'
import {
  assertValidSttWav,
  assertValidTtsAudio,
  decodeBoundedBase64,
  detectAudioMimeType,
  encodePcm16Wav,
  MAX_STT_AUDIO_BYTES,
  normalizeSpeechLanguage,
  normalizeTtsText,
  normalizeVoiceId,
  parseRatePercent,
  rateToSapiRate,
  rateToSpeedMultiplier
} from '../../src/main/core/voice/audioUtils'
import {
  assertSafeArchiveEntryPath,
  LocalNeuralVoiceManager,
  parseSherpaOfflineSttOutput,
  type LocalVoiceEngineManifest
} from '../../src/main/core/voice/localNeuralVoiceManager'
import { OpenAiSttProvider } from '../../src/main/core/voice/openaiSttProvider'
import { OpenAiTtsProvider } from '../../src/main/core/voice/openaiTtsProvider'
import {
  parseMacSayVoices,
  parseWindowsVoicesJson,
  SystemTtsProvider
} from '../../src/main/core/voice/systemTtsProvider'
import { createDshPetVoiceBridge } from '../../src/main/core/desktopPet/dshPetVoiceBridge'

vi.mock('electron', () => ({
  app: { on: vi.fn(), getPath: vi.fn(() => '') },
  ipcMain: { handle: vi.fn(), on: vi.fn() }
}))

vi.mock('../../src/main/api/shared/database', () => ({
  default: { dbGet: vi.fn(() => []), dbPut: vi.fn() }
}))

vi.mock('../../src/main/core/aiProviderService', () => ({
  default: { getStore: () => ({ providers: [] }) }
}))

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

/**
 * 创建测试用临时目录并登记自动清理。
 * @param prefix 目录名前缀。
 * @returns 临时目录绝对路径。
 */
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/**
 * 构造仅用于测试的 OpenAI 兼容供应商。
 * @param overrides 需要覆盖的字段。
 * @returns 模拟供应商配置。
 */
function mockAiProvider(overrides: Partial<AiProvider> = {}): AiProvider {
  return {
    id: 'openai-main',
    name: 'Mock OpenAI',
    apiUrl: 'https://voice.invalid/v1/',
    apiKey: 'secret-voice-key-123',
    enabled: true,
    apiFormat: 'openai-chat',
    selectedModels: [],
    ...overrides
  }
}

/**
 * 构造合法最小 WAV 字节用于测试。
 * @returns 合法 WAV 字节数组。
 */
function sampleWav(): Uint8Array {
  return encodePcm16Wav(new Int16Array([0, 1200, -1200, 0]), 16000)
}

/**
 * 构造合法最小 MP3 字节（ID3 头）用于测试。
 * @returns 合法 MP3 字节数组。
 */
function sampleMp3(): Uint8Array {
  return Uint8Array.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00])
}

describe('voice audioUtils', () => {
  it('validates text, voice id, rate and language boundaries', () => {
    expect(normalizeTtsText('  你好  ')).toBe('你好')
    expect(() => normalizeTtsText('   ')).toThrow('不能为空')
    expect(() => normalizeTtsText('a'.repeat(501))).toThrow('500')

    expect(normalizeVoiceId('')).toBeUndefined()
    expect(normalizeVoiceId('zf_001')).toBe('zf_001')
    expect(() => normalizeVoiceId('../evil')).toThrow('无效')

    expect(parseRatePercent('+0%')).toBe(0)
    expect(parseRatePercent('-50%')).toBe(-50)
    expect(parseRatePercent('+100%')).toBe(100)
    expect(() => parseRatePercent('+150%')).toThrow('超出允许范围')
    expect(() => parseRatePercent('fast')).toThrow('语速格式')

    expect(rateToSpeedMultiplier('+25%')).toBe(1.25)
    expect(rateToSapiRate('-30%')).toBe(-3)

    expect(normalizeSpeechLanguage('zh-CN')).toBe('zh-CN')
    expect(() => normalizeSpeechLanguage('zh; rm -rf')).toThrow('无效')
  })

  it('detects audio magic headers and rejects corrupt or oversized audio', () => {
    expect(detectAudioMimeType(sampleWav())).toBe('audio/wav')
    expect(detectAudioMimeType(sampleMp3())).toBe('audio/mpeg')
    expect(detectAudioMimeType(Uint8Array.from([0x4f, 0x67, 0x67, 0x53]))).toBe('audio/ogg')
    expect(detectAudioMimeType(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe('audio/webm')
    expect(detectAudioMimeType(Uint8Array.from([0x00, 0x01, 0x02, 0x03]))).toBeNull()

    expect(assertValidTtsAudio(sampleWav(), 'audio/mpeg')).toBe('audio/wav')
    expect(() => assertValidTtsAudio(Uint8Array.from([1, 2, 3, 4]))).toThrow('不支持或已损坏')
    expect(() => assertValidSttWav(sampleMp3())).toThrow('WAV')
    expect(() => decodeBoundedBase64('not@base64!', MAX_STT_AUDIO_BYTES)).toThrow('Base64')
  })
})

describe('SystemTtsProvider', () => {
  it('sorts Chinese system voices first for Windows and macOS', () => {
    const winVoices = parseWindowsVoicesJson(
      JSON.stringify([
        { id: 'en-1', name: 'David', locale: 'en-US', gender: 'Male' },
        { id: 'zh-1', name: 'Xiaoxiao', locale: 'zh-CN', gender: 'Female' }
      ])
    )
    expect(winVoices[0]).toMatchObject({ id: 'zh-1', default: true, tag: '女 · zh-CN' })
    expect(winVoices[1]).toMatchObject({ id: 'en-1', default: false })

    const macVoices = parseMacSayVoices(
      [
        'Alex                en_US    # Most people recognize me by my voice.',
        'Tingting            zh_CN    # 您好，我叫婷婷。'
      ].join('\n')
    )
    expect(macVoices[0]).toMatchObject({ id: 'Tingting', locale: 'zh-CN', default: true })
  })

  it('passes Windows text strictly via stdin and never interpolates text into args', async () => {
    const maliciousText = '你好 $(calc.exe) & dir; "quoted"'
    const wavBytes = sampleWav()
    const runner = vi.fn(async (_cmd, args, options) => {
      // 确认用户输入未进入任何命令行参数，仅通过 stdin 传入。
      expect(args.join(' ')).not.toContain('calc.exe')
      expect(options.stdin).toBe(maliciousText)
      expect(options.env?.CAI_TTS_OUT).toBeTruthy()
      await writeFile(options.env!.CAI_TTS_OUT!, wavBytes)
      return { stdout: Buffer.alloc(0), stderr: '', exitCode: 0 }
    })

    const provider = new SystemTtsProvider({
      platform: 'win32',
      runner,
      getParams: () => ({ voice: 'zh-CN-Xiaoxiao', rate: '+10%' })
    })
    const out = await provider.synthesize({ text: maliciousText })
    expect(out.mimeType).toBe('audio/wav')
    expect(out.voiceId).toBe('zh-CN-Xiaoxiao')
    expect(new Uint8Array(Buffer.from(out.audioBase64, 'base64'))).toEqual(wavBytes)
  })

  it('supports macOS say + afconvert and Linux espeak-ng flows', async () => {
    const wavBytes = sampleWav()
    const macRunner = vi.fn(async (cmd, args) => {
      if (cmd === 'afconvert') {
        const outWav = args[args.length - 1]
        await writeFile(outWav, wavBytes)
      }
      return { stdout: Buffer.alloc(0), stderr: '', exitCode: 0 }
    })
    const macProvider = new SystemTtsProvider({ platform: 'darwin', runner: macRunner })
    const macOut = await macProvider.synthesize({ text: '测试', voice: 'Tingting', rate: '+0%' })
    expect(macOut.mimeType).toBe('audio/wav')
    expect(macRunner).toHaveBeenCalledTimes(2)

    const linuxProvider = new SystemTtsProvider({
      platform: 'linux',
      runner: vi.fn(async () => ({ stdout: Buffer.from(wavBytes), stderr: '', exitCode: 0 }))
    })
    const linuxOut = await linuxProvider.synthesize({ text: '你好' })
    expect(linuxOut.mimeType).toBe('audio/wav')
  })
})

describe('OpenAiTtsProvider & OpenAiSttProvider', () => {
  it('calls /audio/speech with selected AI provider and redacts failures', async () => {
    const mp3 = sampleMp3()
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(Buffer.from(mp3), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' }
      })
    )
    const provider = new OpenAiTtsProvider({
      getProviders: () => [
        mockAiProvider({ id: 'first', apiKey: 'key-1' }),
        mockAiProvider({ id: 'chosen', apiKey: 'key-chosen' })
      ],
      getParams: () => ({ aiProviderId: 'chosen', model: 'gpt-4o-mini-tts', voice: 'nova' }),
      fetch: fetcher
    })

    expect(provider.isReady()).toBe(true)
    const out = await provider.synthesize({ text: '你好世界', rate: '+20%' })
    expect(out.mimeType).toBe('audio/mpeg')
    expect(out.voiceId).toBe('nova')
    const [url, init] = fetcher.mock.calls[0]
    expect(url).toBe('https://voice.invalid/v1/audio/speech')
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer key-chosen' })
    expect(init?.redirect).toBe('error')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'gpt-4o-mini-tts',
      voice: 'nova',
      speed: 1.2
    })

    // 发生 HTTP 401 时必须脱敏，不得泄露密钥。
    fetcher.mockResolvedValueOnce(new Response('secret-voice-key-123', { status: 401 }))
    await expect(provider.synthesize({ text: '失败测试' })).rejects.toThrow(
      /OpenAI 兼容语音合成失败/
    )
  })

  it('routes OpenAiSttProvider using configured provider, model and language', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ text: '  已识别文本  ' }))
    const stt = new OpenAiSttProvider({
      getProviders: () => [mockAiProvider({ id: 'stt-1' })],
      getParams: () => ({
        aiProviderId: 'stt-1',
        model: 'FunAudioLLM/SenseVoiceSmall',
        language: 'zh'
      }),
      fetch: fetcher
    })
    expect(stt.isReady()).toBe(true)
    const res = await stt.transcribe({
      audioBase64: Buffer.from(sampleWav()).toString('base64')
    })
    expect(res).toEqual({ text: '已识别文本' })
    const body = fetcher.mock.calls[0][1]?.body as FormData
    expect(body.get('model')).toBe('FunAudioLLM/SenseVoiceSmall')
    expect(body.get('language')).toBe('zh')
  })
})

describe('LocalNeuralVoiceManager (M2 & M3)', () => {
  /**
   * 生成真实 ZIP 归档及其 SHA-256，供离线下载/校验/解压测试复用。
   * @param entries 文件名与内容映射。
   * @param outFile 输出 ZIP 路径。
   * @returns 文件 SHA-256 摘要。
   */
  async function createZipFixture(
    entries: Record<string, string>,
    outFile: string
  ): Promise<string> {
    const zip = new AdmZip()
    for (const [name, content] of Object.entries(entries)) {
      zip.addFile(name, Buffer.from(content, 'utf8'))
    }
    zip.writeZip(outFile)
    return createHash('sha256')
      .update(await readFile(outFile))
      .digest('hex')
  }

  it('rejects archive path traversal entries', async () => {
    const root = await makeTempDir('cai-safe-path-')
    expect(() => assertSafeArchiveEntryPath(root, '../escape.txt')).toThrow('路径穿越')
    expect(() => assertSafeArchiveEntryPath(root, '/etc/passwd')).toThrow('绝对路径')
    expect(assertSafeArchiveEntryPath(root, 'bin/sherpa-onnx-offline-tts.exe')).toContain('bin')
  })

  it('downloads, verifies SHA-256, synthesizes Kokoro TTS, transcribes SenseVoice STT, and uninstalls cleanly', async () => {
    const dataRoot = await makeTempDir('cai-voice-root-')
    const fixtureDir = await makeTempDir('cai-voice-fixtures-')

    const runtimeZip = join(fixtureDir, 'runtime.zip')
    const runtimeSha = await createZipFixture(
      {
        'pkg/bin/sherpa-onnx-offline-tts.exe': 'mock-tts-bin',
        'pkg/bin/sherpa-onnx-offline.exe': 'mock-stt-bin'
      },
      runtimeZip
    )
    const ttsModelZip = join(fixtureDir, 'kokoro.zip')
    const ttsModelSha = await createZipFixture(
      {
        'kokoro/model.int8.onnx': 'mock-model',
        'kokoro/voices.bin': 'mock-voices',
        'kokoro/tokens.txt': 'mock-tokens'
      },
      ttsModelZip
    )
    const sttModelZip = join(fixtureDir, 'sensevoice.zip')
    const sttModelSha = await createZipFixture(
      {
        'sv/model.int8.onnx': 'mock-sv-model',
        'sv/tokens.txt': 'mock-sv-tokens'
      },
      sttModelZip
    )

    const manifests: Record<'tts' | 'stt', LocalVoiceEngineManifest> = {
      tts: {
        kind: 'tts',
        engineName: 'Kokoro Test',
        license: 'Apache-2.0',
        approxSizeLabel: '1 MB',
        runtime: {
          id: 'rt',
          url: 'https://fixture.local/runtime.zip',
          archiveName: 'runtime.zip',
          format: 'zip',
          sha256: runtimeSha,
          requiredFiles: ['bin/sherpa-onnx-offline-tts.exe', 'bin/sherpa-onnx-offline.exe']
        },
        model: {
          id: 'kokoro',
          url: 'https://fixture.local/kokoro.zip',
          archiveName: 'kokoro.zip',
          format: 'zip',
          sha256: ttsModelSha,
          requiredFiles: ['model.int8.onnx', 'voices.bin', 'tokens.txt']
        }
      },
      stt: {
        kind: 'stt',
        engineName: 'SenseVoice Test',
        license: 'Apache-2.0',
        approxSizeLabel: '1 MB',
        runtime: {
          id: 'rt',
          url: 'https://fixture.local/runtime.zip',
          archiveName: 'runtime.zip',
          format: 'zip',
          sha256: runtimeSha,
          requiredFiles: ['bin/sherpa-onnx-offline-tts.exe', 'bin/sherpa-onnx-offline.exe']
        },
        model: {
          id: 'sv',
          url: 'https://fixture.local/sensevoice.zip',
          archiveName: 'sensevoice.zip',
          format: 'zip',
          sha256: sttModelSha,
          requiredFiles: ['model.int8.onnx', 'tokens.txt']
        }
      }
    }

    const urlToFile: Record<string, string> = {
      'https://fixture.local/runtime.zip': runtimeZip,
      'https://fixture.local/kokoro.zip': ttsModelZip,
      'https://fixture.local/sensevoice.zip': sttModelZip
    }

    const wavBytes = sampleWav()
    const runner = vi.fn(async (_cmd, args) => {
      const outArg = args.find((a) => a.startsWith('--output-filename='))
      if (outArg) {
        await writeFile(outArg.slice('--output-filename='.length), wavBytes)
        return { stdout: Buffer.alloc(0), stderr: '', exitCode: 0 }
      }
      return {
        stdout: Buffer.from('{"text": "本地离线识别成功"}\n', 'utf8'),
        stderr: '',
        exitCode: 0
      }
    })

    const manager = new LocalNeuralVoiceManager({
      getDataRoot: () => dataRoot,
      platform: 'win32',
      manifestOverrides: manifests,
      downloader: async (url, dest, { onProgress }) => {
        const bytes = await readFile(urlToFile[url])
        await mkdir(join(dest, '..'), { recursive: true })
        await writeFile(dest, bytes)
        onProgress(bytes.length, bytes.length)
      },
      runner
    })

    await manager.init()
    expect(manager.isReady('tts')).toBe(false)
    expect(manager.isReady('stt')).toBe(false)

    // 下载并安装 TTS + STT
    const ttsStatus = await manager.downloadAndInstall('tts')
    expect(ttsStatus.status).toBe('ready')
    expect(ttsStatus.installed).toBe(true)
    expect(ttsStatus.diskBytes).toBeGreaterThan(0)

    const ttsOut = await manager.synthesize({ text: '你好大肥鱼', voice: 'zm_010', rate: '+25%' })
    expect(ttsOut.mimeType).toBe('audio/wav')
    expect(ttsOut.voiceId).toBe('zm_010')
    expect(runner.mock.calls[0][1]).toContain('--sid=95')

    const sttStatus = await manager.downloadAndInstall('stt')
    expect(sttStatus.status).toBe('ready')
    const sttOut = await manager.transcribe({
      audioBase64: Buffer.from(wavBytes).toString('base64'),
      language: 'zh-CN'
    })
    expect(sttOut).toEqual({ text: '本地离线识别成功' })

    // 卸载清理验证
    const afterTtsUninstall = await manager.uninstall('tts')
    expect(afterTtsUninstall.installed).toBe(false)
    expect(manager.isReady('stt')).toBe(true)
    await manager.uninstall('stt')
    expect(manager.isReady('stt')).toBe(false)
    manager.dispose()
  })

  it('rejects tampered archive when SHA-256 mismatches', async () => {
    const dataRoot = await makeTempDir('cai-voice-sha-')
    const fixtureDir = await makeTempDir('cai-voice-sha-fix-')
    const zipFile = join(fixtureDir, 'bad.zip')
    await createZipFixture({ 'bin/sherpa-onnx-offline-tts.exe': 'bad' }, zipFile)

    const manager = new LocalNeuralVoiceManager({
      getDataRoot: () => dataRoot,
      platform: 'win32',
      manifestOverrides: {
        tts: {
          kind: 'tts',
          engineName: 'Tampered',
          license: 'Apache-2.0',
          approxSizeLabel: '1 MB',
          runtime: {
            id: 'rt',
            url: 'https://fixture.local/bad.zip',
            archiveName: 'bad.zip',
            format: 'zip',
            sha256: '0'.repeat(64),
            requiredFiles: ['bin/sherpa-onnx-offline-tts.exe']
          },
          model: {
            id: 'm',
            url: 'https://fixture.local/bad.zip',
            archiveName: 'bad.zip',
            format: 'zip',
            sha256: '0'.repeat(64),
            requiredFiles: ['model.int8.onnx']
          }
        }
      },
      downloader: async (_url, dest) => {
        await mkdir(join(dest, '..'), { recursive: true })
        await writeFile(dest, await readFile(zipFile))
      }
    })

    await expect(manager.downloadAndInstall('tts')).rejects.toThrow('SHA-256')
    expect(manager.getStatus('tts').status).toBe('error')
  })

  it('parses both JSON and plain sherpa-onnx CLI transcription output', () => {
    expect(parseSherpaOfflineSttOutput('log line\n{"text": "测试文本"}\n')).toBe('测试文本')
    expect(parseSherpaOfflineSttOutput('----\naudio.wav\n纯文本输出\n')).toBe('纯文本输出')
  })
})

describe('createDshPetVoiceBridge', () => {
  it('bridges voice synthesis, dynamic voices, cacheScope, and speech recognition', async () => {
    let activeId = 'builtin-system-tts'
    let params: Record<string, unknown> = { voice: 'v1' }
    const wavBytes = sampleWav()
    const invoke = vi.fn(async (type: 'tts' | 'stt', input: any) => {
      if (type === 'tts') {
        return {
          audioBase64: Buffer.from(wavBytes).toString('base64'),
          mimeType: 'audio/wav' as const,
          voiceId: input.voice
        }
      }
      return { text: '桥接识别结果' }
    })

    const bridge = createDshPetVoiceBridge({
      getDefaultProviderId: (type) => (type === 'tts' ? activeId : 'builtin-openai-stt'),
      getParams: () => params,
      listVoices: async () => [{ id: 'v1', name: '音色一', tag: '女 · 中文', default: true }],
      invoke: invoke as any
    })

    const scope1 = bridge.voice.cacheScope()
    params = { voice: 'v2' }
    const scope2 = bridge.voice.cacheScope()
    activeId = 'builtin-local-tts'
    const scope3 = bridge.voice.cacheScope()
    expect(scope1).not.toBe(scope2)
    expect(scope2).not.toBe(scope3)

    const voices = await bridge.voice.listVoices()
    expect(voices).toEqual([{ id: 'v1', name: '音色一', tag: '女 · 中文', default: true }])

    const synth = await bridge.voice.synthesize({ text: '你好', rate: '+0%', voice: 'v1' })
    expect(synth.mimeType).toBe('audio/wav')
    expect(synth.audio).toEqual(wavBytes)

    const text = await bridge.speech.transcribe({ audio: wavBytes, language: 'zh' })
    expect(text).toBe('桥接识别结果')

    const aborted = new AbortController()
    aborted.abort()
    await expect(
      bridge.speech.transcribe({ audio: wavBytes }, aborted.signal)
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})
