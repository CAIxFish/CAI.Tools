import { randomUUID } from 'crypto'
import type { McpAuditRecord } from '../../../shared/mcp/mcpTypes'
import { HOST_STORAGE_KEYS } from '../../../shared/storageKeys'
import type { McpKeyValueStore } from './mcpStorageAdapter'

const MAX_AUDIT_RECORDS = 500
const DEFAULT_LIST_LIMIT = 100

/**
 * 记录与查询 MCP 工具调用审计日志（设备本地环形缓冲区，最多保留 500 条）。
 */
export class McpAuditLogger {
  /**
   * 构造审计日志记录器。
   * @param store 底层键值存储适配器。
   * @param now 可注入的时间戳函数（便于测试）。
   */
  constructor(
    private readonly store: McpKeyValueStore,
    private readonly now: () => number = () => Date.now()
  ) {}

  /**
   * 追加一条脱敏后的调用审计记录（最新记录排在最前，超出 500 条自动裁剪尾部）。
   * @param entry 不含 id/timestamp（可选）的审计字段。
   * @returns 落盘后的完整审计记录。
   */
  public record(
    entry: Omit<McpAuditRecord, 'id' | 'timestamp'> & { id?: string; timestamp?: number }
  ): McpAuditRecord {
    const record: McpAuditRecord = {
      id: entry.id || randomUUID(),
      timestamp: entry.timestamp ?? this.now(),
      clientId: entry.clientId,
      clientDisplayName: entry.clientDisplayName,
      toolName: entry.toolName,
      riskLevel: entry.riskLevel,
      decision: entry.decision,
      redacted: entry.redacted,
      durationMs: Math.max(0, Math.round(entry.durationMs)),
      argSummary: entry.argSummary,
      ...(entry.rowCount !== undefined ? { rowCount: entry.rowCount } : {})
    }

    const existing = this.readAll()
    const next = [record, ...existing].slice(0, MAX_AUDIT_RECORDS)
    this.store.put(HOST_STORAGE_KEYS.mcpAuditLog, next)
    return record
  }

  /**
   * 按最新倒序查询审计记录。
   * @param options 过滤与数量限制选项。
   * @returns 满足条件的审计记录列表。
   */
  public list(options?: { limit?: number; clientId?: string }): McpAuditRecord[] {
    const limit =
      typeof options?.limit === 'number' && options.limit > 0
        ? Math.min(MAX_AUDIT_RECORDS, Math.trunc(options.limit))
        : DEFAULT_LIST_LIMIT

    const all = this.readAll()
    const filtered = options?.clientId
      ? all.filter((item) => item.clientId === options.clientId)
      : all
    return filtered.slice(0, limit)
  }

  /**
   * 清空本机 MCP 调用审计日志。
   * @returns 无返回值。
   */
  public clear(): void {
    this.store.put(HOST_STORAGE_KEYS.mcpAuditLog, [])
  }

  /**
   * 从设备库读取现有审计数组。
   * @returns 合法审计记录列表。
   */
  private readAll(): McpAuditRecord[] {
    const saved = this.store.get<unknown>(HOST_STORAGE_KEYS.mcpAuditLog)
    if (!Array.isArray(saved)) return []
    return saved.filter(
      (item): item is McpAuditRecord =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as McpAuditRecord).id === 'string' &&
        typeof (item as McpAuditRecord).toolName === 'string'
    )
  }
}
