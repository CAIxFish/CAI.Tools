import { describe, expect, it, vi } from 'vitest'
import { AgentQuotaController } from '../../src/main/core/agentQuota/agentQuotaController'
import type { AgentQuotaAdapter, AgentQuotaState } from '../../src/shared/agentQuota'

const reading: AgentQuotaState = {
  status: 'ready',
  reading: { checkedAt: 100, metrics: [{ label: '测试额度', unit: '次', remaining: '0' }] }
}

/**
 * 创建共享默认响应的独立额度请求控制器。
 * @param trae TRAE 测试使用的适配器。
 * @returns 四家额度卡片共用的控制器。
 */
function fixture(trae: AgentQuotaAdapter): AgentQuotaController {
  const other: AgentQuotaAdapter = {
    connect: vi.fn().mockResolvedValue(reading),
    refresh: vi.fn().mockResolvedValue(reading)
  }
  return new AgentQuotaController({
    'trae-cn': trae,
    qoder: other,
    codex: other,
    'deepseek-harness': other,
    antigravity: other
  })
}

describe('AI 应用额度状态', () => {
  it('授权取消后丢弃晚到的余额，其他供应商可以同时读取', async () => {
    const old = Promise.withResolvers<AgentQuotaState>()
    const refresh = vi.fn().mockResolvedValue({ status: 'sign-in-required', reading: null })
    const connect = vi.fn().mockReturnValue(old.promise)
    const controller = fixture({ connect, refresh })

    expect(controller.start('trae-cn', 'connect').status).toBe('connecting')
    expect(controller.start('trae-cn', 'connect').status).toBe('connecting')
    expect(connect).toHaveBeenCalledTimes(1)
    controller.start('qoder', 'refresh')
    await vi.waitFor(() => expect(controller.inspect('qoder')).toEqual(reading))

    expect(controller.cancel('trae-cn').status).toBe('idle')
    expect(connect.mock.calls[0][0].aborted).toBe(true)
    controller.start('trae-cn', 'refresh')
    old.resolve(reading)
    await old.promise
    expect(controller.inspect('trae-cn')).toEqual({ status: 'sign-in-required', reading: null })
    expect(controller.inspect('qoder')).toEqual(reading)
  })

  it('仅在查询暂时失败时显示上次余额，重新授权时清除原账户余额', async () => {
    const refresh = vi.fn().mockResolvedValueOnce(reading).mockResolvedValueOnce({
      status: 'unavailable',
      reading: null
    })
    const connect = vi.fn().mockResolvedValue({ status: 'sign-in-required', reading: null })
    const controller = fixture({ connect, refresh })

    controller.start('trae-cn', 'refresh')
    await vi.waitFor(() => expect(controller.inspect('trae-cn')).toEqual(reading))
    controller.start('trae-cn', 'refresh')
    await vi.waitFor(() =>
      expect(controller.inspect('trae-cn')).toEqual({ ...reading, status: 'unavailable' })
    )
    expect(controller.start('trae-cn', 'connect').reading).toBeNull()
    await vi.waitFor(() => expect(controller.inspect('trae-cn').status).toBe('sign-in-required'))
    expect(controller.inspect('trae-cn').reading).toBeNull()
  })
})
