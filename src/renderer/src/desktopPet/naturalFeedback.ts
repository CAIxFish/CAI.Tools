import type { PetNaturalEvent } from '../../../shared/desktopPetTypes'

const durations: Record<PetNaturalEvent, number> = { stroke: 1000, settle: 650, wake: 900 }

export interface NaturalFeedbackFrame {
  progress: number
  alpha: number
  lift: number
}

/**
 * 计算短暂装饰的独立时钟，不修改角色帧、比例或素材。
 * @param kind 已验证的自然事件。
 * @param elapsed 反馈累计的活动毫秒数，暂停期间由调用方冻结。
 * @returns 有界装饰参数，时间非法或播放完成时返回 null。
 */
export function getNaturalFeedbackFrame(
  kind: PetNaturalEvent,
  elapsed: number
): NaturalFeedbackFrame | null {
  const duration = durations[kind]
  if (!duration || !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= duration) return null
  const progress = elapsed / duration
  return {
    progress,
    alpha: Math.min(1, progress / 0.15, (1 - progress) / 0.3),
    lift: progress * 10
  }
}

/**
 * 在现有角色周围绘制非交互的短暂装饰，始终留在原画布内。
 * @param context 宠物画布上下文。
 * @param width 实际画布宽度。
 * @param height 实际画布高度。
 * @param kind 自然事件种类。
 * @param frame 当前装饰参数。
 * @returns 无返回值。
 */
export function drawNaturalFeedback(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  kind: PetNaturalEvent,
  frame: NaturalFeedbackFrame
): void {
  context.save()
  context.scale(width / 192, height / 256)
  context.globalAlpha = frame.alpha
  context.lineWidth = 1.8
  if (kind === 'settle') {
    context.strokeStyle = '#83cfa8'
    context.beginPath()
    context.ellipse(104, 234, 24 + frame.progress * 14, 3 + frame.progress * 2, 0, 0, Math.PI * 2)
    context.stroke()
  } else if (kind === 'stroke') {
    context.fillStyle = '#e68aa6'
    for (const x of [44, 59]) {
      const y = 115 - frame.lift - (x === 59 ? 8 : 0)
      context.beginPath()
      context.moveTo(x, y + 4)
      context.bezierCurveTo(x - 11, y - 2, x - 5, y - 10, x, y - 5)
      context.bezierCurveTo(x + 5, y - 10, x + 11, y - 2, x, y + 4)
      context.fill()
    }
  } else {
    context.strokeStyle = '#e9c76a'
    const y = 112 - frame.lift
    context.beginPath()
    context.moveTo(48, y - 7)
    context.lineTo(48, y + 7)
    context.moveTo(41, y)
    context.lineTo(55, y)
    context.stroke()
  }
  context.restore()
}
