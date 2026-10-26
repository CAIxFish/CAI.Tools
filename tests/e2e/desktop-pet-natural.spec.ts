import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type Page
} from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(__dirname, '../..')
const settingUrl = 'http://127.0.0.1:15177'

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
      ZTOOLS_DESKTOP_PET_IDLE_SCALE: '0.05',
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
          (page) => page.url().includes(filename)
        )
        return !!found
      }
    )
    .toBe(true)
  return found!
}

/**
 * 打开设置正文并启用桌宠。
 * @param app 隔离应用。
 * @returns 宠物页面。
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
    .toContain('小薄荷 · 桌面宠物')
  await settings(app, 'window.ztools.internal.setFloatingBallEnabled(true)')
  const pet = await pageFor(app, 'desktop-pet.html')
  await expect(pet.locator('#pet')).toHaveAttribute('data-ready', 'true')
  return pet
}

/**
 * 用素材坐标设置隔离实例的系统光标，真实采样、alpha 命中与识别器仍正常执行。
 * @param app 隔离应用。
 * @param x 素材水平坐标，可以在画布外。
 * @param y 素材垂直坐标。
 * @returns 更新后的绝对光标位置；画布外输入须等待真实采样读取后才返回。
 * @throws 画布外输入未被宿主采样时由断言抛错。
 */
async function cursor(
  app: ElectronApplication,
  x: number,
  y: number
): Promise<{ x: number; y: number }> {
  const absolute = await app.evaluate(
    /**
     * 换算 DIP 坐标并替换测试实例的系统采样输入。
     * @param electronApi Electron 模块。
     * @param point 素材坐标。
     * @returns 绝对光标位置。
     */
    ({ screen, BrowserWindow }, point) => {
      const win = BrowserWindow.getAllWindows().find(
        /**
         * 定位真实宠物窗口。
         * @param item 当前窗口。
         * @returns 是否为宠物。
         */
        (item) => item.webContents.getURL().includes('desktop-pet.html')
      )!
      const bounds = win.getBounds()
      const absolute = {
        x: Math.round(bounds.x + (point.x * bounds.width) / 192),
        y: Math.round(bounds.y + (point.y * bounds.height) / 256)
      }
      ;(screen as any).__naturalCursor = absolute
      return absolute
    },
    { x, y }
  )
  // 离开头部是识别器的中断边界，不能在下一次16/33ms采样前覆盖掉该输入。
  if (x < 0 || y < 0) {
    await expect
      .poll(
        /**
         * 确认宿主实际读取了当前测试光标，不直接调用采样器或识别器。
         * @returns 当前光标是否已被系统输入来源读取。
         */
        () =>
          app.evaluate(
            /**
             * 比较测试来源记录的最近读取对象和当前输入对象。
             * @param electronApi Electron 主进程模块。
             * @returns 是否已经发生真实读取。
             */
            ({ screen }) => (screen as any).__naturalLastRead === (screen as any).__naturalCursor
          ),
        { intervals: [10], timeout: 5000 }
      )
      .toBe(true)
  }
  return absolute
}

/**
 * 将固定路径按真实间隔交给主进程采样，不直接注入自然反馈事件。
 * @param app 隔离应用。
 * @param pet 宠物页面，仅用于真实时间间隔。
 * @param points 水平素材坐标序列。
 * @param y 固定垂直素材坐标。
 * @returns 路径执行结束的 Promise。
 */
async function motion(
  app: ElectronApplication,
  pet: Page,
  points: number[],
  y = 135
): Promise<void> {
  for (const x of points) {
    await cursor(app, x, y)
    // 70ms 让16/33ms的真实采样获取轨迹；不是跳过识别器的人工触发。
    await pet.waitForTimeout(70)
  }
}

/**
 * 读取宠物的真实原生边界。
 * @param app 隔离应用。
 * @returns 当前窗口边界。
 */
async function bounds(
  app: ElectronApplication
): Promise<{ x: number; y: number; width: number; height: number }> {
  return app.evaluate(
    /**
     * 找到宠物并读取原生窗口状态。
     * @param electronApi Electron 模块。
     * @returns 宠物边界。
     */
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find(
          /**
           * 排除宿主与设置窗口。
           * @param item 当前窗口。
           * @returns 是否为宠物。
           */
          (item) => item.webContents.getURL().includes('desktop-pet.html')
        )!
        .getBounds()
  )
}

/**
 * 派发与既有拖动 E2E 相同的页面指针事件，不视为真实鼠标硬件验收。
 * @param pet 宠物页面。
 * @param type 指针阶段。
 * @param point 绝对屏幕位置。
 * @returns 事件派发结束的 Promise。
 */
