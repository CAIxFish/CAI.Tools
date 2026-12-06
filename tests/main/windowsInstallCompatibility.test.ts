import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import path from 'path'
import os from 'os'
import yaml from 'yaml'
import { app } from 'electron'

vi.mock(
  'electron',
  /**
   * 隔离 Electron 应用版本与打包状态，不启动真实应用。
   * @returns 供安装资源读取测试使用的应用替身。
   */ () => ({ app: { isPackaged: true, getVersion: vi.fn() } })
)
import {
  getWindowsReleaseUrl,
  getWindowsInstallCompatibility,
  validateWindowsInstall,
  WINDOWS_APP_ID,
  WINDOWS_ELECTRON_VERSION,
  WINDOWS_UPDATER_TYPE,
  WINDOWS_INSTALL_INFO_FILE,
  WINDOWS_NSIS_INSTALL_MARKER_FILE,
  type WindowsInstallInfo
} from '../../src/main/api/windowsInstallCompatibility'

const validInstallInfo: WindowsInstallInfo = {
  schemaVersion: 1,
  appId: WINDOWS_APP_ID,
  electronVersion: WINDOWS_ELECTRON_VERSION,
  updater: WINDOWS_UPDATER_TYPE
}

describe('validateWindowsInstall', () => {
  it('builds a version-specific download page for stable and prerelease versions', () => {
    expect(getWindowsReleaseUrl()).toBe('https://github.com/CAIxFish/CAI.Tools/releases')
    expect(getWindowsReleaseUrl('3.0.0')).toBe(
      'https://github.com/CAIxFish/CAI.Tools/releases/tag/v3.0.0'
    )
    expect(getWindowsReleaseUrl('3.0.0-beta.8')).toBe(
      'https://github.com/CAIxFish/CAI.Tools/releases/tag/v3.0.0-beta.8'
    )
  })

  it('accepts a complete NSIS installation with the expected runtime', () => {
    expect(validateWindowsInstall(WINDOWS_ELECTRON_VERSION, validInstallInfo, true)).toMatchObject({
      compatible: true,
      migrationRequired: false,
      reasons: []
    })
  })

  it('requires migration for an ASAR-only upgrade without an install marker', () => {
    const result = validateWindowsInstall(WINDOWS_ELECTRON_VERSION, null, true)

    expect(result.migrationRequired).toBe(true)
    expect(result.reasons).toContain('缺少完整安装标记')
  })

  it('requires migration when the Electron runtime does not match', () => {
    const result = validateWindowsInstall('40.0.0', validInstallInfo, true)

    expect(result.migrationRequired).toBe(true)
    expect(result.reasons[0]).toContain('Electron 版本不匹配')
  })

  it('requires migration when app identity or updater configuration does not match', () => {
    const result = validateWindowsInstall(
      WINDOWS_ELECTRON_VERSION,
      { ...validInstallInfo, appId: 'legacy.ztools' },
      false
    )

    expect(result.migrationRequired).toBe(true)
    expect(result.reasons).toContain('应用标识不匹配')
    expect(result.reasons).toContain('缺少 electron-updater 配置')
  })

  it('allows a current portable package to check updates without NSIS installation', () => {
    const result = validateWindowsInstall(WINDOWS_ELECTRON_VERSION, validInstallInfo, true, false)

    expect(result).toMatchObject({ compatible: false, portable: true, migrationRequired: false })
    expect(result.reasons).toEqual([])
  })

  it('does not treat an invalid legacy package as a current portable package', () => {
    const result = validateWindowsInstall(WINDOWS_ELECTRON_VERSION, null, false, false)

    expect(result.portable).toBe(false)
    expect(result.migrationRequired).toBe(true)
    expect(result.reasons).toContain('当前不是 NSIS 完整安装版')
  })
})

describe('packaged Windows update configuration', /**
 * 使用临时安装资源验证完整包的更新通道识别，覆盖实际文件读取分支。
 * @returns 无返回值。
 */ () => {
  let resources: string
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  const originalElectron = Object.getOwnPropertyDescriptor(process.versions, 'electron')

  beforeEach(
    /**
     * 建立独立完整安装目录并模拟其 Electron 运行环境。
     * @returns 临时安装资源准备完成后的 Promise。
     */ async () => {
      resources = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-windows-install-config-'))
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true })
      Object.defineProperty(process.versions, 'electron', {
        value: WINDOWS_ELECTRON_VERSION,
        configurable: true
      })
      vi.mocked(app.getVersion).mockReturnValue('3.2.0-preview.1')
      await fs.writeFile(
        path.join(resources, WINDOWS_INSTALL_INFO_FILE),
        JSON.stringify(validInstallInfo)
      )
      await fs.writeFile(path.join(resources, WINDOWS_NSIS_INSTALL_MARKER_FILE), '')
    }
  )

  afterEach(
    /**
     * 恢复进程属性并清理本用例创建的临时安装目录。
     * @returns 临时资源清理完成后的 Promise。
     */ async () => {
      Object.defineProperty(process, 'platform', originalPlatform)
      if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources)
      else delete (process as { resourcesPath?: string }).resourcesPath
      if (originalElectron) Object.defineProperty(process.versions, 'electron', originalElectron)
      else delete (process.versions as { electron?: string }).electron
      await fs.rm(resources, { recursive: true, force: true })
    }
  )

  it.each([
    ['3.2.0-preview.1', 'preview'],
    ['3.2.0', 'latest'],
    ['3.2.0-local.22', 'local']
  ])(
    'accepts a complete %s installation using %s metadata',
    /**
     * 证明 preview、正式版和历史 local 完整安装不会被误判为需要重新安装。
     * @param version 当前安装版本。
     * @param channel 对应发布配置中的通道。
     * @returns 安装识别断言完成后的 Promise。
     */ async (version, channel) => {
      vi.mocked(app.getVersion).mockReturnValue(version)
      await fs.writeFile(
        path.join(resources, 'app-update.yml'),
        yaml.stringify({
          provider: 'github',
          owner: 'CAIxFish',
          repo: 'CAI.Tools',
          channel
        })
      )
      await expect(getWindowsInstallCompatibility()).resolves.toMatchObject({
        compatible: true,
        portable: false,
        migrationRequired: false,
        reasons: []
      })
    }
  )

  it.each([
    { channel: 'unknown' },
    { channel: 'latest' },
    { owner: 'someone-else' },
    { repo: 'another-app' },
    { provider: 'generic' },
    { token: 'fixture-not-a-secret' },
    { private: true }
  ])(
    'rejects a mismatched or unsafe update configuration %j',
    /**
     * 保留安装边界：不得因支持新通道而接收错误仓库、凭据或跨通道配置。
     * @param override 用于覆盖有效 preview 配置的无效字段。
     * @returns 拒绝断言完成后的 Promise。
     */ async (override) => {
      await fs.writeFile(
        path.join(resources, 'app-update.yml'),
        yaml.stringify({
          provider: 'github',
          owner: 'CAIxFish',
          repo: 'CAI.Tools',
          channel: 'preview',
          ...override
        })
      )
      const result = await getWindowsInstallCompatibility()
      expect(result.migrationRequired).toBe(true)
      expect(result.reasons).toContain('缺少 electron-updater 配置')
    }
  )
})
