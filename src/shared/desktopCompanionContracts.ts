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
