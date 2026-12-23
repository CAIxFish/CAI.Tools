import { createHash } from 'crypto'
import fsSync from 'fs'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import type {
  McpOnboardingAgentId,
  McpOnboardingAgentInfo,
  McpOnboardingPreview,
  McpOnboardingProbeResult
} from '../../../shared/mcp/mcpTypes'

const BACKUP_SUFFIX = '.cai-mcp.bak'
const MCP_SERVER_KEY = 'cai-tools'

interface AgentOnboardingSpec {
  agentId: McpOnboardingAgentId
  displayName: string
  configFormat: 'json' | 'toml'
  supportsAutoApply: boolean
  installedAppIds: string[]
  resolveConfigPath: (homeDir: string, appDataDir: string, platform: NodeJS.Platform) => string
}

/**
 * 按操作系统解析 TRAE / TRAE CN 的用户级 MCP 配置文件路径。
 * @param homeDir 用户主目录。
 * @param appDataDir Windows Roaming AppData 目录。
 * @param platform 运行平台标识。
 * @returns 用户级 mcp.json 绝对路径。
 */
function resolveTraeConfigPath(
  homeDir: string,
  appDataDir: string,
  platform: NodeJS.Platform
): string {
  if (platform === 'win32') {
    const cnDir = path.join(appDataDir, 'Trae CN')
    const cnConfig = path.join(cnDir, 'User', 'mcp.json')
    if (fsSync.existsSync(cnConfig) || fsSync.existsSync(cnDir)) {
      return cnConfig
    }
    return path.join(appDataDir, 'Trae', 'User', 'mcp.json')
  }

  if (platform === 'darwin') {
    const appSupport = path.join(homeDir, 'Library', 'Application Support')
    const cnDir = path.join(appSupport, 'Trae CN')
    if (fsSync.existsSync(cnDir)) {
      return path.join(cnDir, 'User', 'mcp.json')
    }
    return path.join(appSupport, 'Trae', 'User', 'mcp.json')
  }

  return path.join(homeDir, '.config', 'Trae', 'User', 'mcp.json')
}

const ONBOARDING_SPECS: AgentOnboardingSpec[] = [
  {
    agentId: 'antigravity',
    displayName: 'Antigravity',
    configFormat: 'json',
    supportsAutoApply: true,
    installedAppIds: ['antigravity', 'antigravity-ide'],
    resolveConfigPath: (home) => path.join(home, '.gemini', 'antigravity', 'mcp_config.json')
  },
  {
    agentId: 'codex',
    displayName: 'Codex CLI',
    configFormat: 'toml',
    supportsAutoApply: false,
    installedAppIds: ['chatgpt'],
    resolveConfigPath: (home) => path.join(home, '.codex', 'config.toml')
  },
  {
    agentId: 'trae',
    displayName: 'TRAE',
    configFormat: 'json',
    supportsAutoApply: true,
    installedAppIds: ['trae', 'trae-cn'],
    resolveConfigPath: resolveTraeConfigPath
  },
  {
    agentId: 'qoder',
    displayName: 'Qoder',
    configFormat: 'json',
    supportsAutoApply: true,
    installedAppIds: ['qoder', 'qoder-cn', 'qoder-ide', 'qoder-cn-ide'],
    // Qoder 用户级 MCP 配置位于 ~/.qoder/settings.json 的顶层 mcpServers 字段。
    resolveConfigPath: (home) => path.join(home, '.qoder', 'settings.json')
  }
]

/**
 * 一键接入向导依赖（均支持测试隔离注入，不触碰真实用户目录）。
 */
export interface McpAgentOnboardingOptions {
  homeDir?: string
  appDataDir?: string
  platform?: NodeJS.Platform
  bridgeScriptPath: string
  detectInstalledAppIds?: () => Promise<string[]>
  fetchImpl?: typeof fetch
}

/**
 * 计算文件内容 SHA-256 摘要，文件不存在时返回 null。
 * @param filePath 目标文件绝对路径。
 * @returns SHA-256 十六进制字符串与原始文本，或 null。
 */
