import { normalizeDesktopPetConfig } from '../../../shared/desktopPetTypes'
import type { CompanionConfigLayer } from '../../../shared/desktopCompanionContracts'
import type {
  CompanionBaselineExpectation,
  CompanionLegacyReactionsArchive,
  CompanionMigrationReason,
  CompanionMigrationRecord,
  CompanionMigrationReport
} from '../../../shared/desktopCompanionContracts'

export type { CompanionMigrationRecord } from '../../../shared/desktopCompanionContracts'
export type { CompanionMigrationReport } from '../../../shared/desktopCompanionContracts'

/** 迁移入口可选的只读上下文；旧 AI 反应原文只归档，不参与模型选择。 */
export interface CompanionMigrationContext {
  reactions?: unknown
}

/** 迁移入口的完整结果；report 供宿主写可观测日志且不含凭据。 */
export interface CompanionMigrationOutcome {
  changed: boolean
  settings: Record<string, unknown>
  report: CompanionMigrationReport
}

/** 显式基线的写入输入；坐标换算由调用方按真实屏幕完成。 */
export interface CompanionBaselineOptions {
  legacySize?: unknown
  displayEnabled: boolean
  mappedPosition?: { corner: string; marginX: number; marginY: number }
}

/** 显式基线的写入结果；expected 用于保存后的字段级校验。 */
export interface CompanionBaselineResult {
  value: CompanionConfigLayer
  expected: CompanionBaselineExpectation
}

/** 目标实例解析结果；歧义时调用方必须跳过写入而不是退回第一个实例。 */
export type CompanionTargetResolution =
  | { status: 'resolved'; index: number; id: string }
  | {
      status: 'skipped-ambiguous'
      detail: 'missing-target' | 'target-not-found'
    }

/**
 * 解析唯一目标实例：记录中的 id 必须唯一命中，或未指定目标且只有一个实例。
 * 任何需要猜测的场景都返回歧义结果，由调用方跳过写入并记录告警。
 * @param pets 引擎当前层的实例列表。
 * @param targetPetId 迁移记录中的目标实例 id。
 * @returns 唯一目标或歧义原因。
 * @throws 实例列表为空、结构无效或实例缺少有效 id 时抛错。
 */
export function resolveCompanionTarget(
  pets: unknown,
  targetPetId: unknown
): CompanionTargetResolution {
  if (!Array.isArray(pets) || pets.length === 0) throw new Error('伙伴实例列表为空')
  const entries = pets.map((pet, index) => {
    if (!isPlainObject(pet) || typeof pet.id !== 'string' || !pet.id)
      throw new Error('伙伴实例缺少有效 id')
    return { index, id: pet.id }
  })
  if (typeof targetPetId === 'string' && targetPetId) {
    // 记录指定的目标必须唯一命中；找不到或重复命中都视为歧义。
    const matches = entries.filter((entry) => entry.id === targetPetId)
    if (matches.length === 1)
      return { status: 'resolved', index: matches[0].index, id: matches[0].id }
    return { status: 'skipped-ambiguous', detail: 'target-not-found' }
  }
  // 未指定目标时只允许单实例这种唯一情形。
  if (entries.length === 1)
    return { status: 'resolved', index: entries[0].index, id: entries[0].id }
  return { status: 'skipped-ambiguous', detail: 'missing-target' }
}

/**
 * 将旧宿主配置、回滚记录与已退役的反应文档投影到同一设置文档，调用者负责一次持久化。
 * 判定以迁移记录和入口事实为准，不再把旧 petId 当作“已迁移”依据；空库同样留下 no-legacy 记录。
 * @param settings 当前宿主设置对象。
 * @param now 迁移时刻的毫秒时间戳。
 * @param context 只读上下文；reactions 为旧 desktop-pet-reactions 文档原文。
 * @returns 是否需要写入、完整新文档及结构化判定。
 * @throws 输入不是普通对象或时间无效时抛错。
 */
