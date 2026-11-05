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
 * @throws 启动失败时抛出异常。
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
 * 在伴侣插件页面 WebContentsView 中执行脚本，未就绪时返回 null。
 * @param app 隔离应用。
 * @param source 待执行脚本代码。
 * @returns 脚本执行结果或 null。
 */
async function inCompanion(app: ElectronApplication, source: string): Promise<any> {
  return app.evaluate(
    async ({ webContents }, input) => {
      for (const view of webContents.getAllWebContents()) {
        if (view.isDestroyed() || view.isLoading()) continue
        if (!view.getURL().replaceAll('\\', '/').includes('/companion/public/index.html')) continue
        return view.executeJavaScript(input.source)
      }
      return null
    },
    { source }
  )
}

/**
 * 使用真实搜索结果打开指定插件入口。
 * @param app 隔离应用。
 * @param keyword 搜索关键字。
 * @returns 操作完成后的 Promise。
 */
async function searchAndOpen(app: ElectronApplication, keyword: string): Promise<void> {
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

test('伴侣插件支持伙伴对话入口、Tab切换、持久化历史读取与清空', async () => {
  test.setTimeout(180_000)
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-companion-chat-e2e-'))
  const petConfigDir = path.join(dataRoot, 'desktop-pet', 'dsh-pet')
  const memoryFile = path.join(petConfigDir, 'memory.json')

  let app: ElectronApplication | undefined
  try {
    // 准备基础桌宠配置和预置对话记忆
    await fs.mkdir(petConfigDir, { recursive: true })
    const userConfig = path.join(petConfigDir, 'main-config.jsonc')
    const pet = {
      id: 'dsh-pet',
      size: 462,
      balanceEnabled: false,
      display: 'none',
      position: { corner: 'bottom-right', marginX: 0, marginY: 0 }
    }
    await fs.writeFile(
      userConfig,
      JSON.stringify({ pets: [pet], notificationsEnabled: false }),
      'utf8'
    )
    const initialMemory = {
      main: {
        'dsh-pet': {
          messages: [
            { role: 'user', content: '今天天气怎么样？', ts: Date.now() - 60_000 },
            {
              role: 'assistant',
              content: '今天阳光明媚，适合出去散步哦！',
              ts: Date.now() - 30_000
            }
          ]
        },
        'dsh-pet-default': {
          messages: [
            { role: 'user', content: '今天天气怎么样？', ts: Date.now() - 60_000 },
            {
              role: 'assistant',
              content: '今天阳光明媚，适合出去散步哦！',
              ts: Date.now() - 30_000
            }
          ]
        }
      }
    }
    await fs.writeFile(memoryFile, JSON.stringify(initialMemory, null, 2), 'utf8')

    // 启动隔离环境
    app = await launch(dataRoot)

    // 从主搜索栏搜索“伙伴对话”并进入
    await searchAndOpen(app, '伙伴对话')

    // 验证伴侣插件加载完成并自动选中“伙伴对话”Tab
    await expect
      .poll(() =>
        inCompanion(app!, `document.querySelector('#tab-chat')?.getAttribute('aria-selected')`)
      )
      .toBe('true')

    await expect
      .poll(() => inCompanion(app!, `document.querySelector('#view-chat')?.hidden`))
      .toBe(false)

    await expect
      .poll(() => inCompanion(app!, `document.querySelector('#view-todos')?.hidden`))
      .toBe(true)

    // 验证预置对话气泡渲染成功
    await expect
      .poll(() => inCompanion(app!, `document.querySelectorAll('.chat-bubble').length`))
      .toBe(2)

    await expect
      .poll(() =>
        inCompanion(app!, `document.querySelector('.chat-bubble.user .chat-text')?.textContent`)
      )
      .toBe('今天天气怎么样？')

    await expect
      .poll(() =>
        inCompanion(
          app!,
          `document.querySelector('.chat-bubble.assistant .chat-text')?.textContent`
        )
      )
      .toBe('今天阳光明媚，适合出去散步哦！')

    // 切换到“待办清单”Tab
    await inCompanion(app, `document.querySelector('#tab-todos')?.click()`)
    await expect
      .poll(() =>
        inCompanion(app!, `document.querySelector('#tab-todos')?.getAttribute('aria-selected')`)
      )
      .toBe('true')
    await expect
      .poll(() => inCompanion(app!, `document.querySelector('#view-todos')?.hidden`))
      .toBe(false)
    await expect
      .poll(() => inCompanion(app!, `document.querySelector('#view-chat')?.hidden`))
      .toBe(true)

    // 再次切换回“伙伴对话”Tab
    await inCompanion(app, `document.querySelector('#tab-chat')?.click()`)
    await expect
      .poll(() =>
        inCompanion(app!, `document.querySelector('#tab-chat')?.getAttribute('aria-selected')`)
      )
      .toBe('true')

    // 清空对话历史（重写 window.confirm 自动确认）
    await inCompanion(
      app,
      `
      window.confirm = () => true;
      document.querySelector('#chat-clear')?.click();
    `
    )

    // 验证气泡被清空并展示空状态提示
    await expect
      .poll(() => inCompanion(app!, `document.querySelectorAll('.chat-bubble').length`))
      .toBe(0)

    await expect
      .poll(() => inCompanion(app!, `document.querySelector('.chat-empty')?.textContent`))
      .toContain('暂无对话记录')

    // 验证底层 memory.json 持久化文件中的历史消息被清空
    await expect
      .poll(async () => {
        try {
          const raw = await fs.readFile(memoryFile, 'utf8')
          const data = JSON.parse(raw)
          return data.main?.['dsh-pet']?.messages?.length ?? 0
        } catch {
          return -1
        }
      })
      .toBe(0)
  } finally {
    if (app) await app.close().catch(() => undefined)
    await fs.rm(dataRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})
