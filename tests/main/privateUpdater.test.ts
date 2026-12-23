import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type IPCHandler = (...args: any[]) => unknown

const mocks = vi.hoisted(
  /**
   * 建立私有分发的更新器依赖替身，记录每个潜在联网与安装入口。
   * @returns IPC 注册表与依赖调用记录。
   */
  () => ({
    handlers: new Map<string, IPCHandler>(),
    listeners: new Map<string, IPCHandler>(),
    createPlatformUpdater: vi.fn(),
    initialize: vi.fn(),
    checkForUpdates: vi.fn(),
    startUpdate: vi.fn(),
    installDownloadedUpdate: vi.fn(),
    openExternal: vi.fn(),
    createWindow: vi.fn(),
    send: vi.fn(),
    dbGet: vi.fn()
  })
)

vi.mock('../../src/shared/updateSource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/shared/updateSource')>()),
  GITHUB_RELEASES_PRIVATE: true
}))

vi.mock(
  'electron',
  /**
   * 替代 Electron，确保测试不触碰真实窗口或系统浏览器。
   * @returns Electron 的隔离测试接口。
   */
  () => ({
    app: { isPackaged: true, getVersion: vi.fn().mockReturnValue('3.2.0-local.22') },
    BrowserWindow: mocks.createWindow,
    dialog: { showMessageBox: vi.fn() },
    screen: { getPrimaryDisplay: vi.fn() },
    shell: { openExternal: mocks.openExternal },
    ipcMain: {
      handle: vi.fn(
        /**
         * 保存异步 IPC 入口供测试实际调用。
         * @param channel IPC 通道。
         * @param handler 通道处理函数。
         * @returns 已保存的注册表。
         */
        (channel: string, handler: IPCHandler) => mocks.handlers.set(channel, handler)
      ),
      on: vi.fn(
        /**
         * 保存单向 IPC 入口供测试实际调用。
         * @param channel IPC 通道。
         * @param handler 通道处理函数。
         * @returns 已保存的注册表。
         */
        (channel: string, handler: IPCHandler) => mocks.listeners.set(channel, handler)
      )
    }
  })
)

vi.mock(
  '@electron-toolkit/utils',
  /**
   * 使用打包环境，防止开发模式掩盖自动联网行为。
   * @returns 工具环境标志。
   */
  () => ({ is: { dev: false } })
)
vi.mock(
  '@platform-updater',
  /**
   * 记录平台更新器是否被创建。
   * @returns 平台更新器工厂替身。
   */
  () => ({ default: mocks.createPlatformUpdater })
)
vi.mock(
  '../../src/main/api/shared/database.js',
  /**
   * 使用独立的旧偏好数据，避免读取真实 LMDB。
   * @returns 数据库读取替身。
   */
  () => ({ default: { dbGet: mocks.dbGet } })
)
vi.mock(
  '../../src/main/managers/windowManager',
  /**
   * 阻止导入真实窗口管理器。
   * @returns 退出状态接口替身。
   */
  () => ({ default: { setQuitting: vi.fn() } })
)
vi.mock(
  '../../src/main/utils/windowUtils.js',
  /**
   * 隔离原生窗口材质操作。
   * @returns 材质接口替身。
   */
  () => ({ applyWindowMaterial: vi.fn(), getDefaultWindowMaterial: vi.fn() })
)

import { UpdaterAPI } from '../../src/main/api/updater'
import {
  GITHUB_RELEASES_PRIVATE,
  GITHUB_RELEASES_URL,
  PRIVATE_RELEASE_UPDATE_MESSAGE
} from '../../src/shared/updateSource'

/**
 * 通过已注册的实际 IPC handler 执行更新请求。
 * @param channel 更新通道名。
 * @param args 该通道接受的参数。
 * @returns handler 的同步或异步返回值。
 */
function invoke(channel: string, ...args: unknown[]): unknown {
  const handler = mocks.handlers.get(channel)
  expect(handler).toBeTypeOf('function')
  return handler!({}, ...args)
}

