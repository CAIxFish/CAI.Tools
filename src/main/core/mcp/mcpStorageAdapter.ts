/**
 * MCP 核心模块使用的轻量键值存储接口。
 * 通过抽象存储读写，避免 core/mcp 模块直接耦合 Electron 或全局 LMDB 单例。
 */
export interface McpKeyValueStore {
  /**
   * 按文档键读取配置或状态。
   * @param key 不含 `ZTOOLS/` 前缀的文档键。
   * @returns 已存储的值，不存在时返回 null。
   */
  get<T = unknown>(key: string): T | null

  /**
   * 按文档键写入配置或状态。
   * @param key 不含 `ZTOOLS/` 前缀的文档键。
   * @param value 可序列化的持久化数据。
   * @returns 无返回值。
   */
  put<T = unknown>(key: string, value: T): void
}
