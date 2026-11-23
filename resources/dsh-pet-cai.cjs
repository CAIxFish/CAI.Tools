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
const { mkdir, stat, writeFile } = require('node:fs/promises')
const { createHash } = require('node:crypto')
const { createSurfaceController, validateRequestPath } = require('./desktop-pet-surface.cjs')
const { createPetStorage } = require('./desktop-pet-storage.cjs')

/**
 * 归一化宿主注入的可编辑键白名单，避免本文件再维护一份键列表。
 * @param {object} editableKeys 宿主注入的层键与实例键列表。
 * @returns {{layerKeys: Set<string>, petKeys: Set<string>}} 校验用集合。
 * @throws 未注入或格式无效时抛错，禁止退回本地副本造成前后端白名单再次漂移。
 */
function resolveEditableKeys(editableKeys) {
  const layerKeys = editableKeys?.layerKeys
  const petKeys = editableKeys?.petKeys
  if (!Array.isArray(layerKeys) || !Array.isArray(petKeys))
    throw new Error('缺少桌面伙伴可编辑键白名单')
  return { layerKeys: new Set(layerKeys), petKeys: new Set(petKeys) }
}

/**
 * 拒绝引擎不支持保存的字段变化，避免高级编辑静默丢稿。
 * @param {object} input 当前层草稿。
 * @param {object} snapshot 当前权威配置快照。
 * @param {object} editableKeys 宿主注入的可编辑键集合。
 * @returns {void} 无返回值。
 * @throws 层不存在、实例列表无效或修改只读字段时抛错。
 */
function validateConfigurationDraft(input, snapshot, editableKeys) {
  if (!Object.hasOwn(snapshot.config, input.entry)) throw new Error('伙伴种类已不存在，请重新读取')
  const layer = snapshot.config[input.entry]
  for (const [key, value] of Object.entries(input.value)) {
    const editable = input.entry === 'main' ? editableKeys.layerKeys.has(key) : key === 'pets'
    if (!editable && JSON.stringify(value) !== JSON.stringify(layer[key]))
      throw new Error(`“${key}”暂不支持在此保存，请使用兼容高级功能`)
  }
  if (!Array.isArray(input.value.pets)) throw new Error('伙伴实例列表无效')
  for (const pet of input.value.pets) {
    if (!pet || typeof pet !== 'object' || Array.isArray(pet)) throw new Error('伙伴实例配置无效')
    const previous = layer.pets?.find(
      /**
       * 根据稳定实例标识读取旧字段，仅原值可以透传。
       * @param {object} candidate 已保存实例。
       * @returns {boolean} 是否为当前实例。
       */ (candidate) => candidate.id === pet.id
    )
    for (const [key, value] of Object.entries(pet))
      if (
        !editableKeys.petKeys.has(key) &&
        JSON.stringify(value) !== JSON.stringify(previous?.[key])
      )
        throw new Error(`伙伴字段“${key}”暂不支持在此保存，请使用兼容高级功能`)
  }
}

/**
 * 生成旧设置页的只读守卫脚本：CAI 下禁止配置写入，并给出统一的 CAI 设置引导。
 * 只在页面主世界执行，不改上游页面文件；保存按钮、表单与同源写入请求三层兜底。
 * @returns {string} 可直接交给 executeJavaScript 的脚本源码。
 */
