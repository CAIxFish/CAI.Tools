import { describe, expect, it } from 'vitest'
import { normalizeDesktopPetConfig } from '../../src/shared/desktopPetTypes'
import {
  DSH_PET_HEAD,
  PetStrokeRecognizer
} from '../../src/main/core/desktopPet/naturalInteraction'

describe('dsh pet configuration and natural geometry', /**
 * 验证配置迁移与角色独立头部识别边界。
 * @returns 无返回值。
 */ () => {
  it('preserves the original character and keeps AI disabled for legacy settings', /**
   * 旧配置不得隐式切换角色或开启模型调用。
   * @returns 无返回值。
   */ () => {
    expect(normalizeDesktopPetConfig({ size: 'large', paused: true })).toMatchObject({
      petId: 'builtin-default',
      size: 'large',
      paused: true,
      aiReactions: false
    })
  })

  it('preserves an explicitly selected dsh character and an explicit AI opt in', /**
   * 只接受明确角色与布尔值 AI 开关。
   * @returns 无返回值。
   */ () => {
    expect(normalizeDesktopPetConfig({ petId: 'dsh-pet', aiReactions: true })).toMatchObject({
      petId: 'dsh-pet',
      aiReactions: true
    })
    expect(normalizeDesktopPetConfig({ petId: 'unknown', aiReactions: 'true' })).toMatchObject({
      petId: 'builtin-default',
      aiReactions: false
    })
  })

  it('recognizes the dsh head region without accepting the same motion on its body', /**
   * 相同轨迹只在 dsh 头部触发一次，身体运动不能触发。
   * @returns 无返回值。
   */ () => {
    const head = new PetStrokeRecognizer()
    const body = new PetStrokeRecognizer()
    const points = [72, 96, 120, 96, 72, 96, 120]
    const detected: boolean[] = []
    const rejected: boolean[] = []
    for (let index = 0; index < points.length; index += 1) {
      detected.push(head.sample(points[index], 80, index * 100, true, DSH_PET_HEAD))
      rejected.push(body.sample(points[index], 190, index * 100, true, DSH_PET_HEAD))
    }
    expect(detected.filter(Boolean)).toHaveLength(1)
    expect(rejected.some(Boolean)).toBe(false)
  })
})
