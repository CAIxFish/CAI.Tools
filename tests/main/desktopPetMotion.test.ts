import { describe, expect, it } from 'vitest'
import {
  BODY,
  MOTION_DURATION,
  eyeOpening,
  getPose,
  nextActionElapsed,
  runningRate
} from '../../src/renderer/src/desktopPet/motion'

describe('pet motion continuity', /**
 * 验证造型、不连续输入和动作边界，而不依赖浏览器帧率。
 * @returns 无返回值。
 */ () => {
  it('keeps both directions on the same circular body and opposite step projection', /**
   * 整个周期采样，防止只修好关键帧而中间帧继续变形。
   * @returns 无返回值。
   */ () => {
    for (let time = 0; time <= 1600; time += 13) {
      const right = getPose('running-right', time),
        left = getPose('running-left', time)
      expect(right.radius).toBe(BODY.radius)
      expect(left.radius).toBe(BODY.radius)
      expect(left.bodyY).toBe(right.bodyY)
      expect(left.direction * left.stride).toBe(-right.direction * right.stride)
      expect(right.bodyY).toBeGreaterThanOrEqual(BODY.y - 1.8)
    }
  })
  it('preserves phase under repeated reversals but restarts a new gesture', /**
   * 指针快速折返不能反复停留在跑步首帧。
   * @returns 无返回值。
   */ () => {
    expect(nextActionElapsed('running-right', 'running-left', 733)).toBe(733)
    expect(nextActionElapsed('running-left', 'running-right', 749)).toBe(749)
    expect(nextActionElapsed('running-right', 'waving', 749)).toBe(0)
    expect(nextActionElapsed('idle', 'running-right', 9000)).toBe(0)
  })
  it('finishes gestures with no raised arm or visible cup', /**
   * 起止姿态一致才能无跳变接回待机。
   * @returns 无返回值。
   */ () => {
    for (const time of [0, MOTION_DURATION.wave]) expect(getPose('waving', time).wave).toBe(0)
    for (const time of [0, MOTION_DURATION.coffee]) expect(getPose('coffee', time).cup).toBe(0)
    expect(getPose('coffee', 1200).cup).toBe(1)
    expect(getPose('coffee', 1200).sip).toBe(1)
  })
  it('bounds speed and gives stroke and wake distinct eyelid timing', /**
   * 异常指针间隔不能引入无穷倍率，轻抚和唤醒不再共用挥手。
   * @returns 无返回值。
   */ () => {
    expect(runningRate(100, 0)).toBe(1)
    expect(runningRate(Infinity, 20)).toBe(1)
    expect(runningRate(10000, 1)).toBe(1.65)
    expect(runningRate(1, 1000)).toBe(0.65)
    expect(eyeOpening(0, 'idle', 'stroke', 500)).toBeCloseTo(0.07)
    expect(eyeOpening(0, 'idle', 'wake', 0)).toBeCloseTo(0.08)
    expect(eyeOpening(0, 'idle', 'wake', 700)).toBe(1)
    expect(eyeOpening(1000, 'idle')).toBe(1)
  })
})
