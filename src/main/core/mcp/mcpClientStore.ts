import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto'
import type {
  McpClientCreateInput,
  McpClientPreset,
  McpClientProfile,
  McpClientPublicInfo,
  McpClientSecretResult,
  McpClientUpdatePatch,
  McpPermissionDecision
} from '../../../shared/mcp/mcpTypes'
import { HOST_STORAGE_KEYS } from '../../../shared/storageKeys'
import type { McpKeyValueStore } from './mcpStorageAdapter'

const MAX_DISPLAY_NAME_LENGTH = 64
const LAST_SEEN_THROTTLE_MS = 30_000
const VALID_PRESETS = new Set<McpClientPreset>(['observer', 'developer', 'custom'])
const VALID_DECISIONS = new Set<McpPermissionDecision>(['allow', 'ask', 'ask_once', 'deny'])

/**
 * 计算原始 Token 的 SHA-256 十六进制摘要。
 * @param rawToken 客户端 Bearer Token 原文。
 * @returns 小写十六进制哈希字符串。
 */
export function hashMcpToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex')
}

/**
 * 使用常量时间比较两个字符串，避免鉴权比对产生时间侧信道。
 * @param left 第一个待比较字符串。
 * @param right 第二个待比较字符串。
 * @returns 两字符串完全相等时返回 true。
 */
export function constantTimeEqual(left: string, right: string): boolean {
  if (!left || !right) return false
  const leftBuf = Buffer.from(left, 'utf8')
  const rightBuf = Buffer.from(right, 'utf8')
  if (leftBuf.length !== rightBuf.length) {
    return false
  }
  return timingSafeEqual(leftBuf, rightBuf)
}

/**
 * 管理每个外部 MCP 客户端的独立档案、Bearer Token 签发轮换及恒定时间鉴权。
 */
export class McpClientStore {
  /**
   * 构造客户端存储管理器。
   * @param store 底层键值存储适配器。
   * @param now 可注入的时间戳函数（便于测试）。
   */
  constructor(
    private readonly store: McpKeyValueStore,
    private readonly now: () => number = () => Date.now()
  ) {}

  /**
   * 列出所有客户端的公开信息（自动剥离 tokenHash）。
   * @returns 不含敏感哈希字段的客户端列表。
   */
  public listClients(): McpClientPublicInfo[] {
    return this.readAllProfiles().map((profile) => this.toPublicInfo(profile))
  }

  /**
   * 按 clientId 查询完整客户端档案。
   * @param clientId 客户端唯一标识。
   * @returns 匹配的客户端档案，不存在时返回 null。
   */
  public getClientById(clientId: string): McpClientProfile | null {
    return this.readAllProfiles().find((item) => item.clientId === clientId) ?? null
  }

  /**
   * 判断当前是否已创建过任意 MCP 客户端档案。
   * @returns 至少存在一个客户端时返回 true。
   */
  public hasAnyClient(): boolean {
    return this.readAllProfiles().length > 0
  }

