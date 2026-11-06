import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 校验发布分支与版本号，生成唯一对应的发布属性。
 * @param {string} ref 完整 Git 分支引用。
 * @param {string} version package.json 版本。
 * @param {string} requested 用户请求的版本。
 * @returns {{channel: string, releaseType: string, prerelease: boolean, latest: boolean}} 发布属性。
 * @throws {Error} 分支不允许发布、版本不匹配或版本格式不符合通道时抛错。
 */
export function getReleasePolicy(ref, version, requested) {
  // 发布标签必须对应实际构建版本，禁止从任意开发分支发布。
  if (requested.replace(/^v/, '') !== version)
    throw new Error('Requested version must match package.json')
  const stable = ref === 'refs/heads/master'
  if (!stable && ref !== 'refs/heads/preview')
    throw new Error('Release requires master or preview branch')
  const base = '(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)'
  const pattern = new RegExp(`^${base}${stable ? '' : '-preview\\.(0|[1-9]\\d*)'}$`)
  if (!pattern.test(version))
    throw new Error(stable ? 'master requires x.y.z' : 'preview requires x.y.z-preview.N')
  return {
    channel: stable ? 'latest' : 'preview',
    releaseType: stable ? 'release' : 'prerelease',
    prerelease: !stable,
    latest: stable
  }
}

// CLI 由 workflow 在依赖安装前调用，仅使用 Node 内置模块。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'))
  const policy = getReleasePolicy(
    process.env.GITHUB_REF || '',
    version,
    process.env.REQUESTED_VERSION || ''
  )
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    Object.entries(policy)
      .map(([key, value]) => `${key}=${value}\n`)
      .join('')
  )
}
