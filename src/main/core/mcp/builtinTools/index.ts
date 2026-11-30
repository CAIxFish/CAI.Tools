import type { McpHttpServer } from '../mcpHttpServer'
import { createDatabaseBuiltinTools } from './databaseTools'
import { createClipboardBuiltinTools, type McpClipboardAdapter } from './clipboardTools'
import { createDesktopBuiltinTools, type McpDesktopAdapter } from './desktopTools'
import { createFlowBuiltinTools, type McpFlowAdapter } from './flowTools'
import { createHubBuiltinTools, type McpHubAdapter } from './hubTools'
import { createV2BuiltinTools, type McpV2ToolsAdapter } from './v2Tools'

/**
 * 注册全部 MVP 内置桌面 MCP 工具所需的领域适配器集合（可选附带 V2 适配器）。
 */
export interface MvpBuiltinToolAdapters {
  clipboard: McpClipboardAdapter
  desktop: McpDesktopAdapter
  flow: McpFlowAdapter
  hub: McpHubAdapter
  v2?: McpV2ToolsAdapter
}

/**
 * 将 11 个 MVP 内置桌面工具（以及可选的 7 个 V2 工具）注册到指定 McpHttpServer 实例。
 * @param server 目标 MCP 服务实例。
 * @param adapters 剪贴板、桌面上下文、处理流、枢纽及可选 V2 适配器集合。
 * @returns 无返回值。
 */
export function registerMvpBuiltinTools(
  server: McpHttpServer,
  adapters: MvpBuiltinToolAdapters
): void {
  const definitions = [
    ...createClipboardBuiltinTools(adapters.clipboard),
    ...createDesktopBuiltinTools(adapters.desktop),
    ...createFlowBuiltinTools(adapters.flow),
    ...createHubBuiltinTools(adapters.hub),
    ...(adapters.v2 ? createV2BuiltinTools(adapters.v2) : [])
  ]

  for (const definition of definitions) {
    server.registerBuiltinTool(definition)
  }
}

/**
 * 单独注册 7 个 V2 进阶内置 MCP 工具。
 * @param server 目标 MCP 服务实例。
 * @param adapter V2 工具宿主适配器。
 * @returns 无返回值。
 */
export function registerV2BuiltinTools(server: McpHttpServer, adapter: McpV2ToolsAdapter): void {
  for (const definition of createV2BuiltinTools(adapter)) {
    server.registerBuiltinTool(definition)
  }
}

/**
 * 将受保护的数据库工具注册到宿主。
 * @param server MCP HTTP 服务。
 * @param sources 数据源仓储。
 * @param executor 数据库执行器。
 * @returns 无返回值。
 */
export function registerDatabaseBuiltinTools(
  server: McpHttpServer,
  sources: Parameters<typeof createDatabaseBuiltinTools>[0],
  executor: Parameters<typeof createDatabaseBuiltinTools>[1]
): void {
  for (const tool of createDatabaseBuiltinTools(sources, executor)) server.registerBuiltinTool(tool)
}
