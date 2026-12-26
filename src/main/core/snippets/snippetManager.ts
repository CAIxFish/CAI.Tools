import { randomUUID } from 'crypto'
import { clipboard } from 'electron'
import lmdbInstance from '../lmdb/lmdbInstance'
import { WindowManager } from '../native/index.js'
import { HOST_STORAGE_KEYS } from '../../../shared/storageKeys'
import {
  createDefaultSnippetSettings,
  parseSnippetPackJson,
  renderSnippetTemplate,
  searchSnippets,
  type SnippetCategory,
  type SnippetItem,
  type SnippetPackFile,
  type SnippetSettings,
  type SnippetsSnapshot,
  type SnippetUpsertInput
} from '../../../shared/snippets'
import { buildInitialBuiltinSnippets } from './builtinPacks'
import { fetchAihotPromptSnippets } from './aihotPromptsImporter'

const SNIPPETS_DOC_KEY = `ZTOOLS/${HOST_STORAGE_KEYS.snippets}`
const SNIPPETS_SETTINGS_DOC_KEY = `ZTOOLS/${HOST_STORAGE_KEYS.snippetsSettings}`
const VALID_CATEGORIES = new Set<SnippetCategory>(['ai-prompts', 'docker', 'sqlserver', 'custom'])

/**
 * 注入给 SnippetManager 的宿主运行期回调，避免与窗口/剪贴板管理器产生循环依赖。
 */
export interface SnippetManagerRuntime {
  hideWindow?: (restorePreviousFocus?: boolean) => void
  temporaryCancelWatch?: () => void
  simulatePaste?: () => boolean
  simulateKeyboardTap?: (key: string, ...modifiers: string[]) => boolean
  readClipboardText?: () => string
  writeClipboardText?: (text: string) => void
}

/**
 * 执行短语（复制或粘贴）后的返回结果。
 */
export interface SnippetExecuteResult {
  success: boolean
  mode: 'copy' | 'paste'
  text: string
  cursorOffsetLeft: number
}

/**
 * 从 aihot.news 同步提示词的汇总结果。
 */
export interface SnippetAihotSyncResult {
  total: number
  added: number
  updated: number
  syncedAt: number
}

/**
 * 导入短语包的汇总结果。
 */
export interface SnippetImportResult {
  added: number
  updated: number
  total: number
}

type StateChangedListener = (snapshot: SnippetsSnapshot) => void

/**
 * 主进程快捷短语与提示词库管理器：负责 LMDB 持久化、首次内置种子加载、
 * aihot.news 在线同步、JSON 短语包导入导出以及安全的复制/粘贴执行。
 */
export class SnippetManager {
  private items: SnippetItem[] = []
  private settings: SnippetSettings = createDefaultSnippetSettings()
  private loaded = false
  private stateChangedListener: StateChangedListener | null = null
  private runtime: SnippetManagerRuntime = {}

  /**
   * 注入窗口隐藏、剪贴板监听暂停与按键模拟等运行期回调。
   * @param runtime 宿主运行期回调集合。
   * @returns 无返回值。
   */
  public bindRuntime(runtime: SnippetManagerRuntime): void {
    this.runtime = { ...this.runtime, ...runtime }
  }

  /**
   * 注册短语库状态变更监听器，供设置页或主搜索框实时同步刷新。
   * @param listener 状态变更回调函数；传 null 可清除监听。
   * @returns 无返回值。
   */
  public setStateChangedListener(listener: StateChangedListener | null): void {
    this.stateChangedListener = listener
  }

  /**
   * 获取短语库完整快照（深拷贝副本，避免调用方误改内存缓存）。
   * @returns 当前所有短语与设置快照。
   */
  public getSnapshot(): SnippetsSnapshot {
    this.ensureLoaded()
    return {
      items: this.items.map((item) => ({ ...item, tags: [...item.tags] })),
      settings: {
        ...this.settings,
        excludedApps: [...this.settings.excludedApps]
      }
    }
  }

  /**
   * 获取当前短语设置副本。
   * @returns 短语设置对象。
   */
  public getSettings(): SnippetSettings {
    this.ensureLoaded()
    return {
      ...this.settings,
      excludedApps: [...this.settings.excludedApps]
    }
  }

