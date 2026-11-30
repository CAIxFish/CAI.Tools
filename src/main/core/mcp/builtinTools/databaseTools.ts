import { createHash } from 'node:crypto'
import {
  DB_ERROR_MESSAGES,
  type DbQueryParams,
  type DbSourceConfig
} from '../../../../shared/mcp/mcpDbTypes'
import { dbError, type DbQueryExecutor } from '../db/dbQueryExecutor'
import type { DbSourceStore } from '../db/dbSourceStore'
import { DbSqlGuardError, reviewAndRebuildSql } from '../db/dbSqlGuard'
import { redactSecretsInText, truncateUtf8 } from '../mcpDataGuard'
import type { BuiltinMcpToolDefinition, PreparedBuiltinTool } from '../mcpToolRegistry'

const datasourceIdSchema = { type: 'string', minLength: 1 }
const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
}

/**
 * 从已授权名称生成有限长度的审批与审计预览。
 * @param labels 本地确认的名称和目标表。
 * @returns 脱敏后的文本摘要。
 */
function safeSummary(labels: unknown): string {
  return truncateUtf8(redactSecretsInText(JSON.stringify(labels)).text, 2_048).text
}

/**
 * 验证无行工具的最终响应预算。
 * @param value 对外的结构化载荷。
 * @param maxBytes 最终响应字节上限。
 * @param redacted 元数据内容是否经过脱敏。
 * @returns 安全响应及审计信息。
 * @throws 结果超限时返回稳定错误。
 */
function boundedResult(
  value: unknown,
  maxBytes: number,
  redacted = false
): { value: unknown; redacted: boolean } {
  const response = {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value
  }
  if (Buffer.byteLength(JSON.stringify(response)) > maxBytes) throw dbError('DB_EXECUTION_FAILED')
  return { value, redacted }
}

/**
 * 创建数据库工具及四阶段调用所需的受保护预检。
 * @param sources 数据源与列授权仓储。
 * @param executor 数据库查询执行器。
 * @returns 三个内置只读工具。
 */
