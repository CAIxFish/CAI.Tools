import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const projectRoot = path.resolve(__dirname, '../..')

/**
 * 在设置插件 WebContentsView 中执行前端脚本。
 * @param application 源码 Electron 测试实例。
 * @param script 执行脚本文本。
 * @returns 脚本返回值。
 */
async function inSettings(application: ElectronApplication, script: string): Promise<unknown> {
  return application.evaluate(
    ({ webContents }, source) =>
      webContents
        .getAllWebContents()
        .find((contents) => contents.getURL().startsWith('http://127.0.0.1:15177/'))
        ?.executeJavaScript(source),
    script
  )
}

/**
 * 在独立 MCP 审批浮窗 WebContents 中执行脚本。
 * @param application 源码 Electron 测试实例。
 * @param script 执行脚本文本。
 * @returns 脚本返回值。
 */
async function inApprovalWindow(
  application: ElectronApplication,
  script: string
): Promise<unknown> {
  return application.evaluate(
    ({ webContents }, source) =>
      webContents
        .getAllWebContents()
        .find(
          (contents) =>
            contents.getURL().startsWith('data:text/html') &&
            contents.getURL().includes('mcp-approval')
        )
        ?.executeJavaScript(source),
    script
  )
}

/**
 * 发送原生 HTTP 请求到测试中的本地 MCP 服务端口。
 * @param options 请求方法、地址、头与 JSON 请求体。
 * @returns 状态码与解析后的 JSON。
 */