  /**
   * 获取全部短语条目的只读引用（供高频全局展开器匹配使用）。
   * @returns 当前短语数组。
   */
  public getItems(): readonly SnippetItem[] {
    this.ensureLoaded()
    return this.items
  }

  /**
   * 在短语库中按触发词、标题、标签、简介与正文检索匹配项。
   * @param query 用户搜索词。
   * @param limit 返回上限，默认 8 条。
   * @returns 排序后的匹配短语列表。
   */
  public search(query: string, limit = 8): SnippetItem[] {
    this.ensureLoaded()
    return searchSnippets(this.items, query, limit)
  }

  /**
   * 新增或更新一条短语并持久化到 LMDB。
   * @param input 短语表单数据。
   * @returns 保存后的完整短语条目。
   * @throws 标题或正文为空时抛错。
   */
  public upsertSnippet(input: SnippetUpsertInput): SnippetItem {
    this.ensureLoaded()
    const title = input.title?.trim() ?? ''
    const content = input.content ?? ''
    if (!title) {
      throw new Error('短语标题不能为空')
    }
    if (!content.trim()) {
      throw new Error('短语正文不能为空')
    }

    const nowIso = new Date().toISOString()
    const category: SnippetCategory = VALID_CATEGORIES.has(input.category)
      ? input.category
      : 'custom'
    const normalizedTags = Array.from(
      new Set((input.tags ?? []).map((tag) => tag.trim()).filter((tag) => tag.length > 0))
    )
    const normalizedKeyword = (input.keyword ?? '').trim()
    const normalizedDesc = (input.description ?? '').trim()

    // 若传入已有 ID 则原地更新，保留原始来源、链接与累计使用次数。
    const existingIndex = input.id ? this.items.findIndex((item) => item.id === input.id) : -1
    let saved: SnippetItem
    if (existingIndex >= 0) {
      const prev = this.items[existingIndex]
      saved = {
        ...prev,
        title,
        description: normalizedDesc,
        keyword: normalizedKeyword,
        category,
        tags: normalizedTags,
        content,
        autoExpand: input.autoExpand ?? prev.autoExpand,
        updatedAt: nowIso
      }
      this.items[existingIndex] = saved
    } else {
      saved = {
        id: `custom:${randomUUID()}`,
        title,
        description: normalizedDesc,
        keyword: normalizedKeyword,
        category,
        tags: normalizedTags,
        content,
        origin: 'custom',
        autoExpand: input.autoExpand ?? true,
        useCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso
      }
      this.items.unshift(saved)
    }

    this.saveItems()
    this.emitStateChanged()
    return { ...saved, tags: [...saved.tags] }
  }

  /**
   * 按 ID 删除指定短语。
   * @param id 短语唯一 ID。
   * @returns 是否找到并删除成功。
   */
  public deleteSnippet(id: string): boolean {
    this.ensureLoaded()
    const before = this.items.length
    this.items = this.items.filter((item) => item.id !== id)
    if (this.items.length === before) return false

    this.saveItems()
    this.emitStateChanged()
    return true
  }

  /**
   * 局部更新短语模块设置并持久化。
   * @param patch 需要更新的设置字段。
   * @returns 更新后的完整设置对象。
   */
  public updateSettings(patch: Partial<SnippetSettings>): SnippetSettings {
    this.ensureLoaded()
    const next: SnippetSettings = { ...this.settings }

    if (typeof patch.globalExpandEnabled === 'boolean') {
      next.globalExpandEnabled = patch.globalExpandEnabled
    }
    if (typeof patch.requireDelimiter === 'boolean') {
      next.requireDelimiter = patch.requireDelimiter
    }
    if (Array.isArray(patch.excludedApps)) {
      next.excludedApps = Array.from(
        new Set(
          patch.excludedApps
            .map((name) => String(name).trim().toLowerCase())
            .filter((name) => name.length > 0)
        )
      )
    }
    if (typeof patch.lastAihotSyncAt === 'number' || patch.lastAihotSyncAt === null) {
      next.lastAihotSyncAt = patch.lastAihotSyncAt
    }

    this.settings = next
    this.saveSettings()
    this.emitStateChanged()
    return this.getSettings()
  }

