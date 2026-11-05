import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const settingUrl = 'http://127.0.0.1:15177'

/**
 * 用隔离数据目录启动源码 Electron。
 * @param dataRoot 当前测试的临时目录。
 * @returns 已启动的隔离应用。
 */
async function launch(dataRoot: string): Promise<ElectronApplication> {
  const legacy = path.join(dataRoot, 'legacy')
  await fs.mkdir(legacy, { recursive: true })
  return electron.launch({
    executablePath: process.env.ZTOOLS_E2E_ELECTRON_EXECUTABLE,
    args: [root],
    cwd: root,
    env: {
      ...(process.env as Record<string, string>),
      ZTOOLS_E2E: '1',
      ZTOOLS_E2E_DESKTOP_PET: '1',
      ZTOOLS_DATA_ROOT: dataRoot,
      ZTOOLS_LEGACY_USER_DATA_PATH: legacy,
      ZTOOLS_SETTING_DEV_SERVER_URL: settingUrl
    }
  })
}

/**
 * 在设置插件 WebContentsView 中执行脚本，加载期间返回 null。
 * @param app 隔离应用。
 * @param source 待执行脚本。
 * @returns 执行结果或加载标记。
 */
async function inSetting(app: ElectronApplication, source: string): Promise<any> {
  return app.evaluate(
    async ({ webContents }, input) => {
      for (const view of webContents.getAllWebContents()) {
        if (view.isDestroyed() || view.isLoading()) continue
        if (!view.getURL().startsWith(input.settingUrl)) continue
        return view.executeJavaScript(input.source)
      }
      return null
    },
    { source, settingUrl }
  )
}

/**
 * 使用真实搜索结果打开设置插件。
 * @param app 隔离应用。
 * @param keyword 搜索词与结果标题。
 * @returns 入口点击完成的 Promise。
 */
async function openSetting(app: ElectronApplication, keyword: string): Promise<void> {
  const main = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(
      (item) =>
        item.webContents.getURL().includes('/index.html') &&
        !item.webContents.getURL().includes('/dsh-pet/')
    )
    win?.show()
    win?.focus()
  })
  const input = main.locator('.search-input')
  await expect(input).toBeVisible()
  await input.fill(keyword)
  await main.locator('.app-item, .list-item').filter({ hasText: keyword }).first().click()
}

test('设置页列出迁移快照并恢复，恢复前生成新备份', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-companion-snapshots-e2e-'))
  const configDir = path.join(dataRoot, 'desktop-pet', 'dsh-pet')
  const userConfig = path.join(configDir, 'main-config.jsonc')
  const snapshot = 'main-config.jsonc.bak-2026-11-04T09-00-00-000Z'
  let app: ElectronApplication | undefined
  try {
    await fs.mkdir(configDir, { recursive: true })
    const pet = {
      id: 'dsh-pet',
      size: 462,
      balanceEnabled: false,
      display: 'none',
      position: { corner: 'bottom-right', marginX: 0, marginY: 0 }
    }
    await fs.writeFile(userConfig, JSON.stringify({ pets: [pet], notificationsEnabled: false }))
    await fs.writeFile(
      path.join(configDir, snapshot),
      JSON.stringify({ pets: [pet], notificationsEnabled: true }),
      'utf8'
    )
    app = await launch(dataRoot)
    await openSetting(app, '通用设置')
    await expect.poll(() => inSetting(app!, 'document.body.innerText')).toContain('迁移与备份')
    // 快照列表必须显示文件名、.bak 标签与操作按钮。
    await expect
      .poll(() =>
        inSetting(
          app!,
          `(() => {
            const row = document.querySelector('[data-companion-snapshot="${snapshot}"]')
            if (!row) return null
            return {
              text: row.innerText,
              restore: !!row.querySelector('[data-action="restore"]'),
              remove: !!row.querySelector('[data-action="delete"]')
            }
          })()`
        )
      )
      .toMatchObject({ restore: true, remove: true })
    expect(
      await inSetting(
        app,
        `document.querySelector('[data-companion-snapshot="${snapshot}"]')?.innerText`
      )
    ).toContain('.bak')
    await inSetting(
      app,
      `document.querySelector('[data-companion-snapshot="${snapshot}"] [data-action="restore"]').click()`
    )
    // 恢复成功提示必须写明来源快照与恢复前备份位置。
    await expect
      .poll(() =>
        inSetting(app!, 'document.querySelector("[data-companion-snapshot-result]")?.innerText')
      )
      .toContain(snapshot)
    await expect
      .poll(async () =>
        (await fs.readFile(userConfig, 'utf8')).includes('"notificationsEnabled": true')
      )
      .toBe(true)
    // 恢复前必须生成一份包含旧值的 .bak，且源快照不被删除。
    await expect
      .poll(
        async () =>
          (await fs.readdir(configDir)).filter(
            (name) => name.startsWith('main-config.jsonc.bak-') && name !== snapshot
          ).length
      )
      .toBeGreaterThan(0)
    const backups = (await fs.readdir(configDir)).filter(
      (name) => name.startsWith('main-config.jsonc.bak-') && name !== snapshot
    )
    expect(backups.length).toBeGreaterThan(0)
    const restoredBackup = path.join(configDir, backups[backups.length - 1])
    expect(await fs.readFile(restoredBackup, 'utf8')).toContain('"notificationsEnabled":false')
    expect(await fs.readFile(path.join(configDir, snapshot), 'utf8')).toContain('true')
    // 截图前把“迁移与备份”面板滚入可见区域，确保证据覆盖列表与结果提示。
    await inSetting(
      app,
      `new Promise((resolve) => {
        document.querySelector('[data-companion-snapshot-result]')?.scrollIntoView({ block: 'center' })
        setTimeout(resolve, 400)
      })`
    )
    const screenshot = await app.evaluate(async ({ webContents }, url) => {
      const view = webContents.getAllWebContents().find((item) => item.getURL().startsWith(url))
      if (!view) throw new Error('设置视图不可用')
      return (await view.capturePage()).toPNG().toString('base64')
    }, settingUrl)
    await fs.writeFile(
      testInfo.outputPath('companion-snapshots.png'),
      Buffer.from(screenshot, 'base64')
    )
  } finally {
    // 仅关闭本测试启动的实例与其临时目录，不触碰真实数据。
    if (app) {
      await inSetting(app, 'window.ztools.outPlugin(true)').catch(() => undefined)
      await app.close()
    }
    await fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
