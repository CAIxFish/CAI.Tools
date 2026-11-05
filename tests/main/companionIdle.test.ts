import { describe, expect, it, vi } from 'vitest'
import { CompanionIdleController } from '../../src/main/core/desktopPet/companionIdle'

/**
 * 构造可控时间、系统输入和睡眠所有权，避免依赖真实桌面。
 * @returns 控制器、记录以及可修改的系统状态。
 */
function fixture() {
  const state = { now: 0, idle: 0, allowed: true, ids: ['one', 'two'] }
  const sleeping = new Map<string, string>()
  let sequence = 0
  const adapter = {
    listEligibleIds: vi.fn(() => state.ids),
    enter: vi.fn((id: string, token: string, allowed: () => boolean) => {
      if (!allowed() || sleeping.has(id)) return false
      sleeping.set(id, token)
      return true
    }),
    owns: vi.fn((id: string, token: string) => sleeping.get(id) === token),
    wake: vi.fn((id: string, token: string) => {
      if (sleeping.get(id) !== token) return false
      sleeping.delete(id)
      return true
    })
  }
  const controller = new CompanionIdleController({
    readIdleSeconds: () => state.idle,
    nowMs: () => state.now,
    isAllowed: () => state.allowed,
    adapter,
    thresholdMs: 5_000,
    createToken: () => `token-${++sequence}`
  })
  return { state, sleeping, adapter, controller }
}

