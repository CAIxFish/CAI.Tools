import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  powerListeners: new Map<string, Set<() => void>>(),
  pluginInfo: vi.fn(),
  readClipboardText: vi.fn<() => string>(),
  withBlurHideSuppressed: vi.fn(async (fn: () => Promise<any>) => fn()),
  getAllWindows: vi.fn((): unknown[] => [])
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: mocks.getAllWindows },
  clipboard: { readText: mocks.readClipboardText },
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
 * @param id 视图 ID，用于区分不同候选会话。
 * @returns 包含发送者和发起 frame 的事件。
 */
function createAuthorizedEvent(topFrame = true, id = 1): IpcMainInvokeEvent {
  const mainFrame = { url: entryUrl }
  return {
    sender: Object.assign(new EventEmitter(), {
      id,
      mainFrame,
      isDestroyed: () => false,
      send: vi.fn(),
      focus: vi.fn()
    }),
    senderFrame: topFrame ? mainFrame : { url: entryUrl }
  } as unknown as IpcMainInvokeEvent
}

describe('passwordVault IPC authorization and lifecycle', () => {
  beforeEach(() => {
    cleanupPasswordVault()
    mocks.handlers.clear()
    mocks.powerListeners.clear()
    mocks.pluginInfo.mockReset()
    mocks.readClipboardText.mockReset()
    mocks.getAllWindows.mockReturnValue([])
    mocks.withBlurHideSuppressed.mockClear()
  })

  afterEach(() => {
    cleanupPasswordVault()
    vi.useRealTimers()
  })

  it('rejects unauthorized callers and allows only bundled password-vault top frame', async () => {
    const fakeService = {
      onLocked: vi.fn(() => () => {}),
      onViewHidden: vi.fn(() => () => {}),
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
      contentView: { children: [{ webContents: vaultEvent.sender, getVisible: () => true }] }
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

  it('isolates clipboard candidates by view and consumes them only once', async () => {
    vi.useFakeTimers()
    const locked = vi.fn<(listener: () => void) => () => void>(() => () => {})
    const hidden = vi.fn<(listener: (id: number) => void) => () => void>(() => () => {})
    const isUnlocked = vi.fn(() => false)
    const service = { onLocked: locked, onViewHidden: hidden, isUnlocked, cleanup: vi.fn() }
    registerPasswordVaultIPC(
      { getPluginInfoByWebContents: mocks.pluginInfo },
      service as unknown as PasswordVaultService
    )
    const handler = mocks.handlers.get('password-vault:invoke')!
    const first = createAuthorizedEvent()
    const second = createAuthorizedEvent(true, 2)
    const isVisible = vi.fn(() => false)
    const getVisible = vi.fn(() => false)
    const host = {
      id: 1,
      isVisible,
      isMinimized: () => false,
      contentView: {
        children: [
          { webContents: first.sender, getVisible },
          { webContents: second.sender, getVisible: () => true }
        ]
      }
    }
    const clipboard = [
      'postgresql://dbuser:fixture-first@dev.example:5432/dev?sslpassword=unused-secret',
      'redis://:fixture-second@cache.example:6379/2'
    ].join('\n')
    mocks.readClipboardText.mockReturnValue(clipboard)
    mocks.getAllWindows.mockReturnValue([host])

    // 未授权、窗口隐藏、视图隐藏、密码箱锁定四种情形都不得读取剪贴板。
    expect(await handler(first, 'parseClipboard')).toMatchObject({ success: false })
    mocks.pluginInfo.mockReturnValue({
      isBundledInternal: true,
      name: 'password-vault',
      path: pluginPath
    })
    expect(await handler(first, 'parseClipboard')).toMatchObject({ code: 'VAULT_VIEW_HIDDEN' })
    isVisible.mockReturnValue(true)
    expect(await handler(first, 'parseClipboard')).toMatchObject({ code: 'VAULT_VIEW_HIDDEN' })
    getVisible.mockReturnValue(true)
    expect(await handler(first, 'parseClipboard')).toMatchObject({ code: 'VAULT_LOCKED' })
    expect(mocks.readClipboardText).not.toHaveBeenCalled()

    // 未选候选只返回定位摘要，选中后才发送本条密码。
    isUnlocked.mockReturnValue(true)
    const staged = await handler(first, 'parseClipboard')
    expect(staged).toMatchObject({
      success: true,
      candidates: [{ url: 'dev.example:5432/dev' }, { url: 'cache.example:6379/2' }]
    })
    expect(JSON.stringify(staged)).not.toMatch(/dbuser|fixture-first|fixture-second|unused-secret/)
    expect(mocks.readClipboardText).toHaveBeenCalledOnce()
    const selection = { requestId: staged.requestId, index: 0 }
    expect(await handler(second, 'selectClipboardCandidate', selection)).toMatchObject({
      success: false
    })
    expect(await handler(first, 'selectClipboardCandidate', selection)).toMatchObject({
      success: true,
      draft: { url: 'dev.example:5432/dev', username: 'dbuser', password: 'fixture-first' }
    })
    expect(await handler(first, 'selectClipboardCandidate', selection)).toMatchObject({
      success: false
    })

    // 同一个 WebContents 分离到另一窗口后也不能带走原窗口的候选。
    const beforeDetach = await handler(first, 'parseClipboard')
    mocks.getAllWindows.mockReturnValue([{ ...host, id: 2 }])
    expect(
      await handler(first, 'selectClipboardCandidate', {
        requestId: beforeDetach.requestId,
        index: 0
      })
    ).toMatchObject({ success: false })
    mocks.getAllWindows.mockReturnValue([host])

    // 取消、隐藏、导航、锁定和超时均撤销已经发布的候选标识。
    const invalidations = [
      (requestId: string) => handler(first, 'cancelClipboardCandidates', { requestId }),
      () => hidden.mock.calls[0][0](first.sender.id),
      () => first.sender.emit('did-start-navigation'),
      () => locked.mock.calls[0][0](),
      () => vi.advanceTimersByTime(60_000)
    ]
    for (const invalidate of invalidations) {
      const { requestId } = await handler(first, 'parseClipboard')
      expect(requestId).toBeTypeOf('string')
      await invalidate(requestId)
      expect(
        await handler(first, 'selectClipboardCandidate', { requestId, index: 0 })
      ).toMatchObject({ success: false })
    }
    expect(first.sender.send).toHaveBeenCalledWith('password-vault:paste-hidden')
    expect(second.sender.send).not.toHaveBeenCalledWith('password-vault:paste-hidden')
  })
})
