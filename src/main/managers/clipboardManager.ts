import { createHash, randomBytes } from 'crypto'
import { clipboard, nativeImage, type NativeImage } from 'electron'
import { existsSync, promises as fs } from 'fs'
import path from 'path'

import os from 'os'
import { v4 as uuidv4 } from 'uuid'
import lmdbInstance from '../core/lmdb/lmdbInstance'
import type { DbDoc } from '../core/lmdb/types'
import { getClipboardPath } from '../core/appData/appDataPaths'
import { hasClipboardFiles, readClipboardFiles, writeClipboardFiles } from '../utils/clipboardFiles'
import { sleep } from '../utils/common'
import {
  updateWindowsSensitiveClipboard,
  WINDOWS_CLIPBOARD_EXCLUDE_FORMAT
} from '../utils/windowsSensitiveClipboard'
import api from '../api'
import databaseAPI from '../api/shared/database'
import { HOST_STORAGE_KEYS } from '../../shared/storageKeys'
import { shouldMarkClipboardItemPrivate } from '../core/mcp/mcpDataGuard'
import pluginManager from './pluginManager'
import ClipboardMonitor, { WindowMonitor, WindowManager } from '../core/native'
// 剪贴板类型
type ClipboardType = 'text' | 'image' | 'file'

export type LastCopiedContent = {
  type: 'text' | 'image' | 'file'
  data: string | FileItem[]
  timestamp: number
  sequence: number
}

export type ClipboardWriteContentData =
  | { type: 'text'; content: string }
  | { type: 'image'; content: string }
  | { type: 'file'; content: string | string[] }

// 文件项
interface FileItem {
  path: string // 文件完整路径
  name: string // 文件名
  isDirectory: boolean // 是否为文件夹
}

// 剪贴板记录
interface ClipboardItem {
  id: string
  type: ClipboardType
  timestamp: number
  hash: string
  appName?: string // 复制时的应用名称
  bundleId?: string // 复制时的应用 Bundle ID
  content?: string // text: 文本内容
  files?: FileItem[] // file: 文件列表
  imagePath?: string // image: 保存的图片路径
  resolution?: string // image: 图片分辨率 "width * height"
  preview?: string // 预览文本
  favorite?: boolean
  private?: boolean // 命中隐私应用黑名单时标记，对外部 MCP 隐藏
}

export interface ClipboardHistoryQuery {
  view: 'history' | 'favorites'
  type: 'all' | ClipboardType
  query: string
  offset: number
  limit: number
}

type CapturedClipboard =
  | { type: 'text'; data: string }
  | { type: 'image'; data: Buffer; resolution: string }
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
  appName?: string
  files?: (FileItem & { exists: boolean })[]
  resolution?: string
}

interface ClipboardHistorySettings {
  paused: boolean
  retentionDays: number
}

interface ClipboardPasteAction {
  canPaste: () => boolean
  paste: (isCurrent: () => boolean) => Promise<void>
}

export class ClipboardHistoryError extends Error {}

// 窗口激活信息
interface WindowActivationInfo {
  app?: string
  platform?: 'win32' | 'darwin'
  kind?: 'windows-explorer' | 'windows-file-dialog' | 'mac-finder' | 'mac-file-dialog'
  preciseTarget?: boolean
  bundleId?: string
  pid?: number
  title?: string
  x?: number
  y?: number
  width?: number
  height?: number
  appPath?: string
  className?: string // Windows 窗口类名（CabinetWClass/Progman/WorkerW 等）
  hwnd?: number // Windows 窗口句柄（用于 COM 查询 Explorer 路径）
  windowId?: number
  finderId?: number
  path?: string
  url?: string
  axRole?: string
  axSubrole?: string
}

// 配置
interface ClipboardConfig {
  maxItems: number // 最大条数
  maxImageSize: number // 单张图片最大大小（bytes）
  maxTotalImageSize: number // 普通历史图片清理阈值（bytes）
}

// 默认配置
const DEFAULT_CONFIG: ClipboardConfig = {
  maxItems: 1000,
  maxImageSize: 10 * 1024 * 1024, // 10MB
  maxTotalImageSize: 500 * 1024 * 1024 // 500MB
}

const HISTORY_RETENTION_DAYS = 7
const HISTORY_RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000

/**
 * 判断普通历史是否已超过保留期，收藏继续可取用。
 * @param item 剪贴板记录。
 * @param now 本次操作的时间点。
 * @returns 从复制起已满七天的普通记录返回 true。
 */
function isHistoryExpired(item: ClipboardItem, now: number): boolean {
  return item.favorite !== true && now - item.timestamp >= HISTORY_RETENTION_MS
}

// 剪贴板准备等待时间（复制后有些应用需要一点时间才能真正写入剪贴板）
const CLIPBOARD_READY_WAIT_MS = 180
// 轮询间隔（短间隔重试，尽快拿到监听更新后的缓存）
const CLIPBOARD_RETRY_INTERVAL_MS = 30
const HISTORY_WRITE_MATCH_MS = 1000

class ClipboardManager {
  private isRunning = false
  private config: ClipboardConfig = DEFAULT_CONFIG
  private paused = false
  private readonly DB_BUCKET = 'CLIPBOARD'
  private readonly IMAGE_DIR: string
  private currentWindow: WindowActivationInfo | null = null
  private clipboardMonitor: ClipboardMonitor
  private windowMonitor: WindowMonitor

  // 记录最后一次复制的内容（统一管理）
  private lastCopiedContent: LastCopiedContent | null = null
  private lastCopiedSequence = 0
  private lastCopiedSequenceWaiters = new Map<number, Set<(content: LastCopiedContent) => void>>()

  // 上一次保存到历史的 hash，用于连续重复内容去重
  private lastSavedHash: string | null = null
  private lastSavedAt = 0
  private lastSavedId = ''
  // 只在本次运行中记住最近的重复次数，不额外保存复制正文。
  private repeats = new Map<string, { count: number; at: number }>()
  private externalRevision = 0

  private historyQueue: Promise<void> = Promise.resolve()
  private historyWrite: { type: ClipboardType; hash: string; expiresAt: number } | null = null
  private windowsSensitiveWrite: { sha256: string; marker: Buffer } | null = null

  // 临时取消剪贴板监听的计时器（防止 paste API 写入剪贴板时自我触发）
  private cancelWatchTimeout: ReturnType<typeof setTimeout> | null = null

  constructor() {
    this.IMAGE_DIR = path.join(getClipboardPath(), 'images')
    this.clipboardMonitor = new ClipboardMonitor()
    this.windowMonitor = new WindowMonitor()
    this.init()
  }

