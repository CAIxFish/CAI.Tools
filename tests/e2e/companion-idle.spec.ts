import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const projectRoot = path.resolve(__dirname, '../..')
const settingUrl = 'http://127.0.0.1:15177'
const helperEntry = '/dsh-pet/runtime/electron-helper/index.html'

/**
 * 从源码启动仅使用本测试临时目录的 Electron 实例。
 * @param dataRoot 本测试隔离数据根目录。
 * @returns 已连接的应用实例。
 * @throws Electron 启动失败时抛错。
 */
async function launch(dataRoot: string): Promise<ElectronApplication> {
  const legacy = path.join(dataRoot, 'legacy')
  await fs.mkdir(legacy, { recursive: true })
  const app = await electron.launch({
    executablePath: process.env.ZTOOLS_E2E_ELECTRON_EXECUTABLE,
    args: [projectRoot],
    cwd: projectRoot,
    env: {
      ...(process.env as Record<string, string>),
      ZTOOLS_E2E: '1',
      ZTOOLS_E2E_DESKTOP_PET: '1',
      ZTOOLS_DATA_ROOT: dataRoot,
      ZTOOLS_LEGACY_USER_DATA_PATH: legacy,
      ZTOOLS_SETTING_DEV_SERVER_URL: settingUrl
    }
  })
  try {
    await app.firstWindow()
  } catch (error) {
    await app.close().catch(() => undefined)
    throw error
  }
  return app
}

/**
 * 在隔离设置插件的主框架中执行授权桌宠操作。
 * @param app 隔离 Electron 实例。
 * @param source 设置页面脚本。
 * @returns 脚本结果；页面尚未就绪时为 null。
 */
async function inSettings(app: ElectronApplication, source: string): Promise<any> {
  return app.evaluate(
    /**
     * 定位设置 WebContents 并执行页面脚本。
     * @param api Electron 主进程 API。
     * @param input 页面 URL 与脚本。
     * @returns 页面脚本结果。
     */
    async ({ webContents }, input) => {
      const contents = webContents
        .getAllWebContents()
        .find((item) => item.getURL().startsWith(input.url))
      if (!contents || contents.isLoading()) return null
      return contents.executeJavaScript(input.source)
    },
    { url: settingUrl, source }
  )
}

/**
 * 从搜索界面打开通用设置并等待正文。
 * @param app 隔离 Electron 实例。
 * @returns 设置正文就绪后的 Promise。
 */
async function openGeneralSettings(app: ElectronApplication): Promise<void> {
  const main = app
    .windows()
    .find((page) => page.url().includes('/index.html') && !page.url().includes('/dsh-pet/'))!
  await expect(main.locator('.search-input')).toBeVisible()
  await main.locator('.search-input').fill('通用设置')
  await main.locator('.app-item, .list-item').filter({ hasText: '通用设置' }).first().click()
  await expect.poll(() => inSettings(app, 'document.body.innerText')).toContain('桌面伙伴')
}

/**
 * 等待真实桌宠 WebContents 与媒体窗口可见。
 * @param app 隔离 Electron 实例。
 * @returns 桌宠页面。
 */
async function waitForPet(app: ElectronApplication): Promise<Page> {
  await expect
    .poll(
      () =>
        app
          .windows()
          .filter(
            (page) => !page.isClosed() && page.url().replaceAll('\\', '/').includes(helperEntry)
          ).length
    )
    .toBe(1)
  const pet = app
    .windows()
    .find((page) => !page.isClosed() && page.url().replaceAll('\\', '/').includes(helperEntry))!
  await expect(pet.locator('.pet-hit')).toBeVisible()
  await expect
    .poll(() =>
      pet.evaluate(() =>
        [...document.querySelectorAll<HTMLVideoElement>('video.pet-video')].some(
          (video) => video.readyState >= 2 && video.videoWidth > 0
        )
      )
    )
    .toBe(true)
  return pet
}

/**
 * 从完整设置页读取隔离桌宠服务响应。
 * @param page 已授权完整设置页。
 * @param endpoint 服务相对路径。
 * @returns 响应 JSON。
 */
