import { createHash, randomBytes, randomUUID } from 'crypto'
import { clipboard, nativeImage, type NativeImage } from 'electron'
import { existsSync, promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import api from '../api'
import databaseAPI from '../api/shared/database'
import { HOST_STORAGE_KEYS } from '../../shared/storageKeys'
import { getClipboardPath } from '../core/appData/appDataPaths'
import lmdbInstance from '../core/lmdb/lmdbInstance'
import type { DbDoc } from '../core/lmdb/types'
import { shouldMarkClipboardItemPrivate } from '../core/mcp/mcpDataGuard'
import ClipboardMonitor, { WindowManager, WindowMonitor } from '../core/native'
import { hasClipboardFiles, readClipboardFiles, writeClipboardFiles } from '../utils/clipboardFiles'
import { sleep } from '../utils/common'
import {
  updateWindowsSensitiveClipboard,
  WINDOWS_CLIPBOARD_EXCLUDE_FORMAT
} from '../utils/windowsSensitiveClipboard'
import pluginManager from './pluginManager'

type ClipboardType = 'text' | 'image' | 'file'
type AssetKind = 'image' | 'text' | 'thumb'
type FileItem = { path: string; name: string; isDirectory: boolean }
export type LastCopiedContent = {
  type: ClipboardType
  data: string | FileItem[]
  timestamp: number
  sequence: number
}
export type ClipboardWriteContentData =
  | { type: 'text'; content: string }
  | { type: 'image'; content: string }
  | { type: 'file'; content: string | string[] }
export interface ClipboardHistoryQuery {
  view: 'history' | 'favorites'
  type: 'all' | ClipboardType
  query: string
  offset: number
  limit: number
}
interface ClipboardItem {
  id: string
  type: ClipboardType
  timestamp: number
  hash: string
  appName?: string
  bundleId?: string
  content?: string
  textPath?: string
  textBytes?: number
  textSnippet?: string
  files?: FileItem[]
  imagePath?: string
  imageBytes?: number
  thumbnailPath?: string
  resolution?: string
  preview?: string
  favorite?: boolean
  private?: boolean
}
type Captured =
  | { type: 'text'; data: string }
  | { type: 'image'; data: Buffer; resolution: string; image?: NativeImage }
  | { type: 'file'; data: FileItem[] }
interface ClipboardHistoryEntry {
  repeatCount?: number
  id: string
  type: ClipboardType
  timestamp: number
  favorite: boolean
  available: boolean
  preview?: string
  content?: string
  contentTruncated?: boolean
  appName?: string
  files?: (FileItem & { exists: boolean })[]
  resolution?: string
}
type PasteAction = { canPaste: () => boolean; paste: (isCurrent: () => boolean) => Promise<void> }
type WindowInfo = {
  app?: string
  bundleId?: string
  pid?: number
  title?: string
  className?: string
  hwnd?: number
  [k: string]: unknown
}
type Config = { maxItems: number; maxImageSize: number; maxTotalImageSize: number }
type Suppressed = { type: ClipboardType; hash: string; expiresAt: number }
interface IndexedItem {
  item: ClipboardItem
  metaSearch?: string
  bodySearch?: string
  indexed?: 1 | 2 // undefined=惰性未建, 1=倒排表, 2=超上限回退
  assetExists?: boolean
}

export class ClipboardHistoryError extends Error {}

const RETENTION_DAYS = 7
const RETENTION_MS = RETENTION_DAYS * 86400_000
const TEXT_INLINE_MAX = 64 << 10
const TEXT_HARD_MAX = 10 << 20
const LIST_PREVIEW_CHARS = 16384
const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex')
const MAC_EXCLUDE = ['org.nspasteboard.ConcealedType', 'org.nspasteboard.TransientType']
const ASSETS: Record<AssetKind, { ext: string; field: keyof ClipboardItem; pattern: RegExp }> = {
  image: { ext: '.png', field: 'imagePath', pattern: /^\d+-[0-9a-f]{8}\.png$/i },
  text: { ext: '.txt', field: 'textPath', pattern: /^\d+-[0-9a-f]{8}\.txt$/i },
  thumb: { ext: '.png', field: 'thumbnailPath', pattern: /^\d+-[0-9a-f]{8}\.png$/i }
}

/**
 * 判断非收藏记录是否已满七天保留期。
 * @param item 历史记录。
 * @param now 当前时间戳。
 * @returns 已过期返回 true。
 */
const isExpired = (item: ClipboardItem, now: number): boolean =>
  item.favorite !== true && now - item.timestamp >= RETENTION_MS

/**
 * 安全截取前缀并去除末尾孤立高代理项。
 * @param text 原始文本。
 * @param limit 最大字符数。
 * @returns 安全前缀文本。
 */
const sliceSafe = (text: string, limit: number): string =>
  text.length <= limit ? text : text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')

/**
 * 升序比较记录（timestamp 升序、id 降序）。
 * @param a 记录 A。
 * @param b 记录 B。
 * @returns 升序比较值。
 */
const cmpAsc = (a: ClipboardItem, b: ClipboardItem): number =>
  a.timestamp !== b.timestamp ? a.timestamp - b.timestamp : a.id === b.id ? 0 : a.id > b.id ? -1 : 1

/**
 * 计算三个连续 UTF-16 码元的 32 位哈希键。
 * @param s 小写文本。
 * @param i 起始下标。
 * @returns 32 位整数哈希。
 */
const triHash = (s: string, i: number): number =>
  (Math.imul(s.charCodeAt(i), 1000003) ^
    Math.imul(s.charCodeAt(i + 1), 1009) ^
    s.charCodeAt(i + 2)) |
  0

/**
 * 并发探测外部文件列表的存在状态。
 * @param files 文件列表。
 * @returns 带 exists 标记的文件列表。
 */
const withExists = (files: FileItem[]): Promise<(FileItem & { exists: boolean })[]> =>
  Promise.all(
    files.map(async (f) => ({
      ...f,
      exists: await fs.access(f.path).then(
        () => true,
        () => false
      )
    }))
  )

class ClipboardManager {
  private isRunning = false
  private config: Config = { maxItems: 1000, maxImageSize: 10 << 20, maxTotalImageSize: 500 << 20 }
  private paused = false
  private readonly DB_BUCKET = 'CLIPBOARD'
  private readonly DIRS: Record<AssetKind, string>
  private currentWindow: WindowInfo | null = null
  private clipboardMonitor = new ClipboardMonitor()
  private windowMonitor = new WindowMonitor()
  private lastCopiedContent: LastCopiedContent | null = null
  private lastCopiedSequence = 0
  private lastSavedHash: string | null = null
  private lastSavedAt = 0
  private lastSavedId = ''
  private repeats = new Map<string, { count: number; at: number }>()
  private externalRevision = 0
  // 升序头指针队列 + 惰性 Trigram 倒排索引 + O(1) 容量计数器
  private sorted: IndexedItem[] = []
  private sortedHead = 0
  private byId = new Map<string, IndexedItem>()
  private hashIndex = new Map<string, string>()
  private trigramPostings = new Map<number, Set<IndexedItem>>()
  private trigramOverflow = new Set<IndexedItem>()
  private unindexedForSearch = new Set<IndexedItem>()
  private externalTextItems = new Set<IndexedItem>()
  private deadTrigrams = 0
  private indexRevision = -1
  private regularCount = 0
  private regularImageBytes = 0
  private oldestRegularTs = Infinity
  private hasUnmeasuredImages = false
  private historyQueue: Promise<void> = Promise.resolve()
  private pendingWrites = 0
  private historyWrites: Suppressed[] = []
  private windowsSensitiveWrite: { sha256: string; marker: Buffer } | null = null
  private mcpGuardCache: { value: unknown; expiresAt: number } | null = null
  private updateListeners = new Set<() => void>()
  private cancelWatchTimeout: ReturnType<typeof setTimeout> | null = null

  constructor() {
    const base = getClipboardPath()
    this.DIRS = {
      image: path.join(base, 'images'),
      text: path.join(base, 'texts'),
      thumb: path.join(base, 'thumbs')
    }
    this.init()
  }

  /**
   * 订阅历史变更事件，供常驻页面自动刷新。
   * @param listener 变更回调。
   * @returns 取消订阅函数。
   */
  public onHistoryUpdated(listener: () => void): () => void {
    this.updateListeners.add(listener)
    return () => void this.updateListeners.delete(listener)
  }

  /**
   * 初始化托管目录、原生监听、孤儿清理与内存索引。
   * @returns 初始化完成后的 Promise。
   */
  private async init(): Promise<void> {
    await Promise.all(Object.values(this.DIRS).map((d) => fs.mkdir(d, { recursive: true })))
    try {
      this.paused = api.dbGet('settings-general')?.clipboardHistoryPaused === true
    } catch (e) {
      console.error('[Clipboard] 加载剪贴板配置失败:', e)
    }
    this.clipboardMonitor.start(() => !this.cancelWatchTimeout && void this.handleClipboardChange())
    this.windowMonitor.start((info) => {
      if (info.app !== 'explorer.exe' || info.className !== 'Shell_TrayWnd')
        this.currentWindow = { ...info }
    })
    this.isRunning = true

    void this.enqueueHistory(async () => {
      for (const k of ['image', 'text', 'thumb'] as const) await this.cleanUnreferencedImages(k)
      await this.ensureIndex()
      await this.maintainIndex(true)
      const now = Date.now()
      for (let i = this.sorted.length - 1; i >= this.sortedHead && !this.lastSavedHash; i--) {
        const it = this.sorted[i].item
        if (!isExpired(it, now))
          [this.lastSavedId, this.lastSavedHash, this.lastSavedAt] = [it.id, it.hash, it.timestamp]
      }
    }).catch((e) => console.error('[Clipboard] 初始化历史清理失败:', e))
  }

  /**
   * 获取当前前台窗口信息。
   * @returns 窗口信息或 null。
   */
  public getCurrentWindow(): WindowInfo | null {
    return this.currentWindow
  }

  /**
   * 激活目标外部应用窗口，Windows 优先按精确 HWND 激活并回退 PID。
   * @param info 窗口信息。
   * @returns 激活成功返回 true。
   */
  public activateApp(info: WindowInfo): boolean {
    try {
      if (os.platform() === 'win32') {
        const byHwnd = info.hwnd && WindowManager.activateWindowByHwnd?.(info.hwnd)
        if (typeof byHwnd === 'boolean') return byHwnd
        return info.pid ? WindowManager.activateWindow(info.pid) : false
      }
      return info.bundleId ? WindowManager.activateWindow(info.bundleId) : false
    } catch (e) {
      console.error('[Clipboard] 激活应用失败:', e)
      return false
    }
  }

  /**
   * 暂停剪贴板监听 300ms（兼容旧调用）。
   * @returns 无返回值。
   */
  public temporaryCancelWatch(): void {
    if (this.cancelWatchTimeout) clearTimeout(this.cancelWatchTimeout)
    this.cancelWatchTimeout = setTimeout(() => (this.cancelWatchTimeout = null), 300)
  }

  /**
   * 按内容指纹抑制宿主自身触发的下一次剪贴板事件。
   * @param type 内容类型。
   * @param data 写入内容。
   * @param ttlMs 有效期（毫秒）。
   * @returns 抑制令牌。
   */
  public suppressNextWrite(
    type: ClipboardType,
    data: string | Buffer | FileItem[] | string[],
    ttlMs = 3000
  ): Suppressed {
    const now = Date.now()
    this.historyWrites = this.historyWrites.filter((i) => i.expiresAt >= now)
    const entry = { type, hash: this.getContentHash(type, data), expiresAt: now + ttlMs }
    this.historyWrites.push(entry)
    if (this.historyWrites.length > 16) this.historyWrites.splice(0, this.historyWrites.length - 16)
    return entry
  }

  /**
   * 消费或撤销匹配的自写抑制令牌。
   * @param target 令牌或指纹。
   * @param now 当前时间戳。
   * @returns 命中并移除返回 true。
   */
  private consumeSuppressed(
    target: Suppressed | { type: ClipboardType; hash: string },
    now: number
  ): boolean {
    if (!this.historyWrites.length) return false
    this.historyWrites = this.historyWrites.filter((i) => i.expiresAt >= now)
    const idx =
      'expiresAt' in target
        ? this.historyWrites.indexOf(target)
        : this.historyWrites.findIndex((i) => i.type === target.type && i.hash === target.hash)
    if (idx < 0) return false
    this.historyWrites.splice(idx, 1)
    return true
  }

  /**
   * 更新容量配置。
   * @param config 覆盖配置。
   * @returns 无返回值。
   */
  public updateConfig(config: Partial<Config>): void {
    this.config = { ...this.config, ...config }
  }

  /**
   * 串行执行写操作与维护任务；无排队时同步启动以省去额外 microtask 调度。
   * @param op 待执行任务。
   * @returns 任务结果。
   */
  private enqueueHistory<T>(op: () => Promise<T>): Promise<T> {
    const direct = this.pendingWrites === 0
    this.pendingWrites++
    const run = (): Promise<T> => {
      try {
        return op()
      } catch (e) {
        return Promise.reject(e)
      }
    }
    const res = (direct ? run() : this.historyQueue.then(run)).finally(() => this.pendingWrites--)
    this.historyQueue = res.then(
      () => undefined,
      () => undefined
    )
    return res
  }

  /**
   * 读取底层数据库修订号（测试替身不支持时返回 null）。
   * @returns 修订号或 null。
   */
  private dbRev(): number | null {
    const fn = (lmdbInstance as unknown as { getRevision?: () => number }).getRevision
    return typeof fn === 'function' ? fn.call(lmdbInstance) : null
  }

  /**
   * 将 LMDB 文档转为内部记录对象。
   * @param doc LMDB 文档。
   * @returns 历史记录对象。
   */
  private docToItem(doc: DbDoc): ClipboardItem {
    return { ...doc, id: doc._id.slice(this.DB_BUCKET.length + 1) } as unknown as ClipboardItem
  }

  /**
   * 登记索引项的辅助映射与 O(1) 容量计数。
   * @param e 索引项。
   * @param overwriteHash 是否覆盖已有哈希映射。
   * @returns 无返回值。
   */
  private trackEntry(e: IndexedItem, overwriteHash: boolean): void {
    const { item } = e
    this.byId.set(item.id, e)
    const k = `${item.type}:${item.hash}`
    if (overwriteHash || !this.hashIndex.has(k)) this.hashIndex.set(k, item.id)
    this.unindexedForSearch.add(e)
    if (item.type === 'text' && this.isOwned(item.textPath, 'text')) this.externalTextItems.add(e)
    if (item.favorite !== true) {
      this.regularCount++
      if (item.timestamp < this.oldestRegularTs) this.oldestRegularTs = item.timestamp
      if (item.type === 'image' && this.isOwned(item.imagePath, 'image')) {
        if (typeof item.imageBytes === 'number') this.regularImageBytes += item.imageBytes
        else this.hasUnmeasuredImages = true
      }
    }
  }

  /**
   * 同步内存有序索引与底层存储；修订号命中时零扫库零反序列化。
   * @returns 同步完成后的 Promise。
   */
  private async ensureIndex(): Promise<void> {
    const rev = this.dbRev()
    if (rev !== null && rev === this.indexRevision) return
    const docs = await lmdbInstance.promises.allDocs(`${this.DB_BUCKET}/`)
    const entries: IndexedItem[] = docs
      .map((d) => ({ item: this.docToItem(d) }))
      .sort((a, b) => cmpAsc(a.item, b.item))
    this.sorted = entries
    this.sortedHead = this.deadTrigrams = this.regularCount = this.regularImageBytes = 0
    this.oldestRegularTs = Infinity
    this.hasUnmeasuredImages = false
    for (const c of [
      this.byId,
      this.hashIndex,
      this.trigramPostings,
      this.trigramOverflow,
      this.unindexedForSearch,
      this.externalTextItems
    ]) {
      c.clear()
    }
    for (let i = entries.length - 1; i >= 0; i--) this.trackEntry(entries[i], false)
    this.indexRevision = rev ?? -1
  }

  /**
   * 惰性构建小写检索串与 Trigram 倒排表，并按需回收墓碑，保证采集零搜索索引开销。
   * @returns 无返回值。
   */
  private flushSearchIndex(): void {
    // 墓碑达到阈值时在搜索期一次性重置倒排表，不拖慢采集热路径。
    if (this.deadTrigrams >= 128) {
      this.trigramPostings.clear()
      this.trigramOverflow.clear()
      this.deadTrigrams = 0
      this.unindexedForSearch = new Set(this.byId.values())
      for (const e of this.unindexedForSearch) e.indexed = undefined
    }
    if (!this.unindexedForSearch.size) return
    const grams = new Set<number>()
    for (const e of this.unindexedForSearch) {
      const { item } = e
      e.metaSearch ??=
        `${item.appName ?? ''} ${item.preview ?? ''} ${item.files?.map((f) => `${f.name} ${f.path}`).join(' ') ?? ''}`.toLowerCase()
      e.bodySearch ??= (item.content ?? item.textSnippet ?? '').toLowerCase()
      grams.clear()
      for (const s of [e.metaSearch, e.bodySearch]) {
        for (let i = 0, n = s.length - 2; i < n && grams.size <= 2048; i++) grams.add(triHash(s, i))
      }
      if (grams.size > 2048) {
        e.indexed = 2
        this.trigramOverflow.add(e)
      } else {
        e.indexed = 1
        for (const g of grams) {
          let set = this.trigramPostings.get(g)
          if (!set) this.trigramPostings.set(g, (set = new Set()))
          set.add(e)
        }
      }
    }
    this.unindexedForSearch.clear()
  }

  /**
   * O(1) 向升序队列追加或更新记录，倒排表留到首次搜索惰性构建。
   * @param item 已持久化记录。
   * @param assetExists 可选托管文件存在缓存。
   * @returns 无返回值。
   */
  private upsertIndex(item: ClipboardItem, assetExists?: boolean): void {
    if (this.byId.has(item.id)) this.removeFromIndex(item.id)
    const entry: IndexedItem = { item, assetExists }
    this.trackEntry(entry, true)
    const len = this.sorted.length
    if (len === this.sortedHead || cmpAsc(this.sorted[len - 1].item, item) <= 0) {
      this.sorted.push(entry)
    } else {
      let [lo, hi] = [this.sortedHead, len]
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (cmpAsc(this.sorted[mid].item, item) <= 0) lo = mid + 1
        else hi = mid
      }
      this.sorted.splice(lo, 0, entry)
    }
    this.indexRevision = this.dbRev() ?? -1
  }

  /**
   * 均摊 O(1) 移除索引记录：队头推进免数组搬移，倒排表采用墓碑延迟回收。
   * @param id 记录 ID。
   * @param knownIdx 可选数组下标。
   * @returns 无返回值。
   */
  private removeFromIndex(id: string, knownIdx?: number): void {
    const e = this.byId.get(id)
    if (!e) return
    this.byId.delete(id)
    this.unindexedForSearch.delete(e)
    this.externalTextItems.delete(e)
    if (e.indexed === 2) this.trigramOverflow.delete(e)
    else if (e.indexed === 1) this.deadTrigrams++
    const { item } = e
    if (this.hashIndex.get(`${item.type}:${item.hash}`) === id)
      this.hashIndex.delete(`${item.type}:${item.hash}`)
    if (item.favorite !== true) {
      this.regularCount = Math.max(0, this.regularCount - 1)
      if (this.regularCount === 0) this.oldestRegularTs = Infinity
      if (item.type === 'image' && typeof item.imageBytes === 'number') {
        this.regularImageBytes = Math.max(0, this.regularImageBytes - item.imageBytes)
      }
    }
    const idx =
      knownIdx !== undefined && this.sorted[knownIdx] === e
        ? knownIdx
        : this.sorted.indexOf(e, this.sortedHead)
    if (idx === this.sortedHead) {
      this.sortedHead++
      if (this.sortedHead >= 256 && this.sortedHead * 2 >= this.sorted.length) {
        this.sorted = this.sorted.slice(this.sortedHead)
        this.sortedHead = 0
      }
    } else if (idx === this.sorted.length - 1) this.sorted.pop()
    else if (idx > this.sortedHead) this.sorted.splice(idx, 1)
    this.indexRevision = this.dbRev() ?? -1
  }

  /**
   * 广播历史变更通知给已订阅视图。
   * @returns 无返回值。
   */
  private broadcast(): void {
    for (const fn of this.updateListeners) {
      try {
        fn()
      } catch (e) {
        console.error('[Clipboard] 通知历史更新失败:', e)
      }
    }
  }

  /**
   * 捕获系统剪贴板变化，执行敏感过滤、自写抑制、去重置顶、落盘与 O(1) 尾部淘汰。
   * @returns 采集处理完成后的 Promise。
   */
  private async handleClipboardChange(): Promise<void> {
    try {
      const skip =
        process.platform === 'win32'
          ? clipboard.has(WINDOWS_CLIPBOARD_EXCLUDE_FORMAT)
          : process.platform === 'darwin' && MAC_EXCLUDE.some((f) => clipboard.has(f))
      const cap = skip ? null : this.readClipboardContent()
      const now = Date.now()
      if (!cap) {
        this.externalRevision++
        return
      }
      const { type, data } = cap
      const hash = this.getContentHash(type, data)
      if (this.consumeSuppressed({ type, hash }, now)) return

      this.externalRevision++
      // 图片 Data URL 按需编码，避免每次复制大图在主线程分配 Base64 字符串。
      let imgBuf: Buffer | null = Buffer.isBuffer(data) ? data : null
      let imgUrl: string | null = null
      const cached = {
        type,
        timestamp: now,
        sequence: ++this.lastCopiedSequence
      } as LastCopiedContent
      if (imgBuf) {
        Object.defineProperty(cached, 'data', {
          enumerable: true,
          configurable: true,
          get: () => {
            if (imgUrl === null)
              [imgUrl, imgBuf] = [`data:image/png;base64,${imgBuf!.toString('base64')}`, null]
            return imgUrl
          }
        })
      } else cached.data = data as string | FileItem[]
      this.lastCopiedContent = cached
      const src = this.currentWindow

      await this.enqueueHistory(async () => {
        if (!this.paused && this.lastSavedHash === hash && now - this.lastSavedAt < RETENTION_MS) {
          if (type === 'text') {
            const prev = this.repeats.get(this.lastSavedId)
            const recent = now - (prev?.at ?? this.lastSavedAt) < 60000
            this.repeats.set(this.lastSavedId, {
              count: recent ? Math.min(100, (prev?.count ?? 1) + 1) : 1,
              at: now
            })
            this.broadcast()
          }
          return
        }
        if (!this.mcpGuardCache || this.mcpGuardCache.expiresAt <= now) {
          this.mcpGuardCache = {
            value: databaseAPI.dbGet(HOST_STORAGE_KEYS.mcpDataGuard),
            expiresAt: now + 5000
          }
        }
        const priv = shouldMarkClipboardItemPrivate(
          src?.app,
          src?.bundleId,
          this.mcpGuardCache.value
        )

        // 非连续重复通过 O(1) 哈希索引复用原记录置顶，保留收藏状态和原托管文件。
        let item: ClipboardItem | null = null
        let reused = false
        if (!this.paused) {
          const rev = this.dbRev()
          if (rev === null || rev !== this.indexRevision) await this.ensureIndex()
          const hit = this.byId.get(this.hashIndex.get(`${type}:${hash}`) ?? '')?.item
          if (hit && hit.type === type && hit.hash === hash && !isExpired(hit, now)) {
            const kind: AssetKind | null =
              hit.type === 'image' ? 'image' : hit.textPath ? 'text' : null
            const p = kind === 'image' ? hit.imagePath : hit.textPath
            const ok =
              !kind ||
              (this.isOwned(p, kind) &&
                (await fs.lstat(p).then(
                  (s) => s.isFile() && s.size > 0,
                  () => false
                )))
            if (ok) {
              item = {
                ...hit,
                timestamp: now,
                appName: src?.app ?? hit.appName,
                bundleId: src?.bundleId ?? hit.bundleId,
                ...(priv ? { private: true } : {})
              }
              reused = true
            }
          }
        }
        if (!item) {
          item = await this.createHistoryItem(cap, now, hash, !this.paused)
          item.appName = src?.app
          item.bundleId = src?.bundleId
          if (priv) item.private = true
          if (this.paused) return void pluginManager?.sendPluginMessage('clipboard-change', item)
        }
        try {
          const { id, ...record } = item
          if (
            !(await lmdbInstance.promises.put({ _id: `${this.DB_BUCKET}/${id}`, ...record })).ok
          ) {
            throw new Error('剪贴板历史写入失败')
          }
        } catch (error) {
          if (!reused) await this.removeAssets(item)
          throw error
        }
        this.upsertIndex(item, reused || Boolean(item.imagePath || item.textPath || item.content))
        if (reused) this.repeats.delete(item.id)
        ;[this.lastSavedId, this.lastSavedHash, this.lastSavedAt] = [item.id, hash, now]
        pluginManager?.sendPluginMessage('clipboard-change', item)
        this.broadcast()
        await this.maintainIndex(!reused && Boolean(item.imagePath), now)
      })
    } catch (e) {
      console.error('[Clipboard] 处理剪贴板失败:', e)
    }
  }

  /**
   * 同步读取文件、纯图片或文本快照；Windows 单次读文件，非空白文本跳过读图。
   * @returns 剪贴板快照或 null。
   */
  private readClipboardContent(): Captured | null {
    try {
      if (process.platform === 'win32') {
        const files = readClipboardFiles()
        if (files.length) return { type: 'file', data: files }
      } else if (hasClipboardFiles()) {
        const files = readClipboardFiles()
        return files.length ? { type: 'file', data: files } : null
      }
    } catch (e) {
      console.error('[Clipboard] 检测文件剪贴板失败:', e)
    }
    const text = clipboard.readText()
    if (!text.trim()) {
      try {
        const img = clipboard.readImage()
        if (!img.isEmpty()) {
          const { width, height } = img.getSize()
          return {
            type: 'image',
            data: img.toPNG(),
            resolution: `${width} * ${height}`,
            image: img
          }
        }
      } catch (e) {
        console.error('[Clipboard] 检测图片剪贴板失败:', e)
      }
    }
    return text ? { type: 'text', data: text } : null
  }

  /**
   * 计算剪贴板内容 MD5 指纹。
   * @param type 内容类型。
   * @param data 文本、图片或文件列表。
   * @returns 十六进制摘要。
   */
  private getContentHash(
    type: ClipboardType,
    data: string | Buffer | FileItem[] | string[]
  ): string {
    const v = Array.isArray(data)
      ? JSON.stringify(data.map((f) => (typeof f === 'string' ? f : f.path)))
      : data
    return createHash('md5').update(type).update(v).digest('hex')
  }

  /**
   * 将复制快照转为持久化条目：内联文本与文件同步返回，大文本和大图异步落盘。
   * @param cap 复制快照。
   * @param ts 时间戳。
   * @param hash 内容指纹。
   * @param persist 是否写入托管文件。
   * @returns 历史记录对象或 Promise。
   */
  private createHistoryItem(
    cap: Captured,
    ts: number,
    hash: string,
    persist: boolean
  ): ClipboardItem | Promise<ClipboardItem> {
    const item: ClipboardItem = { id: randomUUID(), type: cap.type, timestamp: ts, hash }
    if (cap.type === 'text') {
      const s = cap.data
      item.textBytes = Buffer.byteLength(s, 'utf8')
      if (item.textBytes > TEXT_HARD_MAX) {
        item.preview = `[文本] 过大未保存 (${(item.textBytes / 1048576).toFixed(2)}MB)`
        return item
      }
      item.preview = s.length > 100 ? `${sliceSafe(s, 100)}...` : s
      if (item.textBytes <= TEXT_INLINE_MAX) {
        item.content = s
        return item
      }
      item.textSnippet = sliceSafe(s, LIST_PREVIEW_CHARS)
      if (!persist) return item
      return this.writeOwned('text', `${ts}-${item.id.slice(0, 8)}.txt`, s).then((p) => {
        item.textPath = p
        return item
      })
    }
    if (cap.type === 'file') {
      const f = cap.data
      item.files = f
      const dirs = f.filter((x) => x.isDirectory).length
      item.preview =
        f.length === 1
          ? `[${f[0].isDirectory ? '文件夹' : '文件'}] ${f[0].name}`
          : `[${[f.length - dirs ? `${f.length - dirs}个文件` : '', dirs ? `${dirs}个文件夹` : ''].filter(Boolean).join('、')}]`
      return item
    }
    const buf = cap.data
    if (buf.length > this.config.maxImageSize) {
      item.preview = `[图片] 过大未保存 (${(buf.length / 1048576).toFixed(2)}MB)`
      return item
    }
    item.resolution = cap.resolution
    item.imageBytes = buf.length
    item.preview = `[图片] ${(buf.length / 1024).toFixed(2)}KB`
    if (!persist) return item
    const name = `${ts}-${item.id.slice(0, 8)}.png`
    let thumb: Buffer | null = null
    try {
      const img = cap.image ?? nativeImage.createFromBuffer(buf)
      if (!img.isEmpty() && typeof img.resize === 'function') {
        const { width, height } = img.getSize()
        if (width > 96 || height > 96) {
          const r = img.resize(
            width >= height ? { width: 96, quality: 'good' } : { height: 96, quality: 'good' }
          )
          const png = r.isEmpty() ? null : r.toPNG()
          if (png && png.length > 0 && png.length < buf.length) thumb = png
        }
      }
    } catch {
      thumb = null
    }
    return Promise.all([
      this.writeOwned('image', name, buf),
      thumb ? this.writeOwned('thumb', name, thumb).catch(() => undefined) : undefined
    ]).then(([imagePath, thumbnailPath]) => {
      item.imagePath = imagePath
      if (thumbnailPath) item.thumbnailPath = thumbnailPath
      return item
    })
  }

  /**
   * 并发统计给定记录中托管图片的磁盘字节数。
   * @param items 待测量记录。
   * @param cached 是否优先使用缓存的 imageBytes。
   * @returns 图片记录与字节数列表。
   */
  private measureImages(
    items: ClipboardItem[],
    cached: boolean
  ): Promise<{ item: ClipboardItem; size: number | null }[]> {
    return Promise.all(
      items
        .filter((i) => i.type === 'image' && this.isOwned(i.imagePath, 'image'))
        .map(async (item) => ({
          item,
          size:
            cached && typeof item.imageBytes === 'number'
              ? item.imageBytes
              : await fs
                  .lstat(item.imagePath!)
                  .then((s) => (s.isFile() ? s.size : 0))
                  .catch((e) => ((e as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : null))
        }))
    )
  }

  /**
   * 基于升序头指针与 O(1) 计数器执行 O(k) 尾部淘汰与可选图片配额维护。
   * @param checkImages 是否检查普通历史图片配额。
   * @param now 当前时间戳。
   * @param quotaOnly 仅检查普通历史图片配额。
   * @returns 维护结束的 Promise。
   */
  private async maintainIndex(
    checkImages: boolean,
    now = Date.now(),
    quotaOnly = false
  ): Promise<void> {
    try {
      const rev = this.dbRev()
      if (rev === null || rev !== this.indexRevision) await this.ensureIndex()
      if (!quotaOnly) {
        for (let idx = this.sortedHead; idx < this.sorted.length; ) {
          const it = this.sorted[idx].item
          if (it.favorite === true) {
            idx++
            continue
          }
          if (!isExpired(it, now) && this.regularCount <= this.config.maxItems) break
          const wasHead = idx === this.sortedHead
          await this.removeHistoryItem(it, idx)
          if (wasHead) idx = this.sortedHead
        }
      }
      if (
        checkImages &&
        (quotaOnly ||
          this.hasUnmeasuredImages ||
          this.regularImageBytes > this.config.maxTotalImageSize)
      ) {
        const reg = this.sorted
          .slice(this.sortedHead)
          .map((e) => e.item)
          .filter((i) => i.favorite !== true)
        const measured = await this.measureImages(reg, true)
        let total = measured.reduce((sum, e) => sum + (e.size ?? 0), 0)
        this.regularImageBytes = total
        this.hasUnmeasuredImages = measured.some((m) => m.size === null)
        if (total > this.config.maxTotalImageSize) {
          for (const { item, size } of measured) {
            if (total <= this.config.maxTotalImageSize * 0.8) break
            if (!size) continue
            await this.removeHistoryItem(item)
            total -= size
          }
          this.regularImageBytes = Math.max(0, total)
        }
      }
    } catch (e) {
      console.error('[Clipboard] 维护历史存储失败:', e)
    }
  }

  /**
   * 统计普通历史与收藏引用的磁盘图片用量。
   * @returns 图片用量与上限信息。
   */
  public getHistoryImageUsage(): Promise<{
    historyBytes: number
    favoriteBytes: number
    historyLimitBytes: number
    complete: boolean
  }> {
    return this.enqueueHistory(async () => {
      const measured = await this.measureImages(
        lmdbInstance.scanDocs(`${this.DB_BUCKET}/`).map((d) => this.docToItem(d)),
        false
      )
      let [historyBytes, favoriteBytes, complete] = [0, 0, true]
      for (const { item, size } of measured) {
        if (size === null) complete = false
        else if (item.favorite === true) favoriteBytes += size
        else historyBytes += size
      }
      return {
        historyBytes,
        favoriteBytes,
        historyLimitBytes: this.config.maxTotalImageSize,
        complete
      }
    })
  }

  /**
   * 回收托管目录中未被任何 LMDB 文档引用的孤儿文件（默认图片目录）。
   * @param kind 资源类别。
   * @returns 清理结束的 Promise。
   */
  private async cleanUnreferencedImages(kind: AssetKind = 'image'): Promise<void> {
    const { field, pattern } = ASSETS[kind]
    const refs = new Set(
      lmdbInstance
        .scanDocs(`${this.DB_BUCKET}/`)
        .flatMap((d) => (d[field] ? [path.resolve(String(d[field]))] : []))
    )
    let names: string[]
    try {
      names = await fs.readdir(this.DIRS[kind])
    } catch (e) {
      if (kind === 'image') throw e
      return
    }
    for (const name of names) {
      const p = path.join(this.DIRS[kind], name)
      if (pattern.test(name) && !refs.has(path.resolve(p))) await this.unlinkOwned(p, kind)
    }
  }

  /**
   * 校验路径是否严格位于指定托管目录且扩展名合法。
   * @param p 路径。
   * @param kind 资源类别。
   * @returns 合法返回 true。
   */
  private isOwned(p: string | undefined, kind: AssetKind): p is string {
    return (
      typeof p === 'string' &&
      path.dirname(path.resolve(p)) === path.resolve(this.DIRS[kind]) &&
      path.extname(p).toLowerCase() === ASSETS[kind].ext
    )
  }

  /**
   * 以独占方式写入托管文件，非 EEXIST 失败时回滚残片。
   * @param kind 资源类别。
   * @param name 文件名。
   * @param data 文本或字节。
   * @returns 写入后的路径。
   * @throws 写入失败时抛错。
   */
  private async writeOwned(kind: AssetKind, name: string, data: string | Buffer): Promise<string> {
    const p = path.join(this.DIRS[kind], name)
    try {
      await fs.writeFile(
        p,
        data,
        typeof data === 'string' ? { encoding: 'utf8', flag: 'wx' } : { flag: 'wx' }
      )
      return p
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') await this.unlinkOwned(p, kind)
      throw e
    }
  }

  /**
   * 读取托管目录内的普通文件，拒绝越界路径、符号链接和损坏 PNG。
   * @param p 托管路径。
   * @param kind 资源类别。
   * @param png 是否校验 PNG 文件头。
   * @returns 文件字节。
   * @throws 路径无效或文件损坏时抛错。
   */
  private async readOwned(p: string | undefined, kind: AssetKind, png = false): Promise<Buffer> {
    const msg = kind === 'text' ? '文本已不可用' : '图片已不可用'
    if (!this.isOwned(p, kind)) throw new ClipboardHistoryError(msg)
    try {
      if (!(await fs.lstat(p)).isFile()) throw new ClipboardHistoryError(msg)
      const bytes = await fs.readFile(p)
      if (png && !bytes.subarray(0, PNG_SIG.length).equals(PNG_SIG))
        throw new ClipboardHistoryError(msg)
      return bytes
    } catch (e) {
      if (!(e instanceof ClipboardHistoryError) && (e as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`[Clipboard] 读取托管 ${kind} 失败:`, e)
      }
    }
    throw new ClipboardHistoryError(msg)
  }

  /**
   * 删除单个托管文件，忽略 ENOENT。
   * @param p 托管路径。
   * @param kind 资源类别。
   * @returns 删除尝试结束的 Promise。
   */
  private async unlinkOwned(p: string, kind: AssetKind): Promise<void> {
    if (!this.isOwned(p, kind)) return
    try {
      await fs.unlink(p)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        console.error(`[Clipboard] 删除托管 ${kind} 失败:`, e)
    }
  }

  /**
   * 清理单条记录关联的全部托管文件。
   * @param item 历史记录。
   * @returns 清理结束的 Promise。
   */
  private async removeAssets(item: ClipboardItem): Promise<void> {
    if (item.imagePath) await this.unlinkOwned(item.imagePath, 'image')
    if (item.thumbnailPath) await this.unlinkOwned(item.thumbnailPath, 'thumb')
    if (item.textPath) await this.unlinkOwned(item.textPath, 'text')
  }

  /**
   * 解析文本记录完整正文，兼容内联文本与外置大文本文件。
   * @param item 文本记录。
   * @returns 完整正文或 null。
   */
  private async resolveText(item: ClipboardItem): Promise<string | null> {
    if (item.content) return item.content
    try {
      const raw: unknown = await this.readOwned(item.textPath, 'text')
      return (
        (typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : '') || null
      )
    } catch {
      return null
    }
  }

  /**
   * 基于有序队列与惰性 Trigram 倒排索引执行 O(limit) 分页和精确多词子串检索。
   * @param opts 查询与分页参数。
   * @returns 当前页条目与过滤总数。
   */
  private async queryIndex(
    opts: ClipboardHistoryQuery
  ): Promise<{ page: IndexedItem[]; total: number }> {
    if (this.pendingWrites > 0) await this.historyQueue
    const rev = this.dbRev()
    if (rev === null || rev !== this.indexRevision) await this.ensureIndex()
    const now = Date.now()
    const [len, active, end, q] = [
      this.sorted.length,
      this.sorted.length - this.sortedHead,
      opts.offset + opts.limit,
      opts.query.trim()
    ]

    // 无过滤快路径：普通记录均在保留期内时直接 O(limit) 倒序切片。
    if (
      !q &&
      opts.view === 'history' &&
      opts.type === 'all' &&
      now - this.oldestRegularTs < RETENTION_MS
    ) {
      const page: IndexedItem[] = []
      for (
        let i = len - 1 - opts.offset, stop = Math.max(this.sortedHead - 1, len - 1 - end);
        i > stop;
        i--
      )
        page.push(this.sorted[i])
      return { page, total: active }
    }

    const terms = q
      ? q
          .toLowerCase()
          .split(/\s+/)
          .filter(Boolean)
          .sort((a, b) => b.length - a.length)
      : []
    const okMeta = (i: ClipboardItem): boolean =>
      !isExpired(i, now) &&
      (opts.view === 'history' || i.favorite === true) &&
      (opts.type === 'all' || i.type === opts.type)
    const okTerms = (e: IndexedItem): boolean =>
      terms.every((t) => e.metaSearch!.includes(t) || e.bodySearch!.includes(t))

    if (terms.length) {
      this.flushSearchIndex()
      let smallest: Set<IndexedItem> | null = null
      let missing = false
      for (let t = 0; t < terms.length && !missing; t++) {
        for (let i = 0, n = terms[t].length - 2; i < n; i++) {
          const post = this.trigramPostings.get(triHash(terms[t], i))
          if (!post) {
            missing = true
            break
          }
          if (!smallest || post.size < smallest.size) smallest = post
        }
      }
      if (missing || (smallest && smallest.size <= active >>> 1)) {
        const matched: IndexedItem[] = []
        const seen = new Set<IndexedItem>()
        const check = (e: IndexedItem): void => {
          if (this.byId.get(e.item.id) === e && !seen.has(e) && okMeta(e.item) && okTerms(e)) {
            seen.add(e)
            matched.push(e)
          }
        }
        if (!missing && smallest) for (const e of smallest) check(e)
        for (const e of this.trigramOverflow) check(e)
        for (const e of this.externalTextItems) {
          if (seen.has(e) || !okMeta(e.item)) continue
          const full = await this.resolveText(e.item)
          if (
            full &&
            terms.every((t) => `${full} ${e.item.appName ?? ''}`.toLowerCase().includes(t))
          )
            matched.push(e)
        }
        if (matched.length > 1) matched.sort((a, b) => cmpAsc(b.item, a.item))
        return { page: matched.slice(opts.offset, end), total: matched.length }
      }
    }

    const page: IndexedItem[] = []
    let total = 0
    for (let i = len - 1; i >= this.sortedHead; i--) {
      const e = this.sorted[i]
      if (!okMeta(e.item) || (terms.length && !okTerms(e))) continue
      if (total >= opts.offset && total < end) page.push(e)
      total++
    }
    return { page, total }
  }

  /**
   * 兼容旧插件 API 的分页历史查询。
   * @param page 页码（从 1 开始）。
   * @param pageSize 每页条数。
   * @param filter 可选搜索词。
   * @returns 分页结果。
   */
  public async getHistory(
    page = 1,
    pageSize = 50,
    filter?: string
  ): Promise<{ items: any[]; total: number; page: number; pageSize: number }> {
    try {
      const { page: matched, total } = await this.queryIndex({
        view: 'history',
        type: 'all',
        query: filter ?? '',
        offset: Math.max(0, (page - 1) * pageSize),
        limit: pageSize
      })
      const items = await Promise.all(
        matched.map(async ({ item }) =>
          item.type === 'file' && item.files
            ? { ...item, files: await withExists(item.files) }
            : item.type === 'text' && !item.content && item.textPath
              ? { ...item, content: (await this.resolveText(item)) ?? item.textSnippet }
              : item
        )
      )
      return { items, total, page, pageSize }
    } catch (e) {
      console.error('[Clipboard] 查询历史记录失败:', e)
      return { items: [], total: 0, page, pageSize }
    }
  }

  /**
   * 搜索剪贴板历史（兼容旧接口）。
   * @param keyword 搜索词。
   * @returns 匹配记录数组。
   */
  public async search(keyword: string): Promise<ClipboardItem[]> {
    return (await this.getHistory(1, 1000, keyword)).items
  }

  /**
   * 按 ID O(1) 读取单条未过期记录，修订号命中时零反序列化。
   * @param id 历史记录 ID。
   * @returns 匹配记录或 null。
   */
  public async getItemById(id: string): Promise<ClipboardItem | null> {
    if (!id) return null
    const rev = this.dbRev()
    const m =
      rev !== null && rev === this.indexRevision
        ? (this.byId.get(id)?.item ?? null)
        : ((await lmdbInstance.promises.allDocs([`${this.DB_BUCKET}/${id}`])).map((d) =>
            this.docToItem(d)
          )[0] ?? null)
    if (!m || isExpired(m, Date.now())) return null
    if (m.type === 'text' && !m.content && m.textPath) {
      const text = await this.resolveText(m)
      if (text !== null) return { ...m, content: text }
    }
    return m
  }

  /**
   * 按需读取单条文本记录完整正文。
   * @param id 文本记录 ID。
   * @returns 完整正文。
   * @throws 记录无效、非文本或文件不可用时抛错。
   */
  public async getHistoryText(id: string): Promise<string> {
    const it = this.docToItem((await this.loadHistoryDocs([id]))[0])
    if (it.type !== 'text') throw new ClipboardHistoryError('这条记录不是文本')
    const text = await this.resolveText(it)
    if (!text) throw new ClipboardHistoryError('文本已不可用')
    return text
  }

  /**
   * 查询单栏历史列表：纯内联页同步构造，仅对外部文件和未校验托管文件异步探测。
   * @param options 查询与分页参数。
   * @returns 当前页条目及过滤总数。
   */
  public async listHistory(
    options: ClipboardHistoryQuery
  ): Promise<{ items: ClipboardHistoryEntry[]; total: number }> {
    const { page, total } = await this.queryIndex(options)
    const filesMap = new Map<string, (FileItem & { exists: boolean })[]>()
    if (
      page.some(
        ({ item, assetExists }) =>
          item.type === 'file' ||
          (assetExists === undefined &&
            (item.type === 'image' || (item.type === 'text' && !item.content)))
      )
    ) {
      await Promise.all(
        page.map(async (e) => {
          const { item } = e
          if (item.type === 'file') filesMap.set(item.id, await withExists(item.files ?? []))
          else if (e.assetExists === undefined) {
            const kind: AssetKind = item.type === 'image' ? 'image' : 'text'
            const p = kind === 'image' ? item.imagePath : item.textPath
            e.assetExists =
              this.isOwned(p, kind) &&
              (await fs.lstat(p).then(
                (s) => s.isFile(),
                () => false
              ))
          }
        })
      )
    }
    const items = page.map((e): ClipboardHistoryEntry => {
      const { item } = e
      const files = filesMap.get(item.id)
      const isInlineText = item.type === 'text' && Boolean(item.content)
      const isExtText = item.type === 'text' && !item.content && this.isOwned(item.textPath, 'text')
      const truncated = (isInlineText && item.content!.length > LIST_PREVIEW_CHARS) || isExtText
      const available =
        item.type === 'file'
          ? !!files?.length && files.every((f) => f.exists)
          : isInlineText
            ? true
            : item.type === 'text'
              ? isExtText && e.assetExists === true
              : e.assetExists === true
      return {
        id: item.id,
        type: item.type,
        timestamp: item.timestamp,
        repeatCount: this.repeats.get(item.id)?.count,
        favorite: item.favorite === true,
        available,
        preview: item.preview,
        content: isInlineText
          ? truncated
            ? sliceSafe(item.content!, LIST_PREVIEW_CHARS)
            : item.content
          : isExtText
            ? (item.textSnippet ?? item.preview)
            : undefined,
        ...(truncated ? { contentTruncated: true } : {}),
        appName: item.appName,
        files,
        resolution: item.resolution
      }
    })
    return { items, total }
  }

  /**
   * 删除单条记录并同步清理索引与托管文件。
   * @param item 待删除记录。
   * @param knownIdx 可选索引下标。
   * @returns 删除结束的 Promise。
   * @throws 数据库删除失败时抛错。
   */
  private async removeHistoryItem(item: ClipboardItem, knownIdx?: number): Promise<void> {
    if (!(await lmdbInstance.promises.remove(`${this.DB_BUCKET}/${item.id}`)).ok)
      throw new ClipboardHistoryError('无法删除剪贴板记录')
    this.repeats.delete(item.id)
    this.removeFromIndex(item.id, knownIdx)
    if (this.lastSavedHash === item.hash && this.lastSavedAt === item.timestamp)
      this.lastSavedHash = null
    if (item.imagePath || item.thumbnailPath || item.textPath) await this.removeAssets(item)
  }

  /**
   * 删除单条历史（兼容旧 API）。
   * @param id 记录 ID。
   * @returns 删除成功返回 true。
   */
  public async deleteItem(id: string): Promise<boolean> {
    try {
      return (await this.deleteHistoryItems([id])) > 0
    } catch (e) {
      console.error('[Clipboard] 删除记录失败:', e)
      return false
    }
  }

  /**
   * 批量删除指定的历史或收藏记录。
   * @param ids 记录 ID 列表。
   * @returns 实际删除数。
   */
  public deleteHistoryItems(ids: string[]): Promise<number> {
    return this.enqueueHistory(async () => {
      const docs = await lmdbInstance.promises.allDocs(ids.map((id) => `${this.DB_BUCKET}/${id}`))
      for (const doc of docs) await this.removeHistoryItem(this.docToItem(doc))
      if (docs.length) this.broadcast()
      return docs.length
    })
  }

  /**
   * 清空符合条件的普通历史，收藏保留。
   * @param type 可选内容类型。
   * @returns 实际清除条数。
   */
  public clear(type?: ClipboardType): Promise<number> {
    return this.enqueueHistory(async () => {
      await this.ensureIndex()
      const targets = this.sorted
        .slice(this.sortedHead)
        .map((e) => e.item)
        .filter((it) => it.favorite !== true && (!type || it.type === type))
      for (const it of targets) await this.removeHistoryItem(it)
      if (targets.length) this.broadcast()
      return targets.length
    })
  }

  /**
   * 批量变更收藏状态，取消收藏图片后重算普通历史图片配额。
   * @param ids 记录 ID 列表。
   * @param favorite 目标收藏状态。
   * @returns 变更完成后的 Promise。
   * @throws 记录缺失或写库失败时抛错。
   */
  public setHistoryFavorite(ids: string[], favorite: boolean): Promise<void> {
    return this.enqueueHistory(async () => {
      await this.ensureIndex()
      const changed = (await this.loadHistoryDocs(ids)).filter(
        (d) => (d.favorite === true) !== favorite
      )
      let returnedImage = false
      try {
        for (const doc of changed) {
          const updated = { ...doc, favorite }
          if (!(await lmdbInstance.promises.put(updated)).ok)
            throw new ClipboardHistoryError('无法保存收藏状态')
          this.upsertIndex(this.docToItem(updated))
          if (!favorite && doc.type === 'image') returnedImage = true
        }
      } finally {
        if (returnedImage) await this.maintainIndex(true, Date.now(), true)
        if (changed.length) this.broadcast()
      }
    })
  }

  /**
   * 获取当前暂停和保留天数设置。
   * @returns 设置副本。
   */
  public getHistorySettings(): { paused: boolean; retentionDays: number } {
    return { paused: this.paused, retentionDays: RETENTION_DAYS }
  }

  /**
   * 持久化剪贴板暂停设置。
   * @param patch 待更新字段。
   * @returns 最新设置。
   * @throws 写入失败时抛错。
   */
  public updateHistorySettings(
    patch: Partial<{ paused: boolean }>
  ): Promise<{ paused: boolean; retentionDays: number }> {
    return this.enqueueHistory(async () => {
      const paused = patch.paused ?? this.paused
      const res = api.dbPut('settings-general', {
        ...(api.dbGet('settings-general') || {}),
        clipboardHistoryPaused: paused
      })
      if (!res?.ok) throw new ClipboardHistoryError('无法保存剪贴板设置')
      if (this.paused !== paused) this.lastSavedHash = null
      this.paused = paused
      return this.getHistorySettings()
    })
  }

  /**
   * 按传入顺序加载并校验未过期文档。
   * @param ids 记录 ID 列表。
   * @returns 与输入顺序一致的文档列表。
   * @throws 任一记录缺失或已过期时抛错。
   */
  private async loadHistoryDocs(ids: string[]): Promise<DbDoc[]> {
    const keys = ids.map((id) => `${this.DB_BUCKET}/${id}`)
    const map = new Map((await lmdbInstance.promises.allDocs(keys)).map((d) => [d._id, d]))
    const now = Date.now()
    return keys.map((k) => {
      const doc = map.get(k)
      if (!doc) throw new ClipboardHistoryError('所选记录已不存在')
      if (isExpired(this.docToItem(doc), now)) throw new ClipboardHistoryError('所选记录已过期')
      return doc
    })
  }

  /**
   * 按需读取历史原图或轻量缩略图 Data URL（不进写队列，缩略图缺失回退原图）。
   * @param id 图片记录 ID。
   * @param preferThumb 是否优先返回列表缩略图。
   * @returns PNG Data URL。
   * @throws 记录无效或文件损坏时抛错。
   */
  public async previewHistoryImage(id: string, preferThumb = false): Promise<string> {
    const [doc] = await this.loadHistoryDocs([id])
    if (doc.type !== 'image') throw new ClipboardHistoryError('这条记录不是图片')
    const it = this.docToItem(doc)
    if (preferThumb && this.isOwned(it.thumbnailPath, 'thumb')) {
      try {
        return `data:image/png;base64,${(await this.readOwned(it.thumbnailPath, 'thumb', true)).toString('base64')}`
      } catch {
        // 缩略图不可用时回退原图。
      }
    }
    return `data:image/png;base64,${(await this.readOwned(it.imagePath, 'image', true)).toString('base64')}`
  }

  /**
   * 获取外部剪贴板变更序号，供连续粘贴队列检测外部覆盖。
   * @returns 当前外部变更序号。
   */
  public getClipboardRevision(): number {
    return this.externalRevision
  }

  /**
   * 校验连续粘贴文本队列并绑定当前外部剪贴板版本。
   * @param ids 有序记录 ID 列表。
   * @returns 启动时的外部变更序号。
   * @throws 含非文本或不可用条目时抛错。
   */
  public prepareTextQueue(ids: string[]): Promise<number> {
    const rev = this.externalRevision
    return this.enqueueHistory(async () => {
      for (const doc of await this.loadHistoryDocs(ids)) {
        const it = this.docToItem(doc)
        if (it.type !== 'text' || !(await this.resolveText(it)))
          throw new ClipboardHistoryError('连续粘贴仅支持可用的文本')
      }
      return rev
    })
  }

  /**
   * 读取连续粘贴队列的单行摘要文本，仅用于非交互 HUD 展示当前与下一条待贴内容。
   * @param ids 按粘贴顺序排列的记录编号，可重复。
   * @returns 与队列一一对应的单行截断摘要数组。
   */
  public getQueueTextPreviews(ids: string[]): Promise<string[]> {
    return this.enqueueHistory(async () => {
      const docs = await this.loadHistoryDocs(ids)
      return docs.map((doc) => {
        const compact = String(doc.content ?? doc.textSnippet ?? doc.preview ?? '')
          .replace(/\s+/g, ' ')
          .trim()
        if (!compact) return '空白文本'
        return compact.length > 48 ? `${compact.slice(0, 48)}…` : compact
      })
    })
  }

  /**
   * 读取上次保存的悬浮粘贴板屏幕坐标。
   * @returns 合法坐标对象，未保存或格式无效时返回 null。
   */
  public getFloatingBoardPosition(): { x: number; y: number } | null {
    try {
      const pos = api.dbGet('settings-general')?.clipboardFloatingBoardPosition
      if (
        pos &&
        typeof pos === 'object' &&
        typeof pos.x === 'number' &&
        typeof pos.y === 'number' &&
        Number.isFinite(pos.x) &&
        Number.isFinite(pos.y)
      ) {
        return { x: Math.round(pos.x), y: Math.round(pos.y) }
      }
      return null
    } catch {
      return null
    }
  }

  /**
   * 持久化悬浮粘贴板最近一次拖拽后的屏幕坐标，不影响通用设置其他字段。
   * @param x 窗口左上角横坐标。
   * @param y 窗口左上角纵坐标。
   * @returns 无返回值。
   */
  public saveFloatingBoardPosition(x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    try {
      const current = api.dbGet('settings-general') || {}
      api.dbPut('settings-general', {
        ...current,
        clipboardFloatingBoardPosition: { x: Math.round(x), y: Math.round(y) }
      })
    } catch {
      // 位置记忆属于非关键偏好，写入失败不影响悬浮板正常使用。
    }
  }

  /**
   * 校验并写回历史内容，可选在激活原窗口后轻量复核剪贴板并发送粘贴按键。
   * @param ids 记录 ID 列表。
   * @param paste 可选粘贴回调。
   * @param draft 悬浮板临时编辑正文。
   * @returns 是否已发送粘贴。
   * @throws 类型冲突、素材不可用或写入失败时抛错。
   */
  public useHistoryItems(ids: string[], paste?: PasteAction, draft?: string): Promise<boolean> {
    return this.enqueueHistory(async () => {
      const items = (await this.loadHistoryDocs(ids)).map((d) => this.docToItem(d))
      const type = items[0].type
      if (items.some((i) => i.type !== type) || (type === 'image' && items.length > 1)) {
        throw new ClipboardHistoryError('请选择同类内容，图片仅支持单张')
      }
      if (paste && !paste.canPaste()) throw new ClipboardHistoryError('找不到可粘贴的原窗口')

      let data: string | string[] | Buffer
      let image: NativeImage | undefined
      let size: { width: number; height: number } | undefined
      if (type === 'text') {
        const texts = await Promise.all(items.map((i) => this.resolveText(i)))
        if (texts.some((t) => !t)) throw new ClipboardHistoryError('文本已不可用')
        data = draft ?? texts.join('\n')
      } else if (type === 'file') {
        if (items.some((i) => !i.files?.length)) throw new ClipboardHistoryError('文件已不可用')
        data = items.flatMap((i) => i.files!.map((f) => f.path))
        const ok = await Promise.all(
          data.map((f) =>
            typeof f === 'string' && path.isAbsolute(f)
              ? fs.access(f).then(
                  () => true,
                  () => false
                )
              : false
          )
        )
        if (ok.some((v) => !v)) throw new ClipboardHistoryError('所选文件已移动或删除')
      } else {
        data = await this.readOwned(items[0].imagePath, 'image')
        image = nativeImage.createFromBuffer(data)
        if (image.isEmpty()) throw new ClipboardHistoryError('图片已不可用')
        size = image.getSize()
      }
      if (paste && !paste.canPaste()) throw new ClipboardHistoryError('找不到可粘贴的原窗口')

      const revBefore = this.externalRevision
      const token = this.suppressNextWrite(type, data)
      try {
        if (typeof data === 'string') clipboard.writeText(data)
        else if (image) clipboard.writeImage(image)
        else if (!Array.isArray(data) || !writeClipboardFiles(data)) throw new Error('write failed')
      } catch {
        this.consumeSuppressed(token, Date.now())
        throw new ClipboardHistoryError('写入剪贴板失败')
      }
      if (!paste) return false

      // 激活目标后按类型轻量复核，跳过大图片重复 toPNG 往返编解码。
      await paste.paste(() => {
        if (this.externalRevision !== revBefore) return false
        if (type === 'text') return clipboard.readText() === data
        if (type === 'file') {
          const cur = readClipboardFiles().map((f) => f.path)
          return (
            Array.isArray(data) && cur.length === data.length && cur.every((p, i) => p === data[i])
          )
        }
        if (clipboard.readText().trim()) return false
        const curImg = clipboard.readImage()
        const sz = curImg.isEmpty() ? null : curImg.getSize()
        return Boolean(sz && size && sz.width === size.width && sz.height === size.height)
      })
      return true
    })
  }

  /**
   * 兼容旧插件 API，将单条历史写回系统剪贴板。
   * @param id 历史记录 ID。
   * @returns 写回成功返回 true。
   */
  public async writeToClipboard(id: string): Promise<boolean> {
    try {
      await this.useHistoryItems([id])
      return true
    } catch (e) {
      console.error('[Clipboard] 写回剪贴板失败:', e)
      return false
    }
  }

  /**
   * 写入敏感文本，Windows 走系统排除标记，其他平台按指纹抑制采集。
   * @param text 敏感明文。
   * @returns 写入成功返回 true。
   */
  public writeSensitiveText(text: string): boolean {
    if (typeof text !== 'string') return false
    let token: Suppressed | null = null
    try {
      if (process.platform === 'win32') {
        const marker = randomBytes(16)
        if (!updateWindowsSensitiveClipboard(marker, text)) return false
        this.windowsSensitiveWrite = {
          sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
          marker
        }
        return true
      }
      token = this.suppressNextWrite('text', text)
      clipboard.writeText(text)
      return true
    } catch (e) {
      if (token) this.consumeSuppressed(token, Date.now())
      console.error('[Clipboard] 写入敏感文本失败:', e)
      return false
    }
  }

  /**
   * 当剪贴板仍与预期 SHA-256 匹配时安全清空敏感文本。
   * @param expectedSha256 预期文本的十六进制 SHA-256 摘要。
   * @returns 匹配并清空成功返回 true。
   */
  public clearTextIfSha256Matches(expectedSha256: string): boolean {
    if (typeof expectedSha256 !== 'string' || !expectedSha256) return false
    try {
      if (process.platform === 'win32') {
        const w = this.windowsSensitiveWrite
        if (w?.sha256 !== expectedSha256) return false
        this.windowsSensitiveWrite = null
        return updateWindowsSensitiveClipboard(w.marker)
      }
      const cur = clipboard.readText()
      if (!cur || createHash('sha256').update(cur, 'utf8').digest('hex') !== expectedSha256)
        return false
      clipboard.clear()
      return true
    } catch (e) {
      console.error('[Clipboard] 清理敏感剪贴板内容失败:', e)
      return false
    }
  }

  /**
   * 直接将文本、图片或文件路径写入系统剪贴板。
   * @param data 待写入内容。
   * @returns 写入成功返回 true。
   */
  public writeContent(data: ClipboardWriteContentData): boolean {
    try {
      if (data.type === 'text') {
        if (typeof data.content !== 'string') return false
        clipboard.writeText(data.content)
        return true
      }
      if (data.type === 'image') {
        if (typeof data.content !== 'string') return false
        let img = nativeImage.createFromDataURL(data.content)
        if (img.isEmpty()) img = nativeImage.createFromPath(data.content)
        if (img.isEmpty()) {
          try {
            img = nativeImage.createFromBuffer(Buffer.from(data.content, 'base64'))
          } catch {
            // 忽略非法 Base64
          }
        }
        if (img.isEmpty()) return false
        clipboard.writeImage(img)
        return true
      }
      if (data.type === 'file') {
        const valid = (Array.isArray(data.content) ? data.content : [data.content]).filter(
          (p): p is string => typeof p === 'string' && p.trim().length > 0 && existsSync(p)
        )
        return valid.length > 0 && writeClipboardFiles(valid)
      }
      return false
    } catch (e) {
      console.error('[Clipboard] 写入内容失败:', e)
      return false
    }
  }

  /**
   * 获取最后一次复制内容的递增序号。
   * @returns 最新复制序号。
   */
  public getLastCopiedSequence(): number {
    return this.lastCopiedContent?.sequence ?? 0
  }

  /**
   * 获取最近复制内容；传入 minSequence 时短轮询等待新事件。
   * @param timeLimit 可选时间限制（毫秒）。
   * @param minSequence 可选最小序号。
   * @returns 有效复制内容或 null。
   */
  public async getLastCopiedContent(
    timeLimit?: number,
    minSequence?: number
  ): Promise<LastCopiedContent | null> {
    const valid = (c: LastCopiedContent | null): c is LastCopiedContent =>
      !!c && (!timeLimit || timeLimit <= 0 || Date.now() - c.timestamp <= timeLimit)
    if (
      valid(this.lastCopiedContent) &&
      (!minSequence || this.lastCopiedContent.sequence > minSequence)
    )
      return this.lastCopiedContent
    if (minSequence === undefined) return null
    const min = Math.max(this.lastCopiedContent?.sequence ?? 0, minSequence)
    const end = Date.now() + (timeLimit && timeLimit > 0 ? Math.min(timeLimit, 180) : 180)
    while (Date.now() < end) {
      await sleep(30)
      if (valid(this.lastCopiedContent) && this.lastCopiedContent.sequence > min)
        return this.lastCopiedContent
    }
    return null
  }

  /**
   * 获取剪贴板监听状态与存储摘要。
   * @returns 运行状态、总条数、图片数与图片总字节数。
   */
  public async getStatus(): Promise<{
    isRunning: boolean
    itemCount: number
    imageCount: number
    imageStorageSize: number
  }> {
    try {
      await this.ensureIndex()
      const items = this.sorted.slice(this.sortedHead).map((e) => e.item)
      const measured = await this.measureImages(items, true)
      return {
        isRunning: this.isRunning,
        itemCount: items.length,
        imageCount: measured.length,
        imageStorageSize: measured.reduce((sum, { size }) => sum + (size ?? 0), 0)
      }
    } catch (e) {
      console.error('[Clipboard] 获取状态失败:', e)
      return { isRunning: this.isRunning, itemCount: 0, imageCount: 0, imageStorageSize: 0 }
    }
  }
}

export default new ClipboardManager()