  /**
   * 初始化持久化历史并启动原生剪贴板和窗口监听。
   * @returns 监听启动后结束的 Promise。
   */
  private async init(): Promise<void> {
    // 确保图片目录存在
    await fs.mkdir(this.IMAGE_DIR, { recursive: true })

    // 读取暂停状态，旧版本保存的保留天数不再覆盖七天规则。
    try {
      const settings = api.dbGet('settings-general')
      this.paused = settings?.clipboardHistoryPaused === true
    } catch (error) {
      console.error('[Clipboard] 加载剪贴板配置失败:', error)
    }

    // 启动剪贴板监听器（原生事件已做去重）
    this.clipboardMonitor.start(() => {
      if (this.cancelWatchTimeout) return
      console.log('[Clipboard] 剪贴板变化事件触发')
      this.handleClipboardChange()
    })

    // 启动窗口激活监听
    this.windowMonitor.start((windowInfo) => {
      // console.log('[Clipboard] 窗口激活事件：', windowInfo)
      this.handleWindowActivation(windowInfo)
    })

    this.isRunning = true
    console.log('[Clipboard] 剪贴板监听已启动（原生事件模式）')
    console.log('[Clipboard] 窗口激活监听已启动')

    // 恢复上次异常退出时留下的未引用图片，随后应用现有保留策略。
    void this.enqueueHistory(async () => {
      await this.cleanUnreferencedImages()
      await this.checkAndCleanOldItems()
      await this.checkAndCleanImageStorage()
    }).catch((error) => console.error('[Clipboard] 初始化历史清理失败:', error))
  }

  // 处理窗口激活事件
  private handleWindowActivation(data: {
    app: string
    bundleId?: string
    pid?: number
    title?: string
    x?: number
    y?: number
    width?: number
    height?: number
    appPath?: string
    className?: string
    hwnd?: number
  }): void {
    //Windows下任务栏成为前台窗口时，阻止当前窗口数据的切换
    if (data.app === 'explorer.exe' && data.className === 'Shell_TrayWnd') {
      return
    }
    // 直接使用原生数据，保留所有字段
    this.currentWindow = {
      app: data.app,
      bundleId: data.bundleId,
      pid: data.pid,
      title: data.title,
      x: data.x,
      y: data.y,
      width: data.width,
      height: data.height,
      appPath: data.appPath,
      className: data.className,
      hwnd: data.hwnd
    }

    // console.log(`窗口激活变化: ${data.app} (${data.bundleId || data.pid})`)
  }

  // 获取当前激活的窗口
  public getCurrentWindow(): WindowActivationInfo | null {
    return this.currentWindow
  }

  // 激活指定应用
  public activateApp(info: WindowActivationInfo): boolean {
    try {
      const identifier = os.platform() === 'win32' ? info.pid : info.bundleId
      if (!identifier) {
        console.error('[Clipboard] 无法激活应用：缺少必要的标识符 (bundleId 或 pid)')
        return false
      }
      const success = WindowManager.activateWindow(identifier)
      console.log(`激活应用 ${identifier}: ${success ? '成功' : '失败'}`)
      return success
    } catch (error) {
      console.error('[Clipboard] 激活应用失败:', error)
      return false
    }
  }

  /**
   * 暂停剪贴板监听 300ms，防止 paste API 写入剪贴板时自我触发
   */
  public temporaryCancelWatch(): void {
    if (this.cancelWatchTimeout) {
      clearTimeout(this.cancelWatchTimeout)
    }
    this.cancelWatchTimeout = setTimeout(() => {
      this.cancelWatchTimeout = null
    }, 300)
  }

  // 更新配置
  public updateConfig(config: Partial<ClipboardConfig>): void {
    this.config = { ...this.config, ...config }
  }

  /**
   * 串行执行历史读写与维护，避免清理、收藏和新复制互相覆盖。
   * @param operation 需要与其他历史操作隔离的任务。
   * @returns 当前操作的结果，失败不阻断队列后续任务。
   */
  private enqueueHistory<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.historyQueue.then(operation)
    this.historyQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  /**
   * 捕获当前复制内容，并按事件顺序保存可记录的历史。
   * @returns 本次采集和历史写入结束的 Promise。
   */
  private async handleClipboardChange(): Promise<void> {
    try {
      // 遵循 Windows 的排除标记，避免敏感复制进入历史、最近复制缓存或插件通知。
      if (process.platform === 'win32' && clipboard.has(WINDOWS_CLIPBOARD_EXCLUDE_FORMAT)) {
        this.historyWrite = null
        this.externalRevision++
        return
      }
      // 同步捕获原生剪贴板，避免异步文件操作读到后一次复制的内容。
      const captured = this.readClipboardContent()
      const historyWrite = this.historyWrite
      this.historyWrite = null
      if (!captured) {
        this.externalRevision++
        return
      }
      const { type, data } = captured
      const hash = this.getContentHash(type, data)
      if (
        historyWrite?.type === type &&
        historyWrite.hash === hash &&
        historyWrite.expiresAt >= Date.now()
      ) {
        return
      }

      this.externalRevision++
      // 暂停只控制落盘，主搜索和划词继续使用最新的外部复制内容。
      const timestamp = Date.now()
      const cached = {
        type,
        data: Buffer.isBuffer(data) ? `data:image/png;base64,${data.toString('base64')}` : data,
        timestamp,
        sequence: ++this.lastCopiedSequence
      }
      this.lastCopiedContent = cached
      this.resolveLastCopiedSequenceWaiters(cached)
      const source = this.currentWindow

      await this.enqueueHistory(async () => {
        if (
          !this.paused &&
          this.lastSavedHash === hash &&
          timestamp - this.lastSavedAt < HISTORY_RETENTION_MS
        ) {
          // 仅短时间连续复制计入队列，普通历史仍只保留一行。
          if (type === 'text') {
            const last = this.repeats.get(this.lastSavedId)
            const recent = timestamp - (last?.at ?? this.lastSavedAt) < 60000
            this.repeats.set(this.lastSavedId, {
              count: recent ? Math.min(100, (last?.count ?? 1) + 1) : 1,
              at: timestamp
            })
          }
          return
        }

        // 图片在去重和暂停判断之后才落盘，落盘失败时不保留孤立文件。
        const item = await this.createHistoryItem(captured, timestamp, hash, !this.paused)
        item.appName = source?.app
        item.bundleId = source?.bundleId
        // 采集阶段即对密码管理器等隐私应用来源打标，防止后续被外部 MCP 读取。
        if (
          shouldMarkClipboardItemPrivate(
            item.appName,
            item.bundleId,
            databaseAPI.dbGet(HOST_STORAGE_KEYS.mcpDataGuard)
          )
        ) {
          item.private = true
        }

        // 暂停时旧插件仍能收到剪贴板变化，但不会生成历史文档或托管图片。
        if (this.paused) {
          pluginManager?.sendPluginMessage('clipboard-change', item)
          return
        }
        try {
          await this.saveItem(item)
        } catch (error) {
          if (item.imagePath) await this.removeImageFile(item.imagePath)
          throw error
        }

        this.lastSavedId = item.id
        this.lastSavedHash = hash
        this.lastSavedAt = timestamp
        pluginManager?.sendPluginMessage('clipboard-change', item)
        await this.checkAndCleanOldItems()
        if (item.imagePath) await this.checkAndCleanImageStorage()
      })
    } catch (error) {
      console.error('[Clipboard] 处理剪贴板失败:', error)
    }
  }

