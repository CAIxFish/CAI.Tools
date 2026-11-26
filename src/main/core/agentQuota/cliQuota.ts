import { shell } from 'electron'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { AgentQuotaAdapter, AgentQuotaMetric, AgentQuotaState } from '@shared/agentQuota'
import { getZToolsRoot } from '../appData/appDataPaths'
import { absoluteCliDirectories, firstExecutable, readWindowsUserPath } from './agentCliPaths'
import { mapQoderQuota } from './cliQuotaMetrics'

const CLI_NAMES = ['qoder', 'qodercli'].map((name) =>
  process.platform === 'win32' ? name + '.exe' : name
)
const INSTALL_PAGE = 'https://docs.qoder.com/cli/installation'
const LOGIN_TIMEOUT = 10 * 60 * 1000
const LOGIN_URL_TIMEOUT = 25_000
const QUERY_TIMEOUT = 30_000
const AUTH_ENV = new Set([
  'QODER_AGENT_SDK_DEBUG',
  'QODER_CLI_MIRROR',
  'QODER_PERSONAL_ACCESS_TOKEN',
  'QODERCN_PERSONAL_ACCESS_TOKEN'
])

/**
 * 定位独立的 Qoder 额度配置目录。
 * @returns 本机数据根下的绝对路径。
 */
function configDirectory(): string {
  return resolve(getZToolsRoot(), 'agent-quota', 'qoder')
}

/**
 * 保存由可信设置页文件选择器选中的 Qoder CLI。
 * @param filename 文件选择器返回的绝对路径。
 * @returns 设备上的配置写入完毕后结束。
 * @throws 所选文件不可执行、名称不匹配或写入失败。
 */
export async function configureQoderQuotaCli(filename: string): Promise<void> {
  if (
    !CLI_NAMES.includes(basename(filename).toLowerCase()) ||
    !(await firstExecutable([filename]))
  ) {
    throw new Error('请选择可运行的 Qoder 国际版 CLI 可执行文件。')
  }
  const directory = configDirectory()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const pending = join(directory, 'cli-path.' + randomUUID() + '.tmp')

  // 原子替换路径配置，避免查询与路径修改同时进行时读到半份配置。
  try {
    await writeFile(pending, filename, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(pending, join(directory, 'cli-path'))
  } finally {
    await rm(pending, { force: true }).catch(() => {})
  }
}

/**
 * 查找手动指定、已进入 PATH 或由系统默认安装路径提供的 CLI。
 * @returns CLI 绝对路径，未安装时为空。
 */
async function locateCli(): Promise<string | undefined> {
  const configured = await readFile(join(configDirectory(), 'cli-path'), 'utf8').catch(
    () => undefined
  )
  if (configured && CLI_NAMES.includes(basename(configured).toLowerCase())) {
    const executable = await firstExecutable([configured])
    if (executable) return executable
  }
  if (process.env.ZTOOLS_E2E === '1') return undefined

  // 官方安装向导写入用户 PATH，此处每次操作都读取最新值。
  const userPath = await readWindowsUserPath('Environment', 'Path')
  const directories = absoluteCliDirectories(process.env.PATH, userPath)
  directories.push(join(homedir(), '.local', 'bin'), join(homedir(), '.qoder', 'bin'))
  return firstExecutable(
    directories.flatMap((directory) => CLI_NAMES.map((name) => join(directory, name)))
  )
}

/**
 * 初始化 Qoder 独立配置目录和受控的子进程环境。
 * @returns 登录和额度查询共用的配置目录与环境。
 */
async function providerEnvironment(): Promise<{ directory: string; env: NodeJS.ProcessEnv }> {
  const directory = configDirectory()
  await mkdir(directory, { recursive: true, mode: 0o700 })

  // 浏览器授权绑定用户在授权页选择的账户，清除父进程的令牌变量。
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !AUTH_ENV.has(key.toUpperCase()))
  )
  env.QODER_CONFIG_DIR = directory
  return { directory, env }
}

/**
 * 等待可取消的 SDK 操作，结束后撤销监听。
 * @param operation SDK 返回的操作。
 * @param signal 操作的取消信号。
 * @returns SDK 原始返回值。
 * @throws 操作失败、取消或超过时限。
 */
function waitForSdk<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/**
 * 从 Qoder CLI 日志中提取完整并受信的设备授权链接。
 * @param text 来自单个输出流的有限文本。
 * @returns 官方登录链接，尚未产生完整链接时为空。
 */
