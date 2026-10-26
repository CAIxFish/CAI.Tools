import type { PetAction, PetNaturalEvent } from '../../../shared/desktopPetTypes'

export const BODY = { x: 104, y: 158, radius: 62, ground: 230 } as const
export const MOTION_DURATION = { run: 800, wave: 1400, coffee: 2400, sleep: 3200, transition: 420 }

export interface PetPose {
  radius: number
  bodyY: number
  direction: number
  stride: number
  phase: number
  wave: number
  waveAngle: number
  cup: number
  cupY: number
  sip: number
}

/**
 * 计算有界缓入缓出，保证动作两端速度为零。
 * @param value 归一化进度。
 * @returns 零到一的平滑进度。
 */
export function smooth(value: number): number {
  const t = Math.max(0, Math.min(1, value))
  return t * t * (3 - 2 * t)
}

/**
 * 判断动作是否属于共享步态相位的双向跑动。
 * @param action 当前动作。
 * @returns 是否为跑步。
 */
export function isRunning(action: PetAction): boolean {
  return action === 'running-left' || action === 'running-right'
}

/**
 * 转向保留步态相位，其他动作从起手姿势开始。
 * @param previous 上一个动作。
 * @param next 下一个动作。
 * @param elapsed 已累计的动作时间。
 * @returns 新动作的初始时间。
 */
export function nextActionElapsed(previous: PetAction, next: PetAction, elapsed: number): number {
  return isRunning(previous) && isRunning(next) ? Math.max(0, elapsed) : 0
}

/**
 * 用移动速度驱动有限步频，避免快拖慢跑或指针抖动导致极端节奏。
 * @param distance 水平移动距离，单位 DIP。
 * @param milliseconds 两次采样间隔。
 * @returns 有界播放倍率。
 */
export function runningRate(distance: number, milliseconds: number): number {
  if (!Number.isFinite(distance) || !Number.isFinite(milliseconds) || milliseconds <= 0) return 1
  return Math.max(0.65, Math.min(1.65, Math.abs(distance) / milliseconds / 0.55))
}

/**
 * 安静待机采用低频眨眼；轻抚、唤醒和喝咖啡拥有明确的眼睑表现。
 * @param elapsed 当前动作的有效时间。
 * @param action 当前动作。
 * @param natural 当前自然反馈。
 * @param naturalElapsed 自然反馈有效时间。
 * @returns 眼睛张开比例。
 */
export function eyeOpening(
  elapsed: number,
  action: PetAction,
  natural?: PetNaturalEvent,
  naturalElapsed = 0
): number {
  if (natural === 'stroke') return 1 - Math.sin(Math.PI * smooth(naturalElapsed / 1000)) * 0.93
  if (natural === 'wake') return 0.08 + 0.92 * smooth(naturalElapsed / 650)
  if (action === 'coffee') {
    const t = elapsed / MOTION_DURATION.coffee
    return 1 - smooth((t - 0.3) / 0.12) * (1 - smooth((t - 0.66) / 0.12)) * 0.95
  }
  const blink = Math.max(0, elapsed) % 5200
  if (blink < 4800 || blink > 5000) return 1
  return Math.max(0.06, Math.abs(blink - 4900) / 100)
}

/**
 * 按同一圆形身体约束计算动作，手脚与道具使用连续轨迹。
 * @param action 当前动作。
 * @param elapsed 动作有效时间。
 * @returns 可用于绘图和几何验证的姿态。
 */
export function getPose(action: PetAction, elapsed: number): PetPose {
  const run = isRunning(action),
    direction = action === 'running-left' ? -1 : 1
  const phase = (Math.max(0, elapsed) / MOTION_DURATION.run) * Math.PI * 2
  const stride = run ? Math.sin(phase) : 0
  const waveTime = Math.max(0, elapsed) / MOTION_DURATION.wave
  const wave =
    action === 'waving' ? smooth(waveTime / 0.22) * (1 - smooth((waveTime - 0.7) / 0.3)) : 0
  const coffeeTime = Math.max(0, elapsed) / MOTION_DURATION.coffee
  const cup =
    action === 'coffee' ? smooth(coffeeTime / 0.18) * (1 - smooth((coffeeTime - 0.82) / 0.18)) : 0
  const sip =
    action === 'coffee'
      ? smooth((coffeeTime - 0.15) / 0.2) * (1 - smooth((coffeeTime - 0.64) / 0.2))
      : 0
  return {
    radius: BODY.radius,
    bodyY: BODY.y - (run ? 1.8 * Math.sin(phase * 2) ** 2 : 0),
    direction,
    stride,
    phase,
    wave,
    waveAngle: wave * (-0.88 + Math.sin(waveTime * Math.PI * 8) * 0.13),
    cup,
    cupY: 210 - sip * 29,
    sip
  }
}