  /**
   * 读取文件、纯图片或文本快照，Office 的文本渲染图按原文本处理。
   * @returns 当前可识别的剪贴板内容，空剪贴板返回 null。
   */
  private readClipboardContent(): CapturedClipboard | null {
    let hasFiles = false
    try {
      hasFiles = hasClipboardFiles()
    } catch (error) {
      console.error('[Clipboard] 检测文件剪贴板失败:', error)
    }
    if (hasFiles) {
      const files = readClipboardFiles()
      return files.length > 0 ? { type: 'file', data: files } : null
    }

    // 图片只有在剪贴板上没有非空白文本时才优先于文本。
    const text = clipboard.readText()
    try {
      const image = clipboard.readImage()
      if (!image.isEmpty() && text.trim().length === 0) {
        const { width, height } = image.getSize()
        return { type: 'image', data: image.toPNG(), resolution: `${width} * ${height}` }
      }
    } catch (error) {
      console.error('[Clipboard] 检测图片剪贴板失败:', error)
    }
    return text ? { type: 'text', data: text } : null
  }

  /**
   * 对剪贴板内容生成可比较的指纹，文件顺序参与比较。
   * @param type 内容类型，用于隔离不同格式的同值内容。
   * @param data 文本、图片二进制、文件列表或已校验的路径数组。
   * @returns 用于连续去重与防止历史写回反复入库的指纹。
   */
  private getContentHash(
    type: ClipboardType,
    data: string | Buffer | FileItem[] | string[]
  ): string {
    const value = Array.isArray(data)
      ? JSON.stringify(data.map((file) => (typeof file === 'string' ? file : file.path)))
      : data
    return createHash('md5').update(type).update(value).digest('hex')
  }

  /**
   * 把复制快照转换为现有的历史文档格式。
   * @param captured 本次复制的内容与图片尺寸。
   * @param timestamp 原生事件捕获时的时间戳。
   * @param hash 内容指纹。
   * @param persistImage 是否将图片写入历史目录。
   * @returns 可保存的历史记录。
   * @throws 保存图片文件失败时抛出文件系统错误。
   */
  private async createHistoryItem(
    captured: CapturedClipboard,
    timestamp: number,
    hash: string,
    persistImage: boolean
  ): Promise<ClipboardItem> {
    const item = { id: uuidv4(), type: captured.type, timestamp, hash }
    if (captured.type === 'text') {
      const content = captured.data
      return {
        ...item,
        content,
        preview: content.length > 100 ? `${content.slice(0, 100)}...` : content
      }
    }
    if (captured.type === 'file') {
      const files = captured.data
      if (files.length === 1) {
        const file = files[0]
        return { ...item, files, preview: `[${file.isDirectory ? '文件夹' : '文件'}] ${file.name}` }
      }
      const dirCount = files.filter((file) => file.isDirectory).length
      const fileCount = files.length - dirCount
      const parts: string[] = []
      if (fileCount) parts.push(`${fileCount}个文件`)
      if (dirCount) parts.push(`${dirCount}个文件夹`)
      return { ...item, files, preview: `[${parts.join('、')}]` }
    }

    const buffer = captured.data
    if (buffer.length > this.config.maxImageSize) {
      const size = (buffer.length / 1024 / 1024).toFixed(2)
      return { ...item, preview: `[图片] 过大未保存 (${size}MB)` }
    }

    const details = {
      resolution: captured.resolution,
      preview: `[图片] ${(buffer.length / 1024).toFixed(2)}KB`
    }
    if (!persistImage) return { ...item, ...details }

    const imagePath = path.join(this.IMAGE_DIR, `${timestamp}-${item.id.slice(0, 8)}.png`)
    try {
      await fs.writeFile(imagePath, buffer, { flag: 'wx' })
    } catch (error) {
      // 排除偶发重名，避免清理其他记录的图片。
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await this.removeImageFile(imagePath)
      throw error
    }
    return { ...item, ...details, imagePath }
  }

  private resolveLastCopiedSequenceWaiters(content: LastCopiedContent): void {
    for (const [minSequence, waiters] of this.lastCopiedSequenceWaiters.entries()) {
      if (content.sequence <= minSequence) {
        continue
      }

      for (const resolve of waiters) {
        resolve(content)
      }
      this.lastCopiedSequenceWaiters.delete(minSequence)
    }
  }

  /**
   * 保存一条新的剪贴板记录，保留现有 LMDB 命名空间。
   * @param item 已准备好的历史条目。
   * @returns 持久化成功后结束的 Promise。
   * @throws 数据库未成功保存记录时抛错。
   */
  private async saveItem(item: ClipboardItem): Promise<void> {
    const { id, ...record } = item
    const result = await lmdbInstance.promises.put({ _id: `${this.DB_BUCKET}/${id}`, ...record })
    if (!result.ok) throw new Error('剪贴板历史写入失败')
  }

  /**
   * 清理过期记录和超过条数限制的普通历史，收藏独立保留。
   * @returns 清理结束的 Promise。
   */
  private async checkAndCleanOldItems(): Promise<void> {
    try {
      const now = Date.now()
      const regular = (await this.getAllItems())
        .filter((item) => item.favorite !== true)
        .sort((a, b) => b.timestamp - a.timestamp)
      for (const [index, item] of regular.entries()) {
        if (isHistoryExpired(item, now) || index >= this.config.maxItems) {
          await this.removeHistoryItem(item)
        }
      }
    } catch (error) {
      console.error('[Clipboard] 清理旧记录失败:', error)
    }
  }

