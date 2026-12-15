import { parse as parseYaml } from 'yaml'
import {
  ANTIGRAVITY_APP,
  CHATGPT_PACKAGE,
  DSH_FEED,
  QODER_FEED,
  compareAgentVersions,
  normalizeAgentVersion,
  type AgentInstallation
} from './agentCatalog'
import { readAgentResponse, type AgentFetch } from './agentHttp'
import { readChatGptMsixIdentity } from './chatgptMsix'

interface AgentRelease {
  version: string
  installer?: string
}

const TRAE_CN_DOWNLOADS = 'https://api.trae.cn/icube/api/v1/native/version/trae/cn/latest'
const TRAE_DOWNLOADS = 'https://icube-normal.trae.ai/icube/api/v1/native/version/trae/latest'
const ANTIGRAVITY_IDE = 'https://antigravity-ide-auto-updater-974169037036.us-central1.run.app'

/**
 * 读取官方 JSON 或 YAML 版本清单，限制网络响应大小且禁止重定向。
 * @param url 本模块选定的官方查询入口。
 * @param fetcher HTTPS 请求方法。
 * @param signal 单次厂商查询的超时和取消信号。
 * @returns 清单文本。
 * @throws 网络、HTTP 或响应大小不符合要求时抛错。
 */
async function fetchMetadata(
  url: string,
  fetcher: AgentFetch,
  signal: AbortSignal
): Promise<string> {
  const response = await fetcher(url, { redirect: 'error', signal })
  return (await readAgentResponse(response, 1024 * 1024)).toString('utf8')
}

/**
 * 将厂商响应里的版本收窄到允许的版本形态。
 * @param value 响应中的版本值。
 * @param preview 是否查询已经确认的预览渠道。
 * @returns 已验证的版本。
 * @throws 格式无效或正式渠道返回预览版本时抛错。
 */
function requireVersion(value: unknown, preview = false): string {
  const version = normalizeAgentVersion(value)
  if (!version || (!preview && version.includes('-'))) throw new Error('更新源版本格式无效')
  return version
}

/**
 * 解析安装包 URL，限制官方源可以引用的主机和路径。
 * @param input 元数据提供的安装包地址。
 * @param origins 该厂商认可的官方 HTTPS 来源。
 * @param pathname 该产品和 Windows 发行渠道的路径格式。
 * @param base 官方源允许的相对地址根。
 * @returns 校验后的候选地址。
 * @throws 地址缺失、路径或主机不匹配时抛错。
 */
function requireInstaller(
  input: unknown,
  origins: readonly string[],
  pathname: RegExp,
  base?: string
): string {
  if (typeof input !== 'string') throw new Error('更新源缺少安装包')
  const url = new URL(input, base)
  if (
    !origins.includes(url.origin) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !pathname.test(url.pathname)
  )
    throw new Error('更新源的安装包与当前产品不匹配')
  return url.href
}

/**
 * 按确认过的本机安装渠道读取适用的官方候选版本。
 * @param app 本机安装身份、渠道和架构。
 * @param fetcher HTTPS 请求方法。
 * @param signal 单次厂商查询的超时和取消信号。
 * @returns 候选版本和可用于只读校验的安装包地址。
 * @throws 缺少对应渠道、身份不匹配或查询失败时抛错。
 */