describe('桌面伙伴自然空闲控制器', () => {
  it('空闲达到阈值后逐只自动睡眠，输入后只唤醒匹配 token', () => {
    const { state, sleeping, adapter, controller } = fixture()
    controller.sample()
    state.now = 5_000
    state.idle = 5
    controller.sample()
    expect([...sleeping.keys()]).toEqual(['one', 'two'])
    expect(adapter.enter).toHaveBeenCalledTimes(2)
    // 用户已手动接管第二只，之前的自动 token 不再持有它。
    sleeping.set('two', 'manual')
    state.now = 6_000
    state.idle = 0
    controller.sample()
    expect(sleeping.get('one')).toBeUndefined()
    expect(sleeping.get('two')).toBe('manual')
    expect(adapter.wake).toHaveBeenCalledOnce()
  })

  it('引擎清除自动归属后持续空闲，取锁释放时可以重新自动入睡', () => {
    const { state, sleeping, adapter, controller } = fixture()
    state.ids = ['one']
    controller.sample()
    state.now = 5_000
    state.idle = 5
    controller.sample()
    expect(sleeping.get('one')).toBe('token-1')
    // 外部取锁会唤醒并清除原 owner；锁持有期间不允许重新入睡。
    sleeping.delete('one')
    let locked = true
    adapter.enter.mockImplementation((id, token, allowed) => {
      if (locked || !allowed() || sleeping.has(id)) return false
      sleeping.set(id, token)
      return true
    })
    state.now = 6_000
    state.idle = 6
    controller.sample()
    expect(sleeping.has('one')).toBe(false)
    locked = false
    state.now = 7_000
    state.idle = 7
    controller.sample()
    expect(sleeping.get('one')).toBe('token-3')
  })

  it('手动接管自动睡眠后不能被后续采样或输入唤醒', () => {
    const { state, sleeping, controller } = fixture()
    state.ids = ['one']
    controller.sample()
    state.now = 5_000
    state.idle = 5
    controller.sample()
    sleeping.set('one', 'manual')
    state.now = 6_000
    state.idle = 6
    controller.sample()
    expect(sleeping.get('one')).toBe('manual')
    state.now = 7_000
    state.idle = 0
    controller.sample()
    expect(sleeping.get('one')).toBe('manual')
  })

  it('门控关闭期间冻结时间，恢复后不把冻结时间计入阈值', () => {
    const { state, sleeping, controller } = fixture()
    controller.sample()
    state.now = 2_000
    state.idle = 2
    controller.sample()
    state.allowed = false
    controller.sample()
    state.now = 22_000
    state.idle = 22
    controller.sample()
    state.allowed = true
    controller.sample()
    expect(sleeping.size).toBe(0)
    state.now = 25_000
    state.idle = 25
    controller.sample()
    expect(sleeping.size).toBe(2)
  })

  it('冻结期间有系统输入时，恢复后条件唤醒并重新计时', () => {
    const { state, sleeping, controller } = fixture()
    controller.sample()
    state.now = 5_000
    state.idle = 5
    controller.sample()
    state.allowed = false
    controller.sample()
    // 恢复时空闲秒数可能大于冻结前，必须比较输入起点而非仅比较秒数大小。
    state.now = 20_000
    state.idle = 8
    state.allowed = true
    controller.sample()
    expect(sleeping.size).toBe(0)
    state.now = 24_000
    state.idle = 12
    controller.sample()
    expect(sleeping.size).toBe(0)
  })

  it('入睡前出现输入或门控变化时最终检查拒绝过期请求', () => {
    const { state, sleeping, adapter, controller } = fixture()
    controller.sample()
    state.now = 5_000
    state.idle = 5
    adapter.enter.mockImplementationOnce((id, token, allowed) => {
      state.idle = 0
      if (!allowed()) return false
      sleeping.set(id, token)
      return true
    })
    controller.sample()
    expect(sleeping.size).toBe(0)
    expect(adapter.enter).toHaveBeenCalledTimes(1)
  })

  it('重置只条件唤醒本代 token，销毁后不再采样', () => {
    const { state, sleeping, adapter, controller } = fixture()
    controller.sample()
    state.now = 5_000
    state.idle = 5
    controller.sample()
    sleeping.set('one', 'manual')
    controller.reset()
    expect(sleeping.get('one')).toBe('manual')
    expect(sleeping.has('two')).toBe(false)
    controller.dispose()
    adapter.enter.mockClear()
    state.now = 20_000
    state.idle = 20
    controller.sample()
    expect(adapter.enter).not.toHaveBeenCalled()
  })

  it('空闲读数无效时冻结进度，不会触发入睡', () => {
    const { state, adapter, controller } = fixture()
    controller.sample()
    state.now = 5_000
    state.idle = Number.NaN
    controller.sample()
    state.now = 10_000
    state.idle = 10
    controller.sample()
    expect(adapter.enter).not.toHaveBeenCalled()
  })

  it('单只唤醒抛错不会阻断其他伙伴，后续采样重试同一 token', () => {
    const { state, sleeping, adapter, controller } = fixture()
    controller.sample()
    state.now = 5_000
    state.idle = 5
    controller.sample()
    const oldWake = adapter.wake.getMockImplementation()!
    let fails = true
    adapter.wake.mockImplementation((id, token) => {
      if (id === 'one' && fails) throw new Error('temporarily unavailable')
      return oldWake(id, token)
    })
    state.now = 6_000
    state.idle = 0
    expect(() => controller.sample()).not.toThrow()
    expect(sleeping.get('one')).toBe('token-1')
    expect(sleeping.has('two')).toBe(false)
    fails = false
    state.now = 7_000
    state.idle = 1
    controller.sample()
    expect(sleeping.size).toBe(0)
    expect(adapter.wake).toHaveBeenLastCalledWith('one', 'token-1')
  })

  it('销毁后的未完成唤醒可以显式重试，且不得重新入睡', () => {
    const { state, sleeping, adapter, controller } = fixture()
    controller.sample()
    state.now = 5_000
    state.idle = 5
    controller.sample()
    const oldWake = adapter.wake.getMockImplementation()!
    let fails = true
    adapter.wake.mockImplementation((id, token) => {
      if (id === 'one' && fails) throw new Error('temporarily unavailable')
      return oldWake(id, token)
    })
    controller.dispose()
    expect(sleeping.get('one')).toBe('token-1')
    expect(sleeping.has('two')).toBe(false)
    expect(controller.retryPendingWake()).toBe(1)
    fails = false
    expect(controller.retryPendingWake()).toBe(0)
    expect(sleeping.size).toBe(0)
    adapter.enter.mockClear()
    state.now = 15_000
    state.idle = 15
    controller.sample()
    expect(adapter.enter).not.toHaveBeenCalled()
  })
})
