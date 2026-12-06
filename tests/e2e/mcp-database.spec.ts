import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type { DbSettingsSourceInput } from '../../src/shared/mcp/mcpDbSettingsTypes'
import type { McpClientSecretResult } from '../../src/shared/mcp/mcpTypes'

const projectRoot = path.resolve(__dirname, '../..')
const settingUrl = 'http://127.0.0.1:15177/'
const tableName = 'cai_mcp_m3_probe'

interface Fixture extends DbSettingsSourceInput {
  caFile?: string
}

/**
 * 在独立设置插件或审批窗口中执行测试交互。
 * @param application 源码 Electron 应用。
 * @param target 目标 WebContents。
 * @param source 测试脚本。
 * @returns 浏览器脚本的结果。
 */
async function inside<T>(
  application: ElectronApplication,
  target: 'settings' | 'approval',
  source: string
): Promise<T> {
  return application.evaluate(
    ({ webContents }, input) =>
      webContents
        .getAllWebContents()
        .find((page) =>
          input.target === 'settings'
            ? page.getURL().startsWith(input.settingUrl)
            : page.getURL().startsWith('data:text/html') && page.getURL().includes('mcp-approval')
        )
        ?.executeJavaScript(input.source),
    { target, source, settingUrl }
  )
}

/**
 * 为测试宿主分配本机临时端口。
 * @returns 尚未占用的回环端口。
 */
async function findPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  )
  if (!address || typeof address === 'string') throw new Error('未能分配测试端口')
  return address.port
}

/**
 * 从测试专用变量读取隔离数据库配置。
 * @returns 已配置的测试库列表。
 */
function configuredFixtures(): Fixture[] {
  return [process.env.CAI_DB_E2E_MYSQL, process.env.CAI_DB_E2E_MSSQL]
    .filter((value): value is string => Boolean(value))
    .map((value) => JSON.parse(value) as Fixture)
}

/**
 * 启动仅在本机测试中使用的 AI 接口，记录实际收取的请求正文。
 * @returns 模拟供应商地址、捕获的调用以及关闭入口。
 */
async function startAiFixture() {
  const requests: string[] = []
  const server = createHttpServer((request, response) => {
    const parts: Buffer[] = []
    request.on('data', (part: Buffer) => parts.push(part))
    request.on('end', () => {
      requests.push(Buffer.concat(parts).toString('utf8'))
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          id: 'synthetic',
          object: 'chat.completion',
          created: 1,
          model: 'field-review-fixture',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  suggestions: [
                    {
                      tableName: `dbo.${tableName}`,
                      columnName: 'id',
                      action: 'allow',
                      reason: '业务记录编号'
                    },
                    {
                      tableName: `dbo.${tableName}`,
                      columnName: 'amount',
                      action: 'allow',
                      reason: '未选择的字段'
                    },
                    {
                      tableName: `dbo.${tableName}`,
                      columnName: 'invented',
                      action: 'allow',
                      reason: '不存在的字段'
                    }
                  ]
                })
              }
            }
          ]
        })
      )
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('未能启动 AI 测试接口')
  return { port: address.port, requests, close: () => server.close() }
}

/**
 * 触发原生输入事件，兼容设置插件的 Vue 表单。
 * @param selector 控件选择器。
 * @param value 表单字段值。
 * @returns 在设置页执行的脚本。
 */
function fill(selector: string, value: string): string {
  return `(() => {
    const control = document.querySelector(${JSON.stringify(selector)})
    if (!control) throw new Error('测试控件不可用')
    control.value = ${JSON.stringify(value)}
    control.dispatchEvent(new Event('input', { bubbles: true }))
    control.dispatchEvent(new Event('change', { bubbles: true }))
  })()`
}

/**
 * 读取 Playwright 测试标识的选择器。
 * @param id 页面测试标识。
 * @returns 选择器。
 */
function testId(id: string): string {
  return `[data-testid="${id}"]`
}

