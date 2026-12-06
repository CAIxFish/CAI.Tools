import { spawn } from 'child_process'
import fsSync from 'fs'
import fs from 'fs/promises'
import http from 'http'
import os from 'os'
import path from 'path'
import readline from 'readline'
import { afterEach, describe, expect, it } from 'vitest'
import { registerMvpBuiltinTools } from '../../../src/main/core/mcp/builtinTools'
import { McpAgentOnboarding } from '../../../src/main/core/mcp/mcpAgentOnboarding'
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

describe('M3 一键接入向导、stdio 桥接与 V2 进阶工具', () => {
  const tempDirs: string[] = []
  const activeServers: McpHttpServer[] = []

  afterEach(async () => {
    while (activeServers.length > 0) {
      activeServers.pop()?.stop()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('在隔离临时目录完成本机 Agent 探测、配置合并、防并发哈希冲突、原子写入与快照回滚', async () => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-mcp-onboarding-'))
    tempDirs.push(tempHome)

    const antigravityConfig = path.join(tempHome, '.gemini', 'antigravity', 'mcp_config.json')
    await fs.mkdir(path.dirname(antigravityConfig), { recursive: true })
    const initialJson = JSON.stringify(
      {
        mcpServers: {
          existingServer: { command: 'echo', args: ['hello'] }
        }
      },
      null,
      2
    )
    await fs.writeFile(antigravityConfig, initialJson, 'utf8')

    const onboarding = new McpAgentOnboarding({
      homeDir: tempHome,
      appDataDir: path.join(tempHome, 'AppData', 'Roaming'),
      platform: 'win32',
      bridgeScriptPath: path.resolve('resources', 'cai-mcp-bridge.mjs'),
      detectInstalledAppIds: async () => ['antigravity', 'chatgpt', 'trae-cn', 'qoder']
    })

    // 准备真实的 Windows Trae CN 与 Qoder settings.json 目录结构
    const traeCnDir = path.join(tempHome, 'AppData', 'Roaming', 'Trae CN', 'User')
    await fs.mkdir(traeCnDir, { recursive: true })
    const qoderSettings = path.join(tempHome, '.qoder', 'settings.json')
    await fs.mkdir(path.dirname(qoderSettings), { recursive: true })
    await fs.writeFile(
      qoderSettings,
      JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2),
      'utf8'
    )

    const detected = await onboarding.detectAgents()
    const agy = detected.find((item) => item.agentId === 'antigravity')!
    const codex = detected.find((item) => item.agentId === 'codex')!
    const trae = detected.find((item) => item.agentId === 'trae')!
    const qoder = detected.find((item) => item.agentId === 'qoder')!
    expect(agy.installed).toBe(true)
    expect(agy.configured).toBe(false)
    expect(codex.supportsAutoApply).toBe(false)
    expect(trae.configPath).toBe(path.join(traeCnDir, 'mcp.json'))
    expect(qoder.configPath).toBe(qoderSettings)

    // 验证 Qoder 合并写入保留原有的 theme 等无关配置字段
    const qoderPreview = await onboarding.previewConfig(
      'qoder',
      'http://127.0.0.1:36579/mcp',
      'cai_mcp_qoder_token'
    )
    expect(qoderPreview.mergedConfigPreview).toContain('"theme": "dark"')
    expect(qoderPreview.mergedConfigPreview).toContain('"cai-tools"')

    const preview = await onboarding.previewConfig(
      'antigravity',
      'http://127.0.0.1:36579/mcp',
      'cai_mcp_token_1'
    )
    expect(preview.mergedConfigPreview).toContain('existingServer')
    expect(preview.mergedConfigPreview).toContain('cai-tools')
    expect(preview.expectedHash).not.toBeNull()

    // 模拟外部并发修改后，applyConfig 必须 fail-closed 拒绝覆盖。
    await fs.writeFile(antigravityConfig, `${initialJson}\n`, 'utf8')
    await expect(
      onboarding.applyConfig(
        'antigravity',
        'http://127.0.0.1:36579/mcp',
        'cai_mcp_token_1',
        preview.expectedHash
      )
    ).rejects.toThrow('外部修改')

    // 重新预览后写入，校验保留原有 server、生成 .cai-mcp.bak 备份，并支持精确回滚。
    const freshPreview = await onboarding.previewConfig(
      'antigravity',
      'http://127.0.0.1:36579/mcp',
      'cai_mcp_token_1'
    )
    await onboarding.applyConfig(
      'antigravity',
      'http://127.0.0.1:36579/mcp',
      'cai_mcp_token_1',
      freshPreview.expectedHash
    )

    const written = JSON.parse(await fs.readFile(antigravityConfig, 'utf8')) as {
      mcpServers: Record<string, unknown>
    }
    expect(written.mcpServers.existingServer).toEqual({ command: 'echo', args: ['hello'] })
    expect(written.mcpServers['cai-tools']).toBeDefined()
    expect(fsSync.existsSync(`${antigravityConfig}.cai-mcp.bak`)).toBe(true)

    await onboarding.rollbackConfig('antigravity')
    expect(await fs.readFile(antigravityConfig, 'utf8')).toBe(`${initialJson}\n`)
    expect(fsSync.existsSync(`${antigravityConfig}.cai-mcp.bak`)).toBe(false)
  })

  it('通过 cai-mcp-bridge.mjs 真实子进程完成 stdio 到 HTTP MCP 转发及探测', async () => {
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

    const onboarding = new McpAgentOnboarding({
      bridgeScriptPath: path.resolve('resources', 'cai-mcp-bridge.mjs')
    })
    const probe = await onboarding.probeEndpoint(endpointUrl, plainToken)
    expect(probe.ok).toBe(true)
    expect(probe.protocolVersion).toBe('2025-06-18')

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
    expect(JSON.parse(lines[0]).result.serverInfo.name).toBe('cai-tools-mcp')
    expect(JSON.parse(lines[1]).result).toEqual({})
  })

  it('完整支持 7 个 V2 工具、SSRF 防护与 R3 强制单次审批边界', async () => {
    let activeApp = 'Code.exe'
    const pastedTexts: string[] = []
    const launchedPlugins: string[] = []
    const approvalRequests: Array<{ toolName: string; allowSessionGrant: boolean }> = []

    const server = new McpHttpServer({
      store: createMemoryStore(),
      pluginTools: {
        getAllDeclaredToolEntries: () => [],
        ensurePluginToolReady: async () => null,
        executeRegisteredTool: async () => null
      }
    })
    activeServers.push(server)

    const coordinator = new McpApprovalCoordinator({
      presenter: {
        show: (snap) => {
          if (snap.current) {
            approvalRequests.push({
              toolName: snap.current.toolName,
              allowSessionGrant: snap.current.allowSessionGrant
            })
            setImmediate(() => {
              coordinator.resolve({
                requestId: snap.current!.requestId,
                outcome: 'approved_session'
              })
            })
          }
        },
        hide: () => undefined,
        destroy: () => undefined
      }
    })
    server.setApprovalHandler(
      (params) => coordinator.requestApproval(params),
      () => coordinator.cancelAll('denied')
    )

    registerMvpBuiltinTools(server, {
      clipboard: {
        getHistory: async () => ({ items: [] }),
        getItemById: async () => null,
        previewHistoryImage: async () => '',
        writeContent: () => true,
        getDataGuardConfig: () => server.getDataGuardConfig()
      },
      desktop: {
        getActiveWindow: () => null,
        getLastWindow: () => null,
        captureRegion: async () => ({ success: false }),
        getDataGuardConfig: () => server.getDataGuardConfig()
      },
      flow: { readSavedFlowsDoc: () => null },
      hub: {
        getTranslationStatus: () => ({ status: 'idle' }),
        translateOffline: async () => null,
        getAgentUpdatesSnapshot: async () => ({
          autoCheck: true,
          checking: false,
          inventoryWarning: false,
          lastAttempt: null,
          rows: []
        }),
        getAgentQuotaStates: async () => ({}) as never,
        showToast: () => undefined
      },
      v2: {
        activateWindow: ({ pid, appName }) => Boolean(pid || appName),
        askUserConfirm: async ({ options }) => ({
          cancelled: false,
          selectedIndex: 0,
          selectedOption: options[0]
        }),
        fetchBrowserPageHtml: async (url) => ({
          url,
          title: 'Docs',
          html: '<h1>Title</h1><p>Hello <strong>CAI</strong></p>'
        }),
        openInteractiveBrowser: async (url) => ({ windowId: 77, url, title: 'Login' }),
        runBrowserSteps: async (_windowId, steps, validateUrl) => {
          const check = validateUrl('https://docs.example.com/form')
          if (!check.allowed) throw new Error(check.reason)
          return { url: 'https://docs.example.com/form', results: steps.map((s) => s.action) }
        },
        launchCommand: async ({ pluginName }) => {
          launchedPlugins.push(pluginName)
          return { success: true }
        },
        pasteToActiveWindow: async (text) => {
          pastedTexts.push(text)
          return true
        },
        getActiveWindow: () => ({ app: activeApp, pid: 100 }),
        getDataGuardConfig: () => server.getDataGuardConfig(),
        getClientDomainAllowlist: (clientId) => server.getClientDomainAllowlist(clientId)
      }
    })

    server.saveDataGuardConfig({ browserDomainAllowlist: ['docs.example.com'] })
    const dev = server.createClient({ displayName: 'Codex', preset: 'developer' })
    const port = await server.startAndWait(0)

    const toolsList = await callMcp(port, dev.plainToken, 'tools/list')
    const names = ((toolsList.result as { tools: Array<{ name: string }> }).tools || []).map(
      (t) => t.name
    )
    expect(names).toHaveLength(18)

    // 1. 窗口激活
    const actRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_desktop_activate_window',
      arguments: { pid: 100 }
    })
    expect(
      (actRes.result as { structuredContent?: { activated?: boolean } }).structuredContent
        ?.activated
    ).toBe(true)

    // 2. 用户确认框
    const confirmRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_user_ask_confirm',
      arguments: { title: '部署确认', message: '是否继续？', options: ['继续', '中止'] }
    })
    expect(
      (confirmRes.result as { structuredContent?: { selectedOption?: string } }).structuredContent
        ?.selectedOption
    ).toBe('继续')

    // 3. ZBrowser fetch markdown（白名单放行转换 + 内网 SSRF 拦截）
    const ssrfRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_browser_fetch_markdown',
      arguments: { url: 'http://127.0.0.1:36579/mcp' }
    })
    expect((ssrfRes.result as { isError?: boolean }).isError).toBe(true)

    const fetchRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_browser_fetch_markdown',
      arguments: { url: 'https://docs.example.com/start' }
    })
    expect(
      (fetchRes.result as { structuredContent?: { markdown?: string } }).structuredContent?.markdown
    ).toContain('# Title')

    // 4 & 5. ZBrowser open interactive + run steps (R3)
    const openRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_browser_open_interactive',
      arguments: { url: 'https://docs.example.com/login' }
    })
    expect(
      (openRes.result as { structuredContent?: { windowId?: number } }).structuredContent?.windowId
    ).toBe(77)

    const stepsRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_browser_run_steps',
      arguments: { windowId: 77, steps: [{ action: 'click', selector: '#submit' }] }
    })
    expect(
      (stepsRes.result as { structuredContent?: { results?: string[] } }).structuredContent?.results
    ).toEqual(['click'])

    // 6. Launch command (R3)
    const launchRes = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_command_launch',
      arguments: { pluginName: 'string-tools' }
    })
    expect(launchedPlugins).toEqual(['string-tools'])
    expect(
      (launchRes.result as { structuredContent?: { launched?: boolean } }).structuredContent
        ?.launched
    ).toBe(true)

    // 7. Paste to active (R3 + expectedApp mismatch fail-closed)
    activeApp = 'Notepad.exe'
    const mismatchPaste = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_input_paste_to_active',
      arguments: { text: 'hello', expectedApp: 'Code.exe' }
    })
    expect((mismatchPaste.result as { isError?: boolean }).isError).toBe(true)
    expect(pastedTexts).toEqual([])

    activeApp = 'Code.exe'
    const okPaste = await callMcp(port, dev.plainToken, 'tools/call', {
      name: 'cai_input_paste_to_active',
      arguments: { text: 'hello', expectedApp: 'Code.exe' }
    })
    expect(pastedTexts).toEqual(['hello'])
    expect(
      (okPaste.result as { structuredContent?: { pasted?: boolean } }).structuredContent?.pasted
    ).toBe(true)

    // R3 工具绝不允许开放会话级免审选项
    const r3Requests = approvalRequests.filter((r) =>
      ['cai_browser_run_steps', 'cai_command_launch', 'cai_input_paste_to_active'].includes(
        r.toolName
      )
    )
    expect(r3Requests.length).toBeGreaterThanOrEqual(4)
    expect(r3Requests.every((r) => r.allowSessionGrant === false)).toBe(true)
  })
})
