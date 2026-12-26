import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nativeImage } from 'electron'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DbDoc } from '../../src/main/core/lmdb/types'

// electron-vite 将 preload 资源解析为路径，主进程测试不执行该脚本。
vi.mock('../../resources/preload.js?asset', () => ({ default: 'fixture-preload.js' }))

const mocks = vi.hoisted(() => ({
  frame: { url: '' },
  lastWindowOptions: null as Record<string, any> | null,
  hudScripts: [] as string[],
  panelHandlers: new Map<string, () => void>(),
  panelPos: [100, 120] as [number, number],
  boardInit: vi.fn(),
  showPanel: vi.fn(),
  loadPanel: vi.fn().mockResolvedValue(undefined),
  shortcuts: new Map<string, () => void | Promise<void>>(),
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  docs: new Map<string, DbDoc>(),
  files: new Map<string, Buffer>(),
  fileSizes: new Map<string, number>(),
  text: '',
  protectedFormatPresent: false,
  image: null as Buffer | null,
  settings: {} as Record<string, unknown>,
  onClipboardChange: null as (() => void) | null,
  readStrict: vi.fn(),
  readDir: vi.fn().mockResolvedValue([]),
  access: vi.fn(),
  pluginInfo: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
  dbPut: vi.fn(),
  writeText: vi.fn(),
  updateWindowsSensitiveClipboard: vi.fn(),
  writeImage: vi.fn(),
  writeFiles: vi.fn(),
  getActiveWindow: vi.fn(),
  getPreviousActiveWindow: vi.fn(),
  restorePreviousWindow: vi.fn(),
  simulatePaste: vi.fn(),
  waitForModifierKeysReleased: vi.fn(),
  hideWindow: vi.fn(),
  sourceFocus: vi.fn()
}))

/**
 * 模拟 Electron 图片对象，保持输入的二进制内容可验证。
 * @param value 可用的图片字节。
 * @returns 测试使用的图片对象。
 */
function image(value: Buffer | null): {
  isEmpty: () => boolean
  getSize: () => { width: number; height: number }
  toPNG: () => Buffer
  toDataURL: () => string
} {
  return {
    isEmpty: () => value === null,
    getSize: () => ({ width: 10, height: 20 }),
    toPNG: () => value ?? Buffer.alloc(0),
    toDataURL: () => `data:image/png;base64,${value?.toString('base64')}`
  }
}

vi.mock('electron', () => ({
  app: { once: vi.fn() },
  screen: {
    getCursorScreenPoint: vi.fn(),
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1280, height: 720 } }],
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } })
  },
  BrowserWindow: class {
    constructor(options?: Record<string, any>) {
      mocks.lastWindowOptions = options ?? null
    }
    on = (event: string, listener: () => void): void => {
      mocks.panelHandlers.set(event, listener)
    }
    once = vi.fn()
    getPosition = (): [number, number] => mocks.panelPos
    setIgnoreMouseEvents = vi.fn()
    loadURL = vi.fn().mockResolvedValue(undefined)
    isDestroyed = vi.fn().mockReturnValue(false)
    destroy = vi.fn()
    showInactive = mocks.showPanel
    setContentProtection = vi.fn()
    loadFile = mocks.loadPanel
    webContents = {
      mainFrame: mocks.frame,
      ipc: {
        once: (_channel: string, callback: (event: unknown) => void) =>
          queueMicrotask(() => callback({ senderFrame: mocks.frame })),
        handle: (name: string, handler: (...args: any[]) => Promise<any>) =>
          mocks.handlers.set(name, handler)
      },
      send: mocks.boardInit,
      executeJavaScript: vi.fn().mockImplementation((script: string) => {
        mocks.hudScripts.push(script)
        return Promise.resolve(undefined)
      })
    }
  },
  globalShortcut: {
    register: (key: string, run: () => void) => !!mocks.shortcuts.set(key, run),
    unregister: (key: string) => mocks.shortcuts.delete(key),
    isRegistered: (key: string) => mocks.shortcuts.has(key)
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => Promise<any>) =>
      mocks.handlers.set(channel, handler)
  },
  clipboard: {
    has: () => mocks.protectedFormatPresent,
    readText: () => mocks.text,
    readImage: () => image(mocks.image),
    writeText: mocks.writeText,
    writeImage: mocks.writeImage
  },
  nativeImage: { createFromBuffer: vi.fn(image) }
}))

