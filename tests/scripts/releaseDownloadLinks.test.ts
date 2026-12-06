import { describe, expect, it } from 'vitest'
import { generateDownloadLinksMarkdown } from '../../scripts/version-utils.mjs'

describe('release download links', () => {
  it('links only this version’s existing CAI.Tools release assets', () => {
    const version = '3.2.0-preview.4'
    const installer = `CAI.Tools-${version}-win-x64-setup.exe`
    const zip = `CAI-${version}-win-x64.zip`
    const notes = generateDownloadLinksMarkdown(
      version,
      [
        installer,
        installer,
        zip,
        'CAI-3.2.0-preview.3-mac-x64.dmg',
        `ZTools-${version}-mac-arm64.dmg`,
        `${installer}.blockmap`
      ],
      false
    )

    expect(notes).toContain(`https://github.com/CAIxFish/CAI.Tools/releases/tag/v${version}`)
    expect(notes).toContain(
      `https://github.com/CAIxFish/CAI.Tools/releases/download/v${version}/${zip}`
    )
    expect(notes.match(/-setup\.exe\]/g)).toHaveLength(1)
    expect(notes).not.toMatch(/ZTools|\.dmg|\.blockmap/)
  })

  it('links to the releases listing for a local development build', () => {
    const version = '3.2.0-d1122.a1b2c3d'
    const notes = generateDownloadLinksMarkdown(
      version,
      [`CAI.Tools-${version}-win-x64-setup.exe`],
      true
    )

    expect(notes).toContain('https://github.com/CAIxFish/CAI.Tools/releases)')
    expect(notes).not.toMatch(/\/tag\/|\/download\//)
  })

  it('links to release assets using the independent package name', () => {
    const version = '3.2.0-preview.12'
    const installer = `cai-tools-${version}-win-x64-setup.exe`
    const zip = `cai-tools-${version}-win-x64.zip`
    const notes = generateDownloadLinksMarkdown(version, [installer, zip], false)

    expect(notes).toContain(`/releases/download/v${version}/${installer}`)
    expect(notes).toContain(`/releases/download/v${version}/${zip}`)
  })
})
