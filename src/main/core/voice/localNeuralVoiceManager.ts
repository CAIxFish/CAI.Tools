import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import AdmZip from 'adm-zip'
import * as tar from 'tar'
import { getZToolsRoot } from '../appData/appDataPaths'
import type {
  ProviderRuntimeStatus,
  SttInput,
  SttOutput,
  TtsInput,
  TtsOutput,
  TtsVoiceInfo
} from '@shared/providerShared'
import {
  assertValidSttWav,
  assertValidTtsAudio,
  decodeBoundedBase64,
  MAX_STT_AUDIO_BYTES,
  normalizeSpeechLanguage,
  normalizeTtsText,
  normalizeVoiceId,
  rateToSpeedMultiplier
} from './audioUtils'
import { runSystemProcess, type SystemProcessRunner } from './systemTtsProvider'

/** 本地神经语音支持的两类能力。 */
export type LocalNeuralVoiceKind = 'tts' | 'stt'

/** 单个可按需下载的资源包描述。 */
export interface LocalVoiceArtifactSpec {
  id: string
  url: string
  archiveName: string
  format: 'tar.bz2' | 'tar.gz' | 'zip'
  /** 可选强校验 SHA-256（配置后不匹配直接拒绝落盘）。 */
  sha256?: string
  /** 解压后必须存在的相对路径清单（用于完整性校验）。 */
  requiredFiles: string[]
}

/** 单个本地神经语音引擎的下载清单。 */
export interface LocalVoiceEngineManifest {
  kind: LocalNeuralVoiceKind
  engineName: string
  license: string
  approxSizeLabel: string
  runtime: LocalVoiceArtifactSpec
  model: LocalVoiceArtifactSpec
}

/** 本地神经语音文件下载器签名（便于单测替换）。 */
export type LocalVoiceDownloader = (
  url: string,
  destFile: string,
  options: {
    signal: AbortSignal
    onProgress: (downloadedBytes: number, totalBytes: number) => void
  }
) => Promise<void>

/** 本地神经语音配置选项。 */
export interface LocalNeuralVoiceManagerOptions {
  getDataRoot?: () => string
  platform?: NodeJS.Platform
  arch?: string
  idleTimeoutMs?: number
  downloader?: LocalVoiceDownloader
  runner?: SystemProcessRunner
  getParams?: (kind: LocalNeuralVoiceKind) => Record<string, unknown>
  manifestOverrides?: Partial<Record<LocalNeuralVoiceKind, LocalVoiceEngineManifest>>
}

/** 默认本地神经语音资源根目录名（位于 ~/.cai-tools/voice-engine）。 */
const VOICE_ENGINE_DIR = 'voice-engine'
/** 推理完成后的默认空闲回收时间（5 分钟）。 */
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000
/** 单次本地推理超时（ms）。 */
const LOCAL_INFERENCE_TIMEOUT_MS = 25_000
/** 默认 sherpa-onnx 预编译发布版本（Apache-2.0）。 */
const SHERPA_ONNX_VERSION = 'v1.12.10'

/** GitHub 加速前缀候选，沿用 ffmpeg 管理器的多站策略。 */
const GITHUB_MIRROR_PREFIXES = [
  '',
  'https://gh-proxy.org/',
  'https://hk.gh-proxy.org/',
  'https://cdn.gh-proxy.org/'
]

/** Kokoro-82M v1.1-zh (Apache-2.0) 精选常用中英音色表（sid 对应 voices.bin 索引）。 */
export const LOCAL_KOKORO_VOICES: ReadonlyArray<TtsVoiceInfo & { sid: number }> = [
  {
    id: 'zf_001',
    name: '晓雅 (Kokoro)',
    locale: 'zh-CN',
    tag: '女 · 自然',
    sid: 45,
    default: true
  },
  { id: 'zf_002', name: '晨曦 (Kokoro)', locale: 'zh-CN', tag: '女 · 柔和', sid: 46 },
  { id: 'zf_003', name: '清荷 (Kokoro)', locale: 'zh-CN', tag: '女 · 知性', sid: 47 },
  { id: 'zf_004', name: '明月 (Kokoro)', locale: 'zh-CN', tag: '女 · 活泼', sid: 48 },
  { id: 'zm_010', name: '云帆 (Kokoro)', locale: 'zh-CN', tag: '男 · 沉稳', sid: 95 },
  { id: 'zm_011', name: '旭阳 (Kokoro)', locale: 'zh-CN', tag: '男 · 明朗', sid: 96 },
  { id: 'af_heart', name: 'Heart (Kokoro)', locale: 'en-US', tag: '女 · 英文自然', sid: 3 },
  { id: 'am_adam', name: 'Adam (Kokoro)', locale: 'en-US', tag: '男 · 英文沉稳', sid: 11 }
]

