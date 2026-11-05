/** 单只伙伴的实例配置；未知字段只保留其既有值。 */
export interface CompanionPet extends Record<string, unknown> {
  id: string
  name?: string
  size?: number
  display?: 'web' | 'desktop' | 'both' | 'none'
  position?: { corner: string; marginX: number; marginY: number }
}

/** 同一种类的实例和默认偏好。 */
export interface CompanionConfigLayer extends Record<string, unknown> {
  pets?: CompanionPet[]
}

/** 在同一配置事务中读取的数据和版本，不含提供商凭据。 */
export interface CompanionConfigurationSnapshot {
  revision: string
  config: Record<string, CompanionConfigLayer>
}

/** 一个种类的完整草稿和读取时的版本。 */
export interface CompanionConfigurationInput {
  revision: string
  entry: string
  value: CompanionConfigLayer
}

/** 冲突保留调用者草稿，不自动重试覆盖。 */
export type CompanionConfigurationResult =
  | { ok: true; snapshot: CompanionConfigurationSnapshot }
  | { ok: false; code: string; error: string; snapshot?: CompanionConfigurationSnapshot }

/** 一条待办记录；未知字段随上游存储原样保留。 */
export interface CompanionTodoItem extends Record<string, unknown> {
  id: string
  text: string
  done: boolean
  dueAt: number | null
  createdAt: number
  updatedAt: number
  completedAt: number | null
  lastRemindedAt: number | null
}

/** 一次成功落盘后的待办变更广播；todos 是排序后的完整快照。 */
export interface CompanionTodoChange {
  type: 'created' | 'updated' | 'removed'
  id: string
  todos: CompanionTodoItem[]
}

/** 迁移判定的结构化原因；宿主日志只输出该枚举与字段存在性，不输出凭据。 */
export type CompanionMigrationReason =
  | 'already-applied'
  | 'no-legacy'
  | 'legacy-host'
  | 'preserved-existing'
  | 'failed-parse'
  | 'skipped-ambiguous'

/** 迁移状态；pending 表示回滚记录已写下但引擎配置尚未写入并校验。 */
export type CompanionMigrationStatus = 'pending' | 'applied' | 'preserved-existing'

/** 已退役的旧 AI 反应偏好；只归档原文，绝不映射为聊天或碎碎念模型。 */
export interface CompanionLegacyReactionsArchive {
  enabled: unknown
  modelRef: unknown
  retired: true
}

/** 桌面伙伴迁移与回滚记录（v2）；previous* 是应用内唯一的迁移前设置凭据。 */
export interface CompanionMigrationRecord {
  version: 2
  migratedAt: number
  previousDesktopPet: unknown
  previousPosition: unknown
  previousFloatingBallEnabled: unknown
  geometryStatus: CompanionMigrationStatus
  reason: CompanionMigrationReason
  targetPetId?: string
  previousReactions: CompanionLegacyReactionsArchive | null
  /** 上次基线写入尝试时刻；缺失表示 pending 记录尚未写过 L2，此时不得覆盖既有用户层。 */
  baselineAttemptAt?: number
  /** 校验失败时保留的可恢复快照（main-config.jsonc.pending-*）。 */
  baselinePendingSnapshot?: string
  /** 迁移写入前保留的旧用户层（main-config.jsonc.bak-*）。 */
  baselineBackupSnapshot?: string
}

/** 迁移入口的判定结果；recorded 表示本次是否真的写入了记录。 */
export interface CompanionMigrationReport {
  reason: CompanionMigrationReason
  recorded: boolean
  hasDesktopPet: boolean
  hasFloatingBallPosition: boolean
  floatingBallEnabled: boolean
  reactionsArchived: boolean
}

/** 显式基线写入后必须逐项校验的值，禁止依赖上游 L1 默认值。 */
export interface CompanionBaselineExpectation {
  size: number
  display: 'desktop' | 'none'
  position: { corner: string; marginX: number; marginY: number }
  whisperEnabled: false
  balanceEnabled: false
  chatModel: { provider: string; model: string }
  whisperModel: { provider: string; model: string }
}
