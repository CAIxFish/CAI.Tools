import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
  type TestInfo
} from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { open as openLmdb } from 'lmdb'

const projectRoot = path.resolve(__dirname, '../..')
const settingUrl = 'http://127.0.0.1:15177'
const helperEntry = '/dsh-pet/runtime/electron-helper/index.html'

/**
 * 从源码启动只使用临时目录的 Electron 实例。
 * @param dataRoot 本测试的数据根目录。
 * @returns 已连接的隔离实例。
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
 * 通过真实设置插件执行已授权的桌宠设置调用。
 * @param app 隔离的 Electron 实例。
 * @param source 设置插件内执行的脚本。
 * @returns 可序列化的脚本结果，插件加载期间返回 null。
 */
async function inSettings(app: ElectronApplication, source: string): Promise<any> {
  return app.evaluate(
    /**
     * 定位设置插件的独立 WebContentsView。
     * @param api Electron 主进程 API。
     * @param input 插件 URL 与脚本。
     * @returns 设置页面执行结果。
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
 * 从宿主搜索进入通用设置，等待正文而不是侧栏加载。
 * @param app 隔离实例。
 * @returns 设置插件正文可用后的 Promise。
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
 * 从设置侧栏进入伙伴页面并等待实际正文，兼容插件启动时的路由初始化。
 * @param app 隔离实例。
 * @returns 伙伴页面就绪后的 Promise。
 */
async function openCompanionSettings(app: ElectronApplication): Promise<void> {
  await expect
    .poll(() =>
      inSettings(
        app,
        `(() => {
    if (document.querySelector('[data-testid=companion-name]')) return true
    const item = [...document.querySelectorAll('.menu-item')].find((node) => node.textContent.trim() === '桌面伙伴')
    item?.click()
    return false
  })()`
      )
    )
    .toBe(true)
}

/**
 * 在当前配置上只切换宠物角色。
 * @param app 隔离实例。
 * @param petId 目标角色。
 * @returns 持久化完成后的 Promise。
 */
async function selectPet(
  app: ElectronApplication,
  petId: 'dsh-pet' | 'builtin-default'
): Promise<void> {
  await inSettings(
    app,
    `(async () => {
    const current = await window.ztools.internal.getDesktopPetConfig()
    return window.ztools.internal.setDesktopPetConfig({ ...current.config, petId: ${JSON.stringify(petId)}, paused: false })
  })()`
  )
}

/**
 * 通过授权设置入口暂停或恢复完整桌宠。
 * @param app 隔离实例。
 * @param paused 目标暂停状态。
 * @returns 配置保存后的 Promise。
 */
async function setPaused(app: ElectronApplication, paused: boolean): Promise<void> {
  await inSettings(
    app,
    `(async () => {
    const current = await window.ztools.internal.getDesktopPetConfig()
    return window.ztools.internal.setDesktopPetConfig({ ...current.config, paused: ${paused} })
  })()`
  )
}

/**
 * 检查真实视频在暂停期间定帧，包含窗口重建后的新视频。
 * @param pet 当前完整桌宠页面。
 * @returns 暂停状态及定帧采样通过后的 Promise。
 */
async function waitForFrozenVideo(pet: Page): Promise<void> {
  await expect
    .poll(() =>
      pet.evaluate(() => {
        const loaded = [...document.querySelectorAll<HTMLVideoElement>('video.pet-video')].filter(
          (video) => video.readyState >= 2 && video.videoWidth > 0
        )
        return {
          ready: loaded.length > 0,
          frozen: loaded.every((video) => video.paused),
          videos: loaded.map((video) => ({
            paused: video.paused,
            time: video.currentTime,
            src: video.currentSrc
          }))
        }
      })
    )
    .toMatchObject({ ready: true, frozen: true })
  const frozen = await pet.evaluate(async () => {
    const loaded = [...document.querySelectorAll<HTMLVideoElement>('video.pet-video')].filter(
      (video) => video.readyState >= 2 && video.videoWidth > 0
    )
    const before = loaded.map((video) => video.currentTime)
    await new Promise<void>((resolve) => setTimeout(resolve, 250))
    return loaded.every(
      (video, index) => video.paused && Math.abs(video.currentTime - before[index]) < 0.001
    )
  })
  expect(frozen).toBe(true)
}

/**
 * 获取当前存活的上游完整桌宠页面。
 * @param app 隔离实例。
 * @returns 完整桌宠窗口数组。
 */
function petPages(app: ElectronApplication): Page[] {
  return app
    .windows()
    .filter((page) => !page.isClosed() && page.url().replaceAll('\\', '/').includes(helperEntry))
}

/**
 * 验证实际视频解码并推进，不使用动作标签代替媒体证据。
 * @param pet 完整桌宠页面。
 * @returns 视频已实际播放后的 Promise。
 */
async function waitForVideo(pet: Page): Promise<void> {
  await expect
    .poll(() =>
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
}

/**
 * 等待指定数量的完整桌宠窗口和实际视频。
 * @param app 隔离实例。
 * @param count 期望的窗口数。
 * @returns 当前已加载的桌宠窗口。
 */
async function waitForPets(app: ElectronApplication, count: number): Promise<Page[]> {
  await expect.poll(() => petPages(app).length).toBe(count)
  const pages = petPages(app)
  for (const page of pages) await waitForVideo(page)
  return pages
}

/**
 * 打开完整配置窗口并等待宠物正文加载。
 * @param app 隔离实例。
 * @returns 完整设置页面。
 */
async function openFullSettings(app: ElectronApplication): Promise<Page> {
  await inSettings(app, 'window.ztools.internal.openFullPetSettings()')
  await expect
    .poll(() =>
      app.windows().some((page) => !page.isClosed() && page.url().includes('/standalone-ai/'))
    )
    .toBe(true)
  const page = app
    .windows()
    .find((item) => !item.isClosed() && item.url().includes('/standalone-ai/'))!
  await page.locator('#tab-config').click()
  await expect(page.locator('#pet-name')).toBeVisible()
  return page
}

/**
 * 通过完整设置窗口请求真实本机服务，不绕过运行期鉴权。
 * @param page 完整设置页面。
 * @param endpoint 相对于桌宠服务的路径。
 * @param init 可选的请求方法、请求头和正文。
 * @returns 服务返回的 JSON。
 */
async function requestPetApi(page: Page, endpoint: string, init?: RequestInit): Promise<any> {
  return page.evaluate(
    /**
     * 使用本窗口 session 的授权请求服务。
     * @param request 桌宠服务相对路径和请求选项。
     * @returns 已解析的响应正文。
     * @throws 服务响应失败时抛错。
     */
    async ({ endpoint, init }) => {
      const response = await fetch(`/dsh-pet-7340${endpoint}`, init)
      if (!response.ok) throw new Error(`桌宠服务请求失败：${response.status}`)
      return response.json()
    },
    { endpoint, init }
  )
}

/**
 * 保存当前可见页面，截图必须等待实际正文或视频后调用。
 * @param page 目标页面。
 * @param testInfo 当前测试输出上下文。
 * @param name 截图名称。
 * @returns 截图保存并附加后的 Promise。
 */
async function capture(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const body = await page.screenshot({ path: testInfo.outputPath(`${name}.png`) })
  await testInfo.attach(name, { body, contentType: 'image/png' })
}

/**
 * 截取设置插件当前可见区域，不拼接宿主窗口。
 * @param app 隔离实例。
 * @param testInfo 当前测试输出。
 * @param name 截图名称。
 * @returns 截图保存并附加后的 Promise。
 * @throws 设置插件视图不可用时抛错。
 */
async function captureSettingsView(
  app: ElectronApplication,
  testInfo: TestInfo,
  name: string
): Promise<void> {
  const shot = await app.evaluate(async ({ webContents }, url) => {
    const view = webContents.getAllWebContents().find((item) => item.getURL().startsWith(url))
    if (!view) throw new Error('设置插件视图不可用')
    return Array.from((await view.capturePage()).toPNG())
  }, settingUrl)
  const body = Buffer.from(shot)
  await fs.writeFile(testInfo.outputPath(`${name}.png`), body)
  await testInfo.attach(name, { body, contentType: 'image/png' })
}

/**
 * 在应用启动前以旧数据形态预置设备库设置，验证真实首启迁移而不是删除迁移记录。
 * @param dataRoot 隔离数据根目录。
 * @param settings 旧版 settings-general 内容。
 * @returns 预置写入并关闭数据库后的 Promise。
 * @throws LMDB 目录创建、打开或写入失败时抛错。
 */
async function seedLegacySettings(
  dataRoot: string,
  settings: Record<string, unknown>
): Promise<void> {
  const deviceDir = path.join(dataRoot, 'lmdb', 'device')
  await fs.mkdir(deviceDir, { recursive: true })
  const env = openLmdb({
    path: deviceDir,
    mapSize: 64 * 1024 * 1024,
    maxDbs: 6,
    encoding: 'binary'
  })
  try {
    const main = env.openDB({ name: 'main', encoding: 'string' })
    const meta = env.openDB({ name: 'meta', encoding: 'string' })
    const id = 'ZTOOLS/settings-general'
    const rev = '1-seed'
    // 写入与正式存储一致的文档结构，让首启迁移读到旧偏好而非空库。
    await main.put(id, JSON.stringify({ _id: id, _rev: rev, data: settings }))
    await meta.put(id, rev)
  } finally {
    await env.close()
  }
}

/**
 * 用不属于宿主或桌宠集合的普通渲染器验证 IPC 拒绝。
 * @param app 隔离实例。
 * @returns 权限拒绝、截图拒绝以及窗口边界是否保持不变。
 */
async function unauthorizedCalls(app: ElectronApplication): Promise<{
  settingsDenied: boolean
  configurationDenied: boolean
  captureDenied: boolean
  boundsUnchanged: boolean
}> {
  return app.evaluate(
    /**
     * 建立隐藏测试窗口，直接发送普通渲染器能够伪造的 IPC。
     * @param api Electron 主进程 API。
     * @returns 三项访问控制结果。
     */
    async ({ BrowserWindow }) => {
      const outsider = new BrowserWindow({
        show: false,
        webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false }
      })
      try {
        await outsider.loadURL('data:text/html,<p>isolated unauthorized renderer</p>')
        const before = outsider.getBounds()
        const result = await outsider.webContents.executeJavaScript(`(async () => {
          const { ipcRenderer } = require('electron')
          let settingsDenied = false
          let configurationDenied = false
          try { await ipcRenderer.invoke('internal:open-full-pet-settings') } catch { settingsDenied = true }
          try { await ipcRenderer.invoke('internal:get-companion-configuration') } catch { configurationDenied = true }
          const capture = await ipcRenderer.invoke('pet:capture-screen')
          ipcRenderer.send('pet:set-bounds', { x: 1, y: 1, width: 1, height: 1 })
          return { settingsDenied, configurationDenied, captureDenied: capture === null }
        })()`)
        // 等待一次 IPC 往返，确保单向边界伪造已交付，而非仅比较发送前状态。
        await outsider.webContents.executeJavaScript('Promise.resolve(true)')
        return {
          ...result,
          boundsUnchanged: JSON.stringify(before) === JSON.stringify(outsider.getBounds())
        }
      } finally {
        outsider.destroy()
      }
    }
  )
}

test('完整桌宠媒体、多宠物、待办、角色切换和访问控制', /**
 * 对源码 Electron 运行完整桌宠的集成验收，保持所有模型配置为空。
 * @param fixtures Playwright 夹具。
 * @param testInfo 当前测试的截图输出。
 * @returns 集成测试完成后的 Promise。
 */ async ({}, testInfo) => {
  test.setTimeout(240_000)
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-full-pet-e2e-'))
  let app: ElectronApplication | undefined
  try {
    app = await launch(dataRoot)
    await openGeneralSettings(app)
    await inSettings(app, 'window.ztools.internal.setFloatingBallEnabled(true)')
    await selectPet(app, 'dsh-pet')
    const [initialPet] = await waitForPets(app, 1)
    await capture(initialPet, testInfo, 'full-pet-webm')
    // 从桌宠菜单进入文字对话并确认 M 可正常输入。
    await initialPet.locator('.pet-hit').dispatchEvent('contextmenu', { button: 2 })
    await initialPet.locator('.dsh-pet-menu-column').getByText('对话', { exact: true }).click()
    const chat = initialPet.locator('.dsh-pet-chat')
    const chatInput = chat.locator('textarea')
    await expect(chatInput).toBeVisible()
    await expect(chat.getByRole('button', { name: '按住说话' })).toHaveCount(0)
    await expect(chat.getByRole('button', { name: '上传图片' })).toBeVisible()
    await chatInput.press('m')
    await expect(chatInput).toHaveValue('m')
    await chatInput.press('Escape')
    await expect(chat).toHaveCount(0)
    await setPaused(app, true)
    await waitForFrozenVideo(initialPet)

    // 旧兼容页自 B5 起只读，多宠物改由 CAI 原生伙伴设置页保存。
    await openCompanionSettings(app)
    await inSettings(
      app,
      `(() => {
      const add = [...document.querySelectorAll('.instance-row button')].find(
        (button) => button.textContent.trim() === '添加同类'
      )
      if (!add) throw new Error('未找到添加同类入口')
      add.click()
    })()`
    )
    // 新增实例会被自动选中并显示草稿默认名，先确认编辑对象再改正式字段。
    await expect
      .poll(() =>
        inSettings(
          app!,
          "document.querySelectorAll('[data-testid=companion-instance] option').length"
        )
      )
      .toBe(2)
    await expect
      .poll(() => inSettings(app!, "document.querySelector('[data-testid=companion-name]')?.value"))
      .toBe('新伙伴')
    await inSettings(
      app,
      `(() => {
      const name = document.querySelector('[data-testid=companion-name]')
      name.value = '第二只测试大肥鱼'
      name.dispatchEvent(new Event('input', { bubbles: true }))
      const size = [...document.querySelectorAll('label.field')]
        .find((field) => field.textContent.includes('画布宽度'))
        ?.querySelector('input')
      if (!size) throw new Error('未找到画布宽度输入')
      size.value = '280'
      size.dispatchEvent(new Event('input', { bubbles: true }))
      const display = [...document.querySelectorAll('label.field')]
        .find((field) => field.textContent.includes('显示位置'))
        ?.querySelector('select')
      if (!display) throw new Error('未找到显示位置选择')
      display.value = 'desktop'
      display.dispatchEvent(new Event('change', { bubbles: true }))
    })()`
    )
    await expect
      .poll(() =>
        inSettings(app!, "!document.querySelector('[data-testid=companion-save]')?.disabled")
      )
      .toBe(true)
    await inSettings(app, "document.querySelector('[data-testid=companion-save]').click()")
    await expect
      .poll(async () => {
        const current = await inSettings(app!, 'window.ztools.internal.getCompanionConfiguration()')
        return current?.config?.main?.pets?.length
      })
      .toBe(2)
    await expect.poll(() => petPages(app!).length).toBe(2)
    for (const page of petPages(app)) await waitForFrozenVideo(page)
    await setPaused(app, false)
    await waitForPets(app, 2)
    await captureSettingsView(app, testInfo, 'full-pet-settings')
    // 配置通过原生设置写入；用已授权的本机服务验证历史待办的数据兼容。
    const fullSettings = await openFullSettings(app)
    expect(
      await requestPetApi(fullSettings, '/todos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '完整桌宠隔离测试待办', dueAt: null })
      })
    ).toMatchObject({ ok: true })
    await expect
      .poll(async () => JSON.stringify(await requestPetApi(fullSettings, '/todos')))
      .toContain('完整桌宠隔离测试待办')
    expect(await unauthorizedCalls(app)).toEqual({
      settingsDenied: true,
      configurationDenied: true,
      captureDenied: true,
      boundsUnchanged: true
    })

    await selectPet(app, 'builtin-default')
    await waitForPets(app, 2)
    expect(
      (await inSettings(app, 'window.ztools.internal.getDesktopPetConfig()')).config.petId
    ).toBe('dsh-pet')
    expect(fullSettings.isClosed()).toBe(false)
    await inSettings(app, 'window.ztools.internal.setFloatingBallEnabled(false)')
    await expect.poll(() => petPages(app!).length).toBe(0)
    expect(JSON.stringify(await requestPetApi(fullSettings, '/todos'))).toContain(
      '完整桌宠隔离测试待办'
    )
    await inSettings(app, 'window.ztools.internal.setFloatingBallEnabled(true)')
    await waitForPets(app, 2)

    // 真实关闭并重启同一隔离数据，验证多宠物配置与待办持久化。
    await app.close()
    app = await launch(dataRoot)
    await waitForPets(app, 2)
    await openGeneralSettings(app)
    const reopened = await openFullSettings(app)
    await expect
      .poll(async () => JSON.stringify(await requestPetApi(reopened, '/todos')))
      .toContain('完整桌宠隔离测试待办')
    const config = await requestPetApi(reopened, '/config')
    expect(config.main.pets).toHaveLength(2)
    expect(config.main.pets[1].name).toBe('第二只测试大肥鱼')
    await inSettings(app, 'window.ztools.internal.setFloatingBallEnabled(false)')
    await expect.poll(() => petPages(app!).length).toBe(0)
  } finally {
    await app?.close()
    await fs.rm(dataRoot, { recursive: true, force: true })
  }
})

test('原生伙伴设置保存并在重启后恢复', /**
 * 从真实设置插件保存伙伴名称，截图并验证隔离数据重启后的状态。
 * @param fixtures Playwright 夹具。
 * @param testInfo 当前测试输出。
 * @returns 测试结束后的 Promise。
 */ async ({}, testInfo) => {
  test.setTimeout(180_000)
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-companion-native-'))
  const petData = path.join(dataRoot, 'desktop-pet', 'dsh-pet')
  const configFile = path.join(petData, 'main-config.jsonc')
  const legacyVoice = { voiceEnabled: true, voiceName: 'previous-provider-voice', voiceVolume: 0.4 }
  let app: ElectronApplication | undefined
  try {
    // 从升级前的桌宠配置启动，验证旧语音字段随其他数据保留。
    await fs.mkdir(petData, { recursive: true })
    await fs.writeFile(configFile, JSON.stringify(legacyVoice), 'utf8')
    app = await launch(dataRoot)
    await openGeneralSettings(app)
    // 通用设置的旧草稿不能覆盖另一入口刚保存的桌宠显示状态。
    const preferences = await inSettings(
      app,
      `(async () => {
      const stale = await window.ztools.internal.dbGet('settings-general') || {}
      await window.ztools.internal.setFloatingBallEnabled(true)
      const enabled = await window.ztools.internal.getCompanionConfiguration()
      await window.ztools.internal.dbPut('settings-general', { ...stale, floatingBallEnabled: false })
      const saved = await window.ztools.internal.dbGet('settings-general')
      await window.ztools.internal.setFloatingBallEnabled(false)
      const disabled = await window.ztools.internal.getCompanionConfiguration()
      return {
        protectedPreference: saved.floatingBallEnabled,
        enabledDisplay: enabled.config.main.pets[0].display,
        disabledDisplay: disabled.config.main.pets[0].display
      }
    })()`
    )
    // CAI 开关是唯一真相：开→desktop，关→none，均经统一队列写回引擎层。
    expect(preferences).toEqual({
      protectedPreference: true,
      enabledDisplay: 'desktop',
      disabledDisplay: 'none'
    })
    await openCompanionSettings(app)
    expect(
      await inSettings(app, "document.querySelector('[data-testid=companion-page]').innerText")
    ).not.toContain('兼容视图')
    const globalPreferences = await inSettings(
      app,
      "Array.from(document.querySelectorAll('fieldset legend')).find((legend) => legend.textContent.trim() === '全局偏好')?.parentElement?.innerText"
    )
    expect(globalPreferences).toContain('点击音效')
    expect(globalPreferences).not.toMatch(/语音|朗读|播报/)
    await inSettings(
      app,
      `(() => {
      const input = document.querySelector('[data-testid=companion-name]')
      input.value = 'CAI 原生伙伴'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`
    )
    await expect
      .poll(() =>
        inSettings(app!, "!document.querySelector('[data-testid=companion-save]')?.disabled")
      )
      .toBe(true)
    await inSettings(app, "document.querySelector('[data-testid=companion-save]').click()")
    await expect
      .poll(
        async () =>
          (await inSettings(app!, 'window.ztools.internal.getCompanionConfiguration()'))?.config
            ?.main?.pets?.[0]?.name
      )
      .toBe('CAI 原生伙伴')
    expect(JSON.parse(await fs.readFile(configFile, 'utf8'))).toMatchObject(legacyVoice)
    const screenshot = await app.evaluate(async ({ webContents }, url) => {
      const view = webContents.getAllWebContents().find((item) => item.getURL().startsWith(url))
      if (!view) throw new Error('设置插件视图不可用')
      return Array.from((await view.capturePage()).toPNG())
    }, settingUrl)
    const body = Buffer.from(screenshot)
    await fs.writeFile(testInfo.outputPath('companion-setting.png'), body)
    await testInfo.attach('companion-setting', { body, contentType: 'image/png' })
    await expect.poll(() => petPages(app!).length).toBe(0)
    await app.close()
    app = await launch(dataRoot)
    await openGeneralSettings(app)
    await openCompanionSettings(app)
    await expect
      .poll(() => inSettings(app!, "document.querySelector('[data-testid=companion-name]')?.value"))
      .toBe('CAI 原生伙伴')
  } finally {
    await app?.close()
    await fs.rm(dataRoot, { recursive: true, force: true })
  }
})

test('旧桌宠偏好在真实数据目录中迁移并保留备份', /**
 * 启动前以旧数据形态预置设置，验证首次启动的真实迁移路径与原始备份。
 * @returns 迁移验证完成后的 Promise。
 */ async () => {
  test.setTimeout(180_000)
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-companion-migration-'))
  let app: ElectronApplication | undefined
  try {
    // 旧库升级时不存在迁移记录：直接预置旧 settings-general，不先启动再删记录。
    await seedLegacySettings(dataRoot, {
      floatingBallEnabled: false,
      desktopPet: {
        version: 1,
        mode: 'pet',
        petId: 'builtin-default',
        size: 'small',
        paused: true,
        aiReactions: false,
        lookEnabled: false
      },
      floatingBallPosition: { x: 100, y: 100 }
    })
    app = await launch(dataRoot)
    await openGeneralSettings(app)
    const migrated = await inSettings(app, "window.ztools.internal.dbGet('settings-general')")
    expect(migrated.desktopPet).toMatchObject({
      petId: 'dsh-pet',
      paused: true
    })
    // aiReactions 已退役：旧数据可读入，但迁移后的活跃配置不得保留该键。
    expect(migrated.desktopPet).not.toHaveProperty('aiReactions')
    expect(migrated.desktopCompanionMigration.previousDesktopPet.aiReactions).toBe(false)
    expect(migrated.floatingBallEnabled).toBe(false)
    expect(migrated.desktopCompanionMigration.previousDesktopPet.petId).toBe('builtin-default')
    await openCompanionSettings(app)
    const after = await inSettings(app, "window.ztools.internal.dbGet('settings-general')")
    expect(after.desktopCompanionMigration.geometryStatus).toBe('applied')
    const config = await inSettings(app, 'window.ztools.internal.getCompanionConfiguration()')
    expect(config.config.main.pets[0].size).toBe(228)
    await expect.poll(() => petPages(app!).length).toBe(0)
  } finally {
    await app?.close()
    await fs.rm(dataRoot, { recursive: true, force: true })
  }
})
