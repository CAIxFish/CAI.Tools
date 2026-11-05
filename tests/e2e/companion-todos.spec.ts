import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const settingUrl = 'http://127.0.0.1:15177'

/**
 * 用隔离的新旧数据目录启动源码 Electron。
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
 * 在独立插件视图中执行脚本，加载期间返回 null。
 * @param app 隔离应用。
 * @param kind 目标设置或待办视图。
 * @param source 待执行脚本。
 * @returns 执行结果或加载标记。
 */
async function inView(
  app: ElectronApplication,
  kind: 'setting' | 'todo',
  source: string
): Promise<any> {
  return app.evaluate(
    async ({ webContents }, input) => {
      for (const view of webContents.getAllWebContents()) {
        if (view.isDestroyed() || view.isLoading()) continue
        if (input.kind === 'setting' && !view.getURL().startsWith(input.settingUrl)) continue
        if (
          input.kind === 'todo' &&
          !view.getURL().replaceAll('\\', '/').includes('/companion/public/index.html')
        )
          continue
        return view.executeJavaScript(input.source)
      }
      return null
    },
    { kind, source, settingUrl }
  )
}

/**
 * 使用真实搜索结果打开指定插件。
 * @param app 隔离应用。
 * @param keyword 搜索词与结果标题。
 * @param leave 当前打开的插件；首次搜索不传。
 * @returns 入口点击完成的 Promise。
 */
async function search(
  app: ElectronApplication,
  keyword: string,
  leave?: 'setting' | 'todo'
): Promise<void> {
  // 退出当前插件后等待宿主恢复搜索，避免在插件视图覆盖时输入。
  if (leave) await inView(app, leave, 'window.ztools.outPlugin()')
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

/**
 * 使用普通顶层渲染器验证待办通道均拒绝未授权调用。
 * @param app 隔离应用。
 * @returns 每个通道是否拒绝调用。
 */
async function unauthorized(app: ElectronApplication): Promise<boolean[]> {
  return app.evaluate(async ({ BrowserWindow }) => {
    const win = new BrowserWindow({
      show: false,
      webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false }
    })
    try {
      await win.loadURL('data:text/html,<p>unauthorized</p>')
      return await win.webContents.executeJavaScript(`(async () => {
        const { ipcRenderer } = require('electron')
        const calls = [['companion-todos:list'], ['companion-todos:create', { text: 'unauthorized' }], ['companion-todos:update', 'missing', { done: true }], ['companion-todos:remove', 'missing']]
        return Promise.all(calls.map(async ([channel, ...args]) => { try { await ipcRenderer.invoke(channel, ...args); return false } catch { return true } }))
      })()`)
    } finally {
      win.destroy()
    }
  })
}

