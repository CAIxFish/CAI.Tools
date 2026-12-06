import type { DbAiFieldPreview, DbAiFieldSuggestion, DbAiModelChoice } from './mcpDbAiTypes'
import type {
  DbEngine,
  DbQueryParams,
  DbQueryResultPayload,
  DbRecentBlockRecord,
  DbSourceConfig,
  DbTableConfig
} from './mcpDbTypes'
import type { McpClientPublicInfo } from './mcpTypes'

export interface DbSettingsSourceInput {
  datasourceId?: string
  displayName: string
  engine: DbEngine
  host: string
  port?: number
  database: string
  username: string
  tlsEnabled: boolean
  caCertPem?: string
  enabled: boolean
  password?: string
}

export interface DbSettingsObject {
  schemaName?: string
  tableName: string
}

export type DbSettingsResult<T> =
  | { success: true; data: T }
  | { success: false; error: string; errorCode?: string }

interface SourceRequest {
  datasourceId: string
}
interface RefreshRequest extends SourceRequest {
  tables?: DbSettingsObject[]
}

export interface DbSettingsApi {
  list(): Promise<
    DbSettingsResult<{
      sources: DbSourceConfig[]
      clients: McpClientPublicInfo[]
      secureStorageAvailable: boolean
    }>
  >
  save(input: DbSettingsSourceInput): Promise<DbSettingsResult<DbSourceConfig>>
  testConnection(
    input: DbSettingsSourceInput
  ): Promise<DbSettingsResult<{ ok: boolean; kind?: string }>>
  rotatePassword(
    input: SourceRequest & { password: string }
  ): Promise<DbSettingsResult<DbSourceConfig>>
  deleteSource(input: SourceRequest): Promise<DbSettingsResult<boolean>>
  refresh(
    input: RefreshRequest
  ): Promise<DbSettingsResult<{ tables: DbTableConfig[]; ruleVersion: number }>>
  parseDdl(
    input: RefreshRequest & { ddl: string }
  ): Promise<DbSettingsResult<{ tables: DbTableConfig[]; ruleVersion: number }>>
  saveRules(
    input: SourceRequest & {
      ruleVersion: number
      tables: DbTableConfig[]
      affectedClientIds: string[]
    }
  ): Promise<DbSettingsResult<DbSourceConfig>>
  setGrant(
    input: SourceRequest & { clientId: string; authorized: boolean; ruleVersion: number }
  ): Promise<DbSettingsResult<DbSourceConfig>>
  trial(
    input: SourceRequest & { sql: string; params?: DbQueryParams }
  ): Promise<DbSettingsResult<DbQueryResultPayload>>
  recentBlocks(input: SourceRequest): Promise<DbSettingsResult<DbRecentBlockRecord[]>>
  aiModels(): Promise<DbSettingsResult<DbAiModelChoice[]>>
  aiPreview(
    input: SourceRequest & {
      modelRef: string
      fields?: Array<DbSettingsObject & { columnName: string }>
    }
  ): Promise<DbSettingsResult<DbAiFieldPreview>>
  aiSuggest(
    input: SourceRequest & { previewId: string }
  ): Promise<DbSettingsResult<DbAiFieldSuggestion[]>>
}
