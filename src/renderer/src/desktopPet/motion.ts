import type { PetAction } from '../../../shared/desktopPetTypes'

export const MOTION_DURATION = { transition: 420 }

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
