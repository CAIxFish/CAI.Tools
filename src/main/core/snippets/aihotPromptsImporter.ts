import { net } from 'electron'
import type { SnippetItem } from '../../../shared/snippets'

export const AIHOT_PROMPTS_URL = 'https://aihot.news/prompts'

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
const FETCH_TIMEOUT_MS = 15_000

/**
 * aihot.news 单条提示词原始结构。
 */
export interface AihotRawPrompt {
  slug: string
  category: string
  title: string
  what: string
  text: string
  keywords: string
}

const AIHOT_SUBCATEGORY_LABELS: Record<string, string> = {
  learn: '学习',
  think: '思辨',
  self: '认识自己',
  coding: 'Coding'
}

/**
 * 将单条 aihot.news 提示词转换为 CAI.Tools 快捷短语条目。
 * @param prompt 原始提示词对象。
 * @param nowIso 写入时间戳（ISO 字符串）。
 * @returns 规范化的短语条目。
 */
export function convertAihotPromptToSnippet(
  prompt: AihotRawPrompt,
  nowIso: string = new Date().toISOString()
): SnippetItem {
  const slug = prompt.slug.trim()
  const subLabel = AIHOT_SUBCATEGORY_LABELS[prompt.category] || prompt.category || '精选'
  const keywordTags = prompt.keywords
    .split(/[\s,，、]+/)
    .map((word) => word.trim())
    .filter(Boolean)

  const tags = Array.from(new Set(['aihot', subLabel, ...keywordTags]))

  return {
    id: `aihot:${slug}`,
    title: prompt.title.trim() || slug,
    description: prompt.what.trim() || `来自 aihot.news/prompts（${subLabel}）`,
    keyword: `;ai-${slug}`,
    category: 'ai-prompts',
    tags,
    content: prompt.text,
    origin: 'aihot',
    sourceUrl: `${AIHOT_PROMPTS_URL}/${encodeURIComponent(slug)}`,
    autoExpand: true,
    useCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso
  }
}

/**
 * 从 `https://aihot.news/prompts` 网页 HTML 中解析内嵌 React Router turbo-stream 提示词数据。
 * @param html 页面完整 HTML 源码。
 * @returns 提取出的规范化原始提示词列表。
 * @throws 页面中未找到合法提示词数据时抛错。
 */
export function parseAihotPromptsHtml(html: string): AihotRawPrompt[] {
  const chunkRegex = /streamController\.enqueue\("((?:\\.|[^"\\])*)"\)/g
  const collected: AihotRawPrompt[] = []

  for (const match of html.matchAll(chunkRegex)) {
    let decodedChunk: string
    try {
      decodedChunk = JSON.parse(`"${match[1]}"`) as string
    } catch {
      continue
    }

    let flatTable: unknown
    try {
      flatTable = JSON.parse(decodedChunk)
    } catch {
      continue
    }

    if (!Array.isArray(flatTable)) continue
    const root = resolveTurboStreamValue(flatTable, 0, new Set())
    const prompts = extractPromptsFromResolvedRoot(root)
    if (prompts.length > 0) {
      collected.push(...prompts)
      break
    }
  }

  if (collected.length === 0) {
    throw new Error('未能从 aihot.news/prompts 解析到提示词列表，站点结构可能已调整')
  }

  return collected
}

/**
 * 在线拉取 `https://aihot.news/prompts` 页面并解析最新提示词为短语条目。
 * @param fetchFn 可选的 fetch 实现（用于单元测试注入）。
 * @param nowIso 同步时间戳。
 * @returns 转换完成的最新提示词条目数组。
 * @throws 网络请求失败、超限或解析失败时抛错。
 */