export function migrateDesktopCompanionSettings(
  settings: Record<string, unknown>,
  now: number,
  context: CompanionMigrationContext = {}
): CompanionMigrationOutcome {
  if (!settings || Array.isArray(settings) || Object.getPrototypeOf(settings) !== Object.prototype)
    throw new Error('伙伴迁移设置必须为普通对象')
  if (!Number.isFinite(now) || now < 0) throw new Error('伙伴迁移时间无效')
  const source = isPlainObject(settings.desktopPet) ? settings.desktopPet : undefined
  const hasDesktopPet = source !== undefined
  const hasFloatingBallPosition = isLegacyPosition(settings.floatingBallPosition)
  const floatingBallEnabled = settings.floatingBallEnabled === true
  const reactions = archiveLegacyReactions(context.reactions)
  const existing = readExistingRecord(settings.desktopCompanionMigration)
  const report = (
    reason: CompanionMigrationReason,
    recorded: boolean
  ): CompanionMigrationReport => ({
    reason,
    recorded,
    hasDesktopPet,
    hasFloatingBallPosition,
    floatingBallEnabled,
    reactionsArchived: reactions !== null
  })

  if (existing) {
    // 已有终态记录：不重复迁移；仅在旧 v1 记录缺 v2 字段时补写一次，保证反应归档不丢失。
    const settled =
      existing.geometryStatus === 'applied' || existing.geometryStatus === 'preserved-existing'
    if (isCompleteRecord(existing)) {
      return {
        changed: false,
        settings,
        report: report(
          (settled ? 'already-applied' : existing.reason) as CompanionMigrationReason,
          true
        )
      }
    }
    const upgraded = upgradeRecord(existing, now, reactions)
    // 升级写回时若旧 desktopPet 仍携带已退役 aiReactions，只写规范化结果，禁止旧值再次落盘。
    const desktopPetForWrite =
      source && Object.prototype.hasOwnProperty.call(source, 'aiReactions')
        ? normalizeDesktopPetConfig(source)
        : undefined
    return {
      changed: true,
      settings: {
        ...settings,
        ...(desktopPetForWrite ? { desktopPet: desktopPetForWrite } : {}),
        desktopCompanionMigration: upgraded
      },
      report: report(settled ? 'already-applied' : upgraded.reason, true)
    }
  }

  // 无有效记录时无条件写下回滚记录：旧 petId 仅为输入事实，不能作为跳过理由。
  const reason: CompanionMigrationReason =
    hasDesktopPet || floatingBallEnabled ? 'legacy-host' : 'no-legacy'
  const record: CompanionMigrationRecord = {
    version: 2,
    migratedAt: now,
    previousDesktopPet: structuredClone(settings.desktopPet ?? null),
    previousPosition: structuredClone(settings.floatingBallPosition ?? null),
    previousFloatingBallEnabled: floatingBallEnabled,
    geometryStatus: 'pending',
    reason,
    previousReactions: reactions
  }
  return {
    changed: true,
    settings: {
      ...settings,
      desktopPet: normalizeDesktopPetConfig(settings.desktopPet),
      desktopCompanionMigration: record
    },
    report: report(reason, true)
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

/**
 * 在引擎当前完整层上写入显式基线，逐项覆盖会与旧值冲突的上游默认值。
 * 未知字段随整层原样返回，不做白名单重建。
 * @param layer 引擎读取的完整配置层（模板或合并后的用户层）。
 * @param target 目标实例 id 与在 pets[] 中的下标。
 * @param options 旧尺寸预设、旧显示开关与已换算坐标。
 * @returns 写回后的新层与保存后必须校验的期望值。
 * @throws 层结构无效、目标实例缺失或不是唯一候选时抛错。
 */
export function applyCompanionBaseline(
  layer: CompanionConfigLayer,
  target: { id: string; index: number },
  options: CompanionBaselineOptions
): CompanionBaselineResult {
  if (!isPlainObject(layer)) throw new Error('伙伴配置层必须为普通对象')
  const value = structuredClone(layer) as CompanionConfigLayer
  const pets = value.pets
  if (!Array.isArray(pets)) throw new Error('伙伴配置缺少 pets 数组')
  // 多宠物歧义必须在调用方判定并跳过，这里只允许唯一下标命中目标实例。
  const pet = pets[target.index]
  if (!isPlainObject(pet) || pet.id !== target.id) throw new Error('目标伙伴实例不存在')
  const geometry = legacyCompanionGeometry({ size: options.legacySize })
  // 尺寸换算后删除百分比覆盖，避免旧 sizePercent 继续放大或缩小画布。
  pet.size = geometry.size
  delete pet.sizePercent
  const position = options.mappedPosition ?? validPosition(pet.position) ?? DEFAULT_POSITION
  // 形态、碎碎念与余额都显式赋值，禁止 L1 的 both/true 生效。
  pet.display = options.displayEnabled ? 'desktop' : 'none'
  pet.whisperEnabled = false
  pet.balanceEnabled = false
  pet.position = { ...position }
  // 模型显式写空选择（跟随当前对话模型）；上游 modelSelectionValid 要求 provider/model 同时为空或同时非空。
  value.chatModel = { provider: '', model: '' }
  value.whisperModel = { provider: '', model: '' }
  const expected: CompanionBaselineExpectation = {
    size: geometry.size,
    display: options.displayEnabled ? 'desktop' : 'none',
    position: { ...position },
    whisperEnabled: false,
    balanceEnabled: false,
    chatModel: { provider: '', model: '' },
    whisperModel: { provider: '', model: '' }
  }
  return { value, expected }
}

/**
 * 逐项核对保存后的引擎层，返回不一致的字段名用于日志与回滚判断。
 * 只比较显式基线覆盖过的键，未知字段与未编辑键不参与判定。
 * @param layer 再次读取的引擎配置层。
 * @param target 目标实例在 pets[] 中的下标。
 * @param expected 基线写入时记录的期望值。
 * @returns 不一致字段名数组；空数组表示全部命中。
 */
export function verifyCompanionBaseline(
  layer: CompanionConfigLayer | undefined,
  target: { index: number },
  expected: CompanionBaselineExpectation
): string[] {
  const pets = layer?.pets
  const pet = Array.isArray(pets) ? pets[target.index] : undefined
  if (!isPlainObject(pet)) return ['pets']
  const mismatches: string[] = []
  if (Number(pet.size) !== expected.size) mismatches.push('size')
  if (pet.display !== expected.display) mismatches.push('display')
  if (pet.whisperEnabled !== expected.whisperEnabled) mismatches.push('whisperEnabled')
  if (pet.balanceEnabled !== expected.balanceEnabled) mismatches.push('balanceEnabled')
  const position = validPosition(pet.position)
  if (
    !position ||
    position.corner !== expected.position.corner ||
    position.marginX !== expected.position.marginX ||
    position.marginY !== expected.position.marginY
  )
    mismatches.push('position')
  if (!sameModel(layer?.chatModel, expected.chatModel)) mismatches.push('chatModel')
  if (!sameModel(layer?.whisperModel, expected.whisperModel)) mismatches.push('whisperModel')
  return mismatches
}

/** 引擎模板与空库基线使用的显式位置；无旧坐标时也必须写入该值。 */
const DEFAULT_POSITION = { corner: 'top-right', marginX: 24, marginY: 100 }

/**
 * 判断值是否为非数组普通对象。
 * @param value 待判断值。
 * @returns 是否为普通对象。
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 判断旧坐标是否包含可换算的有限数字。
 * @param value 旧 floatingBallPosition。
 * @returns 是否可参与坐标换算。
 */
function isLegacyPosition(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  return Number.isFinite(value.x) && Number.isFinite(value.y)
}

/**
 * 校验并复制引擎位置对象。
 * @param value 引擎 pets[].position。
 * @returns 四个字段都有效时返回副本，否则返回 undefined。
 */
function validPosition(
  value: unknown
): { corner: string; marginX: number; marginY: number } | undefined {
  if (!isPlainObject(value) || typeof value.corner !== 'string') return undefined
  if (!Number.isFinite(value.marginX) || !Number.isFinite(value.marginY)) return undefined
  return {
    corner: value.corner,
    marginX: Number(value.marginX),
    marginY: Number(value.marginY)
  }
}

/**
 * 比较模型选择对象的 provider 与 model。
 * @param value 引擎顶层模型字段。
 * @param expected 基线期望的模型选择。
 * @returns 是否完全一致。
 */
function sameModel(value: unknown, expected: { provider: string; model: string }): boolean {
  if (!isPlainObject(value)) return false
  return value.provider === expected.provider && value.model === expected.model
}

/**
 * 归档旧 AI 反应文档，原样保留布尔开关与模型引用并标注退役。
 * 归档值不参与模型解析，也不生成任何引擎侧模型引用。
 * @param value desktop-pet-reactions 文档原文。
 * @returns 归档对象；文档缺失或结构无效时返回 null。
 */
function archiveLegacyReactions(value: unknown): CompanionLegacyReactionsArchive | null {
  if (!isPlainObject(value)) return null
  // 逐字段复制原文，禁止裁剪、替换或按语义归一化，避免归档阶段丢值。
  return {
    enabled: Object.prototype.hasOwnProperty.call(value, 'enabled')
      ? structuredClone(value.enabled)
      : null,
    modelRef: Object.prototype.hasOwnProperty.call(value, 'modelRef')
      ? structuredClone(value.modelRef)
      : null,
    retired: true
  }
}

/**
 * 读取可能来自旧版本的迁移记录。
 * @param value settings-general.desktopCompanionMigration。
 * @returns 旧记录对象；非普通对象时返回 undefined。
 */
function readExistingRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined
}

/**
 * 判断记录是否已包含 v2 的必填字段（reason 与 previousReactions）。
 * @param record 已有的迁移记录。
 * @returns 是否为完整的 v2 记录。
 */
function isCompleteRecord(record: Record<string, unknown>): boolean {
  return (
    record.version === 2 &&
    typeof record.reason === 'string' &&
    Object.prototype.hasOwnProperty.call(record, 'previousReactions')
  )
}

/**
 * 将旧 v1 记录补齐为 v2；保留首次 migratedAt 与 previous*，避免二次迁移覆盖原始备份。
 * @param existing 已有记录（可能是 v1）。
 * @param now 本次迁移时刻。
 * @param reactions 本次归档的反应偏好。
 * @returns 补写后的 v2 记录。
 */
function upgradeRecord(
  existing: Record<string, unknown>,
  now: number,
  reactions: CompanionLegacyReactionsArchive | null
): CompanionMigrationRecord {
  const status = existing.geometryStatus
  const reason = typeof existing.reason === 'string' ? existing.reason : deriveReason(existing)
  return {
    version: 2,
    migratedAt: Number.isFinite(existing.migratedAt) ? Number(existing.migratedAt) : now,
    previousDesktopPet: 'previousDesktopPet' in existing ? existing.previousDesktopPet : null,
    previousPosition: 'previousPosition' in existing ? existing.previousPosition : null,
    previousFloatingBallEnabled:
      'previousFloatingBallEnabled' in existing ? existing.previousFloatingBallEnabled : false,
    geometryStatus: status === 'applied' || status === 'preserved-existing' ? status : 'pending',
    reason: reason as CompanionMigrationReason,
    targetPetId: typeof existing.targetPetId === 'string' ? existing.targetPetId : undefined,
    previousReactions: Object.prototype.hasOwnProperty.call(existing, 'previousReactions')
      ? (existing.previousReactions as CompanionLegacyReactionsArchive | null)
      : reactions,
    baselineAttemptAt: Number.isFinite(existing.baselineAttemptAt)
      ? Number(existing.baselineAttemptAt)
      : undefined,
    baselinePendingSnapshot:
      typeof existing.baselinePendingSnapshot === 'string'
        ? existing.baselinePendingSnapshot
        : undefined,
    baselineBackupSnapshot:
      typeof existing.baselineBackupSnapshot === 'string'
        ? existing.baselineBackupSnapshot
        : undefined
  }
}

/**
 * 由旧记录内容推断缺失的迁移原因。
 * @param record 旧记录。
 * @returns legacy-host 或 no-legacy。
 */
function deriveReason(record: Record<string, unknown>): CompanionMigrationReason {
  return record.previousDesktopPet != null || record.previousFloatingBallEnabled === true
    ? 'legacy-host'
    : 'no-legacy'
}
