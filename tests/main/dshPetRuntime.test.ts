import { describe, expect, it, vi } from 'vitest'
import { DshPetRuntime, type FullPetInstance } from '../../src/main/core/desktopPet/dshPetRuntime'
import type { CompanionIdleAdapter } from '../../src/main/core/desktopPet/companionIdle'
import { DESKTOP_COMPANION_EDITABLE_LAYER_KEYS } from '../../src/shared/desktopCompanionEditable'

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/app' } }))
vi.mock('../../src/main/core/appData/appDataPaths', () => ({ getZToolsRoot: () => '/isolated' }))
vi.mock('../../src/main/core/desktopPet/dshPetSpeechService', () => ({
  DshPetSpeechService: class {}
}))
vi.mock('../../src/main/core/desktopPet/dshPetModelService', () => ({
  createDshPetModelService: vi.fn()
}))
vi.mock(
  '../../src/main/core/desktopPet/dshPetVoiceBridge',
  /**
   * 隔离语音服务及其存储依赖，保留运行时生命周期的独立测试。
   * @returns 语音桥接工厂替身。
   */ () => ({ createDshPetVoiceBridge: vi.fn() })
)

/**
 * 创建可观测的后台实例替身。
 * @param autoSleep 可选的代次睡眠适配器。
 * @returns 生命周期与请求可观测的实例。
 */
function instance(autoSleep?: CompanionIdleAdapter): FullPetInstance {
  return {
    autoSleep,
    canAutoSleep: vi.fn(() => true),
    stop: vi.fn(async () => undefined),
    openSettings: vi.fn(),
    setSurfaceVisible: vi.fn(),
    setPaused: vi.fn(),
    setSuppressed: vi.fn(),
    getConfiguration: vi.fn(async () => ({ revision: 'a'.repeat(64), config: {} })),
    saveConfiguration: vi.fn(async () => ({
      ok: true as const,
      snapshot: { revision: 'b'.repeat(64), config: {} }
    })),
    request: vi.fn(async () => ({ ok: true }))
  }
}