export async function fetchAihotPromptSnippets(
  fetchFn: (input: string, init?: RequestInit) => Promise<Response> = (input, init) =>
    net.fetch(input, init),
  nowIso: string = new Date().toISOString()
): Promise<SnippetItem[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  try {
    const response = await fetchFn(AIHOT_PROMPTS_URL, {
      method: 'GET',
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'CAI.Tools/3.4'
      },
      signal: controller.signal
    })

    if (!response.ok) {
      throw new Error(`拉取 aihot.news/prompts 失败（HTTP ${response.status}）`)
    }

    const html = await response.text()
    if (Buffer.byteLength(html, 'utf8') > MAX_RESPONSE_BYTES) {
      throw new Error('aihot.news 响应体超过安全上限')
    }

    const rawPrompts = parseAihotPromptsHtml(html)
    return rawPrompts.map((prompt) => convertAihotPromptToSnippet(prompt, nowIso))
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 递归还原 React Router turbo-stream 扁平索引表中的对象与数组。
 * @param table 扁平化索引数组。
 * @param nodeOrIndex 节点值或整数索引。
 * @param visiting 防循环引用的当前访问索引集合。
 * @returns 还原后的普通 JS 值。
 */
function resolveTurboStreamValue(
  table: unknown[],
  nodeOrIndex: unknown,
  visiting: Set<number>
): unknown {
  let target = nodeOrIndex
  let visitedIdx: number | null = null

  if (typeof nodeOrIndex === 'number') {
    if (!Number.isInteger(nodeOrIndex) || nodeOrIndex < 0 || nodeOrIndex >= table.length) {
      return undefined
    }
    if (visiting.has(nodeOrIndex)) return undefined
    visiting.add(nodeOrIndex)
    visitedIdx = nodeOrIndex
    target = table[nodeOrIndex]
  }

  try {
    if (Array.isArray(target)) {
      return target.map((child) => resolveTurboStreamValue(table, child, visiting))
    }

    if (target && typeof target === 'object') {
      const obj = target as Record<string, unknown>
      const restored: Record<string, unknown> = {}
      for (const [rawKey, rawVal] of Object.entries(obj)) {
        let key = rawKey
        if (rawKey.startsWith('_') && /^\d+$/.test(rawKey.slice(1))) {
          const keyIndex = Number(rawKey.slice(1))
          const resolvedKey = table[keyIndex]
          if (typeof resolvedKey === 'string') {
            key = resolvedKey
          }
        }
        restored[key] = resolveTurboStreamValue(table, rawVal, visiting)
      }
      return restored
    }

    return target
  } finally {
    if (visitedIdx !== null) {
      visiting.delete(visitedIdx)
    }
  }
}

/**
 * 从还原后的路由 loader 对象树中提取合法的提示词数组。
 * @param root 还原后的根对象。
 * @returns 提取出的原始提示词列表。
 */
function extractPromptsFromResolvedRoot(root: unknown): AihotRawPrompt[] {
  if (!root || typeof root !== 'object') return []
  const loaderData = (root as Record<string, unknown>).loaderData
  if (!loaderData || typeof loaderData !== 'object') return []

  const candidates: unknown[] = []
  for (const frameData of Object.values(loaderData as Record<string, unknown>)) {
    if (frameData && typeof frameData === 'object') {
      const prompts = (frameData as Record<string, unknown>).prompts
      if (Array.isArray(prompts)) {
        candidates.push(...prompts)
      }
    }
  }

  const seen = new Set<string>()
  const results: AihotRawPrompt[] = []
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as Record<string, unknown>
    const slug = typeof item.slug === 'string' ? item.slug.trim() : ''
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    const text = typeof item.text === 'string' ? item.text : ''
    if (!slug || !title || !text.trim() || seen.has(slug)) continue
    seen.add(slug)

    results.push({
      slug,
      category: typeof item.category === 'string' ? item.category.trim() : 'other',
      title,
      what: typeof item.what === 'string' ? item.what.trim() : '',
      text,
      keywords: typeof item.keywords === 'string' ? item.keywords.trim() : ''
    })
  }

  return results
}
