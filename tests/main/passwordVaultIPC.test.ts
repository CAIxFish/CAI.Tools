import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  powerListeners: new Map<string, Set<() => void>>(),
  pluginInfo: vi.fn(),
  withBlurHideSuppressed: vi.fn(async (fn: () => Promise<any>) => fn()),
  getAllWindows: vi.fn((): unknown[] => [])
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: mocks.getAllWindows },
  app: {
    on: vi.fn(),
    once: vi.fn()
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

vi.mock('../../src/main/api/shared/database', () => ({
  default: {
    dbGet: vi.fn(),
    dbPut: vi.fn(),
    dbRemove: vi.fn()
  }
}))

vi.mock('../../src/main/managers/pluginManager', () => ({
  default: {}
}))

vi.mock('../../src/main/core/internalPlugins', () => ({
  getInternalPluginPath: () => '/app/internal-plugins/password-vault'
}))

vi.mock('../../src/main/core/runtimeMode', () => ({
  isDevelopmentRuntime: () => true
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

import {
  cleanupPasswordVault,
  registerPasswordVaultIPC
} from '../../src/main/core/passwordVault/ipc'
import { PasswordVaultService } from '../../src/main/core/passwordVault/service'

const pluginPath = path.join('/app/internal-plugins/password-vault', 'public')
const entryUrl = pathToFileURL(path.join(pluginPath, 'index.html')).href

/**
 * 构建来自密码箱入口页面的 IPC 事件替身。
 * @param topFrame 是否由主 frame 发起调用。
 * @returns 包含发送者和发起 frame 的事件。
 */
function createAuthorizedEvent(topFrame = true): IpcMainInvokeEvent {
  const mainFrame = { url: entryUrl }
  return {
    sender: {
      mainFrame,
      isDestroyed: () => false,
      once: vi.fn(),
      send: vi.fn(),
      focus: vi.fn()
    },
    senderFrame: topFrame ? mainFrame : { url: entryUrl }
  } as unknown as IpcMainInvokeEvent
}

describe('passwordVault IPC authorization and lifecycle', () => {
  beforeEach(() => {
    cleanupPasswordVault()
    mocks.handlers.clear()
    mocks.powerListeners.clear()
    mocks.pluginInfo.mockReset()
    mocks.getAllWindows.mockReturnValue([])
    mocks.withBlurHideSuppressed.mockClear()
  })

  it('rejects unauthorized callers and allows only bundled password-vault top frame', async () => {
    const fakeService = {
      onLocked: vi.fn(() => () => {}),
      getStatus: vi.fn(async () => ({ initialized: false, unlocked: false })),
      unlockWithWindowsAuth: vi.fn(async () => ({
        status: { initialized: true, unlocked: true },
        method: 'windows-hello'
      })),
      lockSession: vi.fn(),
      cleanup: vi.fn()
    } as unknown as PasswordVaultService

    registerPasswordVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, fakeService)
    const handler = mocks.handlers.get('password-vault:invoke')
    expect(handler).toBeTypeOf('function')

    // 未识别的渲染进程（如恶意网页或未登记窗口）必须被拒绝。
    mocks.pluginInfo.mockReturnValueOnce(null)
    const deniedNull = await handler!(createAuthorizedEvent(), 'status', {})
    expect(deniedNull).toEqual({ success: false, reason: '此页面无权访问密码箱' })

    // 其他内置插件也不能越权调用密码箱通道。
    mocks.pluginInfo.mockReturnValueOnce({
      isBundledInternal: true,
      name: 'clipboard-history',
      path: pluginPath
    })
    const deniedOtherPlugin = await handler!(createAuthorizedEvent(), 'status', {})
    expect(deniedOtherPlugin).toEqual({ success: false, reason: '此页面无权访问密码箱' })

    // 密码箱子框架（iframe）调用也必须拒绝。
    const subframeEvent = createAuthorizedEvent(false)
    mocks.pluginInfo.mockReturnValueOnce({
      isBundledInternal: true,
      name: 'password-vault',
      path: pluginPath
    })
    const deniedSubframe = await handler!(subframeEvent, 'status', {})
    expect(deniedSubframe).toEqual({ success: false, reason: '此页面无权访问密码箱' })

    // 仅密码箱主框架允许访问，且 Windows 解锁时抑制失焦隐藏主窗口。
    mocks.pluginInfo.mockReturnValue({
      isBundledInternal: true,
      name: 'password-vault',
      path: pluginPath
    })
    const allowedStatus = await handler!(createAuthorizedEvent(), 'status', {})
    expect(allowedStatus).toEqual({
      success: true,
      status: { initialized: false, unlocked: false }
    })

    const vaultEvent = createAuthorizedEvent()
    const owner = {
      isVisible: () => true,
      isMinimized: () => false,
      isDestroyed: () => false,
      focus: vi.fn(),
      contentView: { children: [{ webContents: vaultEvent.sender }] }
    }
    const hiddenUnlock = await handler!(vaultEvent, 'unlockWindows', {})
    expect(hiddenUnlock).toMatchObject({ success: false, code: 'VAULT_VIEW_HIDDEN' })
    expect(fakeService.unlockWithWindowsAuth).not.toHaveBeenCalled()
    mocks.getAllWindows.mockReturnValue([owner])
    const winUnlock = await handler!(vaultEvent, 'unlockWindows', {})
    expect(winUnlock.success).toBe(true)
    expect(mocks.withBlurHideSuppressed).toHaveBeenCalledTimes(1)
    expect(owner.focus).toHaveBeenCalledOnce()

    // 系统锁屏事件到达时应触发密码箱锁定。
    const lockListeners = mocks.powerListeners.get('lock-screen')
    expect(lockListeners?.size).toBe(1)
    for (const listener of lockListeners!) {
      listener()
    }
    expect(fakeService.lockSession).toHaveBeenCalledTimes(1)
  })
})
