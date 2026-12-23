import { describe, expect, it, vi } from 'vitest'
import { NsisUpdater } from 'electron-updater'
import { GitHubProvider } from 'electron-updater/out/providers/GitHubProvider'
import type { AppAdapter } from 'electron-updater/out/AppAdapter'
import type { ElectronHttpExecutor } from 'electron-updater/out/electronHttpExecutor'
import {
  getGitHubUpdateChannel,
  resolveGitHubUpdateChannel,
  GITHUB_UPDATE_OWNER,
  GITHUB_UPDATE_REPO
} from '../../src/shared/updateSource'

/**
 * 使用实际 electron-updater 和隔离适配器建立版本策略测试实例。
 * @param version 模拟已安装版本。
 * @param previewChannelEnabled 可选的用户预览通道偏好。
 * @returns 禁止下载和降级的真实 NSIS 更新器。
 */
function updaterFor(version: string, previewChannelEnabled?: boolean): NsisUpdater {
  const updater = new NsisUpdater(undefined, {
    version,
    name: 'CAI',
    isPackaged: true
  } as AppAdapter)
  updater.channel = resolveGitHubUpdateChannel(version, previewChannelEnabled)
  updater.allowPrerelease = updater.channel !== 'latest'
  updater.allowDowngrade = false
  updater.autoDownload = false
  return updater
}