async function pointer(pet: Page, type: string, point: { x: number; y: number }): Promise<void> {
  await pet.evaluate(
    /**
     * 只替换合成事件无法取得的原生捕获，其余运行真实手势处理器。
     * @param input 指针阶段和位置。
     * @returns 无返回值。
     */
    (input) => {
      const surface = document.querySelector<HTMLElement>('#surface')!
      /**
       * 合成指针不持有真实系统捕获。
       * @returns 无返回值。
       */
      surface.setPointerCapture = () => {}
      /**
       * 防止合成捕获进入系统 API。
       * @returns 合成捕获不存在。
       */
      surface.hasPointerCapture = () => false
      surface.dispatchEvent(
        new PointerEvent(input.type, {
          bubbles: true,
          cancelable: true,
          pointerId: 914,
          button: 0,
          screenX: input.point.x,
          screenY: input.point.y
        })
      )
    },
    { type, point }
  )
}

test('自然动作：区域轻抚、冷却、放下、暂停、唤醒与重建清理' /**
 * 验证真实光标采样到呈现的完整路径，不添加按钮或调用 AI。
 * @param fixtures 测试夹具。
 * @param testInfo 截图输出位置。
 * @returns 完整验收结束的 Promise。
 */, async ({}, testInfo) => {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-pet-natural-'))
  let app: ElectronApplication | undefined
  try {
    app = await launch(data)
    await app.firstWindow()
    await app.evaluate(
      /**
       * 仅在测试实例控制系统输入源，初始光标远离宠物且无系统空闲。
       * @param electronApi Electron 模块。
       * @returns 无返回值。
       */
      ({ screen, powerMonitor }) => {
        ;(screen as any).__naturalCursor = { x: -10000, y: -10000 }
        /**
         * 提供固定测试光标。
         * @returns 测试系统光标位置。
         */
        screen.getCursorScreenPoint = () => {
          ;(screen as any).__naturalLastRead = (screen as any).__naturalCursor
          return (screen as any).__naturalCursor
        }
        ;(powerMonitor as any).__naturalIdleStart = null
        /**
         * 使用真实经过时间驱动空闲阶段，输入唤醒时归零。
         * @returns 合成系统空闲秒数。
         */
        powerMonitor.getSystemIdleTime = () =>
          (powerMonitor as any).__naturalIdleStart === null
            ? 0
            : (Date.now() - (powerMonitor as any).__naturalIdleStart) / 1000
      }
    )
    let pet = await enablePet(app)
    let canvas = pet.locator('#pet')
    await expect(canvas).toHaveAttribute('data-action', 'idle')
    await expect(pet.locator('button')).toHaveCount(0)
    const initial = await bounds(app)
    const path = [70, 90, 110, 130, 110, 90, 70, 90, 110, 130]
    // 一次经过、身体来回和透明区域不能被当作头部轻抚。
    await motion(app, pet, [70, 90, 110, 130])
    await cursor(app, -50, -50)
    await motion(app, pet, path, 195)
    await motion(app, pet, path, 20)
    expect(await canvas.getAttribute('data-natural-count')).toBeNull()
    // 快速隐藏/恢复也必须清空两段未完成的旧轨迹。
    await motion(app, pet, [70, 90, 110, 130, 110, 90, 70])
    await app.evaluate(
      /**
       * 在同一主进程回合隐藏并恢复，验证没有采样间隔保护也能中断轨迹。
       * @param electronApi Electron 模块。
       * @returns 无返回值。
       */
      ({ BrowserWindow }) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (win.webContents.getURL().includes('desktop-pet.html')) {
            win.hide()
            win.showInactive()
          }
        }
      }
    )
    await motion(app, pet, [90, 110, 130])
    expect(await canvas.getAttribute('data-natural-count')).toBeNull()
    await cursor(app, -50, -50)
    await motion(app, pet, path)
    await expect(canvas).toHaveAttribute('data-natural', 'stroke')
    await expect(canvas).toHaveAttribute('data-action', 'idle')
    await expect(canvas).toHaveAttribute('data-natural-count', '1')
    expect(await bounds(app)).toEqual(initial)
    await pet.screenshot({ path: testInfo.outputPath('natural-stroke.png') })
    await app.evaluate(
      /**
       * 即使浏览器可见性事件合并，宿主信号也必须清除正在显示的装饰。
       * @param electronApi Electron 模块。
       * @returns 无返回值。
       */
      ({ BrowserWindow }) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (win.webContents.getURL().includes('desktop-pet.html')) {
            win.hide()
            win.showInactive()
          }
        }
      }
    )
    await expect(canvas).toHaveAttribute('data-natural', '')
    await cursor(app, -50, -50)
    await expect(canvas).toHaveAttribute('data-action', 'idle')
    await motion(app, pet, path)
    await expect(canvas).toHaveAttribute('data-natural-count', '1')

    // 使用页面的实际拖动逻辑，释放后窗口必须保留位置，仅增加短暂光圈。
    const start = await cursor(app, 104, 170)
    await pointer(pet, 'pointerdown', start)
    const moved = { x: start.x - 40, y: start.y - 25 }
    await pointer(pet, 'pointermove', moved)
    await app.evaluate(
      /**
       * 移动系统采样光标，让宿主真实更新位置。
       * @param electronApi Electron 模块。
       * @param point 目标系统光标。
       * @returns 无返回值。
       */
      ({ screen }, point) => {
        ;(screen as any).__naturalCursor = point
      },
      moved
    )
    await expect
      .poll(
        /**
         * 等待真实窗口完成移动。
         * @returns 是否已改变位置。
         */
        async () => (await bounds(app!)).x !== initial.x
      )
      .toBe(true)
    await pointer(pet, 'pointerup', moved)
    await expect(canvas).toHaveAttribute('data-natural', 'settle')
    const released = await bounds(app)
    await pet.waitForTimeout(100)
    await pet.screenshot({ path: testInfo.outputPath('natural-settle.png') })
    await expect(canvas).toHaveAttribute('data-natural', '')
    expect(await bounds(app)).toEqual(released)

    const beforePaused = await canvas.getAttribute('data-natural-count')
    const mainVisible = await app.evaluate(
      /**
       * 记录单击可能切换的宿主可见性。
       * @param electronApi Electron 模块。
       * @returns 主窗口是否可见。
       */
      ({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .find(
            /**
             * 定位主程序窗口。
             * @param win 当前窗口。
             * @returns 是否为主程序。
             */
            (win) => win.webContents.getURL().includes('/index.html')
          )!
          .isVisible()
    )
    const clickPoint = await cursor(app, 104, 170)
    await pointer(pet, 'pointerdown', clickPoint)
    await pointer(pet, 'pointerup', clickPoint)
    await settings(
      app,
      `(async () => { const value = await window.ztools.internal.getDesktopPetConfig(); return window.ztools.internal.setDesktopPetConfig({ ...value.config, paused: true }) })()`
    )
    await expect(canvas).toHaveAttribute('data-paused', 'true')
    await pet.waitForTimeout(350)
    expect(
      await app.evaluate(
        /**
         * 暂停必须取消迟到单击，不能在300ms后切换宿主。
         * @param electronApi Electron 模块。
         * @returns 主窗口可见性。
         */
        ({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find(
              /**
               * 定位主窗口。
               * @param win 当前窗口。
               * @returns 是否为主窗口。
               */
              (win) => win.webContents.getURL().includes('/index.html')
            )!
            .isVisible()
      )
    ).toBe(mainVisible)
    await motion(app, pet, path)
    await expect(canvas).toHaveAttribute('data-natural-count', beforePaused!)
    await settings(
      app,
      `(async () => { const value = await window.ztools.internal.getDesktopPetConfig(); return window.ztools.internal.setDesktopPetConfig({ ...value.config, paused: false }) })()`
    )
    await cursor(app, -50, -50)
    await app.evaluate(
      /**
       * 开始合成系统空闲，使原有三杯咖啡和睡眠状态机实际运行。
       * @param electronApi Electron 模块。
       * @returns 无返回值。
       */
      ({ powerMonitor }) => {
        ;(powerMonitor as any).__naturalIdleStart = Date.now()
      }
    )
    await expect(canvas).toHaveAttribute('data-action', 'sleeping', { timeout: 20000 })
    await app.evaluate(
      /**
       * 系统活动归零，模拟用户从睡眠状态回来。
       * @param electronApi Electron 模块。
       * @returns 无返回值。
       */
      ({ powerMonitor }) => {
        ;(powerMonitor as any).__naturalIdleStart = null
      }
    )
    await expect(canvas).toHaveAttribute('data-natural', 'wake')
    await pet.waitForTimeout(120)
    await pet.screenshot({ path: testInfo.outputPath('natural-wake.png') })
    await expect(canvas).toHaveAttribute('data-action', 'idle')

    // 新窗口应有独立订阅/冷却；旧轨迹和装饰不应跨窗口恢复。
    await settings(app, 'window.ztools.internal.setFloatingBallEnabled(false)')
    await settings(app, 'window.ztools.internal.setFloatingBallEnabled(true)')
    pet = await pageFor(app, 'desktop-pet.html')
    canvas = pet.locator('#pet')
    await expect(canvas).toHaveAttribute('data-ready', 'true')
    expect(await canvas.getAttribute('data-natural-count')).toBeNull()
    await motion(app, pet, path)
    await expect(canvas).toHaveAttribute('data-natural-count', '1')
    expect(
      app.windows().some(
        /**
         * 禁止自然动作恢复文字聊天窗口。
         * @param page 当前页面。
         * @returns 是否存在已移除面板。
         */
        (page) => page.url().includes('desktop-pet-companion.html')
      )
    ).toBe(false)
  } finally {
    await app?.close()
    await fs.rm(data, { recursive: true, force: true })
  }
})
