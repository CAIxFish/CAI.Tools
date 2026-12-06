import { FLOW_TOOLS } from './flowModel.mjs'

export const QUICK_ACTION_LIMIT = 4
const documentId = 'string-quick-actions-v1'
const toolIds = Object.keys(FLOW_TOOLS)

/**
 * 固定动作领先于自动排序，其余动作按使用次数降序排列，同频按目录顺序。
 * @param {{pinned: string[], counts: Record<string, number>}} preferences 快捷动作设置。
 * @returns {string[]} 顶部可见的动作标识。
 */
export function rankQuickActions({ pinned, counts }) {
  const others = toolIds.filter((tool) => !pinned.includes(tool))
  others.sort((left, right) => (counts[right] ?? 0) - (counts[left] ?? 0))
  return [...pinned, ...others].slice(0, QUICK_ACTION_LIMIT)
}

/**
 * 从插件数据库读取快捷动作的计数、固定顺序和写入修订号。
 * @param {object} db 插件隔离数据库。
 * @returns {{preferences: object, revision?: string}} 已校验的设置和修订号。
 * @throws {Error} 数据库读取失败或配置无法识别。
 */
export function readQuickActions(db) {
  const doc = db.get(documentId)
  if (doc?.error) throw new Error('读取快捷动作设置失败')
  if (!doc) return { preferences: { pinned: [], counts: {} } }

  // 保留无效数据，避免后续的使用计数覆盖未知设置。
  const preferences = JSON.parse(doc.data)
  const { pinned, counts } = preferences ?? {}
  if (
    !Array.isArray(pinned) ||
    pinned.length > QUICK_ACTION_LIMIT ||
    new Set(pinned).size !== pinned.length ||
    pinned.some((tool) => !Object.hasOwn(FLOW_TOOLS, tool)) ||
    !counts ||
    typeof counts !== 'object' ||
    Array.isArray(counts) ||
    Object.entries(counts).some(
      ([tool, count]) =>
        !Object.hasOwn(FLOW_TOOLS, tool) || !Number.isSafeInteger(count) || count < 0
    )
  )
    throw new Error('快捷动作设置无法识别')
  return { preferences, revision: doc._rev }
}

/**
 * 在最新修订上记录一次使用或修改固定状态。
 * @param {object} db 插件隔离数据库。
 * @param {string} tool 动作标识。
 * @param {'use'|'pin'|'unpin'} change 操作。
 * @returns {{pinned: string[], counts: Record<string, number>}} 已写入的设置。
 * @throws {Error} 动作无效、固定已满或数据库写入失败。
 */
export function updateQuickActions(db, tool, change) {
  if (!Object.hasOwn(FLOW_TOOLS, tool)) throw new Error('未知的字符串动作')
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const { preferences, revision } = readQuickActions(db)
    const { pinned, counts } = preferences
    if (change === 'use') {
      counts[tool] = Math.min((counts[tool] ?? 0) + 1, Number.MAX_SAFE_INTEGER)
    } else if (change === 'pin') {
      if (pinned.includes(tool)) return preferences
      if (pinned.length === QUICK_ACTION_LIMIT) throw new Error('快捷动作已固定 4 个，请先取消一个')
      pinned.push(tool)
    } else {
      preferences.pinned = pinned.filter((item) => item !== tool)
    }

    const doc = { _id: documentId, data: JSON.stringify(preferences) }
    if (revision) doc._rev = revision
    const result = db.put(doc)
    if (result?.ok) return preferences
    // 两个插件窗口可能同时写入，只在修订冲突时重新读取并合并本次操作。
    if (result?.name !== 'conflict' || attempt === 1)
      throw new Error(result?.message || '保存快捷动作设置失败')
  }
}
