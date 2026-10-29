import type {
  PetAction,
  PetManifest,
  PetNaturalEvent,
  PetSpriteAction
} from '../../../shared/desktopPetTypes'
import { getPetFrame } from './player'

// 保留既有交互坐标和窗口尺寸；原素材在舞台内等比绘制，绝不拉伸身体。
export const PET_STAGE = { width: 192, height: 256, spriteY: 40 } as const

// 以待机帧约 14000 alpha 像素为视觉面积基准，校正不同动作素材的生成尺度。
const PET_FRAME_SCALE_BY_INDEX: Readonly<Record<number, number>> = {
  8: 0.9759,
  9: 0.9729,
  10: 0.9728,
  11: 0.9795,
  12: 0.9717,
  13: 0.9688,
  14: 0.9735,
  15: 0.969,
  16: 0.9759,
  17: 0.9729,
  18: 0.9728,
  19: 0.9795,
  20: 0.9717,
  21: 0.9687,
  22: 0.9735,
  23: 0.969,
  24: 1.0394,
  25: 1.041,
  26: 1.0316,
  27: 1.0436,
  32: 1.0203,
  33: 1.0501,
  34: 1.0669,
  35: 1.0532,
  36: 1.0196,
  48: 0.9785,
  49: 0.9586,
  50: 0.98,
  51: 0.959,
  52: 0.9758,
  53: 0.9545,
  56: 0.9932,
  57: 0.9985,
  58: 1.0127,
  59: 1.006,
  60: 0.9995,
  61: 1.0109,
  64: 0.977,
  65: 0.9773,
  66: 0.9732,
  67: 0.9675,
  68: 0.9791,
  69: 0.9727,
  80: 0.9957,
  81: 1.0199,
  82: 1.0167,
  83: 1.0138,
  84: 1.0102,
  85: 1.0076,
  86: 1.0044,
  87: 1.0025
}

// 空中帧围绕自身脚底缩放，保留原画的起跳高度和落点轨迹。
const PET_FRAME_ANCHOR_Y_BY_INDEX: Readonly<Record<number, number>> = {
  33: 167,
  34: 130,
  35: 168
}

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
 * 返回逐帧等比校正与垂直锚点，消除动作切换时的主体缩放跳变。
 * @param index 实际图集下标。
 * @returns 当前帧的等比缩放和源图垂直锚点。
 */
export function getSpriteFrameLayout(index: number): { scale: number; anchorY: number } {
  return {
    scale: PET_FRAME_SCALE_BY_INDEX[index] ?? 1,
    anchorY: PET_FRAME_ANCHOR_Y_BY_INDEX[index] ?? 196
  }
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
  const { scale, anchorY } = getSpriteFrameLayout(index)
  // 围绕舞台水平中心和当前帧脚底缩放，保持落脚点与动作轨迹不漂移。
  const destinationX = (width / 2) * (1 - scale)
  const destinationY = PET_STAGE.spriteY + anchorY * (1 - scale)
  context.drawImage(
    atlas,
    (index % manifest.columns) * width,
    Math.floor(index / manifest.columns) * height,
    width,
    height,
    destinationX,
    destinationY,
    width * scale,
    height * scale
  )
}
