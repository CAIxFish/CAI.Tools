/**
 * 动态文本片段与提示词库共享数据模型、模板渲染与检索纯函数。
 * 同时兼容内置系统变量（{{date}}/{{clipboard}}/{{uuid}}/{{cursor}} 等）、
 * 显式交互变量（{{input:名称:默认值}}）以及 aihot.news 风格的自然语言填空（{{填写概念或问题}}）。
 */

export type SnippetCategory = 'ai-prompts' | 'docker' | 'sqlserver' | 'custom'

export type SnippetOrigin = 'builtin' | 'aihot' | 'custom' | 'imported'

/**
 * 单条快捷短语 / 提示词记录。
 */
export interface SnippetItem {
  /** 全局唯一 ID（内置/同步条目使用稳定 ID 以便幂等更新）。 */
  id: string
  /** 短语标题。 */
  title: string
  /** 简短说明或使用场景描述。 */
  description: string
  /** 可选触发词（如 `;dk-logs`、`;sql-lock`、`;ai-root`）。 */
  keyword: string
  /** 分类标识。 */
  category: SnippetCategory
  /** 细分标签或搜索关键词。 */
  tags: string[]
  /** 模板正文（可含系统变量与 `{{...}}` 交互填空）。 */
  content: string
  /** 数据来源。 */
  origin: SnippetOrigin
  /** 可选来源链接（例如 `https://aihot.news/prompts/blind-spots`）。 */
  sourceUrl?: string
  /** 是否允许在全局输入时自动展开（仅对无交互填空且设置了触发词的条目生效）。 */
  autoExpand: boolean
  /** 累计使用次数（用于搜索排序）。 */
  useCount: number
  /** 创建时间 ISO 字符串。 */
  createdAt: string
  /** 最近更新时间 ISO 字符串。 */
  updatedAt: string
}

/**
 * 快捷短语模块的全局设置。
 */
export interface SnippetSettings {
  /** 是否开启全局键盘触发词自动展开。 */
  globalExpandEnabled: boolean
  /** 触发词后是否必须按空格或回车才展开（默认 true 防误触）。 */
  requireDelimiter: boolean
  /** 全局自动展开时排除的应用名称列表（小写匹配）。 */
  excludedApps: string[]
  /** 最近一次从 aihot.news/prompts 在线同步的时间戳（毫秒）。 */
  lastAihotSyncAt: number | null
}

/**
 * 设置页消费的短语库完整快照。
 */
export interface SnippetsSnapshot {
  items: SnippetItem[]
  settings: SnippetSettings
}

/**
 * 新建或更新短语时提交的表单载荷。
 */
export interface SnippetUpsertInput {
  id?: string
  title: string
  description?: string
  keyword?: string
  category: SnippetCategory
  tags?: string[]
  content: string
  autoExpand?: boolean
}

/**
 * 从模板正文中解析出的单个交互式填空变量。
 */
export interface SnippetTemplateVariable {
  /** 在模板中用于替换的唯一键。 */
  key: string
  /** 展示给用户的提示标签。 */
  label: string
  /** 可选默认值。 */
  defaultValue: string
  /** 是否建议提供「填入剪贴板」快捷填充（提示词包含「粘贴」等字样时为 true）。 */
  preferClipboard: boolean
}

/**
 * 模板渲染时的系统运行时上下文（可注入以便单元测试）。
 */
export interface SnippetRenderRuntime {
  now?: Date
  clipboardText?: string
  uuid?: () => string
}

/**
 * 模板渲染结果。
 */
export interface SnippetRenderResult {
  /** 最终渲染完成可直接复制或粘贴的文本。 */
  text: string
  /** 若模板包含 `{{cursor}}`，表示粘贴后光标应向左移动的字符数。 */
  cursorOffsetLeft: number
}

/**
 * 导出/分享给同事的 JSON 短语包协议结构。
 */
export interface SnippetPackFile {
  format: 'cai-tools-snippets-pack'
  schemaVersion: 1
  exportedAt: string
  items: Array<
    Pick<
      SnippetItem,
      'title' | 'description' | 'keyword' | 'category' | 'tags' | 'content' | 'autoExpand'
    >
  >
}

export const SNIPPET_CATEGORY_LABELS: Record<SnippetCategory, string> = {
  'ai-prompts': 'AI 提示词',
  docker: 'Docker',
  sqlserver: 'SQL Server',
  custom: '自定义'
}

const SYSTEM_VARIABLES = new Set([
  'date',
  'time',
  'datetime',
  'weekday',
  'uuid',
  'clipboard',
  'cursor'
])

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const TOKEN_REGEX = /\{\{([^{}]+)\}\}/g

/**
 * 创建默认的短语库配置。
 * @returns 默认设置对象。
 */
