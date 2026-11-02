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
import http from 'node:http'

const root = path.resolve(__dirname, '../..')
const settingUrl = 'http://127.0.0.1:15177'

/**
 * 创建仅监听本机的 OpenAI SSE 替代服务，不使用真实凭据或外部模型。
 * @returns 服务、捕获请求和本机基础 URL。
 */
async function mockProvider(): Promise<{
  server: http.Server
  requests: Array<{ method: string | undefined; url: string | undefined; body: any }>
  apiUrl: string
}> {
  const requests: Array<{ method: string | undefined; url: string | undefined; body: any }> = []
  const server = http.createServer(
    /**
     * 记录真实供应商协议请求并返回区分推理与正文的 SSE。
     * @param request 本机 HTTP 请求。
     * @param response 本机 HTTP 响应。
     * @returns 无返回值。
     */
    (request, response) => {
      let body = ''
      request.on(
        'data',
        /**
         * 积累仅由隔离应用发出的测试正文。
         * @param chunk 请求数据片段。
         * @returns 无返回值。
         */
        (chunk) => {
          body += chunk.toString()
        }
      )
      request.on(
        'end',
        /**
         * 完整记录路由后交付确定性的流式正文。
         * @returns 无返回值。
         */
        () => {
          requests.push({ method: request.method, url: request.url, body: JSON.parse(body) })
          response.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache'
          })
          response.write(
            `data: ${JSON.stringify({ id: 'dsh-local', choices: [{ index: 0, delta: { reasoning_content: '隐藏的测试推理' } }] })}\n\n`
          )
          response.write(
            `data: ${JSON.stringify({ id: 'dsh-local', choices: [{ index: 0, delta: { content: '<b>放稳啦</b>' } }] })}\n\n`
          )
          response.end(
            `data: ${JSON.stringify({ id: 'dsh-local', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
          )
        }
      )
    }
  )
  await new Promise<void>(
    /**
     * 等待随机本机端口就绪。
     * @param resolve 服务开始监听回调。
     * @param reject 监听失败回调。
     * @returns 无返回值。
     */
    (resolve, reject) => {
      server.once('error', reject)
      server.listen(
        0,
        '127.0.0.1',
        /**
         * 交付本机服务就绪。
         * @returns 无返回值。
         */
        () => resolve()
      )
    }
  )
  const address = server.address() as { port: number }
  return { server, requests, apiUrl: `http://127.0.0.1:${address.port}/v1` }
}

/**
 * 从源码启动隔离实例，不读取真实的新旧用户数据。
 * @param dataRoot 测试专属数据目录。
 * @returns 已连接的 Electron 实例。
 */
async function launch(dataRoot: string): Promise<ElectronApplication> {
  const legacy = path.join(dataRoot, 'legacy')
  await fs.mkdir(legacy, { recursive: true })
  const app = await electron.launch({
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
  await app.firstWindow()
  await app.evaluate(
    /**
     * 控制隔离实例的系统输入来源，保留真实宿主采样和识别。
     * @param api Electron 主进程 API。
     * @returns 无返回值。
     */
    ({ screen, powerMonitor }) => {
      ;(screen as any).__dshCursor = { x: -10000, y: -10000 }
      /**
       * 返回测试光标，避免用户鼠标干扰拖动。
       * @returns 测试 DIP 坐标。
       */
      screen.getCursorScreenPoint = () => (screen as any).__dshCursor
      /**
       * 交互专项固定系统不空闲。
       * @returns 空闲秒数零。
       */
      powerMonitor.getSystemIdleTime = () => 0
    }
  )
  return app
}

/**
 * 在设置插件真实 WebContentsView 中执行脚本。
 * @param app 隔离实例。
 * @param source 页面脚本。
 * @returns 页面结果，尚未加载时返回 null。
 */
async function settings(app: ElectronApplication, source: string): Promise<any> {
  return app.evaluate(
    /**
     * 通过开发服务 URL 识别设置页面。
     * @param api Electron 主进程 API。
     * @param source 待执行脚本。
     * @returns 设置页脚本结果。
     */
    async ({ webContents }, source) => {
      const contents = webContents.getAllWebContents().find(
        /**
         * 识别设置插件。
         * @param item 当前 WebContents。
         * @returns 是否匹配。
         */
        (item) => item.getURL().startsWith('http://127.0.0.1:15177')
      )
      if (!contents || contents.isLoading()) return null
      return contents.executeJavaScript(source)
    },
    source
  )
}

/**
 * 根据入口等待窗口，避免重建时误用旧页面。
 * @param app 隔离实例。
 * @param filename 页面入口名。
 * @returns 已完成素材加载的宠物页或宿主页。
 * @throws 目标页面未出现时断言失败。
 */
async function pageFor(app: ElectronApplication, filename: string): Promise<Page> {
  let page: Page | undefined
  await expect
    .poll(
      /**
       * 查询当前窗口集合。
       * @returns 是否存在目标页面。
       */
      () => {
        page = app.windows().find(
          /**
           * 匹配当前存活页面。
           * @param item 窗口页面。
           * @returns 是否为目标页面。
           */
          (item) => !item.isClosed() && item.url().includes(filename)
        )
        return !!page
      }
    )
    .toBe(true)
  if (filename.includes('pet.html'))
    await expect(page!.locator('#pet')).toHaveAttribute('data-ready', 'true')
  return page!
}

/**
 * 通过实际宿主搜索打开通用设置，等待正文加载。
 * @param app 隔离实例。
 * @returns 设置正文可用后的 Promise。
 */
async function openSettings(app: ElectronApplication): Promise<void> {
  const main = await pageFor(app, 'index.html')
  await expect(main.locator('.search-input')).toBeVisible()
  await main.locator('.search-input').fill('通用设置')
  await main.locator('.app-item, .list-item').filter({ hasText: '通用设置' }).first().click()
  await expect
    .poll(
      /**
       * 等待设置正文，侧栏提前出现不代表表单已加载。
       * @returns 设置正文文本。
       */
      () => settings(app, 'document.body.innerText')
    )
    .toContain('小屁豚 · 桌面宠物')
}

/**
 * 经真实 Vue 表单的 change 事件更改角色或开关。
 * @param app 隔离实例。
 * @param label 设置行的主标签。
 * @param value select 值或 checkbox 状态。
 * @returns 表单事件交付完成后的 Promise。
 */
async function changeSetting(
  app: ElectronApplication,
  label: string,
  value: string | boolean
): Promise<void> {
  await settings(
    app,
    `(() => {
    const row = [...document.querySelectorAll('.setting-item')].find(item =>
      [...item.querySelectorAll('.setting-label > span')].some(span => span.textContent.trim() === ${JSON.stringify(label)}))
    const control = row?.querySelector('select, input[type="checkbox"]')
    if (!control || control.disabled) throw new Error('设置控件不可用: ' + ${JSON.stringify(label)})
    if (control instanceof HTMLSelectElement) control.value = ${JSON.stringify(value)}
    else control.checked = ${JSON.stringify(value)}
    control.dispatchEvent(new Event('change', { bubbles: true }))
  })()`
  )
  await expect
    .poll(
      /**
       * 等待 Vue 的异步保存完成再交付下一次设置操作。
       * @returns 目标表单是否已恢复可操作。
       */
      () =>
        settings(
          app,
          `(() => {
      const row = [...document.querySelectorAll('.setting-item')].find(item =>
        [...item.querySelectorAll('.setting-label > span')].some(span => span.textContent.trim() === ${JSON.stringify(label)}))
      const control = row?.querySelector('select, input[type="checkbox"]')
      return Boolean(control && !control.disabled)
    })()`
        )
    )
    .toBe(true)
}

/**
 * 读取窗口真实边界或设置测试光标。
 * @param app 隔离实例。
 * @param point 可选的绝对测试光标位置。
 * @returns 当前 dsh-pet 的原生窗口边界。
 * @throws dsh-pet 窗口不存在时抛错。
 */
async function bounds(
  app: ElectronApplication,
  point?: { x: number; y: number }
): Promise<{ x: number; y: number; width: number; height: number }> {
  return app.evaluate(
    /**
     * 更新输入来源并读取宠物原生窗口。
     * @param api Electron API。
     * @param point 可选光标位置。
     * @returns 窗口边界。
     * @throws 宠物窗口不存在时抛错。
     */
    ({ BrowserWindow, screen }, point) => {
      if (point) (screen as any).__dshCursor = point
      const win = BrowserWindow.getAllWindows().find(
        /**
         * 定位 dsh-pet 原生窗口。
         * @param item 当前窗口。
         * @returns 是否匹配。
         */
        (item) => item.webContents.getURL().includes('dsh-pet.html')
      )
      if (!win) throw new Error('dsh-pet 窗口不存在')
      return win.getBounds()
    },
    point
  )
}

/**
 * 通过真实页面处理器派发拖拽手势；不代表鼠标硬件验收。
 * @param pet 宠物页面。
 * @param type 指针阶段。
 * @param point 屏幕坐标。
 * @returns 事件交付完成后的 Promise。
 */
async function pointer(pet: Page, type: string, point: { x: number; y: number }): Promise<void> {
  await pet.evaluate(
    /**
     * 合成事件仅替代原生捕获，保留 renderer 到主进程的完整手势路由。
     * @param input 指针阶段和屏幕位置。
     * @returns 无返回值。
     */
    (input) => {
      const surface = document.querySelector<HTMLElement>('#surface')!
      /**
       * 合成指针没有系统捕获。
       * @returns 无返回值。
       */
      surface.setPointerCapture = () => {}
      /**
       * 避免调用合成指针不支持的释放 API。
       * @returns 没有原生捕获。
       */
      surface.hasPointerCapture = () => false
      surface.dispatchEvent(
        new PointerEvent(input.type, {
          bubbles: true,
          cancelable: true,
          pointerId: 916,
          button: 0,
          screenX: input.point.x,
          screenY: input.point.y
        })
      )
    },
    { type, point }
  )
}

/**
 * 保存当前可见画布，用于验证运动或暂停后的像素。
 * @param pet 宠物页面。
 * @returns PNG 数据 URL。
 */
async function pixels(pet: Page): Promise<string> {
  return pet.locator('#pet').evaluate(
    /**
     * 读取真实画布，不依赖动作标签推断画面。
     * @param node 宠物画布。
     * @returns 当前 PNG。
     */
    (node) => (node as HTMLCanvasElement).toDataURL()
  )
}

/**
 * 读取对真实 setIgnoreMouseEvents 调用的旁路观察值。
 * @param app 隔离实例。
 * @returns 宿主最近提交的穿透状态。
 */
async function ignored(app: ElectronApplication): Promise<boolean | undefined> {
  return app.evaluate(
    /**
     * 读取宠物窗口的测试观察值，不改变宿主判定。
     * @param api Electron API。
     * @returns 最近实际穿透设置。
     */
    ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(
        /**
         * 识别 dsh-pet 窗口。
         * @param item 当前窗口。
         * @returns 是否匹配。
         */
        (item) => item.webContents.getURL().includes('dsh-pet.html')
      )
      return (win as any)?.__dshIgnored
    }
  )
}

test('dsh-pet 真实媒体、设置切换、暂停、拖动自然反馈和持久化' /**
 * 验证源码 Electron 的真实媒体与设置集成，AI 默认关闭。
 * @param fixtures Playwright 夹具。
 * @param testInfo 截图输出上下文。
 * @returns 集成验证完成后的 Promise。
 */, async ({}, testInfo) => {
  test.setTimeout(240_000)
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-dsh-pet-'))
  const mock = await mockProvider()
  let app: ElectronApplication | undefined
  try {
    app = await launch(data)
    // file 媒体不保证出现在 Resource Timing；在角色创建前记录真实本地请求。
    const mediaRequests: string[] = []
    await app.context().addInitScript(
      /**
       * 旁路记录 detached 视频实际赋值的原生 src，播放和解码仍完全使用浏览器实现。
       * @returns 无返回值。
       */
      () => {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!
        Object.defineProperty(HTMLMediaElement.prototype, 'src', {
          ...descriptor,
          /**
           * 委托原生 setter 后记录原生 getter 返回的真实 URL。
           * @param value 播放器指定的媒体地址。
           * @returns 无返回值。
           */
          set(this: HTMLMediaElement, value: string): void {
            descriptor.set!.call(this, value)
            const url = descriptor.get!.call(this) as string
            if (url.startsWith('file:') && /\.webm(?:[?#]|$)/.test(url)) {
              ;((window as any).__dshMediaSources ??= []).push(url)
            }
          }
        })
      }
    )
    app.context().on(
      'request',
      /**
       * 仅保存 Electron 实际请求的本地 WebM，避免用其他资源代替媒体证据。
       * @param request 实际浏览器资源请求。
       * @returns 无返回值。
       */
      (request) => {
        const url = request.url()
        if (url.startsWith('file:') && /\.webm(?:[?#]|$)/.test(url)) mediaRequests.push(url)
      }
    )
    await openSettings(app)
    // 用正式供应商保存入口写隔离数据，验证桌宠复用现有 provider 路由。
    expect(
      await settings(
        app,
        `window.ztools.internal.aiProviders.add(${JSON.stringify({
          name: 'Dsh local mock',
          apiUrl: mock.apiUrl,
          apiKey: 'test-key',
          apiFormat: 'openai-chat',
          selectedModels: [{ modelId: 'mock-model', reasoning: false }]
        })})`
      )
    ).toMatchObject({ success: true })
    expect(await settings(app, 'window.ztools.internal.getDesktopPetConfig()')).toMatchObject({
      config: { petId: 'builtin-default', aiReactions: false, paused: false }
    })
    // 所有写入经隔离设置插件，角色选择使用真实 Vue 表单事件。
    await changeSetting(app, '显示桌面宠物', true)
    await pageFor(app, 'desktop-pet.html')
    await changeSetting(app, '宠物角色', 'dsh-pet')
    let pet = await pageFor(app, 'dsh-pet.html')
    let canvas = pet.locator('#pet')
    await expect(canvas).toHaveAttribute('data-action', 'idle')
    await expect(pet.locator('button, input, textarea, [contenteditable="true"]')).toHaveCount(0)
    expect(await settings(app, 'window.ztools.internal.getDesktopPetConfig()')).toMatchObject({
      config: { petId: 'dsh-pet', aiReactions: false },
      error: null
    })
    expect(await settings(app, 'document.body.innerText')).toContain('CAI.Tools 已启用的模型')
    // 开关只验证设置持久化；交互前关闭，整个测试不请求任何模型。
    await changeSetting(app, 'AI 短反馈', true)
    expect(await settings(app, 'window.ztools.internal.getDesktopPetConfig()')).toMatchObject({
      config: { aiReactions: true }
    })
    await changeSetting(app, 'AI 短反馈', false)
    expect(await settings(app, 'window.ztools.internal.getDesktopPetConfig()')).toMatchObject({
      config: { aiReactions: false }
    })
    const initial = await bounds(app)
    expect(initial).toMatchObject({ width: 342, height: 192 })

    // 独立测量实际画布 alpha，防止 data-ready 提前但媒体空白或背景不透明。
    const alpha = await canvas.evaluate(
      /**
       * 测量主体和透明区域，同时保留真实素材下载 URL。
       * @param node 宠物画布。
       * @returns alpha 面积和 WebM URL。
       */
      (node) => {
        const canvas = node as HTMLCanvasElement
        const bytes = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data
        let opaque = 0,
          transparent = 0
        const center = { x: canvas.width / 2, y: canvas.height / 2 }
        let solid = { ...center },
          distance = Infinity
        for (let i = 3; i < bytes.length; i += 4) {
          if (bytes[i] > 16) opaque++
          if (bytes[i] === 0) transparent++
          const x = ((i - 3) / 4) % canvas.width,
            y = Math.floor((i - 3) / 4 / canvas.width)
          const nextDistance = Math.hypot(x - center.x, y - center.y)
          if (bytes[i] === 255 && nextDistance < distance) {
            solid = { x, y }
            distance = nextDistance
          }
        }
        return {
          opaque,
          transparent,
          width: canvas.width,
          height: canvas.height,
          solid,
          cornerAlpha: bytes[3]
        }
      }
    )
    expect(alpha).toMatchObject({ width: 640, height: 360 })
    expect(alpha.opaque).toBeGreaterThan(1000)
    expect(alpha.transparent).toBeGreaterThan(1000)
    expect(alpha.cornerAlpha).toBe(0)
    const mediaSources: string[] = await pet.evaluate(
      /**
       * 读取本宠物页播放器实际设置的媒体地址，不依赖资源计时支持。
       * @returns 已观察到的真实本地媒体 URL。
       */
      () => (window as any).__dshMediaSources ?? []
    )
    await testInfo.attach('actual-media-requests', {
      body: JSON.stringify({ requests: mediaRequests, srcAssignments: mediaSources }, null, 2),
      contentType: 'application/json'
    })
    const media = mediaRequests[0] ?? mediaSources[0]
    expect(media).toMatch(/^file:.*\.webm/)
    await app.evaluate(
      /**
       * 只旁路记录宿主对原生穿透 API 的调用，仍执行真实 API。
       * @param api Electron API。
       * @returns 无返回值。
       */
      ({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find(
          /**
           * 定位宠物窗口。
           * @param item 当前窗口。
           * @returns 是否匹配。
           */
          (item) => item.webContents.getURL().includes('dsh-pet.html')
        )!
        const original = win.setIgnoreMouseEvents.bind(win)
        /**
         * 记录穿透状态，同时保留操作系统调用。
         * @param ignore 是否穿透。
         * @param options Electron 原生穿透选项。
         * @returns 无返回值。
         */
        win.setIgnoreMouseEvents = (ignore, options) => {
          ;(win as any).__dshIgnored = ignore
          original(ignore, options)
        }
      }
    )
    const solidPoint = {
      x: Math.round(initial.x + (alpha.solid.x * initial.width) / alpha.width),
      y: Math.round(initial.y + (alpha.solid.y * initial.height) / alpha.height)
    }
    await bounds(app, solidPoint)
    await expect
      .poll(
        /**
         * 主体 alpha 命中应接收鼠标。
         * @returns 当前真实穿透设置。
         */
        () => ignored(app!)
      )
      .toBe(false)
    await bounds(app, { x: initial.x + 1, y: initial.y + 1 })
    await expect
      .poll(
        /**
         * 当前视频的透明角落应穿透。
         * @returns 当前真实穿透设置。
         */
        () => ignored(app!)
      )
      .toBe(true)
    await bounds(app, { x: -10000, y: -10000 })
    const metadata = await pet.evaluate(
      /**
       * 用浏览器独立解码实际请求的原文件，核对尺寸与解码状态。
       * @param url 实际媒体 URL。
       * @returns 媒体尺寸与时长。
       */
      async (url) => {
        const video = document.createElement('video')
        video.muted = true
        try {
          await new Promise<void>(
            /**
             * 等待真实首帧解码，失败直接拒绝。
             * @param resolve 首帧完成回调。
             * @param reject 解码错误回调。
             * @returns 无返回值。
             */
            (resolve, reject) => {
              video.addEventListener(
                'loadeddata',
                /**
                 * 交付首帧完成。
                 * @returns 无返回值。
                 */
                () => resolve(),
                { once: true }
              )
              video.addEventListener(
                'error',
                /**
                 * 将真实解码错误交给测试。
                 * @returns 无返回值。
                 */
                () => reject(new Error('WebM 解码失败')),
                { once: true }
              )
              video.src = url!
              video.load()
            }
          )
          return { width: video.videoWidth, height: video.videoHeight, duration: video.duration }
        } finally {
          video.pause()
          video.removeAttribute('src')
          video.load()
        }
      },
      media
    )
    expect(metadata).toMatchObject({ width: 640, height: 360 })
    expect(metadata.duration).toBeGreaterThan(0)
    const idlePixels = await pixels(pet)
    await expect
      .poll(
        /**
         * 实际像素变化才证明动画在运行。
         * @returns 当前画布 PNG。
         */
        () => pixels(pet)
      )
      .not.toBe(idlePixels)
    await pet.screenshot({ path: testInfo.outputPath('dsh-idle.png') })

    // 暂停必须冻结画面，重载后仍应加载可见静帧并保持暂停。
    await changeSetting(app, '暂停动画', true)
    await expect(canvas).toHaveAttribute('data-paused', 'true')
    const frozen = await pixels(pet)
    await pet.waitForTimeout(450)
    expect(await pixels(pet)).toBe(frozen)
    await pet.reload()
    await expect(canvas).toHaveAttribute('data-ready', 'true')
    await expect(canvas).toHaveAttribute('data-paused', 'true')
    await pet.screenshot({ path: testInfo.outputPath('dsh-paused-reloaded.png') })
    await changeSetting(app, '暂停动画', false)
    await expect(canvas).toHaveAttribute('data-paused', 'false')

    // 不注入 desktop-pet:natural，拖动经页面处理器、IPC、真实窗口移动再产生 settle。
    const start = { x: initial.x + 75, y: initial.y + 100 }
    await bounds(app, start)
    await pointer(pet, 'pointerdown', start)
    const moved = { x: start.x - 45, y: start.y - 30 }
    await pointer(pet, 'pointermove', moved)
    await bounds(app, moved)
    await expect(canvas).toHaveAttribute('data-action', 'dragging')
    await expect
      .poll(
        /**
         * 等待宿主的原生拖动采样实际移动窗口。
         * @returns 当前横坐标。
         */
        async () => (await bounds(app!)).x
      )
      .not.toBe(initial.x)
    await pointer(pet, 'pointerup', moved)
    await expect(canvas).toHaveAttribute('data-natural', 'settle')
    await expect(canvas).toHaveAttribute('data-action', 'waiting')
    const released = await bounds(app)
    await pet.screenshot({ path: testInfo.outputPath('dsh-natural-settle.png') })
    await expect(canvas).toHaveAttribute('data-action', 'idle')
    expect(await bounds(app)).toEqual(released)
    await expect(pet.locator('#bubble')).toBeHidden()

    // 轨迹由主进程真实时钟连续交付，避免跨 DevTools 往返把一次手势拉长成无效停顿。
    await expect(canvas).toHaveAttribute('data-frame', '0')
    const strokeTiming = await app.evaluate(
      /**
       * 仅替换系统光标来源，主进程原有采样、alpha 命中和识别器继续执行。
       * @param api Electron 主进程 API。
       * @param geometry 宠物实际原生边界。
       * @returns 各轨迹点的实际交付时间，供验证手势满足时序要求。
       */
      async ({ screen }, geometry) => {
        const delivered: Array<{ x: number; at: number }> = []
        const started = performance.now()
        for (const x of [82, 92, 102, 110, 100, 90, 82, 92, 102, 110]) {
          ;(screen as any).__dshCursor = {
            x: Math.round(geometry.x + (x * geometry.width) / 192),
            y: Math.round(geometry.y + (80 * geometry.height) / 256)
          }
          delivered.push({ x, at: performance.now() - started })
          await new Promise<void>(
            /**
             * 让系统采样读取当前点，计时不经 renderer 或外部驱动往返。
             * @param resolve 当前点保持结束回调。
             * @returns 无返回值。
             */
            (resolve) => {
              setTimeout(resolve, 90)
            }
          )
        }
        return delivered
      },
      released
    )
    await testInfo.attach('stroke-timing.json', {
      body: JSON.stringify(strokeTiming, null, 2),
      contentType: 'application/json'
    })
    expect(strokeTiming.at(-1)!.at).toBeLessThan(1800)
    expect(strokeTiming.at(-1)!.at).toBeGreaterThanOrEqual(400)
    for (let index = 1; index < strokeTiming.length; index++)
      expect(strokeTiming[index].at - strokeTiming[index - 1].at).toBeLessThanOrEqual(250)
    await expect(canvas).toHaveAttribute('data-natural', 'stroke')
    await pet.screenshot({ path: testInfo.outputPath('dsh-natural-stroke.png') })
    await bounds(app, { x: -10000, y: -10000 })
    await expect(canvas).toHaveAttribute('data-action', 'idle')
    expect(mock.requests).toHaveLength(0)

    // 往返旧角色时重建页面并保留位置；再次启动也只使用临时数据。
    await changeSetting(app, '宠物角色', 'builtin-default')
    const oldPet = await pageFor(app, 'desktop-pet.html')
    await expect(oldPet.locator('#pet')).toHaveAttribute('data-action', 'idle')
    expect(pet.isClosed()).toBe(true)
    await changeSetting(app, '宠物角色', 'dsh-pet')
    pet = await pageFor(app, 'dsh-pet.html')
    canvas = pet.locator('#pet')
    expect(await bounds(app)).toEqual(released)
    // 新角色实例重置自然事件生命周期，开启 AI 后走真实拖动确认与现有供应商传输。
    await changeSetting(app, 'AI 短反馈', true)
    const aiStart = { x: released.x + 75, y: released.y + 100 }
    const aiMoved = { x: aiStart.x + 20, y: aiStart.y + 15 }
    await bounds(app, aiStart)
    await pointer(pet, 'pointerdown', aiStart)
    await pointer(pet, 'pointermove', aiMoved)
    await bounds(app, aiMoved)
    await expect(canvas).toHaveAttribute('data-action', 'dragging')
    await expect
      .poll(
        /**
         * 等待第二次真实宿主移动后才释放拖动。
         * @returns 当前横坐标。
         */
        async () => (await bounds(app!)).x
      )
      .not.toBe(released.x)
    await pointer(pet, 'pointerup', aiMoved)
    await expect(pet.locator('#bubble')).toHaveText('放稳啦')
    await expect(pet.locator('#bubble b')).toHaveCount(0)
    await expect(pet.locator('#bubble')).toBeVisible()
    expect(mock.requests).toHaveLength(1)
    expect(mock.requests[0]).toMatchObject({
      method: 'POST',
      url: '/v1/chat/completions',
      body: { model: 'mock-model', stream: true }
    })
    expect(mock.requests[0].body.messages).toEqual([
      expect.objectContaining({ role: 'system' }),
      { role: 'user', content: '用户刚刚把你放稳在桌面上。' }
    ])
    await pet.screenshot({ path: testInfo.outputPath('dsh-ai-provider-reaction.png') })
    await changeSetting(app, 'AI 短反馈', false)
    const aiReleased = await bounds(app)
    await changeSetting(app, '显示桌面宠物', false)
    await expect
      .poll(
        /**
         * 关闭设置必须销毁宠物页面。
         * @returns 页面是否已关闭。
         */
        () => pet.isClosed()
      )
      .toBe(true)
    await app.close()
    app = undefined
    app = await launch(data)
    await openSettings(app)
    expect(await settings(app, 'window.ztools.internal.getDesktopPetConfig()')).toMatchObject({
      config: { petId: 'dsh-pet', aiReactions: false, paused: false }
    })
    expect(await settings(app, 'window.ztools.internal.getFloatingBallEnabled()')).toBe(false)
    await changeSetting(app, '显示桌面宠物', true)
    pet = await pageFor(app, 'dsh-pet.html')
    expect(await bounds(app)).toEqual(aiReleased)
    await expect(pet.locator('button, input, textarea')).toHaveCount(0)
  } finally {
    // 先关闭浮窗，避免 enabled 窗口的 close 拦截延迟进程退出。
    if (app) {
      await settings(app, 'window.ztools.internal.setFloatingBallEnabled(false)').catch(
        /**
         * 设置页已退出时继续释放 Electron。
         * @returns 无返回值。
         */
        () => undefined
      )
      await app.close()
    }
    await fs.rm(data, { recursive: true, force: true })
    mock.server.closeAllConnections()
    await new Promise<void>(
      /**
       * 清理本机替代服务，避免测试结束后占用端口。
       * @param resolve 关闭完成回调。
       * @returns 无返回值。
       */
      (resolve) =>
        mock.server.close(
          /**
           * 交付服务器关闭。
           * @returns 无返回值。
           */
          () => resolve()
        )
    )
  }
})
