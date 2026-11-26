import type { AgentQuotaMetric } from '@shared/agentQuota'

interface QoderBucket {
  total?: number
  used?: number
  remaining?: number
  unit?: string
}

/**
 * 保留上游报告的非负额度，包括明确的零。
 * @param value 服务端报告的额度。
 * @returns 可显示的数值文本，缺失或非法时不填充。
 */
function amount(value: number | undefined): string | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? String(value)
    : undefined
}

/**
 * 保留 Qoder 的套餐、加购与共享额度，忽略单次会话用量。
 * @param result Qoder SDK 使用量响应。
 * @returns 可显示的独立额度项目。
 */
export function mapQoderQuota(
  result: {
    userQuota?: QoderBucket
    addOnQuota?: QoderBucket
    orgResourcePackage?: Omit<QoderBucket, 'total'> & { cap?: number }
  } | null
): AgentQuotaMetric[] {
  const entries: Array<[string, QoderBucket | undefined]> = [
    ['套餐积分', result?.userQuota],
    ['加购积分', result?.addOnQuota],
    [
      '组织共享积分',
      result?.orgResourcePackage && {
        ...result.orgResourcePackage,
        total: result.orgResourcePackage.cap
      }
    ]
  ]
  return entries.flatMap(([label, bucket]) => {
    if (!bucket) return []
    const total = amount(bucket.total)
    const used = amount(bucket.used)
    const remaining = amount(bucket.remaining)
    if (total === undefined && used === undefined && remaining === undefined) return []
    return [{ label, unit: 'Credits', total, used, remaining }]
  })
}
