import type { TraeCreditPack, TraeQuota } from '@shared/traeQuota'

/**
 * 将第三方 JSON 缩小为可读取字段的对象。
 * @param value 未验证的响应值。
 * @returns 普通记录或空记录。
 */
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * 读取服务端以数值或十进制字符串表示的非负积分。
 * @param value 单个数量字段。
 * @returns 有限非负数或 null。
 */
function amount(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value))) {
    return null
  }
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

/**
 * 解析官网用量响应，保留余额和可用积分包。
 * @param payload TRAE 用量接口返回的 JSON。
 * @param checkedAt 当前查询时间，单位为毫秒。
 * @returns 余额快照，无法判断余额时返回 null。
 */
export function parseTraeQuota(payload: unknown, checkedAt: number): TraeQuota | null {
  const root = record(payload)
  if (root.code !== undefined && amount(root.code) !== 0) return null
  const data = record(root.data ?? root)
  const summary = record(data.usage_summary)
  const total = amount(summary.total_amount)
  const used = amount(summary.consumed_amount)

  // 官方页面可用积分按已消耗和有效期扣减，免费权益记录可以没有积分上限。
  const packs: TraeCreditPack[] = []
  let creditsKnown = false
  const entries = data.user_entitlement_pack_list
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      const pack = record(entry)
      const info = record(pack.entitlement_base_info)
      const limit = amount(record(info.quota).credits_limit)
      if (limit === null) continue
      const consumed = amount(record(pack.usage).credits_amount)
      if (consumed === null && pack.usage != null) continue
      creditsKnown = true
      const deadline = amount(pack.expire_time ?? info.end_time)
      const expiresAt = deadline ? (deadline < 1e12 ? deadline * 1000 : deadline) : null
      const remaining = Math.max(0, limit - (consumed ?? 0))
      if (!remaining || (expiresAt !== null && expiresAt <= checkedAt)) continue
      const name = pack.display_desc || pack.group_name
      packs.push({
        name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : '积分包',
        remaining,
        expiresAt
      })
    }
  }

  // 汇总字段齐备时使用服务端口径，缺失时仅在有数值明细的情况下求和。
  if ((total === null || used === null) && !creditsKnown) return null
  return {
    remaining:
      total !== null && used !== null
        ? Math.max(0, total - used)
        : packs.reduce((sum, pack) => sum + pack.remaining, 0),
    packs: packs.sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity)),
    checkedAt
  }
}
