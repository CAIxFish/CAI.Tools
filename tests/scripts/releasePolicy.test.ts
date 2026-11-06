import { describe, expect, it } from 'vitest'
import { getReleasePolicy } from '../../scripts/release-policy.mjs'

describe('branch release policy', () => {
  it('publishes stable master as latest', () => {
    expect(getReleasePolicy('refs/heads/master', '3.2.0', 'v3.2.0')).toEqual({
      channel: 'latest',
      releaseType: 'release',
      prerelease: false,
      latest: true
    })
  })
  it('publishes preview without replacing latest', () => {
    expect(getReleasePolicy('refs/heads/preview', '3.3.0-preview.1', '3.3.0-preview.1')).toEqual({
      channel: 'preview',
      releaseType: 'prerelease',
      prerelease: true,
      latest: false
    })
  })
  it.each([
    ['refs/heads/main', '3.2.0', '3.2.0'],
    ['refs/tags/master', '3.2.0', '3.2.0'],
    ['refs/heads/master', '3.2.0-preview.1', '3.2.0-preview.1'],
    ['refs/heads/preview', '3.2.0', '3.2.0'],
    ['refs/heads/preview', '3.2.0-local.22', '3.2.0-local.22'],
    ['refs/heads/master', '3.2.0', '3.2.1'],
    ['refs/heads/master', '03.2.0', '03.2.0']
  ])('rejects invalid branch/version combination %s %s', (ref, version, requested) => {
    expect(() => getReleasePolicy(ref, version, requested)).toThrow()
  })
})
