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
  getMainWindow: vi.fn((): unknown => null),
  getAllWindows: vi.fn((): unknown[] => []),
  isDevRuntime: true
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
    withBlurHideSuppressed: mocks.withBlurHideSuppressed,
    getMainWindow: mocks.getMainWindow
  }
}))

import {
  cleanupPasswordVault,
  registerPasswordVaultIPC
} from '../../src/main/core/passwordVault/ipc'
import { PasswordVaultService } from '../../src/main/core/passwordVault/service'
import { PasswordVaultError } from '../../src/main/core/passwordVault/types'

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
    mocks.isDevRuntime = true
    mocks.readClipboardText.mockReset()
    mocks.getAllWindows.mockReturnValue([])
    mocks.getMainWindow.mockReturnValue(null)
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
    const service = {
      onLocked: locked,
      onViewHidden: hidden,
      isUnlocked,
      preparePastedPasswordUpdate: vi.fn<PasswordVaultService['preparePastedPasswordUpdate']>(
        () => null
      ),
      cleanup: vi.fn()
    }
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

    // 换密确认沿用候选的窗口、视图及有效期约束，并只能消费一次。
    const commit = vi.fn()
    service.preparePastedPasswordUpdate.mockReturnValue({
      targets: [{ id: 'existing', title: '订单缓存', environment: 'prod', passwordChanged: true }],
      commit
    })
    mocks.readClipboardText.mockReturnValue('redis://:rotation-fixture@cache.example:6379/2')
    const proposal = await handler(first, 'parseClipboard')
    expect(proposal.rotation.targets).toMatchObject([{ id: 'existing', passwordChanged: true }])
    expect(JSON.stringify(proposal)).not.toContain('rotation-fixture')
    const confirmation = { requestId: proposal.requestId, id: 'existing' }
    expect(await handler(second, 'updateClipboardPassword', confirmation)).toMatchObject({
      success: false
    })
    mocks.getAllWindows.mockReturnValue([{ ...host, id: 2 }])
    expect(await handler(first, 'updateClipboardPassword', confirmation)).toMatchObject({
      success: false
    })
    expect(commit).not.toHaveBeenCalled()
    mocks.getAllWindows.mockReturnValue([host])
    expect(await handler(first, 'updateClipboardPassword', confirmation)).toMatchObject({
      success: true
    })
    expect(await handler(first, 'updateClipboardPassword', confirmation)).toMatchObject({
      success: false
    })
    expect(commit).toHaveBeenCalledExactlyOnceWith('existing')

    const nextProposal = await handler(first, 'parseClipboard')
    hidden.mock.calls[0][0](first.sender.id)
    expect(
      await handler(first, 'updateClipboardPassword', {
        requestId: nextProposal.requestId,
        id: 'existing'
      })
    ).toMatchObject({ success: false })
    expect(commit).toHaveBeenCalledOnce()
  })

  it('temporarily lowers alwaysOnTop and passes parent HWND during Windows unlock', async () => {
    mocks.pluginInfo.mockReturnValue({
      isBundledInternal: true,
      name: 'password-vault',
      path: pluginPath
    })

    const callOrder: string[] = []
    let capturedOptions: unknown
    const fakeService = {
      onLocked: vi.fn(() => () => {}),
      onViewHidden: vi.fn(() => () => {}),
      unlockWithWindowsAuth: vi.fn(async (options?: { parentWindowHandle?: Buffer }) => {
        callOrder.push('auth')
        capturedOptions = options
        return {
          status: { initialized: true, unlocked: true },
          method: 'windows-hello' as const
        }
      }),
      lockSession: vi.fn(),
      cleanup: vi.fn()
    } as unknown as PasswordVaultService

    registerPasswordVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, fakeService)
    const handler = mocks.handlers.get('password-vault:invoke')!
    const vaultEvent = createAuthorizedEvent()
    const handleBuffer = Buffer.alloc(8)
    handleBuffer.writeBigInt64LE(0x123456n, 0)

    let destroyed = false
    let alwaysOnTop = true
    const owner = {
      isVisible: () => true,
      isMinimized: () => false,
      isDestroyed: () => destroyed,
      isAlwaysOnTop: () => alwaysOnTop,
      setAlwaysOnTop: vi.fn((flag: boolean) => {
        callOrder.push(`owner.setAlwaysOnTop(${flag})`)
        alwaysOnTop = flag
      }),
      setEnabled: vi.fn((enabled: boolean) => {
        callOrder.push(`owner.setEnabled(${enabled})`)
      }),
      getNativeWindowHandle: () => handleBuffer,
      focus: vi.fn(),
      contentView: { children: [{ webContents: vaultEvent.sender, getVisible: () => true }] }
    }
    mocks.getAllWindows.mockReturnValue([owner])

    // 1. 置顶宿主窗口：认证前降级置顶并传入父句柄，结束后先恢复可用态再恢复置顶。
    const okRes = await handler(vaultEvent, 'unlockWindows', {})
    expect(okRes.success).toBe(true)
    expect(capturedOptions).toEqual({ parentWindowHandle: handleBuffer })
    expect(callOrder).toEqual([
      'owner.setAlwaysOnTop(false)',
      'auth',
      'owner.setEnabled(true)',
      'owner.setAlwaysOnTop(true)'
    ])
    expect(alwaysOnTop).toBe(true)

    // 2. 用户取消认证时同样必须恢复窗口可用态、置顶层级与输入焦点。
    owner.focus.mockClear()
    vi.mocked(vaultEvent.sender.focus).mockClear()
    vi.mocked(fakeService.unlockWithWindowsAuth).mockRejectedValueOnce(
      new PasswordVaultError('已取消 Windows Hello 认证', 'WINDOWS_AUTH_CANCELED')
    )
    const cancelRes = await handler(vaultEvent, 'unlockWindows', {})
    expect(cancelRes).toMatchObject({ success: false, code: 'WINDOWS_AUTH_CANCELED' })
    expect(alwaysOnTop).toBe(true)
    expect(owner.setEnabled).toHaveBeenCalledWith(true)
    expect(owner.focus).toHaveBeenCalledOnce()
    expect(vaultEvent.sender.focus).toHaveBeenCalledOnce()

    // 3. 分离窗口未置顶，但主窗口与额外悬浮窗口可见且置顶时，均降级并在结束后恢复置顶状态。
    owner.setAlwaysOnTop.mockClear()
    alwaysOnTop = false
    let mainAlwaysOnTop = true
    const mainWindow = {
      isDestroyed: () => false,
      isVisible: () => true,
      isAlwaysOnTop: () => mainAlwaysOnTop,
      setAlwaysOnTop: vi.fn((flag: boolean) => {
        mainAlwaysOnTop = flag
      })
    }
    let floatingAlwaysOnTop = true
    const extraFloatingWindow = {
      isDestroyed: () => false,
      isVisible: () => true,
      isAlwaysOnTop: () => floatingAlwaysOnTop,
      setAlwaysOnTop: vi.fn((flag: boolean) => {
        floatingAlwaysOnTop = flag
      }),
      contentView: { children: [] }
    }
    mocks.getMainWindow.mockReturnValue(mainWindow)
    mocks.getAllWindows.mockReturnValue([owner, extraFloatingWindow])
    const detachedRes = await handler(vaultEvent, 'unlockWindows', {})
    expect(detachedRes.success).toBe(true)
    expect(owner.setAlwaysOnTop).not.toHaveBeenCalled()
    expect(mainWindow.setAlwaysOnTop).toHaveBeenNthCalledWith(1, false)
    expect(mainWindow.setAlwaysOnTop).toHaveBeenNthCalledWith(2, true)
    expect(extraFloatingWindow.setAlwaysOnTop).toHaveBeenNthCalledWith(1, false)
    expect(extraFloatingWindow.setAlwaysOnTop).toHaveBeenNthCalledWith(2, true)
    expect(floatingAlwaysOnTop).toBe(true)

    // 4. 认证过程中宿主窗口被销毁时，finally 安全跳过不会二次抛错。
    mocks.getMainWindow.mockReturnValue(null)
    mocks.getAllWindows.mockReturnValue([owner])
    alwaysOnTop = true
    vi.mocked(fakeService.unlockWithWindowsAuth).mockImplementationOnce(async () => {
      destroyed = true
      return {
        status: { initialized: true, unlocked: true },
        method: 'windows-hello' as const
      }
    })
    const destroyedRes = await handler(vaultEvent, 'unlockWindows', {})
    expect(destroyedRes.success).toBe(true)
  })

  it('toggles window content protection, enforces production devtools lock, and returns audit logs', async () => {
    vi.stubEnv('ZTOOLS_E2E', '')
    mocks.isDevRuntime = false
    const prodPluginPath = path.join('/app/internal-plugins/password-vault', '')
    const prodEntryUrl = pathToFileURL(path.join(prodPluginPath, 'index.html')).href
    mocks.pluginInfo.mockReturnValue({
      isBundledInternal: true,
      name: 'password-vault',
      path: prodPluginPath
    })

    let lockedCb: (() => void) | null = null
    const fakeService = {
      onLocked: vi.fn((cb: () => void) => {
        lockedCb = cb
        return () => {}
      }),
      onViewHidden: vi.fn(() => () => {}),
      unlockWithPassword: vi.fn(async () => ({ initialized: true, unlocked: true })),
      lock: vi.fn(async () => {
        lockedCb?.()
        return { initialized: true, unlocked: false }
      }),
      lockSession: vi.fn(() => lockedCb?.()),
      getAuditLog: vi.fn(() => [
        { id: 'a1', at: 1_700_000_000_000, action: 'vault_initialized', summary: '初始化' }
      ]),
      cleanup: vi.fn()
    } as unknown as PasswordVaultService

    registerPasswordVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, fakeService)
    const handler = mocks.handlers.get('password-vault:invoke')!
    const prodMainFrame = { url: prodEntryUrl }
    const vaultEvent = {
      sender: Object.assign(new EventEmitter(), {
        id: 77,
        mainFrame: prodMainFrame,
        isDestroyed: () => false,
        send: vi.fn(),
        focus: vi.fn()
      }),
      senderFrame: prodMainFrame
    } as unknown as IpcMainInvokeEvent
    const setContentProtection = vi.fn()
    const owner = Object.assign(new EventEmitter(), {
      isVisible: () => true,
      isMinimized: () => false,
      isDestroyed: () => false,
      setContentProtection,
      contentView: { children: [{ webContents: vaultEvent.sender, getVisible: () => true }] }
    })
    mocks.getAllWindows.mockReturnValue([owner])

    const unlockRes = await handler(vaultEvent, 'unlockPassword', { masterPassword: 'x' })
    expect(unlockRes.success).toBe(true)
    expect(setContentProtection).toHaveBeenCalledWith(true)

    const auditRes = await handler(vaultEvent, 'getAuditLog', {})
    expect(auditRes.success).toBe(true)
    expect(auditRes.entries).toHaveLength(1)

    // 生产环境下打开 DevTools 触发锁定并关闭窗口内容保护。
    ;(vaultEvent.sender as unknown as EventEmitter).emit('devtools-opened')
    expect(fakeService.lockSession).toHaveBeenCalledTimes(1)
    expect(setContentProtection).toHaveBeenLastCalledWith(false)
    vi.unstubAllEnvs()
  })

  it('parses text into masked candidates, batch imports once, and delegates connection preview/copy', async () => {
    const batchCreateItems = vi.fn((items: unknown[]) =>
      items.map((item, idx) => ({ id: `imp-${idx}`, ...(item as object) }))
    )
    const getConnectionPreviews = vi.fn(() => [
      { format: 'dotnet', label: '.NET 连接串', code: 'Server=db;Pwd=••••••••;' }
    ])
    const copyConnection = vi.fn(() => ({
      copied: true,
      autoClearSeconds: 30,
      formatLabel: 'Java YAML'
    }))
    const service = {
      onLocked: vi.fn(() => () => {}),
      onViewHidden: vi.fn(() => () => {}),
      isUnlocked: vi.fn(() => true),
      batchCreateItems,
      getConnectionPreviews,
      copyConnection,
      cleanup: vi.fn()
    } as unknown as PasswordVaultService

    registerPasswordVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, service)
    const handler = mocks.handlers.get('password-vault:invoke')!
    mocks.pluginInfo.mockReturnValue({
      isBundledInternal: true,
      name: 'password-vault',
      path: pluginPath
    })
    const vaultEvent = createAuthorizedEvent()
    const otherEvent = createAuthorizedEvent(true, 99)
    const owner = {
      id: 1,
      isVisible: () => true,
      isMinimized: () => false,
      isDestroyed: () => false,
      contentView: { children: [{ webContents: vaultEvent.sender, getVisible: () => true }] }
    }
    mocks.getAllWindows.mockReturnValue([owner])

    const parsed = await handler(vaultEvent, 'parseText', {
      text: [
        'spring:',
        '  datasource:',
        '    url: jdbc:mysql://db.internal:3306/orders',
        '    username: app_user',
        '    password: super-secret-password'
      ].join('\n')
    })
    expect(parsed).toMatchObject({
      success: true,
      candidates: [
        {
          kind: 'MySQL',
          url: 'db.internal:3306/orders',
          hasUsername: true,
          hasPassword: true
        }
      ]
    })
    expect(JSON.stringify(parsed)).not.toMatch(/app_user|super-secret-password/)

    // 其他视图不得消费已暂存的导入候选。
    expect(
      await handler(otherEvent, 'importClipboardCandidates', { requestId: parsed.requestId })
    ).toMatchObject({ success: false })

    // 目标视图一次性消费并批量导入，不可重复消费。
    const imported = await handler(vaultEvent, 'importClipboardCandidates', {
      requestId: parsed.requestId,
      indices: [0]
    })
    expect(imported).toMatchObject({ success: true, count: 1 })
    expect(batchCreateItems).toHaveBeenCalledWith([
      expect.objectContaining({
        category: 'database',
        username: 'app_user',
        password: 'super-secret-password',
        connection: expect.objectContaining({ engine: 'mysql', host: 'db.internal', port: '3306' })
      })
    ])
    expect(
      await handler(vaultEvent, 'importClipboardCandidates', { requestId: parsed.requestId })
    ).toMatchObject({ success: false })

    const previewsRes = await handler(vaultEvent, 'getConnectionPreviews', { id: 'imp-0' })
    expect(previewsRes.success).toBe(true)
    expect(getConnectionPreviews).toHaveBeenCalledWith('imp-0')

    const copyRes = await handler(vaultEvent, 'copyConnection', {
      id: 'imp-0',
      format: 'java-yaml'
    })
    expect(copyRes).toMatchObject({ success: true, formatLabel: 'Java YAML' })
    expect(copyConnection).toHaveBeenCalledWith('imp-0', 'java-yaml')
  })
})
