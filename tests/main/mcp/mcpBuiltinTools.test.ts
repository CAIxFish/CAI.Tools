import http from 'http'
import { afterEach, describe, expect, it } from 'vitest'
import { registerMvpBuiltinTools } from '../../../src/main/core/mcp/builtinTools'
import type { McpClipboardRecord } from '../../../src/main/core/mcp/builtinTools/clipboardTools'
import { McpApprovalCoordinator } from '../../../src/main/core/mcp/mcpApprovalCoordinator'
import { McpHttpServer } from '../../../src/main/core/mcp/mcpHttpServer'
import type { McpKeyValueStore } from '../../../src/main/core/mcp/mcpStorageAdapter'

function createMemoryStore(): McpKeyValueStore {
  const map = new Map<string, unknown>()
  return {
    get: <T = unknown>(key: string) => (map.get(key) as T | undefined) ?? null,
    put: <T = unknown>(key: string, value: T) => {
      map.set(key, structuredClone(value))
    }
  }
}

async function callMcp(
  port: number,
  token: string,
  method: string,
  params?: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp',
        headers: {
          Host: `127.0.0.1:${port}`,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload))
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

describe('MCP 11 个 MVP 内置桌面工具集成测试', () => {
  const activeServers: McpHttpServer[] = []

  afterEach(() => {
    while (activeServers.length > 0) {
      activeServers.pop()?.stop()
    }
  })

  function setupTestHub(): {
    server: McpHttpServer
    approvalDecision: { next: 'approved_once' | 'denied' }
    writtenClipboard: unknown[]
    toasts: Array<{ title: string; message: string }>
    cues: Array<{ title: string; message: string }>
    setTranslateReady: (v: boolean) => void
    setCaptureSuccess: (v: boolean) => void
    setActiveWindowApp: (app: string) => void
    advanceMs: (ms: number) => void
  } {
    let now = 1_700_000_000_000
    const clipboardItems: McpClipboardRecord[] = [
      {
        id: 'clip-priv',
        type: 'text',
        timestamp: now - 1000,
        appName: '1Password',
        content: 'master-vault-password-123',
        private: true,
        preview: 'master-vault-password-123'
      },
      {
        id: 'clip-img',
        type: 'image',
        timestamp: now - 2000,
        appName: 'Snipaste',
        resolution: '100 * 80',
        preview: '[图片] 1.2KB'
      },
      {
        id: 'clip-text',
        type: 'text',
        timestamp: now - 3000,
        appName: 'VS Code',
        content: 'error nginx timeout token=sk-proj-secret1234567890abcdef',
        preview: 'error nginx timeout'
      },
      {
        id: 'clip-fav',
        type: 'text',
        timestamp: now - 500_000_000,
        appName: 'Notes',
        content: 'favorite snippet',
        favorite: true,
        preview: 'favorite snippet'
      }
    ]

    let translateReady = true
    let captureSuccess = true
    let activeWindowApp = 'Code.exe'
    const writtenClipboard: unknown[] = []
    const toasts: Array<{ title: string; message: string }> = []
    const cues: Array<{ title: string; message: string }> = []

    const server = new McpHttpServer({
      store: createMemoryStore(),
      pluginTools: {
        getAllDeclaredToolEntries: () => [],
        ensurePluginToolReady: async () => null,
        executeRegisteredTool: async () => null
      },
      now: () => now
    })
    activeServers.push(server)

    const approvalDecision = { next: 'approved_once' as 'approved_once' | 'denied' }
    const coordinator = new McpApprovalCoordinator({
      presenter: {
        show: (snap) => {
          if (snap.current) {
            setImmediate(() => {
              coordinator.resolve({
                requestId: snap.current!.requestId,
                outcome: approvalDecision.next
              })
            })
          }
        },
        hide: () => undefined,
        destroy: () => undefined
      },
      now: () => now
    })

    server.setApprovalHandler(
      (params) => coordinator.requestApproval(params),
      () => coordinator.cancelAll('denied')
    )

    registerMvpBuiltinTools(server, {
      clipboard: {
        getHistory: async () => ({ items: clipboardItems }),
        getItemById: async (id) => clipboardItems.find((item) => item.id === id) ?? null,
        previewHistoryImage: async () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
        writeContent: (data) => {
          writtenClipboard.push(data)
          return true
        },
        getDataGuardConfig: () => server.getDataGuardConfig(),
        now: () => now
      },
      desktop: {
        getActiveWindow: () => ({ app: activeWindowApp, title: 'main.ts - VS Code', pid: 42 }),
        getLastWindow: () => ({
          app: activeWindowApp,
          title: '项目目录',
          path: 'C:\\Workspace\\demo',
          kind: 'windows-explorer'
        }),
        captureRegion: async () =>
          captureSuccess
            ? {
                success: true,
                base64: 'data:image/png;base64,AAAA',
                width: 200,
                height: 100,
                x: 0,
                y: 0
              }
            : { success: false },
        getDataGuardConfig: () => server.getDataGuardConfig()
      },
      flow: {
        readSavedFlowsDoc: () => ({
          _id: 'string-flows-v1',
          data: JSON.stringify({
            version: 1,
            initialized: true,
            favorites: [
              {
                id: 'flow-sql',
                name: '整理并转 SQL IN',
                steps: [
                  { id: 's1', tool: 'lines', options: { trim: true, unique: true } },
                  { id: 's2', tool: 'sql', options: { mode: 'auto', wrap: true } }
                ]
              }
            ]
          })
        })
      },
      hub: {
        getTranslationStatus: () => ({ status: translateReady ? 'ready' : 'idle' }),
        translateOffline: async (text) => `译文:${text}`,
        getAgentUpdatesSnapshot: async () => ({
          autoCheck: true,
          checking: false,
          inventoryWarning: false,
          lastAttempt: now,
          rows: [
            {
              id: 'codex',
              name: 'Codex',
              channel: 'OpenAI 官方 Windows 版',
              installedVersion: '1.2.3',
              availableVersion: '1.2.4',
              lastSuccessfulCheck: now,
              status: 'update'
            }
          ]
        }),
        getAgentQuotaStates: async () =>
          ({
            codex: {
              status: 'ready',
              reading: {
                checkedAt: now,
                metrics: [{ label: '5小时额度', unit: '%', remaining: '80' }]
              }
            }
          }) as never,
        showToast: (title, message) => toasts.push({ title, message }),
        emitCompanionNotify: (title, message) => cues.push({ title, message }),
        now: () => now
      }
    })

    return {
      server,
      approvalDecision,
      writtenClipboard,
      toasts,
      cues,
      setTranslateReady: (v: boolean) => {
        translateReady = v
      },
      setCaptureSuccess: (v: boolean) => {
        captureSuccess = v
      },
      setActiveWindowApp: (app: string) => {
        activeWindowApp = app
      },
      advanceMs: (ms: number) => {
        now += ms
      }
    }
  }

  it('暴露 11 个内置工具并完整覆盖剪贴板、桌面上下文、处理流、翻译、态势与通知工具', async () => {
    const ctx = setupTestHub()
    const dev = ctx.server.createClient({ displayName: 'Codex', preset: 'developer' })
    const obs = ctx.server.createClient({ displayName: 'Observer', preset: 'observer' })
    const port = await ctx.server.startAndWait(0)

    const devList = await callMcp(port, dev.plainToken, 'tools/list')
    const devTools = ((devList.result as { tools: Array<{ name: string }> }).tools || []).map(
      (t) => t.name
    )
    expect(devTools).toHaveLength(11)

    const obsList = await callMcp(port, obs.plainToken, 'tools/list')
    const obsTools = ((obsList.result as { tools: Array<{ name: string }> }).tools || []).map(
      (t) => t.name
    )
    // observer 预设默认隐藏 R2 工具（clipboard_write, capture_region, notify_user）
    expect(obsTools).not.toContain('cai_clipboard_write')
    expect(obsTools).not.toContain('cai_desktop_capture_region')
    expect(obsTools).not.toContain('cai_notify_user')

    // 1. 剪贴板：latest（自动跳过 1Password 隐私记录，返回图片元数据或加载图片）
    const latestRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_clipboard_get_latest',
      arguments: { includeImageData: true }
    })
    const latestContent = (latestRes.result as { content: Array<{ type: string; data?: string }> })
      .content
    expect(latestContent[0]).toEqual({
      type: 'image',
      mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUg=='
    })

    // 2. 剪贴板：search（隐私与未开启的收藏夹均被过滤）
    const searchRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_clipboard_search',
      arguments: { query: '', includeFavorites: true }
    })
    const searchData = JSON.parse(
      (searchRes.result as { content: Array<{ text: string }> }).content[0].text
    )
    expect(searchData.items.map((i: { id: string }) => i.id)).toEqual(['clip-img', 'clip-text'])

    // 3. 剪贴板：get_item（含密钥自动脱敏）与拒绝读取隐私项
    const itemRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_clipboard_get_item',
      arguments: { id: 'clip-text' }
    })
    const itemText = (itemRes.result as { content: Array<{ text: string }> }).content[0].text
    expect(itemText).toContain('[REDACTED_SECRET]')
    expect(itemText).not.toContain('sk-proj-secret1234567890abcdef')

    const privItemRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_clipboard_get_item',
      arguments: { id: 'clip-priv' }
    })
    expect((privItemRes.result as { isError?: boolean }).isError).toBe(true)

    // 4. 剪贴板：write（经审批浮窗放行后写入）
    const writeRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_clipboard_write',
      arguments: { type: 'text', text: 'SELECT 1;' }
    })
    expect(
      (writeRes.result as { structuredContent?: { written?: boolean } }).structuredContent?.written
    ).toBe(true)
    expect(ctx.writtenClipboard).toEqual([{ type: 'text', content: 'SELECT 1;' }])

    // 5. 桌面活动上下文（正常返回 + 隐私黑名单掩码）
    const winRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_desktop_active_context',
      arguments: {}
    })
    expect(
      (winRes.result as { structuredContent?: { path?: string } }).structuredContent?.path
    ).toBe('C:\\Workspace\\demo')
    ctx.setActiveWindowApp('Bitwarden')
    const maskedWinRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_desktop_active_context',
      arguments: {}
    })
    expect(
      (maskedWinRes.result as { structuredContent?: { masked?: boolean } }).structuredContent
        ?.masked
    ).toBe(true)

    // 6. 区域截图（成功返回图片 + 用户取消返回 isError）
    const capRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_desktop_capture_region',
      arguments: { reason: '定位 UI 样式' }
    })
    expect((capRes.result as { content: Array<{ type: string }> }).content[0].type).toBe('image')

    ctx.setCaptureSuccess(false)
    const capCancelRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_desktop_capture_region',
      arguments: {}
    })
    expect((capCancelRes.result as { isError?: boolean }).isError).toBe(true)

    // 7 & 8. 处理流 list + run（已保存预设链 & 多步自定义步骤）
    const flowListRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_flow_list',
      arguments: {}
    })
    expect(
      (flowListRes.result as { structuredContent?: { flows: Array<{ id: string }> } })
        .structuredContent?.flows[0].id
    ).toBe('flow-sql')

    const flowRunRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_flow_run',
      arguments: { flowId: 'flow-sql', text: ' 101 \n 102 \n 101 ' }
    })
    expect(
      (flowRunRes.result as { structuredContent?: { output?: string } }).structuredContent?.output
    ).toBe('(101,102)')

    const flowChainRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_flow_run',
      arguments: {
        text: 'hello world',
        steps: [
          { tool: 'replace', options: { search: 'world', replacement: 'CAI' } },
          { tool: 'base64', options: { mode: 'encode' } }
        ]
      }
    })
    expect(
      (flowChainRes.result as { structuredContent?: { output?: string } }).structuredContent?.output
    ).toBe(Buffer.from('hello CAI', 'utf8').toString('base64'))

    // 9. 离线翻译（就绪返回译文，未就绪明确提示）
    const transRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_translate_offline',
      arguments: { text: 'hello' }
    })
    expect(
      (transRes.result as { structuredContent?: { translatedText?: string } }).structuredContent
        ?.translatedText
    ).toBe('译文:hello')

    ctx.setTranslateReady(false)
    const transNotReady = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_translate_offline',
      arguments: { text: 'hello' }
    })
    expect((transNotReady.result as { isError?: boolean }).isError).toBe(true)

    // 10. 多 Agent 态势（只读白名单字段）
    const agentsRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_agents_status',
      arguments: {}
    })
    const agentsData = (
      agentsRes.result as {
        structuredContent?: {
          updates: { apps: Array<{ id: string }> }
          quotas: Array<{ id: string }>
        }
      }
    ).structuredContent!
    expect(agentsData.updates.apps[0].id).toBe('codex')
    expect(agentsData.quotas.some((q) => q.id === 'codex')).toBe(true)

    // 11. 桌面通知（支持 toast/companion，超过每分钟 6 条限流）
    ctx.server.saveDataGuardConfig({ rateLimitPerMinute: 100 })
    for (let i = 0; i < 6; i++) {
      const notifyOk = await callMcp(port, dev.plainToken, 'tools/call', {
        name: 'cai_notify_user',
        arguments: { title: '完成', message: `任务 ${i}` }
      })
      expect((notifyOk.result as { isError?: boolean }).isError).toBeUndefined()
    }
    const notifyLimited = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_notify_user',
      arguments: { title: '完成', message: '第7条' }
    })
    expect((notifyLimited.result as { isError?: boolean }).isError).toBe(true)
    expect(ctx.toasts.length).toBe(6)
    expect(ctx.cues.length).toBe(6)
  })
})
