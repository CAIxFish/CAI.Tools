import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { app, shell } from 'electron'
import type { AgentQuotaAdapter, AgentQuotaMetric, AgentQuotaState } from '@shared/agentQuota'
import { absoluteCliDirectories, readWindowsUserPath } from './agentCliPaths'

const BUNDLE_NAME = 'cai-agent-quota-harness'
const BUNDLE_RESOURCE = 'agent-quota-harness'
const RESPONSE_LIMIT = 32 * 1024
const CONFIG_LIMIT = 512 * 1024
const CURRENCY = /^[A-Z]{3}$/
const MONEY = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
// 保持无千分位分组，避免破坏调度摘要等调用方对剩余额度的数值解析。
const BALANCE_FORMAT = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
})
const launch = promisify(execFile)

interface HarnessInstallation {
  desktopPath: string
  command: string
  cliArgs: string[]
  cliEnv: NodeJS.ProcessEnv
}

/**
 * 确定 Harness 使用的本机目录，测试仅能使用显式设置的隔离目录。
 * @returns 可用的 Harness 目录，或缺失隔离配置时的空值。
 */
function harnessHome(): string | null {
  const configured = process.env.DSH_HOME
  if (configured) return isAbsolute(configured) ? resolve(configured) : null
  if (process.env.ZTOOLS_E2E === '1') return null
  return join(homedir(), '.dsh')
}

/**
 * 从普通小文件读取 JSON；缺失、超限、损坏或文件变动时返回空值。
 * @param pathname 文件绝对路径。
 * @param limit 允许的最大字节数。
 * @returns 解析到的值，或无法安全读取时的空值。
 */