/**
 * 建立确定性异步屏障，不依赖计时猜测。
 * @returns Promise 与释放入口。
 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('desktop pet backend lifecycle', () => {
  it('starts once for concurrent callers, hidden and without its own tray', async () => {
    const service = instance()
    const start = vi.fn(async () => service)
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start }))
    await Promise.all([runtime.startService(), runtime.startService(), runtime.startService()])
    expect(start).toHaveBeenCalledOnce()
    expect(start.mock.calls[0][0]).toMatchObject({
      initialSurfaceVisible: false,
      createTray: false
    })
    expect(service.setSurfaceVisible).toHaveBeenLastCalledWith(false)
    await runtime.openSettings()
    expect(service.openSettings).toHaveBeenCalledOnce()
  })

  it('does not create a dsh tray and keeps trayEnabled out of the editable surface', async () => {
    // 托盘与白名单必须成对：若放开 createTray 而不同时恢复 trayEnabled，本用例先失败。
    const start = vi.fn(async () => instance())
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start }))
    await runtime.startService()
    const options = start.mock.calls[0][0] as {
      createTray: boolean
      editableKeys: { layerKeys: string[]; petKeys: string[] }
    }
    expect(options.createTray).toBe(false)
    expect(options.editableKeys.layerKeys).toEqual([...DESKTOP_COMPANION_EDITABLE_LAYER_KEYS])
    expect(options.editableKeys.layerKeys).not.toContain('trayEnabled')
  })

  it('does not implicitly start on display, pause or suppression requests', async () => {
    const start = vi.fn(async () => instance())
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start }))
    await runtime.setSurfaceVisible(true)
    await runtime.setPaused(true)
    await runtime.setSuppressed(true)
    expect(start).not.toHaveBeenCalled()
    await runtime.startService()
    expect(start).toHaveBeenCalledOnce()
  })

  it('publishes only the active generation adapter and gates new sleep by live visibility' /**
   * 验证显示意图、暂停、抑制和后台服务代次对适配器的约束。
   * @returns 用例完成后的 Promise。
   */, async () => {
    const firstAdapter: CompanionIdleAdapter = {
      listEligibleIds: () => ['first'],
      enter: () => true,
      owns: () => true,
      wake: () => true
    }
    const secondAdapter: CompanionIdleAdapter = {
      listEligibleIds: () => ['second'],
      enter: () => true,
      owns: () => true,
      wake: () => true
    }
    const first = instance(firstAdapter)
    const second = instance(secondAdapter)
    const start = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start }))

    expect(runtime.getAutoSleepAdapter()).toBeNull()
    expect(runtime.canAutoSleep()).toBe(false)
    await runtime.setSurfaceVisible(true)
    await runtime.startService()
    expect(runtime.getAutoSleepAdapter()).toBe(firstAdapter)
    expect(runtime.canAutoSleep()).toBe(true)

    first.canAutoSleep = vi.fn(() => false)
    expect(runtime.canAutoSleep()).toBe(false)
    await runtime.setPaused(true)
    expect(runtime.canAutoSleep()).toBe(false)
    await runtime.setPaused(false)
    await runtime.setSuppressed(true)
    expect(runtime.canAutoSleep()).toBe(false)
    await runtime.setSuppressed(false)
    await runtime.setSurfaceVisible(false)
    expect(runtime.getAutoSleepAdapter()).toBe(firstAdapter)
    expect(runtime.canAutoSleep()).toBe(false)

    await runtime.shutdown()
    expect(runtime.getAutoSleepAdapter()).toBeNull()
    expect(first.stop).toHaveBeenCalledOnce()
    await runtime.setSurfaceVisible(true)
    await runtime.startService()
    expect(runtime.getAutoSleepAdapter()).toBe(secondAdapter)
    expect(runtime.getAutoSleepAdapter()).not.toBe(firstAdapter)
    expect(runtime.canAutoSleep()).toBe(true)
  })

  it('hides while a submitted chat remains in flight and usable', async () => {
    const service = instance()
    const response = deferred<unknown>()
    service.request = vi.fn(() => response.promise)
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start: async () => service }))
    await runtime.update(true)
    const chat = runtime.request('/chat', 'POST', { text: 'hello' })
    await vi.waitFor(() => expect(service.request).toHaveBeenCalledOnce())
    await runtime.setSurfaceVisible(false)
    expect(service.stop).not.toHaveBeenCalled()
    response.resolve({ answer: 'finished' })
    await expect(chat).resolves.toEqual({ answer: 'finished' })
    await runtime.openSettings()
  })

  it('cleans a late old generation once and permits restart after shutdown', async () => {
    const late = deferred<FullPetInstance>()
    const old = instance(),
      next = instance()
    const start = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue(next)
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start }))
    const starting = runtime.startService()
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    const stopping = runtime.shutdown()
    const restarting = runtime.startService()
    late.resolve(old)
    await Promise.all([starting, stopping, restarting])
    expect(old.stop).toHaveBeenCalledOnce()
    expect(old.setSurfaceVisible).not.toHaveBeenCalled()
    expect(start).toHaveBeenCalledTimes(2)
    await Promise.all([runtime.shutdown(), runtime.shutdown()])
    expect(next.stop).toHaveBeenCalledOnce()
  })

  it('recovers startup failures and preserves update(false) as true shutdown', async () => {
    const service = instance()
    const start = vi
      .fn()
      .mockRejectedValueOnce(new Error('startup failed'))
      .mockResolvedValue(service)
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start }))
    await expect(runtime.startService()).rejects.toThrow('startup failed')
    await runtime.update(true, true)
    expect(service.setPaused).toHaveBeenLastCalledWith(true)
    await runtime.update(false)
    expect(service.stop).toHaveBeenCalledOnce()
    await expect(runtime.request('/config')).rejects.toThrow('请先启动')
  })

  it('does not carry an old display intent into an explicit backend-only restart', async () => {
    const service = instance()
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start: async () => service }))
    await runtime.update(true)
    await runtime.shutdown()
    await runtime.startService()
    expect(service.setSurfaceVisible).toHaveBeenLastCalledWith(false)
  })

  it('applies latest hide and suppression before delivering a late startup', async () => {
    const late = deferred<FullPetInstance>(),
      service = instance()
    const start = vi.fn(() => late.promise)
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start }))
    const starting = runtime.update(true)
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    const hidden = runtime.setSurfaceVisible(false)
    const suppressed = runtime.setSuppressed(true)
    late.resolve(service)
    await Promise.all([starting, hidden, suppressed])
    expect(service.setSurfaceVisible).toHaveBeenLastCalledWith(false)
    expect(service.setSuppressed).toHaveBeenLastCalledWith(true)
  })

  it('allows a later state operation to recover a rejected transition', async () => {
    const service = instance(),
      start = vi.fn(async () => service)
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start }))
    await runtime.startService()
    service.setPaused = vi.fn().mockImplementationOnce(() => {
      throw new Error('window failed')
    })
    await expect(runtime.setPaused(true)).rejects.toThrow('window failed')
    await runtime.setPaused(false)
    expect(start).toHaveBeenCalledOnce()
    expect(service.setPaused).toHaveBeenLastCalledWith(false)
  })

  it('forwards PATCH and leaves versioned saves outside the lifecycle queue', async () => {
    const service = instance(),
      saving = deferred<any>()
    service.saveConfiguration = vi.fn(() => saving.promise)
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start: async () => service }))
    await expect(runtime.getConfiguration()).rejects.toThrow('请先启动')
    await runtime.startService()
    await runtime.request('/todos/task_1', 'PATCH', { done: true })
    expect(service.request).toHaveBeenCalledWith('/todos/task_1', 'PATCH', { done: true })
    const snapshot = await runtime.getConfiguration()
    const input = { revision: snapshot.revision, entry: 'main', value: { pets: [] } }
    const result = runtime.saveConfiguration(input)
    await vi.waitFor(() => expect(service.saveConfiguration).toHaveBeenCalledWith(input))
    await runtime.setSurfaceVisible(false)
    expect(service.stop).not.toHaveBeenCalled()
    saving.resolve({ ok: false, code: 'conflict', error: 'refresh' })
    await expect(result).resolves.toMatchObject({ ok: false, code: 'conflict' })
  })
})

describe('runtime chat memory delegation', () => {
  it('delegates append to the active authority and preserves transport and business errors', async () => {
    const service = instance()
    service.appendChatTurn = vi.fn(async () => undefined)
    const runtime = new DshPetRuntime(undefined, undefined, () => ({ start: async () => service }))
    await runtime.startService()
    const controller = new AbortController()
    await runtime.appendChatTurn('fish', 'hello', 'reply', controller.signal)
    expect(service.appendChatTurn).toHaveBeenCalledWith('fish', 'hello', 'reply', controller.signal)
    vi.mocked(service.request).mockRejectedValueOnce(new Error('memory corrupt'))
    await expect(runtime.readChatMessages('fish')).rejects.toThrow('memory corrupt')
    vi.mocked(service.request).mockRejectedValueOnce(new Error('clear unavailable'))
    await expect(runtime.clearChatMessages('fish')).rejects.toThrow('clear unavailable')
    vi.mocked(service.request).mockResolvedValueOnce({ ok: false })
    await expect(runtime.clearChatMessages('fish')).rejects.toThrow('清空伙伴对话历史失败')
    await runtime.shutdown()
    await expect(runtime.appendChatTurn('fish', 'hello', 'reply')).rejects.toThrow('未就绪')
  })
})