async function fetchCandidate(
  app: AgentInstallation,
  fetcher: AgentFetch,
  signal: AbortSignal
): Promise<AgentRelease> {
  if (!app.architecture) throw new Error('无法识别应用架构')
  const arch = app.architecture
  if (app.id === 'chatgpt') {
    const url = `https://persistent.oaistatic.com/codex-app-prod/ChatGPT-${arch}.msix`
    const identity = await readChatGptMsixIdentity(url, fetcher, signal)
    if (
      identity.name !== CHATGPT_PACKAGE ||
      identity.architecture !== arch ||
      identity.publisher !== app.publisher
    )
      throw new Error('官方 MSIX 与已安装的 ChatGPT 包身份不一致')
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(identity.version)) throw new Error('MSIX 版本无效')
    return { version: requireVersion(identity.version) }
  }
  if (app.id === 'dsh' && (app.feed === 'nightly' || app.feed === 'stable')) {
    const root = `${DSH_FEED}${arch}/`
    const manifest = parseYaml(await fetchMetadata(`${root}${app.feed}.yml`, fetcher, signal))
    // 官方 stable.yml 也会发布带预发行后缀的版本，这里统一放行。
    const version = requireVersion(manifest?.version, true)
    const filename = `deepseek-harness-${version}-win-${arch}.exe`
    // 同时兼容平铺目录和单层渠道子目录，防止架构混用或多层路径越界。
    const installer = new URL(
      requireInstaller(
        manifest?.path ?? manifest?.files?.[0]?.url,
        ['https://download.deepseek.com'],
        new RegExp(`^/dsh-desk/bin/win-${arch}/(?:[a-z0-9-]+/)?[\\w.-]+\\.exe$`),
        root
      )
    )
    if (installer.pathname.split('/').at(-1) !== filename) {
      throw new Error('DSH 安装包与版本不匹配')
    }
    return { version, installer: installer.href }
  }
  if (app.id === 'qoder' && app.feed === 'qoder-app' && arch === 'x64') {
    const index = app.scope === 'system' ? 'latest-system.yml' : 'latest.yml'
    const manifest = parseYaml(await fetchMetadata(`${QODER_FEED}/${index}`, fetcher, signal))
    const version = requireVersion(manifest?.version)
    const pattern = new RegExp(
      `^/qoder-app/releases/[\\d.]+/Qoder-win-x64-${app.scope}\\.exe$`,
      'i'
    )
    const file = manifest?.files?.[0]?.url ?? `${version}/${manifest?.path}`
    const installer = requireInstaller(
      file,
      ['https://download.qoder.com.cn'],
      pattern,
      `${QODER_FEED}/`
    )
    if (new URL(installer).pathname.split('/').at(-2) !== version)
      throw new Error('Qoder 安装包与版本不匹配')
    return { version, installer }
  }
  if ((app.id === 'trae-cn' || app.id === 'trae') && app.feed === 'stable') {
    const cn = app.id === 'trae-cn'
    const result = JSON.parse(
      await fetchMetadata(cn ? TRAE_CN_DOWNLOADS : TRAE_DOWNLOADS, fetcher, signal)
    )
    const versions = result?.data?.manifest?.win32?.versions
    const selected = Array.isArray(versions)
      ? (versions.find((item) => item?.arch === arch && item?.region === (cn ? 'cn' : 'sg')) ??
        versions.find((item) => item?.arch === arch))
      : null
    const filename = `TRAE${cn ? '_CN' : ''}-Setup-${arch}\\.exe`
    const pattern = new RegExp(`^/obj/[^/]+/pkg/app/releases/stable/[\\d.]+/win32/${filename}$`)
    return {
      version: requireVersion(selected?.version),
      installer: requireInstaller(
        selected?.url,
        ['https://lf-cdn.trae.com.cn', 'https://lf-cdn.trae.ai'],
        pattern
      )
    }
  }
  if (
    (app.id === 'antigravity' && app.feed === 'antigravity-app') ||
    app.id === 'antigravity-ide'
  ) {
    const ide = app.id === 'antigravity-ide'
    const releases = JSON.parse(
      await fetchMetadata(`${ide ? ANTIGRAVITY_IDE : ANTIGRAVITY_APP}/releases`, fetcher, signal)
    )
    const latest = Array.isArray(releases) ? releases[0] : releases?.versions?.[0]
    const version = requireVersion(latest?.version)
    const execution = latest?.execution_id
    if (typeof execution !== 'string' || !/^\d{1,20}$/.test(execution)) {
      throw new Error('Antigravity 发布标识无效')
    }
    const installer = ide
      ? `https://edgedl.me.gvt1.com/edgedl/release2/j0qc3/antigravity/stable/${version}-${execution}/windows-${arch}/Antigravity%20IDE.exe`
      : `https://storage.googleapis.com/antigravity-public/antigravity-hub/${version}-${execution}/windows-${arch === 'arm64' ? 'arm' : 'x64'}/Antigravity-${arch}.exe`
    return { version, installer }
  }
  throw new Error('该安装渠道暂无自动检查来源')
}

/**
 * 获取本机可比较的版本。较新的候选包必须能从官方来源访问。
 * @param app 已经读取本机版本的软件。
 * @param fetcher HTTPS 请求方法。
 * @param signal 当前检查的取消信号。
 * @returns 官方来源返回的适用版本。
 * @throws 无法证明候选适用于本机时抛错，由调用方展示暂不可用。
 */
export async function queryAgentRelease(
  app: AgentInstallation,
  fetcher: AgentFetch,
  signal: AbortSignal
): Promise<string> {
  if (!app.version) throw new Error('未读取到已装版本')
  const limited = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const { version, installer } = await fetchCandidate(app, fetcher, limited)

  // HEAD 仅确认较新安装包可用，不将安装包内容下载到本机。
  if (installer && compareAgentVersions(version, app.version) > 0) {
    const response = await fetcher(installer, {
      method: 'HEAD',
      redirect: 'error',
      signal: limited
    })
    if (!response.ok) throw new Error(`官方安装包 HTTP ${response.status}`)
  }
  return version
}
