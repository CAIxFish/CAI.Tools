import { describe, expect, it } from 'vitest'
import { nextActionElapsed, runningRate } from '../../src/renderer/src/desktopPet/motion'

describe('pet sprite playback continuity', /**
 * 验证拖动播放的相位连续性与异常输入边界。
 * @returns 无返回值。
 */ () => {
  it('preserves running phase under reversals and restarts a new gesture', /**
   * 连续转向保留相位，新手势重新起播。
   * @returns 无返回值。
   */ () => {
    expect(nextActionElapsed('running-right', 'running-left', 733)).toBe(733)
    expect(nextActionElapsed('running-left', 'running-right', 749)).toBe(749)
    expect(nextActionElapsed('running-right', 'waving', 749)).toBe(0)
    expect(nextActionElapsed('idle', 'running-right', 9000)).toBe(0)
  })
  it('bounds playback rate for extreme and invalid cursor input', /**
   * 拒绝非法采样并限制极端指针速度的播放倍率。
   * @returns 无返回值。
   */ () => {
    expect(runningRate(100, 0)).toBe(1)
    expect(runningRate(Infinity, 20)).toBe(1)
    expect(runningRate(10000, 1)).toBe(1.65)
    expect(runningRate(1, 1000)).toBe(0.65)
  })
})
