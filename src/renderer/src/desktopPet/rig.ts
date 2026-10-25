import type { PetAction, PetNaturalEvent } from '../../../shared/desktopPetTypes'
import { BODY, MOTION_DURATION, eyeOpening, getPose, isRunning, smooth } from './motion'

// 边界来自生成 PNG 的最大不透明连通区域，排除相邻单元残留和零散色点。
const PARTS = [
  [47, 81, 346, 337],
  [457, 81, 339, 337],
  [864, 81, 341, 337],
  [132, 528, 190, 234],
  [488, 615, 276, 131],
  [953, 531, 166, 235],
  [54, 848, 353, 349],
  [522, 885, 218, 291],
  [955, 922, 155, 220]
] as const

export interface PetDrawing {
  action: PetAction
  elapsed: number
  gaze?: { x: number; y: number }
  natural?: PetNaturalEvent
  naturalElapsed?: number
  sleepMix?: number
}

/**
 * 绘制单个原画部件，旋转只围绕该部件中心，不拉伸身体。
 * @param ctx 画布上下文。
 * @param image 已解码的分层原画。
 * @param id 部件编号。
 * @param x 目标中心横坐标。
 * @param y 目标中心纵坐标。
 * @param width 目标宽。
 * @param height 目标高。
 * @param angle 转角，单位弧度。
 * @returns 无返回值。
 */
function part(
  ctx: CanvasRenderingContext2D,
  image: CanvasImageSource,
  id: number,
  x: number,
  y: number,
  width: number,
  height: number,
  angle = 0
): void {
  const [sx, sy, sw, sh] = PARTS[id]
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(angle)
  ctx.drawImage(image, sx, sy, sw, sh, -width / 2, -height / 2, width, height)
  ctx.restore()
}

/**
 * 所有朝向共用同一个圆形裁切与直径，透视只发生在球面内部。
 * @param ctx 画布上下文。
 * @param image 分层原画。
 * @param id 球壳部件。
 * @param y 身体圆心高度。
 * @returns 无返回值。
 */
function sphere(
  ctx: CanvasRenderingContext2D,
  image: CanvasImageSource,
  id: number,
  y: number
): void {
  ctx.save()
  ctx.beginPath()
  ctx.arc(BODY.x, y, BODY.radius, 0, Math.PI * 2)
  ctx.clip()
  part(ctx, image, id, BODY.x, y, BODY.radius * 2, BODY.radius * 2)
  ctx.restore()
  // 统一外描边，避免朝向改变时圆壳边缘粗细和抗锯齿跳变。
  ctx.beginPath()
  ctx.arc(BODY.x, y, BODY.radius - 0.7, 0, Math.PI * 2)
  ctx.strokeStyle = '#063b2d'
  ctx.lineWidth = 1.4
  ctx.stroke()
}

/**
 * 用原画眼睛与局部面板采样绘制注视和眼睑，避免旧坐标覆盖新脸型。
 * @param ctx 画布上下文。
 * @param image 分层原画。
 * @param y 身体圆心高度。
 * @param opening 眼睛张开比例。
 * @param gaze 有界注视方向。
 * @returns 无返回值。
 */
function eyes(
  ctx: CanvasRenderingContext2D,
  image: CanvasImageSource,
  y: number,
  opening: number,
  gaze: { x: number; y: number }
): void {
  const left = BODY.x - BODY.radius,
    top = y - BODY.radius
  const sx = 124 / 346,
    sy = 124 / 337
  for (const originalX of [137, 259]) {
    const x = left + (originalX - 47) * sx
    const eyeY = top + (227 - 81) * sy
    // 眼睛区域始终位于奶油面板内部；复用邻近背景而不覆盖面板边缘。
    ctx.drawImage(image, originalX - 13, 205, 70, 10, x - 4.7, eyeY - 2, 25.1, 29.5)
    const width = 43 * sx,
      height = 70 * sy * opening
    if (opening < 0.18) {
      // 闭眼使用柔和弧线表达放松，不把瞳孔压成僵硬的横杠。
      const cy = eyeY + (70 * sy) / 2 + gaze.y * 3
      ctx.beginPath()
      ctx.moveTo(x + 2 + gaze.x * 4, cy)
      ctx.quadraticCurveTo(x + width / 2 + gaze.x * 4, cy + 5, x + width - 2 + gaze.x * 4, cy)
      ctx.strokeStyle = '#171b17'
      ctx.lineWidth = 2.1
      ctx.lineCap = 'round'
      ctx.stroke()
    } else
      ctx.drawImage(
        image,
        originalX,
        227,
        43,
        70,
        x + gaze.x * 4,
        eyeY + (70 * sy - height) / 2 + gaze.y * 3,
        width,
        height
      )
  }
}

