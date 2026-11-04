import { normalizeDesktopPetConfig } from '../../../shared/desktopPetTypes'

export interface CompanionMigrationRecord {
  version: 1
  migratedAt: number
  previousDesktopPet: unknown
  previousPosition: unknown
  previousFloatingBallEnabled: unknown
  geometryStatus: 'pending' | 'applied' | 'preserved-existing'
  targetPetId?: string
}

/**
 * 将旧宿主配置与恢复备份投影到同一设置文档，调用者负责一次持久化。
 * @param settings 当前宿主设置对象。
 * @param now 迁移时刻的毫秒时间戳。
 * @returns 是否需要写入及完整新文档；无变化时返回原引用。
 * @throws 输入不是普通对象或时间无效时抛错。
 */
export function migrateDesktopCompanionSettings(
  settings: Record<string, unknown>,
  now: number
): { changed: boolean; settings: Record<string, unknown> } {
  if (!settings || Array.isArray(settings) || Object.getPrototypeOf(settings) !== Object.prototype)
    throw new Error('伙伴迁移设置必须为普通对象')
  if (!Number.isFinite(now) || now < 0) throw new Error('伙伴迁移时间无效')
  const old = settings.desktopPet
  const source = old && typeof old === 'object' ? (old as Record<string, unknown>) : undefined
  if (source?.petId === 'dsh-pet' || (old === undefined && settings.floatingBallEnabled !== true))
    return { changed: false, settings }

  // 备份与活动配置放在同一 LMDB 文档，失败不会留下只有半边的迁移状态。
  const existing = settings.desktopCompanionMigration as CompanionMigrationRecord | undefined
  const record: CompanionMigrationRecord =
    existing?.version === 1
      ? structuredClone(existing)
      : {
          version: 1,
          migratedAt: now,
          previousDesktopPet: structuredClone(old ?? null),
          previousPosition: structuredClone(settings.floatingBallPosition ?? null),
          previousFloatingBallEnabled: structuredClone(settings.floatingBallEnabled ?? false),
          geometryStatus: 'pending'
        }
  return {
    changed: true,
    settings: {
      ...settings,
      desktopPet: normalizeDesktopPetConfig(old),
      desktopCompanionMigration: record
    }
  }
}

/**
 * 将旧 3:4 画框换算为完整引擎的 16:9 画布宽度，保留旧画框高度。
 * @param source 原始旧角色配置。
 * @returns 旧画框和目标画布尺寸，单位为 DIP。
 */
export function legacyCompanionGeometry(source: unknown): {
  width: number
  height: number
  size: number
} {
  const size =
    source && typeof source === 'object' ? (source as Record<string, unknown>).size : undefined
  const width = size === 'small' ? 96 : size === 'large' ? 192 : 144
  const height = Math.round((width * 4) / 3)
  return { width, height, size: Math.round((height * 16) / 9) }
}

/**
 * 在旧屏幕内夹取全局位置，再转换为引擎使用的主屏锚点偏移。
 * @param position 旧窗口的全局坐标。
 * @param geometry 目标画布尺寸。
 * @param area 旧位置所在屏幕的工作区。
 * @param primary 主屏工作区，用于引擎起始角落计算。
 * @returns 可保留左侧负坐标与副屏位置的起始偏移。
 */
export function legacyCompanionPosition(
  position: { x: number; y: number },
  geometry: { size: number; height: number },
  area: { x: number; y: number; width: number; height: number },
  primary: { x: number; y: number }
): { corner: string; marginX: number; marginY: number } {
  const x = Math.max(area.x, Math.min(area.x + Math.max(0, area.width - geometry.size), position.x))
  const y = Math.max(
    area.y,
    Math.min(area.y + Math.max(0, area.height - geometry.height), position.y)
  )
  return { corner: 'top-left', marginX: x - primary.x, marginY: y - primary.y }
}