  /**
   * 创建一个新的 MCP 客户端档案，并签发仅展示一次的 Bearer Token。
   * @param input 创建请求（名称与权限预设）。
   * @returns 客户端公开信息与一次性明文 Token。
   * @throws 显示名称为空或非法时抛出错误。
   */
  public createClient(input: McpClientCreateInput): McpClientSecretResult {
    const displayName = this.normalizeDisplayName(input.displayName)
    const preset: McpClientPreset =
      input.preset && VALID_PRESETS.has(input.preset) ? input.preset : 'observer'
    const { plainToken, tokenHash, tokenPrefix } = this.issueToken()

    const profile: McpClientProfile = {
      clientId: `client_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      displayName,
      tokenHash,
      tokenPrefix,
      preset,
      enabled: true,
      toolPolicies: {},
      pluginPolicies: {},
      domainAllowlist: [],
      createdAt: this.now()
    }

    const profiles = this.readAllProfiles()
    profiles.push(profile)
    this.writeAllProfiles(profiles)

    return {
      client: this.toPublicInfo(profile),
      plainToken
    }
  }

  /**
   * 更新指定客户端的启停状态、权限预设、细粒度策略或域名白名单。
   * @param clientId 客户端唯一标识。
   * @param patch 允许修改的字段补丁。
   * @returns 更新后的公开信息，客户端不存在时返回 null。
   * @throws 传入了空显示名称时抛出错误。
   */
  public updateClient(clientId: string, patch: McpClientUpdatePatch): McpClientPublicInfo | null {
    const profiles = this.readAllProfiles()
    const index = profiles.findIndex((item) => item.clientId === clientId)
    if (index === -1) return null

    const current = profiles[index]
    const updated: McpClientProfile = {
      ...current,
      ...(patch.displayName !== undefined
        ? { displayName: this.normalizeDisplayName(patch.displayName) }
        : {}),
      ...(patch.preset !== undefined && VALID_PRESETS.has(patch.preset)
        ? { preset: patch.preset }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled === true } : {}),
      ...(patch.toolPolicies !== undefined
        ? { toolPolicies: this.normalizePolicyMap(patch.toolPolicies) }
        : {}),
      ...(patch.pluginPolicies !== undefined
        ? { pluginPolicies: this.normalizePolicyMap(patch.pluginPolicies) }
        : {}),
      ...(patch.domainAllowlist !== undefined
        ? { domainAllowlist: this.normalizeDomainAllowlist(patch.domainAllowlist) }
        : {})
    }

    profiles[index] = updated
    this.writeAllProfiles(profiles)
    return this.toPublicInfo(updated)
  }

  /**
   * 为指定客户端轮换新的 Bearer Token，旧 Token 立即失效。
   * @param clientId 客户端唯一标识。
   * @returns 更新后的公开信息与新一次性明文 Token，客户端不存在时返回 null。
   */
  public rotateToken(clientId: string): McpClientSecretResult | null {
    const profiles = this.readAllProfiles()
    const index = profiles.findIndex((item) => item.clientId === clientId)
    if (index === -1) return null

    const { plainToken, tokenHash, tokenPrefix } = this.issueToken()
    profiles[index] = {
      ...profiles[index],
      tokenHash,
      tokenPrefix
    }
    this.writeAllProfiles(profiles)

    return {
      client: this.toPublicInfo(profiles[index]),
      plainToken
    }
  }

  /**
   * 吊销并删除指定客户端档案。
   * @param clientId 客户端唯一标识。
   * @returns 成功删除返回 true，未找到返回 false。
   */
  public deleteClient(clientId: string): boolean {
    const profiles = this.readAllProfiles()
    const next = profiles.filter((item) => item.clientId !== clientId)
    if (next.length === profiles.length) return false

    this.writeAllProfiles(next)
    return true
  }

  /**
   * 校验 Bearer Token 并返回匹配的客户端档案，同时节流更新 lastSeenAt。
   * @param rawToken 请求头解析出的明文 Token。
   * @returns 匹配的客户端档案（不判断 enabled，由策略层处理禁用提示），未匹配返回 null。
   */
  public authenticateBearerToken(rawToken: string | null | undefined): McpClientProfile | null {
    if (!rawToken || typeof rawToken !== 'string') return null
    const trimmed = rawToken.trim()
    if (!trimmed) return null

    const candidateHash = hashMcpToken(trimmed)
    const profiles = this.readAllProfiles()

    // 遍历全部档案并使用常量时间比对，避免提前返回泄露匹配位置。
    let matchedIndex = -1
    for (let i = 0; i < profiles.length; i++) {
      if (constantTimeEqual(profiles[i].tokenHash, candidateHash)) {
        matchedIndex = i
      }
    }
    if (matchedIndex === -1) return null

    const currentTime = this.now()
    const matched = profiles[matchedIndex]
    if (!matched.lastSeenAt || currentTime - matched.lastSeenAt >= LAST_SEEN_THROTTLE_MS) {
      const updated = { ...matched, lastSeenAt: currentTime }
      profiles[matchedIndex] = updated
      this.writeAllProfiles(profiles)
      return updated
    }

    return matched
  }

  /**
   * 生成符合 `cai_mcp_` 前缀规范的新 Token 及其哈希与展示掩码。
   * @returns 明文、哈希与前缀掩码。
   */
  private issueToken(): { plainToken: string; tokenHash: string; tokenPrefix: string } {
    const plainToken = `cai_mcp_${randomBytes(16).toString('hex')}`
    return {
      plainToken,
      tokenHash: hashMcpToken(plainToken),
      tokenPrefix: `${plainToken.slice(0, 14)}...`
    }
  }

  /**
   * 校验并规范化客户端显示名称。
   * @param raw 原始输入名称。
   * @returns 裁剪后的合法名称。
   * @throws 名称为空时抛出错误。
   */
  private normalizeDisplayName(raw: unknown): string {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (!name) {
      throw new Error('客户端名称不能为空')
    }
    return name.slice(0, MAX_DISPLAY_NAME_LENGTH)
  }

  /**
   * 过滤并规范化策略映射表，忽略未知决策值。
   * @param raw 原始策略映射。
   * @returns 合法的策略映射对象。
   */
  private normalizePolicyMap(raw: Record<string, unknown>): Record<string, McpPermissionDecision> {
    const result: Record<string, McpPermissionDecision> = {}
    for (const [key, value] of Object.entries(raw)) {
      if (typeof key === 'string' && key && VALID_DECISIONS.has(value as McpPermissionDecision)) {
        result[key] = value as McpPermissionDecision
      }
    }
    return result
  }

  /**
   * 规范化域名白名单列表（去重、小写、去除空白）。
   * @param raw 原始域名数组。
   * @returns 规范化后的域名数组。
   */
  private normalizeDomainAllowlist(raw: unknown[]): string[] {
    const seen = new Set<string>()
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const normalized = item.trim().toLowerCase()
      if (normalized) seen.add(normalized)
    }
    return [...seen]
  }

  /**
   * 从设备库读取全部客户端档案并剔除畸形记录。
   * @returns 合法客户端档案列表。
   */
  private readAllProfiles(): McpClientProfile[] {
    const saved = this.store.get<unknown>(HOST_STORAGE_KEYS.mcpClients)
    if (!Array.isArray(saved)) return []

    return saved.filter((item): item is McpClientProfile => {
      return (
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as McpClientProfile).clientId === 'string' &&
        typeof (item as McpClientProfile).tokenHash === 'string' &&
        typeof (item as McpClientProfile).displayName === 'string'
      )
    })
  }

  /**
   * 将全部客户端档案持久化至设备库。
   * @param profiles 客户端档案数组。
   * @returns 无返回值。
   */
  private writeAllProfiles(profiles: McpClientProfile[]): void {
    this.store.put(HOST_STORAGE_KEYS.mcpClients, profiles)
  }

  /**
   * 剥离 tokenHash 构造安全的界面展示对象。
   * @param profile 完整客户端档案。
   * @returns 不含 tokenHash 的公开信息。
   */
  private toPublicInfo(profile: McpClientProfile): McpClientPublicInfo {
    const { tokenHash: _ignored, ...rest } = profile
    return {
      ...rest,
      toolPolicies: { ...(profile.toolPolicies || {}) },
      pluginPolicies: { ...(profile.pluginPolicies || {}) },
      domainAllowlist: [...(profile.domainAllowlist || [])]
    }
  }
}
