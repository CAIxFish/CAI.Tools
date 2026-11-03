'use strict'
const {
  BrowserWindow,
  ipcMain,
  screen,
  session,
  shell,
  nativeImage,
  Tray,
  Menu
} = require('electron')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { mkdir, writeFile } = require('node:fs/promises')
const { createHash } = require('node:crypto')

/**
 * 在 CAI 进程内装配完整桌宠，所有窗口、请求和监听由本次实例持有。
 * @param {object} options 资源根、隔离数据根、模型包装器和语音服务。
 * @returns {Promise<object>} 设置入口、可见性控制与清理函数。
 * @throws 资源缺失、服务启动或窗口初始化失败时抛错。
 */
async function start(options) {
  const root = options.root
  const helperDir = join(root, 'runtime', 'electron-helper')
  const upstream = await import(pathToFileURL(join(root, 'lib', 'host.mjs')).href)
  // 只改本模块使用的环境变量，不接触 DSH_HOME 或应用级身份与 Chromium 开关。
  const names = ['CAI_DESKTOP_PET_HOME', 'DSH_PET_IN_PROCESS', 'DSH_PET_CONFIG_URL', 'DSH_PET_PETS']
  const previous = new Map(names.map((name) => [name, process.env[name]]))
  process.env.CAI_DESKTOP_PET_HOME = options.home
  process.env.DSH_PET_IN_PROCESS = '1'
  const logger = console
  const security = upstream.createRequestSecurity()
  const imageRoot = join(options.home, 'dsh-pet', 'images')
  /**
   * 仅解析本模块生成的内容哈希，拒绝外部文件路径。
   * @param {string} id 附件内容哈希。
   * @returns {string|undefined} 隔离目录内的图片路径。
   */
  const imagePath = (id) =>
    /^sha256:[a-f0-9]{64}$/.test(id) ? join(imageRoot, id.slice(7)) : undefined
  let ai
  let context
  let server
  let windows
  let settingsWindow
  let tray
  let stopped = false
  let paused = false
  const disposers = []
  const petSession = session.fromPartition('cai-full-desktop-pet')
  const paths = upstream.configPathsFor(root, options.home)
  /**
   * 按窗口对象集合验证 IPC 发送者，子 frame 与其他插件不得操作宠物窗口。
   * @param {object} event Electron IPC 事件。
   * @returns {boolean} 是否为当前宠物顶层页面。
   */
  const authorized = (event) =>
    !!windows &&
    event.senderFrame === event.sender.mainFrame &&
    [...windows.state.windows.values()].some(
      (win) => !win.isDestroyed() && win.webContents === event.sender
    )
  /**
   * 复用上游窗口实现并强制使用隔离 session 与沙箱。
   * @param {object} config 上游窗口参数。
   * @returns {BrowserWindow} CAI 管理的宠物窗口。
   */
  class PetWindow extends BrowserWindow {
    /**
     * 创建受限宠物窗口并在页面就绪后恢复暂停偏好。
     * @param {object} config 上游窗口配置。
     * @returns {PetWindow} 新的宠物窗口。
     */
    constructor(config) {
      super({
        ...config,
        webPreferences: {
          ...config.webPreferences,
          session: petSession,
          sandbox: true,
          nodeIntegration: false,
          contextIsolation: true
        }
      })
      this.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      this.webContents.on('will-navigate', (event) => event.preventDefault())
      this.webContents.on('did-finish-load', () => applyPause(this))
    }
  }
  /**
   * 从当前配置构建桌面宠物清单；窗口标识与配置保持一致。
   * @returns {void} 无返回值。
   */
  const updatePets = () => {
    const pets = upstream
      .flattenPetList(upstream.readAllConfig(paths))
      .filter((pet) => pet.display === 'desktop' || pet.display === 'both')
      .map((pet) => ({ id: String(pet.id), size: Number(pet.size) }))
    process.env.DSH_PET_PETS = JSON.stringify(pets)
  }
  /**
   * 只在本模块设置页承载完整配置，不将访问令牌交给外部网站。
   * @returns {void} 无返回值。
   */
  const openSettings = () => {
    if (stopped || !server) return
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.show()
      settingsWindow.focus()
      return
    }
    settingsWindow = new BrowserWindow({
      width: 1060,
      height: 800,
      title: '蓝色大肥鱼 · 桌宠设置',
      webPreferences: {
        session: petSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })
    settingsWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    settingsWindow.on(
      'closed',
      /**
       * 释放已关闭设置页的引用，后续媒体请求不得访问销毁的 webContents。
       * @returns {void} 无返回值。
       */
      () => {
        settingsWindow = null
      }
    )
    settingsWindow.webContents.on('will-navigate', (event, url) => {
      if (new URL(url).origin !== `http://127.0.0.1:${server.port}`) event.preventDefault()
    })
    void settingsWindow.loadURL(
      security.authenticatedUrl(`http://127.0.0.1:${server.port}/standalone-ai/`)
    )
  }
  /**
   * 将暂停接到上游冻结机制，重建页面后仍按最新偏好恢复。
   * @param {BrowserWindow} win 本实例的宠物窗口。
   * @returns {void} 无返回值。
   */
  const applyPause = (win) => {
    if (win.isDestroyed()) return
    void win.webContents
      .executeJavaScript(
        `window.__caiPetPaused = ${paused};
       if (!HTMLMediaElement.prototype.__caiPlay) {
         const originalPlay = HTMLMediaElement.prototype.play;
         HTMLMediaElement.prototype.__caiPlay = true;
         /**
          * 暂停期间阻止异步解码完成后的视频自动播放。
          * @returns {Promise<void>} 播放完成安排后的 Promise。
          */
         HTMLMediaElement.prototype.play = function() {
           return window.__caiPetPaused && this.matches('video.pet-video') ? Promise.resolve() : originalPlay.call(this);
         };
         /**
          * 原生 autoplay 不经过 play 方法，按同一暂停偏好拦截。
          * @param {Event} event 媒体开始播放事件。
          * @returns {void} 无返回值。
          */
         document.addEventListener('play', function(event) {
           if (window.__caiPetPaused && event.target.matches?.('video.pet-video')) event.target.pause();
         }, true);
       }
       if (typeof PetSprite !== 'undefined' && !PetSprite.prototype.__caiFreeze) {
         const original = PetSprite.prototype.applyFreeze;
         const originalIdle = PetSprite.prototype.playIdle;
         PetSprite.prototype.__caiFreeze = true;
         /**
          * 将异步创建的宠物也置入真实冻结状态，恢复时才能重新接回动画链。
          * @param {...unknown} args 上游待机参数。
          * @returns {unknown} 上游初始化结果。
          */
         PetSprite.prototype.playIdle = function(...args) {
           const result = originalIdle.apply(this, args);
           if (window.__caiPetPaused) this.applyFreeze(true);
           return result;
         };
         /**
          * 合并宿主暂停偏好与上游占用锁状态。
          * @param {boolean} next 上游冻结意图。
          * @returns {void} 无返回值。
          */
         PetSprite.prototype.applyFreeze = function(next) { original.call(this, window.__caiPetPaused || next); };
       }
       if (typeof sprites !== 'undefined') for (const sprite of sprites) sprite.applyFreeze(window.__caiPetPaused);
       if (window.__caiPetPaused) document.querySelectorAll('video.pet-video').forEach(video => video.pause());
       document.documentElement.dataset.paused = String(window.__caiPetPaused);`
      )
      .catch(() => undefined)
  }
  /**
   * 按逆序释放当前实例，关闭服务及模型后恢复环境。
   * @returns {Promise<void>} 清理完成的 Promise。
   */
  const stop = async () => {
    if (stopped) return
    stopped = true
    settingsWindow?.destroy()
    tray?.destroy()
    windows?.stopTaskbarWatchdog()
    windows?.closeAll()
    for (const dispose of disposers.reverse()) dispose()
    delete globalThis.__dshPetRebuildUi
    petSession.webRequest.onBeforeSendHeaders(null)
    await context?.dispose()
    ai?.dispose()
    await server?.close()
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  try {
    const fallback = upstream.createStandaloneAi(options.home, logger)
    ai = options.wrapModel ? options.wrapModel(fallback, imagePath) : fallback
    await mkdir(imageRoot, { recursive: true })
    context = upstream.createStandaloneContext({
      port: () => server?.port || 0,
      logger,
      ai,
      authenticatedUrl: security.authenticatedUrl
    })
    // 图片先解码验证再以内容哈希保存，页面不能请求读取任意宿主文件。
    context.ctx.standaloneAi.isReady = () =>
      !paused && ai.isReady() && ai.getSettings().automaticWhispers === true
    context.ctx.attachments = {
      imageLimits: { maxImageBytes: 675000 },
      /**
       * 校验并持久化用户主动上传的图片。
       * @param {Array<object>} inputs 图片字节与媒体类型。
       * @returns {Promise<Array<object>>} 与输入同序的图片引用。
       * @throws 图片格式、大小或像素数无效时抛错。
       */
      async saveImages(inputs) {
        const result = []
        for (const input of inputs) {
          if (input.data.byteLength > 675000) throw new Error('图片过大')
          const bytes = Buffer.from(input.data)
          const image = nativeImage.createFromBuffer(bytes)
          const size = image.getSize()
          if (image.isEmpty() || size.width * size.height > 16000000)
            throw new Error('图片无效或像素过大')
          const attachmentId = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
          await writeFile(imagePath(attachmentId), bytes)
          const ref = { attachmentId, mediaType: input.mediaType, bytes: bytes.length, ...size }
          result.push(ref)
        }
        return result
      },
      /**
       * 为已校验附件解析宿主路径。
       * @param {object} ref 图片引用。
       * @returns {string|undefined} 隔离目录内的对象路径。
       */
      imageHostPath: (ref) => imagePath(ref.attachmentId)
    }
    if (options.speech) context.ctx.speechToText = options.speech
    server = await upstream.startRouter(context.routes, {
      security,
      ai,
      log: (line) => console.info(line),
      status: () => ({ name: 'CAI desktop pet', ready: !stopped }),
      landingPage: () => '<a href="/standalone-ai/">蓝色大肥鱼设置</a>'
    })
    const origin = `http://127.0.0.1:${server.port}`
    process.env.DSH_PET_CONFIG_URL = `${origin}/dsh-pet-7340/config`
    // 请求头只授予本次窗口集合，并且只发往随机本机服务；不干扰 CAI 其他 session。
    petSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const headers = { ...details.requestHeaders }
      for (const key of Object.keys(headers))
        if (key.toLowerCase() === 'x-dsh-pet-token') delete headers[key]
      const owned =
        settingsWindow?.webContents.id === details.webContentsId ||
        [...(windows?.state.windows.values() || [])].some(
          (win) => win.webContents.id === details.webContentsId
        )
      if (owned && new URL(details.url).origin === origin)
        headers['X-DSH-Pet-Token'] = security.token
      callback({ requestHeaders: headers })
    })
    petSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      const owned =
        settingsWindow?.webContents === contents ||
        [...(windows?.state.windows.values() || [])].some((win) => win.webContents === contents)
      callback(
        !!owned &&
          (permission === 'notifications' ||
            (permission === 'media' && details.mediaTypes?.every((type) => type === 'audio')))
      )
    })
    upstream.apply(context.ctx)
    if (context.failures.length) throw new Error(`桌宠初始化失败：${context.failures.join('；')}`)
    updatePets()
    const { createWindows } = require(join(helperDir, 'main/windows.js'))
    const { buildDeskGeometry } = require(join(helperDir, 'desktop-geometry.js'))
    const { shouldReassertTopmost, topmostLevel } = require(join(helperDir, 'topmost-watchdog.js'))
    const { trayPlatform } = require(join(helperDir, 'tray-platform.js'))
    const dpi = {
      petScale: () => 1,
      currentPointer: () => screen.getCursorScreenPoint(),
      getCursorScreenPoint: () => screen.getCursorScreenPoint(),
      forcedScale: 0,
      primaryScale: 1
    }
    windows = createWindows({
      BrowserWindow: PetWindow,
      screen,
      buildDeskGeometry,
      dpi,
      helperDir,
      isBridge: false,
      openTarget: 'standalone',
      platform: trayPlatform(process.platform),
      shouldReassertTopmost,
      topmostLevel,
      taskbarWatchdogEnabled: process.platform === 'win32'
    })
    const { registerIpc } = require(join(helperDir, 'main/ipc.js'))
    // 上游 IPC 经窗口集合验证后分发，清理只移除本实例的监听。
    const guardedIpc = {
      /**
       * 注册受控单向 IPC。
       * @param {string} channel 通道名称。
       * @param {Function} handler 上游处理器。
       * @returns {void} 无返回值。
       */
      on(channel, handler) {
        const listener = (event, ...args) => {
          if (authorized(event)) handler(event, ...args)
        }
        ipcMain.on(channel, listener)
        disposers.push(() => ipcMain.removeListener(channel, listener))
      },
      /**
       * 注册受控异步 IPC。
       * @param {string} channel 通道名称。
       * @param {Function} handler 上游处理器。
       * @returns {void} 无返回值。
       */
      handle(channel, handler) {
        ipcMain.handle(channel, (event, ...args) =>
          authorized(event) ? handler(event, ...args) : null
        )
        disposers.push(() => ipcMain.removeHandler(channel))
      }
    }
    registerIpc({
      ipcMain: guardedIpc,
      petWindows: windows,
      shell: { ...shell, openExternal: async () => openSettings() },
      openTarget: 'standalone',
      petRoute: '/dsh-pet-7340'
    })
    const { createTray } = require(join(helperDir, 'main/tray.js'))
    const { createBridge } = require(join(helperDir, 'main/bridge.js'))
    const transport = createBridge({ isBridge: false, origin, token: security.token })
    tray = createTray({
      app: { quit: () => void options.onHide?.().catch(console.error) },
      Tray,
      Menu: {
        /**
         * 保留上游托盘显示开关，将退出语义限定为桌宠。
         * @param {Array<object>} template 上游菜单模板。
         * @returns {object} Electron 菜单。
         */
        buildFromTemplate: (template) =>
          Menu.buildFromTemplate(
            template.map((item) =>
              item.label === '退出' ? { ...item, label: '关闭桌面宠物' } : item
            )
          )
      },
      nativeImage,
      hostRequest: transport.hostRequest,
      callbackUrl: () => '',
      isBridge: false,
      appMode: false,
      petRoute: '/dsh-pet-7340',
      platform: trayPlatform(process.platform),
      helperDir
    })
    guardedIpc.on(
      'cai-pet:drop',
      /**
       * 将当前真实宠物窗口的文件投递交给启动器。
       * @param {object} _event 已授权的 IPC 事件。
       * @param {string[]} files preload 从 OS File 提取的路径。
       * @returns {void} 无返回值。
       */
      (_event, files) => {
        if (Array.isArray(files) && files.length <= 100)
          void options.onDrop?.(files).catch(console.error)
      }
    )
    /**
     * 依据已保存配置重建全部窗口，删除旧碰撞位置。
     * @returns {Promise<void>} 重建安排完成后的 Promise。
     */
    globalThis.__dshPetRebuildUi = async () => {
      if (stopped) return
      windows.closeAll()
      windows.state.petStates.clear()
      updatePets()
      windows.create()
      tray.destroy()
      await tray.start()
      // 关闭可能发生在菜单 HTTP 读取期间，晚到响应不得留下新的托盘。
      if (stopped) tray.destroy()
    }
    /**
     * 屏幕拓扑变化后向所有宠物发布最新边界。
     * @returns {void} 无返回值。
     */
    const refresh = () => {
      const geo = windows.geometry()
      for (const win of windows.state.windows.values()) win.webContents.send('pet:displays', geo)
    }
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
      screen.on(event, refresh)
      disposers.push(() => screen.removeListener(event, refresh))
    }
    windows.create()
    await tray.start()
    return {
      stop,
      openSettings,
      windows: windows.state.windows,
      /**
       * 保存当前暂停偏好并应用于所有宠物窗口。
       * @param {boolean} value 是否冻结自动动画和调度。
       * @returns {void} 无返回值。
       */
      setPaused: (value) => {
        paused = value
        for (const win of windows.state.windows.values()) applyPause(win)
      }
    }
  } catch (error) {
    await stop()
    throw error
  }
}
module.exports = { start }
