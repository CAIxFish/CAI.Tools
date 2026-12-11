import { spawn } from 'child_process'
import path from 'path'
import readline from 'readline'
import { afterEach, describe, expect, it } from 'vitest'
import { McpHttpServer } from '../../../src/main/core/mcp/mcpHttpServer'
import type { McpKeyValueStore } from '../../../src/main/core/mcp/mcpStorageAdapter'

/**
 * 创建隔离的内存存储供 MCP 服务使用。
 * @returns 内存键值存储。
 */
function createMemoryStore(): McpKeyValueStore {
  const map = new Map<string, unknown>()
  return {
    get: <T = unknown>(key: string) => (map.get(key) as T | undefined) ?? null,
    put: <T = unknown>(key: string, value: T) => {
      map.set(key, structuredClone(value))
    }
  }
}

describe('MCP stdio 桥接', () => {
  const activeServers: McpHttpServer[] = []

  afterEach(() => {
    for (const server of activeServers.splice(0)) server.stop()
  })

  it('通过 cai-mcp-bridge.mjs 真实子进程完成 stdio 到 HTTP MCP 转发', async () => {
    const server = new McpHttpServer({
      store: createMemoryStore(),
      pluginTools: {
        getAllDeclaredToolEntries: () => [],
        ensurePluginToolReady: async () => null,
        executeRegisteredTool: async () => null
      },
      getAppVersion: () => '3.2.0-test'
    })
    activeServers.push(server)
    const { plainToken } = server.createClient({ displayName: 'Stdio Client', preset: 'developer' })
    const port = await server.startAndWait(0)
    const endpointUrl = `http://127.0.0.1:${port}/mcp`

    const bridgePath = path.resolve('resources', 'cai-mcp-bridge.mjs')
    const child = spawn(process.execPath, [bridgePath], {
      env: {
        ...process.env,
        CAI_MCP_TOKEN: plainToken,
        CAI_MCP_URL: endpointUrl
      },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const lines: string[] = []
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => lines.push(line))

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`
    )
    child.stdin.end()

    await new Promise<void>((resolve, reject) => {
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))))
      child.on('error', reject)
    })

    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]).result).toMatchObject({
      serverInfo: { name: 'cai-tools-mcp' },
      protocolVersion: '2025-06-18'
    })
    expect(JSON.parse(lines[1]).result).toEqual({})
  })
})
