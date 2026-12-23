import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { GITHUB_RELEASES_URL, isPreviewVersion } from '../../src/shared/updateSource'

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

test('公开发布入口、自动检查偏好及本地数据重启保留', /**
 * 验证公开发布的浏览器交接、默认自动检查和关闭偏好的持久化。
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
        ;(globalThis as any).__releaseLinks = []
        /**
         * 收集经过真实宿主接口的发布页地址。
         * @param url 请求打开的页面地址。
         * @returns 记录完成后结束的 Promise。
         */
        shell.openExternal = async (url: string): Promise<void> => {
          ;(globalThis as any).__releaseLinks.push(url)
        }
      }
    )
    await inSettings(app, `location.hash = '#/about'; true`)
    await expect
      .poll(
        /**
         * 等待精简后的发布入口出现。
         * @returns 设置页面当前正文。
         */
        () => inSettings(app, 'document.body.innerText')
      )
      .toContain('查看发布版本')
    const autoCheck = '.about-update input[type="checkbox"]'
    await expect
      .poll(() => inSettings(app, `document.querySelector(${JSON.stringify(autoCheck)})?.checked`))
      .toBe(true)
    expect(await inSettings(app, 'window.ztools.internal.updaterSetAutoCheck(true)')).toMatchObject(
      { success: true, enabled: true }
    )
    expect(await inSettings(app, 'window.ztools.internal.updaterStartUpdate()')).toMatchObject({
      success: false
    })
    await inSettings(
      app,
      `[...document.querySelectorAll('button')].find(item => item.textContent.trim() === '查看发布版本').click(); true`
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
            () => (globalThis as any).__releaseLinks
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
    // 用户可以关闭默认的自动检查，并切换预览更新通道偏好；重启后继续保留两项偏好。
    await inSettings(app, `document.querySelector(${JSON.stringify(autoCheck)}).click(); true`)
    await expect
      .poll(() =>
        inSettings(
          app,
          "window.ztools.internal.dbGet('settings-general').then(data => data?.autoCheckUpdate)"
        )
      )
      .toBe(false)

    const previewChannel = '#about-preview-channel'
    // 预览版默认开启预览通道，正式版默认关闭；以实际运行版本推导预期状态。
    const appVersion = await inSettings(app, 'window.ztools.internal.getAppVersion()')
    const defaultPreviewChannel = isPreviewVersion(appVersion)
    const toggledPreviewChannel = !defaultPreviewChannel
    await expect
      .poll(() =>
        inSettings(app, `document.querySelector(${JSON.stringify(previewChannel)})?.checked`)
      )
      .toBe(defaultPreviewChannel)
    await inSettings(app, `document.querySelector(${JSON.stringify(previewChannel)}).click(); true`)
    await expect
      .poll(() =>
        inSettings(
          app,
          "window.ztools.internal.dbGet('settings-general').then(data => data?.previewUpdateChannel)"
        )
      )
      .toBe(toggledPreviewChannel)
    await expect
      .poll(() =>
        inSettings(app, 'document.querySelector(\'.about-update [role="status"]\')?.textContent')
      )
      .toContain(toggledPreviewChannel ? '已切换到预览通道' : '已切换到正式通道')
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
    ).toBe(false)
    expect(
      await inSettings(
        application,
        `window.ztools.internal.dbGet('settings-general').then(data => data?.previewUpdateChannel)`
      )
    ).toBe(toggledPreviewChannel)
    await inSettings(application, `location.hash = '#/about'; true`)
    await expect
      .poll(() =>
        inSettings(application, `document.querySelector('#about-preview-channel')?.checked`)
      )
      .toBe(toggledPreviewChannel)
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
