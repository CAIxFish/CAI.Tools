import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { GITHUB_RELEASES_URL, PRIVATE_RELEASE_UPDATE_MESSAGE } from '../../src/shared/updateSource'

const projectRoot = path.resolve(__dirname, '../..')

/**
 * 在设置插件的实际 WebContentsView 内执行受控脚本。
 * @param application 使用隔离目录的源码 Electron。
 * @param script 测试脚本。
 * @returns 插件脚本执行结果。
 */
async function inSettings(application: ElectronApplication, script: string): Promise<any> {
  return application.evaluate(async ({ webContents }, source) => {
    const view = webContents
      .getAllWebContents()
      .find((item) => item.getURL().includes('127.0.0.1:15177'))
    return view ? view.executeJavaScript(source) : null
  }, script)
}

/**
 * 打开源码应用和设置页，所有业务数据写入当前用例目录。
 * @param root 当前用例的临时根目录。
 * @returns 已就绪的 Electron 实例。
 */
async function launchSettings(root: string): Promise<ElectronApplication> {
  const application = await electron.launch({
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
  const main = await application.firstWindow()
  await expect(main.locator('.search-input')).toBeVisible()
  await main.locator('.search-input').fill('通用设置')
  await main.locator('.app-item, .list-item').filter({ hasText: '通用设置' }).first().click()
  await expect
    .poll(() => inSettings(application, 'document.body.innerText'))
    .toContain('开机自动启动')
  return application
}

test('私有发布入口、更新限制及设置与插件目录重启保留', /**
 * 验证私有发布的浏览器交接、更新限制及重启后的隔离数据保留。
 * @param fixtures Playwright 测试夹具。
 * @returns 验证与资源清理完成的 Promise。
 */ async ({ browserName: _ }) => {
  // 本用例串行启动两次 Electron；为启动和持久化验收保留完整时限。
  test.setTimeout(240_000)
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-auto-update-e2e-'))
  await fs.mkdir(path.join(root, 'legacy'))
  await fs.writeFile(path.join(root, 'legacy/sentinel'), 'untouched')
  let application: ElectronApplication | undefined
  try {
    application = await launchSettings(root)
    const app = application
    // 只拦截操作系统浏览器交接，真实设置页、权限检查和更新 IPC 保持原样。
    await app.evaluate(
      /**
       * 记录系统浏览器交接，避免测试打开真实外链。
       * @param electronApi 隔离进程的 Electron 模块。
       * @returns 无返回值。
       */
      ({ shell }) => {
        ;(globalThis as any).__privateReleaseLinks = []
        /**
         * 收集经过真实宿主接口的发布页地址。
         * @param url 请求打开的页面地址。
         * @returns 记录完成后结束的 Promise。
         */
        shell.openExternal = async (url: string): Promise<void> => {
          ;(globalThis as any).__privateReleaseLinks.push(url)
        }
      }
    )
    await inSettings(
      app,
      `window.ztools.internal.dbPut('settings-general', { autoCheckUpdate: true })`
    )
    await inSettings(app, `location.hash = '#/about'; true`)
    await expect
      .poll(
        /**
         * 等待私有分发说明与发布入口正文出现。
         * @returns 设置页面当前正文。
         */
        () => inSettings(app, 'document.body.innerText')
      )
      .toContain('查看 CAI 发布版本')
    expect(await inSettings(app, 'document.body.innerText')).toContain(
      PRIVATE_RELEASE_UPDATE_MESSAGE
    )
    expect(
      await inSettings(
        app,
        `document.querySelector('.upstream-notice input[type="checkbox"]') === null`
      )
    ).toBe(true)
    expect(await inSettings(app, 'window.ztools.internal.updaterCheckUpdate()')).toMatchObject({
      success: false,
      status: 'manual-download-required',
      releaseUrl: GITHUB_RELEASES_URL
    })
    expect(await inSettings(app, 'window.ztools.internal.updaterSetAutoCheck(true)')).toMatchObject(
      { success: true, enabled: false }
    )
    expect(await inSettings(app, 'window.ztools.internal.updaterStartUpdate()')).toMatchObject({
      success: false
    })
    await inSettings(
      app,
      `[...document.querySelectorAll('button')].find(item => item.textContent.includes('查看 CAI 发布版本'))?.click(); true`
    )
    await expect
      .poll(
        /**
         * 回读真实浏览器交接请求。
         * @returns 隔离进程中记录的外链地址。
         */
        () =>
          app.evaluate(
            /**
             * 返回隔离进程捕获的发布页地址。
             * @returns 已记录的地址列表。
             */
            () => (globalThis as any).__privateReleaseLinks
          )
      )
      .toEqual([GITHUB_RELEASES_URL])
    expect(
      app.windows().some(
        /**
         * 识别旧的应用内更新窗口。
         * @param win 当前隔离应用窗口。
         * @returns 是否为更新窗口。
         */
        (win) => win.url().includes('updater.html')
      )
    ).toBe(false)
    // 历史自动更新偏好仍保存在原数据中，私有策略不会因此开启后台更新。
    const pluginsBefore = await inSettings(app, 'window.ztools.internal.getAllPlugins()')
    await inSettings(
      app,
      `window.ztools.db.put({ _id: 'update-retention-sentinel', data: { value: 'preserved' } })`
    )
    const pluginDirectory = path.join(root, 'data/plugins/update-retention-fixture')
    await fs.mkdir(pluginDirectory, { recursive: true })
    await fs.writeFile(path.join(pluginDirectory, 'sentinel'), 'plugin files preserved')
    await app.close()
    application = undefined

    application = await launchSettings(root)
    expect(
      await inSettings(
        application,
        `window.ztools.internal.dbGet('settings-general').then(data => data?.autoCheckUpdate)`
      )
    ).toBe(true)
    expect(
      await inSettings(application, `window.ztools.db.get('update-retention-sentinel')`)
    ).toMatchObject({ data: { value: 'preserved' } })
    expect(await inSettings(application, 'window.ztools.internal.getAllPlugins()')).toEqual(
      pluginsBefore
    )
    expect(await fs.readFile(path.join(pluginDirectory, 'sentinel'), 'utf8')).toBe(
      'plugin files preserved'
    )
    expect(await fs.readdir(path.join(root, 'legacy'))).toEqual(['sentinel'])
  } finally {
    await application?.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
