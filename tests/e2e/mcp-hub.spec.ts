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

test('通过设置页管理 MCP 枢纽并验证实时工具调用、审批浮窗拒绝与紧急熔断', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-mcp-hub-e2e-'))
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

    await inSettings(
      instance,
      `[...document.querySelectorAll('.menu-label')].find(node =>
        node.textContent.trim() === 'MCP 服务')?.closest('.menu-item').click(); true`
    )

    await expect
      .poll(() => inSettings(instance, 'document.querySelector(".section-title")?.textContent'))
      .toBe('桌面 MCP 枢纽')

    // 1. 开启 MCP 服务并等待回环端口监听就绪。
    await inSettings(
      instance,
      `document.querySelector('[data-testid="mcp-enable-toggle"]').click(); true`
    )
    await expect
      .poll(() => inSettings(instance, 'Boolean(document.querySelector(".status-dot.active"))'))
      .toBe(true)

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

    // 4. tools/list 包含内置桌面工具（含混合处理流工具），并可执行 R0 cai_flow_run。
    const listRes = await sendMcpHttp({
      port: 36579,
      headers: { Authorization: `Bearer ${plainToken}` },
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' }
    })
    const toolNames = ((listRes.json.result as { tools: Array<{ name: string }> }).tools || []).map(
      (t) => t.name
    )
    expect(toolNames).toContain('cai_flow_run')
    expect(toolNames).toContain('cai_hybrid_flow_list')
    expect(toolNames).toContain('cai_hybrid_flow_run')
    expect(toolNames).toContain('cai_clipboard_write')
    expect(toolNames.filter((name) => name.startsWith('cai_db_'))).toEqual([])

    const flowRes = await sendMcpHttp({
      port: 36579,
      headers: { Authorization: `Bearer ${plainToken}` },
      body: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'cai_flow_run',
          arguments: {
            text: 'alpha\nbeta\nalpha',
            steps: [
              { tool: 'lines', options: { unique: true } },
              { tool: 'sql', options: { wrap: true } }
            ]
          }
        }
      }
    })
    expect(
      (flowRes.json.result as { structuredContent?: { output?: string } }).structuredContent?.output
    ).toBe("('alpha','beta')")

    // 4.5 打开单客户端细粒度权限面板：校验 R3 工具无自动允许选项，并将 cai_flow_run 设为禁止暴露。
    await inSettings(
      instance,
      `document.querySelector('[data-testid="mcp-client-policy-toggle"]').click(); true`
    )
    const r3Options = (await inSettings(
      instance,
      `[...document.querySelector('[data-testid="mcp-tool-policy-select-cai_input_paste_to_active"]').options].map(o => o.value)`
    )) as string[]
    expect(r3Options).not.toContain('allow')
    expect(r3Options).not.toContain('ask_once')
    const databasePolicyCount = await inSettings(
      instance,
      'document.querySelectorAll(\'[data-testid^="mcp-tool-policy-select-cai_db_"]\').length'
    )
    expect(databasePolicyCount).toBe(3)

    await inSettings(
      instance,
      `(() => {
        const sel = document.querySelector('[data-testid="mcp-tool-policy-select-cai_flow_run"]');
        sel.value = 'deny';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`
    )
    await expect
      .poll(async () => {
        const res = await sendMcpHttp({
          port: 36579,
          headers: { Authorization: `Bearer ${plainToken}` },
          body: { jsonrpc: '2.0', id: 31, method: 'tools/list' }
        })
        const names = ((res.json.result as { tools: Array<{ name: string }> }).tools || []).map(
          (t) => t.name
        )
        return names.includes('cai_flow_run')
      })
      .toBe(false)

    // 4.8 切换到「混合处理流」设置页：创建自定义流、在线试运行、通过实时 MCP 调用并删除。
    await inSettings(
      instance,
      `[...document.querySelectorAll('.menu-label')].find(node =>
        node.textContent.trim() === '混合处理流')?.closest('.menu-item').click(); true`
    )
    await expect
      .poll(() => inSettings(instance, 'document.querySelector(".section-title")?.textContent'))
      .toBe('混合处理流')
    await expect
      .poll(() => inSettings(instance, 'document.body.innerText'))
      .toContain('脱敏并分析报错')

    await inSettings(
      instance,
      `(() => {
        document.querySelector('[data-testid="hybrid-new-btn"]').click();
        return true;
      })()`
    )
    await expect
      .poll(() =>
        inSettings(instance, 'Boolean(document.querySelector("[data-testid=hybrid-editor]"))')
      )
      .toBe(true)

    await inSettings(
      instance,
      `(() => {
        const nameInput = document.querySelector('[data-testid="hybrid-name-input"]');
        nameInput.value = 'E2E 清洗脱敏流';
        nameInput.dispatchEvent(new Event('input', { bubbles: true }));
        const descInput = document.querySelector('[data-testid="hybrid-desc-input"]');
        descInput.value = '去重并本地脱敏密钥';
        descInput.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-testid="hybrid-save-btn"]').click();
        return true;
      })()`
    )

    await expect
      .poll(() =>
        inSettings(
          instance,
          'document.querySelector("[data-testid^=hybrid-preset-card-hybrid_custom_]")?.getAttribute("data-testid") || ""'
        )
      )
      .toMatch(/^hybrid-preset-card-hybrid_custom_/)

    const customPresetCardTestId = (await inSettings(
      instance,
      'document.querySelector("[data-testid^=hybrid-preset-card-hybrid_custom_]").getAttribute("data-testid")'
    )) as string
    const customPresetId = customPresetCardTestId.replace('hybrid-preset-card-', '')

    // 在设置页直接试运行该自定义流（默认包含 lines 去重 + redact 脱敏）。
    const sampleSecret = 'sk-proj-e2e1234567890abcdefghijklmnop'
    await inSettings(
      instance,
      `(() => {
        const input = document.querySelector('[data-testid="hybrid-test-input"]');
        input.value = '  alpha  \\nalpha\\nsecret=${sampleSecret}';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-testid="hybrid-run-btn"]').click();
        return true;
      })()`
    )
    await expect
      .poll(() =>
        inSettings(
          instance,
          'document.querySelector("[data-testid=hybrid-test-output]")?.textContent || ""'
        )
      )
      .toBe('alpha\nsecret=[REDACTED_SECRET]')

    // 外部 MCP 客户端可直接通过 cai_hybrid_flow_run 调用刚保存的自定义预设。
    const mcpHybridRes = await sendMcpHttp({
      port: 36579,
      headers: { Authorization: `Bearer ${plainToken}` },
      body: {
        jsonrpc: '2.0',
        id: 35,
        method: 'tools/call',
        params: {
          name: 'cai_hybrid_flow_run',
          arguments: {
            presetId: customPresetId,
            text: `beta\nbeta\nkey=${sampleSecret}`
          }
        }
      }
    })
    const hybridStructured = (
      mcpHybridRes.json.result as {
        structuredContent?: { output?: string; redactedAny?: boolean; presetName?: string }
      }
    ).structuredContent
    expect(hybridStructured?.presetName).toBe('E2E 清洗脱敏流')
    expect(hybridStructured?.redactedAny).toBe(true)
    expect(hybridStructured?.output).toBe('beta\nkey=[REDACTED_SECRET]')

    // 删除该自定义预设并切回 MCP 服务页继续验证审批浮窗与熔断。
    await inSettings(
      instance,
      `document.querySelector('[data-testid="hybrid-delete-btn-${customPresetId}"]').click(); true`
    )
    await expect
      .poll(() =>
        inSettings(
          instance,
          `Boolean(document.querySelector('[data-testid="hybrid-preset-card-${customPresetId}"]'))`
        )
      )
      .toBe(false)

    await inSettings(
      instance,
      `[...document.querySelectorAll('.menu-label')].find(node =>
        node.textContent.trim() === 'MCP 服务')?.closest('.menu-item').click(); true`
    )
    await expect
      .poll(() => inSettings(instance, 'document.querySelector(".section-title")?.textContent'))
      .toBe('桌面 MCP 枢纽')

    // 5. 触发 R2 Ask 工具 cai_clipboard_write，验证真实桌面审批浮窗弹出并点击拒绝。
    const pendingCall = sendMcpHttp({
      port: 36579,
      headers: { Authorization: `Bearer ${plainToken}` },
      body: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'cai_clipboard_write',
          arguments: { type: 'text', text: 'blocked-by-e2e' }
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

    // 6. 开启紧急熔断后，后续调用立即返回 -32003。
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
        id: 5,
        method: 'tools/call',
        params: { name: 'cai_flow_list', arguments: {} }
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
      .toContain('cai_clipboard_write')
  } finally {
    await application?.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
