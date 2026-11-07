import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const root = path.resolve(__dirname, '../..')
const settingUrl = 'http://127.0.0.1:15177'
const execFileAsync = promisify(execFile)

/**
 * 写入与旧独立模式权限一致的测试配置。
 * @param file 临时配置文件的绝对路径。
 * @param contents 模拟旧配置的原始字节。
 * @returns 配置及其权限准备完成的 Promise。
 * @throws 无法确认 Windows 用户 SID 或设置文件权限时拒绝。
 */
async function writePrivateLegacyFixture(file: string, contents: Buffer): Promise<void> {
  await fs.writeFile(file, contents, { mode: 0o600 })
  if (process.platform !== 'win32') return

  // 独立模式拒绝继承了宽权限的文件，测试数据也只授权给当前用户。
  const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const { stdout } = await execFileAsync(path.join(system32, 'whoami.exe'), [
    '/user',
    '/fo',
    'csv',
    '/nh'
  ])
  const sid = stdout.match(/\bS-1-\d+(?:-\d+)+\b/)?.[0]
  if (!sid) throw new Error('Cannot identify the Windows test user')
  await execFileAsync(path.join(system32, 'icacls.exe'), [
    file,
    '/inheritance:r',
    '/grant:r',
    `*${sid}:F`
  ])
}

/**
 * 使用源码和隔离的新旧数据目录启动应用。
 * @param dataRoot 临时测试数据根目录。
 * @returns Electron 实例。
 */
