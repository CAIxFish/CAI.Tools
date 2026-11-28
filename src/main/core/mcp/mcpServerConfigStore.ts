import { randomBytes } from 'crypto'
import type { McpServerConfig } from '../../../shared/mcp/mcpTypes'
import { HOST_STORAGE_KEYS } from '../../../shared/storageKeys'
import type { McpKeyValueStore } from './mcpStorageAdapter'

export const DEFAULT_MCP_PORT = 36579

const MIN_PORT = 1024
const MAX_PORT = 65535

/**
 * 规范化监听端口，非法或越界端口回退到默认端口 36579。
 * @param port 待校验端口。
 * @returns 合法的 TCP 端口号。
 */
export function normalizeMcpPort(port: unknown): number {
  if (typeof port === 'number' && Number.isInteger(port) && port >= MIN_PORT && port <= MAX_PORT) {
    return port
  }
  return DEFAULT_MCP_PORT
}

/**
 * 生成供兼容旧客户端或测试使用的随机 32 位十六进制密钥。
 * @returns 随机密钥字符串。
 */
export function generateLegacyMcpApiKey(): string {
  return randomBytes(16).toString('hex')
}

/**
 * 管理 MCP 服务端基础配置（监听地址、端口、熔断开关、旧版密钥兼容）。
 */
export class McpServerConfigStore {
  /**
   * 构造配置存储实例。
   * @param store 底层键值存储适配器。
   */
  constructor(private readonly store: McpKeyValueStore) {}

  /**
   * 读取并规范化 MCP 服务端配置，同时按升级迁移规则收敛安全默认值。
   * @param hasClients 当前是否已配置独立的客户端档案。
   * @returns 规范化后的服务端配置。
   */
  public load(hasClients: boolean): McpServerConfig {
    const raw = this.store.get<Record<string, unknown>>(HOST_STORAGE_KEYS.mcpServerSettings)
    if (!raw || typeof raw !== 'object') {
      return this.createDefaultConfig()
    }

    // 仅针对从旧版本升级、曾开启 MCP 且尚未创建独立客户端的用户保留一次过渡兼容。
    const hasLegacyFlag = Object.prototype.hasOwnProperty.call(raw, 'allowLegacyApiKey')
    const migratedLegacyAllow = !hasLegacyFlag && raw.enabled === true && !hasClients
    const allowLegacyApiKey = hasLegacyFlag ? raw.allowLegacyApiKey === true : migratedLegacyAllow

    const allowLan = raw.allowLan === true
    const normalized: McpServerConfig = {
      enabled: raw.enabled === true,
      port: normalizeMcpPort(raw.port),
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
      allowLan,
      bindHost: allowLan ? '0.0.0.0' : '127.0.0.1',
      killSwitch: raw.killSwitch === true,
      allowLegacyApiKey
    }

    // 若本次触发了旧配置字段迁移，将规范化结构写回设备库保证后续读取一致。
    if (!hasLegacyFlag || raw.bindHost !== normalized.bindHost) {
      this.store.put(HOST_STORAGE_KEYS.mcpServerSettings, normalized)
    }

    return normalized
  }

  /**
   * 合并保存 MCP 服务端配置，并强制维护 bindHost 与 allowLan 的一致约束。
   * @param patch 需要更新的配置字段。
   * @param hasClients 当前是否已配置独立的客户端档案。
   * @returns 保存后的完整服务端配置。
   */
  public save(patch: Partial<McpServerConfig>, hasClients: boolean): McpServerConfig {
    const current = this.load(hasClients)
    const allowLan = patch.allowLan !== undefined ? patch.allowLan === true : current.allowLan
    const next: McpServerConfig = {
      enabled: patch.enabled !== undefined ? patch.enabled === true : current.enabled,
      port: patch.port !== undefined ? normalizeMcpPort(patch.port) : current.port,
      apiKey: typeof patch.apiKey === 'string' ? patch.apiKey : current.apiKey,
      allowLan,
      bindHost: allowLan ? '0.0.0.0' : '127.0.0.1',
      killSwitch: patch.killSwitch !== undefined ? patch.killSwitch === true : current.killSwitch,
      allowLegacyApiKey:
        patch.allowLegacyApiKey !== undefined
          ? patch.allowLegacyApiKey === true
          : current.allowLegacyApiKey
    }

    this.store.put(HOST_STORAGE_KEYS.mcpServerSettings, next)
    return next
  }

  /**
   * 构造全新安装的安全默认配置（默认关闭服务、绑定回环地址、禁用旧版共享密钥）。
   * @returns 默认配置对象。
   */
  private createDefaultConfig(): McpServerConfig {
    return {
      enabled: false,
      port: DEFAULT_MCP_PORT,
      apiKey: '',
      bindHost: '127.0.0.1',
      allowLan: false,
      killSwitch: false,
      allowLegacyApiKey: false
    }
  }
}
