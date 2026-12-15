import type { AgentQuotaMetric } from '@shared/agentQuota'

const numberFormat = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  maximumFractionDigits: 4
})

const KNOWN_BUCKETS: Record<string, { label: string; order: number }> = {
  'gemini-5h': { label: 'Gemini · 5 小时', order: 0 },
  'gemini-weekly': { label: 'Gemini · 每周', order: 1 }
}

const IGNORED_BUCKET_PREFIX = /^3p-/i
const IGNORED_GROUP_PATTERN = /\b(?:claude|gpt)\b|third[- ]?party|第三方/i

// 1970-01-01T00:00:00Z 表示满额桶尚未触发重置计时，超过 1970-01-02 才视为有效重置时刻。
const MIN_VALID_RESET_EPOCH_MS = 86_400_000

interface OrderedMetric {
  order: number
  key: string
  metric: AgentQuotaMetric
}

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
 * 解析 Antigravity 额度桶中的重置时间，忽略未启动计时的零值纪元。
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
 * 为未预置的扁平额度桶键名生成可读展示名称。
 * @param key 额度桶键名或标识。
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
 * 为未知额度桶生成兼顾模型组和窗口周期的展示名称。
 * @param id 桶标识。
 * @param bucket 原始桶对象。
 * @param groupName 所属模型组名称。
 * @returns 限制在 80 字符以内的名称，无法命名时返回空字符串。
 */
function resolveMetricLabel(
  id: string,
  bucket: Record<string, unknown>,
  groupName: string
): string {
  const known = id ? KNOWN_BUCKETS[id] : undefined
  if (known) return known.label

  const bucketName = typeof bucket.name === 'string' ? bucket.name.trim() : ''
  const windowRaw = typeof bucket.window === 'string' ? bucket.window.trim() : ''
  if (groupName) {
    const windowLabel =
      windowRaw === '5h' ? '5 小时' : windowRaw === 'weekly' ? '每周' : bucketName || windowRaw
    const combined = windowLabel
      ? `${groupName} · ${windowLabel}`
      : id
        ? `${groupName} · ${id}`
        : groupName
    return combined.slice(0, 80)
  }

  const fallback = id || bucketName || windowRaw
  return fallback ? bucketLabel(fallback) : ''
}

/**
 * 将单个 Antigravity 额度桶对象投影为统一指标。
 * @param id 桶标识（可能为空字符串）。
 * @param raw 原始桶对象。
 * @param checkedAt 采集毫秒时间戳。
 * @param groupName 所属模型组名称。
 * @param fallbackOrder 未知桶的原始顺序权重。
 * @returns 排序信息及统一指标；禁用或无可读数值时返回 null。
 */
function projectBucket(
  id: string,
  raw: unknown,
  checkedAt: number,
  groupName: string,
  fallbackOrder: number
): OrderedMetric | null {
  const bucket = record(raw)
  if (bucket.disabled === true) return null
  // 隐藏无实际展示意义的第三方模型（3p-* / Claude / GPT）配额桶。
  if (IGNORED_BUCKET_PREFIX.test(id) || (groupName && IGNORED_GROUP_PATTERN.test(groupName))) {
    return null
  }

  const label = resolveMetricLabel(id, bucket, groupName)
  if (!label) return null

  const known = id ? KNOWN_BUCKETS[id] : undefined
  const order = known ? known.order : fallbackOrder
  const expiresAt = parseResetTime(bucket, checkedAt)

  const fraction = bucket.remaining_fraction
  if (typeof fraction === 'number' && Number.isFinite(fraction) && fraction >= 0) {
    // 将 [0, 1] 比例钳位并保留两位小数，避免展示浮动脉冲尾差。
    const percent = Math.round(Math.min(1, fraction) * 10_000) / 100
    const metric: AgentQuotaMetric = {
      label,
      unit: '%',
      remaining: numberFormat.format(percent)
    }
    if (expiresAt !== undefined) metric.expiresAt = expiresAt
    return { order, key: id || label, metric }
  }

  const amount = bucket.remaining_amount ?? bucket.remaining_count
  if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) {
    const unit =
      typeof bucket.unit === 'string' && bucket.unit.trim() ? bucket.unit.trim() : 'Credits'
    const metric: AgentQuotaMetric = {
      label,
      unit,
      remaining: numberFormat.format(amount)
    }
    if (expiresAt !== undefined) metric.expiresAt = expiresAt
    return { order, key: id || label, metric }
  }

  return null
}

