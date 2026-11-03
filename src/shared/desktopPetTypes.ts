import type { PetUtterance } from './desktopPetCompanionTypes'

export type PetAction = 'idle' | 'running-right' | 'running-left' | 'waving' | 'coffee' | 'sleeping'
export type PetNaturalEvent = 'stroke' | 'settle' | 'wake'
export type PetSpriteAction =
  | PetAction
  | 'jumping'
  | 'failed'
  | 'waiting'
  | 'working'
  | 'review'
  | 'look-upper'
  | 'look-lower'

export interface PetIdleState {
  action: 'idle' | 'coffee' | 'sleeping'
  drink: number
  cycle: number
}
export type PetSize = 'small' | 'medium' | 'large'

export interface DesktopPetConfig {
  version: 1
  mode: 'ball' | 'pet'
  petId: 'builtin-default' | 'dsh-pet'
  size: PetSize
  paused: boolean
  aiReactions: boolean
  lookEnabled: false
}

export interface PetClip {
  row: number
  startColumn?: number
  frames: number
  durationsMs: number[]
  loop: boolean
}

export interface PetManifest {
  schemaVersion: 1
  id: string
  image: string
  cell: { width: number; height: number }
  columns: number
  rows: number
  clips: Record<PetAction, PetClip> & Partial<Record<PetSpriteAction, PetClip>>
}

export interface PetSnapshot {
  config: DesktopPetConfig
  letter: string
  error: string | null
  idle: PetIdleState
}

export type PetIntent =
  | { type: 'press'; active: boolean }
  | { type: 'fileHover'; active: boolean }
  | { type: 'click' | 'doubleClick' | 'contextMenu' }
  | { type: 'dragEnd'; cancelled?: boolean }
  | { type: 'dragStart'; x: number; y: number }
  | { type: 'frame'; index: number }
  | { type: 'coffeeFinished'; cycle: number; drink: number }
  | { type: 'failure'; message: string }

export interface DesktopPetBridge {
  ready(): Promise<PetSnapshot>
  send(intent: PetIntent): void
  masks(masks: Uint8Array[], width: number, height: number): void
  drop(files: File[]): void
  onSnapshot(callback: (snapshot: PetSnapshot) => void): () => void
  onIdle(callback: (state: PetIdleState) => void): () => void
  onGaze(callback: (point: { x: number; y: number }) => void): () => void
  onReaction(callback: (line: PetUtterance) => void): () => void
  onNatural(callback: (event: PetNaturalEvent) => void): () => void
  onInputReset(callback: () => void): () => void
}

export const DEFAULT_DESKTOP_PET_CONFIG: DesktopPetConfig = {
  version: 1,
  mode: 'pet',
  petId: 'builtin-default',
  size: 'medium',
  paused: false,
  aiReactions: false,
  lookEnabled: false
}

/**
 * 将设备配置规范为桌面宠物配置，兼容旧悬浮球数据。
 * @param value 数据库或设置页输入。
 * @returns 不共享引用的规范配置。
 */
export function normalizeDesktopPetConfig(value: unknown): DesktopPetConfig {
  const data = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  // 旧配置继续使用小屁豚；AI 短反馈必须由用户明确开启，未知角色回退内置素材。
  return {
    ...DEFAULT_DESKTOP_PET_CONFIG,
    mode: 'pet',
    petId: data.petId === 'dsh-pet' ? 'dsh-pet' : 'builtin-default',
    size: data.size === 'small' || data.size === 'large' ? data.size : 'medium',
    paused: data.paused === true,
    aiReactions: data.aiReactions === true
  }
}
