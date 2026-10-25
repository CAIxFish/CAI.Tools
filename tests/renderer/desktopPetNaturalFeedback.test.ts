import { expect, test } from 'vitest'
import { getNaturalFeedbackFrame } from '../../src/renderer/src/desktopPet/naturalFeedback'
import type { PetNaturalEvent } from '../../src/shared/desktopPetTypes'

test('natural decorations remain bounded and expire for every event' /**
 * 防止停止重绘后装饰残留，或长时间动画产生越界参数。
 * @returns 无返回值。
 */, () => {
  for (const kind of ['stroke', 'settle', 'wake'] as PetNaturalEvent[]) {
    expect(getNaturalFeedbackFrame(kind, 0)).toMatchObject({ alpha: 0, lift: 0 })
    for (let now = 0; now < 1000; now += 25) {
      const frame = getNaturalFeedbackFrame(kind, now)
      if (!frame) continue
      expect(frame.alpha).toBeGreaterThanOrEqual(0)
      expect(frame.alpha).toBeLessThanOrEqual(1)
      expect(frame.lift).toBeGreaterThanOrEqual(0)
      expect(frame.lift).toBeLessThan(10)
    }
    expect(getNaturalFeedbackFrame(kind, 1000)).toBeNull()
    expect(getNaturalFeedbackFrame(kind, Infinity)).toBeNull()
    expect(getNaturalFeedbackFrame(kind, -1)).toBeNull()
  }
})
