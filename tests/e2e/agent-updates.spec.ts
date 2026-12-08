import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AgentUpdatesSnapshot } from '../../src/shared/agentUpdates'
import { AGENT_QUOTA_PROVIDERS } from '../../src/shared/agentQuota'

const projectRoot = path.resolve(__dirname, '../..')

/**
 * 在真正的设置插件 WebContentsView 内读取状态或使用控件。
 * @param application 源码 Electron 测试实例。
 * @param script 在设置页执行的测试脚本。
 * @returns 脚本结果。
 */
async function inSettings(application: ElectronApplication, script: string): Promise<unknown> {
  return application.evaluate(
    /**
     * 将取值委托给设置插件的渲染进程。
     * @param electronApi 当前 Electron 模块。
     * @param source 测试脚本字符串。
     * @returns 设置脚本的结果。
     */
    ({ webContents }, source) =>
      webContents
        .getAllWebContents()
        .find((contents) => contents.getURL().startsWith('http://127.0.0.1:15177/'))
        ?.executeJavaScript(source),
    script
  )
}

test.skip(process.platform !== 'win32', 'AI 应用版本监控首版覆盖 Windows')

test('通过 Windows 设置页检查本机 AI 应用并保存后台选项' /**
 * 从正常入口访问更新页面，运行只读检查并关闭后台选项。
 * @param fixtures Playwright 测试夹具。
 * @param testInfo 本轮测试产物目录。
 * @returns 验证与应用清理后的 Promise。
 */, async ({ browserName: _ }, testInfo) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-agent-updates-e2e-'))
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
        node.textContent.trim() === 'AI 应用')?.closest('.menu-item').click(); true`
    )
    await expect
      .poll(() => inSettings(instance, 'document.querySelector(".agent-quota h2")?.textContent'), {
        timeout: 10_000
      })
      .toBe('额度查询')
    await expect
      .poll(() =>
        inSettings(instance, 'document.querySelector(".agent-toolbar button")?.innerText')
      )
      .toBe('立即检查')

    // 等待检查节奏、状态和写入结果从真实宿主 IPC 回到页面。
    await inSettings(instance, 'document.querySelector(".agent-toolbar button").click(); true')
    await expect
      .poll(() =>
        inSettings(instance, 'document.querySelector(".agent-toolbar [role=status]")?.innerText')
      )
      .toContain('上次检查')
    const snapshot = (await inSettings(
      instance,
      'window.ztools.internal.getAgentUpdates()'
    )) as AgentUpdatesSnapshot
    expect(snapshot.lastAttempt).toBeGreaterThan(0)
    expect(snapshot.checking).toBe(false)
    expect(new Set(snapshot.rows.map((row) => row.id)).size).toBe(snapshot.rows.length)
    const versionLabels = (await inSettings(
      instance,
      '[...document.querySelectorAll(".quota-card .quota-versions")].map(node => node.getAttribute("aria-label"))'
    )) as string[]
    expect(versionLabels.sort()).toEqual(
      Object.values(AGENT_QUOTA_PROVIDERS)
        .map(({ name }) => `${name} 版本`)
        .sort()
    )
    expect(
      await inSettings(instance, 'document.querySelector("#agent-updates-title") === null')
    ).toBe(true)
    if (process.env.CAI_E2E_VERIFY_LOCAL_AGENTS === '1') {
      // 本机验收校验五个真实发版渠道，常规 CI 可运行在没有安装这些应用的 Windows 上。
      for (const id of ['dsh', 'qoder', 'trae-cn', 'chatgpt', 'antigravity']) {
        const row = snapshot.rows.find((app) => app.id === id)
        expect(row?.installedVersion, id).toBeTruthy()
        expect(['current', 'update'], id).toContain(row?.status)
      }
    }
    await inSettings(
      instance,
      'document.querySelector("input[aria-labelledby=agent-auto-check]").click(); true'
    )
    await expect
      .poll(() =>
        inSettings(
          instance,
          'window.ztools.internal.getAgentUpdates().then(state => state.autoCheck)'
        )
      )
      .toBe(false)
    await expect
      .poll(() =>
        inSettings(
          instance,
          'window.ztools.internal.dbGet("agent-updates").then(state => state?.autoCheck)'
        )
      )
      .toBe(false)
    await expect
      .poll(() =>
        inSettings(
          instance,
          'document.querySelector("input[aria-labelledby=agent-auto-check]").checked'
        )
      )
      .toBe(false)

    const png = await instance.evaluate(
      /**
       * 只截取等待正文就绪后的设置插件可见区域。
       * @param electronApi 当前 Electron 模块。
       * @returns 设置截图的 Base64 内容。
       */
      async ({ webContents }) => {
        const contents = webContents
          .getAllWebContents()
          .find((entry) => entry.getURL().startsWith('http://127.0.0.1:15177/'))
        return contents ? (await contents.capturePage()).toPNG().toString('base64') : null
      }
    )
    expect(png).toBeTruthy()
    const screenshot = testInfo.outputPath('agent-updates.png')
    await fs.writeFile(screenshot, Buffer.from(png!, 'base64'))
    await testInfo.attach('AI 应用更新', { path: screenshot, contentType: 'image/png' })
    const result = testInfo.outputPath('agent-updates.json')
    await fs.writeFile(result, JSON.stringify(snapshot, null, 2))
    await testInfo.attach('更新检查结果', {
      path: result,
      contentType: 'application/json'
    })
  } finally {
    await application?.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
