import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const originalPlatform = process.platform

const mocks = vi.hoisted(() => ({
  electronIsRegistered: vi.fn(),
  electronRegister: vi.fn(),
  electronUnregister: vi.fn(),
  stopListener: vi.fn()
}))

vi.mock('electron', () => ({
  app: { on: vi.fn() },
  globalShortcut: {
    isRegistered: mocks.electronIsRegistered,
    register: mocks.electronRegister,
    unregister: mocks.electronUnregister
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  nativeTheme: {}
}))

vi.mock('../../src/main/core/native/index.js', () => ({
  OptimizedShortcutManager: {
    ensureListener: vi.fn(),
    registerShortcut: vi.fn(),
    unregisterShortcut: vi.fn(),
    stopListener: mocks.stopListener
  },
  WindowManager: {}
}))

vi.mock('../../src/main/appMain.js', () => ({
  getCurrentShortcut: vi.fn(),
  updateShortcut: vi.fn()
}))

vi.mock('../../src/main/core/dndManager.js', () => ({
  default: { shouldIgnoreHotkeys: vi.fn(() => false) }
}))

vi.mock('../../src/main/core/doubleTapManager.js', () => ({
  default: {
    acquireKeyboardState: vi.fn(() => vi.fn()),
    register: vi.fn(),
    unregister: vi.fn()
  }
}))

vi.mock('../../src/main/managers/proxyManager.js', () => ({ default: {} }))
vi.mock('../../src/main/managers/windowManager.js', () => ({
  default: { captureCurrentActiveWindow: vi.fn() }
}))
vi.mock('../../src/main/core/screenCapture.js', () => ({ primeScreenCaptureFrame: vi.fn() }))
// 录制用例不操作分离窗口，避免导入完整 Electron 窗口模块。
vi.mock('../../src/main/core/detachedWindowManager', () => ({ default: {} }))
vi.mock('../../src/main/api/shared/database.js', () => ({
  default: { dbGet: vi.fn(), dbPut: vi.fn() }
}))
vi.mock('../../src/main/api/index.js', () => ({
  default: { prepareGlobalShortcut: vi.fn() }
}))

const { SettingsAPI } = await import('../../src/main/api/renderer/settings')

/**
 * 创建可模拟销毁和消息投递的 WebContents 测试替身。
 * @returns 模拟 WebContents 及触发销毁的控制方法。
 */
function createMockWebContents(): {
  contents: Electron.WebContents & EventEmitter
  send: ReturnType<typeof vi.fn>
  destroy: (emitEvent?: boolean) => void
} {
  let destroyed = false
  const emitter = new EventEmitter()
  const send = vi.fn(() => {
    if (destroyed) {
      throw new TypeError('Object has been destroyed')
    }
  })
  const contents = Object.assign(emitter, {
    isDestroyed: vi.fn(() => destroyed),
    send
  }) as unknown as Electron.WebContents & EventEmitter

  return {
    contents,
    send,
    destroy: (emitEvent: boolean = true): void => {
      destroyed = true
      if (emitEvent) {
        emitter.emit('destroyed')
      }
    }
  }
}

/**
 * 构造绑定了指定 PluginManager 替身的 SettingsAPI 实例。
 * @param pluginManager 模拟的插件管理器对象。
 * @returns 初始化内部引用的 SettingsAPI 实例。
 */
function createSettingsWithPluginManager(pluginManager: {
  setHotkeyRecordingActive: ReturnType<typeof vi.fn>
  getPluginWebContentsByName: ReturnType<typeof vi.fn>
}): InstanceType<typeof SettingsAPI> {
  const settings = new SettingsAPI()
  ;(settings as unknown as { pluginManager: typeof pluginManager }).pluginManager = pluginManager
  return settings
}

describe('SettingsAPI hotkey recording lifecycle', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    vi.clearAllMocks()
    mocks.electronIsRegistered.mockReturnValue(false)
    mocks.electronRegister.mockReturnValue(true)
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  })

  it('skips shortcuts that are already registered globally', () => {
    mocks.electronIsRegistered.mockReturnValue(true)
    const pluginManager = {
      setHotkeyRecordingActive: vi.fn(),
      getPluginWebContentsByName: vi.fn(() => null)
    }
    const settings = createSettingsWithPluginManager(pluginManager)

    const result = settings.startHotkeyRecording()

    expect(result).toEqual({ success: true })
    expect(mocks.electronIsRegistered).toHaveBeenCalledWith('Alt+Space')
    expect(mocks.electronRegister).not.toHaveBeenCalled()
    expect(pluginManager.setHotkeyRecordingActive).toHaveBeenCalledWith(true)

    settings.stopHotkeyRecording()
    expect(mocks.electronUnregister).not.toHaveBeenCalled()
    expect(pluginManager.setHotkeyRecordingActive).toHaveBeenLastCalledWith(false)
  })

  it('registers platform-specific shortcut and cleans up on stopHotkeyRecording', () => {
    const pluginManager = {
      setHotkeyRecordingActive: vi.fn(),
      getPluginWebContentsByName: vi.fn(() => null)
    }
    const settings = createSettingsWithPluginManager(pluginManager)

    settings.startHotkeyRecording()
    expect(mocks.electronRegister).toHaveBeenCalledWith('Alt+Space', expect.any(Function))
    expect(mocks.electronRegister).toHaveBeenCalledTimes(1)

    settings.stopHotkeyRecording()
    expect(mocks.electronUnregister).toHaveBeenCalledWith('Alt+Space')
    expect(pluginManager.setHotkeyRecordingActive).toHaveBeenLastCalledWith(false)

    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    vi.clearAllMocks()
    settings.startHotkeyRecording()
    expect(mocks.electronRegister).toHaveBeenCalledWith('Option+Space', expect.any(Function))
    expect(mocks.electronRegister).toHaveBeenCalledTimes(1)
  })

  it('sends hotkey-recorded to live target and skips destroyed targets without throwing', () => {
    const liveTarget = createMockWebContents()
    const pluginManager = {
      setHotkeyRecordingActive: vi.fn(),
      getPluginWebContentsByName: vi.fn(() => null)
    }
    const settings = createSettingsWithPluginManager(pluginManager)

    settings.startHotkeyRecording(liveTarget.contents)
    const liveCallback = mocks.electronRegister.mock.calls.at(-1)?.[1]
    liveCallback()

    expect(liveTarget.send).toHaveBeenCalledWith('hotkey-recorded', 'Alt+Space')
    expect(mocks.electronUnregister).toHaveBeenCalledWith('Alt+Space')
    expect(pluginManager.setHotkeyRecordingActive).toHaveBeenLastCalledWith(false)

    vi.clearAllMocks()
    const destroyedTarget = createMockWebContents()
    settings.startHotkeyRecording(destroyedTarget.contents)
    const destroyedCallback = mocks.electronRegister.mock.calls.at(-1)?.[1]
    // 模拟回调触发前目标已销毁且尚未触发 destroyed 事件。
    destroyedTarget.destroy(false)

    expect(() => destroyedCallback()).not.toThrow()
    expect(destroyedTarget.send).not.toHaveBeenCalled()
    expect(mocks.electronUnregister).toHaveBeenCalledWith('Alt+Space')
    expect(pluginManager.setHotkeyRecordingActive).toHaveBeenLastCalledWith(false)
  })

  it('cleans up temporary shortcuts when target webContents is destroyed or settings cleans up', () => {
    const target = createMockWebContents()
    const pluginManager = {
      setHotkeyRecordingActive: vi.fn(),
      getPluginWebContentsByName: vi.fn(() => null)
    }
    const settings = createSettingsWithPluginManager(pluginManager)

    settings.startHotkeyRecording(target.contents)
    target.destroy(true)

    expect(mocks.electronUnregister).toHaveBeenCalledWith('Alt+Space')
    expect(pluginManager.setHotkeyRecordingActive).toHaveBeenLastCalledWith(false)

    vi.clearAllMocks()
    settings.startHotkeyRecording()
    settings.cleanup()

    expect(mocks.electronUnregister).toHaveBeenCalledWith('Alt+Space')
    expect(pluginManager.setHotkeyRecordingActive).toHaveBeenLastCalledWith(false)
    expect(mocks.stopListener).toHaveBeenCalledOnce()
  })
})
