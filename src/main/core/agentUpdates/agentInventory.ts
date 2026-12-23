import { execFile } from 'node:child_process'
import { open, readFile, stat } from 'node:fs/promises'
import { win32 as path } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseYaml } from 'yaml'
import {
  AGENT_CATALOG,
  ANTIGRAVITY_APP,
  CHATGPT_CLASSIC_FAMILY,
  CHATGPT_FAMILY,
  DSH_FEED,
  QODER_FEED,
  compareAgentVersions,
  normalizeAgentVersion,
  type AgentArchitecture,
  type AgentInstallation
} from './agentCatalog'
import type { AgentAppId } from '../../../shared/agentUpdates'

interface RegistryEntry {
  DisplayName: string
  DisplayVersion?: string
  DisplayIcon?: string
  InstallLocation?: string
  scope: 'user' | 'system'
}

interface PackageEntry {
  PackageFamilyName: string
  Version: string
  Publisher: string
  Architecture: string
}

export interface AgentInventory {
  installations: AgentInstallation[]
  registryFailed: boolean
  packagesFailed: boolean
}

const run = promisify(execFile)
const WINDOWS_INVENTORY = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$roots = @(
  @{ path = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'; scope = 'user' },
  @{ path = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall'; scope = 'system' },
  @{ path = 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'; scope = 'system' }
)
$registryFailed = $false
$entries = @(foreach ($root in $roots) {
  try {
    if (!(Test-Path -LiteralPath $root.path)) { continue }
    Get-ItemProperty -Path ($root.path + '\*') | Where-Object {
      $_.DisplayName -match '^(DeepSeek Harness|Qoder|TRAE|Antigravity)( |$)'
    } | Select-Object DisplayName, DisplayVersion, DisplayIcon, InstallLocation, @{n='scope';e={$root.scope}}
  } catch { $registryFailed = $true }
})
$packagesFailed = $false
$packages = @(try {
  Get-AppxPackage -Name 'OpenAI.*' | Where-Object {
    $_.Name -in 'OpenAI.Codex','OpenAI.ChatGPT-Desktop'
  } | Select-Object PackageFamilyName, Publisher, @{n='Version';e={[string]$_.Version}}, @{n='Architecture';e={[string]$_.Architecture}}
} catch { $packagesFailed = $true })
@{ entries = $entries; packages = $packages; registryFailed = $registryFailed; packagesFailed = $packagesFailed } | ConvertTo-Json -Depth 4 -Compress
`

/**
 * 解析本地注册表提供的安装目录，兼容 NSIS 的图标资源索引。
 * @param entry 单条 Windows 安装登记。
 * @returns 盘符下的绝对目录，无法确认时为 null。
 */
function installDirectory(entry: RegistryEntry): string | null {
  const location = entry.InstallLocation?.trim().replace(/^"(.*)"$/, '$1')
  const iconPath = entry.DisplayIcon?.trim()
    .replace(/,\s*-?\d+$/, '')
    .replace(/^"(.*)"$/, '$1')
  const candidate = location || (iconPath && path.dirname(iconPath))
  return candidate && /^[A-Za-z]:\\/.test(candidate) ? path.normalize(candidate) : null
}

/**
 * 读取 PE 标头以区分本机实际安装的 Windows x64 与 ARM64 应用。
 * @param executable 已定位的应用主程序。
 * @returns 可识别的架构，文件缺失或格式无效时为 null。
 */
async function readArchitecture(executable: string): Promise<AgentArchitecture | null> {
  try {
    const file = await open(executable, 'r')
    try {
      // 只读取 DOS 和 PE 标头，软件安装器或应用本身保持关闭。
      const dos = Buffer.alloc(64)
      if ((await file.read(dos, 0, dos.length, 0)).bytesRead !== dos.length) return null
      if (dos.readUInt16LE() !== 0x5a4d) return null
      const pe = Buffer.alloc(6)
      if ((await file.read(pe, 0, pe.length, dos.readUInt32LE(60))).bytesRead !== pe.length) {
        return null
      }
      if (pe.readUInt32LE() !== 0x4550) return null
      if (pe.readUInt16LE(4) === 0x8664) return 'x64'
      if (pe.readUInt16LE(4) === 0xaa64) return 'arm64'
      return null
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}

/**
 * 读取应用自己的小型安装元数据，允许旧版本缺少该文件。
 * @param filename 文件绝对路径。
 * @param parse 文件解析方法。
 * @returns 安装元数据对象，文件不可用时为空对象。
 */
async function readMetadata(
  filename: string,
  parse: (text: string) => unknown
): Promise<Record<string, unknown>> {
  try {
    if ((await stat(filename)).size > 256 * 1024) return {}
    const value = parse(await readFile(filename, 'utf8'))
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * 用 Windows 安装登记与实际主程序交叉确认一次 Win32 安装。
 * @param id 匹配到的桌面产品。
 * @param entry Windows 卸载登记。
 * @returns 可证实的安装，旧快捷方式或缺失主程序时为 null。
 */
async function readWin32Installation(
  id: AgentAppId,
  entry: RegistryEntry
): Promise<AgentInstallation | null> {
  const definition = AGENT_CATALOG[id]
  const directory = installDirectory(entry)
  if (!directory || !definition.executable) return null

  // Qoder 快速更新保留原始安装文件，先查与当前登记版本对应的实际程序。
  let version = normalizeAgentVersion(entry.DisplayVersion)
  const baseExecutable = path.join(directory, definition.executable)
  const stagedExecutable =
    (id === 'qoder' || id === 'qoder-cn') && version
      ? path.join(directory, '.qoder-versions', version, definition.executable)
      : null
  const architecture =
    (stagedExecutable && (await readArchitecture(stagedExecutable))) ||
    (await readArchitecture(baseExecutable))
  if (!architecture) return null

  let channel = definition.channel
  let feed: string | undefined
  const resources = path.join(directory, 'resources')
  if (id === 'trae' || id === 'trae-cn') {
    const product = await readMetadata(path.join(resources, 'app', 'product.json'), JSON.parse)
    version = normalizeAgentVersion(product.appVersion) ?? version
    if (product.quality === 'stable') feed = 'stable'
  } else if (id === 'dsh' || id === 'qoder' || id === 'antigravity') {
    const updater = await readMetadata(path.join(resources, 'app-update.yml'), parseYaml)
    // 只映射已知的官方渠道，应用文件里的任意 URL 不会触发网络请求。
    if (
      id === 'dsh' &&
      [`${DSH_FEED}${architecture}`, `${DSH_FEED}${architecture}/`].includes(String(updater.url))
    ) {
      if (updater.channel === 'nightly') {
        channel = 'Nightly'
        feed = 'nightly'
      } else if (updater.channel === 'stable') {
        feed = 'stable'
      }
    } else if (id === 'qoder' && [QODER_FEED, `${QODER_FEED}/`].includes(String(updater.url))) {
      channel += entry.scope === 'user' ? ' · 用户安装' : ' · 系统安装'
      feed = 'qoder-app'
    } else if (id === 'antigravity' && updater.url === `${ANTIGRAVITY_APP}/manifest/`) {
      feed = 'antigravity-app'
    }
  }
  return { id, channel, version, architecture, scope: entry.scope, feed }
}

/**
 * 按当前用户身份读取注册表和 MSIX，安装识别不启动被检查的应用。
 * @param signal 退出或取消本轮检查的信号。
 * @returns 已识别的安装及分别采集的失败状态。
 * @throws PowerShell 子进程或其结果不可用时抛错。
 */
export async function scanAgentInstallations(signal: AbortSignal): Promise<AgentInventory> {
  const powershell = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  // 固定脚本只读进程用户的安装登记，且无权接受页面提供的命令或参数。
  const { stdout } = await run(
    powershell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(WINDOWS_INVENTORY, 'utf16le').toString('base64')
    ],
    { windowsHide: true, timeout: 10_000, maxBuffer: 512 * 1024, signal }
  )
  const data = JSON.parse(stdout) as {
    entries: RegistryEntry[]
    packages: PackageEntry[]
    registryFailed: boolean
    packagesFailed: boolean
  }
  const installations = new Map<AgentAppId, AgentInstallation>()
  const definitions = Object.entries(AGENT_CATALOG) as [
    AgentAppId,
    (typeof AGENT_CATALOG)[AgentAppId]
  ][]

  // HKCU 优先，重复登记仅在尚未找到有效主程序时继续匹配。
  for (const entry of data.entries) {
    signal.throwIfAborted()
    const definition = definitions.find(([, item]) => item.registryName?.test(entry.DisplayName))
    if (!definition || installations.has(definition[0])) continue
    const installation = await readWin32Installation(definition[0], entry)
    if (installation) installations.set(installation.id, installation)
  }

  for (const entry of data.packages) {
    const id =
      entry.PackageFamilyName === CHATGPT_FAMILY
        ? 'chatgpt'
        : entry.PackageFamilyName === CHATGPT_CLASSIC_FAMILY
          ? 'chatgpt-classic'
          : null
    const version = normalizeAgentVersion(entry.Version)
    const architecture = entry.Architecture.toLowerCase()
    if (!id || !version) continue
    const previous = installations.get(id)?.version
    if (previous && compareAgentVersions(version, previous) <= 0) continue
    installations.set(id, {
      id,
      version,
      architecture: architecture === 'x64' || architecture === 'arm64' ? architecture : null,
      scope: 'package',
      channel: AGENT_CATALOG[id].channel,
      publisher: entry.Publisher
    })
  }
  return {
    installations: [...installations.values()],
    registryFailed: data.registryFailed,
    packagesFailed: data.packagesFailed
  }
}
