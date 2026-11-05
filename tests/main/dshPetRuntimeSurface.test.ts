import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DESKTOP_COMPANION_EDITABLE_LAYER_KEYS,
  DESKTOP_COMPANION_EDITABLE_PET_KEYS
} from '../../src/shared/desktopCompanionEditable'

const require = createRequire(import.meta.url)
const { validateRequestPath } = require('../../resources/desktop-pet-surface.cjs')
const live: Array<{ stop(): Promise<void> }> = []

afterEach(async () => {
  await Promise.allSettled(live.splice(0).map((service) => service.stop()))
  vi.unstubAllGlobals()
})

/**
 * 注入 Electron 与上游替身，但执行磁盘上的真实 wrapper 和 surface 控制器。
 * @param options 启动选项覆盖。
 * @returns 可观测窗口、服务、门控与实际 wrapper 入口。
 */
async function harness(options: Record<string, unknown> = {}) {
  const screen = new EventEmitter()
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn(), removeHandler: vi.fn() })
  const all: FakeWindow[] = []
  const windows = new Map<string, FakeWindow>()
  const lateShows: Array<() => void> = []
  let pets = [{ id: 'first', size: 100, display: 'desktop' }]
  let ready!: () => boolean
  let nextId = 0

  /** 模拟窗口的显示与销毁，故意允许上游晚到回调显示以检查门控。 */
  class FakeWindow extends EventEmitter {
    id = ++nextId
    destroyed = false
    visible = false
    webContents = Object.assign(new EventEmitter(), {
      id: this.id,
      mainFrame: {},
      setWindowOpenHandler: vi.fn(),
      executeJavaScript: vi.fn(async () => undefined),
      send: vi.fn()
    })
    /**
     * 收集新建窗口。
     * @param _config 上游参数。
     * @returns 新窗口。
     */
    constructor(_config?: unknown) {
      super()
      all.push(this)
    }
    /**
     * 查询销毁状态。
     * @returns 是否销毁。
     */
    isDestroyed() {
      return this.destroyed
    }
    /**
     * 模拟无焦点显示。
     * @returns 无返回值。
     */
    showInactive() {
      this.visible = true
    }
    /**
     * 模拟主动显示。
     * @returns 无返回值。
     */
    show() {
      this.visible = true
    }
    /**
     * 模拟焦点安排。
     * @returns 无返回值。
     */
    focus() {}
    /**
     * 模拟兼容页加载。
     * @param _url 页面地址。
     * @returns 加载完成的 Promise。
     */
    async loadURL(_url: string) {
      if (options.failSettingsLoad) throw new Error('settings load failed')
    }
    /**
     * 销毁窗口并触发引用释放。
     * @returns 无返回值。
     */
    destroy() {
      if (this.destroyed) return
      this.destroyed = true
      this.visible = false
      this.emit('closed')
    }
  }
  let windowConstructor: typeof FakeWindow
  const manager = {
    state: { windows, petStates: new Map() },
    create: vi.fn(() => {
      for (const pet of JSON.parse(process.env.DSH_PET_PETS || '[]')) {
        const win = new windowConstructor({})
        windows.set(pet.id, win)
        win.on('closed', () => windows.delete(pet.id))
        lateShows.push(
          () => win.showInactive(),
          () => win.show()
        )
      }
    }),
    closeAll: vi.fn(() => {
      for (const win of [...windows.values()]) win.destroy()
      windows.clear()
    }),
    stopTaskbarWatchdog: vi.fn(),
    geometry: vi.fn(() => ({}))
  }
  const context = {
    ctx: {
      caiTodoStorage: undefined as undefined | { close(): Promise<void> },
      standaloneAi: {} as {
        isReady?: () => boolean
        automaticGenerationGuard?: () => () => boolean
      }
    },
    routes: [],
    failures: [],
    dispose: vi.fn(async () => undefined)
  }
  const ai = {
    dispose: vi.fn(),
    isReady: () => true,
    // 上游遗留字段，默认 false；门禁不得读取它。
    getSettings: vi.fn(() => ({ automaticWhispers: false }))
  }
  const storage = {
    prepare: vi.fn(async () => undefined),
    idle: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => ({ revision: 'a'.repeat(64), config: { main: { pets } } }))
  }
  const server = { port: 7340, close: vi.fn(async () => undefined) }
  const petSession = {
    webRequest: { onBeforeSendHeaders: vi.fn() },
    setPermissionRequestHandler: vi.fn()
  }
  const tray = { start: vi.fn(async () => undefined), destroy: vi.fn() }
  const upstream = {
    createRequestSecurity: () => ({
      token: 'private-test-token',
      authenticatedUrl: (url: string) => url
    }),
    configPathsFor: () => ({}),
    readAllConfig: () => pets,
    flattenPetList: (value: unknown) => value,
    createStandaloneAi: () => ai,
    createStandaloneContext: () => context,
    startRouter: async () => server,
    apply: () => {
      ready = context.ctx.standaloneAi.isReady!
    }
  }

  /**
   * 替换模块装配依赖，保留真实 wrapper 实现。
   * @param name 被请求的模块名。
   * @returns 替身或 Node 模块。
   */
  function mockRequire(name: string) {
    name = name.replace(/\\/g, '/')
    if (name === 'electron')
      return {
        BrowserWindow: FakeWindow,
        ipcMain: ipc,
        screen,
        session: { fromPartition: () => petSession },
        shell: {},
        nativeImage: {},
        Tray: class {},
        Menu: { buildFromTemplate: (items: unknown) => items }
      }
    if (name === 'node:fs/promises')
      return { mkdir: vi.fn(async () => undefined), writeFile: vi.fn() }
    if (name === './desktop-pet-surface.cjs')
      return require('../../resources/desktop-pet-surface.cjs')
    if (name === './desktop-pet-storage.cjs')
      return {
        createPetStorage: () => {
          if (options.failStorageConstructor) throw new Error('storage setup failed')
          return storage
        }
      }
    if (name.endsWith('main/windows.js'))
      return {
        createWindows: (deps: { BrowserWindow: typeof FakeWindow }) => {
          windowConstructor = deps.BrowserWindow
          return manager
        }
      }
    if (name.endsWith('desktop-geometry.js')) return { buildDeskGeometry: vi.fn() }
    if (name.endsWith('topmost-watchdog.js')) return {}
    if (name.endsWith('tray-platform.js')) return { trayPlatform: () => ({}) }
    if (name.endsWith('main/ipc.js')) return { registerIpc: vi.fn() }
    if (name.endsWith('main/tray.js')) return { createTray: () => tray }
    if (name.endsWith('main/bridge.js')) return { createBridge: () => ({ hostRequest: vi.fn() }) }
    return require(name)
  }
  const source = readFileSync(resolve('resources/dsh-pet-cai.cjs'), 'utf8').replace(
    "await import(pathToFileURL(join(root, 'lib', 'host.mjs')).href)",
    'testUpstream'
  )
  const module = { exports: {} as { start(options: Record<string, unknown>): Promise<any> } }
  new Function('require', 'module', 'testUpstream', source)(mockRequire, module, upstream)
  const service = await module.exports.start({
    root: '/resources',
    home: '/isolated',
    createTray: false,
    // 与生产装配一致：白名单由宿主注入，cjs 内不再保留副本。
    editableKeys: {
      layerKeys: [...DESKTOP_COMPANION_EDITABLE_LAYER_KEYS],
      petKeys: [...DESKTOP_COMPANION_EDITABLE_PET_KEYS]
    },
    ...options
  })
  live.push(service)
  return {
    service,
    all,
    windows,
    manager,
    server,
    context,
    ai,
    storage,
    tray,
    lateShows,
    petSession,
    screen,
    ipc,
    ready: () => ready(),
    setPets: (value: typeof pets) => {
      pets = value
    }
  }
}

