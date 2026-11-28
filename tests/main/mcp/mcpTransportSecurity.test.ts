import { EventEmitter } from 'events'
import http from 'http'
import { afterEach, describe, expect, it } from 'vitest'
import { McpHttpServer } from '../../../src/main/core/mcp/mcpHttpServer'
import type { McpKeyValueStore } from '../../../src/main/core/mcp/mcpStorageAdapter'

/**
 * 创建纯内存键值存储，避免测试依赖真实 LMDB 文件。
 * @returns 内存实现的 McpKeyValueStore。
 */
function createMemoryStore(initial: Record<string, unknown> = {}): McpKeyValueStore {
  const data = new Map<string, unknown>(Object.entries(initial))
  return {
    get<T = unknown>(key: string): T | null {
      return (data.get(key) as T | undefined) ?? null
    },
    put<T = unknown>(key: string, value: T): void {
      data.set(key, structuredClone(value))
    }
  }
}

/**
 * 通过 Node 原生 http.request 发送请求（支持自定义 Host 与 Origin 请求头）。
 * @param options 请求参数。
 * @returns HTTP 状态码、响应头与解析后的 JSON 响应体。
 */
async function sendRawHttpRequest(options: {
  port: number
  method: 'GET' | 'POST' | 'OPTIONS'
  path: string
  headers?: Record<string, string>
  body?: unknown
}): Promise<{
  statusCode: number
  headers: http.IncomingHttpHeaders
  json: Record<string, unknown> | null
}> {
  return await new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: {
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload))
              }
            : {}),
          ...(options.headers || {})
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let json: Record<string, unknown> | null = null
          if (raw) {
            try {
              json = JSON.parse(raw) as Record<string, unknown>
            } catch {
              json = null
            }
          }
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            json
          })
        })
      }
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

