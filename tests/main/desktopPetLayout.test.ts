import { describe, expect, it } from 'vitest'
import { DSH_PET_BUBBLE_SPACE, getDesktopPetViewport } from '../../src/shared/desktopPetLayout'

describe('desktop pet canvas and bubble geometry', /**
 * 验证新增气泡空间不会缩小画布或进入素材命中坐标系。
 * @returns 无返回值。
 */ () => {
  it.each([
    { width: 228, height: 128 },
    { width: 342, height: 192 },
    { width: 456, height: 256 }
  ])(
    'preserves the original dsh canvas size %j',
    /**
     * 三种角色尺寸均只增加气泡区，不按扩大后的窗口高度缩放素材。
     * @param canvas 原有的宠物画布尺寸。
     * @returns 无返回值。
     */ (canvas) => {
      const window = { width: canvas.width, height: canvas.height + DSH_PET_BUBBLE_SPACE }
      const viewport = getDesktopPetViewport(window, true)
      expect(viewport).toEqual({ ...canvas, x: 0, y: DSH_PET_BUBBLE_SPACE })
      expect(viewport.height).toBeLessThan(window.height)
    }
  )

  it.each([
    { width: 48, height: 48 },
    { width: 144, height: 192 }
  ])(
    'keeps the full viewport for ball or built-in pet %j',
    /**
     * 球入口与图集角色不预留视频宠物的气泡区域。
     * @param window 不带气泡区的窗口尺寸。
     * @returns 无返回值。
     */ (window) => {
      expect(getDesktopPetViewport(window, false)).toEqual({ ...window, x: 0, y: 0 })
    }
  )

  it('keeps normalization valid while a native resize is incomplete', /**
   * 窗口几何过渡期间不得返回零或负画布高度。
   * @returns 无返回值。
   */ () => {
    expect(getDesktopPetViewport({ width: 342, height: DSH_PET_BUBBLE_SPACE }, true).height).toBe(1)
    expect(getDesktopPetViewport({ width: 342, height: 48 }, true).height).toBe(1)
  })

  it('does not mutate the native window bounds', /**
   * 画布换算不可改变后续拖动、夹取及持久化使用的原生窗口尺寸。
   * @returns 无返回值。
   */ () => {
    const window = { width: 342, height: 320 }
    const viewport = getDesktopPetViewport(window, true)
    expect(window).toEqual({ width: 342, height: 320 })
    expect(viewport).not.toBe(window)
  })
})