  /**
   * 测量记录引用的托管图片，不将文件夹实际占用混入配额。
   * @param items 需要统计的记录。
   * @returns 图片及字节数。无法确认大小时返回 null，已缺失的文件计为零。
   */
  private async measureHistoryImages(
    items: ClipboardItem[]
  ): Promise<{ item: ClipboardItem; size: number | null }[]> {
    const images = items.filter(
      (item) => item.type === 'image' && this.isOwnedImagePath(item.imagePath)
    )
    return Promise.all(
      images.map(async (item) => {
        try {
          const stat = await fs.lstat(item.imagePath!)
          return { item, size: stat.isFile() ? stat.size : 0 }
        } catch (error) {
          return { item, size: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : null }
        }
      })
    )
  }

  /**
   * 检查普通历史的图片容量，超限后从最旧的普通图片开始清理。
   * @returns 容量维护结束的 Promise。
   */
  private async checkAndCleanImageStorage(): Promise<void> {
    try {
      // 收藏图片既不计入阈值，也不进入普通历史的清理队列。
      const regular = (await this.getAllItems()).filter((item) => item.favorite !== true)
      const images = await this.measureHistoryImages(regular)
      let total = images.reduce((sum, { size }) => sum + (size ?? 0), 0)
      if (total <= this.config.maxTotalImageSize) return

      images.sort(
        (a, b) => a.item.timestamp - b.item.timestamp || a.item.id.localeCompare(b.item.id)
      )
      for (const { item, size } of images) {
        if (total <= this.config.maxTotalImageSize * 0.8) break
        if (!size) continue
        await this.removeHistoryItem(item)
        total -= size
      }
    } catch (error) {
      console.error('[Clipboard] 清理图片存储失败:', error)
    }
  }