async function readSmallJson(pathname: string, limit: number): Promise<unknown> {
  try {
    if (!(await lstat(pathname)).isFile()) return null
    // 使用固定大小缓冲区，文件变大时依旧不会扩大本进程的读取范围。
    const handle = await open(pathname, 'r')
    try {
      if (!(await handle.stat()).isFile()) return null
      const buffer = Buffer.alloc(limit + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (bytesRead > limit) return null
      return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'))
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/**
 * 创建缺少先决条件的反馈。
 * @param message 指引用户完成安装或初始化的提示。
 * @returns 不含读数的先决条件状态。
 */
function prerequisite(message: string): AgentQuotaState {
  return { status: 'prerequisite', reading: null, message }
}

/**
 * 检查 Harness 桌面配置是否初始化并已启用桥接插件。
 * @param home Harness 本机目录。
 * @returns 桌面配置与已安装插件的状态。
 */
async function inspectProfile(home: string): Promise<'missing' | 'unconfigured' | 'configured'> {
  const profile = join(home, 'profiles', 'desktop')
  const manifest = (await readSmallJson(join(profile, 'package.json'), CONFIG_LIMIT)) as {
    dsh?: { profile?: { bundles?: unknown } }
  } | null
  const bundles = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return 'missing'
  if (!bundles.includes(BUNDLE_NAME)) return 'unconfigured'
  // 验证包仍能从已登记的依赖入口找到，例如 CAI.Tools 迁移安装目录后需重新连接。
  const bundleEntry = await stat(join(profile, 'node_modules', BUNDLE_NAME, 'index.mjs')).catch(
    () => null
  )
  return bundleEntry?.isFile() ? 'configured' : 'unconfigured'
}

/**
 * 从 Windows 卸载登记读取 DeepSeek Harness 的安装目录，避免自定义路径仅靠 PATH 漏检。
 * @returns 已登记的绝对安装目录列表，读取失败或非 Windows 时为空数组。
 */
async function readWindowsHarnessUninstallDirs(): Promise<string[]> {
  if (process.platform !== 'win32' || process.env.ZTOOLS_E2E === '1') return []
  try {
    const script = [
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      "$roots = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall')",
      'foreach ($r in $roots) {',
      '  if (!(Test-Path -LiteralPath $r)) { continue }',
      '  Get-ItemProperty -Path ($r + "\\*") -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match "^DeepSeek Harness( |$)" } | ForEach-Object {',
      '    if ($_.InstallLocation) { $_.InstallLocation }',
      '    elseif ($_.DisplayIcon) { $_.DisplayIcon }',
      '  }',
      '}'
    ].join('; ')
    const { stdout } = await launch(
      join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      ),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 10_000, maxBuffer: 128 * 1024, windowsHide: true }
    )
    return stdout
      .split(/\r?\n/)
      .map((line) =>
        line
          .trim()
          .replace(/,\s*-?\d+$/, '')
          .replace(/^"(.*)"$/, '$1')
      )
      .map((entry) => (/\.exe$/i.test(entry) ? resolve(entry, '..') : entry))
      .filter(isAbsolute)
  } catch {
    return []
  }
}

/**
 * 定位官方桌面版安装，仅接受具备对应桌面文件布局的位置信息。
 * @returns 已找到的应用与插件管理命令，或没有可用安装时的空值。
 */
async function findInstallation(): Promise<HarnessInstallation | null> {
  if (process.platform === 'win32') {
    // 注册命令会修改当前用户的 Windows 设置，已运行的 CAI.Tools 仍持有旧 PATH。
    const [userPath, registered, uninstallDirs] = await Promise.all([
      readWindowsUserPath('Environment', 'Path'),
      readWindowsUserPath('Software\\DeepSeekHarness\\Command', 'Directory'),
      readWindowsHarnessUninstallDirs()
    ])
    const paths = absoluteCliDirectories(registered, userPath, process.env.PATH)
    const candidates = paths
      .filter((entry) => /[\\/]resources[\\/]runtime[\\/]cli[\\/]bin[\\/]?$/i.test(entry))
      .map((entry) => resolve(entry, '..', '..', '..', '..'))
    if (registered && isAbsolute(registered)) candidates.push(registered)
    candidates.push(...uninstallDirs)
    for (const base of [
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'),
      process.env.ProgramFiles
    ]) {
      if (base && isAbsolute(base)) {
        candidates.push(join(base, 'DeepSeek Harness'), join(base, 'dsh'))
      }
    }
    for (const directory of new Set(candidates)) {
      const desktopPath = join(directory, 'DeepSeek Harness.exe')
      const archive = join(directory, 'resources', 'app.asar')
      const shim = join(directory, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
      const [desktopEntry, archiveEntry, shimEntry] = await Promise.all(
        [desktopPath, archive, shim].map((file) => stat(file).catch(() => null))
      )
      // Electron 运行时会将 .asar 识别为虚拟目录（isDirectory=true、isFile=false），需同时兼容。
      if (
        !desktopEntry?.isFile() ||
        !(archiveEntry?.isFile() || archiveEntry?.isDirectory()) ||
        !shimEntry?.isFile()
      ) {
        continue
      }

      // 遵循桌面版 dsh.cmd 的官方入口，直接传递参数以免路径在 cmd 中被重新解释。
      return {
        desktopPath,
        command: desktopPath,
        cliArgs: [
          '--expose-internals',
          join(archive, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
        ],
        cliEnv: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      }
    }
  } else if (process.platform === 'darwin') {
    for (const base of ['/Applications', join(homedir(), 'Applications')]) {
      const desktopPath = join(base, 'DeepSeek Harness.app')
      const command = join(desktopPath, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')
      const entry = await stat(command).catch(() => null)
      if (entry?.isFile()) return { desktopPath, command, cliArgs: [], cliEnv: { ...process.env } }
    }
  }
  return null
}

/**
 * 获取 CAI.Tools 自带的 Harness 插件目录。
 * @returns 源码运行或安装包中的实际目录。
 */
function bundleDirectory(): string {
  const resources = app.isPackaged
    ? join(process.resourcesPath, 'app.asar.unpacked', 'resources')
    : join(app.getAppPath(), 'resources')
  return join(resources, BUNDLE_RESOURCE)
}

/**
 * 让官方 Harness CLI 安装只读桥接插件，由 Harness 持有配置锁并自行拒绝运行中的修改。
 * @param installation 识别到的 Harness 桌面版安装。
 * @param home Harness 本机目录。
 * @param signal 调用者的取消信号。
 * @returns CLI 结束后解析的 Promise。
 * @throws 配置被锁定、安装失败、超时或取消时抛错。
 */
async function installBundle(
  installation: HarnessInstallation,
  home: string,
  signal: AbortSignal
): Promise<void> {
  const directory = bundleDirectory()
  await launch(
    installation.command,
    [
      ...installation.cliArgs,
      'plugin',
      '--profile',
      'desktop',
      'add',
      directory,
      '--ignore-scripts'
    ],
    {
      // 只调用本地随包资源，签名和 profile 管理均沿用厂商安装的 CLI。
      env: { ...installation.cliEnv, DSH_HOME: home },
      cwd: directory,
      signal,
      timeout: 120_000,
      maxBuffer: 256 * 1024,
      windowsHide: true
    }
  )
}

/**
 * 将钱包余额原始字符串校验并格式化为保留两位小数的十进制金额。
 * @param raw 厂商返回的原始余额字符串。
 * @returns 格式化后的两位小数字符串，格式非法或数值溢出时返回 null。
 */
export function formatHarnessBalance(raw: string): string | null {
  if (raw.length > 80 || !MONEY.test(raw)) return null
  const amount = Number(raw)
  // 过滤 1e309 等超出有限浮点数范围的溢出输入。
  if (!Number.isFinite(amount)) return null
  const formatted = BALANCE_FORMAT.format(amount)
  return formatted === '-0.00' ? '0.00' : formatted
}

/**
 * 将钱包响应转换为按币种与两位小数金额展示的独立额度。
 * @param wallets 厂商钱包数组。
 * @param label 每项额度的用户可见名称。
 * @returns 合法的钱包额度列表。
 */
export function projectHarnessMetrics(wallets: unknown, label: string): AgentQuotaMetric[] {
  if (!Array.isArray(wallets)) return []
  return wallets.slice(0, 32).flatMap((wallet) => {
    if (typeof wallet?.currency !== 'string' || !CURRENCY.test(wallet.currency)) return []
    if (typeof wallet.balance !== 'string') return []
    const remaining = formatHarnessBalance(wallet.balance)
    return remaining !== null ? [{ label, unit: wallet.currency, remaining }] : []
  })
}

/**
 * 检查响应关联性与时间窗口，保留未授权、缺失和真实零值的不同语义。
 * @param payload 本次桥接响应的 JSON。
 * @param id 本次调用的随机请求标识。
 * @param startedAt 本次请求发布时间。
 * @param expiresAt 本次请求失效时间。
 * @returns 可展示状态，或响应尚无效时的空值。
 */
function projectResponse(
  payload: unknown,
  id: string,
  startedAt: number,
  expiresAt: number
): AgentQuotaState | null {
  const response = payload as {
    id?: unknown
    checkedAt?: unknown
    status?: unknown
    wallets?: unknown
    bonusWallets?: unknown
  } | null
  if (
    response?.id !== id ||
    typeof response.checkedAt !== 'number' ||
    !Number.isSafeInteger(response.checkedAt) ||
    response.checkedAt < startedAt ||
    response.checkedAt > expiresAt
  )
    return null
  if (response.status === 'sign-in-required') {
    return {
      status: 'sign-in-required',
      reading: null,
      message: '请在 DeepSeek Harness 中打开账号设置，使用系统浏览器完成登录后查询额度。'
    }
  }
  if (response.status !== 'ready') {
    return { status: 'unavailable', reading: null, message: 'DeepSeek 暂时无法返回余额，请重试。' }
  }
  const metrics = [
    ...projectHarnessMetrics(response.wallets, '充值余额'),
    ...projectHarnessMetrics(response.bonusWallets, '赠金余额')
  ]
  if (metrics.length === 0) {
    return { status: 'unavailable', reading: null, message: 'DeepSeek 没有返回可读的钱包余额。' }
  }
  return { status: 'ready', reading: { metrics, checkedAt: response.checkedAt } }
}

/**
 * 在本地连接正在运行的 Harness 插件，等待同一请求标识的余额或状态。
 * @param home Harness 本机目录。
 * @param signal 调用者的取消信号。
 * @param timeout 允许的最大等待毫秒数。
 * @returns 本次查询结果。
 * @throws 调用被取消或桥接目录不可使用时抛错。
 */
async function requestBalance(
  home: string,
  signal: AbortSignal,
  timeout: number
): Promise<AgentQuotaState> {
  const directory = join(home, BUNDLE_NAME)
  const id = randomUUID()
  const pending = join(directory, `request-${id}.tmp`)
  const request = join(directory, `request-${id}.json`)
  const response = join(directory, `response-${id}.json`)
  const startedAt = Date.now()
  const expiresAt = startedAt + timeout

  // 以完整文件发布请求；并行实例及其清理步骤通过随机文件名相互隔离。
  signal.throwIfAborted()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('无效的 Harness 桥接目录')
  try {
    await writeFile(pending, JSON.stringify({ id, expiresAt }), { flag: 'wx', mode: 0o600 })
    signal.throwIfAborted()
    await rename(pending, request)
    while (Date.now() < expiresAt) {
      signal.throwIfAborted()
      const reading = projectResponse(
        await readSmallJson(response, RESPONSE_LIMIT),
        id,
        startedAt,
        expiresAt
      )
      if (reading) return reading
      await delay(200, undefined, { signal })
    }
    return {
      status: 'unavailable',
      reading: null,
      message: '未收到 DeepSeek Harness 的响应。请确认桌面版已运行且 CAI.Tools 额度桥接插件已启用。'
    }
  } finally {
    // 优先移除请求，让正在取数的 Harness 停止发布已取消的结果。
    await rm(request, { force: true }).catch(() => {})
    await Promise.all([pending, response].map((file) => rm(file, { force: true }).catch(() => {})))
  }
}

export const harnessQuotaAdapter: AgentQuotaAdapter = {
  /**
   * 由用户主动安装或启动 Harness，使用其原生浏览器登录路径。
   * @param signal 调用者的取消信号。
   * @returns 额度读数或需要完成的操作。
   */
  async connect(signal) {
    const home = harnessHome()
    if (!home) return prerequisite('Harness 本机目录不可用。')
    signal.throwIfAborted()
    const profile = await inspectProfile(home)
    const installation = await findInstallation()
    signal.throwIfAborted()
    if (profile === 'missing') {
      if (installation) await shell.openPath(installation.desktopPath)
      return prerequisite(
        '请先启动一次 DeepSeek Harness 桌面版，完全退出后重新连接以安装桥接插件。'
      )
    }
    if (profile === 'unconfigured') {
      if (!installation) {
        return prerequisite(
          '未找到 DeepSeek Harness 桌面端。请在 Harness 的菜单中注册 dsh 命令后重新连接。'
        )
      }
      try {
        await installBundle(installation, home, signal)
      } catch (error) {
        signal.throwIfAborted()
        if ((error as { killed?: boolean } | null)?.killed) {
          return prerequisite('安装 Harness 额度插件超时。请完全退出 Harness 后重试。')
        }
        return prerequisite(
          '无法安装只读桥接插件。请完全退出 DeepSeek Harness 桌面版（含托盘），然后重新连接。'
        )
      }
      if ((await inspectProfile(home)) !== 'configured') {
        return prerequisite(
          '桥接插件未启用。请在 DeepSeek Harness 中确认已启用 CAI.Tools 额度桥接插件。'
        )
      }
    }
    signal.throwIfAborted()
    if (installation) {
      const error = await shell.openPath(installation.desktopPath)
      if (error) return prerequisite('请启动 DeepSeek Harness 桌面版后重新查询。')
    }
    return requestBalance(home, signal, 20_000)
  },
  /**
   * 读取已配置插件的余额。刷新由用户触发，不启动或修改 Harness。
   * @param signal 调用者的取消信号。
   * @returns 本次额度读数或可展示状态。
   */
  async refresh(signal) {
    const home = harnessHome()
    signal.throwIfAborted()
    if (!home || (await inspectProfile(home)) !== 'configured') {
      return prerequisite('请先点击连接，为 DeepSeek Harness 安装只读额度桥接插件。')
    }
    return requestBalance(home, signal, 10_000)
  }
}