function readonlySettingsScript() {
  return `(() => {
  if (window.__caiSettingsReadonly) return
  window.__caiSettingsReadonly = true
  const HINT = '模型与密钥在 CAI 设置中管理'
  const READONLY = '本页为只读：设置请在 CAI.Tools 中修改'
  const isWrite = (method) => !['GET', 'HEAD', 'OPTIONS'].includes(String(method || 'GET').toUpperCase())
  const isConfigPath = (path) => path === '/standalone-ai/settings' || /^\\/dsh-pet-[^/]+\\/config$/.test(path)
  // 同源写入统一在 fetch 层拒绝，即使脚本绕过禁用按钮也不会落盘。
  const originalFetch = window.fetch
  window.fetch = function (input, init) {
    const method = (init && init.method) || (input && input.method) || 'GET'
    const raw = typeof input === 'string' ? input : (input && input.url) || ''
    let pathname = ''
    try { pathname = new URL(raw, location.href).pathname } catch {}
    if (isWrite(method) && isConfigPath(pathname))
      return Promise.reject(new Error(READONLY + '；' + HINT))
    return originalFetch.apply(this, arguments)
  }
  // 捕获阶段拦截 AI 表单提交，保证任何按钮状态都改不了配置。
  document.addEventListener('submit', (event) => {
    if (!event.target || event.target.id !== 'settings') return
    event.preventDefault()
    event.stopImmediatePropagation()
    const status = document.getElementById('status')
    if (status) status.textContent = READONLY + '；' + HINT
  }, true)
  const banner = document.createElement('p')
  banner.id = 'cai-readonly-hint'
  banner.className = 'status'
  banner.setAttribute('role', 'status')
  banner.textContent = HINT
  const topbar = document.querySelector('.main .topbar')
  if (topbar && topbar.parentNode) topbar.parentNode.insertBefore(banner, topbar.nextSibling)
  else document.body.prepend(banner)
  // AI 面板整体只读：上游异步刷新会重新启用按钮，因此用观察器持续保持禁用状态。
  const form = document.getElementById('settings')
  const applyReadonly = () => {
    if (form) {
      for (const node of form.querySelectorAll('input, select, button')) {
        if (!node.disabled) node.disabled = true
      }
    }
    const save = document.getElementById('save')
    if (save) {
      if (!save.disabled) save.disabled = true
      if (save.textContent !== HINT) save.textContent = HINT
    }
    const keyState = document.getElementById('key-state')
    if (keyState && keyState.textContent !== '在 CAI 设置中管理')
      keyState.textContent = '在 CAI 设置中管理'
    const status = document.getElementById('status')
    if (status && status.textContent !== HINT) status.textContent = HINT
    // 桌宠配置的保存按钮同样只读，旧页不再是任何配置的写入入口。
    const petSave = document.getElementById('pet-save')
    if (petSave && !petSave.disabled) petSave.disabled = true
    const petStatus = document.getElementById('pet-status')
    if (petStatus && petStatus.textContent !== READONLY) petStatus.textContent = READONLY
  }
  applyReadonly()
  const observer = new MutationObserver(applyReadonly)
  observer.observe(document.documentElement, {
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled'],
    childList: true
  })
  // 页面卸载时断开观察器，避免旧窗口残留回调。
  window.addEventListener('pagehide', () => observer.disconnect(), { once: true })
})()`
}

/**
 * 在 CAI 进程内装配完整桌宠，所有窗口、请求和监听由本次实例持有。
 * @param {object} options 资源根、隔离数据根、模型包装器和语音服务。
 * @param {object} options.editableKeys 宿主注入的可编辑键白名单，禁止由本文件自带副本。
 * @param {boolean} [options.initialSurfaceVisible=true] 初始透明窗口显示意图。
 * @param {boolean} [options.createTray=true] 是否创建兼容托盘，CAI 宿主使用 false。
 * @returns {Promise<object>} 设置入口、可见性控制与清理函数。
 * @throws 资源缺失、白名单缺失、服务启动或窗口初始化失败时抛错。
 */
