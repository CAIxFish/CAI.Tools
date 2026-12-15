import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { AgentQuotaAdapter, AgentQuotaState } from '@shared/agentQuota'
import { getZToolsRoot } from '../appData/appDataPaths'
import { absoluteCliDirectories, firstExecutable, readWindowsUserPath } from './agentCliPaths'
import { parseAntigravityUsagePayload } from './antigravityQuotaResponse'

const QUERY_TIMEOUT_MS = 25_000
const MAX_OUTPUT_BYTES = 1024 * 1024
const MAX_CONFIG_BYTES = 256 * 1024
const BRIDGE_MARKER = 'antigravity-statusline'

const AUTH_ERROR_PATTERN =
  /not logged in|unauthenticated|sign in|please log in|login required|auth(?:entication)? (?:failed|required|expired)|agy login/i
const UNSUPPORTED_CLI_PATTERN =
  /unknown (?:sub)?command|unrecognized|flag provided but not defined|usage of agy/i
const API_KEY_PATTERN = /api key|ai studio/i

interface StoredStatusLine {
  hadPrevious: boolean
  previous?: unknown
}

export interface AntigravityUsageRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

export interface AntigravityDependencies {
  findCli: () => Promise<string | undefined>
  runUsage: (executable: string, signal: AbortSignal) => Promise<AntigravityUsageRunResult>
  cliConfigDir: () => string
}

/**
 * 将未知 JSON 限定为普通对象。
 * @param value 待校验的数据。
 * @returns 普通对象或空对象。
 */
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * 返回旧版 Antigravity 桥接文件目录路径（仅用于清理遗留配置）。
 * @returns 设备数据根下的旧桥接目录绝对路径。
 */
function legacyBridgeDirectory(): string {
  return join(getZToolsRoot(), 'agent-quota', 'antigravity')
}

/**
 * 安全读取有限大小的小型 JSON 文件。
 * @param pathname 文件绝对路径。
 * @returns 解析出的普通对象，缺失或损坏时返回 null。
 */
