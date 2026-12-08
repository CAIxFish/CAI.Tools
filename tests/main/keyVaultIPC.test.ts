import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  powerListeners: new Map<string, Set<() => void>>(),
  pluginInfo: vi.fn(),
  withBlurHideSuppressed: vi.fn(async (fn: () => Promise<any>) => fn()),
  getAllWindows: vi.fn((): unknown[] => []),
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  isDevRuntime: true
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: mocks.getAllWindows },
  dialog: {
    showOpenDialog: mocks.showOpenDialog,
    showSaveDialog: mocks.showSaveDialog
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => Promise<any>) =>
      mocks.handlers.set(channel, handler),
    removeHandler: (channel: string) => mocks.handlers.delete(channel)
  },
  powerMonitor: {
    on: (event: string, listener: () => void) => {
      if (!mocks.powerListeners.has(event)) mocks.powerListeners.set(event, new Set())
      mocks.powerListeners.get(event)!.add(listener)
    },
    off: (event: string, listener: () => void) => {
      mocks.powerListeners.get(event)?.delete(listener)
    }
  }
}))

vi.mock('../../src/main/managers/pluginManager', () => ({ default: {} }))
vi.mock('../../src/main/core/internalPlugins', () => ({
  getInternalPluginPath: () => '/app/internal-plugins/key-vault'
}))
vi.mock('../../src/main/core/runtimeMode', () => ({
  isDevelopmentRuntime: () => mocks.isDevRuntime
}))
vi.mock('../../src/main/managers/clipboardManager', () => ({
  default: {
    writeSensitiveText: vi.fn(() => true),
    clearTextIfSha256Matches: vi.fn(() => true)
  }
}))
vi.mock('../../src/main/managers/windowManager', () => ({
  default: {
    withBlurHideSuppressed: mocks.withBlurHideSuppressed
  }
}))

import { cleanupKeyVault, registerKeyVaultIPC } from '../../src/main/core/keyVault/ipc'
import type { KeyVaultService } from '../../src/main/core/keyVault/service'

const devPluginPath = path.join('/app/internal-plugins/key-vault', 'public')
const devEntryUrl = pathToFileURL(path.join(devPluginPath, 'index.html')).href
const prodPluginPath = path.join('/app/internal-plugins/key-vault', '')
const prodEntryUrl = pathToFileURL(path.join(prodPluginPath, 'index.html')).href

/**
 * 构建来自 key-vault 插件页面的 IPC 调用事件替身。
 * @param topFrame 是否来自顶层主 frame。
 * @param url 顶层页面入口 URL。
 * @returns 模拟的 IpcMainInvokeEvent。
 */
function createEvent(topFrame = true, url = devEntryUrl): IpcMainInvokeEvent {
  const mainFrame = { url }
  return {
    sender: Object.assign(new EventEmitter(), {
      id: 101,
      mainFrame,
      isDestroyed: () => false,
      send: vi.fn()
    }),
    senderFrame: topFrame ? mainFrame : { url }
  } as unknown as IpcMainInvokeEvent
}

/**
 * 构建承载 key-vault 插件视图的可见宿主 BrowserWindow 替身。
 * @param sender 插件视图的 WebContents 实例。
 * @returns 带 setContentProtection spy 的模拟 BrowserWindow 对象。
 */
function createVisibleOwnerWindow(sender: unknown): {
  isVisible: () => boolean
  isMinimized: () => boolean
  isDestroyed: () => boolean
  setContentProtection: ReturnType<typeof vi.fn>
  once: ReturnType<typeof vi.fn>
  contentView: { children: Array<{ webContents: unknown; getVisible: () => boolean }> }
} {
  return {
    isVisible: () => true,
    isMinimized: () => false,
    isDestroyed: () => false,
    setContentProtection: vi.fn(),
    once: vi.fn(),
    contentView: {
      children: [
        {
          webContents: sender,
          getVisible: () => true
        }
      ]
    }
  }
}