async function start(options) {
  // 启动即确定白名单，缺失时直接失败，避免校验悄悄退回旧副本。
  const editableKeys = resolveEditableKeys(options.editableKeys)
  const root = options.root
  const helperDir = join(root, 'runtime', 'electron-helper')
  const upstream = await import(pathToFileURL(join(root, 'lib', 'host.mjs')).href)
  // 只改本模块使用的环境变量，不接触 DSH_HOME 或应用级身份与 Chromium 开关。
  const names = ['CAI_DESKTOP_PET_HOME', 'DSH_PET_CONFIG_URL', 'DSH_PET_PETS']
  const previous = new Map(names.map((name) => [name, process.env[name]]))
  process.env.CAI_DESKTOP_PET_HOME = options.home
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
  let storage
  let context
  let server
  let windows
  let settingsWindow
  let tray
  let stopped = false
  let paused = false
  let suppressed = false
  let automaticGenerationEpoch = 0
  let surface
  let rebuildUi
  let cleanup
  let trayQueue = Promise.resolve()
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
    /**
     * 拦截上游就绪及延迟显示，始终使用当前宿主意图。
     * @returns {void} 无返回值。
     */
    showInactive() {
      if (!this.isDestroyed() && surface?.canShow()) super.showInactive()
    }
    /**
     * 主动显示同样受隐藏、锁屏和关闭门控。
     * @returns {void} 无返回值。
     */
    show() {
      if (!this.isDestroyed() && surface?.canShow()) super.show()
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
   * 供宿主内部打开只读兼容页，访问令牌仅在本模块窗口内使用。
   * @returns {void} 无返回值。
   */
  const openSettings = () => {
    if (stopped || suppressed || !server) return
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.show()
      settingsWindow.focus()
      return
    }
    settingsWindow = new BrowserWindow({
      width: 1060,
      height: 800,
      title: 'CAI.Tools · 伙伴兼容功能',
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
    const openingWindow = settingsWindow
    openingWindow.webContents.on('did-finish-load', () => {
      // 上游脚本先完成装配，再注入只读守卫，确保此刻覆盖它的是最终入口。
      if (stopped || suppressed || openingWindow.isDestroyed()) return
      void openingWindow.webContents.executeJavaScript(readonlySettingsScript()).catch(
        /**
         * 注入失败不能让窗口崩溃；记录原因后页面仍可由用户只读浏览。
         * @param {Error} error 注入失败原因。
         * @returns {void} 无返回值。
         */ (error) => {
          logger.warn('[desktop-pet] 兼容功能页只读守卫注入失败', error.message)
        }
      )
    })
    void openingWindow
      .loadURL(security.authenticatedUrl(`http://127.0.0.1:${server.port}/standalone-ai/`))
      .catch(
        /**
         * 锁屏可能在加载完成前销毁媒体页，加载拒绝必须在实例内收尾。
         * @param {Error} error 页面加载失败原因。
         * @returns {void} 无返回值。
         */ (error) => {
          if (stopped || suppressed || openingWindow.isDestroyed()) return
          logger.warn('[desktop-pet] 兼容功能页加载失败', error.message)
          openingWindow.destroy()
        }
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
   * @returns {Promise<void>} 清理完成的共享 Promise。
   * @throws 任一清理失败时聚合拒绝，其余清理仍会执行。
   */
  const stop = () => {
    if (cleanup) return cleanup
    stopped = true
    automaticGenerationEpoch += 1
    const errors = []
    /**
     * 同步尝试释放，单项失败不跳过后续资源。
     * @param {Function} operation 本次清理动作。
     * @returns {void} 无返回值。
     */
    function release(operation) {
      try {
        operation()
      } catch (error) {
        errors.push(error)
      }
    }
    release(() => surface?.shutdown())
    release(() => settingsWindow?.destroy())
    release(() => tray?.destroy())
    cleanup = (async () => {
      /**
       * 等待异步资源收尾并保留错误。
       * @param {Function} operation 本次异步清理动作。
       * @returns {Promise<void>} 该动作结束后的 Promise。
       */
      async function finish(operation) {
        try {
          await operation()
        } catch (error) {
          errors.push(error)
        }
      }
      await finish(() => trayQueue)
      release(() => tray?.destroy())
      for (const dispose of disposers.reverse()) release(dispose)
      if (globalThis.__dshPetRebuildUi === rebuildUi) delete globalThis.__dshPetRebuildUi
      release(() => petSession.webRequest.onBeforeSendHeaders(null))
      release(() => petSession.setPermissionRequestHandler(null))
      await finish(() => context?.dispose())
      release(() => ai?.dispose())
      await finish(() => server?.close())
      // 请求入口和提醒已停止；关闭待办队列并等待已入队的事务。
      await finish(() => context?.ctx?.caiTodoStorage?.close())
      // 服务收尾之后才排空配置及记忆队列，退出不得截断已受理写入。
      await finish(() => storage?.idle())
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      if (errors.length) throw new AggregateError(errors, 'Desktop pet cleanup failed')
    })()
    return cleanup
  }
  try {
    storage = createPetStorage({
      paths,
      /**
       * 沿用上游唯一的配置继承和归并规则。
       * @returns {object} 当前有效配置。
       */
      readConfig: () => upstream.readAllConfig(paths)
    })
    await storage.prepare()
    const fallback = upstream.createStandaloneAi(options.home, logger)
    ai = options.wrapModel ? options.wrapModel(fallback, imagePath) : fallback
    await mkdir(imageRoot, { recursive: true })
    context = upstream.createStandaloneContext({
      port: () => server?.port || 0,
      logger,
      ai,
      authenticatedUrl: security.authenticatedUrl
    })
    context.ctx.caiPetStorage = storage
    // 门禁只看运行时状态与模型可用性；automaticWhispers 是上游遗留字段且默认 false，不再参与判断。
    context.ctx.standaloneAi.isReady = () =>
      !stopped && !suppressed && surface?.canShow() && !paused && ai.isReady()
    /**
     * 为自主任务捕获代次，暂停后恢复也不补发旧队列。
     * @returns {Function} 真正发起每次生成前使用的谓词。
     */
    context.ctx.standaloneAi.automaticGenerationGuard = () => {
      const epoch = automaticGenerationEpoch
      /**
       * 同时检查任务代次与当前运行状态，主动聊天不使用此谓词。
       * @returns {boolean} 是否允许开始自主生成。
       */
      return () => epoch === automaticGenerationEpoch && !!context.ctx.standaloneAi.isReady()
    }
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
    if (options.voiceBridge?.voice && typeof upstream.registerVoiceProvider === 'function') {
      disposers.push(upstream.registerVoiceProvider(options.voiceBridge.voice))
    }
    if (options.voiceBridge?.speech && typeof upstream.registerSpeechProvider === 'function') {
      disposers.push(upstream.registerSpeechProvider(options.voiceBridge.speech))
    }
    server = await upstream.startRouter(context.routes, {
      security,
      ai,
      log: (line) => console.info(line),
      status: () => ({ name: 'CAI desktop pet', ready: !stopped }),
      landingPage: () => '<p>CAI.Tools 桌面伙伴</p>'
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
        !stopped &&
          !suppressed &&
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
    // CAI 的伙伴配置通过宿主设置管理，禁用上游菜单及其打开动作。
    const openTarget = 'hidden'
    windows = createWindows({
      BrowserWindow: PetWindow,
      screen,
      buildDeskGeometry,
      dpi,
      helperDir,
      isBridge: false,
      openTarget,
      platform: trayPlatform(process.platform),
      shouldReassertTopmost,
      topmostLevel,
      taskbarWatchdogEnabled: process.platform === 'win32'
    })
    surface = createSurfaceController({
      initialVisible: options.initialSurfaceVisible !== false,
      /**
       * 每次恢复从已保存配置创建当前需要的窗口。
       * @returns {void} 无返回值。
       */
      create() {
        updatePets()
        windows.create()
      },
      /**
       * 关闭全部透明窗口及上游随窗泵，不留下透明鼠标遮挡区。
       * @returns {void} 无返回值。
       */
      destroy() {
        windows.stopTaskbarWatchdog()
        windows.closeAll()
        for (const value of Object.values(windows.state)) if (value instanceof Map) value.clear()
      }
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
      shell,
      openTarget,
      petRoute: '/dsh-pet-7340'
    })
    // CAI: 待办成功落盘后，同一快照同时推给兼容面板窗口和宿主 IPC 订阅方。
    const todoStore = context.ctx.caiTodoStorage
    if (todoStore?.subscribe) {
      disposers.push(
        todoStore.subscribe((change) => {
          for (const win of windows.state.windows.values()) {
            if (!win.isDestroyed()) win.webContents.send('pet:todos-changed', change)
          }
          // 宿主回调失败不影响桌宠窗口；它只负责把快照转交给原生待办页。
          try {
            options.onTodosChanged?.(change)
          } catch (error) {
            console.error('[cai-pet] todo change delivery failed', error)
          }
        })
      )
    }
    const { createTray } = require(join(helperDir, 'main/tray.js'))
    const { createBridge } = require(join(helperDir, 'main/bridge.js'))
    const transport = createBridge({ isBridge: false, origin, token: security.token })
    if (options.createTray !== false)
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
    rebuildUi = async () => {
      if (stopped) return
      surface.rebuild()
      trayQueue = trayQueue
        .catch(() => undefined)
        .then(async () => {
          if (stopped || !tray) return
          tray.destroy()
          await tray.start()
          if (stopped) tray.destroy()
        })
      await trayQueue
    }
    globalThis.__dshPetRebuildUi = rebuildUi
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
    surface.setVisible(options.initialSurfaceVisible !== false)
    if (tray) await tray.start()
    return {
      stop,
      shutdown: stop,
      openSettings,
      windows: windows.state.windows,
      // 自动睡眠只通过宿主内存适配器访问，不新增公开 HTTP 控制入口。
      autoSleep: context.ctx.caiAutoSleep,
      /**
       * 检查显示端实际门控，避免仅凭尚未交付的显示意图入睡。
       * @returns {boolean} 当前显示端可见且自主活动未被抑制时为 true。
       */
      canAutoSleep() {
        return (
          !stopped &&
          !suppressed &&
          !paused &&
          surface.isActive() &&
          [...windows.state.windows.values()].some((win) => !win.isDestroyed() && win.isVisible())
        )
      },
      /**
       * 改变透明显示，不取消已提交聊天或后台服务。
       * @param {boolean} value 是否显示。
       * @returns {void} 无返回值。
       */
      setSurfaceVisible(value) {
        const next = !!value
        if (next !== surface.canShow()) automaticGenerationEpoch += 1
        surface.setVisible(next)
      },
      /**
       * 锁屏或挂起时释放显示与媒体页，恢复不重新录音。
       * @param {boolean} value 是否抑制。
       * @returns {void} 无返回值。
       */
      setSuppressed(value) {
        if (suppressed !== !!value) automaticGenerationEpoch += 1
        suppressed = !!value
        surface.setSuppressed(suppressed)
        if (suppressed && settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.destroy()
      },
      /**
       * 将完成对话交给兼容入口共用的宿主记忆事务。
       * @param {string} petId 伙伴标识。
       * @param {string} userText 用户正文。
       * @param {string} assistantText 完整回复。
       * @param {AbortSignal} [signal] 可选取消信号。
       * @returns {Promise<void>} 保存完成的 Promise。
       * @throws 服务停止或存储失败时抛错。
       */
      appendChatTurn(petId, userText, assistantText, signal) {
        if (stopped) throw new Error('Desktop pet service is stopped')
        return storage.appendChatTurn(petId, userText, assistantText, signal)
      },
      /**
       * 读取同一配置队列中的原子快照。
       * @returns {Promise<object>} 配置和稳定版本。
       * @throws 服务关闭或读取失败时抛错。
       */
      getConfiguration() {
        if (stopped) throw new Error('Desktop pet service is stopped')
        return storage.snapshot()
      },
      /**
       * 以读取版本复用旧页面同一配置路由，冲突不重试覆盖。
       * @param {object} input 当前层完整草稿及版本。
       * @returns {Promise<object>} 保存或冲突结果。
       * @throws 参数、未知字段变化、服务状态或传输无效时抛错。
       */
      async saveConfiguration(input) {
        if (stopped) throw new Error('Desktop pet service is stopped')
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          typeof input.entry !== 'string' ||
          !input.entry ||
          typeof input.revision !== 'string' ||
          !/^[a-f0-9]{64}$/.test(input.revision) ||
          !input.value ||
          typeof input.value !== 'object' ||
          Array.isArray(input.value)
        )
          throw new Error('伙伴配置参数无效，请重新读取后保存')
        // 先按读取版本识别陈旧草稿，其他入口修改的只读原值不能误报为非法编辑。
        const snapshot = await storage.snapshot()
        if (input.revision !== snapshot.revision)
          return {
            ok: false,
            code: 'conflict',
            error: '伙伴配置已在其他页面更改。草稿已保留，请重新读取后再编辑。',
            snapshot
          }
        const body = JSON.stringify(
          input.entry === 'main' ? input.value : { entry: input.entry, pets: input.value.pets }
        )
        if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) throw new Error('伙伴配置过大')
        validateConfigurationDraft(input, snapshot, editableKeys)
        const response = await fetch(
          origin + '/dsh-pet-7340' + (input.entry === 'main' ? '/config' : '/pet-config'),
          {
            method: input.entry === 'main' ? 'PUT' : 'POST',
            redirect: 'error',
            headers: {
              'X-DSH-Pet-Token': security.token,
              'Content-Type': 'application/json',
              'If-Match': `"${input.revision}"`
            },
            body
          }
        )
        const result = await response.json()
        if (response.status === 412)
          return {
            ok: false,
            code: 'conflict',
            error: '伙伴配置已在其他页面更改。草稿已保留，请重新读取后再编辑。',
            snapshot: await storage.snapshot()
          }
        if (!response.ok || result?.ok === false)
          return {
            ok: false,
            code: result?.reason || 'save-failed',
            error: result?.message || '伙伴配置保存失败'
          }
        return { ok: true, snapshot: await storage.snapshot() }
      },
      /**
       * 用本地快照层覆盖配置；校验读取版本后带 If-Match 写入，供设置页显式恢复。
       * 快照属于受信任的本地备份，不套用可编辑键白名单，但仍复用同一配置队列与版本校验。
       * @param {object} input 目标层、恢复层与读取版本。
       * @returns {Promise<object>} 成功快照或冲突结果。
       * @throws 参数、服务状态或传输无效时抛错。
       */
      async restoreConfiguration(input) {
        if (stopped) throw new Error('Desktop pet service is stopped')
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          typeof input.entry !== 'string' ||
          !input.entry ||
          typeof input.revision !== 'string' ||
          !/^[a-f0-9]{64}$/.test(input.revision) ||
          !input.value ||
          typeof input.value !== 'object' ||
          Array.isArray(input.value)
        )
          throw new Error('伙伴配置恢复参数无效，请重新读取后恢复')
        // 先识别陈旧版本，避免用旧快照覆盖期间的其他写入。
        const snapshot = await storage.snapshot()
        if (input.revision !== snapshot.revision)
          return {
            ok: false,
            code: 'conflict',
            error: '伙伴配置在此期间已被修改，恢复已取消。请重试。',
            snapshot
          }
        const body = JSON.stringify(
          input.entry === 'main' ? input.value : { entry: input.entry, pets: input.value.pets }
        )
        if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) throw new Error('伙伴配置过大')
        const response = await fetch(
          origin + '/dsh-pet-7340' + (input.entry === 'main' ? '/config' : '/pet-config'),
          {
            method: input.entry === 'main' ? 'PUT' : 'POST',
            redirect: 'error',
            headers: {
              'X-DSH-Pet-Token': security.token,
              'Content-Type': 'application/json',
              'If-Match': `"${input.revision}"`
            },
            body
          }
        )
        const result = await response.json()
        if (response.status === 412)
          return {
            ok: false,
            code: 'conflict',
            error: '伙伴配置在此期间已被修改，恢复已取消。请重试。',
            snapshot: await storage.snapshot()
          }
        if (!response.ok || result?.ok === false)
          return {
            ok: false,
            code: result?.reason || 'restore-failed',
            error: result?.message || '伙伴配置恢复失败'
          }
        return { ok: true, snapshot: await storage.snapshot() }
      },
      /**
       * 仅向固定本机 origin 的已知相对端点发送私有请求。
       * @param {string} path 相对宠物路由路径。
       * @param {string} [method] HTTP 方法。
       * @param {unknown} [body] 可选 JSON 请求体。
       * @returns {Promise<unknown>} 已解码响应。
       * @throws 路径、方法、服务状态或 HTTP 响应无效时抛错。
       */
      async request(path, method = 'GET', body) {
        validateRequestPath(path)
        if (stopped) throw new Error('Desktop pet service is stopped')
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method))
          throw new Error('Invalid request method')
        const response = await fetch(origin + '/dsh-pet-7340' + path, {
          method,
          redirect: 'error',
          headers: {
            'X-DSH-Pet-Token': security.token,
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        })
        if (!response.ok) throw new Error(`Desktop pet request failed (${response.status})`)
        const raw = await response.text()
        try {
          return JSON.parse(raw)
        } catch {
          return raw
        }
      },
      /**
       * 保存当前暂停偏好并应用于所有宠物窗口。
       * @param {boolean} value 是否冻结自动动画和调度。
       * @returns {void} 无返回值。
       */
      setPaused: (value) => {
        if (paused !== !!value) automaticGenerationEpoch += 1
        paused = !!value
        for (const win of windows.state.windows.values()) applyPause(win)
      }
    }
  } catch (error) {
    await stop()
    throw error
  }
}
/**
 * 判断配置文件是否存在；仅 ENOENT 视为缺失，其他读盘错误向上抛出。
 * @param {string} target 绝对路径。
 * @returns {Promise<boolean>} 目标是否为已存在的文件。
 * @throws 权限等非缺失类读盘错误。
 */
async function configurationFileExists(target) {
  try {
    await stat(target)
    return true
  } catch (error) {
    if (error && error.code === 'ENOENT') return false
    throw error
  }
}

/**
 * 打开一次性的离线配置存储，读取合并层与写入都复用引擎同一条配置队列。
 * 启动前不得持有引擎实例，因此每次调用都新建存储并显式排空。
 * @param {object} options 引擎根与 CAI 隔离数据根。
 * @param {string} options.root 引擎资源根目录。
 * @param {string} options.home CAI 隔离数据根。
 * @returns {Promise<{upstream: object, paths: object, storage: object}>} 可用的上游模块、路径与存储。
 * @throws 参数无效、资源缺失或配置布局不合法时抛错。
 */
async function openOfflineConfigurationStorage(options) {
  if (!options || typeof options.root !== 'string' || typeof options.home !== 'string')
    throw new Error('伙伴离线配置参数无效')
  const upstream = await import(pathToFileURL(join(options.root, 'lib', 'host.mjs')).href)
  const paths = upstream.configPathsFor(options.root, options.home)
  const storage = createPetStorage({
    paths,
    readConfig: () => upstream.readAllConfig(paths)
  })
  return { upstream, paths, storage }
}

/**
 * 在引擎创建目录或读取配置之前读取主层快照与用户文件事实。
 * @param {object} options 引擎根与 CAI 隔离数据根。
 * @returns {Promise<object>} 用户配置路径、是否存在、稳定版本与合并后的主层。
 * @throws 存储准备、快照读取或文件探测失败时抛错。
 */
async function readUserConfiguration(options) {
  const { paths, storage } = await openOfflineConfigurationStorage(options)
  try {
    // 先执行旧文件名迁移，保证快照与引擎启动时看到的布局一致。
    await storage.prepare()
    const snapshot = await storage.snapshot()
    return {
      userPath: paths.userFile,
      userExists: await configurationFileExists(paths.userFile),
      revision: snapshot.revision,
      layer: snapshot.config.main
    }
  } finally {
    // 离线存储没有引擎生命周期，读完立即排空队列释放句柄。
    await storage.idle()
  }
}

/**
 * 在引擎启动前原子写入主配置层，并以读取时的版本拒绝陈旧覆盖。
 * @param {object} options 写入参数。
 * @param {string} options.root 引擎资源根目录。
 * @param {string} options.home CAI 隔离数据根。
 * @param {object} options.value 完整的显式基线主层。
 * @param {string} options.expectedRevision 读取快照时获得的版本。
 * @returns {Promise<object>} 写入后的快照，或版本冲突结果。
 * @throws 参数无效、存储布局不合法或原子写入失败时抛错。
 */
async function writeUserConfiguration(options) {
  if (
    !options ||
    !options.value ||
    typeof options.value !== 'object' ||
    Array.isArray(options.value)
  )
    throw new Error('伙伴基线层无效')
  if (!Array.isArray(options.value.pets) || options.value.pets.length === 0)
    throw new Error('伙伴基线层缺少 pets')
  const { paths, storage } = await openOfflineConfigurationStorage(options)
  try {
    await storage.prepare()
    // 与 PUT /config 共用同一配置队列：先校验 If-Match，再原子替换用户文件。
    const result = await storage.runConfigRoute(
      { method: 'PUT', expectedRevision: options.expectedRevision },
      async () => {
        await storage.writeTextAtomic(paths.userFile, `${JSON.stringify(options.value, null, 2)}\n`)
        return { kind: 'json', status: 200, obj: { ok: true } }
      }
    )
    if (result.status === 412)
      return {
        ok: false,
        code: result.obj?.reason || 'config-revision-conflict',
        error: result.obj?.message || '配置已被其他入口修改'
      }
    return { ok: true, snapshot: await storage.snapshot() }
  } finally {
    // 无论成功、冲突还是失败都排空配置队列，避免下次启动前的读取与写竞争。
    await storage.idle()
  }
}

module.exports = {
  start,
  validateConfigurationDraft,
  readonlySettingsScript,
  readUserConfiguration,
  writeUserConfiguration
}