async function readPetApi(page: Page, endpoint: string): Promise<any> {
  return page.evaluate(
    /**
     * 使用设置页当前 session 读取服务。
     * @param endpoint 服务相对路径。
     * @returns JSON 响应。
     * @throws 非成功响应时抛错。
     */
    async (endpoint) => {
      const response = await fetch(`/dsh-pet-7340${endpoint}`)
      if (!response.ok) throw new Error(`桌宠读取失败：${response.status}`)
      return response.json()
    },
    endpoint
  )
}

test('隔离宿主自然空闲后入睡，模拟新输入后醒来', /**
 * 只替换本测试 Electron 主进程的 idle getter，并通过真实宿主 timer 与 /state 验证。
 * @returns 完成入睡和醒来验证后的 Promise。
 */ async () => {
  test.setTimeout(120_000)
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-companion-idle-e2e-'))
  let app: ElectronApplication | undefined
  try {
    app = await launch(dataRoot)
    await openGeneralSettings(app)
    await inSettings(app, 'window.ztools.internal.setFloatingBallEnabled(true)')
    const current = await inSettings(app, 'window.ztools.internal.getDesktopPetConfig()')
    await inSettings(
      app,
      `(async () => window.ztools.internal.setDesktopPetConfig({ ...(${JSON.stringify(current.config)}), petId: 'dsh-pet', paused: false }))()`
    )
    const pet = await waitForPet(app)
    await inSettings(app, 'window.ztools.internal.openFullPetSettings()')
    await expect
      .poll(() =>
        app!.windows().some((page) => !page.isClosed() && page.url().includes('/standalone-ai/'))
      )
      .toBe(true)
    const settings = app
      .windows()
      .find((page) => !page.isClosed() && page.url().includes('/standalone-ai/'))!
    await settings.locator('#tab-config').click()
    await expect(settings.locator('#pet-name')).toBeVisible()

    const config = await readPetApi(settings, '/config')
    const petId = config.main.pets.find(
      (item: { display?: string }) => item.display === 'desktop' || item.display === 'both'
    )?.id
    expect(typeof petId).toBe('string')
    expect(pet.isClosed()).toBe(false)

    // 只替换当前隔离主进程的 idle getter；虚拟读数按真实墙钟秒递增。
    const installed = await app.evaluate(({ powerMonitor }) => {
      const clock = { originMs: Date.now() }
      ;(globalThis as any).__caiCompanionIdleClock = clock
      const getIdleTime = () => Math.max(0, Math.floor((Date.now() - clock.originMs) / 1000))
      Object.defineProperty(powerMonitor, 'getSystemIdleTime', {
        configurable: true,
        writable: true,
        value: getIdleTime
      })
      return powerMonitor.getSystemIdleTime() === 0
    })
    expect(installed).toBe(true)

    // 至少完整经过 30 秒空闲阈值，再用宿主状态确认自动睡眠已提交。
    await expect
      .poll(() => app!.evaluate(({ powerMonitor }) => powerMonitor.getSystemIdleTime()), {
        timeout: 60_000,
        intervals: [500, 1_000]
      })
      .toBeGreaterThanOrEqual(30)
    await expect
      .poll(
        async () => {
          const state = await readPetApi(settings, '/state')
          return state.pets?.[petId]?.sleep?.data?.sleeping === true
        },
        { timeout: 10_000, intervals: [250, 500] }
      )
      .toBe(true)

    // 将隔离时钟起点移到当前时刻，模拟刚发生输入；不向真实系统发送任何按键或鼠标事件。
    await app.evaluate(() => {
      ;(globalThis as any).__caiCompanionIdleClock.originMs = Date.now()
    })
    await expect
      .poll(
        async () => {
          const state = await readPetApi(settings, '/state')
          return state.pets?.[petId]?.sleep?.data?.sleeping === false
        },
        { timeout: 10_000, intervals: [250, 500] }
      )
      .toBe(true)
  } finally {
    await app?.close()
    await fs.rm(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