  /**
   * 从 https://aihot.news/prompts 在线拉取最新提示词并按稳定 ID 幂等合并。
   * @param fetcher 可选抓取函数（供单元测试注入离线桩）。
   * @returns 同步统计结果（总数、新增数、更新数、时间戳）。
   */
  public async syncAihotPrompts(
    fetcher: () => Promise<SnippetItem[]> = fetchAihotPromptSnippets
  ): Promise<SnippetAihotSyncResult> {
    this.ensureLoaded()
    const remoteItems = await fetcher()
    const indexById = new Map<string, number>()
    this.items.forEach((item, index) => indexById.set(item.id, index))

    let added = 0
    let updated = 0

    // 以 aihot:<slug> 稳定 ID 合并，保留用户累计使用次数与创建时间。
    for (const remote of remoteItems) {
      const existingIdx = indexById.get(remote.id)
      if (existingIdx !== undefined) {
        const prev = this.items[existingIdx]
        this.items[existingIdx] = {
          ...remote,
          useCount: prev.useCount,
          createdAt: prev.createdAt,
          autoExpand: prev.autoExpand
        }
        updated += 1
      } else {
        this.items.push(remote)
        indexById.set(remote.id, this.items.length - 1)
        added += 1
      }
    }

    const syncedAt = Date.now()
    this.settings = { ...this.settings, lastAihotSyncAt: syncedAt }
    this.saveItems()
    this.saveSettings()
    this.emitStateChanged()

    return {
      total: remoteItems.length,
      added,
      updated,
      syncedAt
    }
  }

  /**
   * 补全已删除的内置短语包（aihot 种子、Docker、SQL Server），不覆盖用户已有或自定义条目。
   * @param categories 可选分类过滤列表；省略时检查全部内置包。
   * @returns 本次补回的条目数量。
   */
  public restoreBuiltinPacks(categories?: SnippetCategory[]): { added: number } {
    this.ensureLoaded()
    const categoryFilter = categories && categories.length > 0 ? new Set(categories) : null
    const existingIds = new Set(this.items.map((item) => item.id))
    const builtins = buildInitialBuiltinSnippets()

    let added = 0
    for (const item of builtins) {
      if (categoryFilter && !categoryFilter.has(item.category)) continue
      if (existingIds.has(item.id)) continue
      this.items.push(item)
      existingIds.add(item.id)
      added += 1
    }

    if (added > 0) {
      this.saveItems()
      this.emitStateChanged()
    }
    return { added }
  }

  /**
   * 将指定分类（或全部）短语导出为 JSON 短语包文本。
   * @param category 导出的分类过滤，默认 `'all'`。
   * @returns 格式化的 JSON 字符串。
   */
  public exportPackJson(category: SnippetCategory | 'all' = 'all'): string {
    this.ensureLoaded()
    const filtered =
      category === 'all' ? this.items : this.items.filter((item) => item.category === category)

    const pack: SnippetPackFile = {
      format: 'cai-tools-snippets-pack',
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      items: filtered.map((item) => ({
        title: item.title,
        description: item.description,
        keyword: item.keyword,
        category: item.category,
        tags: [...item.tags],
        content: item.content,
        autoExpand: item.autoExpand
      }))
    }
    return JSON.stringify(pack, null, 2)
  }