describe('MCP 传输加固、多客户端鉴权与脱敏审计', () => {
  const activeServers: McpHttpServer[] = []

  afterEach(() => {
    while (activeServers.length > 0) {
      activeServers.pop()?.stop()
    }
  })

  it('默认仅绑定 127.0.0.1，并阻断恶意 Origin 与 Host 重绑定请求', async () => {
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

    expect(server.getConfig().bindHost).toBe('127.0.0.1')
    expect(server.getConfig().allowLan).toBe(false)

    const port = await server.startAndWait(0)

    const originRes = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Origin: 'https://evil.example',
        Host: `127.0.0.1:${port}`
      },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' }
    })
    expect(originRes.statusCode).toBe(403)
    expect(originRes.headers['access-control-allow-origin']).toBeUndefined()

    const optionsOriginRes = await sendRawHttpRequest({
      port,
      method: 'OPTIONS',
      path: '/mcp',
      headers: {
        Origin: 'https://evil.example',
        Host: `127.0.0.1:${port}`
      }
    })
    expect(optionsOriginRes.statusCode).toBe(403)
    expect(optionsOriginRes.headers['access-control-allow-origin']).toBeUndefined()

    const hostRes = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: 'evil.local:36579'
      },
      body: { jsonrpc: '2.0', id: 2, method: 'ping' }
    })
    expect(hostRes.statusCode).toBe(403)
  })

  it('支持多客户端 Bearer Token 鉴权并默认拒绝 ?key= 查询参数', async () => {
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

    await server.saveConfig({ enabled: true, apiKey: 'legacy_secret_123456' })
    const { client, plainToken } = server.createClient({
      displayName: 'Codex CLI',
      preset: 'developer'
    })
    expect(plainToken.startsWith('cai_mcp_')).toBe(true)

    const port = await server.startAndWait(0)

    // 全新安装默认关闭 allowLegacyApiKey，?key= 应被拒绝。
    const legacyDenied = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp?key=legacy_secret_123456',
      headers: { Host: `127.0.0.1:${port}` },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' }
    })
    expect((legacyDenied.json?.error as { code?: number })?.code).toBe(-32001)

    const invalidBearer = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: 'Bearer cai_mcp_wrongtoken'
      },
      body: { jsonrpc: '2.0', id: 2, method: 'ping' }
    })
    expect((invalidBearer.json?.error as { code?: number })?.code).toBe(-32001)

    const initRes = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${plainToken}`
      },
      body: { jsonrpc: '2.0', id: 3, method: 'initialize' }
    })
    expect(initRes.statusCode).toBe(200)
    expect((initRes.json?.result as { protocolVersion?: string })?.protocolVersion).toBe(
      '2025-06-18'
    )

    // 显式开启旧版兼容后，?key= 才放行；关闭后再次失效。
    await server.saveConfig({ allowLegacyApiKey: true })
    const legacyAllowed = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp?key=legacy_secret_123456',
      headers: { Host: `127.0.0.1:${port}` },
      body: { jsonrpc: '2.0', id: 4, method: 'ping' }
    })
    expect(legacyAllowed.json?.result).toEqual({})

    // 轮换 Token 后旧 Token 立即失效。
    const rotated = server.rotateClientToken(client.clientId)
    expect(rotated).not.toBeNull()
    const oldTokenRes = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${plainToken}`
      },
      body: { jsonrpc: '2.0', id: 5, method: 'ping' }
    })
    expect((oldTokenRes.json?.error as { code?: number })?.code).toBe(-32001)
  })

  it('在熔断、限频与输出脱敏时正确执行并记录审计日志', async () => {
    const powerMonitor = new EventEmitter()
    let clock = 1_700_000_000_000
    const server = new McpHttpServer({
      store: createMemoryStore(),
      pluginTools: {
        getAllDeclaredToolEntries: () => [],
        ensurePluginToolReady: async () => null,
        executeRegisteredTool: async () => null
      },
      powerMonitor: powerMonitor as unknown as {
        on(event: 'suspend' | 'lock-screen', listener: () => void): void
        removeListener(event: 'suspend' | 'lock-screen', listener: () => void): void
      },
      now: () => clock
    })
    activeServers.push(server)

    server.registerBuiltinTool({
      name: 'cai_test_echo',
      description: '测试内置工具',
      inputSchema: { type: 'object' },
      riskLevel: 'R0',
      handler: async (args) => ({
        echo: `key=${String(args.secret || '')}`
      })
    })
    server.registerBuiltinTool({
      name: 'cai_test_high_risk',
      description: '测试 R3 高危工具',
      inputSchema: { type: 'object' },
      riskLevel: 'R3',
      handler: async () => ({ ok: true })
    })

    server.saveDataGuardConfig({ rateLimitPerMinute: 2 })
    const { plainToken } = server.createClient({
      displayName: 'Antigravity',
      preset: 'developer'
    })
    const port = await server.startAndWait(0)

    // 1. R0 工具正常执行，并自动脱敏返回中的 sk- 密钥。
    const callRes = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${plainToken}`
      },
      body: {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'cai_test_echo',
          arguments: { secret: 'sk-proj-abc123456789012345' }
        }
      }
    })
    const contentText =
      (callRes.json?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text || ''
    expect(contentText).toContain('[REDACTED_SECRET]')
    expect(contentText).not.toContain('sk-proj-abc123456789012345')

    // 2. R3 工具在无交互审批浮窗时默认 fail-closed 拒绝（isError: true）。
    const highRiskRes = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${plainToken}`
      },
      body: {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'cai_test_high_risk', arguments: {} }
      }
    })
    expect((highRiskRes.json?.result as { isError?: boolean })?.isError).toBe(true)

    // 3. 第三次调用触发每分钟 2 次限频（-32004）。
    const limitedRes = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${plainToken}`
      },
      body: {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'cai_test_echo', arguments: { secret: 'ok' } }
      }
    })
    expect((limitedRes.json?.error as { code?: number })?.code).toBe(-32004)

    // 4. 开启紧急熔断后立即返回 -32003。
    clock += 61_000
    server.setKillSwitch(true)
    const killRes = await sendRawHttpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${port}`,
        Authorization: `Bearer ${plainToken}`
      },
      body: {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'cai_test_echo', arguments: {} }
      }
    })
    expect((killRes.json?.error as { code?: number })?.code).toBe(-32003)

    const audits = server.listAuditLogs({ limit: 10 })
    expect(audits.map((a) => a.decision)).toEqual([
      'kill_switch',
      'rate_limited',
      'denied',
      'allow'
    ])
    expect(audits[3].redacted).toBe(true)
    expect(audits[3].argSummary).not.toContain('sk-proj-abc123456789012345')
  })

  it('兼容升级老版本配置（首次迁移自动保留 allowLegacyApiKey，新装默认关闭）', () => {
    const legacyServer = new McpHttpServer({
      store: createMemoryStore({
        'settings-mcp-server': { enabled: true, port: 36579, apiKey: 'old_key' }
      }),
      pluginTools: {
        getAllDeclaredToolEntries: () => [],
        ensurePluginToolReady: async () => null,
        executeRegisteredTool: async () => null
      }
    })
    expect(legacyServer.getConfig().allowLegacyApiKey).toBe(true)
    expect(legacyServer.getConfig().bindHost).toBe('127.0.0.1')
  })
})
