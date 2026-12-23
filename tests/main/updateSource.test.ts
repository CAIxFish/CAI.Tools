import { describe, expect, it } from 'vitest'
import {
  getDefaultUpdateSourceID,
  getGitHubReleaseUrl,
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_RELEASES_URL,
  GITHUB_REPOSITORY_URL,
  isInAppUpdateSource,
  isPreviewVersion,
  resolveGitHubUpdateChannel
} from '../../src/shared/updateSource'

describe('GitHub update source', () => {
  it('exposes the repository and Release entry URLs', () => {
    expect(GITHUB_REPOSITORY_URL).toBe('https://github.com/CAIxFish/CAI.Tools')
    expect(GITHUB_RELEASES_URL).toBe('https://github.com/CAIxFish/CAI.Tools/releases')
    expect(GITHUB_LATEST_RELEASE_URL).toBe('https://github.com/CAIxFish/CAI.Tools/releases')
  })

  it('builds latest and version-specific Release page URLs', () => {
    expect(getGitHubReleaseUrl()).toBe(GITHUB_LATEST_RELEASE_URL)
    expect(getGitHubReleaseUrl('3.1.0-beta.2')).toBe(
      'https://github.com/CAIxFish/CAI.Tools/releases/tag/v3.1.0-beta.2'
    )
  })

  it('prefers the official mirror when available, then GitHub', () => {
    expect(
      getDefaultUpdateSourceID([
        { id: 2, platformName: '夸克网盘', isDirect: false },
        { id: 1, platformName: 'GitHub', isDirect: true, feedUrl: 'https://example.com/feed/' },
        { id: -3, platformName: '官方源', isDirect: true, feedUrl: 'https://example.com/official/' }
      ])
    ).toBe(-3)
    expect(
      getDefaultUpdateSourceID([
        { id: 2, platformName: '夸克网盘', isDirect: false },
        { id: 1, platformName: 'GitHub', isDirect: true }
      ])
    ).toBe(1)
  })

  it('falls back to the first source when GitHub is unavailable', () => {
    expect(
      getDefaultUpdateSourceID([
        { id: 8, platformName: '夸克网盘', isDirect: false },
        { id: 9, platformName: '其他渠道', isDirect: false }
      ])
    ).toBe(8)
    expect(getDefaultUpdateSourceID([])).toBeNull()
  })

  it('requires both a direct flag and feed URL for in-app updates', () => {
    expect(
      isInAppUpdateSource({
        id: 1,
        platformName: 'GitHub',
        isDirect: true,
        feedUrl: 'https://example.com/feed/'
      })
    ).toBe(true)
    expect(isInAppUpdateSource({ id: 2, platformName: '夸克网盘', isDirect: false })).toBe(false)
    expect(isInAppUpdateSource({ id: 3, platformName: 'GitHub', isDirect: true })).toBe(false)
  })

  it('detects preview versions and resolves effective update channels from user preference', () => {
    expect(isPreviewVersion('3.5.0-preview.1')).toBe(true)
    expect(isPreviewVersion('3.5.0')).toBe(false)
    expect(isPreviewVersion('3.2.0-local.4')).toBe(false)

    // 未显式配置时按版本后缀推断通道；显式启用/关闭时严格服从用户偏好。
    expect(resolveGitHubUpdateChannel('3.4.4')).toBe('latest')
    expect(resolveGitHubUpdateChannel('3.5.0-preview.1')).toBe('preview')
    expect(resolveGitHubUpdateChannel('3.2.0-local.4')).toBe('local')

    expect(resolveGitHubUpdateChannel('3.4.4', true)).toBe('preview')
    expect(resolveGitHubUpdateChannel('3.4.4', false)).toBe('latest')
    expect(resolveGitHubUpdateChannel('3.5.0-preview.1', true)).toBe('preview')
    expect(resolveGitHubUpdateChannel('3.5.0-preview.1', false)).toBe('latest')
    expect(resolveGitHubUpdateChannel('3.2.0-local.4', true)).toBe('preview')
  })
})