export function createDefaultSnippetSettings(): SnippetSettings {
  return {
    globalExpandEnabled: true,
    requireDelimiter: true,
    excludedApps: ['1password', 'keepass', 'bitwarden'],
    lastAihotSyncAt: null
  }
}

/**
 * 解析模板正文中的所有交互式填空变量（自动排除系统内置变量并按出现顺序去重）。
 * 支持 `{{input:表名}}`、`{{input:行数:200}}`、`{{行数:200}}` 以及 `{{填写概念或问题}}`。
 * @param content 短语模板正文。
 * @returns 有序且去重的交互式填空变量列表。
 */
export function extractTemplateVariables(content: string): SnippetTemplateVariable[] {
  const result: SnippetTemplateVariable[] = []
  const seen = new Set<string>()
  const regex = new RegExp(TOKEN_REGEX.source, 'g')

  for (const match of content.matchAll(regex)) {
    const rawToken = match[1].trim()
    if (!rawToken) continue
    if (SYSTEM_VARIABLES.has(rawToken.toLowerCase())) continue

    const parsed = parseInteractiveToken(rawToken)
    if (!parsed || seen.has(parsed.key)) continue
    seen.add(parsed.key)
    result.push(parsed)
  }

  return result
}

/**
 * 判断模板是否包含需要用户手工填写的交互变量。
 * @param content 短语模板正文。
 * @returns 是否含交互变量。
 */
export function hasInteractiveVariables(content: string): boolean {
  return extractTemplateVariables(content).length > 0
}

/**
 * 渲染模板正文，依次替换内置系统变量、交互式填空变量并计算 `{{cursor}}` 光标偏移。
 * @param content 原始模板正文。
 * @param variableValues 用户填写的交互变量键值表。
 * @param runtime 可选的时间、剪贴板与 UUID 生成运行时。
 * @returns 渲染后文本及光标左移步数。
 */