describe('desktop pet wrapper and surface ownership', () => {
  it('stops new traffic and waits for accepted todo transactions before storage drain', /**
   * 受控待办写入未结束时，退出必须等待而不是提前结束存储生命周期。
   * @returns 验证完成后的 Promise。
   */ async () => {
    const h = await harness()
    let finishTodo!: () => void
    const pending = new Promise<void>((resolve) => {
      finishTodo = resolve
    })
    const close = vi.fn(() => pending)
    h.context.ctx.caiTodoStorage = { close }
    let completed = false
    const stopping = h.service.stop().then(() => {
      completed = true
    })
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(h.context.dispose).toHaveBeenCalledOnce()
    expect(h.server.close).toHaveBeenCalledOnce()
    expect(h.storage.idle).not.toHaveBeenCalled()
    expect(completed).toBe(false)
    finishTodo()
    await stopping
    expect(h.storage.idle).toHaveBeenCalledOnce()
    expect(completed).toBe(true)
  })

  it('hides by destroying surfaces but keeps backend resources and committed requests alive', async () => {
    const h = await harness()
    expect(h.windows.size).toBe(1)
    const old = h.all[0]
    h.service.setSurfaceVisible(false)
    expect(old.destroyed).toBe(true)
    expect(h.manager.stopTaskbarWatchdog).toHaveBeenCalledOnce()
    expect(h.server.close).not.toHaveBeenCalled()
    expect(h.context.dispose).not.toHaveBeenCalled()
    expect(h.ai.dispose).not.toHaveBeenCalled()
    expect(h.ready()).toBe(false)
    for (const show of h.lateShows) show()
    expect(old.visible).toBe(false)
    expect(h.tray.start).not.toHaveBeenCalled()
  })

  it('keeps hidden rebuilds hidden and restores latest persisted pets', async () => {
    const h = await harness({ initialSurfaceVisible: false })
    h.setPets([{ id: 'second', size: 180, display: 'desktop' }])
    await (globalThis as any).__dshPetRebuildUi()
    expect(h.windows.size).toBe(0)
    h.service.setSurfaceVisible(true)
    expect([...h.windows.keys()]).toEqual(['second'])
    h.service.setSurfaceVisible(false)
    await (globalThis as any).__dshPetRebuildUi()
    for (const show of h.lateShows) show()
    expect(h.all.every((win) => !win.visible)).toBe(true)
  })

  it('destroys media settings on suppression and does not reopen them on recovery', async () => {
    const h = await harness()
    h.service.openSettings()
    const settings = h.all[1]
    h.service.setSuppressed(true)
    expect(settings.destroyed).toBe(true)
    expect(h.windows.size).toBe(0)
    expect(h.ready()).toBe(false)
    const permission = h.petSession.setPermissionRequestHandler.mock.calls[0][0]
    const answer = vi.fn()
    permission(settings.webContents, 'media', answer, { mediaTypes: ['audio'] })
    expect(answer).toHaveBeenCalledWith(false)
    h.service.setSuppressed(false)
    expect(h.windows.size).toBe(1)
    expect(h.all.filter((win) => !win.destroyed)).toHaveLength(1)
  })

  it('catches a rejected settings load and releases its window', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const h = await harness({ failSettingsLoad: true })
      h.service.openSettings()
      await vi.waitFor(() => expect(h.all[1].destroyed).toBe(true))
      expect(warning).toHaveBeenCalled()
      expect(h.windows.size).toBe(1)
    } finally {
      warning.mockRestore()
    }
  })

  it('restores process environment when storage construction fails before apply', async () => {
    const previous = process.env.CAI_DESKTOP_PET_HOME
    await expect(harness({ failStorageConstructor: true })).rejects.toThrow('storage setup failed')
    expect(process.env.CAI_DESKTOP_PET_HOME).toBe(previous)
  })

  it('readiness only depends on runtime state and model availability', async () => {
    const h = await harness()
    // 兼容字段默认 false，但门禁只看 !paused && isReady，不再读取旧设置。
    expect(h.ai.getSettings).not.toHaveBeenCalled()
    expect(h.ready()).toBe(true)
    h.service.setPaused(true)
    expect(h.ready()).toBe(false)
    h.service.setPaused(false)
    expect(h.ready()).toBe(true)
  })

  it('invalidates queued autonomous epochs across hide, pause and suppression recovery', async () => {
    const h = await harness()
    const policy = h.context.ctx.standaloneAi
    for (const setter of ['setSurfaceVisible', 'setPaused', 'setSuppressed']) {
      const old = policy.automaticGenerationGuard!()
      expect(old()).toBe(true)
      h.service[setter](setter !== 'setSurfaceVisible')
      expect(old()).toBe(false)
      h.service[setter](setter === 'setSurfaceVisible')
      expect(old()).toBe(false)
      expect(policy.automaticGenerationGuard!()()).toBe(true)
    }
  })

  it('sends PATCH through only the fixed private origin and rejects ambiguous endpoints', async () => {
    const h = await harness({ initialSurfaceVisible: false })
    const fetchMock = vi.fn(async () => ({ ok: true, text: async () => '{"ok":true}' }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(h.service.request('/todos/task_1', 'PATCH', { done: true })).resolves.toEqual({
      ok: true
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:7340/dsh-pet-7340/todos/task_1',
      expect.objectContaining({
        method: 'PATCH',
        redirect: 'error',
        headers: expect.objectContaining({ 'X-DSH-Pet-Token': 'private-test-token' })
      })
    )
    fetchMock.mockClear()
    for (const path of [
      'https://outside/config',
      '//outside/config',
      '/../config',
      '/%2e%2e/config',
      '/config%2fmeta',
      '/config#x',
      '/dsh-pet-7340/config',
      '/unknown',
      '/config?%74oken=x',
      '/config\\x'
    ])
      await expect(h.service.request(path)).rejects.toThrow()
    await expect(h.service.request('/config', 'TRACE')).rejects.toThrow('Invalid request method')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(validateRequestPath('/config/meta')).toBe('/config/meta')
  })

  it('strips tokens from nonowned and external web requests', async () => {
    const h = await harness()
    const handler = h.petSession.webRequest.onBeforeSendHeaders.mock.calls[0][0]
    const callback = vi.fn()
    handler(
      {
        url: 'https://outside.test/',
        webContentsId: h.all[0].id,
        requestHeaders: { 'x-dsh-pet-token': 'injected' }
      },
      callback
    )
    expect(callback).toHaveBeenLastCalledWith({ requestHeaders: {} })
    handler(
      { url: 'http://127.0.0.1:7340/dsh-pet-7340/config', webContentsId: 9999, requestHeaders: {} },
      callback
    )
    expect(callback).toHaveBeenLastCalledWith({ requestHeaders: {} })
  })

  it('shares shutdown cleanup, preserves another instance global and drains persistence', async () => {
    const h = await harness({ createTray: true })
    const oldRebuild = (globalThis as any).__dshPetRebuildUi
    const foreign = vi.fn()
    ;(globalThis as any).__dshPetRebuildUi = foreign
    const first = h.service.shutdown()
    expect(h.service.stop()).toBe(first)
    await first
    await oldRebuild()
    for (const show of h.lateShows) show()
    expect(h.all.every((win) => !win.visible)).toBe(true)
    expect(h.context.dispose).toHaveBeenCalledOnce()
    expect(h.server.close).toHaveBeenCalledOnce()
    expect(h.storage.idle).toHaveBeenCalledOnce()
    expect(h.ai.dispose).toHaveBeenCalledOnce()
    expect(h.screen.listenerCount('display-added')).toBe(0)
    expect((globalThis as any).__dshPetRebuildUi).toBe(foreign)
    expect(h.petSession.setPermissionRequestHandler).toHaveBeenLastCalledWith(null)
    delete (globalThis as any).__dshPetRebuildUi
    await expect(h.service.request('/config')).rejects.toThrow('stopped')
  })

  it('finishes remaining cleanup and restores environment after a disposer fails', async () => {
    const before = process.env.CAI_DESKTOP_PET_HOME
    const h = await harness()
    h.ai.dispose.mockImplementation(() => {
      throw new Error('failed AI cleanup')
    })
    await expect(h.service.stop()).rejects.toThrow('cleanup failed')
    expect(h.server.close).toHaveBeenCalledOnce()
    expect(h.storage.idle).toHaveBeenCalledOnce()
    expect(process.env.CAI_DESKTOP_PET_HOME).toBe(before)
  })

  it('serializes tray rebuild and destroys a tray arriving after shutdown', async () => {
    const h = await harness({ createTray: true })
    let complete!: () => void
    let trayAlive = false
    h.tray.start.mockImplementationOnce(async () => {
      await new Promise<void>((done) => {
        complete = done
      })
      trayAlive = true
    })
    h.tray.destroy.mockImplementation(() => {
      trayAlive = false
    })
    const first = (globalThis as any).__dshPetRebuildUi()
    await vi.waitFor(() => expect(h.tray.start).toHaveBeenCalledTimes(2))
    const second = (globalThis as any).__dshPetRebuildUi()
    const stopping = h.service.shutdown()
    complete()
    await Promise.all([first, second, stopping])
    expect(trayAlive).toBe(false)
    expect(h.tray.start).toHaveBeenCalledTimes(2)
  })

  it('cleans a partial surface creation and retries without restarting backend', async () => {
    const h = await harness({ initialSurfaceVisible: false })
    h.manager.create.mockImplementationOnce(() => {
      throw new Error('window failed')
    })
    expect(() => h.service.setSurfaceVisible(true)).toThrow('window failed')
    expect(h.windows.size).toBe(0)
    h.service.setSurfaceVisible(true)
    expect(h.windows.size).toBe(1)
    expect(h.server.close).not.toHaveBeenCalled()
  })

  it('reads hidden configuration and saves through the same If-Match HTTP route', async () => {
    const h = await harness({ initialSurfaceVisible: false })
    const snapshot = await h.service.getConfiguration()
    expect(h.windows.size).toBe(0)
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ main: {} })
    }))
    vi.stubGlobal('fetch', fetchMock)
    const value = { pets: [{ id: 'first', name: 'new', size: 100, display: 'desktop' }] }
    await expect(
      h.service.saveConfiguration({ revision: snapshot.revision, entry: 'main', value })
    ).resolves.toEqual({ ok: true, snapshot })
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:7340/dsh-pet-7340/config',
      expect.objectContaining({
        method: 'PUT',
        headers: expect.objectContaining({ 'If-Match': `"${snapshot.revision}"` }),
        body: JSON.stringify(value)
      })
    )
    expect(h.windows.size).toBe(0)
  })

  it('prefers revision conflict over readonly validation when another writer changed both', async () => {
    const h = await harness({ initialSurfaceVisible: false })
    const original = {
      revision: 'a'.repeat(64),
      config: {
        main: {
          pets: [{ id: 'first', name: 'original', size: 100, display: 'desktop', extra: 'old' }],
          readonlySource: 'old'
        }
      }
    }
    h.storage.snapshot.mockResolvedValue(original)
    const read = await h.service.getConfiguration()
    const input = {
      revision: read.revision,
      entry: 'main',
      value: structuredClone(read.config.main)
    }
    input.value.pets[0].name = 'retained draft'
    const current = {
      revision: 'b'.repeat(64),
      config: {
        main: {
          pets: [
            { id: 'first', name: 'other writer', size: 100, display: 'desktop', extra: 'new' }
          ],
          readonlySource: 'new'
        }
      }
    }
    h.storage.snapshot.mockResolvedValue(current)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(h.service.saveConfiguration(input)).resolves.toMatchObject({
      ok: false,
      code: 'conflict',
      snapshot: current
    })
    expect(input.value.pets[0].name).toBe('retained draft')
    expect(input.value.readonlySource).toBe('old')
    expect(input.value.pets[0].extra).toBe('old')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns a later HTTP revision conflict without retrying or replacing the draft', async () => {
    const h = await harness({ initialSurfaceVisible: false })
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 412,
      json: async () => ({ ok: false })
    }))
    vi.stubGlobal('fetch', fetchMock)
    const input = {
      revision: 'a'.repeat(64),
      entry: 'main',
      value: { pets: [{ id: 'first', name: 'draft' }] }
    }
    await expect(h.service.saveConfiguration(input)).resolves.toMatchObject({
      ok: false,
      code: 'conflict'
    })
    expect(input.value.pets[0].name).toBe('draft')
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ 'If-Match': `"${input.revision}"` })
      })
    )
  })

  it('rejects invalid or unsupported configuration changes before transport', async () => {
    const h = await harness({ initialSurfaceVisible: false })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    for (const value of [{ pets: [], unknown: true }, { pets: [{ id: 'first', newSecret: true }] }])
      await expect(
        h.service.saveConfiguration({ revision: 'a'.repeat(64), entry: 'main', value })
      ).rejects.toThrow('暂不支持')
    await expect(
      h.service.saveConfiguration({
        revision: 'a'.repeat(64),
        entry: '../outside',
        value: { pets: [] }
      })
    ).rejects.toThrow('不存在')
    await expect(
      h.service.saveConfiguration({ revision: 'invalid', entry: 'main', value: {} })
    ).rejects.toThrow('参数无效')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not report an HTTP-200 business failure as a successful save', async () => {
    const h = await harness({ initialSurfaceVisible: false })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: false, reason: 'bad-request', message: '非法大小' })
      }))
    )
    await expect(
      h.service.saveConfiguration({ revision: 'a'.repeat(64), entry: 'main', value: { pets: [] } })
    ).resolves.toEqual({ ok: false, code: 'bad-request', error: '非法大小' })
  })

  it('reports HTTP failures without disclosing private response details', async () => {
    const h = await harness({ initialSurfaceVisible: false })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 503 }))
    )
    await expect(h.service.request('/config')).rejects.toThrow('(503)')
  })
})