  /**
   * 导入外部 JSON 短语包；若已有相同触发词或同分类同名条目则原地更新，否则新增。
   * @param rawJson JSON 文本。
   * @returns 导入统计（新增、更新、总数）。
   * @throws JSON 无效或无合法条目时抛错。
   */
  public importPackJson(rawJson: string): SnippetImportResult {
    this.ensureLoaded()
    const incoming = parseSnippetPackJson(rawJson)
    const nowIso = new Date().toISOString()

    let added = 0
    let updated = 0

    for (const entry of incoming) {
      const normalizedKeyword = (entry.keyword ?? '').trim()
      const existingIndex = this.items.findIndex((item) => {
        if (normalizedKeyword && item.keyword === normalizedKeyword) return true
        return item.category === entry.category && item.title === entry.title
      })

      if (existingIndex >= 0) {
        const prev = this.items[existingIndex]
        this.items[existingIndex] = {
          ...prev,
          title: entry.title,
          description: entry.description ?? prev.description,
          keyword: normalizedKeyword,
          category: entry.category,
          tags: entry.tags ?? prev.tags,
          content: entry.content,
          autoExpand: entry.autoExpand ?? prev.autoExpand,
          updatedAt: nowIso
        }
        updated += 1
      } else {
        this.items.unshift({
          id: `imported:${randomUUID()}`,
          title: entry.title,
          description: entry.description ?? '',
          keyword: normalizedKeyword,
          category: entry.category,
          tags: entry.tags ?? [],
          content: entry.content,
          origin: 'imported',
          autoExpand: entry.autoExpand ?? true,
          useCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso
        })
        added += 1
      }
    }

    this.saveItems()
    this.emitStateChanged()
    return { added, updated, total: incoming.length }
  }

  /**
   * 渲染并执行指定短语：支持纯复制或粘贴到上一个活动窗口（带剪贴板保护与光标定位）。
   * @param id 短语 ID。
   * @param variableValues 用户填写的交互变量映射。
   * @param mode 执行模式：`'copy'` 仅写入剪贴板，`'paste'` 隐藏主窗并粘贴。
   * @param options 可选行为开关（如全局自动展开时无需隐藏主窗）。
   * @returns 渲染并执行后的结果摘要。
   * @throws 指定短语不存在时抛错。
   */
  public executeSnippet(
    id: string,
    variableValues: Record<string, string> = {},
    mode: 'copy' | 'paste' = 'paste',
    options: { hideMainWindow?: boolean } = {}
  ): SnippetExecuteResult {
    this.ensureLoaded()
    const index = this.items.findIndex((item) => item.id === id)
    if (index < 0) {
      throw new Error(`未找到短语: ${id}`)
    }

    const item = this.items[index]
    const readClipboard = this.runtime.readClipboardText ?? (() => clipboard.readText())
    const writeClipboard =
      this.runtime.writeClipboardText ?? ((text: string) => clipboard.writeText(text))
    const currentClipboard = this.safeReadClipboard(readClipboard)

    const rendered = renderSnippetTemplate(item.content, variableValues, {
      clipboardText: currentClipboard
    })

    // 累加使用频次并持久化，确保高频短语在主搜索框中排序靠前。
    this.items[index] = {
      ...item,
      useCount: item.useCount + 1,
      updatedAt: new Date().toISOString()
    }
    this.saveItems()
    this.emitStateChanged()

    if (mode === 'copy') {
      writeClipboard(rendered.text)
      return {
        success: true,
        mode: 'copy',
        text: rendered.text,
        cursorOffsetLeft: rendered.cursorOffsetLeft
      }
    }

    // 粘贴模式：隐藏主窗并恢复焦点，临时暂停剪贴板监听避免污染历史记录。
    if (options.hideMainWindow !== false) {
      this.runtime.hideWindow?.(true)
    }
    this.runtime.temporaryCancelWatch?.()
    writeClipboard(rendered.text)

    const simulatePaste = this.runtime.simulatePaste ?? (() => WindowManager.simulatePaste())
    const simulateKey =
      this.runtime.simulateKeyboardTap ??
      ((key: string, ...modifiers: string[]) =>
        WindowManager.simulateKeyboardTap(key, ...modifiers))

    // 延迟等待目标窗口聚焦与系统剪贴板同步完成后执行粘贴。
    setTimeout(() => {
      try {
        simulatePaste()
      } catch (error) {
        console.warn('[Snippets] 模拟粘贴失败:', error)
      }

      // 若模板包含 {{cursor}}，按字符数向左回退光标。
      if (rendered.cursorOffsetLeft > 0) {
        const steps = Math.min(rendered.cursorOffsetLeft, 200)
        setTimeout(() => {
          for (let step = 0; step < steps; step += 1) {
            try {
              simulateKey('left')
            } catch {
              break
            }
          }
        }, 45)
      }

      // 粘贴完成后恢复原有剪贴板文本，避免冲掉用户此前复制的内容。
      if (currentClipboard !== rendered.text) {
        setTimeout(() => {
          try {
            this.runtime.temporaryCancelWatch?.()
            writeClipboard(currentClipboard)
          } catch (error) {
            console.warn('[Snippets] 恢复剪贴板失败:', error)
          }
        }, 320)
      }
    }, 60)

    return {
      success: true,
      mode: 'paste',
      text: rendered.text,
      cursorOffsetLeft: rendered.cursorOffsetLeft
    }
  }

