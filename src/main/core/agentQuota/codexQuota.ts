import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { AgentQuotaAdapter, AgentQuotaMetric, AgentQuotaState } from '@shared/agentQuota'
import { absoluteCliDirectories, firstExecutable, readWindowsUserPath } from './agentCliPaths'
import { getZToolsRoot } from '../appData/appDataPaths'

interface CodexWindow {
  usedPercent?: number
  windowDurationMins?: number | null
  resetsAt?: number | null
}

interface CodexRateLimit {
  limitId?: string
  limitName?: string | null
  primary?: CodexWindow | null
  secondary?: CodexWindow | null
}

interface CodexRateLimits {
  rateLimits?: CodexRateLimit
  rateLimitsByLimitId?: Record<string, CodexRateLimit> | null
}

interface CodexReply {
  id?: number
  result?: CodexRateLimits & { account?: { type?: string } | null }
  error?: { data?: string | null }
}

/**
 * 定位 Codex CLI，兼容 Windows npm 包的启动器和原生程序分离的安装形式。
 * @returns 可直接执行的绝对路径，未安装时为空。
 */
export async function findCodexCli(): Promise<string | undefined> {
  // 测试不启动真实 Codex CLI，也不让其读取本机账号状态。
  if (process.env.ZTOOLS_E2E === '1') return undefined
  const windows = process.platform === 'win32'
  const filename = windows ? 'codex.exe' : 'codex'
  const userPath = await readWindowsUserPath('Environment', 'Path')
  const directories = absoluteCliDirectories(process.env.PATH, userPath)
  directories.push(join(homedir(), '.local', 'bin'))
  const candidates = directories.map((directory) => join(directory, filename))
  if (windows && (process.arch === 'x64' || process.arch === 'arm64')) {
    const triple = process.arch === 'x64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc'
    for (const directory of directories) {
      const packageRoot = join(directory, 'node_modules', '@openai', 'codex')
      candidates.push(
        join(
          packageRoot,
          'node_modules',
          '@openai',
          `codex-win32-${process.arch}`,
          'vendor',
          triple,
          'bin',
          filename
        ),
        join(packageRoot, '..', `codex-win32-${process.arch}`, 'vendor', triple, 'bin', filename),
        join(packageRoot, 'vendor', triple, 'bin', filename)
      )
    }
  }
  return firstExecutable(candidates)
}

/**
 * 显示 Codex 官方返回的限额窗口，保留真实零值和独立额度组。
 * @param result app-server 的 ChatGPT 限额响应。
 * @returns 可展示的剩余百分比和重置时间。
 */
export function mapCodexQuota(result: CodexRateLimits): AgentQuotaMetric[] {
  const { rateLimits, rateLimitsByLimitId } = result
  const limits = new Map(Object.entries(rateLimitsByLimitId ?? {}))
  if (rateLimits && !limits.has(rateLimits.limitId ?? 'codex')) {
    limits.set(rateLimits.limitId ?? 'codex', rateLimits)
  }
  const metrics: AgentQuotaMetric[] = []
  for (const [id, limit] of limits) {
    const name = id === 'codex' ? '' : (limit?.limitName || id).slice(0, 80) + ' · '
    for (const [index, window] of [limit?.primary, limit?.secondary].entries()) {
      const { usedPercent, windowDurationMins, resetsAt } = window ?? {}
      if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0)
        continue
      let time = index === 0 ? '主要额度' : '次要额度'
      if (
        windowDurationMins &&
        Number.isSafeInteger(windowDurationMins) &&
        windowDurationMins > 0
      ) {
        if (windowDurationMins === 10_080) time = '每周'
        else if (windowDurationMins % 1440 === 0) time = `${windowDurationMins / 1440} 天`
        else if (windowDurationMins % 60 === 0) time = `${windowDurationMins / 60} 小时`
        else time = `${windowDurationMins} 分钟`
      }
      const used = Math.min(100, usedPercent)
      const metric: AgentQuotaMetric = {
        label: name + time,
        unit: '%',
        remaining: String(Math.round((100 - used) * 100) / 100)
      }
      if (resetsAt && Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt < 8.64e12) {
        metric.expiresAt = resetsAt * 1000
      }
      metrics.push(metric)
    }
  }
  return metrics
}