vi.mock('fs', () => ({
  existsSync: (filePath: string) => mocks.files.has(filePath),
  promises: {
    mkdir: vi.fn(),
    writeFile: async (filePath: string, bytes: Buffer) => mocks.files.set(filePath, bytes),
    readdir: mocks.readDir,
    access: mocks.access,
    lstat: async (filePath: string) => {
      const bytes = mocks.files.get(filePath)
      if (!bytes) throw new Error('not found')
      return { size: mocks.fileSizes.get(filePath) ?? bytes.length, isFile: () => true }
    },
    readFile: async (filePath: string) => mocks.files.get(filePath) ?? null,
    unlink: async (filePath: string) => mocks.files.delete(filePath)
  }
}))

vi.mock('../../src/main/utils/clipboardFiles', () => ({
  hasClipboardFiles: () => false,
  readClipboardFiles: () => [],
  writeClipboardFiles: mocks.writeFiles
}))

vi.mock('../../src/main/utils/windowsSensitiveClipboard', () => ({
  WINDOWS_CLIPBOARD_EXCLUDE_FORMAT: 'ExcludeClipboardContentFromMonitorProcessing',
  updateWindowsSensitiveClipboard: mocks.updateWindowsSensitiveClipboard
}))

vi.mock('../../src/main/core/lmdb/lmdbInstance', () => ({
  default: {
    scanDocs: () => mocks.readStrict() ?? [],
    promises: {
      put: mocks.put,
      remove: mocks.remove,
      allDocs: async (key: string | string[]) => {
        if (Array.isArray(key)) return key.flatMap((id) => mocks.docs.get(id) ?? [])
        return [...mocks.docs.values()].filter((doc) => doc._id.startsWith(key))
      }
    }
  }
}))

vi.mock('../../src/main/core/native', () => ({
  default: class {
    start(callback: () => void): void {
      mocks.onClipboardChange = callback
    }
  },
  WindowMonitor: class {
    start = vi.fn()
  },
  WindowManager: {
    getActiveWindow: mocks.getActiveWindow,
    simulatePaste: mocks.simulatePaste
  }
}))

vi.mock('../../src/main/core/doubleTapManager', () => ({
  default: {
    acquireKeyboardState: () => vi.fn(),
    waitForModifierKeysReleased: mocks.waitForModifierKeysReleased
  }
}))

vi.mock('../../src/main/core/internalPlugins', () => ({
  getInternalPluginPath: () => path.resolve('internal-plugins', 'clipboard-history')
}))

vi.mock('../../src/main/core/runtimeMode', () => ({ isDevelopmentRuntime: () => true }))

vi.mock('../../src/main/core/appData/appDataPaths', () => ({
  getClipboardPath: () => path.resolve('.test-tmp', 'clipboard-host-mock')
}))

vi.mock('../../src/main/api', () => ({
  default: { dbGet: () => mocks.settings, dbPut: mocks.dbPut }
}))

vi.mock('../../src/main/managers/pluginManager', () => ({
  default: { sendPluginMessage: vi.fn() }
}))

vi.mock('../../src/main/managers/windowManager', () => ({
  default: {
    getMainWindow: () => ({
      isDestroyed: () => false,
      isFocused: () => true,
      isVisible: () => true,
      focus: vi.fn()
    }),
    getPreviousActiveWindow: mocks.getPreviousActiveWindow,
    restorePreviousWindow: mocks.restorePreviousWindow,
    hideWindow: mocks.hideWindow,
    withBlurHideSuppressed: (callback: () => Promise<void>) => callback()
  }
}))

import { cancelPasteQueue, startPasteQueue } from '../../src/main/core/clipboardHistory/pasteQueue'
import clipboardManager from '../../src/main/managers/clipboardManager'
import { registerClipboardHistoryIPC } from '../../src/main/core/clipboardHistory/ipc'

const pluginPath = path.resolve('internal-plugins', 'clipboard-history', 'public')
const entry = pathToFileURL(path.join(pluginPath, 'index.html')).href
const imageDir = path.resolve('.test-tmp', 'clipboard-host-mock', 'images')
const previewPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jk1sAAAAASUVORK5CYII=',
  'base64'
)
const listQuery = { view: 'history', type: 'all', query: '', offset: 0, limit: 50 }
const trustedFrame = { url: entry }
const source = {
  mainFrame: trustedFrame,
  isDestroyed: () => false,
  isFocused: () => true,
  focus: mocks.sourceFocus
}
const trustedEvent = { sender: source, senderFrame: trustedFrame }
const target = { pid: process.pid + 1, hwnd: 500, bundleId: 'com.test.Target', title: '测试目标' }

