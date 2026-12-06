import { describe, expect, it } from 'vitest'
import { parseTraeQuota } from '../../src/main/core/traeQuota/traeQuotaResponse'

const checkedAt = Date.UTC(2026, 10, 25)

describe('TRAE CN quota response', () => {
  it('takes the balance from the summary and lists usable packs in expiration order', () => {
    const pack = { entitlement_base_info: { quota: { credits_limit: 150 } } }
    expect(
      parseTraeQuota(
        {
          code: 0,
          usage_summary: { total_amount: 500, consumed_amount: 200.25 },
          user_entitlement_pack_list: [
            { ...pack, display_desc: '未标到期', usage: { credits_amount: 5 } },
            {
              ...pack,
              group_name: '签到奖励',
              expire_time: checkedAt / 1000 + 3600,
              usage: { credits_amount: 34.75 }
            },
            { ...pack, display_desc: '已到期', expire_time: checkedAt / 1000 - 10 },
            { ...pack, display_desc: '已用完', usage: { credits_amount: 150 } },
            { display_desc: '免费权益' }
          ]
        },
        checkedAt
      )
    ).toEqual({
      remaining: 299.75,
      checkedAt,
      packs: [
        { name: '签到奖励', remaining: 115.25, expiresAt: checkedAt + 3_600_000 },
        { name: '未标到期', remaining: 145, expiresAt: null }
      ]
    })
  })

  it('can use remaining pack amounts when the website supplies the list without a summary', () => {
    expect(
      parseTraeQuota(
        {
          data: {
            user_entitlement_pack_list: [
              {
                entitlement_base_info: { quota: { credits_limit: '100.5' } },
                usage: { credits_amount: 0.5 }
              }
            ]
          }
        },
        checkedAt
      )?.remaining
    ).toBe(100)
  })

  it('distinguishes a confirmed zero from missing or unsuccessful responses', () => {
    const response = { usage_summary: { total_amount: 0, consumed_amount: 0 } }
    expect(parseTraeQuota(response, checkedAt)?.remaining).toBe(0)
    expect(parseTraeQuota({ code: 401, data: response }, checkedAt)).toBeNull()
    expect(parseTraeQuota({ usage_summary: { total_amount: 100 } }, checkedAt)).toBeNull()
    expect(parseTraeQuota({ user_entitlement_pack_list: [] }, checkedAt)).toBeNull()
  })
})
