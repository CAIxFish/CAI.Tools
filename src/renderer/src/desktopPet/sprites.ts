import type {
  PetAction,
  PetManifest,
  PetNaturalEvent,
  PetSpriteAction
} from '../../../shared/desktopPetTypes'
import { getPetFrame } from './player'

// 保留既有交互坐标和窗口尺寸；原素材在舞台内等比绘制，绝不拉伸身体。
export const PET_STAGE = { width: 192, height: 256, spriteY: 40 } as const

const naturalClips: Record<PetNaturalEvent, PetSpriteAction> = {
  stroke: 'review',
  settle: 'jumping',
  wake: 'waving'
}

/**
 * 将屏幕方向量化为从正上方起顺时针排列的16个原画方向。
 * @param gaze 归一化鼠标方向。
 * @returns 方向编号；中心附近返回 null，使用安静待机原画。
 */
export function getLookDirection(gaze: { x: number; y: number }): number | null {
  if (!Number.isFinite(gaze.x) || !Number.isFinite(gaze.y) || Math.hypot(gaze.x, gaze.y) < 0.12)
    return null
  const angle = Math.atan2(gaze.x, -gaze.y)
  return (Math.round(angle / (Math.PI / 8)) + 16) % 16
}

/**
 * 选择实际绘制的原画切片；前台动作与自然反馈优先于待机张望。
 * @param manifest 已验证的原画清单。
 * @param action 宿主动作。
 * @param elapsed 动作有效时间。
 * @param gaze 鼠标相对方向。
 * @param natural 当前自然事件及其独立时钟。
 * @returns 实际图集下标，用于画面和透明命中同步。
 */
export function getSpriteIndex(
  manifest: PetManifest,
  action: PetAction,
  elapsed: number,
  gaze: { x: number; y: number },
  natural: { kind: PetNaturalEvent; elapsed: number } | null = null
): number {
  if (natural) {
    const clip = manifest.clips[naturalClips[natural.kind]]
    if (clip) {
      // 将一次源动画完整放入自然反馈窗口，避免过早截断末帧。
      const duration = clip.durationsMs.reduce(
        /**
         * 累计源动画时长。
         * @param total 已累计时间。
         * @param ms 当前帧时长。
         * @returns 新的累计时间。
         */
        (total, ms) => total + ms,
        0
      )
      const windows: Record<PetNaturalEvent, number> = { stroke: 1000, settle: 650, wake: 900 }
      const frame = getPetFrame(clip, (natural.elapsed * duration) / windows[natural.kind]).frame
      return clip.row * manifest.columns + (clip.startColumn ?? 0) + frame
    }
  }
  if (action === 'idle') {
    const direction = getLookDirection(gaze)
    const clip = manifest.clips[direction !== null && direction >= 8 ? 'look-lower' : 'look-upper']
    if (direction !== null && clip)
      return clip.row * manifest.columns + (clip.startColumn ?? 0) + (direction % 8)
  }
  const clip = manifest.clips[action]
  return (
    clip.row * manifest.columns +
    (clip.startColumn ?? 0) +
    getPetFrame(clip, action === 'idle' ? 0 : elapsed).frame
  )
}

/**
 * 将原始单格等比绘制到固定交互舞台；同一函数供画面与 alpha 掩码使用。
 * @param context 目标画布上下文，调用方负责目标缩放与清理。
 * @param atlas 原始透明精灵图。
 * @param manifest 已验证的单格与网格。
 * @param index 实际图集下标。
 * @returns 无返回值。
 */
export function drawSpriteFrame(
  context: CanvasRenderingContext2D,
  atlas: ImageBitmap,
  manifest: PetManifest,
  index: number
): void {
  const { width, height } = manifest.cell
  context.drawImage(
    atlas,
    (index % manifest.columns) * width,
    Math.floor(index / manifest.columns) * height,
    width,
    height,
    0,
    PET_STAGE.spriteY,
    width,
    height
  )
}