  /**
   * 重置内存缓存（供测试隔离使用）。
   * @returns 无返回值。
   */
  public resetCacheForTests(): void {
    this.loaded = false
    this.items = []
    this.settings = createDefaultSnippetSettings()
  }

  /**
   * 确保内存状态已从 LMDB 加载；首次运行且数据库无记录时自动写入内置种子包。
   * @returns 无返回值。
   */
  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true

    const settingsDoc = lmdbInstance.get(SNIPPETS_SETTINGS_DOC_KEY)
    const defaults = createDefaultSnippetSettings()
    if (settingsDoc?.data && typeof settingsDoc.data === 'object') {
      const raw = settingsDoc.data as Partial<SnippetSettings>
      this.settings = {
        globalExpandEnabled:
          typeof raw.globalExpandEnabled === 'boolean'
            ? raw.globalExpandEnabled
            : defaults.globalExpandEnabled,
        requireDelimiter:
          typeof raw.requireDelimiter === 'boolean'
            ? raw.requireDelimiter
            : defaults.requireDelimiter,
        excludedApps: Array.isArray(raw.excludedApps)
          ? raw.excludedApps.map((appName) => String(appName).toLowerCase())
          : defaults.excludedApps,
        lastAihotSyncAt:
          typeof raw.lastAihotSyncAt === 'number' ? raw.lastAihotSyncAt : defaults.lastAihotSyncAt
      }
    } else {
      this.settings = defaults
      this.saveSettings()
    }

    const itemsDoc = lmdbInstance.get(SNIPPETS_DOC_KEY)
    if (itemsDoc && Array.isArray(itemsDoc.data)) {
      this.items = itemsDoc.data as SnippetItem[]
      return
    }

    // 首次初始化时写入全部 56 条开箱即用短语（28 条 aihot 提示词 + 14 Docker + 14 SQL Server）。
    this.items = buildInitialBuiltinSnippets()
    this.saveItems()
  }

  /**
   * 持久化短语条目列表到 LMDB（保留 _rev 以满足版本校验）。
   * @returns 无返回值。
   */
  private saveItems(): void {
    const existing = lmdbInstance.get(SNIPPETS_DOC_KEY)
    lmdbInstance.put({
      _id: SNIPPETS_DOC_KEY,
      ...(existing?._rev ? { _rev: existing._rev } : {}),
      data: this.items
    })
  }

  /**
   * 持久化短语设置到设备级 LMDB。
   * @returns 无返回值。
   */
  private saveSettings(): void {
    const existing = lmdbInstance.get(SNIPPETS_SETTINGS_DOC_KEY)
    lmdbInstance.put({
      _id: SNIPPETS_SETTINGS_DOC_KEY,
      ...(existing?._rev ? { _rev: existing._rev } : {}),
      data: this.settings
    })
  }

  /**
   * 广播当前完整快照给已注册监听器。
   * @returns 无返回值。
   */
  private emitStateChanged(): void {
    if (!this.stateChangedListener) return
    try {
      this.stateChangedListener(this.getSnapshot())
    } catch (error) {
      console.warn('[Snippets] 广播短语变更失败:', error)
    }
  }

  /**
   * 安全读取剪贴板文本，避免无图形环境或权限异常中断渲染。
   * @param reader 剪贴板读取函数。
   * @returns 剪贴板文本或空字符串。
   */
  private safeReadClipboard(reader: () => string): string {
    try {
      return reader() ?? ''
    } catch {
      return ''
    }
  }
}

export default new SnippetManager()