  /**
   * 分别统计普通历史和收藏引用的图片，供设置页显示逻辑用量。
   * @returns 两组图片字节数、普通历史清理阈值和统计完整性。
   * @throws 数据库扫描失败时抛错。
   */
  public getHistoryImageUsage(): Promise<{
    historyBytes: number
    favoriteBytes: number
    historyLimitBytes: number
    complete: boolean
  }> {
    return this.enqueueHistory(async () => {
      const items = lmdbInstance
        .scanDocs(`${this.DB_BUCKET}/`)
        .map((doc) => this.toHistoryItem(doc))
      const images = await this.measureHistoryImages(items)
      let historyBytes = 0
      let favoriteBytes = 0
      let complete = true
      for (const { item, size } of images) {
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
   * 恢复上次异常退出或写回去重遗留的托管图片。
   * @returns 清理结束的 Promise。
   */
  private async cleanUnreferencedImages(): Promise<void> {
    // 只有完整的数据库扫描才能证明文件没有引用，包括已确认的空库。
    const items = lmdbInstance.scanDocs(`${this.DB_BUCKET}/`).map((doc) => this.toHistoryItem(doc))
    const referenced = new Set(
      items.flatMap((item) => (item.imagePath ? [path.resolve(item.imagePath)] : []))
    )
    const names = await fs.readdir(this.IMAGE_DIR)
    for (const name of names) {
      const imagePath = path.join(this.IMAGE_DIR, name)
      if (/^\d+-[0-9a-f]{8}\.png$/i.test(name) && !referenced.has(path.resolve(imagePath))) {
        await this.removeImageFile(imagePath)
      }
    }
  }

  /**
   * 检查历史图片路径是否直接位于托管图片目录。
   * @param imagePath 历史记录中的本地路径。
   * @returns 路径是托管 PNG 文件时返回 true。
   */
  private isOwnedImagePath(imagePath?: string): imagePath is string {
    return (
      typeof imagePath === 'string' &&
      path.dirname(path.resolve(imagePath)) === path.resolve(this.IMAGE_DIR) &&
      path.extname(imagePath).toLowerCase() === '.png'
    )
  }

  /**
   * 删除历史创建的托管文件，文件系统异常可由后续垃圾回收重试。
   * @param imagePath 托管图片路径。
   * @returns 清理尝试结束的 Promise。
   */
  private async removeImageFile(imagePath: string): Promise<void> {
    if (!this.isOwnedImagePath(imagePath)) return
    try {
      await fs.unlink(imagePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[Clipboard] 删除托管图片失败:', error)
      }
    }
  }

  /**
   * 将 LMDB 文档转换成历史记录。
   * @param doc 带有剪贴板命名空间的持久化文档。
   * @returns 包含原始 id 和旧接口字段的记录。
   */
  private toHistoryItem(doc: DbDoc): ClipboardItem {
    return { ...doc, id: doc._id.slice(this.DB_BUCKET.length + 1) } as unknown as ClipboardItem
  }

  /**
   * 获取已存储的全部剪贴板历史。
   * @returns 本地剪贴板历史记录。
   * @throws 数据库查询异常时抛错。
   */
  private async getAllItems(): Promise<ClipboardItem[]> {
    const docs = await lmdbInstance.promises.allDocs(`${this.DB_BUCKET}/`)
    return docs.map((doc) => this.toHistoryItem(doc))
  }

  /**
   * 判断历史内容、文件名或预览文字是否匹配搜索词。
   * @param item 要检查的历史记录。
   * @param keyword 转成小写的搜索词。
   * @returns 匹配时返回 true。
   */
  private matchesQuery(item: ClipboardItem, keyword: string): boolean {
    return (
      item.content?.toLowerCase().includes(keyword) ||
      item.files?.some((file) => file.name.toLowerCase().includes(keyword)) ||
      item.preview?.toLowerCase().includes(keyword) ||
      false
    )
  }

  /**
   * 为文件列表生成取用状态，保持原始路径和顺序。
   * @param files 持久化的文件列表。
   * @returns 补充了当前存在状态的文件列表。
   */
  private async getFileStatuses(files: FileItem[]): Promise<(FileItem & { exists: boolean })[]> {
    return Promise.all(
      files.map(async (file) => ({
        name: file.name,
        path: file.path,
        isDirectory: file.isDirectory,
        exists: await fs.access(file.path).then(
          () => true,
          () => false
        )
      }))
    )
  }

  /**
   * 分页读取兼容旧插件 API 的剪贴板记录。
   * @param page 从 1 开始的页码。
   * @param pageSize 每页条数。
   * @param filter 可选搜索词。
   * @returns 历史记录及原有分页字段。
   */
  public async getHistory(
    page: number = 1,
    pageSize: number = 50,
    filter?: string
  ): Promise<{ items: any[]; total: number; page: number; pageSize: number }> {
    try {
      const now = Date.now()
      let allItems = (await this.getAllItems()).filter((item) => !isHistoryExpired(item, now))
      if (filter) {
        const keyword = filter.toLowerCase()
        allItems = allItems.filter((item) => this.matchesQuery(item, keyword))
      }
      allItems.sort((a, b) => b.timestamp - a.timestamp)
      const start = (page - 1) * pageSize
      const items = await Promise.all(
        allItems.slice(start, start + pageSize).map(async (item) => {
          if (item.type === 'file' && item.files) {
            return { ...item, files: await this.getFileStatuses(item.files) }
          }
          return item
        })
      )
      return { items, total: allItems.length, page, pageSize }
    } catch (error) {
      console.error('[Clipboard] 查询历史记录失败:', error)
      return { items: [], total: 0, page, pageSize }
    }
  }

  // 搜索
  public async search(keyword: string): Promise<ClipboardItem[]> {
    const result = await this.getHistory(1, 1000, keyword)
    return result.items
  }

  /**
   * 按记录 ID 读取单条未过期的剪贴板历史条目。
   * @param id 剪贴板历史记录 ID。
   * @returns 匹配的记录条目，不存在或已过期时返回 null。
   */
  public async getItemById(id: string): Promise<ClipboardItem | null> {
    if (!id) return null
    const now = Date.now()
    const items = await this.getAllItems()
    const match = items.find((item) => item.id === id)
    if (!match || isHistoryExpired(match, now)) {
      return null
    }
    return match
  }

  /**
   * 查询单栏历史列表，只输出页面使用的字段。
   * @param options 标签、内容类型、关键词和分页范围。
   * @returns 当前页的公开记录及过滤后的总数。
   */
  public async listHistory(
    options: ClipboardHistoryQuery
  ): Promise<{ items: ClipboardHistoryEntry[]; total: number }> {
    const { page, total } = await this.enqueueHistory(async () => {
      const keyword = options.query.trim().toLowerCase()
      const now = Date.now()
      const items = (await this.getAllItems()).filter(
        (item) =>
          !isHistoryExpired(item, now) &&
          (options.view === 'history' || item.favorite === true) &&
          (options.type === 'all' || item.type === options.type) &&
          (!keyword || this.matchesQuery(item, keyword))
      )
      items.sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id))

      return {
        page: items.slice(options.offset, options.offset + options.limit),
        total: items.length
      }
    })

    // 释放历史队列后检查文件，避免网络路径拖住采集和其他历史操作。
    const entries = await Promise.all(
      page.map(async (item) => {
        const files =
          item.type === 'file' ? await this.getFileStatuses(item.files ?? []) : undefined
        let available = typeof item.content === 'string' && item.content.length > 0
        if (item.type === 'file') {
          available = !!files?.length && files.every((file) => file.exists)
        }
        if (item.type === 'image') {
          available =
            this.isOwnedImagePath(item.imagePath) &&
            (await fs.lstat(item.imagePath).then(
              (stat) => stat.isFile(),
              () => false
            ))
        }
        return {
          id: item.id,
          type: item.type,
          timestamp: item.timestamp,
          repeatCount: this.repeats.get(item.id)?.count,
          favorite: item.favorite === true,
          available,
          preview: item.preview,
          content: item.type === 'text' ? item.content : undefined,
          appName: item.appName,
          files,
          resolution: item.resolution
        }
      })
    )
    return { items: entries, total }
  }

  /**
   * 删除一条已读取的历史记录，再清理其托管文件。
   * @param item 待删除的记录。
   * @returns 删除完成后结束的 Promise。
   * @throws 数据库未成功删除记录时抛错。
   */
  private async removeHistoryItem(item: ClipboardItem): Promise<void> {
    const result = await lmdbInstance.promises.remove(`${this.DB_BUCKET}/${item.id}`)
    if (!result.ok) throw new ClipboardHistoryError('无法删除剪贴板记录')
    this.repeats.delete(item.id)
    // 清理旧的同内容记录时，不撤销最近一次复制的去重标记。
    if (this.lastSavedHash === item.hash && this.lastSavedAt === item.timestamp) {
      this.lastSavedHash = null
    }
    if (item.type === 'image' && item.imagePath) await this.removeImageFile(item.imagePath)
  }

  /**
   * 删除旧接口指定的单条历史。
   * @param id 历史记录 ID。
   * @returns 记录存在并删除成功时返回 true。
   */
  public async deleteItem(id: string): Promise<boolean> {
    try {
      return (await this.deleteHistoryItems([id])) > 0
    } catch (error) {
      console.error('[Clipboard] 删除记录失败:', error)
      return false
    }
  }

  /**
   * 删除指定的历史或收藏记录。
   * @param ids 用户显式选择的记录 ID。
   * @returns 实际删除的记录数。
   */
  public deleteHistoryItems(ids: string[]): Promise<number> {
    return this.enqueueHistory(async () => {
      const docs = await lmdbInstance.promises.allDocs(ids.map((id) => `${this.DB_BUCKET}/${id}`))
      for (const doc of docs) await this.removeHistoryItem(this.toHistoryItem(doc))
      return docs.length
    })
  }

  /**
   * 清理符合筛选条件的普通历史，收藏继续保留。
   * @param type 可选内容类型。
   * @returns 实际清除的记录数。
   */
  public clear(type?: ClipboardType): Promise<number> {
    return this.enqueueHistory(async () => {
      const items = (await this.getAllItems()).filter(
        (item) => item.favorite !== true && (!type || item.type === type)
      )
      for (const item of items) await this.removeHistoryItem(item)
      return items.length
    })
  }

  /**
   * 批量变更收藏状态，归属变更后重新检查普通图片配额。
   * @param ids 需要变更的历史记录 ID。
   * @param favorite 要保存的收藏状态。
   * @returns 批量变更结束的 Promise。
   * @throws 记录已不存在或保存失败时抛错。
   */
  public setHistoryFavorite(ids: string[], favorite: boolean): Promise<void> {
    return this.enqueueHistory(async () => {
      const docs = await this.loadHistoryDocs(ids)
      const changed = docs.filter((doc) => (doc.favorite === true) !== favorite)
      let returnedImage = false
      try {
        for (const doc of changed) {
          const result = await lmdbInstance.promises.put({ ...doc, favorite })
          if (!result.ok) throw new ClipboardHistoryError('无法保存收藏状态')
          if (!favorite && doc.type === 'image') returnedImage = true
        }
      } finally {
        // 整批转回后统一清理，部分变更成功时也按实际归属重算。
        if (returnedImage) await this.checkAndCleanImageStorage()
      }
    })
  }

  /**
   * 获取历史暂停与保留设置。
   * @returns 当前设置的副本。
   */
  public getHistorySettings(): ClipboardHistorySettings {
    return { paused: this.paused, retentionDays: HISTORY_RETENTION_DAYS }
  }

  /**
   * 持久化历史设置，保留通用设置文档中的其他字段。
   * @param patch 需要修改的暂停状态。
   * @returns 更新后的完整历史设置。
   * @throws 持久化设置失败时抛错。
   */
  public updateHistorySettings(
    patch: Partial<Pick<ClipboardHistorySettings, 'paused'>>
  ): Promise<ClipboardHistorySettings> {
    return this.enqueueHistory(async () => {
      const paused = patch.paused ?? this.paused
      const current = api.dbGet('settings-general') || {}
      const result = api.dbPut('settings-general', {
        ...current,
        clipboardHistoryPaused: paused
      })
      if (!result?.ok) throw new ClipboardHistoryError('无法保存剪贴板设置')

      // 只有设置落盘后才切换采集状态。
      if (this.paused !== paused) this.lastSavedHash = null
      this.paused = paused
      return this.getHistorySettings()
    })
  }

  /**
   * 按传入顺序读取本地记录，任何缺失都使操作失败。
   * @param ids 要读取的历史记录 ID。
   * @returns 与输入顺序一致的持久化文档。
   * @throws 任一记录已不存在或已过期时抛错。
   */
  private async loadHistoryDocs(ids: string[]): Promise<DbDoc[]> {
    const docIds = ids.map((id) => `${this.DB_BUCKET}/${id}`)
    const docs = await lmdbInstance.promises.allDocs(docIds)
    const byId = new Map(docs.map((doc) => [doc._id, doc]))
    const now = Date.now()
    return docIds.map((id) => {
      const doc = byId.get(id)
      if (!doc) throw new ClipboardHistoryError('所选记录已不存在')
      if (isHistoryExpired(this.toHistoryItem(doc), now)) {
        throw new ClipboardHistoryError('所选记录已过期')
      }
      return doc
    })
  }

  /**
   * 读取历史图片文件，限制记录只能引用托管目录内的普通文件。
   * @param imagePath 历史记录保存的图片路径。
   * @returns 已保存的图片字节。
   * @throws 路径不可用或读取失败时抛错。
   */
  private async readHistoryImageFile(imagePath?: string): Promise<Buffer> {
    // 拒绝目录外路径和符号链接，预览与写回共用此边界。
    if (!this.isOwnedImagePath(imagePath)) throw new ClipboardHistoryError('图片已不可用')
    try {
      const info = await fs.lstat(imagePath)
      if (!info.isFile()) throw new ClipboardHistoryError('图片已不可用')
      return await fs.readFile(imagePath)
    } catch (error) {
      if (!(error instanceof ClipboardHistoryError)) {
        console.error('[Clipboard] 读取历史图片失败:', error)
      }
    }
    throw new ClipboardHistoryError('图片已不可用')
  }

  /**
   * 解码即将写回系统剪贴板的历史图片。
   * @param item 历史图片记录。
   * @returns 解码完成的图片。
   * @throws 文件无法读取或解码时抛错。
   */
  private async loadHistoryImage(item: ClipboardItem): Promise<NativeImage> {
    const bytes = await this.readHistoryImageFile(item.imagePath)
    try {
      // 写回前验证图片可用，避免用空图覆盖系统剪贴板。
      const image = nativeImage.createFromBuffer(bytes)
      if (!image.isEmpty()) return image
    } catch (error) {
      console.error('[Clipboard] 解码历史图片失败:', error)
    }
    throw new ClipboardHistoryError('图片已不可用')
  }

  /**
   * 按需读取已保存的 PNG，交由预览页面解码。
   * @param id 图片历史记录 ID。
   * @returns 可直接用于页面显示的图片 Data URL。
   * @throws 记录不存在、文件不可用或格式不是 PNG 时抛错。
   */
  public previewHistoryImage(id: string): Promise<string> {
    return this.enqueueHistory(async () => {
      const [doc] = await this.loadHistoryDocs([id])
      if (doc.type !== 'image') throw new ClipboardHistoryError('这条记录不是图片')
      const bytes = await this.readHistoryImageFile(this.toHistoryItem(doc).imagePath)
      // 历史图片保存为 PNG。检查文件签名后直接发送原字节，跳过主进程解码和重编码。
      const signature = Buffer.from('89504e470d0a1a0a', 'hex')
      if (!bytes.subarray(0, signature.length).equals(signature)) {
        throw new ClipboardHistoryError('图片已不可用')
      }
      return `data:image/png;base64,${bytes.toString('base64')}`
    })
  }

  /**
   * 为临时队列提供外部复制变化标识，包含被隐私策略排除的写入。
   * @returns 当前变化序号。
   */
  public getClipboardRevision(): number {
    return this.externalRevision
  }

  /**
   * 校验整组文本并绑定当前外部复制版本，启动时不提前覆盖剪贴板。
   * @param ids 按粘贴顺序排列的记录编号，可重复。
   * @returns 队列启动时的剪贴板版本。
   * @throws 记录失效或混入非文本时抛错。
   */
  public prepareTextQueue(ids: string[]): Promise<number> {
    const revision = this.externalRevision
    return this.enqueueHistory(async () => {
      // 每次实际粘贴仍通过 useHistoryItems 再次校验记录和窗口。
      const docs = await this.loadHistoryDocs(ids)
      if (
        docs.some((doc) => doc.type !== 'text' || typeof doc.content !== 'string' || !doc.content)
      ) {
        throw new ClipboardHistoryError('连续粘贴仅支持可用的文本')
      }
      return revision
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
        const compact = String(doc.content ?? '')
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
      const current = api.dbGet('settings-general')
      const pos = current?.clipboardFloatingBoardPosition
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
   * 完整校验并按顺序写入历史内容，不移除原记录。
   * @param ids 用户按取用顺序选择的历史记录 ID。
   * @param paste 可选的宿主目标校验和粘贴操作。
   * @param draft 悬浮板的临时编辑正文，仍验证原始记录。
   * @returns 是否已发送粘贴动作。
   * @throws 类型不匹配、素材不可用或系统剪贴板写入失败时抛错。
   */
  public useHistoryItems(
    ids: string[],
    paste?: ClipboardPasteAction,
    draft?: string
  ): Promise<boolean> {
    return this.enqueueHistory(async () => {
      const items = (await this.loadHistoryDocs(ids)).map((doc) => this.toHistoryItem(doc))
      const type = items[0].type
      if (items.some((item) => item.type !== type) || (type === 'image' && items.length > 1)) {
        throw new ClipboardHistoryError('请选择同类内容，图片仅支持单张')
      }
      if (paste && !paste.canPaste()) throw new ClipboardHistoryError('找不到可粘贴的原窗口')

      // 先完整准备剪贴板数据，校验过程中不触碰系统剪贴板。
      let data: string | string[] | Buffer
      let image: NativeImage | undefined
      if (type === 'text') {
        if (items.some((item) => typeof item.content !== 'string' || !item.content)) {
          throw new ClipboardHistoryError('文本已不可用')
        }
        data = draft ?? items.map((item) => item.content).join('\n')
      } else if (type === 'file') {
        if (items.some((item) => !item.files?.length))
          throw new ClipboardHistoryError('文件已不可用')
        data = items.flatMap((item) => item.files!.map((file) => file.path))
        const available = await Promise.all(
          data.map(async (file) => {
            if (typeof file !== 'string' || !path.isAbsolute(file)) return false
            return fs.access(file).then(
              () => true,
              () => false
            )
          })
        )
        if (available.some((exists) => !exists)) {
          throw new ClipboardHistoryError('所选文件已移动或删除')
        }
      } else {
        image = await this.loadHistoryImage(items[0])
        data = image.toPNG()
      }
      if (paste && !paste.canPaste()) throw new ClipboardHistoryError('找不到可粘贴的原窗口')

      // 自写事件只抑制匹配指纹的变化，紧随其后的其他复制照常采集。
      const hash = this.getContentHash(type, data)
      this.historyWrite = { type, hash, expiresAt: Date.now() + HISTORY_WRITE_MATCH_MS }
      try {
        if (typeof data === 'string') clipboard.writeText(data)
        else if (image) clipboard.writeImage(image)
        else if (!Array.isArray(data) || !writeClipboardFiles(data)) throw new Error('write failed')
      } catch {
        this.historyWrite = null
        throw new ClipboardHistoryError('写入剪贴板失败')
      }
      if (!paste) return false

      // 激活目标后再复核剪贴板，防止其间外部写入导致粘贴旧内容或其他内容。
      await paste.paste(() => {
        const current = this.readClipboardContent()
        return (
          !!current && current.type === type && this.getContentHash(type, current.data) === hash
        )
      })
      return true
    })
  }

  /**
   * 兼容旧插件 API，将单条历史记录写入剪贴板。
   * @param id 待写回的历史记录 ID。
   * @returns 成功写入时返回 true。
   */
  public async writeToClipboard(id: string): Promise<boolean> {
    try {
      await this.useHistoryItems([id])
      return true
    } catch (error) {
      console.error('[Clipboard] 写回剪贴板失败:', error)
      return false
    }
  }

  /**
   * 写入敏感文本，Windows 使用系统排除标记，其他平台按指纹抑制 CAI 的采集。
   * @param text 待写入的敏感明文文本。
   * @returns 成功写入返回 true，否则返回 false。
   */
  public writeSensitiveText(text: string): boolean {
    // 拒绝非字符串输入，避免隐式类型转换写入异常内容。
    if (typeof text !== 'string') {
      return false
    }

    try {
      if (process.platform === 'win32') {
        // 标记与文本一起写入。保护写入失败时不回退到普通系统剪贴板。
        const marker = randomBytes(16)
        if (!updateWindowsSensitiveClipboard(marker, text)) return false
        this.windowsSensitiveWrite = {
          sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
          marker
        }
        return true
      }

      // 非 Windows 平台继续使用宿主事件抑制，避免在 CAI 历史里保留本次复制。
      const hash = this.getContentHash('text', text)
      this.historyWrite = { type: 'text', hash, expiresAt: Date.now() + HISTORY_WRITE_MATCH_MS }
      clipboard.writeText(text)
      return true
    } catch (error) {
      // 写入失败时清除抑制状态，避免影响后续正常剪贴板监听。
      this.historyWrite = null
      console.error('[Clipboard] 写入敏感文本失败:', error)
      return false
    }
  }

  /**
   * 清理本次敏感复制。Windows 用单次写入标记避免误清相同的外部复制。
   * @param expectedSha256 预期文本的十六进制 SHA-256 摘要。
   * @returns 摘要匹配并已清空返回 true，否则返回 false。
   */
  public clearTextIfSha256Matches(expectedSha256: string): boolean {
    if (typeof expectedSha256 !== 'string' || !expectedSha256) {
      return false
    }

    try {
      if (process.platform === 'win32') {
        const written = this.windowsSensitiveWrite
        if (written?.sha256 !== expectedSha256) return false
        this.windowsSensitiveWrite = null
        return updateWindowsSensitiveClipboard(written.marker)
      }

      const current = clipboard.readText()
      if (!current) {
        return false
      }

      // 仅在剪贴板未被其他内容覆盖时清理，防止误清用户新复制的数据。
      const currentHash = createHash('sha256').update(current, 'utf8').digest('hex')
      if (currentHash !== expectedSha256) {
        return false
      }

      clipboard.clear()
      return true
    } catch (error) {
      console.error('[Clipboard] 清理敏感剪贴板内容失败:', error)
      return false
    }
  }

  /**
   * 将文本、图片或文件路径直接写入系统剪贴板。
   *
   * @param data 待写入的剪贴板内容，文件类型支持单路径或路径数组
   * @returns 内容成功写入系统剪贴板时返回 true，否则返回 false
   */
  public writeContent(data: ClipboardWriteContentData): boolean {
    try {
      if (data.type === 'text') {
        // 文本内容必须保持字符串形式，拒绝来自无类型调用方的数组输入。
        if (typeof data.content !== 'string') {
          return false
        }
        clipboard.writeText(data.content)
        return true
      } else if (data.type === 'image') {
        // 图片内容必须为可解析的字符串，避免数组被隐式转换。
        if (typeof data.content !== 'string') {
          return false
        }

        // 优先按 Data URL 解析图片内容。
        let image = nativeImage.createFromDataURL(data.content)

        // Data URL 无效时尝试将内容作为本地图片路径。
        if (image.isEmpty()) {
          image = nativeImage.createFromPath(data.content)
        }

        // 路径无效时最后尝试将裸 Base64 内容解码为图片。
        if (image.isEmpty()) {
          try {
            image = nativeImage.createFromBuffer(Buffer.from(data.content, 'base64'))
          } catch {
            // ignore
          }
        }

        if (!image.isEmpty()) {
          clipboard.writeImage(image)
          return true
        }

        console.error('[Clipboard] 无效的图片内容')
        return false
      } else if (data.type === 'file') {
        // 统一转换为数组，并过滤空路径、不存在路径及无类型调用方传入的非法成员。
        const contents = Array.isArray(data.content) ? data.content : [data.content]
        const filePaths = contents.filter(
          (filePath): filePath is string =>
            typeof filePath === 'string' && filePath.trim().length > 0 && existsSync(filePath)
        )

        // 不允许写入空文件列表，避免清空或污染当前系统剪贴板。
        if (filePaths.length === 0) {
          console.error('[Clipboard] 没有可写入剪贴板的有效文件路径')
          return false
        }

        return writeClipboardFiles(filePaths)
      }
      return false
    } catch (error) {
      console.error('[Clipboard] 写入内容失败:', error)
      return false
    }
  }

  // 获取最后一次复制内容的序号
  public getLastCopiedSequence(): number {
    return this.lastCopiedContent?.sequence ?? 0
  }

  /**
   * 等待下一次晚于指定序号的复制内容。
   * 若复制动作没有真正写入剪贴板，会在超时后返回 null，避免快捷键链路永久挂起。
   */
  public waitForNextCopiedContent(
    minSequence: number,
    timeoutMs: number = 1500
  ): Promise<LastCopiedContent | null> {
    const latestContent = this.lastCopiedContent
    if (latestContent && latestContent.sequence > minSequence) {
      return Promise.resolve(latestContent)
    }

    return new Promise((resolve) => {
      const waiters = this.lastCopiedSequenceWaiters.get(minSequence) ?? new Set()
      let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        waiters.delete(wrappedResolve)
        if (waiters.size === 0) {
          this.lastCopiedSequenceWaiters.delete(minSequence)
        }
        resolve(null)
      }, timeoutMs)

      const wrappedResolve = (content: LastCopiedContent): void => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        resolve(content)
      }

      waiters.add(wrappedResolve)
      this.lastCopiedSequenceWaiters.set(minSequence, waiters)
    })
  }

  // 获取最后一次复制的文本（在指定时间内）- 兼容旧 API
  public async getLastCopiedText(timeLimit: number): Promise<string | null> {
    const content = await this.getLastCopiedContent(timeLimit)
    return content?.type === 'text' ? (content.data as string) : null
  }

  // 获取最后复制的图片（自动粘贴功能）- 兼容旧 API
  public async getLastCopiedImage(timeLimit: number): Promise<string | null> {
    const content = await this.getLastCopiedContent(timeLimit)
    return content?.type === 'image' ? (content.data as string) : null
  }

  /**
   * 获取最近复制的内容。
   * 当未指定 minSequence 时，仅执行被动即时查询，无有效缓存时立即返回 null；
   * 当指定了 minSequence（如超级面板模拟复制后）时，会轮询等待新序号的复制事件。
   *
   * @param timeLimit 可选的时间限制（毫秒），不传或传 0 表示无时间限制。
   * @param minSequence 可选的最小序号，仅接受晚于该序号的新复制内容。
   * @returns 最近复制的内容对象；若无有效内容或等待超时则返回 null。
   */
  public async getLastCopiedContent(
    timeLimit?: number,
    minSequence?: number
  ): Promise<LastCopiedContent | null> {
    // 优先尝试读取当前内存中的有效复制缓存
    const cachedContent = this.getValidLastCopiedContent(timeLimit)
    if (cachedContent && (!minSequence || cachedContent.sequence > minSequence)) {
      console.log('[Clipboard] 获取到有效的最后复制内容，直接返回缓存')
      return cachedContent
    }

    // 未指定 minSequence 时属于被动查询（如搜索框自动粘贴），未命中缓存立即返回，不进行轮询等待
    if (minSequence === undefined) {
      console.log('[Clipboard] 未获取到有效的最后复制内容，不等待直接返回')
      return null
    }

    // 主动等待新复制事件（如超级面板划词）
    const initialSequence = Math.max(this.lastCopiedContent?.sequence ?? 0, minSequence)
    const waitMs =
      timeLimit && timeLimit > 0
        ? Math.min(timeLimit, CLIPBOARD_READY_WAIT_MS)
        : CLIPBOARD_READY_WAIT_MS
    const waitStartAt = Date.now()
    const deadline = waitStartAt + waitMs

    while (Date.now() < deadline) {
      await sleep(CLIPBOARD_RETRY_INTERVAL_MS)

      const latestContent = this.getValidLastCopiedContent(timeLimit)
      if (latestContent && latestContent.sequence > initialSequence) {
        console.log(
          `[Clipboard] 在等待期间检测到新的复制内容，已更新缓存，等待了 ${Date.now() - waitStartAt}ms`
        )
        return latestContent
      }
    }

    console.log('[Clipboard] 等待新的复制内容超时，返回 null')

    return null
  }

  // 获取在有效时间范围内的最后复制内容
  private getValidLastCopiedContent(timeLimit?: number): LastCopiedContent | null {
    if (!this.isContentWithinTimeLimit(this.lastCopiedContent, timeLimit)) {
      return null
    }
    return this.lastCopiedContent
  }

  // 检查复制内容是否仍在允许的时间范围内
  private isContentWithinTimeLimit(
    content: LastCopiedContent | null,
    timeLimit?: number
  ): content is LastCopiedContent {
    if (!content) {
      return false
    }

    if (!timeLimit || timeLimit <= 0) {
      return true
    }

    return Date.now() - content.timestamp <= timeLimit
  }

  // 获取状态
  public async getStatus(): Promise<{
    isRunning: boolean
    itemCount: number
    imageCount: number
    imageStorageSize: number
  }> {
    try {
      const allItems = await this.getAllItems()
      const imageItems = allItems.filter((item) => item.type === 'image' && item.imagePath)

      let imageStorageSize = 0
      for (const item of imageItems) {
        try {
          const stat = await fs.stat(item.imagePath!)
          imageStorageSize += stat.size
        } catch {
          // 忽略
        }
      }

      return {
        isRunning: this.isRunning,
        itemCount: allItems.length,
        imageCount: imageItems.length,
        imageStorageSize
      }
    } catch (error) {
      console.error('[Clipboard] 获取状态失败:', error)
      return {
        isRunning: this.isRunning,
        itemCount: 0,
        imageCount: 0,
        imageStorageSize: 0
      }
    }
  }
}

export default new ClipboardManager()
