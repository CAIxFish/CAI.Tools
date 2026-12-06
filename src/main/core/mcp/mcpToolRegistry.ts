import type {
  McpRiskLevel,
  McpToolAnnotations,
  McpToolDescriptor
} from '../../../shared/mcp/mcpTypes'

/**
 * 第三方插件工具的声明条目结构（与 pluginToolsAPI 返回字段保持兼容）。
 */
export interface PluginToolSourceEntry {
  pluginName: string
  pluginPath: string
  pluginLogo?: string
  toolName: string
  mcpName: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  enabled: boolean
}

/**
 * 内置 MCP 工具执行上下文。
 */
export interface BuiltinToolExecutionContext {
  clientId: string
  clientDisplayName: string
  signal?: AbortSignal
}

export interface PreparedBuiltinTool {
  summary: string
  sessionScope: string
  validate: () => void
  execute: (
    signal: AbortSignal,
    maxResponseBytes: number
  ) => Promise<{
    value: unknown
    redacted: boolean
    rowCount?: number
  }>
}

/**
 * 内置 MCP 工具注册定义。
 */
export interface BuiltinMcpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  annotations?: McpToolAnnotations
  riskLevel: McpRiskLevel
  enabled?: boolean
  defaultDisabled?: boolean
  disallowLegacyShared?: boolean
  disallowRawSecretOnce?: boolean
  handler?: (
    args: Record<string, unknown>,
    context: BuiltinToolExecutionContext
  ) => Promise<unknown>
  isVisible?: (clientId: string) => boolean
  prepare?: (
    args: Record<string, unknown>,
    context: BuiltinToolExecutionContext
  ) => PreparedBuiltinTool
}

const VALID_MCP_NAME_RE = /^[a-z0-9_]{1,64}$/

/**
 * 统一注册与索引内置桌面工具及第三方插件工具，并保护 `cai_` 平台保留前缀。
 */
export class McpToolRegistry {
  private readonly builtins = new Map<string, BuiltinMcpToolDefinition>()

  /**
   * 注册一个内置桌面 MCP 工具（名称必须以 `cai_` 开头且仅含小写字母、数字和下划线）。
   * @param definition 内置工具定义与执行处理器。
   * @returns 无返回值。
   * @throws 工具名不符合保留前缀或格式约束时抛出错误。
   */
  public registerBuiltinTool(definition: BuiltinMcpToolDefinition): void {
    if (!definition.name.startsWith('cai_') || !VALID_MCP_NAME_RE.test(definition.name)) {
      throw new Error(`内置 MCP 工具名称非法: ${definition.name}`)
    }
    this.builtins.set(definition.name, definition)
  }

  /**
   * 移除已注册的内置工具（主要用于测试清理）。
   * @param name 内置工具名称。
   * @returns 无返回值。
   */
  public unregisterBuiltinTool(name: string): void {
    this.builtins.delete(name)
  }

  /**
   * 汇总所有内置工具与第三方插件工具，并对抢占 `cai_` 前缀的插件工具自动改名隔离。
   * @param pluginEntries 来自 pluginToolsAPI 的已安装插件工具列表。
   * @returns 统一描述符列表（内置工具排在前面）。
   */
  public listAllTools(pluginEntries: PluginToolSourceEntry[]): McpToolDescriptor[] {
    const usedNames = new Set<string>()
    const descriptors: McpToolDescriptor[] = []

    for (const builtin of this.builtins.values()) {
      usedNames.add(builtin.name)
      descriptors.push({
        mcpName: builtin.name,
        source: 'builtin',
        toolName: builtin.name,
        description: builtin.description,
        inputSchema: builtin.inputSchema,
        outputSchema: builtin.outputSchema,
        annotations: builtin.annotations,
        riskLevel: builtin.riskLevel,
        enabled: builtin.enabled ?? true,
        ...(builtin.defaultDisabled ? { defaultDisabled: true } : {}),
        ...(builtin.disallowLegacyShared ? { disallowLegacyShared: true } : {}),
        ...(builtin.disallowRawSecretOnce ? { disallowRawSecretOnce: true } : {})
      })
    }

    for (const entry of pluginEntries) {
      // 强制隔离保留前缀：任何插件工具都不得以 cai_ 命名对外暴露。
      const rawSafeName = entry.mcpName.startsWith('cai_')
        ? `plugin_${entry.mcpName}`
        : entry.mcpName
      const uniqueName = this.allocateUniqueName(rawSafeName, usedNames)

      descriptors.push({
        mcpName: uniqueName,
        source: 'plugin',
        toolName: entry.toolName,
        pluginName: entry.pluginName,
        pluginPath: entry.pluginPath,
        pluginLogo: entry.pluginLogo,
        description: entry.description,
        inputSchema: entry.inputSchema,
        outputSchema: entry.outputSchema,
        riskLevel: 'R2',
        enabled: entry.enabled
      })
    }

    return descriptors
  }

  /**
   * 获取指定内置工具的执行处理器。
   * @param mcpName 工具名称。
   * @returns 内置工具定义，未找到返回 null。
   */
  public getBuiltinTool(mcpName: string): BuiltinMcpToolDefinition | null {
    return this.builtins.get(mcpName) ?? null
  }

  /**
   * 按 MCP 名称查找任意工具描述符及对应的插件原始信息。
   * @param mcpName 对外暴露的工具名。
   * @param pluginEntries 已安装插件工具列表。
   * @returns 匹配的工具描述符，不存在时返回 null。
   */
  public findTool(
    mcpName: string,
    pluginEntries: PluginToolSourceEntry[]
  ): McpToolDescriptor | null {
    return this.listAllTools(pluginEntries).find((item) => item.mcpName === mcpName) ?? null
  }

  /**
   * 在已占用名称集合中分配全局唯一的工具名（超长时截断保留 64 字符上限）。
   * @param baseName 候选工具名。
   * @param usedNames 已占用名称集合。
   * @returns 唯一合法名称。
   */
  private allocateUniqueName(baseName: string, usedNames: Set<string>): string {
    const normalized = baseName.slice(0, 64)
    if (!usedNames.has(normalized)) {
      usedNames.add(normalized)
      return normalized
    }

    let suffix = 2
    while (true) {
      const tail = `_${suffix}`
      const candidate = `${normalized.slice(0, 64 - tail.length)}${tail}`
      if (!usedNames.has(candidate)) {
        usedNames.add(candidate)
        return candidate
      }
      suffix += 1
    }
  }
}
