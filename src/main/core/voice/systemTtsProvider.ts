import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TtsInput, TtsOutput, TtsVoiceInfo } from '@shared/providerShared'
import {
  assertValidTtsAudio,
  normalizeTtsText,
  normalizeVoiceId,
  rateToSapiRate,
  rateToSpeedMultiplier
} from './audioUtils'

/** 系统原生合成单次超时时间（ms）。 */
const SYSTEM_TTS_TIMEOUT_MS = 15_000
/** 音色列表缓存有效期（ms）。 */
const VOICE_CACHE_TTL_MS = 60_000

/** 子进程执行结果。 */
export interface SystemProcessResult {
  stdout: Buffer
  stderr: string
  exitCode: number | null
}

/** 子进程执行器签名，便于单测注入替身。 */
export type SystemProcessRunner = (
  command: string,
  args: string[],
  options: {
    stdin?: string
    env?: Record<string, string | undefined>
    timeoutMs: number
  }
) => Promise<SystemProcessResult>

/** 系统原生 TTS 可选配置。 */
export interface SystemTtsProviderOptions {
  platform?: NodeJS.Platform
  runner?: SystemProcessRunner
  getParams?: () => Record<string, unknown>
}

/**
 * 以非 Shell 方式执行子进程，并通过 stdin 传入纯文本避免命令注入。
 * @param command 可执行文件名。
 * @param args 固定参数列表。
 * @param options stdin 内容、环境变量与超时设置。
 * @returns 子进程输出与退出码。
 * @throws 启动失败或超时时抛错。
 */
export function runSystemProcess(
  command: string,
  args: string[],
  options: {
    stdin?: string
    env?: Record<string, string | undefined>
    timeoutMs: number
  }
): Promise<SystemProcessResult> {
  return new Promise((resolve, reject) => {
    // 明确关闭 shell 解析，防止特殊字符触发命令注入。
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      env: { ...process.env, ...options.env }
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let finished = false
    const timer = setTimeout(() => {
      if (finished) return
      finished = true
      child.kill()
      reject(new Error('系统语音合成超时'))
    }, options.timeoutMs)
    timer.unref?.()

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.on('error', (error) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (exitCode) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8').trim(),
        exitCode
      })
    })
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin, 'utf8')
    }
    child.stdin.end()
  })
}

/**
 * 生成 Windows 枚举音色脚本（优先 WinRT OneCore，不可用时回退 System.Speech）。
 * @returns UTF-8 PowerShell 脚本文本。
 */
function buildWindowsListVoicesScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$items = @()',
    'try {',
    '  $null = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]',
    '  foreach ($v in [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices) {',
    '    $items += [PSCustomObject]@{ id = $v.Id; name = $v.DisplayName; locale = $v.Language; gender = $v.Gender.ToString(); engine = "winrt" }',
    '  }',
    '} catch {}',
    'if ($items.Count -eq 0) {',
    '  Add-Type -AssemblyName System.Speech',
    '  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    '  foreach ($v in $synth.GetInstalledVoices()) {',
    '    if ($v.Enabled) {',
    '      $info = $v.VoiceInfo',
    '      $items += [PSCustomObject]@{ id = $info.Name; name = $info.Name; locale = $info.Culture.Name; gender = $info.Gender.ToString(); engine = "sapi" }',
    '    }',
    '  }',
    '  $synth.Dispose()',
    '}',
    '$items | ConvertTo-Json -Compress'
  ].join('\n')
}

/**
 * 生成 Windows 语音合成脚本：文本只从 stdin 读取，路径与参数只从环境变量读取。
 * @returns UTF-8 PowerShell 脚本文本。
 */
function buildWindowsSynthesizeScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$text = [Console]::In.ReadToEnd()',
    'if ([string]::IsNullOrWhiteSpace($text)) { throw "empty text" }',
    '$outPath = $env:CAI_TTS_OUT',
    '$voiceId = $env:CAI_TTS_VOICE',
    '$speed = [double]$env:CAI_TTS_SPEED',
    '$sapiRate = [int]$env:CAI_TTS_SAPI_RATE',
    '$done = $false',
    'try {',
    '  $null = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]',
    '  $null = [Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType=WindowsRuntime]',
    '  $null = [System.WindowsRuntimeSystemExtensions]',
    '  $synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer',
    '  if (-not [string]::IsNullOrWhiteSpace($voiceId)) {',
    '    $matched = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices | Where-Object { $_.Id -eq $voiceId -or $_.DisplayName -eq $voiceId } | Select-Object -First 1',
    '    if ($matched) { $synth.Voice = $matched }',
    '  }',
    '  if ($synth.Options) { $synth.Options.SpeakingRate = $speed }',
    '  $op = $synth.SynthesizeTextToStreamAsync($text)',
    '  $stream = [System.WindowsRuntimeSystemExtensions]::AsTask($op).GetAwaiter().GetResult()',
    '  $size = [uint32]$stream.Size',
    '  if ($size -gt 0) {',
    '    $reader = New-Object Windows.Storage.Streams.DataReader($stream.GetInputStreamAt(0))',
    '    $loadOp = $reader.LoadAsync($size)',
    '    $null = [System.WindowsRuntimeSystemExtensions]::AsTask($loadOp).GetAwaiter().GetResult()',
    '    $bytes = New-Object byte[] $size',
    '    $reader.ReadBytes($bytes)',
    '    [System.IO.File]::WriteAllBytes($outPath, $bytes)',
    '    $reader.Dispose()',
    '    $done = $true',
    '  }',
    '  $stream.Dispose()',
    '  $synth.Dispose()',
    '} catch {}',
    'if (-not $done) {',
    '  Add-Type -AssemblyName System.Speech',
    '  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    '  if (-not [string]::IsNullOrWhiteSpace($voiceId)) {',
    '    try { $synth.SelectVoice($voiceId) } catch {}',
    '  }',
    '  $synth.Rate = $sapiRate',
    '  $synth.SetOutputToWaveFile($outPath)',
    '  $synth.Speak($text)',
    '  $synth.SetOutputToNull()',
    '  $synth.Dispose()',
    '}'
  ].join('\n')
}

/**
 * 按中文优先规则排序音色并标记默认项。
 * @param voices 原始解析得到的音色数组。
 * @returns 排序且去重后的音色列表。
 */
export function sortAndMarkSystemVoices(voices: TtsVoiceInfo[]): TtsVoiceInfo[] {
  const deduped = new Map<string, TtsVoiceInfo>()
  for (const voice of voices) {
    if (!voice.id || deduped.has(voice.id)) continue
    deduped.set(voice.id, { ...voice, default: false })
  }
  const list = Array.from(deduped.values()).sort((a, b) => {
    const aZh = (a.locale || '').toLowerCase().startsWith('zh') ? 0 : 1
    const bZh = (b.locale || '').toLowerCase().startsWith('zh') ? 0 : 1
    if (aZh !== bZh) return aZh - bZh
    return a.name.localeCompare(b.name, 'zh-CN')
  })
  if (list.length > 0) {
    list[0] = { ...list[0], default: true }
  }
  return list
}

/**
 * 解析 macOS `say -v '?'` 的输出为音色列表。
 * @param raw `say -v '?'` 标准输出文本。
 * @returns 排序后的音色元数据。
 */
export function parseMacSayVoices(raw: string): TtsVoiceInfo[] {
  const voices: TtsVoiceInfo[] = []
  for (const line of raw.split(/\r?\n/)) {
    const match = /^(.+?)\s+([a-z]{2,3}[_-][A-Za-z0-9_-]+)\s+#/.exec(line.trim())
    if (!match) continue
    const name = match[1].trim()
    const locale = match[2].replace('_', '-')
    voices.push({
      id: name,
      name,
      locale,
      tag: locale
    })
  }
  return sortAndMarkSystemVoices(voices)
}

/**
 * 解析 Windows PowerShell 枚举音色返回的 JSON。
 * @param raw 标准输出 JSON 文本。
 * @returns 排序后的音色列表。
 */
export function parseWindowsVoicesJson(raw: string): TtsVoiceInfo[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const parsed = JSON.parse(trimmed) as unknown
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  const voices: TtsVoiceInfo[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const item = row as Record<string, unknown>
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const name = typeof item.name === 'string' ? item.name.trim() : id
    const locale = typeof item.locale === 'string' ? item.locale.trim() : ''
    const gender = typeof item.gender === 'string' ? item.gender.trim() : ''
    if (!id) continue
    const genderLabel =
      gender.toLowerCase() === 'female' ? '女' : gender.toLowerCase() === 'male' ? '男' : ''
    const tag = [genderLabel, locale].filter(Boolean).join(' · ')
    voices.push({ id, name, locale: locale || undefined, tag: tag || undefined })
  }
  return sortAndMarkSystemVoices(voices)
}