test('数据库设置配置、最小权限、脱敏试运行与真实 MCP 审批', async ({}, testInfo) => {
  const fixtures = configuredFixtures()
  test.skip(!fixtures.length, '由 CAI_DB_E2E_MYSQL / CAI_DB_E2E_MSSQL 提供隔离真库')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-mcp-database-e2e-'))
  let application: ElectronApplication | undefined
  let aiFixture: Awaited<ReturnType<typeof startAiFixture>> | undefined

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
        ZTOOLS_SETTING_DEV_SERVER_URL: settingUrl.slice(0, -1)
      }
    })
    application = instance
    const settings = <T>(source: string) => inside<T>(instance, 'settings', source)
    /**
     * 读取设置页当前可见文本。
     * @returns 页面正文。
     */
    const body = () => settings<string>('document.body.innerText')
    /**
     * 等待控件渲染后点击。
     * @param selector 设置页选择器。
     * @returns 点击操作。
     */
    const click = async (selector: string) => {
      await expect
        .poll(() =>
          settings<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)
        )
        .toBe(true)
      await settings(`document.querySelector(${JSON.stringify(selector)}).click()`)
    }
    const main = await instance.firstWindow()
    const search = main.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('通用设置')
    await main.locator('.app-item, .list-item').filter({ hasText: '通用设置' }).first().click()
    await expect.poll(body).toContain('开机自动启动')
    await settings(
      `[...document.querySelectorAll('.menu-label')].find(node => node.textContent.trim() === 'MCP 服务')?.closest('.menu-item').click()`
    )
    await expect.poll(body).toContain('桌面 MCP 枢纽')

    const port = await findPort()
    expect(
      await settings(`window.ztools.internal.mcpServerSaveConfig({ enabled: true, port: ${port} })`)
    ).toMatchObject({ success: true })
    await expect
      .poll(() => settings('window.ztools.internal.mcpServerStatus()'))
      .toMatchObject({ running: true })
    const issued = await settings<{ success: true; data: McpClientSecretResult }>(
      'window.ztools.internal.mcpClientCreate({displayName:"数据库测试客户端", preset:"developer"})'
    )
    expect(issued.success).toBe(true)
    const { client, plainToken } = issued.data
    expect(
      await settings(
        `window.ztools.internal.mcpClientUpdate(${JSON.stringify(client.clientId)}, {toolPolicies:{ cai_db_list_sources:"allow", cai_db_describe_schema:"allow", cai_db_query:"ask" }})`
      )
    ).toMatchObject({ success: true })
    /**
     * 通过独立 Bearer 客户端调用实际回环服务。
     * @param method JSON-RPC 方法。
     * @param params 工具调用参数。
     * @returns MCP 结果。
     */
    const rpc = async (method: string, params?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${plainToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 70, method, params })
      })
      const payload = await response.json()
      return payload.result
    }
    expect(
      (await rpc('tools/list')).tools.filter((tool: { name: string }) =>
        tool.name.startsWith('cai_db_')
      )
    ).toEqual([])
    await click(testId('mcp-database-tab'))

    for (const fixture of fixtures) {
      const ca = fixture.caFile ? await fs.readFile(fixture.caFile, 'utf8') : ''
      await click(testId('db-source-add'))
      for (const [field, value] of Object.entries({
        engine: fixture.engine,
        name: fixture.displayName,
        host: fixture.host,
        port: String(fixture.port),
        database: fixture.database,
        username: fixture.username,
        password: fixture.password ?? '',
        ca
      })) {
        await settings(fill(testId(`db-source-${field}`), value))
      }
      const tls = testId('db-source-tls')
      if (
        (await settings(`document.querySelector(${JSON.stringify(tls)}).checked`)) !==
        fixture.tlsEnabled
      )
        await click(tls)
      await click(testId('db-test-connection'))
      await expect.poll(body).toContain('连接测试通过')
      await settings(fill(testId('db-source-password'), fixture.password ?? ''))
      await click(testId('db-source-save'))

      const getSource = `window.ztools.internal.mcpDb.list().then(r => r.success && r.data.sources.find(s => s.displayName === ${JSON.stringify(fixture.displayName)}))`
      await expect
        .poll(() => settings(getSource))
        .toMatchObject({ credentialStatus: 'ok', displayName: fixture.displayName })
      const saved = await settings<{ datasourceId: string }>(getSource)
      expect(JSON.stringify(saved)).not.toContain(fixture.password)
      const sourceName = fixture.engine === 'mssql' ? `dbo.${tableName}` : tableName
      await settings(fill(testId('db-table-name'), sourceName))
      if (fixture.engine === 'mssql') {
        await click(testId('db-ddl-open'))
        await settings(
          fill(
            testId('db-ddl-input'),
            `CREATE TABLE ${sourceName} (id BIGINT, amount DECIMAL(24,4), private_marker VARCHAR(50));`
          )
        )
        await click(testId('db-ddl-parse'))
      } else {
        await click(testId('db-refresh-structure'))
      }
      const table = `${testId('db-table-row')}[data-table-name="${tableName}"]`
      const fields = (column: string) =>
        `${table} ${testId('db-field-row')}[data-column-name="${column}"] ${testId('db-field-action')}`
      await click(`${table} ${testId('db-table-enabled')}`)
      if (fixture.engine === 'mysql') await settings(fill(fields('id'), 'allow'))
      await settings(fill(fields('amount'), 'mask_full'))
      expect(
        await settings(`Boolean(document.querySelector('[data-column-name="private_marker"]'))`)
      ).toBe(false)
      await click(testId('db-rules-save'))
      await click(testId('db-rules-confirm'))
      await expect
        .poll(() => settings(getSource))
        .toMatchObject({ tables: [{ tableName, enabled: true }] })

      if (fixture.engine === 'mssql') {
        aiFixture = await startAiFixture()
        const model = {
          name: '隔离 AI 测试端点',
          apiUrl: `http://127.0.0.1:${aiFixture.port}/v1`,
          apiKey: 'synthetic-ai-fixture-key',
          selectedModels: [{ modelId: 'field-review-fixture' }]
        }
        expect(
          await settings(`window.ztools.internal.aiProviders.add(${JSON.stringify(model)})`)
        ).toMatchObject({ success: true })
        await click(testId('db-ai-open'))
        const modelSelector = testId('db-ai-model')
        await expect
          .poll(() => settings(`document.querySelector('${modelSelector}')?.options.length`))
          .toBe(2)
        const modelRef = await settings<string>(
          `document.querySelector('${modelSelector}').options[1].value`
        )
        await settings(fill(modelSelector, modelRef))
        await click(`${testId('db-ai-advisor')} .field-list input[type="checkbox"]`)
        await click(testId('db-ai-preview'))
        await expect.poll(body).toContain(`127.0.0.1:${aiFixture.port}`)
        expect(aiFixture.requests).toHaveLength(0)
        await click(testId('db-ai-send'))
        await expect.poll(body).toContain('业务记录编号')
        expect(aiFixture.requests).toHaveLength(1)
        expect(aiFixture.requests[0]).toContain(tableName)
        expect(aiFixture.requests[0]).not.toContain(fixture.password)
        expect(aiFixture.requests[0]).not.toContain('9007199254740993')
        expect(aiFixture.requests[0]).not.toContain('private_marker')
        expect(aiFixture.requests[0]).not.toContain('CREATE TABLE')
        await click(testId('db-ai-apply'))
        await click(testId('db-rules-save'))
        await click(testId('db-rules-confirm'))
        await expect
          .poll(() => settings(getSource))
          .toMatchObject({
            tables: [
              {
                fields: [
                  { columnName: 'id', reviewStatus: 'confirmed', action: 'allow' },
                  { columnName: 'amount', reviewStatus: 'confirmed', action: 'mask_full' }
                ]
              }
            ]
          })
      }

      const query =
        fixture.engine === 'mysql'
          ? `SELECT amount FROM ${sourceName} WHERE id > ?`
          : `SELECT amount FROM ${sourceName} WHERE id > @minimum`
      const syntheticParameter = 1909298123
      const params =
        fixture.engine === 'mysql' ? [syntheticParameter] : { minimum: syntheticParameter }
      await settings(fill(testId('db-trial-sql'), query))
      await settings(fill(testId('db-trial-params'), JSON.stringify(params)))
      await click(testId('db-trial-run'))
      await expect
        .poll(() => settings(`document.querySelector('${testId('db-trial-result')}')?.textContent`))
        .toContain('******')

      const grant = `${testId('db-client-row')}[data-client-id="${client.clientId}"] ${testId('db-grant-review')}`
      await click(grant)
      await click(testId('db-grant-confirm'))
      await expect
        .poll(() => settings(getSource))
        .toMatchObject({ authorizedClientIds: [client.clientId] })
      const describe = await rpc('tools/call', {
        name: 'cai_db_describe_schema',
        arguments: { datasourceId: saved.datasourceId }
      })
      expect(
        describe.structuredContent.tables[0].fields.map(
          (field: { columnName: string }) => field.columnName
        )
      ).toEqual(['id', 'amount'])
      const request = {
        name: 'cai_db_query',
        arguments: { datasourceId: saved.datasourceId, sql: query, params }
      }
      const denied = await rpc('tools/call', {
        ...request,
        arguments: { ...request.arguments, sql: `SELECT * FROM ${sourceName}` }
      })
      expect(denied.isError).toBe(true)
      const outstanding = rpc('tools/call', request)
      await expect
        .poll(() =>
          inside<string>(instance, 'approval', 'document.querySelector("#toolName")?.textContent')
        )
        .toContain('cai_db_query')
      const preview = await inside<string>(
        instance,
        'approval',
        'document.querySelector("#argsPreview").textContent'
      )
      expect(preview).toContain(tableName)
      expect(preview).not.toContain(query)
      expect(preview).not.toContain(String(syntheticParameter))
      await inside(instance, 'approval', 'document.querySelector("#btnOnce").click()')
      const response = await outstanding
      expect(response.structuredContent).toMatchObject({
        rows: [['******']],
        maskedColumnIndexes: [0],
        rowCount: 1
      })
      const audit = await settings<unknown>('window.ztools.internal.mcpAuditList({limit:20})')
      expect(JSON.stringify(audit)).not.toContain(String(syntheticParameter))

      if (fixture.engine === 'mysql') {
        await click(testId('db-rotate-open'))
        await settings(fill(testId('db-rotate-password'), 'synthetic-invalid-password'))
        await click(testId('db-rotate-confirm'))
        await expect.poll(body).toContain('数据库账号或密码验证失败')
        await settings(fill(testId('db-rotate-password'), fixture.password ?? ''))
        await click(testId('db-rotate-confirm'))
        await expect.poll(body).toContain('密码已更新')
        await click(
          `${testId('db-client-row')}[data-client-id="${client.clientId}"] ${testId('db-grant-revoke')}`
        )
        await expect.poll(() => settings(getSource)).toMatchObject({ authorizedClientIds: [] })
        expect((await rpc('tools/call', request)).isError).toBe(true)
      }
    }

    // 列表和试运行正文已稳定，直接捕获设置插件 WebContentsView。
    const png = await instance.evaluate(async ({ webContents }, url) => {
      const page = webContents
        .getAllWebContents()
        .find((contents) => contents.getURL().startsWith(url))
      return page ? (await page.capturePage()).toPNG().toString('base64') : ''
    }, settingUrl)
    if (png)
      await fs.writeFile(
        testInfo.outputPath('mcp-database-settings.png'),
        Buffer.from(png, 'base64')
      )
  } finally {
    await application?.close()
    aiFixture?.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