export function readQoderLoginUrl(text: string): string | undefined {
  const plain = stripVTControlCharacters(text)
  const links = plain.matchAll(/https:\/\/[^\s<>"'\x1b]+(?=[\s<>"'])/g)
  for (const [link] of links) {
    const url = URL.parse(link)
    if (
      url?.origin === 'https://qoder.com' &&
      url.pathname === '/device/selectAccounts' &&
      url.search &&
      !url.username &&
      !url.password
    ) {
      return url.href
    }
  }
  return undefined
}

type LoginResult = 'authorized' | 'failed' | 'browser-error' | 'no-url'

/**
 * 启动官方 CLI 的交互授权，由宿主打开其返回的官方页面。
 * @param filename 经验证的 CLI 可执行文件。
 * @param signal 用户取消操作的信号。
 * @returns CLI 授权或浏览器交接的结果。
 */
async function loginWithCli(filename: string, signal: AbortSignal): Promise<LoginResult> {
  const { directory, env } = await providerEnvironment()
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(LOGIN_TIMEOUT)])
  deadline.throwIfAborted()
  return new Promise((resolve) => {
    const child = spawn(filename, ['login'], {
      cwd: directory,
      env: { ...env, BROWSER: 'www-browser' },
      signal: deadline,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let opened = false
    const timer = setTimeout(() => {
      resolve('no-url')
      child.kill()
    }, LOGIN_URL_TIMEOUT)

    // 每个流独立缓存，确保并行到达的日志不会截断授权链接。
    for (const stream of [child.stdout, child.stderr]) {
      let pendingText = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => {
        if (opened || deadline.aborted) return
        pendingText = (pendingText + chunk).slice(-16_384)
        const url = readQoderLoginUrl(pendingText)
        if (!url) return
        opened = true
        clearTimeout(timer)
        pendingText = ''
        void shell.openExternal(url).catch(() => {
          resolve('browser-error')
          child.kill()
        })
      })
    }

    // close 在标准输出耗尽后才触发，保留退出前打印的授权提示。
    child.once('error', () => {
      clearTimeout(timer)
      resolve(opened ? 'failed' : 'no-url')
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve(code === 0 ? 'authorized' : opened ? 'failed' : 'no-url')
    })
  })
}

/**
 * 生成一次 SDK 读取的额度状态。
 * @param metrics 服务端明确返回的额度数据。
 * @returns 可展示的查询结果。
 */
function reading(metrics: AgentQuotaMetric[]): AgentQuotaState {
  return metrics.length
    ? { status: 'ready', reading: { checkedAt: Date.now(), metrics } }
    : { status: 'unavailable', reading: null, message: '服务暂未返回可显示的额度。' }
}

/**
 * 提示用户配置当前缺失的 Qoder 官方 CLI。
 * @returns 带安装说明的先决条件状态。
 */
function missingCli(): AgentQuotaState {
  return {
    status: 'prerequisite',
    reading: null,
    message: '需要 Qoder 国际版 CLI。可从官方安装说明安装，或选择本机的 qoder / qodercli。'
  }
}

/**
 * 读取 Qoder 已授权账号的额度，避免创建模型会话。
 * @param signal 用户取消操作的信号。
 * @returns 官方 SDK 的额度状态。
 */
async function refreshQoderQuota(signal: AbortSignal): Promise<AgentQuotaState> {
  const filename = await locateCli()
  if (!filename) return missingCli()
  const { env } = await providerEnvironment()
  const { qodercliAuth, startDaemon } = await import('@qoder-ai/qoder-agent-sdk')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(QUERY_TIMEOUT)])
  deadline.throwIfAborted()

  // SDK 只借用这次官方 CLI 登录状态，始终在操作结束后关闭子进程。
  const started = startDaemon({
    launchMode: 'process',
    pathToQoderCLIExecutable: filename,
    initializeTimeoutMs: QUERY_TIMEOUT,
    env: { ...env, QODER_PERSONAL_ACCESS_TOKEN: '' }
  })
  try {
    const daemon = await waitForSdk(started, deadline)
    if (!(await waitForSdk(daemon.auth(qodercliAuth()), deadline))) {
      return { status: 'sign-in-required', reading: null }
    }
    return reading(mapQoderQuota(await waitForSdk(daemon.getUsageInfo(), deadline)))
  } catch {
    signal.throwIfAborted()
    return { status: 'unavailable', reading: null, message: '暂时无法读取 Qoder 账号额度。' }
  } finally {
    void started.then((daemon) => daemon.stop()).catch(() => {})
  }
}

export const qoderQuotaAdapter: AgentQuotaAdapter = {
  /**
   * 由 Qoder CLI 发起浏览器授权，成功后读取额度。
   * @param signal 用户取消操作的信号。
   * @returns 授权或查询的最终状态。
   */
  async connect(signal) {
    const filename = await locateCli()
    signal.throwIfAborted()
    if (!filename) {
      await shell.openExternal(INSTALL_PAGE).catch(() => {})
      return missingCli()
    }
    const result = await loginWithCli(filename, signal)
    signal.throwIfAborted()
    if (result === 'authorized') return refreshQoderQuota(signal)
    if (result === 'browser-error') {
      return {
        status: 'unavailable',
        reading: null,
        message: '系统未能打开 Qoder 授权页面。请检查默认浏览器后重试。'
      }
    }
    return {
      status: 'sign-in-required',
      reading: null,
      message:
        result === 'no-url'
          ? 'Qoder CLI 未返回授权链接。请检查网络或更新 CLI 后重试。'
          : '浏览器授权尚未完成。'
    }
  },
  refresh: refreshQoderQuota
}