/**
 * 构建当前平台的 sherpa-onnx 独立预编译运行包描述。
 * @param platform 目标操作系统。
 * @param arch 目标 CPU 架构。
 * @returns 运行时归档下载与完整性描述。
 */
export function buildSherpaRuntimeArtifact(
  platform: NodeJS.Platform,
  arch: string
): LocalVoiceArtifactSpec {
  const exe = platform === 'win32' ? '.exe' : ''
  const target =
    platform === 'win32'
      ? 'win-x64-shared'
      : platform === 'darwin'
        ? 'osx-universal2-shared'
        : arch === 'arm64'
          ? 'linux-aarch64-shared'
          : 'linux-x64-shared'
  const archiveName = `sherpa-onnx-${SHERPA_ONNX_VERSION}-${target}.tar.bz2`
  return {
    id: `sherpa-onnx-${SHERPA_ONNX_VERSION}-${target}`,
    url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/${SHERPA_ONNX_VERSION}/${archiveName}`,
    archiveName,
    format: 'tar.bz2',
    requiredFiles: [`bin/sherpa-onnx-offline-tts${exe}`, `bin/sherpa-onnx-offline${exe}`]
  }
}

/**
 * 构建指定能力（TTS / STT）的默认离线神经语音清单。
 * @param kind 能力类型（tts 或 stt）。
 * @param platform 目标操作系统。
 * @param arch 目标 CPU 架构。
 * @returns 包含运行时与模型包信息的完整清单。
 */
export function buildDefaultLocalVoiceManifest(
  kind: LocalNeuralVoiceKind,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): LocalVoiceEngineManifest {
  const runtime = buildSherpaRuntimeArtifact(platform, arch)
  if (kind === 'tts') {
    return {
      kind: 'tts',
      engineName: 'Kokoro-82M v1.1-zh (INT8 ONNX)',
      license: 'Apache-2.0',
      approxSizeLabel: '约 165 MB（含独立推理运行时）',
      runtime,
      model: {
        id: 'kokoro-int8-multi-lang-v1_1',
        url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2',
        archiveName: 'kokoro-int8-multi-lang-v1_1.tar.bz2',
        format: 'tar.bz2',
        requiredFiles: ['model.int8.onnx', 'voices.bin', 'tokens.txt']
      }
    }
  }
  return {
    kind: 'stt',
    engineName: 'SenseVoice-Small (INT8 ONNX)',
    license: 'Apache-2.0',
    approxSizeLabel: '约 245 MB（含独立推理运行时）',
    runtime,
    model: {
      id: 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17',
      url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2',
      archiveName: 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2',
      format: 'tar.bz2',
      requiredFiles: ['model.int8.onnx', 'tokens.txt']
    }
  }
}

/**
 * 计算本地文件的 SHA-256 十六进制摘要。
 * @param filePath 本地文件绝对路径。
 * @returns 小写 64 位 SHA-256 摘要。
 */
export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  const bytes = await readFile(filePath)
  hash.update(bytes)
  return hash.digest('hex')
}

/**
 * 校验目标相对路径是否严格落在指定根目录以内，防止归档路径穿越。
 * @param rootDir 受控解压根目录。
 * @param entryPath 归档条目相对路径。
 * @returns 合法解析后的绝对路径。
 * @throws 路径越界、含绝对路径或包含非法段时抛错。
 */
export function assertSafeArchiveEntryPath(rootDir: string, entryPath: string): string {
  const normalized = entryPath.replaceAll('\\', '/')
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`归档包含非法绝对路径：${entryPath}`)
  }
  const segments = normalized.split('/').filter(Boolean)
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`归档包含路径穿越段：${entryPath}`)
  }
  const base = resolve(rootDir)
  const target = resolve(base, normalized)
  const rel = relative(base, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`归档路径逃逸目标目录：${entryPath}`)
  }
  return target
}

/**
 * 递归统计目录内所有普通文件的总字节数。
 * @param dirPath 目标目录路径。
 * @returns 总字节数；目录不存在时返回 0。
 */
async function calculateDirectoryBytes(dirPath: string): Promise<number> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true })
    let total = 0
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        total += await calculateDirectoryBytes(fullPath)
      } else if (entry.isFile()) {
        const info = await stat(fullPath)
        total += info.size
      }
    }
    return total
  } catch {
    return 0
  }
}

/**
 * 检查路径是否存在。
 * @param target 目标绝对路径。
 * @returns 存在时返回 true。
 */
async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

/**
 * 在目录内（含单层顶层嵌套目录）定位所有必需文件所在的根路径。
 * @param baseDir 解压目标目录。
 * @param requiredFiles 必需相对文件路径清单。
 * @returns 包含全部必需文件的目录路径；不满足时返回 null。
 */
async function locateContentRoot(
  baseDir: string,
  requiredFiles: readonly string[]
): Promise<string | null> {
  const checkDir = async (candidate: string): Promise<boolean> => {
    for (const rel of requiredFiles) {
      if (!(await pathExists(join(candidate, rel)))) return false
    }
    return true
  }
  if (await checkDir(baseDir)) return baseDir
  try {
    const entries = await readdir(baseDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const nested = join(baseDir, entry.name)
      if (await checkDir(nested)) return nested
    }
  } catch {
    return null
  }
  return null
}

/**
 * 默认流式下载实现：支持中断信号、进度回调与自动写入临时文件。
 * @param url 下载地址。
 * @param destFile 本地输出文件路径。
 * @param options 中断信号与进度回调。
 * @returns 下载落盘完成后结束的 Promise。
 * @throws HTTP 非 2xx、取消或写盘失败时抛错。
 */
async function defaultDownloadFile(
  url: string,
  destFile: string,
  options: {
    signal: AbortSignal
    onProgress: (downloadedBytes: number, totalBytes: number) => void
  }
): Promise<void> {
  const response = await fetch(url, {
    signal: options.signal,
    redirect: 'follow'
  })
  if (!response.ok || !response.body) {
    throw new Error(`下载失败（HTTP ${response.status}）`)
  }
  const totalBytes = Number(response.headers.get('content-length') || 0)
  let downloadedBytes = 0
  await mkdir(dirname(destFile), { recursive: true })
  const out = createWriteStream(destFile)
  const reader = response.body.getReader()
  const readable = new Readable({
    async read() {
      try {
        const { done, value } = await reader.read()
        if (done) {
          this.push(null)
          return
        }
        downloadedBytes += value.byteLength
        options.onProgress(downloadedBytes, totalBytes)
        this.push(Buffer.from(value))
      } catch (error) {
        this.destroy(error instanceof Error ? error : new Error(String(error)))
      }
    }
  })
  try {
    await pipeline(readable, out)
  } catch (error) {
    await rm(destFile, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * 安全解压归档到目标目录，拒绝路径穿越和符号链接。
 * @param archivePath 归档文件路径。
 * @param format 归档格式。
 * @param destDir 解压目标目录。
 * @param runner 系统命令执行器（用于 tar.bz2）。
 * @returns 解压完成后结束的 Promise。
 * @throws 归档包含越界路径或解压失败时抛错。
 */
async function extractArchiveSafely(
  archivePath: string,
  format: LocalVoiceArtifactSpec['format'],
  destDir: string,
  runner: SystemProcessRunner
): Promise<void> {
  await mkdir(destDir, { recursive: true })
  if (format === 'zip') {
    const zip = new AdmZip(archivePath)
    for (const entry of zip.getEntries()) {
      const target = assertSafeArchiveEntryPath(destDir, entry.entryName)
      if (entry.isDirectory) {
        await mkdir(target, { recursive: true })
      } else {
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, entry.getData())
      }
    }
    return
  }
  if (format === 'tar.gz') {
    await tar.extract({
      file: archivePath,
      cwd: destDir,
      strict: true,
      preservePaths: false,
      filter: (entryPath) => {
        assertSafeArchiveEntryPath(destDir, entryPath)
        return true
      }
    })
    return
  }
  // tar.bz2：先列表审计所有路径，再通过系统 tar 解压（Windows 10+/macOS/Linux 均内置 bsdtar/tar）。
  const listRes = await runner('tar', ['-tjf', archivePath], { timeoutMs: 60_000 })
  if (listRes.exitCode !== 0) {
    throw new Error('归档目录清单校验失败')
  }
  const entries = listRes.stdout
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (const entry of entries) {
    assertSafeArchiveEntryPath(destDir, entry)
  }
  const extractRes = await runner('tar', ['-xjf', archivePath, '-C', destDir], {
    timeoutMs: 180_000
  })
  if (extractRes.exitCode !== 0) {
    throw new Error('归档解压失败')
  }
  // 解压后再次扫描拒绝符号链接。
  await assertNoSymlinks(destDir)
}

/**
 * 递归校验目录内不存在符号链接。
 * @param dirPath 待检查目录。
 * @returns 检查通过后结束的 Promise。
 * @throws 发现符号链接时抛错。
 */
async function assertNoSymlinks(dirPath: string): Promise<void> {
  const entries = await readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dirPath, entry.name)
    const info = await lstat(full)
    if (info.isSymbolicLink()) {
      throw new Error(`拒绝解压包含符号链接的文件：${entry.name}`)
    }
    if (info.isDirectory()) {
      await assertNoSymlinks(full)
    }
  }
}

/**
 * 本地开源神经语音管理器（M2 & M3）。
 * 负责 Kokoro TTS 与 SenseVoice STT 的按需下载、SHA-256 校验、独立外部进程推理及空闲资源回收。
 * 运行时与模型均存放在 `<ztoolsRoot>/voice-engine/`，绝不打入主程序安装包，也不向主进程链接任何 GPL 库。
 */
export class LocalNeuralVoiceManager {
  private readonly getDataRoot: () => string
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly idleTimeoutMs: number
  private readonly downloader: LocalVoiceDownloader
  private readonly runner: SystemProcessRunner
  private readonly getParams: (kind: LocalNeuralVoiceKind) => Record<string, unknown>
  private readonly manifestOverrides: Partial<
    Record<LocalNeuralVoiceKind, LocalVoiceEngineManifest>
  >

  private readonly states: Record<LocalNeuralVoiceKind, ProviderRuntimeStatus> = {
    tts: { status: 'idle', installed: false, progress: 0 },
    stt: { status: 'idle', installed: false, progress: 0 }
  }
  private readonly activeDownloads = new Map<LocalNeuralVoiceKind, AbortController>()
  private readonly idleTimers = new Map<LocalNeuralVoiceKind, ReturnType<typeof setTimeout>>()
  private readonly serialQueues: Record<LocalNeuralVoiceKind, Promise<void>> = {
    tts: Promise.resolve(),
    stt: Promise.resolve()
  }
  private initialized = false

  /**
   * 创建本地神经语音管理器。
   * @param options 数据根目录、平台、下载器、执行器等可选覆盖。
   * @returns 新的管理器实例。
   */
  constructor(options: LocalNeuralVoiceManagerOptions = {}) {
    this.getDataRoot = options.getDataRoot ?? (() => getZToolsRoot())
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.downloader = options.downloader ?? defaultDownloadFile
    this.runner = options.runner ?? runSystemProcess
    this.getParams = options.getParams ?? (() => ({}))
    this.manifestOverrides = options.manifestOverrides ?? {}
  }

  /**
   * 获取本地语音引擎根目录（严格位于 CAI 隔离数据根之下）。
   * @returns 本地语音引擎目录绝对路径。
   */
  public getEngineRoot(): string {
    return join(this.getDataRoot(), VOICE_ENGINE_DIR)
  }

  /**
   * 获取指定能力的下载与完整性清单。
   * @param kind 能力类型（tts 或 stt）。
   * @returns 对应的引擎清单。
   */
  public getManifest(kind: LocalNeuralVoiceKind): LocalVoiceEngineManifest {
    return (
      this.manifestOverrides[kind] ?? buildDefaultLocalVoiceManifest(kind, this.platform, this.arch)
    )
  }

  /**
   * 初始化管理器并扫描磁盘上已安装的本地模型状态（不自动发起网络下载）。
   * @returns 扫描完成后结束的 Promise。
   */
  public async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    await Promise.all([this.refreshInstallState('tts'), this.refreshInstallState('stt')])
  }

  /**
   * 重新探测磁盘上指定能力的安装完整性并更新状态快照。
   * @param kind 能力类型（tts 或 stt）。
   * @returns 最新状态快照。
   */
  public async refreshInstallState(kind: LocalNeuralVoiceKind): Promise<ProviderRuntimeStatus> {
    if (this.activeDownloads.has(kind)) {
      return this.getStatus(kind)
    }
    const manifest = this.getManifest(kind)
    const runtimeRoot = await locateContentRoot(
      join(this.getEngineRoot(), 'runtime'),
      manifest.runtime.requiredFiles
    )
    const modelRoot = await locateContentRoot(
      join(this.getEngineRoot(), 'models', kind),
      manifest.model.requiredFiles
    )
    const installed = Boolean(runtimeRoot && modelRoot)
    const diskBytes = installed
      ? (await calculateDirectoryBytes(join(this.getEngineRoot(), 'models', kind))) +
        (await calculateDirectoryBytes(join(this.getEngineRoot(), 'runtime')))
      : 0
    this.states[kind] = installed
      ? {
          status: 'ready',
          installed: true,
          progress: 100,
          diskBytes,
          message: `${manifest.engineName} 已就绪`
        }
      : {
          status: 'idle',
          installed: false,
          progress: 0,
          diskBytes: 0
        }
    return this.getStatus(kind)
  }

  /**
   * 读取单个能力的当前运行时状态副本。
   * @param kind 能力类型（tts 或 stt）。
   * @returns 状态快照。
   */
  public getStatus(kind: LocalNeuralVoiceKind): ProviderRuntimeStatus {
    return { ...this.states[kind] }
  }

  /**
   * 读取全部本地语音能力的运行时状态。
   * @returns 包含 tts 与 stt 状态的对象。
   */
  public getAllStatus(): Record<LocalNeuralVoiceKind, ProviderRuntimeStatus> {
    return {
      tts: this.getStatus('tts'),
      stt: this.getStatus('stt')
    }
  }

  /**
   * 判断指定能力是否已安装并就绪。
   * @param kind 能力类型。
   * @returns 就绪时为 true。
   */
  public isReady(kind: LocalNeuralVoiceKind): boolean {
    return this.states[kind].status === 'ready' && this.states[kind].installed === true
  }

  /**
   * 返回本地 Kokoro 神经语音的精选音色列表。
   * @returns 音色元数据数组。
   */
  public async listTtsVoices(): Promise<TtsVoiceInfo[]> {
    const params = this.getParams('tts')
    const configuredVoice = normalizeVoiceId(params.voice)
    return LOCAL_KOKORO_VOICES.map(({ sid: _sid, ...info }) => ({
      ...info,
      default: configuredVoice ? info.id === configuredVoice : info.default
    }))
  }

  /**
   * 按需下载并安装指定能力的独立运行时与模型包（含 SHA-256 校验与原子发布）。
   * @param kind 能力类型（tts 或 stt）。
   * @returns 安装完成后的状态快照。
   * @throws 下载取消、校验失败或解压失败时抛错并更新错误态。
   */
  public async downloadAndInstall(kind: LocalNeuralVoiceKind): Promise<ProviderRuntimeStatus> {
    if (this.activeDownloads.has(kind)) {
      return this.getStatus(kind)
    }
    const manifest = this.getManifest(kind)
    const controller = new AbortController()
    this.activeDownloads.set(kind, controller)
    const engineRoot = this.getEngineRoot()
    await mkdir(engineRoot, { recursive: true })
    const stagingDir = await mkdtemp(join(engineRoot, `.staging-${kind}-`))

    try {
      this.states[kind] = {
        status: 'downloading',
        installed: false,
        progress: 0,
        message: `正在准备下载 ${manifest.engineName}…`
      }
      const runtimeDir = join(engineRoot, 'runtime')
      const runtimeReady = Boolean(
        await locateContentRoot(runtimeDir, manifest.runtime.requiredFiles)
      )
      // 第 1 步：若独立推理运行时缺失则先下载并原子发布。
      if (!runtimeReady) {
        const runtimeArchive = join(stagingDir, manifest.runtime.archiveName)
        await this.downloadWithMirrors(
          manifest.runtime,
          runtimeArchive,
          controller.signal,
          (pct) => {
            this.states[kind] = {
              status: 'downloading',
              installed: false,
              progress: Math.round(pct * 0.3),
              message: `正在下载独立推理运行时（${Math.round(pct)}%）…`
            }
          }
        )
        await this.verifyArtifactSha256(manifest.runtime, runtimeArchive)
        this.states[kind] = {
          status: 'extracting',
          installed: false,
          progress: 32,
          message: '正在解压独立推理运行时…'
        }
        const extractedRuntime = join(stagingDir, 'runtime-extracted')
        await extractArchiveSafely(
          runtimeArchive,
          manifest.runtime.format,
          extractedRuntime,
          this.runner
        )
        const verifiedRuntimeRoot = await locateContentRoot(
          extractedRuntime,
          manifest.runtime.requiredFiles
        )
        if (!verifiedRuntimeRoot) {
          throw new Error('独立推理运行时包缺少必需可执行文件')
        }
        await this.atomicPublishDir(extractedRuntime, runtimeDir)
      }

      // 第 2 步：下载并原子发布模型包。
      const modelArchive = join(stagingDir, manifest.model.archiveName)
      const baseProgress = runtimeReady ? 0 : 35
      const span = 90 - baseProgress
      await this.downloadWithMirrors(manifest.model, modelArchive, controller.signal, (pct) => {
        this.states[kind] = {
          status: 'downloading',
          installed: false,
          progress: Math.min(90, Math.round(baseProgress + (pct / 100) * span)),
          message: `正在下载 ${manifest.engineName}（${Math.round(pct)}%）…`
        }
      })
      await this.verifyArtifactSha256(manifest.model, modelArchive)
      this.states[kind] = {
        status: 'extracting',
        installed: false,
        progress: 92,
        message: `正在解压 ${manifest.engineName}…`
      }
      const extractedModel = join(stagingDir, 'model-extracted')
      await extractArchiveSafely(modelArchive, manifest.model.format, extractedModel, this.runner)
      const verifiedModelRoot = await locateContentRoot(
        extractedModel,
        manifest.model.requiredFiles
      )
      if (!verifiedModelRoot) {
        throw new Error(`${manifest.engineName} 模型包缺少必需文件`)
      }
      const modelDest = join(engineRoot, 'models', kind)
      await this.atomicPublishDir(extractedModel, modelDest)

      this.activeDownloads.delete(kind)
      return await this.refreshInstallState(kind)
    } catch (error) {
      this.activeDownloads.delete(kind)
      const aborted = controller.signal.aborted
      const message = aborted
        ? '下载已取消'
        : error instanceof Error
          ? error.message
          : '本地语音引擎安装失败'
      this.states[kind] = aborted
        ? { status: 'idle', installed: false, progress: 0, message }
        : { status: 'error', installed: false, progress: 0, error: message }
      throw new Error(message)
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /**
   * 取消正在进行的模型下载任务。
   * @param kind 能力类型（tts 或 stt）。
   * @returns 无返回值。
   */
  public cancelDownload(kind: LocalNeuralVoiceKind): void {
    const controller = this.activeDownloads.get(kind)
    if (controller) {
      controller.abort()
    }
  }

  /**
   * 卸载并清理指定能力的本地模型文件；若两项能力都已卸载则同时清理共享运行时。
   * @param kind 能力类型（tts 或 stt）。
   * @returns 清理后的最新状态。
   */
  public async uninstall(kind: LocalNeuralVoiceKind): Promise<ProviderRuntimeStatus> {
    this.cancelDownload(kind)
    this.clearIdleTimer(kind)
    const modelDir = join(this.getEngineRoot(), 'models', kind)
    await rm(modelDir, { recursive: true, force: true }).catch(() => undefined)
    const other: LocalNeuralVoiceKind = kind === 'tts' ? 'stt' : 'tts'
    const otherExists = await pathExists(join(this.getEngineRoot(), 'models', other))
    if (!otherExists) {
      await rm(join(this.getEngineRoot(), 'runtime'), { recursive: true, force: true }).catch(
        () => undefined
      )
    }
    return await this.refreshInstallState(kind)
  }

  /**
   * 通过独立外部推理进程执行离线神经语音合成（Kokoro-82M v1.1-zh）。
   * @param input 文本、可选音色与语速。
   * @returns WAV 格式音频输出。
   * @throws 模型未安装、参数非法或推理进程失败时抛错。
   */
  public async synthesize(input: TtsInput): Promise<TtsOutput> {
    const text = normalizeTtsText(input.text)
    if (!this.isReady('tts')) {
      await this.refreshInstallState('tts')
      if (!this.isReady('tts')) {
        throw new Error('本地神经语音尚未下载，请先在「设置 → 提供商 → 语音」中下载模型')
      }
    }
    const manifest = this.getManifest('tts')
    const runtimeRoot = await locateContentRoot(
      join(this.getEngineRoot(), 'runtime'),
      manifest.runtime.requiredFiles
    )
    const modelRoot = await locateContentRoot(
      join(this.getEngineRoot(), 'models', 'tts'),
      manifest.model.requiredFiles
    )
    if (!runtimeRoot || !modelRoot) {
      throw new Error('本地神经语音文件不完整，请重新下载')
    }
    const params = this.getParams('tts')
    const voiceId = normalizeVoiceId(input.voice) ?? normalizeVoiceId(params.voice) ?? 'zf_001'
    const voiceMeta = LOCAL_KOKORO_VOICES.find((item) => item.id === voiceId)
    const sid = voiceMeta?.sid ?? LOCAL_KOKORO_VOICES[0].sid
    const rateExpr = input.rate ?? (typeof params.rate === 'string' ? params.rate : '+0%')
    const speed = rateToSpeedMultiplier(rateExpr)

    return await this.runSerialized('tts', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'cai-local-tts-'))
      const outWav = join(workDir, `${randomUUID()}.wav`)
      try {
        const exe = this.platform === 'win32' ? '.exe' : ''
        const binary = join(runtimeRoot, 'bin', `sherpa-onnx-offline-tts${exe}`)
        const args = [
          `--kokoro-model=${join(modelRoot, 'model.int8.onnx')}`,
          `--kokoro-voices=${join(modelRoot, 'voices.bin')}`,
          `--kokoro-tokens=${join(modelRoot, 'tokens.txt')}`,
          `--sid=${sid}`,
          `--kokoro-length-scale=${Number((1 / speed).toFixed(2))}`,
          `--output-filename=${outWav}`
        ]
        // 仅当模型目录内自带对应词典/音素数据时按需挂载。
        const espeakDir = join(modelRoot, 'espeak-ng-data')
        if (await pathExists(espeakDir)) args.push(`--kokoro-data-dir=${espeakDir}`)
        const dictDir = join(modelRoot, 'dict')
        if (await pathExists(dictDir)) args.push(`--kokoro-dict-dir=${dictDir}`)
        const lexicons: string[] = []
        for (const name of ['lexicon-us-en.txt', 'lexicon-zh.txt']) {
          const full = join(modelRoot, name)
          if (await pathExists(full)) lexicons.push(full)
        }
        if (lexicons.length > 0) args.push(`--kokoro-lexicon=${lexicons.join(',')}`)
        args.push(text)

        const result = await this.runner(binary, args, {
          timeoutMs: LOCAL_INFERENCE_TIMEOUT_MS
        })
        if (result.exitCode !== 0) {
          throw new Error('本地神经语音合成失败')
        }
        const bytes = new Uint8Array(await readFile(outWav))
        const mimeType = assertValidTtsAudio(bytes, 'audio/wav')
        this.scheduleIdleCleanup('tts')
        return {
          audioBase64: Buffer.from(bytes).toString('base64'),
          mimeType,
          voiceId
        }
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
      }
    })
  }

  /**
   * 通过独立外部推理进程执行离线语音识别（SenseVoice-Small）。
   * @param input Base64 WAV 音频及可选语言参数。
   * @returns 转写纯文本。
   * @throws 模型未安装、音频无效或推理进程失败时抛错。
   */
  public async transcribe(input: SttInput): Promise<SttOutput> {
    const wavBytes = decodeBoundedBase64(input.audioBase64, MAX_STT_AUDIO_BYTES)
    assertValidSttWav(wavBytes)
    if (!this.isReady('stt')) {
      await this.refreshInstallState('stt')
      if (!this.isReady('stt')) {
        throw new Error('本地离线语音识别尚未下载，请先在「设置 → 提供商 → 语音」中下载模型')
      }
    }
    const manifest = this.getManifest('stt')
    const runtimeRoot = await locateContentRoot(
      join(this.getEngineRoot(), 'runtime'),
      manifest.runtime.requiredFiles
    )
    const modelRoot = await locateContentRoot(
      join(this.getEngineRoot(), 'models', 'stt'),
      manifest.model.requiredFiles
    )
    if (!runtimeRoot || !modelRoot) {
      throw new Error('本地语音识别文件不完整，请重新下载')
    }
    const params = this.getParams('stt')
    const language =
      normalizeSpeechLanguage(input.language) ?? normalizeSpeechLanguage(params.language) ?? 'auto'

    return await this.runSerialized('stt', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'cai-local-stt-'))
      const wavFile = join(workDir, `${randomUUID()}.wav`)
      try {
        await writeFile(wavFile, wavBytes)
        const exe = this.platform === 'win32' ? '.exe' : ''
        const binary = join(runtimeRoot, 'bin', `sherpa-onnx-offline${exe}`)
        const args = [
          `--sense-voice-model=${join(modelRoot, 'model.int8.onnx')}`,
          `--tokens=${join(modelRoot, 'tokens.txt')}`,
          `--sense-voice-language=${language.split('-')[0].toLowerCase()}`,
          '--sense-voice-use-itn=1',
          wavFile
        ]
        const result = await this.runner(binary, args, {
          timeoutMs: LOCAL_INFERENCE_TIMEOUT_MS
        })
        if (result.exitCode !== 0) {
          throw new Error('本地离线语音识别失败')
        }
        const text = parseSherpaOfflineSttOutput(result.stdout.toString('utf8'))
        this.scheduleIdleCleanup('stt')
        return { text }
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
      }
    })
  }

  /**
   * 释放所有下载任务与空闲定时器（应用退出时调用）。
   * @returns 无返回值。
   */
  public dispose(): void {
    for (const kind of ['tts', 'stt'] as const) {
      this.cancelDownload(kind)
      this.clearIdleTimer(kind)
    }
  }

  /**
   * 校验归档 SHA-256 摘要（清单指定摘要时强制执行）。
   * @param spec 资源包清单项。
   * @param archivePath 已下载的归档路径。
   * @returns 校验通过后结束的 Promise。
   * @throws 摘要不匹配时抛错。
   */
  private async verifyArtifactSha256(
    spec: LocalVoiceArtifactSpec,
    archivePath: string
  ): Promise<void> {
    if (!spec.sha256) return
    const actual = await computeFileSha256(archivePath)
    if (actual.toLowerCase() !== spec.sha256.toLowerCase()) {
      throw new Error(`文件完整性校验失败（SHA-256 不匹配）：${spec.archiveName}`)
    }
  }

  /**
   * 依次尝试用户自定义镜像或内置镜像列表下载资源包。
   * @param spec 资源包描述。
   * @param destFile 本地输出文件。
   * @param signal 中断信号。
   * @param onPercent 百分比进度回调。
   * @returns 下载完成后结束的 Promise。
   * @throws 所有候选源均失败或任务被取消时抛错。
   */
  private async downloadWithMirrors(
    spec: LocalVoiceArtifactSpec,
    destFile: string,
    signal: AbortSignal,
    onPercent: (percent: number) => void
  ): Promise<void> {
    const rawMirror = this.getParams('tts').mirrorPrefix
    const customMirror = typeof rawMirror === 'string' ? rawMirror.trim() : ''
    const prefixes = customMirror
      ? [customMirror, ...GITHUB_MIRROR_PREFIXES]
      : GITHUB_MIRROR_PREFIXES
    let lastError: unknown = null
    for (const prefix of prefixes) {
      if (signal.aborted) throw new Error('下载已取消')
      const url =
        prefix && spec.url.startsWith('https://github.com/')
          ? `${prefix.replace(/\/+$/, '')}/${spec.url}`
          : spec.url
      try {
        await this.downloader(url, destFile, {
          signal,
          onProgress: (downloaded, total) => {
            const pct = total > 0 ? Math.min(100, (downloaded / total) * 100) : 0
            onPercent(pct)
          }
        })
        return
      } catch (error) {
        lastError = error
        if (signal.aborted) throw error
      }
    }
    throw lastError instanceof Error ? lastError : new Error('下载本地语音资源失败')
  }

  /**
   * 原子替换目标安装目录，失败时保留旧目录避免半成品损坏状态。
   * @param stagingContentDir 已校验完成的暂存解压目录。
   * @param targetDir 目标最终目录。
   * @returns 替换完成后结束的 Promise。
   */
  private async atomicPublishDir(stagingContentDir: string, targetDir: string): Promise<void> {
    await mkdir(dirname(targetDir), { recursive: true })
    const backupDir = `${targetDir}.backup-${randomUUID().slice(0, 8)}`
    const hadPrevious = await pathExists(targetDir)
    if (hadPrevious) {
      await rename(targetDir, backupDir)
    }
    try {
      await rename(stagingContentDir, targetDir)
      if (hadPrevious) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
      }
    } catch (error) {
      if (hadPrevious) {
        await rename(backupDir, targetDir).catch(() => undefined)
      }
      throw error
    }
  }

  /**
   * 按能力串行执行本地推理，防止并发拉起多个重型模型进程占满内存。
   * @param kind 能力类型。
   * @param task 本次推理回调。
   * @returns 推理回调返回值。
   */
  private async runSerialized<T>(kind: LocalNeuralVoiceKind, task: () => Promise<T>): Promise<T> {
    const previous = this.serialQueues[kind]
    let release!: () => void
    this.serialQueues[kind] = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous.catch(() => undefined)
    try {
      return await task()
    } finally {
      release()
    }
  }

  /**
   * 重置空闲回收定时器，用于释放闲置推理上下文。
   * @param kind 能力类型。
   * @returns 无返回值。
   */
  private scheduleIdleCleanup(kind: LocalNeuralVoiceKind): void {
    this.clearIdleTimer(kind)
    const timer = setTimeout(() => {
      this.idleTimers.delete(kind)
    }, this.idleTimeoutMs)
    timer.unref?.()
    this.idleTimers.set(kind, timer)
  }

  /**
   * 清除指定能力的空闲回收定时器。
   * @param kind 能力类型。
   * @returns 无返回值。
   */
  private clearIdleTimer(kind: LocalNeuralVoiceKind): void {
    const timer = this.idleTimers.get(kind)
    if (timer) {
      clearTimeout(timer)
      this.idleTimers.delete(kind)
    }
  }
}

/**
 * 解析 sherpa-onnx 离线转写 CLI 的标准输出并提取识别文本。
 * @param stdout CLI 输出正文。
 * @returns 清理后的纯文本。
 */
export function parseSherpaOfflineSttOutput(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const parsed = JSON.parse(line) as { text?: unknown }
        if (typeof parsed.text === 'string') return parsed.text.trim()
      } catch {
        // 非 JSON 行继续回退到纯文本解析。
      }
    }
  }
  const plain = lines.filter((line) => !line.startsWith('----') && !line.endsWith('.wav'))
  return (plain[plain.length - 1] ?? '').trim()
}