/**
 * 用本地 Codex app-server 的标准输入和输出查询账号及限额。
 * @param executable 已找到的 Codex CLI。
 * @param signal 整轮查询的取消和超时信号。
 * @returns 与 ChatGPT 登录状态关联的只读结果。
 * @throws RPC 失败、进程中断、超时或取消时抛错。
 */
async function readCodexQuota(executable: string, signal: AbortSignal): Promise<AgentQuotaState> {
  signal.throwIfAborted()
  const child = spawn(executable, ['app-server'], {
    cwd: getZToolsRoot(),
    signal,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore']
  })
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const replies = output[Symbol.asyncIterator]()
  // 子进程异常关闭或取消时结束输出迭代，凭据和原始账号响应不写入日志。
  child.once('error', () => output.close())
  child.stdin.on('error', () => output.close())
  /**
   * 在标准输入中发送由本适配器限定的一条 RPC 消息。
   * @param packet 未编码的初始化或只读请求。
   * @returns 无返回值。
   */
  const send = (packet: object): void => {
    child.stdin.write(JSON.stringify(packet) + '\n')
  }
  try {
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'cai_tools', title: 'CAI.Tools', version: '1.0.0' } }
    })
    let expected = 1
    for await (const line of { [Symbol.asyncIterator]: () => replies }) {
      signal.throwIfAborted()
      if (line.length > 1024 * 1024) throw new Error('Codex 返回数据超出读取限制')
      const message = JSON.parse(line) as CodexReply
      if (message?.id !== expected) continue
      if (message.error?.data === 'reauthenticationRequired') {
        return {
          status: 'sign-in-required',
          reading: null,
          message: 'Codex 的登录已过期，请在 Codex CLI 中重新登录后查询。'
        }
      }
      if (message.error || !message.result) throw new Error('Codex 未完成额度请求')
      if (message.id === 1) {
        expected = 2
        send({ method: 'initialized' })
        send({ id: 2, method: 'account/read', params: { refreshToken: false } })
      } else if (message.id === 2) {
        if (message.result.account?.type !== 'chatgpt') {
          return {
            status: 'sign-in-required',
            reading: null,
            message: '请先在本机 Codex CLI 中使用 ChatGPT 账号登录，再查询额度。'
          }
        }
        expected = 3
        send({ id: 3, method: 'account/rateLimits/read' })
      } else {
        const metrics = mapCodexQuota(message.result)
        if (metrics.length) return { status: 'ready', reading: { checkedAt: Date.now(), metrics } }
        return { status: 'unavailable', reading: null, message: 'Codex 未返回可显示的额度。' }
      }
    }
    throw new Error('Codex 进程未返回额度')
  } finally {
    output.close()
    child.stdin.destroy()
    if (!child.killed && child.exitCode === null) child.kill()
  }
}

/**
 * 复用 Codex 自己的本机 ChatGPT 登录，只请求官方额度。
 * @param signal 页面取消操作的信号。
 * @returns 本次额度或明确的先决条件反馈。
 */
async function refreshCodexQuota(signal: AbortSignal): Promise<AgentQuotaState> {
  const executable = await findCodexCli()
  signal.throwIfAborted()
  if (!executable) {
    return {
      status: 'prerequisite',
      reading: null,
      message: '请安装 Codex CLI，并使用 ChatGPT 账号登录。'
    }
  }
  try {
    return await readCodexQuota(executable, AbortSignal.any([signal, AbortSignal.timeout(20_000)]))
  } catch {
    signal.throwIfAborted()
    return {
      status: 'unavailable',
      reading: null,
      message: '暂时无法读取 Codex 额度，请确认 CLI 为最新版本后重试。'
    }
  }
}

export const codexQuotaAdapter: AgentQuotaAdapter = {
  connect: refreshCodexQuota,
  refresh: refreshCodexQuota
}