/**
 * 将历史文档放入模拟数据库，供 IPC 读取。
 * @param id 记录 ID。
 * @param fields 覆盖默认的时间、类型或内容。
 * @returns 无返回值。
 */
function seed(id: string, fields: Record<string, unknown> = {}): void {
  const _id = `CLIPBOARD/${id}`
  mocks.docs.set(_id, {
    _id,
    type: 'text',
    content: id,
    timestamp: Date.now(),
    hash: id,
    ...fields
  })
}

/**
 * 调用正式剪贴板 IPC handler，并等待其结果。
 * @param operation 剪贴板操作名。
 * @param payload 可选操作参数。
 * @param event 模拟的 Electron 请求来源。
 * @returns IPC 返回的结果。
 */
function invoke(operation: string, payload?: unknown, event = trustedEvent): Promise<any> {
  return mocks.handlers.get('clipboard-history:invoke')!(event, operation, payload)
}

describe('clipboard history host', () => {
  beforeEach(async () => {
    cancelPasteQueue()
    mocks.shortcuts.clear()
    mocks.hudScripts.length = 0
    mocks.panelHandlers.clear()
    mocks.lastWindowOptions = null
    mocks.panelPos = [100, 120]
    vi.clearAllMocks()
    mocks.handlers.clear()
    mocks.docs.clear()
    mocks.files.clear()
    mocks.fileSizes.clear()
    mocks.text = ''
    mocks.protectedFormatPresent = false
    mocks.image = null
    mocks.settings = { existingGeneralSetting: true }
    mocks.readStrict.mockImplementation(() => [...mocks.docs.values()])
    mocks.access.mockImplementation(async (filePath: string) => {
      if (!mocks.files.has(filePath)) throw new Error('not found')
    })
    mocks.pluginInfo.mockReturnValue({
      name: 'clipboard-history',
      path: pluginPath,
      isBundledInternal: true
    })
    mocks.put.mockImplementation(async (doc: DbDoc) => {
      mocks.docs.set(doc._id, doc)
      return { ok: true }
    })
    mocks.remove.mockImplementation(async (id: string) => ({ ok: mocks.docs.delete(id) }))
    mocks.dbPut.mockImplementation((_key, settings) => {
      mocks.settings = settings
      return { ok: true }
    })
    mocks.writeText.mockImplementation((text: string) => {
      mocks.text = text
    })
    mocks.writeFiles.mockReturnValue(true)
    mocks.getPreviousActiveWindow.mockReturnValue(target)
    mocks.getActiveWindow.mockReturnValue(target)
    mocks.restorePreviousWindow.mockResolvedValue(true)
    mocks.simulatePaste.mockReturnValue(true)
    mocks.waitForModifierKeysReleased.mockResolvedValue(true)
    clipboardManager.updateConfig({ maxItems: 1000, maxTotalImageSize: 500 * 1024 * 1024 })
    await clipboardManager.updateHistorySettings({ paused: false })
    registerClipboardHistoryIPC({ getPluginInfoByWebContents: mocks.pluginInfo })
  })

  it.skipIf(process.platform !== 'win32')(
    'uses protected Windows writes and excludes them from capture',
    async () => {
      const text = 'fixture-secret'
      const sha256 = createHash('sha256').update(text, 'utf8').digest('hex')
      const savedSequence = clipboardManager.getLastCopiedSequence()

      mocks.updateWindowsSensitiveClipboard.mockReturnValueOnce(false)
      expect(clipboardManager.writeSensitiveText(text)).toBe(false)
      expect(mocks.writeText).not.toHaveBeenCalled()

      mocks.updateWindowsSensitiveClipboard.mockReturnValueOnce(true)
      expect(clipboardManager.writeSensitiveText(text)).toBe(true)
      const [marker] = mocks.updateWindowsSensitiveClipboard.mock.calls[1]
      expect(marker).toHaveLength(16)
      expect(mocks.updateWindowsSensitiveClipboard).toHaveBeenLastCalledWith(marker, text)
      expect(mocks.writeText).not.toHaveBeenCalled()

      mocks.text = text
      mocks.protectedFormatPresent = true
      mocks.onClipboardChange!()
      expect(clipboardManager.getLastCopiedSequence()).toBe(savedSequence)
      await expect(invoke('list', listQuery)).resolves.toMatchObject({ total: 0 })
      expect(mocks.put).not.toHaveBeenCalled()

      mocks.updateWindowsSensitiveClipboard.mockReturnValueOnce(true)
      expect(clipboardManager.clearTextIfSha256Matches(sha256)).toBe(true)
      expect(mocks.updateWindowsSensitiveClipboard).toHaveBeenLastCalledWith(marker)
    }
  )

  it('requires the bundled plugin identity, directory and exact top-level entry', async () => {
    await expect(invoke('list', listQuery)).resolves.toMatchObject({ success: true })
    for (const plugin of [
      { name: 'setting', path: pluginPath, isBundledInternal: true },
      { name: 'clipboard-history', path: path.dirname(pluginPath), isBundledInternal: true },
      { name: 'clipboard-history', path: pluginPath, isBundledInternal: false }
    ]) {
      mocks.pluginInfo.mockReturnValueOnce(plugin)
      await expect(invoke('list', listQuery)).resolves.toMatchObject({ success: false })
    }
    await expect(
      invoke('list', listQuery, { ...trustedEvent, senderFrame: { url: entry } })
    ).resolves.toMatchObject({ success: false })
    const foreignFrame = { url: 'https://example.com/index.html' }
    await expect(
      invoke('list', listQuery, {
        sender: { ...source, mainFrame: foreignFrame },
        senderFrame: foreignFrame
      })
    ).resolves.toMatchObject({ success: false })
  })

  it('filters history and serves stored PNG previews without decoding in the main process', async () => {
    const imagePath = path.join(imageDir, 'sample.png')
    mocks.files.set(imagePath, previewPng)
    seed('image', { type: 'image', imagePath, favorite: true, preview: '示例图片' })
    seed('legacy', { timestamp: Date.now() - 1000 })
    await expect(invoke('list', listQuery)).resolves.toMatchObject({
      success: true,
      total: 2,
      items: [
        { id: 'image', available: true, favorite: true },
        { id: 'legacy', favorite: false }
      ]
    })
    const { items } = await invoke('list', {
      ...listQuery,
      view: 'favorites',
      type: 'image',
      query: '示例'
    })
    expect(items).toHaveLength(1)
    expect(items[0]).not.toHaveProperty('imagePath')
    await expect(invoke('preview', { id: 'image' })).resolves.toEqual({
      success: true,
      dataUrl: `data:image/png;base64,${previewPng.toString('base64')}`
    })
    expect(nativeImage.createFromBuffer).not.toHaveBeenCalled()
    mocks.files.set(imagePath, Buffer.from('not a PNG'))
    await expect(invoke('preview', { id: 'image' })).resolves.toMatchObject({ success: false })
    mocks.files.delete(imagePath)
    await expect(invoke('preview', { id: 'image' })).resolves.toMatchObject({ success: false })
  })

  it('retains favorites through expiration, the item limit, capacity pressure and clear', async () => {
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000
    const savedImage = path.join(imageDir, 'saved.png')
    const normalImage = path.join(imageDir, 'ordinary.png')
    mocks.files.set(savedImage, Buffer.from('favorite bytes'))
    mocks.files.set(normalImage, Buffer.from('ordinary bytes'))
    seed('old', { timestamp: old })
    seed('favorite-text', { timestamp: old, favorite: true })
    seed('favorite-image', { type: 'image', imagePath: savedImage, timestamp: old, favorite: true })
    seed('ordinary-image', { type: 'image', imagePath: normalImage, timestamp: Date.now() - 1000 })
    clipboardManager.updateConfig({ maxItems: 1, maxTotalImageSize: 1 })
    mocks.image = Buffer.from('new large image')
    mocks.onClipboardChange!()
    await expect(invoke('list', listQuery)).resolves.toMatchObject({ total: 2 })
    expect(mocks.docs.has('CLIPBOARD/old')).toBe(false)
    expect(mocks.files.has(savedImage)).toBe(true)
    expect(mocks.files.has(normalImage)).toBe(false)
    seed('ordinary')
    await expect(invoke('clear')).resolves.toEqual({ success: true, count: 1 })
    await expect(invoke('list', listQuery)).resolves.toMatchObject({ total: 2 })
  })

  it('keeps a new ordinary image when favorites alone exceed the history quota', async () => {
    const mib = 1024 * 1024
    const timestamp = Date.now() - 1000
    for (let index = 0; index < 70; index++) {
      const id = `capacity-${index}`
      const imagePath = path.join(imageDir, `${id}.png`)
      mocks.files.set(imagePath, Buffer.from(id))
      mocks.fileSizes.set(imagePath, 10 * mib)
      seed(id, { type: 'image', imagePath, timestamp, favorite: index < 60 })
    }

    mocks.image = Buffer.alloc(2 * mib, 1)
    previewPng.copy(mocks.image)
    mocks.onClipboardChange!()
    await expect(invoke('imageUsage')).resolves.toEqual({
      success: true,
      historyBytes: 102 * mib,
      favoriteBytes: 600 * mib,
      historyLimitBytes: 500 * mib,
      complete: true
    })
    const { items } = await invoke('list', { ...listQuery, type: 'image' })
    const newest = items.find((item: { id: string }) => !item.id.startsWith('capacity-'))
    expect(newest).toMatchObject({ available: true, favorite: false })
    await expect(invoke('preview', { id: newest.id })).resolves.toMatchObject({ success: true })
  })

  it('moves image usage between groups and reapplies the ordinary threshold after unstar', async () => {
    const now = Date.now()
    const mib = 1024 * 1024
    clipboardManager.updateConfig({ maxTotalImageSize: 10 * mib })
    for (const [id, size, timestamp, favorite] of [
      ['old', 4, now - 3000, false],
      ['recent', 5, now - 2000, false],
      ['returning', 2, now - 1000, true],
      ['kept', 10, now, true]
    ] as const) {
      const imagePath = path.join(imageDir, `${id}.png`)
      mocks.files.set(imagePath, Buffer.from(id))
      mocks.fileSizes.set(imagePath, size * mib)
      seed(id, { type: 'image', imagePath, timestamp, favorite })
    }

    await expect(invoke('favorite', { ids: ['recent'], favorite: true })).resolves.toMatchObject({
      success: true
    })
    await expect(invoke('imageUsage')).resolves.toMatchObject({
      historyBytes: 4 * mib,
      favoriteBytes: 17 * mib
    })

    await expect(
      invoke('favorite', { ids: ['returning', 'recent'], favorite: false })
    ).resolves.toMatchObject({ success: true })
    await expect(invoke('imageUsage')).resolves.toMatchObject({
      historyBytes: 7 * mib,
      favoriteBytes: 10 * mib
    })
    expect(mocks.files.has(path.join(imageDir, 'old.png'))).toBe(false)
    expect(mocks.files.has(path.join(imageDir, 'recent.png'))).toBe(true)
    expect(mocks.files.has(path.join(imageDir, 'kept.png'))).toBe(true)
  })

  it('pauses persistent capture while maintaining the last copied value and saves settings', async () => {
    mocks.settings.clipboardRetentionDays = 180
    await expect(invoke('updateSettings', { paused: true, retentionDays: 30 })).resolves.toEqual({
      success: true,
      paused: true,
      retentionDays: 7
    })
    mocks.text = '暂停期间的文本'
    mocks.onClipboardChange!()
    await expect(clipboardManager.getLastCopiedContent()).resolves.toMatchObject({
      data: mocks.text
    })
    await expect(invoke('list', listQuery)).resolves.toMatchObject({ total: 0 })
    expect(mocks.settings).toMatchObject({
      existingGeneralSetting: true,
      clipboardHistoryPaused: true,
      clipboardRetentionDays: 180
    })
    await invoke('updateSettings', { paused: false })
    mocks.text = '恢复记录后的文本'
    mocks.onClipboardChange!()
    await expect(invoke('list', listQuery)).resolves.toMatchObject({ total: 1 })
  })

  it('expires ordinary history at seven days even before physical cleanup', async () => {
    const now = Date.now()
    const day = 24 * 60 * 60 * 1000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      seed('recent', { timestamp: now - 7 * day + 1 })
      seed('expired', { timestamp: now - 7 * day })
      seed('favorite', { timestamp: now - 8 * day, favorite: true })
      const listed = await invoke('list', listQuery)
      expect(listed.items.map((item: { id: string }) => item.id)).toEqual(['recent', 'favorite'])
      expect((await clipboardManager.getHistory()).total).toBe(2)
      await expect(invoke('use', { ids: ['expired'], paste: false })).resolves.toMatchObject({
        success: false,
        reason: '所选记录已过期'
      })
      expect(mocks.writeText).not.toHaveBeenCalled()
      await expect(invoke('use', { ids: ['favorite'], paste: false })).resolves.toMatchObject({
        success: true
      })
    } finally {
      clock.mockRestore()
    }
  })

  it('writes ordered text without deleting originals or adding its own history event', async () => {
    seed('first', { content: '  一\n' })
    seed('second', { content: '二  ' })
    await expect(invoke('use', { ids: ['second', 'first'], paste: false })).resolves.toEqual({
      success: true,
      pasted: false
    })
    expect(mocks.text).toBe('二  \n  一\n')
    mocks.onClipboardChange!()
    await expect(invoke('list', listQuery)).resolves.toMatchObject({ total: 2 })
    expect(mocks.hideWindow).not.toHaveBeenCalled()
    mocks.text = '紧接着从其他程序复制'
    mocks.onClipboardChange!()
    await expect(invoke('list', listQuery)).resolves.toMatchObject({ total: 3 })
  })

  it('records a fresh copy of expired content and still deduplicates consecutive copies', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      mocks.text = '重复复制的文本'
      mocks.onClipboardChange!()
      await expect(invoke('list', listQuery)).resolves.toMatchObject({ total: 1 })

      const copiedAgainAt = now + 7 * 24 * 60 * 60 * 1000
      clock.mockReturnValue(copiedAgainAt)
      mocks.onClipboardChange!()
      await expect(invoke('list', listQuery)).resolves.toMatchObject({
        total: 1,
        items: [{ timestamp: copiedAgainAt }]
      })

      clock.mockReturnValue(copiedAgainAt + 1)
      mocks.onClipboardChange!()
      await expect(invoke('list', listQuery)).resolves.toMatchObject({ total: 1 })
    } finally {
      clock.mockRestore()
    }
  })

  it('preserves repeated copies without adding duplicate history rows', async () => {
    mocks.text = '相同的两个字段'
    mocks.onClipboardChange!()
    mocks.onClipboardChange!()
    await expect(invoke('list', listQuery)).resolves.toMatchObject({
      total: 1,
      items: [{ repeatCount: 2 }]
    })
  })

  it('pastes only on demand, updates HUD previews, keeps repeats and supports back and skip', async () => {
    seed('a', { content: '一' })
    seed('b', { content: '二' })
    const ids = ['a', 'a', 'b']
    await startPasteQueue(ids, await clipboardManager.prepareTextQueue(ids), () => true)
    expect(mocks.writeText).not.toHaveBeenCalled()
    expect(mocks.hudScripts[0]).toContain('"一"')
    expect(mocks.hudScripts[0]).toContain('"1"')
    await mocks.shortcuts.get('Ctrl+V')!()
    await mocks.shortcuts.get('Ctrl+V')!()
    expect(mocks.hudScripts.at(-1)).toContain('"二"')
    expect(mocks.hudScripts.at(-1)).toContain('"（最后一项）"')
    mocks.shortcuts.get('Alt+Up')!()
    mocks.shortcuts.get('Alt+Down')!()
    await mocks.shortcuts.get('Ctrl+V')!()
    expect(mocks.writeText.mock.calls.map((call) => call[0])).toEqual(['一', '一', '二'])
    expect(mocks.simulatePaste).toHaveBeenCalledTimes(3)
    expect(mocks.shortcuts.size).toBe(0)
  })

  it('stops on focus loss, escape or external copy and preserves other shortcuts', async () => {
    seed('a', { content: '字段' })
    const ids = ['a', 'a']
    const revision = await clipboardManager.prepareTextQueue(ids)
    let focus = true
    await startPasteQueue(ids, revision, () => focus)
    focus = false
    await mocks.shortcuts.get('Ctrl+V')!()
    expect(mocks.shortcuts.size).toBe(0)
    await startPasteQueue(ids, revision, () => true)
    mocks.shortcuts.get('Escape')!()
    expect(mocks.shortcuts.size).toBe(0)
    await startPasteQueue(ids, revision, () => true)
    mocks.text = '外部复制'
    mocks.onClipboardChange!()
    await mocks.shortcuts.get('Ctrl+V')!()
    expect(mocks.shortcuts.size).toBe(0)
    expect(mocks.writeText).not.toHaveBeenCalled()
    mocks.shortcuts.set('Ctrl+V', vi.fn())
    await expect(
      startPasteQueue(ids, clipboardManager.getClipboardRevision(), () => true)
    ).rejects.toThrow('快捷键不可用')
    expect([...mocks.shortcuts.keys()]).toEqual(['Ctrl+V'])
  })

  it('keeps the editor until the Windows panel is visible and usable even if the plugin later loses focus', async () => {
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      seed('a')
      seed('b')
      mocks.frame.url = pathToFileURL(path.join(pluginPath, 'board.html')).href
      const board = { ids: ['a', 'b'], values: ['编辑后', '第二项'] }
      mocks.loadPanel.mockRejectedValueOnce(new Error('panel unavailable'))
      expect(await invoke('board', board)).toMatchObject({ success: false })
      expect(mocks.hideWindow).not.toHaveBeenCalled()
      expect(mocks.sourceFocus).toHaveBeenCalledOnce()
      expect(await invoke('board', board)).toEqual({ success: true })
      expect(mocks.showPanel.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.hideWindow.mock.invocationCallOrder[0]
      )
      expect(mocks.writeText).not.toHaveBeenCalled()
      const focus = vi.spyOn(source, 'isFocused').mockReturnValue(false)
      try {
        expect(await mocks.handlers.get('board:pick')!({ senderFrame: mocks.frame }, 0)).toBe(true)
        expect(mocks.text).toBe('编辑后')
      } finally {
        focus.mockRestore()
      }
    } finally {
      cancelPasteQueue()
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
    }
  })

  it('keeps the floating board alive across window switches and external copies, remembers position, and closes on exit', async () => {
    seed('a', { content: '初始值' })
    seed('b', { content: '端口' })
    mocks.frame.url = pathToFileURL(path.join(pluginPath, 'board.html')).href
    mocks.settings.clipboardFloatingBoardPosition = { x: 240, y: 180 }
    const ids = ['a', 'b']
    let active = true
    const values = ['地址', '3306', '地址,3306']
    await startPasteQueue(ids, await clipboardManager.prepareTextQueue(ids), () => active, {
      values,
      pluginPath
    })
    const pick = mocks.handlers.get('board:pick')!
    const event = { senderFrame: mocks.frame }
    // 验证恢复了上次保存的屏幕坐标，且不抢占全局 Ctrl+V 与 Escape。
    expect(mocks.lastWindowOptions).toMatchObject({ x: 240, y: 180 })
    expect(mocks.boardInit).toHaveBeenCalledWith('board:init', values)
    expect(mocks.shortcuts.has('Ctrl+V')).toBe(false)
    expect(mocks.shortcuts.has('Escape')).toBe(false)
    expect(await pick({ senderFrame: { ...mocks.frame } }, 1)).toBe(false)
    expect(await pick(event, 3)).toBe(false)
    expect(mocks.writeText).not.toHaveBeenCalled()
    for (const index of [1, 0, 1, 2]) expect(await pick(event, index)).toBe(true)
    expect(mocks.writeText.mock.calls.map((call) => call[0])).toEqual([
      '3306',
      '地址',
      '3306',
      '地址,3306'
    ])
    // 临时失去外部前台焦点或外部新复制时，悬浮板不会销毁；回到外部窗口后可继续点选。
    active = false
    expect(await pick(event, 0)).toBe(false)
    mocks.text = '切窗查资料顺手复制'
    mocks.onClipboardChange!()
    active = true
    expect(await pick(event, 0)).toBe(true)
    expect(mocks.simulatePaste).toHaveBeenCalledTimes(5)

    // 拖动悬浮板后防抖保存新位置。
    vi.useFakeTimers()
    try {
      mocks.panelPos = [310, 220]
      mocks.panelHandlers.get('moved')?.()
      vi.advanceTimersByTime(300)
      expect(mocks.settings.clipboardFloatingBoardPosition).toEqual({ x: 310, y: 220 })
    } finally {
      vi.useRealTimers()
    }

    // 显式点击退出后结束会话，后续点选不再触发。
    expect(await pick(event, 'exit')).toBe(false)
    expect(await pick(event, 0)).toBe(false)
    expect(mocks.shortcuts.size).toBe(0)
  })

  it('rejects mixed or missing queue items before any write', async () => {
    seed('a', { content: '文本' })
    seed('b', { type: 'image' })
    await expect(clipboardManager.prepareTextQueue(['a', 'b'])).rejects.toThrow('仅支持')
    await expect(clipboardManager.prepareTextQueue(['a', 'removed'])).rejects.toThrow('不存在')
    expect(mocks.writeText).not.toHaveBeenCalled()
  })

  it('validates every file before writing and reports failed native writes', async () => {
    const filePath = path.resolve('file-a.txt')
    const missingPath = path.resolve('file-b.txt')
    mocks.files.set(filePath, Buffer.from('a'))
    seed('files', {
      type: 'file',
      files: [
        { name: 'a', path: filePath },
        { name: 'b', path: missingPath }
      ]
    })
    await expect(invoke('use', { ids: ['files'], paste: false })).resolves.toMatchObject({
      success: false
    })
    expect(mocks.writeFiles).not.toHaveBeenCalled()
    mocks.files.set(missingPath, Buffer.from('b'))
    mocks.writeFiles.mockReturnValueOnce(false)
    await expect(invoke('use', { ids: ['files'], paste: false })).resolves.toMatchObject({
      success: false
    })
    expect(mocks.writeFiles).toHaveBeenCalledWith([filePath, missingPath])
    expect(mocks.docs.has('CLIPBOARD/files')).toBe(true)
  })

  it('removes generated orphan images after a verified empty read only', async () => {
    const name = '1000-1234abcd.png'
    const orphan = path.join(imageDir, name)
    const unrelated = path.join(imageDir, 'manual.png')
    mocks.files.set(orphan, Buffer.from('orphan'))
    mocks.files.set(unrelated, Buffer.from('manual'))
    mocks.readDir.mockResolvedValue([name, 'manual.png'])
    try {
      mocks.readStrict.mockImplementationOnce(() => {
        throw new Error('read failed')
      })
      await expect(clipboardManager['cleanUnreferencedImages']()).rejects.toThrow('read failed')
      expect(mocks.files.has(orphan)).toBe(true)

      await clipboardManager['cleanUnreferencedImages']()
      expect(mocks.files.has(orphan)).toBe(false)
      expect(mocks.files.has(unrelated)).toBe(true)
    } finally {
      mocks.readDir.mockResolvedValue([])
    }
  })

  it('lets a mutation proceed while a history list waits on an external file', async () => {
    const filePath = path.resolve('slow-file.txt')
    seed('file', { type: 'file', files: [{ name: 'slow-file.txt', path: filePath }] })
    let releaseAccess = (): void => {}
    const pendingAccess = new Promise<void>((resolve) => {
      releaseAccess = resolve
    })
    mocks.access.mockReturnValueOnce(pendingAccess)
    const listing = invoke('list', listQuery)
    await vi.waitFor(() => expect(mocks.access).toHaveBeenCalledWith(filePath))

    const deletion = invoke('delete', { ids: ['file'] })
    try {
      await vi.waitFor(() => expect(mocks.remove).toHaveBeenCalledWith('CLIPBOARD/file'), {
        timeout: 500
      })
    } finally {
      releaseAccess()
    }
    await expect(deletion).resolves.toEqual({ success: true, count: 1 })
    await expect(listing).resolves.toMatchObject({ success: true, total: 1 })
  })

  it.skipIf(!['win32', 'darwin'].includes(process.platform))(
    'waits for modifiers, checks the actual foreground, and only pastes verified content',
    async () => {
      seed('ready')
      mocks.waitForModifierKeysReleased.mockResolvedValueOnce(false)
      await expect(invoke('use', { ids: ['ready'], paste: true })).resolves.toMatchObject({
        success: false
      })
      expect(mocks.writeText).not.toHaveBeenCalled()
      mocks.getActiveWindow.mockReturnValueOnce(null)
      mocks.restorePreviousWindow.mockResolvedValueOnce(false)
      await expect(invoke('use', { ids: ['ready'], paste: true })).resolves.toMatchObject({
        success: false,
        reason: expect.stringContaining('可手动粘贴')
      })
      expect(mocks.hideWindow).not.toHaveBeenCalled()
      expect(mocks.simulatePaste).not.toHaveBeenCalled()

      await expect(invoke('use', { ids: ['ready'], paste: true })).resolves.toEqual({
        success: true,
        pasted: true
      })
      expect(mocks.simulatePaste).toHaveBeenCalledOnce()
      expect(mocks.hideWindow).toHaveBeenCalledWith(false)
      expect(mocks.docs.has('CLIPBOARD/ready')).toBe(true)
    }
  )
})