describe('installed electron-updater release channel behavior', () => {
  it.each([
    ['3.2.0-local.9', '3.2.0-local.10', true],
    ['3.2.0-local.10', '3.2.0-local.9', false],
    ['3.2.0-local.10', '3.2.0-local.10', false],
    ['3.2.0-preview.1', '3.2.0-preview.2', true],
    ['3.2.0-preview.2', '3.2.0-preview.1', false],
    ['3.2.0-preview.1', '3.2.0-preview.1', false],
    ['3.2.0', '3.2.1', true],
    ['3.2.1', '3.2.0', false],
    ['3.2.0', '3.2.0', false]
  ])('compares %s -> %s using real SemVer', async (current, next, available) => {
    const updater = updaterFor(current)
    // 只测试依赖内的版本策略，不读真实设备 staging 标识。
    updater.isUserWithinRollout = async () => true
    expect(await (updater as any).isUpdateAvailable({ version: next })).toBe(available)
  })

  it('reads the latest CAI release for a stable install when the Atom feed starts with a preview', async () => {
    const releasePath = `/${GITHUB_UPDATE_OWNER}/${GITHUB_UPDATE_REPO}/releases`
    const packageName = 'cai-tools-3.2.2-win-x64-setup.exe'
    const request = vi.fn(async ({ path }: { path: string }) => {
      // Reproduce the separate public feed and latest-release requests of electron-updater.
      if (path === `${releasePath}.atom`)
        return `<?xml version="1.0"?><feed>
          <entry><title>preview</title><link href="https://github.com${releasePath}/tag/v3.3.0-preview.1"/></entry>
          <entry><title>stable</title><link href="https://github.com${releasePath}/tag/v3.2.2"/></entry>
        </feed>`
      if (path === `${releasePath}/latest`) return '{"tag_name":"v3.2.2"}'
      if (path === `${releasePath}/download/v3.2.2/latest.yml`)
        return `version: 3.2.2\nfiles:\n  - url: ${packageName}\n    sha512: fixture\n    size: 123\n`
      throw new Error(`Unexpected update path: ${path}`)
    })
    const provider = new GitHubProvider(
      { provider: 'github', owner: GITHUB_UPDATE_OWNER, repo: GITHUB_UPDATE_REPO },
      updaterFor('3.2.1'),
      {
        platform: 'win32',
        isUseMultipleRangeRequest: false,
        executor: { request } as unknown as ElectronHttpExecutor
      }
    )
    const update = await provider.getLatestVersion()
    expect(update.version).toBe('3.2.2')
    expect(provider.resolveFiles(update)[0].url.href).toBe(
      `https://github.com${releasePath}/download/v3.2.2/${packageName}`
    )
  })

  it('uses the own-repo local.yml even when a newer upstream-style stable tag is in the Atom feed', async () => {
    const request = vi.fn(async (options) => {
      if (options.path.endsWith('.atom'))
        return `<?xml version="1.0"?><feed>
        <entry><title>stable</title><link href="https://github.com/CAIxFish/CAI.Tools/releases/tag/v99.0.0"/></entry>
        <entry><title>local</title><link href="https://github.com/CAIxFish/CAI.Tools/releases/tag/v3.2.0-local.10"/></entry>
      </feed>`
      return 'version: 3.2.0-local.10\nfiles:\n  - url: CAI-setup.exe\n    sha512: fixture\n    size: 123\n'
    })
    const provider = new GitHubProvider(
      { provider: 'github', owner: 'CAIxFish', repo: 'CAI.Tools' },
      updaterFor('3.2.0-local.9'),
      {
        platform: 'win32',
        isUseMultipleRangeRequest: false,
        executor: { request } as unknown as ElectronHttpExecutor
      }
    )
    const update = await provider.getLatestVersion()
    expect(update.version).toBe('3.2.0-local.10')
    expect(request.mock.calls[1][0].path).toBe(
      '/CAIxFish/CAI.Tools/releases/download/v3.2.0-local.10/local.yml'
    )
    expect(provider.resolveFiles(update)[0].url.toString()).toBe(
      'https://github.com/CAIxFish/CAI.Tools/releases/download/v3.2.0-local.10/CAI-setup.exe'
    )
    expect(request.mock.calls.every(([options]) => options.hostname === 'github.com')).toBe(true)
  })

  it('allows a stable install opted into preview channel to resolve preview.yml and compare SemVer cleanly', async () => {
    const releasePath = `/${GITHUB_UPDATE_OWNER}/${GITHUB_UPDATE_REPO}/releases`
    const packageName = 'cai-tools-3.5.0-preview.1-win-x64-setup.exe'
    const request = vi.fn(async ({ path }: { path: string }) => {
      if (path === `${releasePath}.atom`) {
        return `<?xml version="1.0"?><feed>
          <entry><title>preview</title><link href="https://github.com${releasePath}/tag/v3.5.0-preview.1"/></entry>
          <entry><title>stable</title><link href="https://github.com${releasePath}/tag/v3.4.4"/></entry>
        </feed>`
      }
      if (path === `${releasePath}/download/v3.5.0-preview.1/preview.yml`) {
        return `version: 3.5.0-preview.1\nfiles:\n  - url: ${packageName}\n    sha512: fixture\n    size: 123\n`
      }
      throw new Error(`Unexpected update path: ${path}`)
    })

    const previewOptedIn = updaterFor('3.4.4', true)
    previewOptedIn.isUserWithinRollout = async () => true
    expect(getGitHubUpdateChannel('3.4.4')).toBe('latest')
    expect(await (previewOptedIn as any).isUpdateAvailable({ version: '3.5.0-preview.1' })).toBe(
      true
    )
    // 禁止从 3.4.4 降级到更低版本的预览版。
    expect(await (previewOptedIn as any).isUpdateAvailable({ version: '3.4.4-preview.9' })).toBe(
      false
    )

    const previewInstalled = updaterFor('3.5.0-preview.1', true)
    previewInstalled.isUserWithinRollout = async () => true
    // 从同主版本 preview 升至正式版也应视为可用升级。
    expect(await (previewInstalled as any).isUpdateAvailable({ version: '3.5.0' })).toBe(true)

    const provider = new GitHubProvider(
      { provider: 'github', owner: GITHUB_UPDATE_OWNER, repo: GITHUB_UPDATE_REPO },
      previewOptedIn,
      {
        platform: 'win32',
        isUseMultipleRangeRequest: false,
        executor: { request } as unknown as ElectronHttpExecutor
      }
    )
    const update = await provider.getLatestVersion()
    expect(update.version).toBe('3.5.0-preview.1')
    expect(provider.resolveFiles(update)[0].url.href).toBe(
      `https://github.com${releasePath}/download/v3.5.0-preview.1/${packageName}`
    )
  })
})