export function renderSnippetTemplate(
  content: string,
  variableValues: Record<string, string> = {},
  runtime: SnippetRenderRuntime = {}
): SnippetRenderResult {
  const now = runtime.now ?? new Date()
  const clipboardText = runtime.clipboardText ?? ''
  const nextUuid = runtime.uuid ?? generateFallbackUuid
  const pad = (n: number): string => String(n).padStart(2, '0')
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const timeStr = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`

  // 使用唯一哨兵保留首次出现的 {{cursor}} 位置，避免正文内原有字符冲突。
  const CURSOR_SENTINEL = '\uE000CAI_CURSOR\uE001'
  let cursorMarked = false

  const renderedWithSentinel = content.replace(TOKEN_REGEX, (_full, innerRaw: string) => {
    const token = innerRaw.trim()
    const lower = token.toLowerCase()
    if (lower === 'date') return dateStr
    if (lower === 'time') return timeStr
    if (lower === 'datetime') return `${dateStr} ${timeStr}`
    if (lower === 'weekday') return WEEKDAYS_ZH[now.getDay()]
    if (lower === 'uuid') return nextUuid()
    if (lower === 'clipboard') return clipboardText
    if (lower === 'cursor') {
      if (!cursorMarked) {
        cursorMarked = true
        return CURSOR_SENTINEL
      }
      return ''
    }

    const parsed = parseInteractiveToken(token)
    if (!parsed) return _full
    const userVal = variableValues[parsed.key]
    if (typeof userVal === 'string' && userVal.length > 0) {
      return userVal
    }
    if (parsed.defaultValue) {
      return parsed.defaultValue
    }
    return `{{${parsed.label}}}`
  })

  const sentinelIndex = renderedWithSentinel.indexOf(CURSOR_SENTINEL)
  if (sentinelIndex === -1) {
    return { text: renderedWithSentinel, cursorOffsetLeft: 0 }
  }

  const before = renderedWithSentinel.slice(0, sentinelIndex)
  const after = renderedWithSentinel.slice(sentinelIndex + CURSOR_SENTINEL.length)
  // 使用码点长度计算左移步数，兼容中文与代理对字符。
  const cursorOffsetLeft = Array.from(after).length
  return {
    text: before + after,
    cursorOffsetLeft
  }
}

/**
 * 按触发词、标题、标签、简介与正文的相关度检索短语，并结合使用频次排序。
 * @param items 全部短语条目。
 * @param rawQuery 用户输入的搜索词。
 * @param limit 最多返回条数。
 * @returns 按相关度降序排列的匹配短语列表。
 */
export function searchSnippets(items: SnippetItem[], rawQuery: string, limit = 8): SnippetItem[] {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return []

  const terms = query.split(/\s+/).filter(Boolean)
  const scored: Array<{ item: SnippetItem; score: number }> = []

  for (const item of items) {
    const keyword = item.keyword.toLowerCase()
    const title = item.title.toLowerCase()
    const desc = item.description.toLowerCase()
    const tags = item.tags.join(' ').toLowerCase()
    const categoryLabel = (SNIPPET_CATEGORY_LABELS[item.category] || '').toLowerCase()
    const haystack = `${keyword} ${title} ${desc} ${tags} ${categoryLabel} ${item.category}`

    // 多词搜索要求全部词项至少命中标题/触发词/标签/简介/分类或正文之一。
    const contentLower = item.content.toLowerCase()
    if (!terms.every((term) => haystack.includes(term) || contentLower.includes(term))) {
      continue
    }

    let score = 0
    if (keyword && keyword === query) score += 200
    else if (keyword && keyword.startsWith(query)) score += 140
    else if (keyword && keyword.includes(query)) score += 90

    if (title === query) score += 160
    else if (title.startsWith(query)) score += 110
    else if (title.includes(query)) score += 75

    if (tags.includes(query) || categoryLabel.includes(query) || item.category === query) {
      score += 55
    }
    if (desc.includes(query)) score += 40
    if (score === 0) score += 20

    // 高频使用的短语小幅加权，但不压过触发词精确命中。
    score += Math.min(25, item.useCount * 2)
    scored.push({ item, score })
  }

  return scored
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score
      if (right.item.useCount !== left.item.useCount)
        return right.item.useCount - left.item.useCount
      return left.item.title.localeCompare(right.item.title, 'zh-CN')
    })
    .slice(0, limit)
    .map((entry) => entry.item)
}

/**
 * 校验并解析外部导入的 JSON 短语包，拒绝非法格式。
 * @param rawText JSON 文本。
 * @returns 校验通过的导入条目数组。
 * @throws JSON 无效或缺少合法条目时抛错。
 */
export function parseSnippetPackJson(rawText: string): SnippetUpsertInput[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new Error('短语包 JSON 格式无效')
  }

  const rawItems = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as SnippetPackFile).items)
      ? (parsed as SnippetPackFile).items
      : null

  if (!rawItems) {
    throw new Error('短语包缺少 items 数组')
  }

  const validCategories = new Set<SnippetCategory>(['ai-prompts', 'docker', 'sqlserver', 'custom'])
  const results: SnippetUpsertInput[] = []

  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    const title = typeof obj.title === 'string' ? obj.title.trim() : ''
    const content = typeof obj.content === 'string' ? obj.content : ''
    if (!title || !content.trim()) continue

    const category: SnippetCategory = validCategories.has(obj.category as SnippetCategory)
      ? (obj.category as SnippetCategory)
      : 'custom'
    const tags = Array.isArray(obj.tags)
      ? obj.tags
          .filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0)
          .map((tag) => tag.trim())
      : []

    results.push({
      title,
      description: typeof obj.description === 'string' ? obj.description.trim() : '',
      keyword: typeof obj.keyword === 'string' ? obj.keyword.trim() : '',
      category,
      tags,
      content,
      autoExpand: obj.autoExpand !== false
    })
  }

  if (results.length === 0) {
    throw new Error('短语包中没有可导入的有效条目')
  }
  return results
}

/**
 * 判断双花括号内部是否为 Go template 表达式（如 Docker `--format "{{.Names}}"`、`{{range ...}}`、`{{end}}`），
 * 这类语法属于命令本身参数，不应被识别为用户交互填空。
 * @param token 去除双花括号后的内部文本。
 * @returns 若为 Go template 表达式则返回 true。
 */
function isGoTemplateToken(token: string): boolean {
  if (token.startsWith('.') || token.startsWith('$') || token.startsWith('-')) {
    return true
  }
  return /^(?:range|end|if|else|with|index|json|len|printf|template|block|define)\b/.test(token)
}

/**
 * 解析单个交互式变量语法（兼容 `input:名称:默认值`、`名称:默认值` 与纯提示文本）。
 * @param token 去除双花括号后的内部文本。
 * @returns 结构化变量描述；若为 Go template 或非法语法则返回 null。
 */
function parseInteractiveToken(token: string): SnippetTemplateVariable | null {
  if (isGoTemplateToken(token)) return null

  let body = token
  if (/^input:/i.test(body)) {
    body = body.slice('input:'.length).trim()
  }
  if (!body) return null

  const colonIdx = body.indexOf(':')
  const label = (colonIdx >= 0 ? body.slice(0, colonIdx) : body).trim()
  const defaultValue = colonIdx >= 0 ? body.slice(colonIdx + 1).trim() : ''
  if (!label) return null

  const preferClipboard = /粘贴|剪贴板|代码|日志|文本|报错|页面|成品/i.test(label)
  return {
    key: label,
    label,
    defaultValue,
    preferClipboard
  }
}

/**
 * 生成兜底 UUID v4（在无外部注入时使用）。
 * @returns UUID 字符串。
 */
function generateFallbackUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16)
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}
