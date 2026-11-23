import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CancellationToken } from 'builder-util-runtime'
import type { PlatformUpdaterCallbacks } from '../../src/main/api/platformUpdater/types'

const updaterMocks = vi.hoisted(() => ({
  checkForUpdates: vi.fn(),
  downloadUpdate: vi.fn(),
  quitAndInstall: vi.fn(),
  setFeedURL: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn()
}))

vi.mock('electron', () => ({
  app: { isPackaged: true }
}))

vi.mock('electron-log', () => ({
  default: {}
}))

vi.mock('electron-updater', () => ({
  NsisUpdater: class {},
  autoUpdater: {
    currentVersion: { prerelease: [], version: '3.0.2' },
    downloadUpdate: updaterMocks.downloadUpdate,
    checkForUpdates: updaterMocks.checkForUpdates,
    quitAndInstall: updaterMocks.quitAndInstall,
    setFeedURL: updaterMocks.setFeedURL,
    on: updaterMocks.on,
    removeListener: updaterMocks.removeListener
  }
}))

import { ElectronUpdaterService } from '../../src/main/api/electronUpdater'

describe('ElectronUpdaterService cancellation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    updaterMocks.checkForUpdates.mockResolvedValue({
      updateInfo: { version: '3.1.0', releaseNotes: 'New version' }
    })
    updaterMocks.downloadUpdate.mockImplementation(
      (cancellationToken: CancellationToken) =>
        new Promise((_resolve, reject) => {
          cancellationToken.once('cancel', () => reject(new Error('cancelled')))
        })
    )
  })

  it('cancels an active download without installing and allows a new download', async () => {
    const callbacks: PlatformUpdaterCallbacks = {
      onDownloadStart: vi.fn(),
      onDownloadProgress: vi.fn(),
      onDownloadCancelled: vi.fn(),
      onDownloaded: vi.fn(),
      onDownloadFailed: vi.fn(),
      onBeforeInstall: vi.fn()
    }
    const service = new ElectronUpdaterService(callbacks)
    await service.checkForUpdates()

    // 启动下载后立即取消，验证安装流程不会继续执行。
    const firstDownload = service.downloadAndInstall()
    const cancelResult = await service.cancelUpdate()

    expect(cancelResult).toEqual({ success: true, cancelled: true })
    await expect(firstDownload).resolves.toEqual({ success: false, cancelled: true })
    expect(service.getDownloadStatus().status).toBe('available')
    expect(callbacks.onDownloadCancelled).toHaveBeenCalledOnce()
    expect(callbacks.onDownloadFailed).not.toHaveBeenCalled()
    expect(updaterMocks.quitAndInstall).not.toHaveBeenCalled()

    // 模拟底层下载进入无法中断的收尾阶段，完成后仍不得继续安装。
    let finishSecondDownload: (() => void) | null = null
    updaterMocks.downloadUpdate.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          finishSecondDownload = () => resolve(['/update'])
        })
    )
    const secondDownload = service.downloadUpdate(false)
    expect(updaterMocks.downloadUpdate).toHaveBeenCalledTimes(2)
    const secondCancellation = service.cancelUpdate()
    finishSecondDownload?.()

    await expect(secondCancellation).resolves.toEqual({ success: true, cancelled: true })
    await expect(secondDownload).resolves.toEqual({ success: false, cancelled: true })
    expect(callbacks.onDownloadCancelled).toHaveBeenCalledTimes(2)
    expect(updaterMocks.quitAndInstall).not.toHaveBeenCalled()
  })

  it('pins the public CAI.Tools stable channel and refuses a foreign feed' /**
   * 验证正式版使用自有 latest 通道，且调用方不能指定外部更新源。
   * @returns 来源约束断言完成后的 Promise。
   */, async () => {
    const { autoUpdater } = await import('electron-updater')
    const service = new ElectronUpdaterService({
      onDownloadStart: vi.fn(),
      onDownloadProgress: vi.fn(),
      onDownloadCancelled: vi.fn(),
      onDownloaded: vi.fn(),
      onDownloadFailed: vi.fn(),
      onBeforeInstall: vi.fn()
    })
    expect(updaterMocks.setFeedURL).toHaveBeenCalledWith({
      provider: 'github',
      owner: 'CAIxFish',
      repo: 'CAI.Tools',
      private: false
    })
    expect(autoUpdater.channel).toBe('latest')
    expect(autoUpdater.allowDowngrade).toBe(false)
    await expect(
      service.downloadAndInstall({
        version: '3.2.0-local.4',
        changelog: '',
        feedUrl: 'https://example.com/feed'
      })
    ).resolves.toMatchObject({ success: false })
    expect(updaterMocks.downloadUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['3.2.0-preview.1', 'preview', true],
    ['3.2.0-local.22', 'local', true],
    ['3.2.0', 'latest', false]
  ])(
    'uses the matching channel for installed version %s',
    /**
     * 验证运行时通道与发布策略一致，正式版不会自动订阅预览版。
     * @param version 当前安装版本。
     * @param channel 预期的更新元数据通道。
     * @param prerelease 是否允许读取预发布版本。
     * @returns 通道配置断言完成后的 Promise。
     */ async (version, channel, prerelease) => {
      const { autoUpdater } = await import('electron-updater')
      const originalVersion = autoUpdater.currentVersion.version
      Object.assign(autoUpdater.currentVersion, { version })
      let service: ElectronUpdaterService | undefined
      try {
        service = new ElectronUpdaterService({
          onDownloadStart: vi.fn(),
          onDownloadProgress: vi.fn(),
          onDownloadCancelled: vi.fn(),
          onDownloaded: vi.fn(),
          onDownloadFailed: vi.fn(),
          onBeforeInstall: vi.fn()
        })
        expect(autoUpdater.channel).toBe(channel)
        expect(autoUpdater.allowPrerelease).toBe(prerelease)
        expect(autoUpdater.allowDowngrade).toBe(false)
      } finally {
        service?.cleanup()
        Object.assign(autoUpdater.currentVersion, { version: originalVersion })
      }
    }
  )

  it('keeps the downloaded update and restores quit state when installation throws', async () => {
    const callbacks = {
      onDownloadStart: vi.fn(),
      onDownloadProgress: vi.fn(),
      onDownloadCancelled: vi.fn(),
      onDownloaded: vi.fn(),
      onDownloadFailed: vi.fn(),
      onBeforeInstall: vi.fn(),
      onInstallFailed: vi.fn()
    }
    const service = new ElectronUpdaterService(callbacks)
    await service.checkForUpdates()
    const downloaded = updaterMocks.on.mock.calls.find(
      ([event]) => event === 'update-downloaded'
    )![1]
    downloaded({ version: '3.2.0-local.4', releaseNotes: '' })
    updaterMocks.quitAndInstall.mockImplementationOnce(() => {
      throw new Error('permission denied')
    })
    expect(service.installDownloadedUpdate()).toMatchObject({
      success: false,
      error: 'permission denied'
    })
    expect(service.getDownloadStatus().hasDownloaded).toBe(true)
    expect(callbacks.onInstallFailed).toHaveBeenCalledOnce()
  })

  it('retries a failed download and installs only after the verified completion event', async () => {
    const callbacks = {
      onDownloadStart: vi.fn(),
      onDownloadProgress: vi.fn(),
      onDownloadCancelled: vi.fn(),
      onDownloaded: vi.fn(),
      onDownloadFailed: vi.fn(),
      onBeforeInstall: vi.fn()
    }
    const service = new ElectronUpdaterService(callbacks)
    await service.checkForUpdates()
    updaterMocks.downloadUpdate.mockRejectedValueOnce(new Error('SHA512 checksum mismatch'))
    await expect(service.downloadAndInstall()).resolves.toMatchObject({
      success: false,
      error: 'SHA512 checksum mismatch'
    })
    expect(updaterMocks.quitAndInstall).not.toHaveBeenCalled()
    updaterMocks.downloadUpdate.mockImplementationOnce(async () => {
      updaterMocks.on.mock.calls.find(([event]) => event === 'update-downloaded')![1]({
        version: '3.1.0'
      })
      return ['/fixture-setup.exe']
    })
    await expect(service.downloadAndInstall()).resolves.toEqual({ success: true })
    expect(updaterMocks.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true)
    expect(callbacks.onBeforeInstall).toHaveBeenCalledOnce()
  })

  it('merges concurrent checks and preserves a downloaded update during further checks', async () => {
    const callbacks = {
      onDownloadStart: vi.fn(),
      onDownloadProgress: vi.fn(),
      onDownloadCancelled: vi.fn(),
      onDownloaded: vi.fn(),
      onDownloadFailed: vi.fn(),
      onBeforeInstall: vi.fn()
    }
    const service = new ElectronUpdaterService(callbacks)
    await Promise.all([service.checkForUpdates(), service.checkForUpdates()])
    expect(updaterMocks.checkForUpdates).toHaveBeenCalledOnce()
    updaterMocks.on.mock.calls.find(([event]) => event === 'update-downloaded')![1]({
      version: '3.1.0'
    })
    await expect(service.checkForUpdates()).resolves.toMatchObject({
      status: 'downloaded',
      hasUpdate: true
    })
    expect(service.getDownloadStatus().hasDownloaded).toBe(true)
    expect(updaterMocks.checkForUpdates).toHaveBeenCalledOnce()
    service.cleanup()
    expect(updaterMocks.removeListener).toHaveBeenCalledTimes(6)
  })

  it('returns a network check failure without installing or offering an update', async () => {
    const service = new ElectronUpdaterService({
      onDownloadStart: vi.fn(),
      onDownloadProgress: vi.fn(),
      onDownloadCancelled: vi.fn(),
      onDownloaded: vi.fn(),
      onDownloadFailed: vi.fn(),
      onBeforeInstall: vi.fn()
    })
    updaterMocks.checkForUpdates.mockRejectedValueOnce(new Error('network unavailable'))
    await expect(service.checkForUpdates()).resolves.toMatchObject({
      success: false,
      hasUpdate: false,
      error: 'network unavailable'
    })
    expect(updaterMocks.quitAndInstall).not.toHaveBeenCalled()
  })
})
