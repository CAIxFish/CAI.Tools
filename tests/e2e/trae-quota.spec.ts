import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TRAE_QUOTA_PAGE, TRAE_QUOTA_PARTITION } from '../../src/shared/traeQuota'

const projectRoot = path.resolve(__dirname, '../..')
const endpoint = 'https://api.trae.cn/trae/api/v2/pay/user_current_entitlement_list'

/**
 * 在源码设置插件的真实视图中执行测试操作。
 * @param app 隔离的 Electron 测试实例。
 * @param script 要在设置视图中执行的 JavaScript。
 * @returns 设置视图的求值结果。
 */
function inSettings(app: ElectronApplication, script: string): Promise<unknown> {
  return app.evaluate(
    ({ webContents }, source) =>
      webContents
        .getAllWebContents()
        .find((view) => view.getURL().startsWith('http://127.0.0.1:15177/'))
        ?.executeJavaScript(source),
    script
  )
}

/**
 * 在独立 Chromium 会话的官网窗口中执行测试操作。
 * @param app 隔离的 Electron 测试实例。
 * @param script 要在官网窗口中执行的 JavaScript。
 * @returns 官网页面的求值结果。
 */
function inTraeWindow(app: ElectronApplication, script: string): Promise<unknown> {
  return app.evaluate(
    ({ BrowserWindow }, { page, source }) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === page)
        ?.webContents.executeJavaScript(source),
    { page: TRAE_QUOTA_PAGE, source: script }
  )
}

/**
 * 只替换专用浏览器会话的 HTTPS 响应，模拟官网登录和真实跨域请求流程。
 * @param app 隔离的 Electron 测试实例。
 * @returns 测试响应注册完成后的 Promise。
 */
async function installTraeWebsiteFixture(app: ElectronApplication): Promise<void> {
  await app.evaluate(
    ({ session }, { partition, page, endpoint }) => {
      let requests = 0
      session.fromPartition(partition).protocol.handle('https', (request) => {
        const headers = {
          'access-control-allow-origin': new URL(page).origin,
          'access-control-allow-methods': 'POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'cache-control': 'no-store'
        }
        if (request.url === endpoint && request.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers })
        }
        if (request.url === endpoint && request.method === 'POST') {
          requests += 1
          return Response.json(
            {
              code: 0,
              usage_summary: { total_amount: 650.5, consumed_amount: requests === 1 ? 50.25 : 90 },
              user_entitlement_pack_list: [
                {
                  display_desc: '签到奖励',
                  entitlement_base_info: { quota: { credits_limit: 150 } },
                  usage: { credits_amount: 25.25 },
                  expire_time: Math.floor(Date.now() / 1000) + 86_400
                }
              ]
            },
            { headers }
          )
        }
        if (request.url.split('#')[0] === page.split('#')[0]) {
          return new Response(
            `<!doctype html><meta charset="utf-8"><button id="sign-in">模拟登录</button>
            <script>
            const readUsage = () => fetch(${JSON.stringify(endpoint)}, {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: '{"require_usage":true}'
            }).then(response => response.json());
            document.getElementById('sign-in').onclick = () => {
              localStorage.setItem('signed-in', 'yes');
              void readUsage();
            };
            if (localStorage.getItem('signed-in')) void readUsage();
            </script>`,
            { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }
          )
        }
        return new Response(null, { status: 404 })
      })
    },
    { partition: TRAE_QUOTA_PARTITION, page: TRAE_QUOTA_PAGE, endpoint }
  )
}

test('查额度从官网浏览器窗口获取积分，支持刷新和断开连接', async ({ browserName: _ }, info) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-trae-quota-'))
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
    await installTraeWebsiteFixture(instance)

    // 通过启动器使用正式指令，覆盖插件清单和设置路由。
    const main = await instance.firstWindow()
    const search = main.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('查额度')
    await main.locator('.app-item, .list-item').filter({ hasText: '查额度' }).first().click()
    await expect
      .poll(() => inSettings(instance, 'document.body.innerText'))
      .toContain('登录 TRAE CN')
    await expect
      .poll(() => inSettings(instance, 'document.querySelector(".quota-actions button")?.disabled'))
      .toBe(false)
    // 使用隔离官网页面模拟登录，再验证宿主监听到实际用量响应。
    await inSettings(instance, 'document.querySelector(".quota-actions button").click(); true')
    await expect
      .poll(
        () =>
          instance.evaluate(({ BrowserWindow }) =>
            BrowserWindow.getAllWindows().map((window) => ({
              title: window.getTitle(),
              url: window.webContents.getURL(),
              hasParent: window.getParentWindow() !== null,
              attached: window.webContents.debugger.isAttached()
            }))
          ),
        { timeout: 10_000 }
      )
      .toContainEqual(expect.objectContaining({ url: TRAE_QUOTA_PAGE, hasParent: true }))
    await expect
      .poll(() => inTraeWindow(instance, 'document.getElementById("sign-in")?.textContent'))
      .toBe('模拟登录')
    await inTraeWindow(instance, 'document.getElementById("sign-in").click(); true')
    await expect
      .poll(() => inSettings(instance, 'document.querySelector(".quota-balance")?.innerText'), {
        timeout: 15_000
      })
      .toContain('600.25')
    await expect.poll(() => inSettings(instance, 'document.body.innerText')).toContain('签到奖励')
    // 等积分区完成绘制，再直接截取设置插件的可见区域。
    await inSettings(
      instance,
      'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
    )
    const panel = await instance.evaluate(async ({ webContents }) => {
      const view = webContents
        .getAllWebContents()
        .find((candidate) => candidate.getURL().startsWith('http://127.0.0.1:15177/'))
      return view ? (await view.capturePage()).toPNG().toString('base64') : null
    })
    expect(panel).toBeTruthy()
    const screenshot = info.outputPath('trae-quota.png')
    await fs.writeFile(screenshot, Buffer.from(panel!, 'base64'))
    await info.attach('TRAE 积分查询', { path: screenshot, contentType: 'image/png' })

    await inSettings(instance, 'document.querySelector(".quota-actions button").click(); true')
    await expect
      .poll(() => inSettings(instance, 'document.querySelector(".quota-balance")?.innerText'))
      .toContain('560.5')

    await inSettings(instance, 'document.querySelector(".quota-disconnect").click(); true')
    await expect
      .poll(() => inSettings(instance, 'document.body.innerText'))
      .toContain('登录 TRAE CN')
    expect(await inSettings(instance, 'Boolean(document.querySelector(".quota-balance"))')).toBe(
      false
    )
    await inSettings(instance, 'document.querySelector(".quota-actions button").click(); true')
    await expect
      .poll(() => inTraeWindow(instance, 'document.getElementById("sign-in")?.textContent'))
      .toBe('模拟登录')
    expect(await inTraeWindow(instance, 'localStorage.getItem("signed-in")')).toBeNull()
  } finally {
    await app?.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