/**
 * 从同一组原画部件连续绘制动作，主体永远正圆，所有道具与四肢保持连接。
 * @param ctx 192×256 素材坐标下的画布上下文。
 * @param image 分层原画。
 * @param state 当前动作及有效时钟。
 * @returns 无返回值。
 */
export function drawPetRig(
  ctx: CanvasRenderingContext2D,
  image: CanvasImageSource,
  state: PetDrawing
): void {
  const pose = getPose(state.action, state.elapsed)
  const sleep = Math.max(0, Math.min(1, state.sleepMix ?? (state.action === 'sleeping' ? 1 : 0)))
  const run = isRunning(state.action)
  const facing = run ? (state.action === 'running-left' ? 2 : 1) : 0
  const naturalTime = state.naturalElapsed ?? 0
  const settle =
    state.natural === 'settle'
      ? Math.sin(Math.min(1, naturalTime / 650) * Math.PI * 2) * Math.exp(-naturalTime / 200) * 1.6
      : 0
  const y = pose.bodyY + sleep * 10 + settle
  const armRest = 1 - sleep
  ctx.save()
  // 脚在身体后方；支撑脚触地，摆动脚抬起，不能用整体拉伸伪造步态。
  ctx.globalAlpha = 1 - smooth(sleep)
  for (const side of [-1, 1]) {
    const step = pose.stride * side
    const footX = run ? BODY.x + pose.direction * step * 23 : BODY.x + side * 23
    const footY = run ? 222 - Math.max(0, Math.cos(pose.phase) * side) * 8 : 222
    part(ctx, image, 4, footX, footY, 35, 16, run ? -pose.direction * step * 0.14 : side * 0.05)
  }
  if (!run) for (const side of [-1, 1]) part(ctx, image, 8, BODY.x + side * 62, y - 4, 18, 33)
  if (run)
    part(
      ctx,
      image,
      3,
      BODY.x - pose.direction * pose.stride * 30,
      y + 31,
      23,
      28,
      pose.stride * pose.direction * 0.4
    )
  ctx.globalAlpha = 1
  sphere(ctx, image, facing, y)
  if (!run && sleep < 1) {
    // 先完整覆盖原画睁眼区域，避免降低补片透明度后旧瞳孔重新透出。
    eyes(
      ctx,
      image,
      y,
      eyeOpening(state.elapsed, state.action, state.natural, naturalTime) *
        (1 - smooth(sleep / 0.35) * 0.92),
      state.gaze ?? { x: 0, y: 0 }
    )
    ctx.globalAlpha = 1
  }
  // 眼罩必须覆盖闭合中的眼睛；不能在睡眠层上再次补画待机面板与瞳孔。
  // 睡眠只在同一圆内换装，公共轮廓连续，脚与手同步收拢。
  if (sleep > 0) {
    ctx.globalAlpha = smooth(sleep)
    sphere(ctx, image, 6, y)
    ctx.globalAlpha = 1
  }
  const breathing = Math.sin((state.elapsed / MOTION_DURATION.sleep) * Math.PI * 2)
  const antennaX = BODY.x - sleep * 21
  const antennaY = y - 77 + sleep * 8
  part(
    ctx,
    image,
    5,
    antennaX,
    antennaY,
    27,
    38,
    run ? Math.sin(pose.phase - 0.5) * 0.055 : sleep * breathing * 0.025
  )
  // 咖啡杯从下腹揭示，举起、停留、放回都由同一条轨迹控制。
  if (pose.cup > 0) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, 192, 220)
    ctx.clip()
    ctx.globalAlpha = pose.cup
    part(ctx, image, 7, BODY.x, pose.cupY + (1 - pose.cup) * 22, 26, 35)
    ctx.restore()
  }
  ctx.globalAlpha = armRest
  if (run) {
    part(
      ctx,
      image,
      3,
      BODY.x + pose.direction * pose.stride * 29,
      y + 32,
      26,
      31,
      -pose.direction * pose.stride * 0.45
    )
  } else {
    for (const side of [-1, 1]) {
      const waving = side === -1 ? pose.wave : 0
      const stroked =
        state.natural === 'stroke' ? Math.sin(Math.PI * Math.min(1, naturalTime / 1000)) : 0
      const handX = BODY.x + side * (49 - pose.cup * 31 - sleep * 17) - waving * 4
      const handY = y + 32 - waving * 55 + pose.cup * (pose.cupY - (y + 32)) - stroked * 2
      part(ctx, image, 3, handX, handY, 27, 32, side === -1 ? pose.waveAngle : -0.12)
    }
  }
  ctx.restore()
}
