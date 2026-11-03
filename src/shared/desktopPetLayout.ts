export const DSH_PET_BUBBLE_SPACE = 128

/**
 * 从浮窗尺寸中分离顶部气泡区与宠物画布，保持命中和绘制使用同一坐标原点。
 * @param size 当前原生窗口的 DIP 尺寸。
 * @param reserveBubble 是否为预留顶部气泡区域的视频宠物。
 * @returns 宠物画布的 DIP 原点和尺寸，高度至少为一以保证坐标归一化有效。
 */
export function getDesktopPetViewport(
  size: { width: number; height: number },
  reserveBubble: boolean
): { x: number; y: number; width: number; height: number } {
  // 气泡区不属于透明素材画布；旧角色和球入口仍使用完整窗口。
  return {
    x: 0,
    y: reserveBubble ? DSH_PET_BUBBLE_SPACE : 0,
    width: size.width,
    height: Math.max(1, size.height - (reserveBubble ? DSH_PET_BUBBLE_SPACE : 0))
  }
}