async function sendMcpHttp(options: {
  port: number
  headers?: Record<string, string>
  body: unknown
}): Promise<{ statusCode: number; json: Record<string, unknown> }> {
  const payload = JSON.stringify(options.body)
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: 'POST',
        path: '/mcp',
        headers: {
          Host: `127.0.0.1:${options.port}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
          ...(options.headers || {})
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
          })
        })
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

/**
 * 创建声明并注册回显工具的测试插件。
 * @param root 隔离的插件目录。
 * @returns 插件清单路径。
 */
async function createMcpPlugin(root: string): Promise<string> {
  await fs.mkdir(root)
  await fs.copyFile(path.join(projectRoot, 'resources/icons/icon.png'), path.join(root, 'logo.png'))
  const configPath = path.join(root, 'plugin.json')
  await fs.writeFile(
    configPath,
    JSON.stringify({
      name: 'mcp-echo',
      title: 'MCP Echo',
      version: '1.0.0',
      main: 'index.html',
      preload: 'preload.js',
      logo: 'logo.png',
      features: [{ code: 'mcp-echo', explain: 'MCP Echo', cmds: ['MCP Echo'] }],
      tools: {
        echo: {
          description: 'Echo text',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
        }
      }
    })
  )
  await fs.writeFile(
    path.join(root, 'index.html'),
    '<!doctype html><html><body>MCP Echo</body></html>'
  )
  await fs.writeFile(
    path.join(root, 'preload.js'),
    'window.ztools.registerTool("echo", ({ text }) => ({ text }))'
  )
  return configPath
}

test('MCP 仅暴露插件工具，并保留审批、权限配置与紧急熔断', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-plugin-mcp-e2e-'))
  const configPath = await createMcpPlugin(path.join(root, 'mcp-echo'))
  const toolName = 'mcp_echo__dev_echo'
  let application: ElectronApplication | undefined

  try {
    const instance = await electron.launch({
      args: [projectRoot],
      cwd: projectRoot,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: undefined,
        ZTOOLS_E2E: '1',
        ZTOOLS_DATA_ROOT: path.join(root, 'data'),
        ZTOOLS_LEGACY_USER_DATA_PATH: path.join(root, 'legacy'),
        ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
      }
    })
    application = instance

    const main = await instance.firstWindow()
    const search = main.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('通用设置')
    await main.locator('.app-item, .list-item').filter({ hasText: '通用设置' }).first().click()

    await expect
      .poll(() => inSettings(instance, 'document.body.innerText'))
      .toContain('开机自动启动')

    // 通过正常的开发插件安装入口注册 MCP 工具。
    expect(
      await inSettings(
        instance,
        `window.ztools.internal.importDevPlugin(${JSON.stringify(configPath)})`
      )
    ).toMatchObject({ success: true })
    expect(
      await inSettings(instance, "window.ztools.internal.installDevPlugin('mcp-echo')")
    ).toMatchObject({ success: true })

    // MCP 服务设置继续存在，已移除的设置入口和 IPC 不再暴露。
    const menuLabels = await inSettings(
      instance,
      "Array.from(document.querySelectorAll('.menu-label'), node => node.textContent.trim())"
    )
    expect(menuLabels).toContain('MCP 服务')
    expect(menuLabels).not.toContain('混合处理流')
    expect(menuLabels).not.toContain('DeepSeek 插件')
    expect(
      await inSettings(
        instance,
        '[typeof window.ztools.internal.hybridFlowsList, typeof window.ztools.internal.dshPluginList, typeof window.ztools.internal.mcpOnboardingDetect]'
      )
    ).toEqual(['undefined', 'undefined', 'undefined'])

    await inSettings(
      instance,
      `[...document.querySelectorAll('.menu-label')].find(node =>
        node.textContent.trim() === 'MCP 服务')?.closest('.menu-item').click(); true`
    )

    await expect
      .poll(() => inSettings(instance, 'document.querySelector(".section-title")?.textContent'))
      .toBe('插件 MCP 服务')

    // 1. 开启 MCP 服务并等待回环端口监听就绪。
    await inSettings(
      instance,
      `document.querySelector('[data-testid="mcp-enable-toggle"]').click(); true`
    )
    await expect
      .poll(() => inSettings(instance, 'Boolean(document.querySelector(".status-dot.active"))'))
      .toBe(true)
    expect(await inSettings(instance, 'document.body.innerText')).not.toContain(
      '一键接入本机 Agent'
    )

    // 2. 创建 developer 预设客户端并读取一次性明文 Bearer Token。
    await inSettings(
      instance,
      `(() => {
        const input = document.querySelector('[data-testid="mcp-client-name-input"]');
        input.value = 'E2E Agent';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const sel = document.querySelector('[data-testid="mcp-client-preset-select"]');
        sel.value = 'developer';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        document.querySelector('[data-testid="mcp-create-client-btn"]').click();
        return true;
      })()`
    )

    await expect
      .poll(() =>
        inSettings(
          instance,
          'document.querySelector("[data-testid=mcp-issued-token]")?.textContent'
        )
      )
      .toMatch(/^cai_mcp_[a-f0-9]{32}$/)

    const plainToken = (await inSettings(
      instance,
      'document.querySelector("[data-testid=mcp-issued-token]").textContent.trim()'
    )) as string

    // 3. 恶意 Origin 被 HTTP 403 拒绝。
    const evilOriginRes = await sendMcpHttp({
      port: 36579,
      headers: {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${plainToken}`
      },
      body: { jsonrpc: '2.0', id: 1, method: 'ping' }
    })
    expect(evilOriginRes.statusCode).toBe(403)

    // 工具列表只包含已安装插件声明的工具，旧桌面工具也不能直接调用。
    const headers = { Authorization: `Bearer ${plainToken}` }
    const listRes = await sendMcpHttp({
      port: 36579,
      headers,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' }
    })
    expect(listRes.json.result).toMatchObject({ tools: [{ name: toolName }] })
    expect((listRes.json.result as { tools: unknown[] }).tools).toHaveLength(1)
    const removedToolRes = await sendMcpHttp({
      port: 36579,
      headers,
      body: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'cai_flow_run', arguments: { text: 'removed' } }
      }
    })
    expect(removedToolRes.json.error).toMatchObject({ code: -32602 })

    // developer 预设下调用插件工具仍须审批。
    const pendingCall = sendMcpHttp({
      port: 36579,
      headers: { Authorization: `Bearer ${plainToken}` },
      body: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: toolName,
          arguments: { text: 'blocked-by-e2e' }
        }
      }
    })

    await expect
      .poll(() =>
        inApprovalWindow(instance, 'document.querySelector("#humanSummary")?.textContent || ""')
      )
      .toContain('E2E Agent')

    await inApprovalWindow(instance, 'document.querySelector("#btnDeny").click(); true')
    const deniedRes = await pendingCall
    expect((deniedRes.json.result as { isError?: boolean }).isError).toBe(true)

    // 逐工具授权后，外部客户端可以执行插件的真实处理器。
    await inSettings(
      instance,
      `document.querySelector('[data-testid="mcp-client-policy-toggle"]').click(); true`
    )
    await inSettings(
      instance,
      `(() => {
        const policy = document.querySelector('[data-testid="mcp-tool-policy-select-${toolName}"]');
        policy.value = 'allow';
        policy.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`
    )
    await expect
      .poll(() =>
        inSettings(
          instance,
          `window.ztools.internal.mcpClientsList().then(result => result.data[0].toolPolicies[${JSON.stringify(toolName)}])`
        )
      )
      .toBe('allow')
    const echoRes = await sendMcpHttp({
      port: 36579,
      headers,
      body: {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: toolName, arguments: { text: 'hello MCP' } }
      }
    })
    expect(echoRes.json.result).toMatchObject({ structuredContent: { text: 'hello MCP' } })

    // 紧急熔断继续阻止插件工具调用。

    await inSettings(
      instance,
      `document.querySelector('[data-testid="mcp-kill-switch-toggle"]').click(); true`
    )
    await expect
      .poll(() => inSettings(instance, 'document.querySelector(".status-text")?.textContent'))
      .toContain('紧急熔断')

    const killRes = await sendMcpHttp({
      port: 36579,
      headers: { Authorization: `Bearer ${plainToken}` },
      body: {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: toolName, arguments: {} }
      }
    })
    expect((killRes.json.error as { code?: number })?.code).toBe(-32003)

    // 7. 刷新审计日志核对调用记录。
    await inSettings(
      instance,
      `document.querySelector('[data-testid="mcp-audit-refresh-btn"]').click(); true`
    )
    await expect
      .poll(() =>
        inSettings(instance, 'document.querySelector("[data-testid=mcp-audit-list]")?.innerText')
      )
      .toContain(toolName)
  } finally {
    await application?.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