/**
 * 系统原生离线语音合成提供者（零第三方依赖、纯 MIT 合规）。
 */
export class SystemTtsProvider {
  private readonly platform: NodeJS.Platform
  private readonly runner: SystemProcessRunner
  private readonly getParams: () => Record<string, unknown>
  private cachedVoices: { expiresAt: number; voices: TtsVoiceInfo[] } | null = null

  /**
   * 初始化系统原生 TTS 提供者。
   * @param options 平台、进程执行器及参数读取器覆盖（供单测注入）。
   * @returns 新的系统原生 TTS 提供者实例。
   */
  constructor(options: SystemTtsProviderOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.runner = options.runner ?? runSystemProcess
    this.getParams = options.getParams ?? (() => ({}))
  }

  /**
   * 判断当前操作系统是否具备原生兜底合成能力。
   * @returns Windows 与 macOS 返回 true，其他平台按需尝试返回 true。
   */
  public isSupported(): boolean {
    return this.platform === 'win32' || this.platform === 'darwin' || this.platform === 'linux'
  }

  /**
   * 枚举当前操作系统已安装的本地音色（带短期缓存）。
   * @returns 可选音色列表；查询失败时返回空数组而不阻断设置页。
   */
  public async listVoices(): Promise<TtsVoiceInfo[]> {
    const now = Date.now()
    if (this.cachedVoices && this.cachedVoices.expiresAt > now) {
      return this.cachedVoices.voices
    }
    try {
      let voices: TtsVoiceInfo[] = []
      if (this.platform === 'win32') {
        const result = await this.runner(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
          { stdin: buildWindowsListVoicesScript(), timeoutMs: 10_000 }
        )
        if (result.exitCode === 0) {
          voices = parseWindowsVoicesJson(result.stdout.toString('utf8'))
        }
      } else if (this.platform === 'darwin') {
        const result = await this.runner('say', ['-v', '?'], { timeoutMs: 8_000 })
        if (result.exitCode === 0) {
          voices = parseMacSayVoices(result.stdout.toString('utf8'))
        }
      } else if (this.platform === 'linux') {
        voices = [
          { id: 'zh', name: '中文 (espeak-ng)', locale: 'zh-CN', tag: '离线', default: true }
        ]
      }
      this.cachedVoices = { expiresAt: now + VOICE_CACHE_TTL_MS, voices }
      return voices
    } catch {
      return []
    }
  }

  /**
   * 使用当前操作系统自带语音引擎将文本合成为 WAV 音频。
   * @param input 文本、可选音色与语速。
   * @returns Base64 编码的 WAV 音频与实际音色标识。
   * @throws 输入非法、系统合成失败或产出损坏音频时抛错。
   */
  public async synthesize(input: TtsInput): Promise<TtsOutput> {
    const text = normalizeTtsText(input.text)
    const params = this.getParams()
    const requestedVoice = normalizeVoiceId(input.voice) ?? normalizeVoiceId(params.voice)
    const rateExpr = input.rate ?? (typeof params.rate === 'string' ? params.rate : '+0%')
    const speed = rateToSpeedMultiplier(rateExpr)
    const sapiRate = rateToSapiRate(rateExpr)

    if (this.platform === 'win32') {
      return await this.synthesizeWindows(text, requestedVoice, speed, sapiRate)
    }
    if (this.platform === 'darwin') {
      return await this.synthesizeMac(text, requestedVoice, speed)
    }
    if (this.platform === 'linux') {
      return await this.synthesizeLinux(text, requestedVoice, speed)
    }
    throw new Error(`当前平台（${this.platform}）暂不支持系统原生语音合成`)
  }

