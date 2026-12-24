import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getCurrentDisplayId: vi.fn(() => 1),
  saveWindowPosition: vi.fn()
}))

vi.mock('electron', () => ({
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  screen: { getDisplayNearestPoint: vi.fn() }
}))

vi.mock('../../src/main/managers/windowManager.js', () => ({
  default: {
    getCurrentDisplayId: mocks.getCurrentDisplayId,
    saveWindowPosition: mocks.saveWindowPosition,
    hideWindow: vi.fn(),
    getMainWindowHeaderHeight: vi.fn(() => 48),
    setTrayIconVisible: vi.fn(),
    setWindowMaterial: vi.fn(),
    getWindowMaterial: vi.fn(),
    showSettings: vi.fn(),
    updateAppShortcutLaunchContext: vi.fn(),
    updateAutoBackToSearch: vi.fn(),
    updateWindowPositionStrategy: vi.fn()
  }
}))

const { WindowAPI } = await import('../../src/main/api/renderer/window')
const { PluginAssemblyCoordinator } =
  await import('../../src/main/managers/pluginAssemblyCoordinator')

/**
 * 创建可模拟销毁状态的主窗口测试替身。
 * @returns 带有 move/closed 事件及位置 spy 的模拟窗口对象。
 */
function createMockMainWindow(): {
  window: Electron.BrowserWindow & EventEmitter
  destroy: () => void
  getPosition: ReturnType<typeof vi.fn>
} {
  let destroyed = false
  const emitter = new EventEmitter()
  const getPosition = vi.fn(() => {
    if (destroyed) {
      throw new TypeError('Object has been destroyed')
    }
    return [100, 200]
  })
  const window = Object.assign(emitter, {
    isDestroyed: vi.fn(() => destroyed),
    getPosition,
    getSize: vi.fn(() => [800, 600]),
    setBounds: vi.fn(),
    setPosition: vi.fn(),
    setOpacity: vi.fn()
  }) as unknown as Electron.BrowserWindow & EventEmitter

  return {
    window,
    destroy: (): void => {
      destroyed = true
    },
    getPosition
  }
}

/**
 * 创建在销毁后读取 id 会抛错的模拟 WebContentsView。
 * @param initialId 销毁前返回的 WebContents 编号。
 * @returns 模拟视图以及用于触发销毁状态的辅助函数。
 */
function createMockWebContentsView(initialId: number): {
  view: Electron.WebContentsView
  emitter: EventEmitter
  markDestroyed: (emitEvent: boolean) => void
} {
  let destroyed = false
  const emitter = new EventEmitter()
  const webContents = {
    isDestroyed: vi.fn(() => destroyed),
    once: emitter.once.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter)
  }
  Object.defineProperty(webContents, 'id', {
    get: () => {
      if (destroyed) {
        throw new TypeError('Object has been destroyed')
      }
      return initialId
    }
  })

  return {
    view: { webContents } as unknown as Electron.WebContentsView,
    emitter,
    markDestroyed: (emitEvent: boolean): void => {
      destroyed = true
      if (emitEvent) {
        emitter.emit('destroyed')
      }
    }
  }
}

describe('destroyed window and webContents timer guards', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('skips move debounce callback when mainWindow is destroyed before 500ms', () => {
    const windowApi = new WindowAPI()
    const mock = createMockMainWindow()
    windowApi.init(mock.window)

    mock.window.emit('move')
    mock.destroy()

    expect(() => vi.advanceTimersByTime(500)).not.toThrow()
    expect(mock.getPosition).not.toHaveBeenCalled()
    expect(mocks.saveWindowPosition).not.toHaveBeenCalled()
  })

  it('clears pending move debounce timer when mainWindow emits closed', () => {
    const windowApi = new WindowAPI()
    const mock = createMockMainWindow()
    windowApi.init(mock.window)

    mock.window.emit('move')
    mock.window.emit('closed')

    expect(() => vi.advanceTimersByTime(500)).not.toThrow()
    expect(mock.getPosition).not.toHaveBeenCalled()
    expect(mocks.saveWindowPosition).not.toHaveBeenCalled()
  })

  it('resolves waitForDomReady immediately when webContents emits destroyed', async () => {
    const coordinator = new PluginAssemblyCoordinator()
    const mock = createMockWebContentsView(42)

    const waitPromise = coordinator.waitForDomReady(mock.view, 5000)
    mock.markDestroyed(true)

    await expect(waitPromise).resolves.toBeUndefined()
    // 销毁后跳过 removeListener 以避免访问失效对象，once('destroyed') 本身已自动释放。
    expect(mock.emitter.listenerCount('destroyed')).toBe(0)
  })

  it('removes both listeners when dom-ready fires on a live webContents', async () => {
    const coordinator = new PluginAssemblyCoordinator()
    const mock = createMockWebContentsView(55)

    const waitPromise = coordinator.waitForDomReady(mock.view, 5000)
    mock.emitter.emit('dom-ready')

    await expect(waitPromise).resolves.toBeUndefined()
    expect(mock.emitter.listenerCount('dom-ready')).toBe(0)
    expect(mock.emitter.listenerCount('destroyed')).toBe(0)
  })

  it('completes waitForDomReady timeout fallback without throwing after silent destruction', async () => {
    const coordinator = new PluginAssemblyCoordinator()
    const mock = createMockWebContentsView(77)

    const waitPromise = coordinator.waitForDomReady(mock.view, 200)
    // 模拟未触发 destroyed 事件但对象已销毁的边界情况。
    mock.markDestroyed(false)
    await vi.advanceTimersByTimeAsync(200)

    await expect(waitPromise).resolves.toBeUndefined()
  })
})