function readSmallJson(pathname: string): Record<string, unknown> | null {
  try {
    if (statSync(pathname).size > MAX_CONFIG_BYTES) return null
    const parsed = JSON.parse(readFileSync(pathname, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * 原子写入私有文件，避免并发读写时留下截断内容。
 * @param destination 目标文件绝对路径。
 * @param content 写入内容。
 * @returns 无返回值。
 * @throws 目录创建或替换失败时抛错。
 */
function writePrivateAtomic(destination: string, content: string): void {
  const temporary = destination + '.' + randomUUID()
  try {
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameSync(temporary, destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/**
 * 无损清理旧版遗留的 statusLine 桥接配置与本地缓存目录，无标记时不改动用户设置。
 * @param cliConfigDir Antigravity CLI 配置目录。
 * @returns 无返回值。
 */
export function cleanupLegacyStatusLineBridge(cliConfigDir: string): void {
  try {
    const bridgeDir = legacyBridgeDirectory()
    const settingsFile = join(cliConfigDir, 'settings.json')
    const settings = readSmallJson(settingsFile)
    const meta = readSmallJson(join(bridgeDir, 'bridge-meta.json')) as StoredStatusLine | null

    if (settings) {
      const currentCommand =
        typeof record(settings.statusLine).command === 'string'
          ? String(record(settings.statusLine).command)
          : ''
      // 仅当存在 CAI.Tools 旧桥接标记时才恢复或移除 statusLine，不碰用户原有配置。
      if (currentCommand.includes(BRIDGE_MARKER)) {
        const next = { ...settings }
        if (meta?.hadPrevious && meta.previous !== undefined) {
          next.statusLine = meta.previous
        } else {
          delete next.statusLine
        }
        writePrivateAtomic(settingsFile, JSON.stringify(next, null, 2) + '\n')
      }
    }

    if (existsSync(bridgeDir)) {
      rmSync(bridgeDir, { recursive: true, force: true })
    }
  } catch {
    // 清理旧桥接属尽力自愈，不能影响主流程查询官方额度。
  }
}

/**
 * 定位本机已安装的官方 Antigravity CLI（agy）。
 * @returns 可执行文件绝对路径，未安装或 E2E 隔离时返回 undefined。
 */
export async function findAntigravityCli(): Promise<string | undefined> {
  if (process.env.ZTOOLS_E2E === '1') return undefined
  const windows = process.platform === 'win32'
  const filename = windows ? 'agy.exe' : 'agy'
  const userPath = windows ? await readWindowsUserPath('Environment', 'Path') : undefined
  const directories = absoluteCliDirectories(process.env.PATH, userPath)
  if (windows && process.env.LOCALAPPDATA && isAbsolute(process.env.LOCALAPPDATA)) {
    directories.push(join(process.env.LOCALAPPDATA, 'agy', 'bin'))
  }
  directories.push(join(homedir(), '.local', 'bin'))
  if (!windows) {
    directories.push('/opt/homebrew/bin', '/usr/local/bin')
  }
  return firstExecutable(directories.map((directory) => join(directory, filename)))
}

/**
 * 以非交互方式执行 `agy usage --json` 查询当前登录账号的官方模型配额。
 * @param executable agy 可执行文件绝对路径。
 * @param signal 调用方取消信号。
 * @returns 子进程退出码与标准输出/错误文本。
 * @throws 进程启动失败、输出超限、超时或操作被取消时抛错。
 */
export async function runAgyUsage(
  executable: string,
  signal: AbortSignal
): Promise<AntigravityUsageRunResult> {
  signal.throwIfAborted()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(QUERY_TIMEOUT_MS)])
  const child = spawn(executable, ['usage', '--json'], {
    cwd: getZToolsRoot(),
    windowsHide: true,
    // 关闭标准输入防止旧版或异常态 CLI 等待交互输入。
    stdio: ['ignore', 'pipe', 'pipe'],
    signal: deadline
  })

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  let totalBytes = 0
  let overflowed = false

  return await new Promise<AntigravityUsageRunResult>((resolvePromise, rejectPromise) => {
    /**
     * 累加并限制子进程输出字节数，避免异常刷屏耗尽宿主内存。
     * @param target 目标缓冲区列表。
     * @param chunk 当前数据分片。
     * @returns 无返回值。
     */
    const collect = (target: Buffer[], chunk: Buffer): void => {
      if (overflowed) return
      totalBytes += chunk.length
      if (totalBytes > MAX_OUTPUT_BYTES) {
        overflowed = true
        if (!child.killed && child.exitCode === null) child.kill()
        rejectPromise(new Error('Antigravity CLI 输出超过读取限制'))
        return
      }
      target.push(chunk)
    }

    child.stdout.on('data', (chunk: Buffer) => collect(stdoutChunks, chunk))
    child.stderr.on('data', (chunk: Buffer) => collect(stderrChunks, chunk))
    child.once('error', (error) => {
      if (!child.killed && child.exitCode === null) child.kill()
      rejectPromise(error)
    })
    child.once('close', (code) => {
      if (overflowed) return
      if (deadline.aborted) {
        rejectPromise(deadline.reason)
        return
      }
      resolvePromise({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      })
    })
  })
}

/**
 * 从 `agy usage --json` 标准输出解析 JSON，兼容前置日志行场景。
 * @param stdout 子进程标准输出文本。
 * @returns 解析成功的 JSON 值，无法解析时返回 null。
 */
function parseJsonOutput(stdout: string): unknown | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    const lines = trimmed.split(/\r?\n/)
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index].trim()
      if (!line.startsWith('{')) continue
      try {
        return JSON.parse(line)
      } catch {
        // 继续尝试更靠前的 JSON 行。
      }
    }
    return null
  }
}

/**
 * 将 CLI 诊断文本映射为用户可操作的状态，不直接透传原始标准错误。
 * @param diagnostic 汇总后的诊断文本。
 * @returns 脱敏后的可展示状态。
 */
function classifyFailure(diagnostic: string): AgentQuotaState {
  if (AUTH_ERROR_PATTERN.test(diagnostic)) {
    return {
      status: 'sign-in-required',
      reading: null,
      message: 'Antigravity CLI 尚未登录或登录已过期，请先在终端运行 agy login 后重试。'
    }
  }
  if (UNSUPPORTED_CLI_PATTERN.test(diagnostic)) {
    return {
      status: 'prerequisite',
      reading: null,
      message: '当前 Antigravity CLI 版本过旧，请运行 agy update 升级到 1.5.22 或更高版本。'
    }
  }
  if (API_KEY_PATTERN.test(diagnostic)) {
    return {
      status: 'unavailable',
      reading: null,
      message: '当前使用 Gemini API Key 登录，agy usage 仅支持 Google 账号配额查询。'
    }
  }
  return {
    status: 'unavailable',
    reading: null,
    message: '暂时无法读取 Antigravity 额度，请确认已在终端运行 agy login 后重试。'
  }
}

/**
 * 创建 Antigravity 额度适配器，直接调用官方 `agy usage --json` 只读查询配额。
 * @param deps 可为测试替换的 CLI 发现、执行与配置目录依赖。
 * @returns 支持连接与主动刷新的额度适配器。
 */
export function createAntigravityQuotaAdapter(deps: AntigravityDependencies): AgentQuotaAdapter {
  /**
   * 调用 `agy usage --json` 获取实时模型配额，并在需要时无损清理旧版桥接残留。
   * @param signal 当前操作的取消信号。
   * @returns 最新的额度状态或明确的先决条件提示。
   * @throws 用户取消操作时抛错。
   */
  async function refresh(signal: AbortSignal): Promise<AgentQuotaState> {
    signal.throwIfAborted()
    const executable = await deps.findCli()
    signal.throwIfAborted()
    if (!executable) {
      return {
        status: 'prerequisite',
        reading: null,
        message: '请先安装 Antigravity CLI（agy v1.5.22+）并在终端运行 agy login 完成登录。'
      }
    }

    cleanupLegacyStatusLineBridge(deps.cliConfigDir())

    let result: AntigravityUsageRunResult
    try {
      result = await deps.runUsage(executable, signal)
      signal.throwIfAborted()
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        return {
          status: 'unavailable',
          reading: null,
          message: '查询 Antigravity 额度超时，请稍后重试。'
        }
      }
      return {
        status: 'unavailable',
        reading: null,
        message: '无法调用 Antigravity CLI 查询额度，请确认已在终端运行 agy login 后重试。'
      }
    }

    const checkedAt = Date.now()
    const parsed = parseJsonOutput(result.stdout)
    const { metrics, errorMessage } = parsed
      ? parseAntigravityUsagePayload(parsed, checkedAt)
      : { metrics: [], errorMessage: undefined }

    if (result.exitCode === 0 && metrics.length > 0) {
      return {
        status: 'ready',
        reading: { checkedAt, metrics }
      }
    }

    const diagnostic = [errorMessage, result.stderr, parsed ? '' : result.stdout]
      .filter((item): item is string => Boolean(item && item.trim()))
      .join('\n')
    return classifyFailure(diagnostic)
  }

  return {
    connect: refresh,
    refresh
  }
}

export const antigravityQuotaAdapter = createAntigravityQuotaAdapter({
  findCli: findAntigravityCli,
  runUsage: runAgyUsage,
  cliConfigDir: () => join(homedir(), '.gemini', 'antigravity-cli')
})