describe('keyVault IPC authorization and powerMonitor lock broadcast', () => {
  let savedZtoolsE2e: string | undefined

  beforeEach(() => {
    savedZtoolsE2e = process.env.ZTOOLS_E2E
    mocks.isDevRuntime = true
    cleanupKeyVault()
    mocks.handlers.clear()
    mocks.powerListeners.clear()
    mocks.pluginInfo.mockReset()
    mocks.getAllWindows.mockReturnValue([])
    mocks.showOpenDialog.mockReset()
    mocks.showSaveDialog.mockReset()
  })

  afterEach(() => {
    if (savedZtoolsE2e === undefined) {
      delete process.env.ZTOOLS_E2E
    } else {
      process.env.ZTOOLS_E2E = savedZtoolsE2e
    }
    mocks.isDevRuntime = true
    cleanupKeyVault()
  })

  it('rejects unauthorized callers and broadcasts lock notifications on lock-screen/suspend', async () => {
    let lockedCb: (() => void) | null = null
    const fakeService = {
      onLocked: vi.fn((cb: () => void) => {
        lockedCb = cb
        return () => {}
      }),
      getStatus: vi.fn(() => ({ hasActiveFile: false, unlocked: false })),
      lockSession: vi.fn(() => lockedCb?.()),
      handlePluginHidden: vi.fn(),
      cleanup: vi.fn()
    } as unknown as KeyVaultService

    registerKeyVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, fakeService)
    const handler = mocks.handlers.get('key-vault:invoke')!
    expect(handler).toBeTypeOf('function')

    // 未授权进程拒绝访问
    mocks.pluginInfo.mockReturnValueOnce(null)
    expect(await handler(createEvent(), 'status', {})).toEqual({
      success: false,
      reason: '此页面无权访问密钥保险箱'
    })

    // 其他内置插件拒绝访问
    mocks.pluginInfo.mockReturnValueOnce({
      isBundledInternal: true,
      name: 'password-vault',
      path: devPluginPath
    })
    expect(await handler(createEvent(), 'status', {})).toEqual({
      success: false,
      reason: '此页面无权访问密钥保险箱'
    })

    // 子 frame 拒绝访问
    mocks.pluginInfo.mockReturnValueOnce({
      isBundledInternal: true,
      name: 'key-vault',
      path: devPluginPath
    })
    expect(await handler(createEvent(false), 'status', {})).toEqual({
      success: false,
      reason: '此页面无权访问密钥保险箱'
    })

    // 合法顶层 key-vault 视图放行并触发锁屏广播
    const validEvent = createEvent(true)
    mocks.pluginInfo.mockReturnValueOnce({
      isBundledInternal: true,
      name: 'key-vault',
      path: devPluginPath
    })
    const ok = await handler(validEvent, 'status', {})
    expect(ok).toEqual({ success: true, status: { hasActiveFile: false, unlocked: false } })

    const lockListeners = Array.from(mocks.powerListeners.get('lock-screen') || [])
    expect(lockListeners.length).toBeGreaterThan(0)
    lockListeners[0]()
    expect(fakeService.lockSession).toHaveBeenCalledTimes(1)
    expect(
      (validEvent.sender as unknown as { send: ReturnType<typeof vi.fn> }).send
    ).toHaveBeenCalledWith('key-vault:locked')
  })

  it('locks session on devtools-opened in production mode (!isDevelopmentRuntime())', async () => {
    mocks.isDevRuntime = false
    let lockedCb: (() => void) | null = null
    const fakeService = {
      onLocked: vi.fn((cb: () => void) => {
        lockedCb = cb
        return () => {}
      }),
      getStatus: vi.fn(() => ({ hasActiveFile: true, unlocked: true })),
      lockSession: vi.fn(() => lockedCb?.()),
      handlePluginHidden: vi.fn(),
      cleanup: vi.fn()
    } as unknown as KeyVaultService

    registerKeyVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, fakeService)
    const handler = mocks.handlers.get('key-vault:invoke')!
    const prodEvent = createEvent(true, prodEntryUrl)
    mocks.pluginInfo.mockReturnValue({
      isBundledInternal: true,
      name: 'key-vault',
      path: prodPluginPath
    })

    const res = await handler(prodEvent, 'status', {})
    expect(res).toEqual({ success: true, status: { hasActiveFile: true, unlocked: true } })

    // 生产环境下打开 DevTools 必须立即锁定并向视图广播锁定事件
    ;(prodEvent.sender as unknown as EventEmitter).emit('devtools-opened')
    expect(fakeService.lockSession).toHaveBeenCalledTimes(1)
    expect(
      (prodEvent.sender as unknown as { send: ReturnType<typeof vi.fn> }).send
    ).toHaveBeenCalledWith('key-vault:locked')
  })

  it('enables setContentProtection(true) on unlock and disables it on lock/cleanup when ZTOOLS_E2E !== 1', async () => {
    delete process.env.ZTOOLS_E2E

    let lockedCb: (() => void) | null = null
    const fakeService = {
      onLocked: vi.fn((cb: () => void) => {
        lockedCb = cb
        return () => {}
      }),
      getStatus: vi.fn(() => ({ hasActiveFile: true, unlocked: false })),
      unlockWithPassword: vi.fn(async () => ({ hasActiveFile: true, unlocked: true })),
      lock: vi.fn(() => ({ hasActiveFile: true, unlocked: false })),
      lockSession: vi.fn(() => lockedCb?.()),
      handlePluginHidden: vi.fn(),
      cleanup: vi.fn()
    } as unknown as KeyVaultService

    registerKeyVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, fakeService)
    const handler = mocks.handlers.get('key-vault:invoke')!
    const validEvent = createEvent(true, devEntryUrl)
    const ownerWindow = createVisibleOwnerWindow(validEvent.sender)
    mocks.getAllWindows.mockReturnValue([ownerWindow])
    mocks.pluginInfo.mockReturnValue({
      isBundledInternal: true,
      name: 'key-vault',
      path: devPluginPath
    })

    const unlockRes = await handler(validEvent, 'unlockPassword', {
      masterPassword: 'StrongPassword#123'
    })
    expect(unlockRes).toEqual({ success: true, status: { hasActiveFile: true, unlocked: true } })
    expect(ownerWindow.setContentProtection).toHaveBeenCalledWith(true)

    const lockRes = await handler(validEvent, 'lock', {})
    expect(lockRes).toEqual({ success: true, status: { hasActiveFile: true, unlocked: false } })
    expect(ownerWindow.setContentProtection).toHaveBeenLastCalledWith(false)

    // 再次解锁后由 cleanupKeyVault() 清理时也必须撤销防截屏保护
    await handler(validEvent, 'unlockPassword', { masterPassword: 'StrongPassword#123' })
    expect(ownerWindow.setContentProtection).toHaveBeenLastCalledWith(true)
    cleanupKeyVault()
    expect(ownerWindow.setContentProtection).toHaveBeenLastCalledWith(false)
  })

  it('rejects oversized (> 16 MiB) files in readImportJsonFile', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cai-kv-ipc-'))
    const oversizedPath = path.join(tempDir, 'oversized.json')
    try {
      // 构造 16 MiB + 1 字节文件验证体积边界拒绝
      const fd = fs.openSync(oversizedPath, 'w')
      try {
        fs.ftruncateSync(fd, 16 * 1024 * 1024 + 1)
      } finally {
        fs.closeSync(fd)
      }

      const fakeService = {
        onLocked: vi.fn(() => () => {}),
        getStatus: vi.fn(() => ({ hasActiveFile: true, unlocked: true })),
        lockSession: vi.fn(),
        handlePluginHidden: vi.fn(),
        cleanup: vi.fn()
      } as unknown as KeyVaultService

      registerKeyVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, fakeService)
      const handler = mocks.handlers.get('key-vault:invoke')!
      const validEvent = createEvent(true, devEntryUrl)
      const ownerWindow = createVisibleOwnerWindow(validEvent.sender)
      mocks.getAllWindows.mockReturnValue([ownerWindow])
      mocks.pluginInfo.mockReturnValue({
        isBundledInternal: true,
        name: 'key-vault',
        path: devPluginPath
      })
      mocks.showOpenDialog.mockResolvedValue({
        canceled: false,
        filePaths: [oversizedPath]
      })

      const res = await handler(validEvent, 'readImportJsonFile', {})
      expect(res).toMatchObject({
        success: false,
        code: 'INVALID_IMPORT_JSON'
      })
      expect((res as { reason?: string }).reason).toContain('16 MiB')
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
