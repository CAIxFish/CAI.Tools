export const GITHUB_UPDATE_OWNER = 'CAIxFish'
export const GITHUB_UPDATE_REPO = 'CAI.Tools'
export const GITHUB_REPOSITORY_URL = `https://github.com/${GITHUB_UPDATE_OWNER}/${GITHUB_UPDATE_REPO}`
export const GITHUB_ISSUES_URL = `${GITHUB_REPOSITORY_URL}/issues`
export const GITHUB_RELEASES_URL = `${GITHUB_REPOSITORY_URL}/releases`
// GitHub /latest 不包含 local 预发布版，手动入口必须展示完整发布列表。
export const GITHUB_LATEST_RELEASE_URL = GITHUB_RELEASES_URL
// 正式分发使用 CAI.Tools 的公开 GitHub Release，客户端无需仓库令牌。
export const GITHUB_RELEASES_PRIVATE = false
export const PRIVATE_RELEASE_UPDATE_MESSAGE =
  'CAI 使用私有仓库分发，请在浏览器登录有访问权限的 GitHub 账号，前往发布页手动下载安装。'

export type GitHubUpdateChannel = 'latest' | 'preview' | 'local'

/**
 * 根据已安装版本选择对应的 GitHub 更新通道，兼容历史 local 版本。
 * @param version 当前应用的完整版本号。
 * @returns preview、local 或正式版 latest 通道；其他版本默认使用正式通道。
 */
export function getGitHubUpdateChannel(version: string): GitHubUpdateChannel {
  // 通道必须与发布版本后缀一致，正式版不能因为 feed 中存在预发布版而订阅它。
  const prerelease = version.match(/^\d+\.\d+\.\d+-(preview|local)\.\d+$/)?.[1]
  return prerelease === 'preview' || prerelease === 'local' ? prerelease : 'latest'
}

/**
 * 判断版本号是否属于预览通道发布。
 * @param version 待判断的版本号。
 * @returns 版本后缀为 preview 时返回 true。
 */
export function isPreviewVersion(version: string): boolean {
  return getGitHubUpdateChannel(version) === 'preview'
}

/**
 * 根据用户的预览通道偏好与当前版本解析实际检查的更新通道。
 * @param version 当前应用版本号。
 * @param previewChannelEnabled 用户显式配置的预览通道开关；未配置时按版本后缀推断。
 * @returns 解析后的 GitHub 更新通道。
 */
export function resolveGitHubUpdateChannel(
  version: string,
  previewChannelEnabled?: boolean
): GitHubUpdateChannel {
  if (typeof previewChannelEnabled === 'boolean') {
    return previewChannelEnabled ? 'preview' : 'latest'
  }
  return getGitHubUpdateChannel(version)
}

export interface SelectableUpdateSource {
  id: number
  platformName: string
  isDirect: boolean
  feedUrl?: string
}

/**
 * 判断下载源是否支持由应用内更新器直接下载和安装。
 * @param source 服务端返回的候选下载源。
 * @returns 同时标记为直链且提供更新 feed 时返回 true。
 */
export function isInAppUpdateSource(source: SelectableUpdateSource): boolean {
  return source.isDirect && Boolean(source.feedUrl)
}

/**
 * 从服务端返回的下载源中选择默认渠道，优先使用官方源。
 * @param sources 当前版本可用的下载源列表。
 * @returns 默认下载源标识；没有可用来源时返回 null。
 */
export function getDefaultUpdateSourceID(sources: SelectableUpdateSource[]): number | null {
  const officialSource = sources.find((source) => source.platformName.trim() === '官方源')
  const githubSource = sources.find(
    (source) => source.platformName.trim().toLowerCase() === 'github'
  )
  return officialSource?.id ?? githubSource?.id ?? sources[0]?.id ?? null
}

/**
 * 生成指定版本的 GitHub Release 页面地址。
 * @param version 目标版本号，不包含前导 v；为空时返回包含预发布版的发布列表。
 * @returns GitHub Release 页面地址。
 */
export function getGitHubReleaseUrl(version?: string): string {
  if (!version) return GITHUB_LATEST_RELEASE_URL
  return `${GITHUB_RELEASES_URL}/tag/v${encodeURIComponent(version)}`
}
