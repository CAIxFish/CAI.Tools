import { beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { DbDoc } from '../../src/main/core/lmdb/types'

vi.mock('../../resources/preload.js?asset', () => ({ default: 'fixture-preload.js' }))

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  docs: new Map<string, DbDoc>(),
  files: new Map<string, Buffer>(),
  text: '',
  image: null as Buffer | null,
  imageWidth: 400,
  imageHeight: 200,
  thumbPng: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jk1sAAAAASUVORK5CYII=',
    'base64'
  ),
  onClipboardChange: null as (() => void) | null,
  onWindowChange: null as ((info: any) => void) | null,
  readImage: vi.fn(),
  writeText: vi.fn(),
  writeImage: vi.fn(),
  writeFiles: vi.fn(() => true),
  sendToPlugin: vi.fn(),
  activateWindow: vi.fn(() => true),
  activateWindowByHwnd: vi.fn(() => null as boolean | null),
  isAnyModifierKeyPressed: vi.fn(() => null as boolean | null),
  getActiveWindow: vi.fn(),
  getPreviousActiveWindow: vi.fn(),
  restorePreviousWindow: vi.fn(),
  simulatePaste: vi.fn(() => true),
  waitForModifierKeysReleased: vi.fn().mockResolvedValue(true),
  hideWindow: vi.fn(),
  pluginInfo: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
  allDocs: vi.fn(),
  dbRevision: 0,
  dbPut: vi.fn()
}))

const fullPng = Buffer.concat([mocks.thumbPng, Buffer.alloc(256, 0x41)])

/**
 * 构造支持 resize 的模拟 NativeImage 对象。
 * @param value 图片二进制内容。
 * @returns 测试用模拟图片对象。
 */
function createMockImage(value: Buffer | null): {
  isEmpty: () => boolean
  getSize: () => { width: number; height: number }
  toPNG: () => Buffer
  resize: () => { isEmpty: () => boolean; toPNG: () => Buffer }
} {
  return {
    isEmpty: () => value === null,
    getSize: () => ({ width: mocks.imageWidth, height: mocks.imageHeight }),
    toPNG: () => value ?? Buffer.alloc(0),
    resize: () => ({
      isEmpty: () => false,
      toPNG: () => mocks.thumbPng
    })
  }
}

vi.mock('electron', () => ({
  app: { once: vi.fn() },
  screen: {
    getCursorScreenPoint: vi.fn(),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } })
  },
  BrowserWindow: class {},
  globalShortcut: { register: vi.fn(), unregister: vi.fn(), isRegistered: vi.fn(() => false) },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => Promise<any>) =>
      mocks.handlers.set(channel, handler)
  },
  clipboard: {
    has: () => false,
    readText: () => mocks.text,
    readImage: () => {
      mocks.readImage()
      return createMockImage(mocks.image)
    },
    writeText: mocks.writeText,
    writeImage: mocks.writeImage
  },
  nativeImage: {
    createFromBuffer: vi.fn((buf: Buffer) => createMockImage(buf))
  }
}))

