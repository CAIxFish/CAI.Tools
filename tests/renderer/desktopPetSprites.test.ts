import { describe, expect, it } from 'vitest'
import manifestData from '../../src/renderer/src/desktopPet/assets/manifest.json'
import { getLookDirection, getSpriteIndex } from '../../src/renderer/src/desktopPet/sprites'
import { validatePetManifest } from '../../src/shared/desktopPetManifest'

const manifest = validatePetManifest(manifestData, 1536, 2288)

describe('小屁豚原画状态映射', /**
 * 验证真实图集方向、动作优先级及自然反馈映射。
 * @returns 无返回值。
 */ () => {
  it('uses all sixteen clockwise directions and keeps the neutral body still', /**
   * 检查顺时针16方向及无输入时固定帧。
   * @returns 无返回值。
   */ () => {
    expect(getLookDirection({ x: 0, y: 0 })).toBeNull()
    expect(getSpriteIndex(manifest, 'idle', 5000, { x: 0, y: 0 })).toBe(0)
    for (let direction = 0; direction < 16; direction++) {
      const angle = (direction * Math.PI) / 8
      const gaze = { x: Math.sin(angle), y: -Math.cos(angle) }
      expect(getLookDirection(gaze)).toBe(direction)
      expect(getSpriteIndex(manifest, 'idle', 0, gaze)).toBe(72 + direction)
      expect(getSpriteIndex(manifest, 'idle', 9999, gaze)).toBe(72 + direction)
    }
  })

  it('gives drag and wave priority over gaze and uses the actual frame counts', /**
   * 检查宿主动作不会被张望覆盖，闭眼引用正确源列。
   * @returns 无返回值。
   */ () => {
    const gaze = { x: 1, y: 0 }
    expect(getSpriteIndex(manifest, 'running-right', 310, gaze)).toBe(11)
    expect(getSpriteIndex(manifest, 'running-left', 310, gaze)).toBe(19)
    expect(getSpriteIndex(manifest, 'waving', 1100, gaze)).toBe(27)
    expect(getSpriteIndex(manifest, 'coffee', 1300, gaze)).toBe(51)
    expect(getSpriteIndex(manifest, 'sleeping', 1300, gaze)).toBe(1)
  })

  it('uses review, jump and wave for distinct natural gestures', /**
   * 检查三类自然动作各自使用既定源动画。
   * @returns 无返回值。
   */ () => {
    const gaze = { x: 0, y: -1 }
    expect(getSpriteIndex(manifest, 'idle', 0, gaze, { kind: 'stroke', elapsed: 500 })).toBe(67)
    expect(getSpriteIndex(manifest, 'idle', 0, gaze, { kind: 'settle', elapsed: 300 })).toBe(34)
    expect(getSpriteIndex(manifest, 'idle', 0, gaze, { kind: 'wake', elapsed: 500 })).toBe(26)
  })
})
