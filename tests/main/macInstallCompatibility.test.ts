import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import path from 'path'
import os from 'os'
import yaml from 'yaml'
import { app } from 'electron'

vi.mock(
  'electron',
  /**
   * 隔离 macOS 应用身份，测试仅模拟安装资源而不运行原生程序。
   * @returns 打包应用替身。
   */ () => ({ app: { isPackaged: true, getVersion: vi.fn() } })
)
import {
  MAC_APP_ID,
  MAC_ELECTRON_VERSION,
  MAC_RELEASE_URL,
  MAC_UPDATER_TYPE,
  MAC_INSTALL_INFO_FILE,
  getMacInstallCompatibility,
  validateMacInstall,
  type MacInstallInfo
} from '../../src/main/api/macInstallCompatibility'

const validInstallInfo: MacInstallInfo = {
  schemaVersion: 1,
  appId: MAC_APP_ID,
  electronVersion: MAC_ELECTRON_VERSION,
  updater: MAC_UPDATER_TYPE
}

describe('validateMacInstall', () => {
  it('uses the GitHub latest Release page for complete-install migration', () => {
    expect(MAC_RELEASE_URL).toBe('https://github.com/CAIxFish/CAI.Tools/releases')
  })

  it('accepts a complete signed installation with update configuration', () => {
    expect(validateMacInstall(MAC_ELECTRON_VERSION, validInstallInfo, true)).toMatchObject({
      compatible: true,
      migrationRequired: false,
      reasons: []
    })
  })

  it('requires migration for a legacy ASAR installation without marker', () => {
    const result = validateMacInstall(MAC_ELECTRON_VERSION, null, true)

    expect(result.migrationRequired).toBe(true)
    expect(result.reasons).toContain('缺少 macOS 完整安装标记')
  })

  it('requires migration when runtime and complete package versions differ', () => {
    const result = validateMacInstall('40.0.0', validInstallInfo, true)

    expect(result.migrationRequired).toBe(true)
    expect(result.reasons[0]).toContain('Electron 版本不匹配')
  })

  it('requires migration for incompatible identity or updater configuration', () => {
    const result = validateMacInstall(
      MAC_ELECTRON_VERSION,
      { ...validInstallInfo, appId: 'legacy.ztools', updater: 'legacy-asar' },
      false
    )

    expect(result.reasons).toContain('应用标识不匹配')
    expect(result.reasons).toContain('更新方式不兼容')
    expect(result.reasons).toContain('缺少 electron-updater 配置')
  })

  it('requires migration while running directly from a disk image', () => {
    const result = validateMacInstall(MAC_ELECTRON_VERSION, validInstallInfo, true, true)

    expect(result.migrationRequired).toBe(true)
    expect(result.reasons).toContain('应用正在 macOS 磁盘映像中运行')
  })
})

describe('packaged macOS update configuration', /**
 * 使用模拟 macOS 进程与真实临时资源覆盖安装配置读取分支。
 * @returns 无返回值。
 */ () => {
  let resources: string
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
  const originalExecPath = Object.getOwnPropertyDescriptor(process, 'execPath')!
  const originalElectron = Object.getOwnPropertyDescriptor(process.versions, 'electron')

  beforeEach(
    /**
     * 准备独立安装标记，并模拟从 Applications 目录启动的 Electron。
     * @returns 安装资源准备完成后的 Promise。
     */ async () => {
      resources = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-mac-install-config-'))
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true })
      Object.defineProperty(process, 'execPath', {
        value: '/Applications/CAI.app/Contents/MacOS/CAI',
        configurable: true
      })
      Object.defineProperty(process.versions, 'electron', {
        value: MAC_ELECTRON_VERSION,
        configurable: true
      })
      vi.mocked(app.getVersion).mockReturnValue('3.2.0-preview.1')
      await fs.writeFile(
        path.join(resources, MAC_INSTALL_INFO_FILE),
        JSON.stringify(validInstallInfo)
      )
    }
  )

  afterEach(
    /**
     * 恢复真实进程属性并删除本用例建立的临时资源目录。
     * @returns 临时资源清理完成后的 Promise。
     */ async () => {
      Object.defineProperty(process, 'platform', originalPlatform)
      Object.defineProperty(process, 'execPath', originalExecPath)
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
     * 验证当前发布通道不会被误判为需要重新安装。
     * @param version 当前安装版本。
     * @param channel 预期更新通道。
     * @returns 资源识别断言完成后的 Promise。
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
      await expect(getMacInstallCompatibility()).resolves.toMatchObject({
        compatible: true,
        migrationRequired: false,
        reasons: []
      })
    }
  )

  it.each([
    { channel: 'unknown' },
    { channel: 'latest' },
    { owner: 'someone-else' },
    { token: 'fixture-not-a-secret' },
    { private: true }
  ])(
    'rejects a mismatched or unsafe update configuration %j',
    /**
     * 验证通道修复保留仓库身份和凭据检查。
     * @param override 覆盖有效 preview 配置的无效字段。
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
      const result = await getMacInstallCompatibility()
      expect(result.migrationRequired).toBe(true)
      expect(result.reasons).toContain('缺少 electron-updater 配置')
    }
  )
})