describe('private release updater policy' /**
 * 验证真实私有策略不会被旧设置、IPC 或残留下载状态绕过。
 * @returns 无返回值。
 */, () => {
  let updater: UpdaterAPI

  beforeEach(
    /**
     * 在打包环境中恢复带旧自动检查偏好的隔离实例。
     * @returns 无返回值。
     */
    () => {
      vi.clearAllMocks()
      vi.useFakeTimers()
      vi.stubEnv('ZTOOLS_E2E', '0')
      mocks.handlers.clear()
      mocks.listeners.clear()
      mocks.dbGet.mockReturnValue({ autoCheckUpdate: true, previewUpdateChannel: true })
      mocks.createPlatformUpdater.mockReturnValue({
        initialize: mocks.initialize,
        checkForUpdates: mocks.checkForUpdates,
        startUpdate: mocks.startUpdate,
        installDownloadedUpdate: mocks.installDownloadedUpdate
      })
      updater = new UpdaterAPI()
      updater.init({ webContents: { send: mocks.send } } as any)
    }
  )

  afterEach(
    /**
     * 释放测试实例与假定时器，恢复环境变量。
     * @returns 无返回值。
     */
    () => {
      updater.cleanup()
      vi.useRealTimers()
      vi.unstubAllEnvs()
    }
  )

  it('does not initialize a platform updater or honor an old automatic-check preference' /**
   * 证明打包启动和再次启用自动检查都不会启动更新任务。
   * @returns 所有计时边界检查完成后的 Promise。
   */, async () => {
    expect(GITHUB_RELEASES_PRIVATE).toBe(true)
    updater.setAutoCheck(true)
    updater.setPreviewChannel(true)
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect(mocks.send).toHaveBeenCalledWith('auto-check-update-changed', false)
    expect(mocks.send).toHaveBeenLastCalledWith('preview-update-channel-changed', false)
    expect(vi.getTimerCount()).toBe(0)
    expect(mocks.createPlatformUpdater).not.toHaveBeenCalled()
    expect(mocks.initialize).not.toHaveBeenCalled()
    expect(mocks.checkForUpdates).not.toHaveBeenCalled()
  })

  it('returns the signed-in browser download instructions instead of querying the private feed' /**
   * 通过真实检查 IPC 验证降级状态和固定发布页，不自动打开浏览器。
   * @returns 手动检查验证完成后的 Promise。
   */, async () => {
    await expect(invoke('updater:check-update')).resolves.toEqual({
      success: false,
      status: 'manual-download-required',
      hasUpdate: false,
      currentVersion: '3.2.0-local.22',
      releaseUrl: GITHUB_RELEASES_URL,
      error: PRIVATE_RELEASE_UPDATE_MESSAGE
    })
    expect(mocks.checkForUpdates).not.toHaveBeenCalled()
    expect(mocks.openExternal).not.toHaveBeenCalled()
  })

  it('blocks download, installation and stale update-window entries before consulting old state' /**
   * 即使存在旧下载来源，所有恢复、下载和安装入口也必须被策略拒绝。
   * @returns 入口检查完成后的 Promise。
   */, async () => {
    const staleInfo = {
      version: '3.2.0-local.99',
      changelog: 'stale update',
      sources: [{ id: 1, isDirect: true, downloadUrl: 'https://example.com/stale.exe' }]
    }
    // 注入旧会话状态，防止只测空状态而遗漏恢复路径。
    ;(updater as any).availableUpdateInfo = staleInfo
    ;(updater as any).downloadedUpdateInfo = staleInfo
    const rejection = { success: false, error: PRIVATE_RELEASE_UPDATE_MESSAGE }
    await expect(invoke('updater:start-update', 1)).resolves.toEqual(rejection)
    await expect(invoke('updater:install-downloaded-update')).resolves.toEqual(rejection)
    await expect(invoke('updater:open-download-source', 1)).resolves.toEqual(rejection)
    expect(invoke('updater:show-update-window')).toEqual(rejection)
    mocks.listeners.get('updater:quit-and-install')?.()
    await Promise.resolve()
    expect(mocks.startUpdate).not.toHaveBeenCalled()
    expect(mocks.installDownloadedUpdate).not.toHaveBeenCalled()
    expect(mocks.openExternal).not.toHaveBeenCalled()
    expect(mocks.createWindow).not.toHaveBeenCalled()
  })

  it('keeps status inspection and cancellation local without a platform updater' /**
   * 验证无更新器时状态仍可读取，取消请求也不启动平台更新器。
   * @returns 本地状态验证完成后的 Promise。
   */, async () => {
    expect(invoke('updater:get-download-status')).toEqual({
      hasDownloaded: false,
      hasUpdate: false,
      version: undefined,
      changelog: undefined,
      status: 'idle'
    })
    await expect(invoke('updater:cancel-update')).resolves.toEqual({
      success: false,
      error: PRIVATE_RELEASE_UPDATE_MESSAGE
    })
    expect(mocks.createPlatformUpdater).not.toHaveBeenCalled()
  })
})