async function readFileWithHash(filePath: string): Promise<{ text: string; hash: string } | null> {
  try {
    const text = await fs.readFile(filePath, 'utf8')
    const hash = createHash('sha256').update(text, 'utf8').digest('hex')
    return { text, hash }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw error
  }
}

/**
 * 管理本机 AI Agent 客户端的 MCP 探测、配置预览、哈希防冲突安全写入与快照回滚。
 */
export class McpAgentOnboarding {
  private readonly homeDir: string
  private readonly appDataDir: string
  private readonly platform: NodeJS.Platform
  private readonly bridgeScriptPath: string
  private readonly detectInstalledAppIds: () => Promise<string[]>
  private readonly fetchImpl: typeof fetch

  /**
   * 构造 Agent 接入向导服务。
   * @param options 目录、桥接脚本路径与探测函数。
   */
  constructor(options: McpAgentOnboardingOptions) {
    this.homeDir = options.homeDir ?? os.homedir()
    this.appDataDir =
      options.appDataDir ?? process.env.APPDATA ?? path.join(this.homeDir, 'AppData', 'Roaming')
    this.platform = options.platform ?? process.platform
    this.bridgeScriptPath = options.bridgeScriptPath
    this.detectInstalledAppIds = options.detectInstalledAppIds ?? (async () => [])
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  /**
   * 扫描本机支持的 AI 客户端及其 MCP 配置与备份状态。
   * @returns 全部支持客户端的探测结果数组。
   */
  public async detectAgents(): Promise<McpOnboardingAgentInfo[]> {
    const installedIds = new Set(await this.detectInstalledAppIds())
    const results: McpOnboardingAgentInfo[] = []

    for (const spec of ONBOARDING_SPECS) {
      const configPath = spec.resolveConfigPath(this.homeDir, this.appDataDir, this.platform)
      const configDirExists = fsSync.existsSync(path.dirname(configPath))
      const installed = spec.installedAppIds.some((id) => installedIds.has(id)) || configDirExists
      const backupPath = `${configPath}${BACKUP_SUFFIX}`
      const hasBackup = fsSync.existsSync(backupPath)

      let configured = false
      const existing = await readFileWithHash(configPath)
      if (existing) {
        if (spec.configFormat === 'json') {
          try {
            const parsed = JSON.parse(existing.text) as { mcpServers?: Record<string, unknown> }
            configured = Boolean(parsed?.mcpServers?.[MCP_SERVER_KEY])
          } catch {
            configured = false
          }
        } else {
          configured = existing.text.includes(`[mcp_servers.${MCP_SERVER_KEY}]`)
        }
      }

      results.push({
        agentId: spec.agentId,
        displayName: spec.displayName,
        installed,
        configPath,
        configFormat: spec.configFormat,
        configured,
        supportsAutoApply: spec.supportsAutoApply,
        hasBackup
      })
    }

    return results
  }

  /**
   * 生成指定 Agent 的接入配置片段与非破坏性合并预览（附带当前文件期望哈希）。
   * @param agentId 目标客户端标识。
   * @param endpointUrl 本机 MCP HTTP 端点 URL。
   * @param tokenOrPlaceholder 客户端 Bearer Token 或占位提示。
   * @returns 接入预览与防并发修改哈希。
   * @throws 客户端未知或原 JSON 配置文件损坏时抛出错误。
   */
  public async previewConfig(
    agentId: McpOnboardingAgentId,
    endpointUrl: string,
    tokenOrPlaceholder = '<YOUR_CAI_MCP_TOKEN>'
  ): Promise<McpOnboardingPreview> {
    const spec = this.requireSpec(agentId)
    const configPath = spec.resolveConfigPath(this.homeDir, this.appDataDir, this.platform)
    const existing = await readFileWithHash(configPath)

    const httpEntry = {
      url: endpointUrl,
      headers: {
        Authorization: `Bearer ${tokenOrPlaceholder}`
      }
    }

    const stdioEntry = {
      command: 'node',
      args: [this.bridgeScriptPath],
      env: {
        CAI_MCP_URL: endpointUrl,
        CAI_MCP_TOKEN: tokenOrPlaceholder
      }
    }

    const httpSnippet =
      spec.configFormat === 'toml'
        ? [
            `[mcp_servers.${MCP_SERVER_KEY}]`,
            `command = "node"`,
            `args = [${JSON.stringify(this.bridgeScriptPath)}]`,
            `env = { CAI_MCP_URL = ${JSON.stringify(endpointUrl)}, CAI_MCP_TOKEN = ${JSON.stringify(tokenOrPlaceholder)} }`
          ].join('\n')
        : JSON.stringify({ mcpServers: { [MCP_SERVER_KEY]: httpEntry } }, null, 2)

    const stdioSnippet =
      spec.configFormat === 'toml'
        ? httpSnippet
        : JSON.stringify({ mcpServers: { [MCP_SERVER_KEY]: stdioEntry } }, null, 2)

    let mergedConfigPreview = httpSnippet
    if (spec.configFormat === 'json') {
      const merged = this.mergeJsonConfig(existing?.text ?? null, httpEntry)
      mergedConfigPreview = JSON.stringify(merged, null, 2)
    }

    return {
      agentId,
      configPath,
      expectedHash: existing?.hash ?? null,
      httpSnippet,
      stdioSnippet,
      mergedConfigPreview,
      supportsAutoApply: spec.supportsAutoApply
    }
  }

  /**
   * 校验原文件哈希未发生外部漂移后，先落盘 `.cai-mcp.bak` 备份再原子写入目标 JSON 配置。
   * @param agentId 目标客户端标识。
   * @param endpointUrl 本机 MCP 端点 URL。
   * @param plainToken 客户端明文 Bearer Token。
   * @param expectedHash 预览阶段记录的原文件 SHA-256（新建时为 null）。
   * @returns 更新后的配置预览信息。
   * @throws 客户端不支持直写、Token 为空或原文件哈希发生外部漂移时抛出错误。
   */
  public async applyConfig(
    agentId: McpOnboardingAgentId,
    endpointUrl: string,
    plainToken: string,
    expectedHash: string | null
  ): Promise<McpOnboardingPreview> {
    const spec = this.requireSpec(agentId)
    if (!spec.supportsAutoApply) {
      throw new Error(`${spec.displayName} 暂不支持自动直写，请复制配置片段手动粘贴`)
    }
    if (!plainToken.trim()) {
      throw new Error('写入配置前必须提供有效客户端 Bearer Token')
    }

    const configPath = spec.resolveConfigPath(this.homeDir, this.appDataDir, this.platform)
    const current = await readFileWithHash(configPath)
    const currentHash = current?.hash ?? null
    if (currentHash !== expectedHash) {
      throw new Error('目标配置文件已被外部修改，请重新预览后再写入')
    }

    const mergedObj = this.mergeJsonConfig(current?.text ?? null, {
      url: endpointUrl,
      headers: {
        Authorization: `Bearer ${plainToken.trim()}`
      }
    })
    const serialized = `${JSON.stringify(mergedObj, null, 2)}\n`

    await fs.mkdir(path.dirname(configPath), { recursive: true })
    if (current) {
      await fs.writeFile(`${configPath}${BACKUP_SUFFIX}`, current.text, 'utf8')
    }

    await this.atomicWriteFile(configPath, serialized)
    return await this.previewConfig(agentId, endpointUrl, plainToken.trim())
  }

  /**
   * 从 `.cai-mcp.bak` 恢复最近一次写入前的配置快照并校验回读一致。
   * @param agentId 目标客户端标识。
   * @returns 恢复成功返回 true。
   * @throws 备份不存在或回读校验失败时抛出错误。
   */
  public async rollbackConfig(agentId: McpOnboardingAgentId): Promise<boolean> {
    const spec = this.requireSpec(agentId)
    const configPath = spec.resolveConfigPath(this.homeDir, this.appDataDir, this.platform)
    const backupPath = `${configPath}${BACKUP_SUFFIX}`

    let backupContent: string
    try {
      backupContent = await fs.readFile(backupPath, 'utf8')
    } catch {
      throw new Error('未找到可撤销的配置备份快照')
    }

    await this.atomicWriteFile(configPath, backupContent)
    const readback = await fs.readFile(configPath, 'utf8')
    if (readback !== backupContent) {
      throw new Error('回滚写入后回读校验不一致，已保留备份文件')
    }

    await fs.unlink(backupPath)
    return true
  }

  /**
   * 使用指定 Bearer Token 向本地 MCP 服务发起真实 `initialize` + `tools/list` 连通性探测。
   * @param endpointUrl MCP HTTP 端点 URL。
   * @param plainToken 客户端明文 Token。
   * @returns 探测是否成功、延迟毫秒数与可见工具数量。
   */
  public async probeEndpoint(
    endpointUrl: string,
    plainToken: string
  ): Promise<McpOnboardingProbeResult> {
    const started = Date.now()
    try {
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${plainToken.trim()}`
      }

      const initRes = await this.fetchImpl(endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
      })
      const initJson = (await initRes.json()) as {
        result?: { protocolVersion?: string }
        error?: { message?: string }
      }
      if (!initRes.ok || initJson.error) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          toolCount: 0,
          error: initJson.error?.message || `HTTP ${initRes.status}`
        }
      }

      const listRes = await this.fetchImpl(endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      })
      const listJson = (await listRes.json()) as {
        result?: { tools?: unknown[] }
        error?: { message?: string }
      }
      if (!listRes.ok || listJson.error) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          toolCount: 0,
          protocolVersion: initJson.result?.protocolVersion,
          error: listJson.error?.message || `HTTP ${listRes.status}`
        }
      }

      return {
        ok: true,
        latencyMs: Date.now() - started,
        toolCount: Array.isArray(listJson.result?.tools) ? listJson.result.tools.length : 0,
        protocolVersion: initJson.result?.protocolVersion
      }
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        toolCount: 0,
        error: error instanceof Error ? error.message : '连接探测失败'
      }
    }
  }

  /**
   * 查找受支持的 Agent 规格定义。
   * @param agentId 目标客户端标识。
   * @returns 对应配置规格。
   * @throws 标识不受支持时抛出错误。
   */
  private requireSpec(agentId: McpOnboardingAgentId): AgentOnboardingSpec {
    const spec = ONBOARDING_SPECS.find((item) => item.agentId === agentId)
    if (!spec) {
      throw new Error(`不支持的 Agent 类型: ${String(agentId)}`)
    }
    return spec
  }

  /**
   * 将 CAI MCP 条目非破坏性地合并进既有 JSON 配置文件。
   * @param existingText 现有配置文件文本（不存在时为 null）。
   * @param serverEntry 新的 cai-tools 服务定义。
   * @returns 合并后的顶层配置对象。
   * @throws 原 JSON 解析失败或结构不是对象时抛出错误。
   */
  private mergeJsonConfig(
    existingText: string | null,
    serverEntry: Record<string, unknown>
  ): Record<string, unknown> {
    let base: Record<string, unknown> = {}
    if (existingText !== null && existingText.trim().length > 0) {
      let parsed: unknown
      try {
        parsed = JSON.parse(existingText)
      } catch {
        throw new Error('现有 JSON 配置文件格式无效，已拒绝自动改写')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('现有配置文件根节点不是 JSON 对象，已拒绝自动改写')
      }
      base = parsed as Record<string, unknown>
    }

    const existingServers =
      base.mcpServers && typeof base.mcpServers === 'object' && !Array.isArray(base.mcpServers)
        ? (base.mcpServers as Record<string, unknown>)
        : {}

    return {
      ...base,
      mcpServers: {
        ...existingServers,
        [MCP_SERVER_KEY]: serverEntry
      }
    }
  }

  /**
   * 通过同目录临时文件 + rename 原子写入配置文件，避免中途断电损坏原文件。
   * @param targetPath 目标文件路径。
   * @param content 待写入 UTF-8 文本。
   * @returns 写入完成后的 Promise。
   */
  private async atomicWriteFile(targetPath: string, content: string): Promise<void> {
    const tempPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`
    await fs.writeFile(tempPath, content, 'utf8')
    await fs.rename(tempPath, targetPath)
  }
}