vi.mock('fs', () => ({
  existsSync: (filePath: string) => mocks.files.has(filePath),
  promises: {
    mkdir: vi.fn(),
    writeFile: async (filePath: string, data: Buffer | string) => {
      mocks.files.set(filePath, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'))
    },
    readdir: async () => [],
    access: async (filePath: string) => {
      if (!mocks.files.has(filePath)) throw new Error('ENOENT')
    },
    lstat: async (filePath: string) => {
      const bytes = mocks.files.get(filePath)
      if (!bytes) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return { size: bytes.length, isFile: () => true }
    },
    readFile: async (filePath: string, encoding?: string) => {
      const bytes = mocks.files.get(filePath)
      if (!bytes) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return encoding === 'utf8' ? bytes.toString('utf8') : bytes
    },
    unlink: async (filePath: string) => {
      mocks.files.delete(filePath)
    }
  }
}))

vi.mock('../../src/main/utils/clipboardFiles', () => ({
  hasClipboardFiles: () => false,
  readClipboardFiles: () => [],
  writeClipboardFiles: mocks.writeFiles
}))

vi.mock('../../src/main/utils/windowsSensitiveClipboard', () => ({
  WINDOWS_CLIPBOARD_EXCLUDE_FORMAT: 'ExcludeClipboardContentFromMonitorProcessing',
  updateWindowsSensitiveClipboard: vi.fn(() => true)
}))

vi.mock('../../src/main/core/lmdb/lmdbInstance', () => ({
  default: {
    getRevision: () => mocks.dbRevision,
    scanDocs: () => [...mocks.docs.values()],
    promises: {
      put: mocks.put,
      remove: mocks.remove,
      allDocs: mocks.allDocs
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
    start(callback: (info: any) => void): void {
      mocks.onWindowChange = callback
    }
  },
  WindowManager: {
    getActiveWindow: mocks.getActiveWindow,
    activateWindow: mocks.activateWindow,
    activateWindowByHwnd: mocks.activateWindowByHwnd,
    isAnyModifierKeyPressed: mocks.isAnyModifierKeyPressed,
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
  getClipboardPath: () => path.resolve('.test-tmp', 'clipboard-opt-mock')
}))

vi.mock('../../src/main/api', () => ({
  default: { dbGet: () => ({}), dbPut: mocks.dbPut }
}))

vi.mock('../../src/main/api/shared/database', () => ({
  default: { dbGet: () => null }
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

import clipboardManager from '../../src/main/managers/clipboardManager'
import { registerClipboardHistoryIPC } from '../../src/main/core/clipboardHistory/ipc'

const pluginPath = path.resolve('internal-plugins', 'clipboard-history', 'public')
const entryUrl = pathToFileURL(path.join(pluginPath, 'index.html')).href
const trustedFrame = { url: entryUrl }
const trustedSource = {
  mainFrame: trustedFrame,
  isDestroyed: () => false,
  isFocused: () => true,
  focus: vi.fn(),
  once: vi.fn(),
  send: mocks.sendToPlugin
}
const trustedEvent = { sender: trustedSource, senderFrame: trustedFrame }
const listQuery = { view: 'history', type: 'all', query: '', offset: 0, limit: 50 }

/**
 * 调用剪贴板历史 IPC 处理器。
 * @param operation 操作名。
 * @param payload 参数对象。
 * @returns IPC 执行结果。
 */
function invoke(operation: string, payload?: unknown): Promise<any> {
  return mocks.handlers.get('clipboard-history:invoke')!(trustedEvent, operation, payload)
}

describe('clipboard optimizations', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.handlers.clear()
    mocks.docs.clear()
    mocks.files.clear()
    mocks.text = ''
    mocks.image = null
    mocks.imageWidth = 400
    mocks.imageHeight = 200
    mocks.pluginInfo.mockReturnValue({
      name: 'clipboard-history',
      path: pluginPath,
      isBundledInternal: true
    })
    mocks.put.mockImplementation(async (doc: DbDoc) => {
      mocks.docs.set(doc._id, doc)
      mocks.dbRevision++
      return { ok: true }
    })
    mocks.remove.mockImplementation(async (id: string) => {
      const ok = mocks.docs.delete(id)
      if (ok) mocks.dbRevision++
      return { ok }
    })
    mocks.allDocs.mockImplementation(async (key: string | string[]) => {
      if (Array.isArray(key)) return key.flatMap((id) => mocks.docs.get(id) ?? [])
      return [...mocks.docs.values()].filter((doc) => doc._id.startsWith(key))
    })
    mocks.dbRevision++
    mocks.dbPut.mockReturnValue({ ok: true })
    mocks.writeText.mockImplementation((text: string) => {
      mocks.text = text
    })
    ;(clipboardManager as any).lastSavedHash = null
    ;(clipboardManager as any).lastSavedId = ''
    ;(clipboardManager as any).lastSavedAt = 0
    ;(clipboardManager as any).hashIndex.clear()
    ;(clipboardManager as any).historyWrites = []
    clipboardManager.updateConfig({ maxItems: 1000 })
    await clipboardManager.updateHistorySettings({ paused: false })
    registerClipboardHistoryIPC({ getPluginInfoByWebContents: mocks.pluginInfo })
  })

  it('externalizes large >1MB text to managed files, supports full-text search, on-demand load, write-back and cleanup', async () => {
    const tailMarker = 'UNIQUE_TAIL_TOKEN_AFTER_1MB'
    const largeText = `${'A'.repeat(1_100_000)}\n${tailMarker}`
    mocks.text = largeText
    await (clipboardManager as any).handleClipboardChange()

    const listed = await invoke('list', listQuery)
    expect(listed.success).toBe(true)
    expect(listed.total).toBe(1)
    const entry = listed.items[0]
    expect(entry.available).toBe(true)
    expect(entry.contentTruncated).toBe(true)
    expect(entry.content.length).toBeLessThanOrEqual(16384)

    // LMDB 文档仅存外置路径与预览，不包含百万字符正文。
    const savedDoc = mocks.docs.get(`CLIPBOARD/${entry.id}`) as any
    expect(savedDoc.content).toBeUndefined()
    expect(typeof savedDoc.textPath).toBe('string')
    expect(mocks.files.has(savedDoc.textPath)).toBe(true)

    // 搜索位于 1MB 之后的关键词依然命中。
    const searched = await invoke('list', { ...listQuery, query: tailMarker })
    expect(searched.total).toBe(1)
    expect(searched.items[0].id).toBe(entry.id)

    // 按需全文接口和写回剪贴板均返回完整原文。
    const full = await invoke('text', { id: entry.id })
    expect(full).toEqual({ success: true, content: largeText })

    mocks.text = ''
    await expect(invoke('use', { ids: [entry.id], paste: false })).resolves.toEqual({
      success: true,
      pasted: false
    })
    expect(mocks.writeText).toHaveBeenCalledWith(largeText)

    // 删除记录时同步清理外置大文本文件。
    await invoke('delete', { ids: [entry.id] })
    expect(mocks.files.has(savedDoc.textPath)).toBe(false)
  })

  it('skips clipboard.readImage when non-whitespace text is present', async () => {
    mocks.text = 'rich text from Office'
    mocks.image = fullPng
    await (clipboardManager as any).handleClipboardChange()

    expect(mocks.readImage).not.toHaveBeenCalled()
    const listed = await invoke('list', listQuery)
    expect(listed.total).toBe(1)
    expect(listed.items[0].type).toBe('text')
  })

  it('merges non-consecutive duplicates (A -> B -> A) to top while preserving favorite and reusing image file', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(now)
      mocks.text = 'alpha'
      await (clipboardManager as any).handleClipboardChange()

      const firstList = await invoke('list', listQuery)
      const alphaId = firstList.items[0].id
      await invoke('favorite', { ids: [alphaId], favorite: true })

      clock.mockReturnValue(now + 1000)
      mocks.text = 'beta'
      await (clipboardManager as any).handleClipboardChange()

      clock.mockReturnValue(now + 2000)
      mocks.text = 'alpha'
      await (clipboardManager as any).handleClipboardChange()

      const afterTextMerge = await invoke('list', listQuery)
      expect(afterTextMerge.total).toBe(2)
      expect(afterTextMerge.items[0]).toMatchObject({
        id: alphaId,
        favorite: true,
        timestamp: now + 2000
      })

      // 图片 A -> 文本 C -> 图片 A 应复用原托管图片文件而非额外落盘。
      clock.mockReturnValue(now + 3000)
      mocks.text = ''
      mocks.image = fullPng
      await (clipboardManager as any).handleClipboardChange()
      const fileCountAfterFirstImage = mocks.files.size

      clock.mockReturnValue(now + 4000)
      mocks.image = null
      mocks.text = 'gamma'
      await (clipboardManager as any).handleClipboardChange()

      clock.mockReturnValue(now + 5000)
      mocks.text = ''
      mocks.image = fullPng
      await (clipboardManager as any).handleClipboardChange()
      expect(mocks.files.size).toBe(fileCountAfterFirstImage)
    } finally {
      clock.mockRestore()
    }
  })

  it('generates and serves lightweight thumbnails separately from full previews', async () => {
    mocks.image = fullPng
    await (clipboardManager as any).handleClipboardChange()

    const listed = await invoke('list', listQuery)
    expect(listed.total).toBe(1)
    const id = listed.items[0].id

    const thumb = await invoke('thumbnail', { id })
    const preview = await invoke('preview', { id })
    expect(thumb.success).toBe(true)
    expect(preview.success).toBe(true)
    expect(thumb.dataUrl).toBe(`data:image/png;base64,${mocks.thumbPng.toString('base64')}`)
    expect(preview.dataUrl).toBe(`data:image/png;base64,${fullPng.toString('base64')}`)
  })

  it('supports multi-word AND search across content and appName, and pushes live change notifications', async () => {
    // 先调用 list 注册可信插件视图订阅。
    await invoke('list', listQuery)
    mocks.sendToPlugin.mockClear()

    mocks.onWindowChange?.({ app: 'VSCode', pid: 1234 })
    mocks.text = 'deploy production cluster'
    await (clipboardManager as any).handleClipboardChange()

    expect(mocks.sendToPlugin).toHaveBeenCalledWith('clipboard-history:changed')

    const matched = await invoke('list', { ...listQuery, query: 'vscode cluster' })
    expect(matched.total).toBe(1)
    const missed = await invoke('list', { ...listQuery, query: 'vscode staging' })
    expect(missed.total).toBe(0)
  })

  it('suppresses only matching self-writes without swallowing unrelated external copies', async () => {
    clipboardManager.suppressNextWrite('text', 'self-written-text')

    mocks.text = 'external-copy'
    await (clipboardManager as any).handleClipboardChange()
    expect((await invoke('list', listQuery)).total).toBe(1)

    mocks.text = 'self-written-text'
    await (clipboardManager as any).handleClipboardChange()
    expect((await invoke('list', listQuery)).total).toBe(1)
  })

  it('reuses in-memory index with zero allDocs rescans and keeps lazy trigram search exact across short terms and deletions', async () => {
    for (const text of ['go runtime', 'kubernetes cluster', 'redis cache']) {
      mocks.text = text
      await (clipboardManager as any).handleClipboardChange()
    }
    // 预热完成后再次查询、搜索和按 ID 读取都不应触发全表 allDocs。
    const first = await invoke('list', listQuery)
    expect(first.total).toBe(3)
    mocks.allDocs.mockClear()

    const again = await invoke('list', listQuery)
    expect(again.total).toBe(3)
    const shortTerm = await invoke('list', { ...listQuery, query: 'go' })
    expect(shortTerm.total).toBe(1)
    expect(shortTerm.items[0].content).toBe('go runtime')
    const trigramHit = await invoke('list', { ...listQuery, query: 'cluster' })
    expect(trigramHit.total).toBe(1)
    const trigramMiss = await invoke('list', { ...listQuery, query: 'zzz_missing' })
    expect(trigramMiss.total).toBe(0)
    const byId = await clipboardManager.getItemById(trigramHit.items[0].id)
    expect(byId?.content).toBe('kubernetes cluster')
    expect(mocks.allDocs).not.toHaveBeenCalled()

    // 删除后立即从检索结果排除，不产生过期幽灵命中。
    await invoke('delete', { ids: [trigramHit.items[0].id] })
    const afterDelete = await invoke('list', { ...listQuery, query: 'cluster' })
    expect(afterDelete.total).toBe(0)
  })

  it('evicts oldest regular items via O(1) head pointer at maxItems cap while keeping favorites', async () => {
    clipboardManager.updateConfig({ maxItems: 3 })
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(now)
      mocks.text = 'pinned-oldest'
      await (clipboardManager as any).handleClipboardChange()
      const favId = (await invoke('list', listQuery)).items[0].id
      await invoke('favorite', { ids: [favId], favorite: true })

      for (let i = 1; i <= 5; i++) {
        clock.mockReturnValue(now + i * 1000)
        mocks.text = `regular-${i}`
        await (clipboardManager as any).handleClipboardChange()
      }

      const listed = await invoke('list', listQuery)
      // 保留 1 条收藏 + 最新 3 条普通记录（regular-3, regular-4, regular-5）。
      expect(listed.total).toBe(4)
      expect(listed.items.map((item: any) => item.content)).toEqual([
        'regular-5',
        'regular-4',
        'regular-3',
        'pinned-oldest'
      ])
    } finally {
      clock.mockRestore()
    }
  })
})