  /**
   * Windows 平台通过 PowerShell + WinRT/SAPI5 离线输出 WAV。
   * @param text 已校验待朗读正文。
   * @param voice 可选系统音色 ID。
   * @param speed 播放倍率。
   * @param sapiRate SAPI5 语速档位。
   * @returns WAV 格式合成输出。
   * @throws 合成子进程失败或未产出合法 WAV 时抛错。
   */
  private async synthesizeWindows(
    text: string,
    voice: string | undefined,
    speed: number,
    sapiRate: number
  ): Promise<TtsOutput> {
    const workDir = await mkdtemp(join(tmpdir(), 'cai-sys-tts-'))
    const outFile = join(workDir, `${randomUUID()}.wav`)
    const scriptFile = join(workDir, 'synth.ps1')
    try {
      // 将脚本写入隔离临时目录，正文经 stdin 管道传入，杜绝命令行注入。
      await writeFile(scriptFile, buildWindowsSynthesizeScript(), 'utf8')
      const result = await this.runner(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile],
        {
          stdin: text,
          env: {
            CAI_TTS_OUT: outFile,
            CAI_TTS_VOICE: voice ?? '',
            CAI_TTS_SPEED: String(speed),
            CAI_TTS_SAPI_RATE: String(sapiRate)
          },
          timeoutMs: SYSTEM_TTS_TIMEOUT_MS
        }
      )
      if (result.exitCode !== 0) {
        throw new Error('Windows 系统语音合成失败，请确认系统已安装语音包')
      }
      const bytes = new Uint8Array(await readFile(outFile))
      const mimeType = assertValidTtsAudio(bytes, 'audio/wav')
      return {
        audioBase64: Buffer.from(bytes).toString('base64'),
        mimeType,
        ...(voice ? { voiceId: voice } : {})
      }
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /**
   * macOS 平台通过 `say` 与 `afconvert` 离线输出 WAV。
   * @param text 已校验待朗读正文。
   * @param voice 可选系统音色名。
   * @param speed 播放倍率。
   * @returns WAV 格式合成输出。
   * @throws 外部系统命令失败或输出非法时抛错。
   */
  private async synthesizeMac(
    text: string,
    voice: string | undefined,
    speed: number
  ): Promise<TtsOutput> {
    const workDir = await mkdtemp(join(tmpdir(), 'cai-sys-tts-'))
    const textFile = join(workDir, 'input.txt')
    const aiffFile = join(workDir, 'out.aiff')
    const wavFile = join(workDir, 'out.wav')
    try {
      await writeFile(textFile, text, 'utf8')
      const rateWpm = Math.max(90, Math.min(360, Math.round(180 * speed)))
      const sayArgs = ['-f', textFile, '-r', String(rateWpm), '-o', aiffFile]
      if (voice) sayArgs.unshift('-v', voice)
      const sayRes = await this.runner('say', sayArgs, { timeoutMs: SYSTEM_TTS_TIMEOUT_MS })
      if (sayRes.exitCode !== 0) {
        throw new Error('macOS 系统语音合成失败')
      }
      const convRes = await this.runner(
        'afconvert',
        ['-f', 'WAVE', '-d', 'LEI16', aiffFile, wavFile],
        { timeoutMs: SYSTEM_TTS_TIMEOUT_MS }
      )
      if (convRes.exitCode !== 0) {
        throw new Error('macOS 系统语音格式转换失败')
      }
      const bytes = new Uint8Array(await readFile(wavFile))
      const mimeType = assertValidTtsAudio(bytes, 'audio/wav')
      return {
        audioBase64: Buffer.from(bytes).toString('base64'),
        mimeType,
        ...(voice ? { voiceId: voice } : {})
      }
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /**
   * Linux 平台调用用户系统已安装的外部 `espeak-ng` 命令行（不打包任何 GPL 库）。
   * @param text 已校验待朗读正文。
   * @param voice 可选语音标识。
   * @param speed 播放倍率。
   * @returns WAV 格式合成输出。
   * @throws 未安装 `espeak-ng` 或合成失败时抛错。
   */
  private async synthesizeLinux(
    text: string,
    voice: string | undefined,
    speed: number
  ): Promise<TtsOutput> {
    const rateWpm = Math.max(80, Math.min(350, Math.round(175 * speed)))
    const args = ['--stdin', '--stdout', '-s', String(rateWpm)]
    if (voice) args.push('-v', voice)
    let result: SystemProcessResult
    try {
      result = await this.runner('espeak-ng', args, {
        stdin: text,
        timeoutMs: SYSTEM_TTS_TIMEOUT_MS
      })
    } catch {
      throw new Error('Linux 系统未检测到 espeak-ng，请安装它或切换本地神经语音/OpenAI 语音')
    }
    if (result.exitCode !== 0) {
      throw new Error('Linux 系统语音合成失败')
    }
    const bytes = new Uint8Array(result.stdout)
    const mimeType = assertValidTtsAudio(bytes, 'audio/wav')
    return {
      audioBase64: Buffer.from(bytes).toString('base64'),
      mimeType,
      ...(voice ? { voiceId: voice } : {})
    }
  }
}
