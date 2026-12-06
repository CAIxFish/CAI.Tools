import type { AgentQuotaMetric } from '@shared/agentQuota'

const numberFormat = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  maximumFractionDigits: 4
})

const KNOWN_BUCKETS: Record<string, { label: string; order: number }> = {
  'gemini-5h': { label: 'Gemini · 5 小时', order: 0 },
  'gemini-weekly': { label: 'Gemini · 每周', order: 1 },
  '3p-5h': { label: '第三方模型 · 5 小时', order: 2 },
  '3p-weekly': { label: '第三方模型 · 每周', order: 3 }
}

// 1970-01-01T00:00:00Z 表示满额桶尚未触发重置计时，超过 1970-01-02 才视为有效重置时刻。
const MIN_VALID_RESET_EPOCH_MS = 86_400_000

/**
 * 将第三方 JSON 限定为便于读取字段的对象。
 * @param value 未验证的数据。
 * @returns 普通对象或空对象。
 */
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * 解析 Antigravity statusLine 桶中的重置时间，忽略未启动计时的零值纪元。
 * @param bucket 单个额度桶对象。
 * @param checkedAt 本次快照采集毫秒时间戳。
 * @returns 有效重置毫秒时间戳，无有效倒计时时返回 undefined。
 */
function parseResetTime(bucket: Record<string, unknown>, checkedAt: number): number | undefined {
  if (typeof bucket.reset_time === 'string' && bucket.reset_time.trim()) {
    const parsed = Date.parse(bucket.reset_time.trim())
    if (Number.isFinite(parsed) && parsed > MIN_VALID_RESET_EPOCH_MS) {
      return parsed
    }
  }
  const seconds = bucket.reset_in_seconds
  if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 && seconds < 3.2e7) {
    return Math.round(checkedAt + seconds * 1000)
  }
  return undefined
}

/**
 * 为未预置的额度桶键名生成可读展示名称。
 * @param key 官方 statusLine quota 对象的键名。
 * @returns 长度受限的展示名称。
 */
function bucketLabel(key: string): string {
  const known = KNOWN_BUCKETS[key]
  if (known) return known.label
  return key
    .slice(0, 80)
    .replace(/-5h$/i, ' · 5 小时')
    .replace(/-weekly$/i, ' · 每周')
}

/**
 * 将 Antigravity CLI 官方 statusLine 的 quota 结构映射为统一的额度指标。
 * @param quota 官方 statusLine JSON 中的 quota 字段。
 * @param checkedAt 快照采集时间（毫秒时间戳）。
 * @returns 按固定优先级排序的额度指标列表。
 */
export function mapAntigravityQuota(quota: unknown, checkedAt: number): AgentQuotaMetric[] {
  const buckets = record(quota)
  const entries = Object.entries(buckets).sort(([a], [b]) => {
    const orderA = KNOWN_BUCKETS[a]?.order ?? 100
    const orderB = KNOWN_BUCKETS[b]?.order ?? 100
    return orderA !== orderB ? orderA - orderB : a.localeCompare(b)
  })

  const metrics: AgentQuotaMetric[] = []
  for (const [key, raw] of entries) {
    const bucket = record(raw)
    if (bucket.disabled === true) continue

    const fraction = bucket.remaining_fraction
    const amount = bucket.remaining_amount
    const expiresAt = parseResetTime(bucket, checkedAt)

    if (typeof fraction === 'number' && Number.isFinite(fraction) && fraction >= 0) {
      // 将 [0, 1] 比例钳位并保留两位小数，避免展示浮动脉冲尾差。
      const percent = Math.round(Math.min(1, fraction) * 10_000) / 100
      const metric: AgentQuotaMetric = {
        label: bucketLabel(key),
        unit: '%',
        remaining: numberFormat.format(percent)
      }
      if (expiresAt !== undefined) metric.expiresAt = expiresAt
      metrics.push(metric)
      continue
    }

    if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
      const metric: AgentQuotaMetric = {
        label: bucketLabel(key),
        unit: 'Credits',
        remaining: numberFormat.format(amount)
      }
      if (expiresAt !== undefined) metric.expiresAt = expiresAt
      metrics.push(metric)
    }
  }
  return metrics
}