test('隐藏伙伴时原生待办与兼容视图共享并跨重启保存', async ({}, testInfo) => {
  test.setTimeout(240_000)
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-companion-todos-e2e-'))
  let app: ElectronApplication | undefined
  try {
    app = await launch(dataRoot)
    await search(app, '通用设置')
    await expect
      .poll(() => inView(app!, 'setting', 'document.body.innerText'))
      .toContain('桌面伙伴')
    await expect
      .poll(() =>
        inView(
          app!,
          'setting',
          '(async () => { await window.ztools.internal.setFloatingBallEnabled(false); return true })()'
        )
      )
      .toBe(true)
    expect(await inView(app, 'setting', 'window.ztools.internal.getFloatingBallEnabled()')).toBe(
      false
    )
    await search(app, '待办', 'setting')
    await expect
      .poll(() => inView(app!, 'todo', "!!document.querySelector('#todo-text')"))
      .toBe(true)
    await expect
      .poll(() =>
        inView(
          app!,
          'todo',
          "!document.querySelector('#create')?.disabled && document.querySelector('#error')?.hidden"
        )
      )
      .toBe(true)
    await inView(
      app,
      'todo',
      `(() => { const input = document.querySelector('#todo-text'); input.value = '隔离原生待办'; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#create-form').requestSubmit() })()`
    )
    await expect
      .poll(() => inView(app!, 'todo', "document.querySelector('#todos')?.innerText"))
      .toContain('隔离原生待办')
    await inView(app, 'todo', "document.querySelector('#todos .edit-button').click()")
    await inView(
      app,
      'todo',
      `(() => {
      const input = document.querySelector('.edit-form input[type=text]')
      input.value = '已编辑的原生待办'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      document.querySelector('.edit-form').requestSubmit()
    })()`
    )
    await expect
      .poll(() => inView(app!, 'todo', "document.querySelector('#todos')?.innerText"))
      .toContain('已编辑的原生待办')
    await inView(app, 'todo', "document.querySelector('#todos input[type=checkbox]').click()")
    await expect
      .poll(() =>
        inView(app!, 'todo', "document.querySelector('#todos input[type=checkbox]')?.checked")
      )
      .toBe(true)
    expect(await unauthorized(app)).toEqual([true, true, true, true])
    await search(app, '通用设置', 'todo')
    await expect
      .poll(() => inView(app!, 'setting', 'document.body.innerText'))
      .toContain('桌面伙伴')
    await expect
      .poll(() =>
        inView(
          app!,
          'setting',
          '(async () => { await window.ztools.internal.openFullPetSettings(); return true })()'
        )
      )
      .toBe(true)
    await expect
      .poll(() =>
        app!.windows().some((page) => !page.isClosed() && page.url().includes('/standalone-ai/'))
      )
      .toBe(true)
    const compatibility = app
      .windows()
      .find((page) => !page.isClosed() && page.url().includes('/standalone-ai/'))!
    await expect
      .poll(() =>
        compatibility.evaluate(async () => {
          const response = await fetch('/dsh-pet-7340/todos')
          if (!response.ok) throw new Error(String(response.status))
          return (await response.json()).todos
        })
      )
      .toEqual(
        expect.arrayContaining([expect.objectContaining({ text: '已编辑的原生待办', done: true })])
      )
    // 兼容视图写入后，原生页在打开期间应收到广播，无需重开或手动刷新。
    const liveId = await compatibility.evaluate(async () => {
      const response = await fetch('/dsh-pet-7340/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '兼容视图实时新增', dueAt: null })
      })
      if (!response.ok) throw new Error(String(response.status))
      return (await response.json()).todo.id as string
    })
    await expect
      .poll(() => inView(app!, 'todo', "document.querySelector('#todos')?.innerText"))
      .toContain('兼容视图实时新增')
    await compatibility.evaluate(async (id) => {
      const response = await fetch(`/dsh-pet-7340/todos/${id}`, { method: 'DELETE' })
      if (!response.ok) throw new Error(String(response.status))
    }, liveId)
    await expect
      .poll(() => inView(app!, 'todo', "document.querySelector('#todos')?.innerText"))
      .not.toContain('兼容视图实时新增')
    await app.close()
    app = await launch(dataRoot)
    await search(app, '待办')
    await expect
      .poll(() => inView(app!, 'todo', "document.querySelector('#todos')?.innerText"))
      .toContain('已编辑的原生待办')
    await expect
      .poll(() =>
        inView(app!, 'todo', "document.querySelector('#todos input[type=checkbox]')?.checked")
      )
      .toBe(true)
    const screenshot = await app.evaluate(async ({ webContents }) => {
      const view = webContents
        .getAllWebContents()
        .find((item) =>
          item.getURL().replaceAll('\\', '/').includes('/companion/public/index.html')
        )
      if (!view) throw new Error('待办视图不可用')
      return (await view.capturePage()).toPNG().toString('base64')
    })
    await fs.writeFile(
      testInfo.outputPath('companion-todos.png'),
      Buffer.from(screenshot, 'base64')
    )
  } finally {
    // 仅关闭本测试启动的实例与其临时目录。
    if (app) {
      await inView(app, 'todo', 'window.ztools.outPlugin(true)').catch(() => undefined)
      await app.close()
    }
    await fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