export function createDatabaseBuiltinTools(
  sources: DbSourceStore,
  executor: DbQueryExecutor
): BuiltinMcpToolDefinition[] {
  const shared = {
    annotations,
    riskLevel: 'R2' as const,
    defaultDisabled: true,
    disallowLegacyShared: true,
    disallowRawSecretOnce: true,
    /**
     * 仅向至少获授一个启用数据源的客户端展示工具。
     * @param clientId 客户端 ID。
     * @returns 客户端是否具备数据源授权。
     */
    isVisible: (clientId: string) => sources.listAuthorizedSourcesForClient(clientId).length > 0
  }

  /**
   * 构造可复核的数据源快照和本次会话免审作用域。
   * @param clientId 调用客户端。
   * @param items 预检时授权且启用的数据源。
   * @returns 数据源权限快照。
   */
  function scope(
    clientId: string,
    items: DbSourceConfig[]
  ): Pick<PreparedBuiltinTool, 'sessionScope' | 'validate'> {
    const revision = createHash('sha256')
      .update(
        JSON.stringify(
          items.map((source) => [
            source.datasourceId,
            source.ruleVersion,
            sources.getAccessRevision(source.datasourceId, clientId)
          ])
        )
      )
      .digest('hex')
    const access = items.map((source) => ({
      source,
      revision: sources.getAccessRevision(source.datasourceId, clientId)
    }))
    return {
      sessionScope: revision,
      /**
       * 丢弃已失去授权或规则版本过期的调用。
       * @returns 无返回值。
       * @throws 数据源授权或规则发生变化时抛出稳定错误。
       */
      validate: () => {
        for (const snapshot of access) {
          const id = snapshot.source.datasourceId
          const current = sources.getAuthorizedSourceForClient(id, clientId)
          if (!current || sources.getAccessRevision(id, clientId) !== snapshot.revision) {
            throw dbError('DB_SOURCE_UNAVAILABLE')
          }
          if (current.ruleVersion !== snapshot.source.ruleVersion) throw dbError('DB_SCHEMA_STALE')
        }
      }
    }
  }

  /**
   * 同样处理不存在和未获授权的数据源。
   * @param args 工具参数。
   * @param clientId 调用客户端。
   * @returns 已授权的数据源配置。
   * @throws 数据源不可用时抛出稳定错误。
   */
  function authorizedSource(args: Record<string, unknown>, clientId: string): DbSourceConfig {
    const source =
      typeof args.datasourceId === 'string'
        ? sources.getAuthorizedSourceForClient(args.datasourceId, clientId)
        : null
    if (!source) throw dbError('DB_SOURCE_UNAVAILABLE')
    return source
  }

  return [
    {
      ...shared,
      name: 'cai_db_list_sources',
      description: '列出当前客户端已获授权的数据库数据源。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      /**
       * 仅准备此客户端已获授的数据源公开信息。
       * @param _args 工具参数。
       * @param context 已鉴权客户端。
       * @returns 可在审批后执行的工具。
       */
      prepare: (_args, { clientId }) => {
        const items = sources.listAuthorizedSourcesForClient(clientId)
        const value = {
          sources: items.map(({ datasourceId, displayName, engine }) => ({
            datasourceId,
            displayName,
            engine
          }))
        }
        return {
          ...scope(clientId, items),
          summary: safeSummary({ sources: items.map((source) => source.displayName) }),
          execute: async (_signal, maxBytes) => boundedResult(value, maxBytes)
        }
      }
    },
    {
      ...shared,
      name: 'cai_db_describe_schema',
      description: '查看已获授权的数据源及其中已确认的表和字段规则。',
      inputSchema: {
        type: 'object',
        required: ['datasourceId'],
        properties: {
          datasourceId: datasourceIdSchema,
          tables: { type: 'array', items: { type: 'string' } }
        }
      },
      /**
       * 预检数据源及过滤条件，仅使用可见对象生成摘要。
       * @param args 工具参数。
       * @param context 已鉴权客户端。
       * @returns 可在审批后执行的工具。
       */
      prepare: (args, { clientId }) => {
        const source = authorizedSource(args, clientId)
        const { tables } = args
        if (
          tables !== undefined &&
          (!Array.isArray(tables) || tables.some((table) => typeof table !== 'string'))
        ) {
          throw dbError('QUERY_REJECTED')
        }
        const selected = new Set(tables?.map((table: string) => table.toLowerCase()))
        let redacted = false
        const visible = source.tables
          .filter(
            (table) =>
              table.enabled &&
              !table.staleReason &&
              (tables === undefined || selected.has(table.tableName.toLowerCase()))
          )
          .map(({ schemaName, tableName, objectType, fields }) => ({
            schemaName,
            tableName,
            objectType,
            fields: fields
              .filter(
                (field) =>
                  field.reviewStatus === 'confirmed' &&
                  field.action !== 'deny' &&
                  !field.mandatoryCredential
              )
              .map(({ columnName, dataType, action, partialMaskType, comment }) => {
                const safeComment = comment ? redactSecretsInText(comment) : undefined
                redacted ||= safeComment?.redacted === true
                return { columnName, dataType, action, partialMaskType, comment: safeComment?.text }
              })
          }))
          .filter((table) => table.fields.length > 0)
        return {
          ...scope(clientId, [source]),
          summary: safeSummary({
            datasource: source.displayName,
            tables: visible.map((table) => table.tableName)
          }),
          execute: async (_signal, maxBytes) =>
            boundedResult(
              { datasourceId: source.datasourceId, tables: visible },
              maxBytes,
              redacted
            )
        }
      }
    },
    {
      ...shared,
      name: 'cai_db_query',
      description: '对已获授权的数据源运行单条参数化只读 SELECT，返回脱敏结果。',
      inputSchema: {
        type: 'object',
        required: ['datasourceId', 'sql'],
        properties: {
          datasourceId: datasourceIdSchema,
          sql: { type: 'string' },
          params: { type: ['array', 'object'] }
        }
      },
      /**
       * 在审批前审查并重建查询，执行只接收已验证的计划。
       * @param args 外部 SQL 与参数。
       * @param context 已鉴权客户端。
       * @returns 审查后的执行闭包及受控审批内容。
       */
      prepare: (args, { clientId }) => {
        const source = authorizedSource(args, clientId)
        /**
         * 保存授权库上的稳定拦截摘要。
         * @param error 当前工具异常。
         * @returns 无返回值。
         */
        const recordBlock = (error: unknown): void => {
          if (!(error instanceof DbSqlGuardError)) return
          sources.recordRecentBlock({
            datasourceId: source.datasourceId,
            datasourceName: source.displayName,
            clientId,
            errorCode: error.errorCode,
            reason: DB_ERROR_MESSAGES[error.errorCode]
          })
        }
        try {
          if (typeof args.sql !== 'string') throw dbError('QUERY_REJECTED')
          const plan = reviewAndRebuildSql({
            engine: source.engine,
            sql: args.sql,
            params: args.params as DbQueryParams | undefined,
            source
          })
          executor.recheck(source, clientId)
          return {
            ...scope(clientId, [source]),
            summary: safeSummary({ datasource: source.displayName, tables: plan.referencedTables }),
            /**
             * 执行已审查查询，提取实际交付行数。
             * @param signal 取消信号。
             * @param maxBytes 最终响应字节预算。
             * @returns 脱敏结果与审计信息。
             * @throws 执行失败时抛出稳定错误。
             */
            execute: async (signal, maxBytes) => {
              try {
                const result = await executor.execute(source, plan, clientId, signal, maxBytes)
                return {
                  value: result.payload,
                  redacted: result.redacted,
                  rowCount: result.payload.rowCount
                }
              } catch (error) {
                recordBlock(error)
                throw error
              }
            }
          }
        } catch (error) {
          recordBlock(error)
          throw error
        }
      }
    }
  ]
}