async function launch(dataRoot: string): Promise<ElectronApplication> {
  const legacy = path.join(dataRoot, 'legacy')
  await fs.mkdir(legacy, { recursive: true })
  return electron.launch({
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
 * 在设置插件的实际 WebContentsView 中调用授权设置 API。
 * @param app 隔离应用。
 * @param source 设置页面脚本。
 * @returns 页面脚本结果。
 */
async function settings(app: ElectronApplication, source: string): Promise<any> {
  return app.evaluate(
    /**
     * 定位设置插件后执行指定测试脚本。
     * @param electronApi Electron 主进程模块。
     * @param script 测试脚本。
     * @returns 脚本结果或尚未加载标记。
     */
    async ({ webContents }, script) => {
      const contents = webContents.getAllWebContents().find(
        /**
         * 识别设置开发服务页面。
         * @param item WebContents 实例。
         * @returns 是否匹配。
         */
        (item) => item.getURL().startsWith('http://127.0.0.1:15177')
      )
      if (!contents || contents.isLoading()) return null
      return contents.executeJavaScript(script)
    },
    source
  )
}

/**
 * 按页面入口识别 Electron 窗口，不依赖创建顺序。
 * @param app 隔离应用。
 * @param filename 页面入口。
 * @returns 已加载的页面。
 * @throws 窗口未在超时内出现时由断言抛错。
 */
async function pageFor(app: ElectronApplication, filename: string): Promise<Page> {
  let found: Page | undefined
  await expect
    .poll(
      /**
       * 持续查找目标窗口。
       * @returns 是否已找到。
       */
      () => {
        found = app.windows().find(
          /**
           * 比较页面文件名。
           * @param page 当前窗口页面。
           * @returns 是否匹配。
           */
          (page) => page.url().replaceAll('\\', '/').includes(filename)
        )
        return !!found
      }
    )
    .toBe(true)
  return found!
}

/**
 * 打开设置正文并启用完整桌宠，等待当前视频桌宠真实解码。
 * @param app 隔离应用。
 * @returns 已开始播放的桌宠页面。
 * @throws 桌宠窗口未出现或显示渲染错误时由断言抛错。
 */
async function enablePet(app: ElectronApplication): Promise<Page> {
  const main = await pageFor(app, 'index.html')
  const input = main.locator('.search-input')
  await expect(input).toBeVisible()
  await input.fill('通用设置')
  await main.locator('.app-item, .list-item').filter({ hasText: '通用设置' }).first().click()
  await expect
    .poll(
      /**
       * 等待设置正文实际加载。
       * @returns 设置正文文本。
       */
      () => settings(app, 'document.body.innerText')
    )
    .toContain('桌面伙伴')
  await settings(app, 'window.ztools.internal.setFloatingBallEnabled(true)')
  // 当前桌宠窗口是 dsh-pet 视频运行时，旧 desktop-pet.html 入口已退役。
  const pet = await pageFor(app, '/dsh-pet/runtime/electron-helper/index.html')
  // 以正文视频的实际解码作为稳定就绪特征，不等待侧栏或标题。
  await expect
    .poll(
      /**
       * 检查至少一只宠物视频已解码并推进播放。
       * @returns 是否已有真实画面。
       */
      () =>
        pet.evaluate(() =>
          [...document.querySelectorAll<HTMLVideoElement>('video.pet-video')].some(
            (video) =>
              video.readyState >= 2 &&
              video.videoWidth > 0 &&
              video.currentTime > 0.05 &&
              !video.paused
          )
        )
    )
    .toBe(true)
  await expect(pet.locator('#pet-error')).not.toHaveClass(/visible/)
  return pet
}

test('完整桌宠菜单保留日常入口且旧文字聊天面板已移除', /**
 * 在当前视频桌宠上验证右键菜单仍可用，并确认旧聊天入口、IPC 与窗口均已移除。
 * @param fixtures Playwright 测试夹具。
 * @param testInfo 截图上下文。
 * @returns 验证完成的 Promise。
 */ async ({}, testInfo) => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-pet-no-chat-'))
  let app: ElectronApplication | undefined
  try {
    app = await launch(dataRoot)
    const pet = await enablePet(app)
    // 真实右键打开当前运行时自绘菜单，验证日常入口仍在。
    await pet.locator('.pet-hit').dispatchEvent('contextmenu', { clientX: 240, clientY: 240 })
    await expect(pet.getByText('待办事项', { exact: true })).toBeVisible()
    const menuText = await pet.locator('body').innerText()
    for (const label of ['和小屁豚聊聊', '摸摸头', '喂点心']) {
      expect(menuText).not.toContain(label)
    }
    await pet.screenshot({ path: testInfo.outputPath('pet-menu-without-chat-panel.png') })
    const removed = await app.evaluate(
      /**
       * 完整桌宠已启动后，确认不存在旧聊天 IPC 与聊天窗口。
       * @param electronApi Electron 主进程模块。
       * @returns 残留入口摘要。
       */
      ({ ipcMain, BrowserWindow }) => {
        const handlers = (ipcMain as any)._invokeHandlers as Map<string, unknown>
        const channels: string[] = []
        for (const name of handlers.keys()) {
          if (name.startsWith('desktop-pet-companion:')) channels.push(name)
        }
        const windows: string[] = []
        for (const window of BrowserWindow.getAllWindows()) {
          if (window.webContents.getURL().includes('desktop-pet-companion.html')) {
            windows.push(window.webContents.getURL())
          }
        }
        return {
          channels,
          windows,
          closeListeners: ipcMain.listenerCount('desktop-pet-companion:close')
        }
      }
    )
    expect(removed).toEqual({ channels: [], windows: [], closeListeners: 0 })
  } finally {
    // 先释放隔离实例，再删除本用例创建的临时数据目录。
    await app?.close()
    await fs.rm(dataRoot, { recursive: true, force: true })
  }
})

test('旧兼容设置页在 CAI 下只读且不泄露旧密钥', /**
 * 验证旧独立 AI 配置保持原样、只读引导与保存请求拒绝。
 * @param fixtures Playwright 测试夹具。
 * @param testInfo 测试证据输出信息。
 * @returns 验证完成的 Promise。
 */ async ({}, testInfo) => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-pet-readonly-'))
  const legacyHome = path.join(dataRoot, 'desktop-pet', 'dsh-pet')
  const legacyFile = path.join(legacyHome, 'standalone-ai.json')
  let app: ElectronApplication | undefined
  try {
    // 准备旧格式配置并留存原始字节，启动只读兼容页不得迁移或重写该文件。
    await fs.mkdir(legacyHome, { recursive: true })
    const legacyBytes = Buffer.from(
      JSON.stringify({
        protocol: 'openai-compatible',
        baseUrl: 'https://legacy.example/v1',
        model: 'legacy-model',
        apiKey: 'e2e-legacy-secret'
      })
    )
    await writePrivateLegacyFixture(legacyFile, legacyBytes)
    app = await launch(dataRoot)
    const main = await pageFor(app, 'index.html')
    await main.locator('.search-input').fill('通用设置')
    await main.locator('.app-item, .list-item').filter({ hasText: '通用设置' }).first().click()
    await expect
      .poll(
        /**
         * 等待设置正文实际加载。
         * @returns 设置正文文本。
         */
        () => settings(app, 'document.body.innerText')
      )
      .toContain('桌面伙伴')
    // 启动伙伴服务后旧配置仍须保留，且不能创建已归档副本。
    await settings(app, 'window.ztools.internal.setFloatingBallEnabled(true)')
    expect(await fs.readFile(legacyFile)).toEqual(legacyBytes)
    await expect(fs.stat(legacyFile + '.migrated')).rejects.toMatchObject({ code: 'ENOENT' })

    await settings(app, 'window.ztools.internal.openFullPetSettings()')
    const compatibility = await pageFor(app, '/standalone-ai/')
    // 只读守卫必须在页面加载完成后注入，先等正文稳定再断言。
    await expect(compatibility.locator('#cai-readonly-hint')).toContainText(
      '模型与密钥在 CAI 设置中管理'
    )
    await expect(compatibility.locator('#save')).toBeDisabled()
    await expect(compatibility.locator('#pet-save')).toBeDisabled()
    const body = await compatibility.locator('body').innerText()
    expect(body).not.toContain('e2e-legacy-secret')
    // 即使绕过按钮直接发请求，也必须得到明确的只读拒绝。
    const rejected = await compatibility.evaluate(async () => {
      try {
        await fetch('/standalone-ai/settings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'e2e-model', apiKey: 'e2e-new-secret' })
        })
        return 'allowed'
      } catch (error) {
        return String((error as Error).message)
      }
    })
    expect(rejected).toContain('只读')
    await compatibility.screenshot({ path: testInfo.outputPath('standalone-ai-readonly.png') })
  } finally {
    // 先释放隔离实例，再删除本用例创建的临时数据目录。
    await app?.close()
    await fs.rm(dataRoot, { recursive: true, force: true })
  }
})