/**
 * 提取第一个非空字符串用于失败诊断归类。
 * @param candidates 候选字段列表。
 * @returns 裁剪后的非空字符串，或 undefined。
 */
function firstText(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return undefined
}

/**
 * 将 Antigravity `agy usage --json` 或兼容结构映射为统一的额度指标。
 * @param quota 完整 `agy usage --json` 响应、data 对象或扁平额度映射。
 * @param checkedAt 快照采集时间（毫秒时间戳）。
 * @returns 按固定优先级排序的额度指标列表。
 */
export function mapAntigravityQuota(quota: unknown, checkedAt: number): AgentQuotaMetric[] {
  const root = record(quota)
  // 解包 `agy usage --json` 的顶层 `command.data` 信封。
  const command = record(root.command)
  const data = Object.keys(record(command.data)).length > 0 ? record(command.data) : root

  const collected: OrderedMetric[] = []
  let unknownIndex = 0

  if (Array.isArray(data.groups)) {
    for (const rawGroup of data.groups) {
      const group = record(rawGroup)
      const groupName = typeof group.name === 'string' ? group.name.trim() : ''
      if (!Array.isArray(group.buckets)) continue
      for (const rawBucket of group.buckets) {
        const bucket = record(rawBucket)
        const id = typeof bucket.id === 'string' ? bucket.id.trim() : ''
        const projected = projectBucket(id, bucket, checkedAt, groupName, 100 + unknownIndex)
        if (projected) {
          if (!KNOWN_BUCKETS[id]) unknownIndex++
          collected.push(projected)
        }
      }
    }
  } else if (Array.isArray(data.buckets)) {
    for (const rawBucket of data.buckets) {
      const bucket = record(rawBucket)
      const id = typeof bucket.id === 'string' ? bucket.id.trim() : ''
      const projected = projectBucket(id, bucket, checkedAt, '', 100 + unknownIndex)
      if (projected) {
        if (!KNOWN_BUCKETS[id]) unknownIndex++
        collected.push(projected)
      }
    }
  } else {
    for (const [key, raw] of Object.entries(data)) {
      const projected = projectBucket(key, raw, checkedAt, '', 100 + unknownIndex)
      if (projected) {
        if (!KNOWN_BUCKETS[key]) unknownIndex++
        collected.push(projected)
      }
    }
  }

  collected.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.key.localeCompare(b.key)))
  return collected.map((entry) => entry.metric)
}

/**
 * 解析 `agy usage --json` 顶层输出，区分业务报错与可用额度列表。
 * @param payload 解析后的 JSON 对象。
 * @param checkedAt 本次采集毫秒时间戳。
 * @returns 指标列表以及非 SUCCESS 状态时的诊断文案。
 */
export function parseAntigravityUsagePayload(
  payload: unknown,
  checkedAt: number
): { metrics: AgentQuotaMetric[]; errorMessage?: string } {
  const top = record(payload)
  if (typeof top.status === 'string' && top.status.toUpperCase() !== 'SUCCESS') {
    const errorObj = record(top.error)
    return {
      metrics: [],
      errorMessage: firstText(
        typeof top.error === 'string' ? top.error : undefined,
        errorObj.message,
        top.message,
        top.response
      )
    }
  }
  return { metrics: mapAntigravityQuota(payload, checkedAt) }
}
