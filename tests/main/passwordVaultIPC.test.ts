import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent } from 'electron'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  powerListeners: new Map<string, Set<() => void>>(),
  pluginInfo: vi.fn(),
  readClipboardText: vi.fn<() => string>(),
  showOpenDialog: vi.fn(),
  showSaveDialog: vi.fn(),
  withBlurHideSuppressed: vi.fn(async (fn: () => Promise<any>) => fn()),
  getAllWindows: vi.fn((): unknown[] => []),
  isDevRuntime: true
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: mocks.getAllWindows },
  clipboard: { readText: mocks.readClipboardText },
  dialog: {
    showOpenDialog: mocks.showOpenDialog,
    showSaveDialog: mocks.showSaveDialog
  },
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
    mocks.isDevRuntime = true
    mocks.readClipboardText.mockReset()
    mocks.showOpenDialog.mockReset()
    mocks.showSaveDialog.mockReset()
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

    // 仅密码箱主框架允许访问，旧版快捷解锁接口已移除。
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
    mocks.getAllWindows.mockReturnValue([owner])
    const removedUnlock = await handler!(vaultEvent, 'unlockWindows', {})
    expect(removedUnlock).toEqual({ success: false, reason: '不支持此密码箱操作' })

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

  it('creates a vault item only when saveToVault is enabled during completed encryption', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'cai-ipc-file-enc-'))
    const source = path.join(folder, 'secret.txt')
    const encryptedWithItem = path.join(folder, 'secret-with-item.cai-enc')
    const encryptedWithoutItem = path.join(folder, 'secret-no-item.cai-enc')
    const encryptedWarning = path.join(folder, 'secret-warning.cai-enc')
    const restored = path.join(folder, 'restored.txt')
    const filePassword = 'StrongFilePassword2026!'
    await writeFile(source, 'vault file encryption payload', 'utf8')

    const createItem = vi.fn((input: Record<string, unknown>) => ({
      id: 'item-file-1',
      title: input.title,
      username: input.username,
      url: input.url,
      category: input.category,
      tags: input.tags,
      favorite: false,
      hasPassword: true,
      hasTotp: false,
      hasNotes: true,
      createdAt: 1,
      updatedAt: 1
    }))
    const service = {
      onLocked: vi.fn(() => () => {}),
      onViewHidden: vi.fn(() => () => {}),
      isUnlocked: vi.fn(() => true),
      createItem,
      cleanup: vi.fn()
    } as unknown as PasswordVaultService

    try {
      registerPasswordVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, service)
      const handler = mocks.handlers.get('password-vault:invoke')!
      mocks.pluginInfo.mockReturnValue({
        isBundledInternal: true,
        name: 'password-vault',
        path: pluginPath
      })
      const vaultEvent = createAuthorizedEvent()
      const owner = {
        id: 1,
        isVisible: () => true,
        isMinimized: () => false,
        isDestroyed: () => false,
        contentView: { children: [{ webContents: vaultEvent.sender, getVisible: () => true }] }
      }
      mocks.getAllWindows.mockReturnValue([owner])

      // 1. 加密且开启 saveToVault 时自动创建一条密码项。
      mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [source] })
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: encryptedWithItem })
      await handler(vaultEvent, 'selectEncryptionFile', { mode: 'encrypt' })
      const withItemRes = await handler(vaultEvent, 'runFileEncryption', {
        password: filePassword,
        confirmation: filePassword,
        saveToVault: true
      })
      expect(withItemRes).toMatchObject({
        success: true,
        name: 'secret-with-item.cai-enc',
        item: { id: 'item-file-1', title: '文件加密：secret-with-item.cai-enc' }
      })
      expect(createItem).toHaveBeenCalledTimes(1)
      expect(createItem).toHaveBeenCalledWith(
        expect.objectContaining({
          title: '文件加密：secret-with-item.cai-enc',
          password: filePassword,
          category: 'api-key',
          tags: ['文件加密'],
          notes: '源文件：secret.txt\n加密文件：secret-with-item.cai-enc'
        })
      )

      // 2. 加密未开启 saveToVault 时不创建密码项。
      mocks.showSaveDialog.mockResolvedValueOnce({
        canceled: false,
        filePath: encryptedWithoutItem
      })
      const withoutItemRes = await handler(vaultEvent, 'runFileEncryption', {
        password: filePassword,
        confirmation: filePassword
      })
      expect(withoutItemRes).toEqual({ success: true, name: 'secret-no-item.cai-enc' })
      expect(createItem).toHaveBeenCalledTimes(1)

      // 3. 保存对话框取消时即使开启 saveToVault 也不创建密码项。
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' })
      const cancelledRes = await handler(vaultEvent, 'runFileEncryption', {
        password: filePassword,
        confirmation: filePassword,
        saveToVault: true
      })
      expect(cancelledRes).toEqual({ success: true, cancelled: true })
      expect(createItem).toHaveBeenCalledTimes(1)

      // 4. 创建密码项失败时文件加密结果仍成功返回，并给出安全警告且不泄露内部异常文本。
      createItem.mockImplementationOnce(() => {
        throw new Error('sensitive internal db path /private/vault')
      })
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: encryptedWarning })
      const warnRes = await handler(vaultEvent, 'runFileEncryption', {
        password: filePassword,
        confirmation: filePassword,
        saveToVault: true
      })
      expect(warnRes).toEqual({
        success: true,
        name: 'secret-warning.cai-enc',
        itemWarning: '已保存加密副本 secret-warning.cai-enc，但自动添加密码项失败，请手动记录密码。'
      })
      expect(JSON.stringify(warnRes)).not.toContain('/private/vault')

      // 5. 解密模式下即使传入 saveToVault: true 也不得创建密码项。
      mocks.showOpenDialog.mockResolvedValueOnce({
        canceled: false,
        filePaths: [encryptedWithItem]
      })
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: restored })
      await handler(vaultEvent, 'selectEncryptionFile', { mode: 'decrypt' })
      const decryptRes = await handler(vaultEvent, 'runFileEncryption', {
        password: filePassword,
        saveToVault: true
      })
      expect(decryptRes).toEqual({ success: true, name: 'restored.txt' })
      expect(createItem).toHaveBeenCalledTimes(2)
      expect(await readFile(restored, 'utf8')).toBe('vault file encryption payload')
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  }, 20_000)

  it('supports vault-imported decryption passwords and memory-mode edit sessions cleared on lock or hide', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'cai-ipc-mem-edit-'))
    const source = path.join(folder, 'app.env')
    const encrypted = path.join(folder, 'app.env.cai-enc')
    const restored = path.join(folder, 'app-restored.env')
    const filePassword = 'MemoryModeFilePassword2026!'
    await writeFile(source, 'API_KEY=initial-value\n', 'utf8')

    let lockedCb: (() => void) | undefined
    let hiddenCb: ((viewId?: number) => void) | undefined
    const getItemPasswordForFileDecryption = vi.fn((id: string) => ({
      id,
      title: '文件加密：app.env.cai-enc',
      password: filePassword
    }))
    const service = {
      onLocked: vi.fn((cb: () => void) => {
        lockedCb = cb
        return () => {}
      }),
      onViewHidden: vi.fn((cb: (viewId?: number) => void) => {
        hiddenCb = cb
        return () => {}
      }),
      isUnlocked: vi.fn(() => true),
      getItemPasswordForFileDecryption,
      cleanup: vi.fn()
    } as unknown as PasswordVaultService

    try {
      registerPasswordVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, service)
      const handler = mocks.handlers.get('password-vault:invoke')!
      mocks.pluginInfo.mockReturnValue({
        isBundledInternal: true,
        name: 'password-vault',
        path: pluginPath
      })
      const vaultEvent = createAuthorizedEvent()
      const owner = {
        id: 1,
        isVisible: () => true,
        isMinimized: () => false,
        isDestroyed: () => false,
        contentView: { children: [{ webContents: vaultEvent.sender, getVisible: () => true }] }
      }
      mocks.getAllWindows.mockReturnValue([owner])

      // 先生成加密文件并删除明文源文件，后续全部验证不留明文在磁盘。
      mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [source] })
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: encrypted })
      await handler(vaultEvent, 'selectEncryptionFile', { mode: 'encrypt' })
      await handler(vaultEvent, 'runFileEncryption', {
        password: filePassword,
        confirmation: filePassword
      })
      await rm(source)

      // 1. 磁盘解密支持通过 vaultItemId 从密码箱直接导入密码，且 IPC 不回传密码明文。
      mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [encrypted] })
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: restored })
      await handler(vaultEvent, 'selectEncryptionFile', { mode: 'decrypt' })
      const diskVaultRes = await handler(vaultEvent, 'runFileEncryption', {
        vaultItemId: 'vault-key-1'
      })
      expect(diskVaultRes).toEqual({ success: true, name: 'app-restored.env' })
      expect(getItemPasswordForFileDecryption).toHaveBeenCalledWith('vault-key-1')
      expect(await readFile(restored, 'utf8')).toBe('API_KEY=initial-value\n')
      await rm(restored)

      // 2. 内存模式打开后只返回正文不落盘，保存退出回写密文并销毁会话。
      const openRes = await handler(vaultEvent, 'openMemoryEncryptedFile', {
        vaultItemId: 'vault-key-1'
      })
      expect(openRes).toMatchObject({
        success: true,
        name: 'app.env.cai-enc',
        content: 'API_KEY=initial-value\n'
      })
      expect(JSON.stringify(openRes)).not.toContain(filePassword)

      const saveRes = await handler(vaultEvent, 'saveMemoryEncryptedFile', {
        sessionId: openRes.sessionId,
        content: 'API_KEY=rotated-in-memory\n'
      })
      expect(saveRes).toEqual({ success: true, name: 'app.env.cai-enc' })

      // 已完成保存的会话不可重复保存。
      expect(
        await handler(vaultEvent, 'saveMemoryEncryptedFile', {
          sessionId: openRes.sessionId,
          content: 'replay'
        })
      ).toMatchObject({ success: false, code: 'MEMORY_SESSION_EXPIRED' })

      // 再次用内存模式读取并确认原加密文件已被更新。
      const reopenRes = await handler(vaultEvent, 'openMemoryEncryptedFile', {
        password: filePassword
      })
      expect(reopenRes).toMatchObject({
        success: true,
        content: 'API_KEY=rotated-in-memory\n'
      })

      // 3. 视图隐藏或锁定时立即失效在途内存编辑会话。
      hiddenCb?.(vaultEvent.sender.id)
      expect(
        await handler(vaultEvent, 'saveMemoryEncryptedFile', {
          sessionId: reopenRes.sessionId,
          content: 'after-hide'
        })
      ).toMatchObject({ success: false, code: 'MEMORY_SESSION_EXPIRED' })

      mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [encrypted] })
      await handler(vaultEvent, 'selectEncryptionFile', { mode: 'decrypt' })
      const reopenAgain = await handler(vaultEvent, 'openMemoryEncryptedFile', {
        vaultItemId: 'vault-key-1'
      })
      expect(reopenAgain.success).toBe(true)
      lockedCb?.()
      expect(
        await handler(vaultEvent, 'saveMemoryEncryptedFile', {
          sessionId: reopenAgain.sessionId,
          content: 'after-lock'
        })
      ).toMatchObject({ success: false, code: 'MEMORY_SESSION_EXPIRED' })
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  }, 20_000)

  it('tracks recent encrypted/decrypted files by ID, supports keepOpen memory saves, and saves as new encrypted copy on conflict', async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'cai-ipc-recent-'))
    const source = path.join(folder, 'notes.yaml')
    const encrypted = path.join(folder, 'notes.yaml.cai-enc')
    const savedCopy = path.join(folder, 'notes.yaml.copy.cai-enc')
    const filePassword = 'RecentFileFlowPassword#2026'
    await writeFile(source, 'env: dev\ntoken: alpha\n', 'utf8')

    const recentRecords: Array<{
      id: string
      path: string
      name: string
      lastOpenedAt: number
      lastMode: 'memory' | 'disk'
      lastAction: 'encrypt' | 'decrypt'
      lastVaultItemId?: string
    }> = []
    let seq = 0

    const service = {
      onLocked: vi.fn(() => () => {}),
      onViewHidden: vi.fn(() => () => {}),
      isUnlocked: vi.fn(() => true),
      createItem: vi.fn((input: { title: string }) => ({
        id: 'vault-recent-item',
        title: input.title,
        username: '',
        url: '',
        category: 'api-key',
        tags: ['文件加密'],
        favorite: false,
        hasPassword: true,
        hasTotp: false,
        hasNotes: true,
        createdAt: 1,
        updatedAt: 1
      })),
      getItemPasswordForFileDecryption: vi.fn((id: string) => ({
        id,
        title: '文件加密：notes.yaml.cai-enc',
        password: filePassword
      })),
      listRecentEncryptedFiles: vi.fn(() => recentRecords.map((r) => ({ ...r }))),
      getRecentEncryptedFile: vi.fn((id: string) => {
        const found = recentRecords.find((r) => r.id === id)
        return found ? { ...found } : null
      }),
      recordRecentEncryptedFile: vi.fn(
        (input: {
          filePath: string
          lastMode: 'memory' | 'disk'
          lastAction: 'encrypt' | 'decrypt'
          lastVaultItemId?: string
        }) => {
          const existingIdx = recentRecords.findIndex((r) => r.path === input.filePath)
          const id = existingIdx >= 0 ? recentRecords[existingIdx].id : `recent-${++seq}`
          const record = {
            id,
            path: input.filePath,
            name: path.basename(input.filePath),
            lastOpenedAt: Date.now(),
            lastMode: input.lastMode,
            lastAction: input.lastAction,
            ...(input.lastVaultItemId ? { lastVaultItemId: input.lastVaultItemId } : {})
          }
          if (existingIdx >= 0) recentRecords.splice(existingIdx, 1)
          recentRecords.unshift(record)
          return { ...record }
        }
      ),
      removeRecentEncryptedFile: vi.fn((id: string) => {
        const idx = recentRecords.findIndex((r) => r.id === id)
        if (idx < 0) return false
        recentRecords.splice(idx, 1)
        return true
      }),
      clearRecentEncryptedFiles: vi.fn(() => {
        recentRecords.length = 0
      }),
      cleanup: vi.fn()
    } as unknown as PasswordVaultService

    try {
      registerPasswordVaultIPC({ getPluginInfoByWebContents: mocks.pluginInfo }, service)
      const handler = mocks.handlers.get('password-vault:invoke')!
      mocks.pluginInfo.mockReturnValue({
        isBundledInternal: true,
        name: 'password-vault',
        path: pluginPath
      })
      const vaultEvent = createAuthorizedEvent()
      const owner = {
        id: 1,
        isVisible: () => true,
        isMinimized: () => false,
        isDestroyed: () => false,
        contentView: { children: [{ webContents: vaultEvent.sender, getVisible: () => true }] }
      }
      mocks.getAllWindows.mockReturnValue([owner])

      // 1. 新加密生成的文件应自动加入最近列表，并关联自动创建的密码箱条目。
      mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [source] })
      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: encrypted })
      await handler(vaultEvent, 'selectEncryptionFile', { mode: 'encrypt' })
      const encRes = await handler(vaultEvent, 'runFileEncryption', {
        password: filePassword,
        confirmation: filePassword,
        saveToVault: true
      })
      expect(encRes.success).toBe(true)
      await rm(source)

      const listRes = await handler(vaultEvent, 'listRecentEncryptedFiles', {})
      expect(listRes).toMatchObject({
        success: true,
        files: [
          expect.objectContaining({
            name: 'notes.yaml.cai-enc',
            dirHint: folder,
            lastMode: 'memory',
            lastAction: 'encrypt',
            lastVaultItemId: 'vault-recent-item',
            exists: true
          })
        ]
      })

      // 2. 通过记录 ID 授权选中最近文件，无需打开系统文件选择框即可直接进入内存编辑。
      const recentId = listRes.files[0].id
      const selectRes = await handler(vaultEvent, 'selectRecentEncryptedFile', { id: recentId })
      expect(selectRes).toMatchObject({
        success: true,
        id: recentId,
        name: 'notes.yaml.cai-enc',
        lastMode: 'memory',
        lastVaultItemId: 'vault-recent-item'
      })

      const opened = await handler(vaultEvent, 'openMemoryEncryptedFile', {
        vaultItemId: 'vault-recent-item'
      })
      expect(opened).toMatchObject({
        success: true,
        name: 'notes.yaml.cai-enc',
        content: 'env: dev\ntoken: alpha\n'
      })

      // 3. keepOpen: true 应刷新原文件基线并保持会话活跃，允许连续多次原位保存。
      const keepSave1 = await handler(vaultEvent, 'saveMemoryEncryptedFile', {
        sessionId: opened.sessionId,
        content: 'env: dev\ntoken: beta\n',
        keepOpen: true
      })
      expect(keepSave1).toEqual({
        success: true,
        name: 'notes.yaml.cai-enc',
        keptOpen: true
      })

      const keepSave2 = await handler(vaultEvent, 'saveMemoryEncryptedFile', {
        sessionId: opened.sessionId,
        content: 'env: dev\ntoken: gamma\n',
        keepOpen: true
      })
      expect(keepSave2).toEqual({
        success: true,
        name: 'notes.yaml.cai-enc',
        keptOpen: true
      })

      // 4. 模拟外部修改冲突，再通过另存为新加密副本挽救修改并将新文件加入最近列表。
      await writeFile(encrypted, Buffer.from('external-conflict'))
      const conflictSave = await handler(vaultEvent, 'saveMemoryEncryptedFile', {
        sessionId: opened.sessionId,
        content: 'env: prod\ntoken: rescued\n',
        keepOpen: true
      })
      expect(conflictSave).toMatchObject({ success: false, code: 'FILE_CHANGED' })

      mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: savedCopy })
      const saveAsRes = await handler(vaultEvent, 'saveAsMemoryEncryptedFile', {
        sessionId: opened.sessionId,
        content: 'env: prod\ntoken: rescued\n',
        keepOpen: false
      })
      expect(saveAsRes).toEqual({
        success: true,
        name: 'notes.yaml.copy.cai-enc'
      })

      // 5. 移除原文件后选中原记录应返回 RECENT_FILE_MISSING，并支持删除/清空记录。
      await rm(encrypted)
      const missingRes = await handler(vaultEvent, 'selectRecentEncryptedFile', { id: recentId })
      expect(missingRes).toMatchObject({ success: false, code: 'RECENT_FILE_MISSING' })

      const removeRes = await handler(vaultEvent, 'removeRecentEncryptedFile', { id: recentId })
      expect(removeRes).toEqual({ success: true, removed: true })
      const afterRemoveList = await handler(vaultEvent, 'listRecentEncryptedFiles', {})
      expect(afterRemoveList.files.map((f: { name: string }) => f.name)).toEqual([
        'notes.yaml.copy.cai-enc'
      ])

      await handler(vaultEvent, 'clearRecentEncryptedFiles', {})
      expect((await handler(vaultEvent, 'listRecentEncryptedFiles', {})).files).toEqual([])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  }, 20_000)
})
