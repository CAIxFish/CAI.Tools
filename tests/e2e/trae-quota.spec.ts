import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const projectRoot = path.resolve(__dirname, '../..')

/**
 * 在源码设置插件的真实视图中执行测试操作。
 * @param app 隔离的 Electron 测试实例。
 * @param script 要在设置视图中执行的 JavaScript。
 * @returns 设置视图的求值结果。
 */
function inSettings(app: ElectronApplication, script: string): Promise<unknown> {
  return app.evaluate(
    /** 在内置设置视图中执行测试指令。
     * @param electronApi Electron 主进程模块。
     * @param source 测试脚本。
     * @returns 设置视图的求值结果。
     */
    ({ webContents }, source) =>
      webContents
        .getAllWebContents()
        .find((view) => view.getURL().startsWith('http://127.0.0.1:15177/'))
        ?.executeJavaScript(source),
    script
  )
}

/**
 * 从启动器验证合并页、系统浏览器交接和余额回传。
 * @param fixtures Playwright 测试夹具。
 * @param info 当前测试的结果目录。
 * @returns 验证及清理后的 Promise。
 */
async function verifyBrowserQuota(
  { browserName: _ }: { browserName: string },
  info: import('@playwright/test').TestInfo
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-agent-quota-'))
  let app: ElectronApplication | undefined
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
    app = instance
    const fixture = await instance.evaluateHandle(
      /** 替换外部浏览器和厂商请求，保留 IPC、回环监听器与余额解析。
       * @param electronApi Electron 主进程模块。
       * @returns 可供测试回读的模拟浏览器状态。
       */
      ({ shell }) => {
        const browser = { authorization: '', qoderAuthorization: '', requests: 0, qoderRequests: 0 }
        const ordinaryFetch = globalThis.fetch
        shell.openExternal = async (authorization) => {
          if (authorization.startsWith('https://qoder.com/')) {
            browser.qoderAuthorization = authorization
          } else {
            browser.authorization = authorization
          }
        }
        globalThis.fetch = async (input, options) => {
          const address =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (address.startsWith('https://openapi.qoder.sh/api/v1/deviceToken/poll?')) {
            return Response.json({
              token: 'dt-e2e-qoder-token',
              refresh_token: 'drt-e2e-qoder-refresh',
              expires_in: 3600
            })
          }
          switch (address) {
            case 'https://openapi.qoder.sh/api/v2/quota/usage':
              browser.qoderRequests++
              return Response.json({
                expiresAt: Date.now() + 86_400_000,
                userQuota: {
                  total: 2000,
                  used: browser.qoderRequests === 1 ? 120.5 : 220.5,
                  remaining: browser.qoderRequests === 1 ? 1879.5 : 1779.5
                },
                addOnQuota: { total: 300, used: 0, remaining: 300 }
              })
            case 'https://api.trae.cn/trae/api/v3/oauth/ExchangeToken':
              return Response.json({ Result: { Token: 'fixture-read-only-token' } })
            case 'https://api.trae.cn/trae/api/v2/pay/web_user_ent_usage':
              browser.requests++
              return Response.json({
                code: 0,
                usage_summary: {
                  total_amount: 650.5,
                  consumed_amount: browser.requests === 1 ? 50.25 : 90
                },
                user_entitlement_pack_list: [
                  {
                    display_desc: '签到奖励',
                    entitlement_base_info: { quota: { credits_limit: 150 } },
                    usage: { credits_amount: 25.25 },
                    expire_time: Math.floor(Date.now() / 1000) + 86400
                  }
                ]
              })
            default:
              return ordinaryFetch(input, options)
          }
        }
        return browser
      }
    )

    const main = await instance.firstWindow()
    const search = main.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('查额度')
    await main.locator('.app-item, .list-item').filter({ hasText: '查额度' }).first().click()
    await expect
      .poll(() => inSettings(instance, 'document.querySelectorAll(".quota-card").length'))
      .toBe(5)
    expect(await inSettings(instance, 'location.hash.split("?")[0]')).toBe('#/agentUpdates')
    expect(
      await inSettings(instance, 'document.querySelector("[data-provider=codex] h3")?.textContent')
    ).toBe('Codex')
    expect(
      await inSettings(
        instance,
        'document.querySelector("[data-provider=antigravity] h3")?.textContent'
      )
    ).toBe('Antigravity')
    expect(
      await inSettings(instance, 'document.querySelector("[data-provider=copilot]")')
    ).toBeNull()

    const windowCount = await instance.evaluate(
      ({ BrowserWindow }) => BrowserWindow.getAllWindows().length
    )
    const card = 'document.querySelector("[data-provider=trae-cn]")'
    await inSettings(instance, `${card}.querySelectorAll("button")[1].click(); true`)
    await expect
      .poll(() => fixture.evaluate((value) => value.authorization))
      .toMatch(/^https:\/\/www\.trae\.cn\/authorization\?/)
    expect(
      await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    ).toBe(windowCount)

    // 模拟默认浏览器携带授权码回访本机，同步验证不会产生 Electron 登录窗。
    const status = await fixture.evaluate(
      /** 回调真实回环监听器并提供模拟授权码。
       * @param value 本次浏览器交接状态。
       * @returns 回调响应码。
       */
      async (value) => {
        const authorization = new URL(value.authorization)
        const callback = new URL(authorization.searchParams.get('auth_callback_url')!)
        callback.searchParams.set('loginTraceID', authorization.searchParams.get('login_trace_id')!)
        callback.searchParams.set('authCodeInfo', JSON.stringify({ AuthCode: 'fixture-code' }))
        return (await fetch(callback)).status
      }
    )
    expect(status).toBe(200)
    await expect
      .poll(() =>
        inSettings(instance, `${card}.querySelector(".quota-metric strong")?.textContent`)
      )
      .toContain('600.25')
    expect(await inSettings(instance, `${card}.innerText`)).toContain('签到奖励')

    // 正文稳定后仅截取设置插件的可见区域。
    const png = await instance.evaluate(async ({ webContents }) => {
      const view = webContents
        .getAllWebContents()
        .find((candidate) => candidate.getURL().startsWith('http://127.0.0.1:15177/'))
      return view ? (await view.capturePage()).toPNG().toString('base64') : null
    })
    expect(png).toBeTruthy()
    const screenshot = info.outputPath('agent-quota.png')
    await fs.writeFile(screenshot, Buffer.from(png!, 'base64'))
    await info.attach('AI 应用额度', { path: screenshot, contentType: 'image/png' })

    await inSettings(instance, `${card}.querySelector("button").click(); true`)
    await expect
      .poll(() =>
        inSettings(instance, `${card}.querySelector(".quota-metric strong")?.textContent`)
      )
      .toContain('560.5')
    await inSettings(
      instance,
      `[...${card}.querySelectorAll("button")].find(button => button.textContent.trim() === "清除授权").click(); true`
    )
    await expect
      .poll(() => inSettings(instance, `Boolean(${card}.querySelector(".quota-metric strong"))`))
      .toBe(false)

    // 同步验证 Qoder 国际版无需本机 CLI，直接通过系统浏览器设备授权读取并清除额度。
    const qoderCard = 'document.querySelector("[data-provider=qoder]")'
    await inSettings(instance, `${qoderCard}.querySelectorAll("button")[1].click(); true`)
    await expect
      .poll(() => fixture.evaluate((value) => value.qoderAuthorization))
      .toMatch(/^https:\/\/qoder\.com\/device\/selectAccounts\?/)
    expect(
      await instance.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    ).toBe(windowCount)
    await expect
      .poll(() =>
        inSettings(instance, `${qoderCard}.querySelector(".quota-metric strong")?.textContent`)
      )
      .toContain('1879.5')
    expect(await inSettings(instance, `${qoderCard}.innerText`)).toContain('加购积分')

    await inSettings(instance, `${qoderCard}.querySelector("button").click(); true`)
    await expect
      .poll(() =>
        inSettings(instance, `${qoderCard}.querySelector(".quota-metric strong")?.textContent`)
      )
      .toContain('1779.5')
    await inSettings(
      instance,
      `[...${qoderCard}.querySelectorAll("button")].find(button => button.textContent.trim() === "清除授权").click(); true`
    )
    await expect
      .poll(() =>
        inSettings(instance, `Boolean(${qoderCard}.querySelector(".quota-metric strong"))`)
      )
      .toBe(false)
  } finally {
    await app?.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

test('查额度显示四家额度并通过系统浏览器回调读取 TRAE 积分', verifyBrowserQuota)
