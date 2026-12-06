import { execSync } from 'child_process'
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { readFileSync } from 'fs'

// 获取Git commit hash
export function getGitCommitHash(short = true) {
  try {
    const command = short ? 'git rev-parse --short HEAD' : 'git rev-parse HEAD'
    return execSync(command, { encoding: 'utf-8' }).trim()
  } catch (error) {
    console.warn('Failed to get git commit hash:', error.message)
    return 'unknown'
  }
}

// 获取当前月份日期
export function getCurrentMonthDate() {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${month}${day}`
}

// 从package.json读取基础版本号
export function getBaseVersion() {
  try {
    const pkg = readFileSync('package.json', 'utf-8')
    const { version } = JSON.parse(pkg)
    // 移除dev版本格式后缀
    return version.replace(/-d\d{2,4}\.[a-f0-9]{7}$/, '')
  } catch (error) {
    console.error('Failed to read package.json:', error.message)
    return '1.0.0'
  }
}

export function normalizeVersion(version) {
  return String(version || '')
    .trim()
    .replace(/^v/, '')
}

// CI 发布时由 workflow 注入，优先级高于 package.json。
export function getReleaseVersion() {
  return normalizeVersion(process.env.RELEASE_VERSION)
}

// 生成dev版本号
export function getDevVersion() {
  const baseVersion = getBaseVersion()
  const monthDate = getCurrentMonthDate()
  const commitHash = getGitCommitHash(true)

  return `${baseVersion}-d${monthDate}.${commitHash}`
}

// 检查当前环境是否为dev构建
export function isDevBuild() {
  return (
    process.env.NODE_ENV === 'development' ||
    process.argv.includes('--dev') ||
    process.env.BUILD_CHANNEL === 'dev'
  )
}

// 获取处理后的版本号
export function getProcessedVersion() {
  const releaseVersion = getReleaseVersion()
  if (releaseVersion) {
    return releaseVersion
  }

  if (isDevBuild()) {
    return getDevVersion()
  } else {
    return getBaseVersion()
  }
}

/**
 * 生成 CAI.Tools 发布页链接，以及当前版本已有制品的下载链接。
 * @param {string} version 实际构建的应用版本。
 * @param {string[]} artifactNames 构建目录中实际存在的文件名。
 * @param {boolean} isDev 是否为本地开发构建。
 * @returns {string} 可追加到更新说明的下载链接 Markdown。
 */
export function generateDownloadLinksMarkdown(version, artifactNames, isDev) {
  const releases = 'https://github.com/CAIxFish/CAI.Tools/releases'
  const tag = `v${encodeURIComponent(version)}`
  const releasePage = isDev ? releases : `${releases}/tag/${tag}`
  const links = [`- [CAI.Tools 发布页](${releasePage})`]

  // 本地开发构建没有发布标签，只链接发布列表。
  if (!isDev) {
    const prefixes = ['cai-tools', 'CAI.Tools', 'CAI'].map((product) => `${product}-${version}-`)
    const artifactTypes = /^(?:win-x64(?:-setup\.exe|\.zip)|mac-(?:x64|arm64)\.(?:dmg|zip))$/
    for (const name of [...new Set(artifactNames)].sort()) {
      const prefix = prefixes.find((candidate) => name.startsWith(candidate))
      if (prefix && artifactTypes.test(name.slice(prefix.length))) {
        links.push(`- [${name}](${releases}/download/${tag}/${encodeURIComponent(name)})`)
      }
    }
  }

  return `\n\n---\n\n### 下载地址\n\n${links.join('\n')}\n`
}
