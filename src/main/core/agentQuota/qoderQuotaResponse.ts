import type { AgentQuotaMetric } from '@shared/agentQuota'

const numberFormat = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  maximumFractionDigits: 4
})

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
 * 读取非负有限数值，兼容数字和十进制数字字符串。
 * @param value 上游字段值。
 * @returns 非负数值，缺失或非法时返回 undefined。
 */
function nonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : undefined
  }
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
  }
  return undefined
}

/**
 * 按用量页精度格式化积分，去掉浮点尾差并保留真实零值。
 * @param value 非负积分数值。
 * @returns 展示文本，缺失时返回 undefined。
 */
function displayCredits(value: number | undefined): string | undefined {
  return value === undefined ? undefined : numberFormat.format(value)
}

/**
 * 规范化上游时间戳（秒、毫秒或 ISO 字符串）为毫秒时间戳。
 * @param value 上游时间字段。
 * @returns 有效的毫秒时间戳，缺失或非法时返回 undefined。
 */
export function parseQoderTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined
    const ms = value < 1e12 ? value * 1000 : value
    return ms < 8.64e15 ? Math.round(ms) : undefined
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim()
    const numeric = Number(trimmed)
    if (Number.isFinite(numeric) && numeric > 0) {
      const ms = numeric < 1e12 ? numeric * 1000 : numeric
      return ms < 8.64e15 ? Math.round(ms) : undefined
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  return undefined
}

/**
 * 从单个配额桶对象提取总额、已用、剩余和可选到期时间。
 * @param label 面向用户的额度名称。
 * @param raw 原始配额桶对象。
 * @param fallbackExpiresAt 顶层账期到期时间（仅套餐桶兜底使用）。
 * @returns 格式化后的额度项，桶无效时返回 null。
 */
function parseBucket(
  label: string,
  raw: unknown,
  fallbackExpiresAt?: number
): AgentQuotaMetric | null {
  const bucket = record(raw)
  if (Object.keys(bucket).length === 0) return null

  // 同时兼容 camelCase（SDK / sash v2）和 snake_case（OpenAPI v2）字段口径。
  const total = nonNegativeNumber(
    bucket.total ?? bucket.cap ?? bucket.totalCredits ?? bucket.total_credits
  )
  const used = nonNegativeNumber(bucket.used ?? bucket.usedCredits ?? bucket.used_credits)
  let remaining = nonNegativeNumber(
    bucket.remaining ?? bucket.remainingCredits ?? bucket.remaining_credits
  )
  if (remaining === undefined && total !== undefined && used !== undefined) {
    remaining = Math.max(0, total - used)
  }
  if (total === undefined && used === undefined && remaining === undefined) return null

  const expiresAt =
    parseQoderTimestamp(
      bucket.expiresAt ?? bucket.expires_at ?? bucket.expireAt ?? bucket.expire_at
    ) ?? fallbackExpiresAt

  const metric: AgentQuotaMetric = {
    label,
    unit: 'Credits',
    total: displayCredits(total),
    used: displayCredits(used),
    remaining: displayCredits(remaining)
  }
  if (expiresAt !== undefined) metric.expiresAt = expiresAt
  return metric
}

/**
 * 展开 Qoder OpenAPI / sash 响应信封，提取实际的配额对象。
 * @param payload 接口返回的顶层 JSON。
 * @returns 包含额度桶的对象。
 */
function unwrapUsageRoot(payload: unknown): Record<string, unknown> {
  const top = record(payload)
  const data = record(top.data ?? top.result)
  const candidate = Object.keys(data).length > 0 ? data : top
  const nested = record(candidate.qoderUsage ?? candidate.qoder_usage)
  return Object.keys(nested).length > 0 ? nested : candidate
}

/**
 * 解析 Qoder 国际版实时额度响应，保留套餐、加购与组织共享积分及账期到期时间。
 * @param payload Qoder 额度接口返回的 JSON。
 * @returns 可展示的独立额度项目列表。
 */
export function parseQoderQuota(payload: unknown): AgentQuotaMetric[] {
  const root = unwrapUsageRoot(payload)
  const billingPeriod = record(root.billingPeriod ?? root.billing_period)
  const planExpiresAt = parseQoderTimestamp(
    root.expiresAt ??
      root.expires_at ??
      billingPeriod.expireAt ??
      billingPeriod.expire_at ??
      billingPeriod.expiresAt ??
      billingPeriod.expires_at
  )

  // 按套餐、加购、组织共享顺序投影，保持与设置页卡片展示口径一致。
  const entries: Array<[string, unknown, number | undefined]> = [
    [
      '套餐积分',
      root.userQuota ?? root.user_quota ?? root.planQuota ?? root.plan_quota,
      planExpiresAt
    ],
    [
      '加购积分',
      root.addOnQuota ?? root.add_on_quota ?? root.addonQuota ?? root.addon_quota,
      undefined
    ],
    [
      '组织共享积分',
      root.orgResourcePackage ?? root.org_resource_package ?? root.sharedQuota ?? root.shared_quota,
      undefined
    ]
  ]

  const metrics: AgentQuotaMetric[] = []
  for (const [label, bucket, fallbackExpiresAt] of entries) {
    const metric = parseBucket(label, bucket, fallbackExpiresAt)
    if (metric) metrics.push(metric)
  }
  return metrics
}
