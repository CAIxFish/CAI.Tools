import type { DbFieldRuleAction, DbPartialMaskType } from './mcpDbTypes'

export interface DbAiFieldSelection {
  schemaName?: string
  tableName: string
  columnName: string
}

export interface DbAiModelChoice {
  modelRef: string
  providerName: string
  modelName: string
  targetDomain: string
}

export interface DbAiFieldPreview {
  previewId: string
  model: DbAiModelChoice
  tables: Array<{
    tableName: string
    fields: Array<{ columnName: string; dataType: string }>
  }>
}

export interface DbAiFieldSuggestion extends DbAiFieldSelection {
  action: DbFieldRuleAction
  partialMaskType?: DbPartialMaskType
  reason: string
  example?: string
}
