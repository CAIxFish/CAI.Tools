import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const m = vi.hoisted(() => ({
  handles: 0,
  runnerOptions: null as any,
  drop: null as ((files: unknown) => Promise<void>) | null,
  showWindow: vi.fn(),
  send: vi.fn(),
  handlers: new Map<string, (...args: any[]) => any>(),
  listeners: new Map<string, () => void>(),
  data: {} as any,
  put: vi.fn(),
  stat: vi.fn(),
  tray: vi.fn(),
  refresh: vi.fn(),
  runtime: {
    setSuppressed: vi.fn(),
    setPaused: vi.fn(),
    startService: vi.fn(),
    setSurfaceVisible: vi.fn(),
    shutdown: vi.fn(),
    openSettings: vi.fn(),
    request: vi.fn(),
    getConfiguration: vi.fn(),
    saveConfiguration: vi.fn()
  },
  runner: { open: vi.fn(), close: vi.fn(), isActive: vi.fn() },
  companion: { cleanup: vi.fn(), cancel: vi.fn(), review: vi.fn() }
}))
vi.mock('electron', () => ({
  dialog: { showMessageBox: vi.fn() },
  ipcMain: {
    handle: (name: string, fn: (...args: any[]) => any) => {
      m.handles++
      m.handlers.set(name, fn)
    }
  },
  powerMonitor: {
    on: (name: string, fn: () => void) => m.listeners.set(name, fn),
    removeListener: (name: string) => m.listeners.delete(name)
  },
  screen: {
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }),
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayMatching: () => ({ workArea: { x: -1000, y: 0, width: 1000, height: 800 } }),
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } })
  }
}))
vi.mock('node:fs', () => ({ promises: { stat: m.stat } }))
vi.mock('../../src/main/api/shared/database', () => ({
  default: { dbGet: () => m.data, dbPut: m.put }
}))
vi.mock('../../src/main/managers/windowManager', () => ({
  default: {
    setDesktopCompanionTrayItems: m.tray,
    refreshTrayMenu: m.refresh,
    showWindow: m.showWindow,
    getMainWindow: () => ({ webContents: { send: m.send } }),
    showSettings: vi.fn()
  }
}))
vi.mock('../../src/main/core/desktopPet/dshPetRuntime', () => ({
  DshPetRuntime: class {
    constructor(drop: (files: unknown) => Promise<void>) {
      m.drop = drop
      return m.runtime
    }
  }
}))
vi.mock('../../src/main/core/desktopPet/runnerGameManager', () => ({
  RunnerGameManager: class {
    constructor(options: any) {
      m.runnerOptions = options
      return m.runner
    }
  }
}))
vi.mock('../../src/main/core/desktopPet/companionManager', () => ({
  CompanionManager: class {
    constructor() {
      return m.companion
    }
  }
}))

/**
 * 创建可控的异步屏障。
 * @returns 可解除的 Promise 和其完成函数。
 */
function barrier() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
/**
 * 等待异步同步链排空。
 * @returns 完成后的 Promise。
 */
async function flush() {
  for (let i = 0; i < 15; i++) await Promise.resolve()
}
/**
 * 每例载入独立宿主实例。
 * @returns 新宿主实例。
 */
async function host() {
  return (await import('../../src/main/core/floatingBallManager')).default
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  m.handlers.clear()
  m.listeners.clear()
  m.handles = 0
  m.data = {
    floatingBallEnabled: false,
    desktopPet: {
      version: 1,
      mode: 'pet',
      petId: 'dsh-pet',
      size: 'medium',
      paused: false,
      lookEnabled: false
    }
  }
  m.put.mockImplementation((_key, value) => {
    m.data = value
    return { ok: true }
  })
  for (const fn of Object.values(m.runtime)) fn.mockReset().mockResolvedValue(undefined)
  m.runtime.request.mockResolvedValue({ user: 'C:\\pet\\user.json' })
  m.runtime.getConfiguration.mockResolvedValue({
    revision: 'r1',
    config: { main: { pets: [{ id: 'one' }, { id: 'two' }], other: 'keep' } }
  })
  m.runtime.saveConfiguration.mockResolvedValue({ ok: true })
  m.runner.isActive.mockReturnValue(false)
  m.stat.mockReset()
  m.drop = null
})

afterEach(() => {
  vi.useRealTimers()
})

describe('桌面伙伴宿主回归', () => {
  it('真实文件和目录经拖放回调延迟交付，过滤无效路径', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-host-drop-'))
    try {
      const file = path.join(root, 'hello.txt')
      const directory = path.join(root, 'folder')
      await fs.writeFile(file, 'hello')
      await fs.mkdir(directory)
      m.stat.mockImplementation(fs.stat)
      const h = await host()
      await h.init()
      await h.setEnabled(true)
      vi.useFakeTimers()
      await m.drop!([file, directory, 'relative.txt', null, path.join(root, 'missing')])
      expect(m.showWindow).toHaveBeenCalledOnce()
      expect(m.send).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(500)
      expect(m.send).toHaveBeenCalledExactlyOnceWith('floating-ball-files', [
        { path: file, name: 'hello.txt', isDirectory: false },
        { path: directory, name: 'folder', isDirectory: true }
      ])
      m.showWindow.mockClear()
      m.send.mockClear()
      await m.drop!(['relative.txt', path.join(root, 'missing'), 42])
      await m.drop!('invalid')
      await m.drop!(Array(101).fill(file))
      await vi.advanceTimersByTimeAsync(500)
      expect(m.showWindow).not.toHaveBeenCalled()
      expect(m.send).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it.each(['hide', 'lock', 'quit'] as const)(
    '已安排的文件投递在 %s 后取消',
    async (action) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-host-drop-'))
      try {
        const file = path.join(root, 'hello.txt')
        await fs.writeFile(file, 'hello')
        m.stat.mockImplementation(fs.stat)
        const h = await host()
        await h.init()
        await h.setEnabled(true)
        vi.useFakeTimers()
        await m.drop!([file])
        expect(m.showWindow).toHaveBeenCalledOnce()
        if (action === 'hide') await h.setEnabled(false)
        if (action === 'lock') m.listeners.get('lock-screen')!()
        if (action === 'quit') await h.cleanup()
        await vi.advanceTimersByTimeAsync(500)
        expect(m.send).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
        await fs.rm(root, { recursive: true, force: true })
      }
    }
  )

  it('文件校验期间显示代次变化时丢弃过期投递', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-host-drop-'))
    try {
      const file = path.join(root, 'hello.txt')
      await fs.writeFile(file, 'hello')
      const gate = barrier()
      m.stat.mockImplementation(async (name) => {
        await gate.promise
        return fs.stat(name)
      })
      const h = await host()
      await h.init()
      await h.setEnabled(true)
      vi.useFakeTimers()
      const dropping = m.drop!([file])
      await h.setEnabled(false)
      await h.setEnabled(true)
      gate.resolve()
      await dropping
      await vi.advanceTimersByTimeAsync(500)
      expect(m.showWindow).not.toHaveBeenCalled()
      expect(m.send).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('隐藏保留服务和独立游戏', async () => {
    const h = await host()
    await h.init()
    await h.setEnabled(true)
    m.runner.isActive.mockReturnValue(true)
    await h.setEnabled(false)
    expect(m.runtime.setSurfaceVisible).toHaveBeenLastCalledWith(false)
    expect(m.runtime.shutdown).not.toHaveBeenCalled()
    expect(m.runner.close).not.toHaveBeenCalled()
  })
  it('锁屏和挂起独立门控，恢复一项不会解除另一项', async () => {
    const h = await host()
    await h.init()
    await h.setEnabled(true)
    m.listeners.get('lock-screen')!()
    await flush()
    m.listeners.get('suspend')!()
    await flush()
    m.listeners.get('unlock-screen')!()
    await flush()
    expect(m.runtime.setSuppressed).toHaveBeenLastCalledWith(true)
    expect(m.runtime.setSurfaceVisible).toHaveBeenLastCalledWith(false)
    m.listeners.get('resume')!()
    await flush()
    expect(m.runtime.setSuppressed).toHaveBeenLastCalledWith(false)
    expect(m.runtime.setSurfaceVisible).toHaveBeenLastCalledWith(true)
    expect(m.runtime.shutdown).not.toHaveBeenCalled()
  })
  it('隐藏时可读取保存配置并打开兼容页，不显示伙伴', async () => {
    const h = await host()
    await h.init()
    await h.getCompanionConfiguration()
    await h.saveCompanionConfiguration({ revision: 'r1', entry: 'main', value: {} } as any)
    await h.openFullPetSettings()
    expect(m.runtime.openSettings).toHaveBeenCalledOnce()
    expect(m.runtime.saveConfiguration).toHaveBeenCalledOnce()
    expect(m.runtime.setSurfaceVisible).not.toHaveBeenCalledWith(true)
    expect(h.isEnabled()).toBe(false)
  })
  it('隐藏且没有旧窗口时可由托盘启动独立快跑', async () => {
    const h = await host()
    await h.init()
    const items = m.tray.mock.calls.at(-1)![0]()
    items.find((item: any) => item.label === '桌面快跑').click()
    expect(m.runner.open).toHaveBeenCalledOnce()
  })
  it('启动晚于隐藏完成时不会重新显示', async () => {
    const gate = barrier()
    m.runtime.startService.mockReturnValueOnce(gate.promise)
    const h = await host()
    await h.init()
    const opening = h.setEnabled(true)
    await flush()
    await h.setEnabled(false)
    gate.resolve()
    await opening
    expect(m.runtime.setSurfaceVisible).not.toHaveBeenCalledWith(true)
  })
  it('过期同步错误不会污染最新状态', async () => {
    let reject!: (error: Error) => void
    m.runtime.startService.mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail
      })
    )
    const h = await host()
    await h.init()
    const opening = h.setEnabled(true)
    await flush()
    await h.setEnabled(false)
    reject(new Error('过期错误'))
    await opening
    expect(h.getSnapshot().error).toBeNull()
  })
  it('清理复用同一 Promise，等待 shutdown 且关闭游戏不恢复', async () => {
    const gate = barrier()
    m.runtime.shutdown.mockReturnValue(gate.promise)
    m.runner.close.mockImplementationOnce(() => m.runnerOptions.restore())
    const h = await host()
    await h.init()
    const first = h.cleanup()
    const second = h.cleanup()
    expect(first).toBe(second)
    expect(m.runner.close).toHaveBeenCalledOnce()
    let done = false
    void first.then(() => {
      done = true
    })
    await flush()
    expect(done).toBe(false)
    gate.resolve()
    await first
    expect(done).toBe(true)
    expect(m.runtime.startService).not.toHaveBeenCalled()
  })
  it('退出期间被阻塞的兼容页不得重新启动服务', async () => {
    const gate = barrier()
    m.runtime.setSuppressed.mockReturnValueOnce(gate.promise)
    const h = await host()
    await h.init()
    const opening = h.openFullPetSettings()
    await flush()
    await h.cleanup()
    gate.resolve()
    await expect(opening).rejects.toThrow('退出')
    expect(m.runtime.startService).not.toHaveBeenCalled()
    expect(m.runtime.openSettings).not.toHaveBeenCalled()
  })
  it('备份失败不启动或发布 IPC，明确读取入口可重试', async () => {
    const original = {
      floatingBallEnabled: true,
      desktopPet: { petId: 'builtin-default', size: 'medium' }
    }
    m.data = original
    m.put.mockReturnValueOnce({ ok: false, message: 'write failed' })
    m.stat.mockResolvedValue({})
    const h = await host()
    await expect(h.init()).rejects.toThrow('write failed')
    expect(m.data).toBe(original)
    expect(m.handlers.size).toBe(0)
    expect(m.runtime.startService).not.toHaveBeenCalled()
    await h.getCompanionConfiguration()
    expect(m.data.desktopCompanionMigration.geometryStatus).toBe('preserved-existing')
    expect(m.runtime.startService).toHaveBeenCalled()
    expect(m.handlers.size).toBe(6)
    expect(m.handles).toBe(6)
  })
  it('保留现有用户配置；空用户层只迁移第一实例并保留其他字段', async () => {
    m.data = {
      floatingBallEnabled: false,
      desktopPet: { petId: 'builtin-default', size: 'medium' },
      floatingBallPosition: { x: -900, y: 100 }
    }
    m.stat.mockResolvedValueOnce({})
    const existing = await host()
    await existing.init()
    await existing.getCompanionConfiguration()
    expect(m.runtime.saveConfiguration).not.toHaveBeenCalled()
    expect(m.data.desktopCompanionMigration.geometryStatus).toBe('preserved-existing')
    vi.resetModules()
    m.handlers.clear()
    m.listeners.clear()
    m.runtime.startService.mockClear()
    m.data = {
      floatingBallEnabled: false,
      desktopPet: { petId: 'builtin-default', size: 'medium' },
      floatingBallPosition: { x: -900, y: 100 }
    }
    m.stat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    const fresh = await host()
    await fresh.init()
    await fresh.getCompanionConfiguration()
    await fresh.getCompanionConfiguration()
    expect(m.runtime.saveConfiguration).toHaveBeenCalledOnce()
    const value = m.runtime.saveConfiguration.mock.calls[0][0].value
    expect(value.other).toBe('keep')
    expect(value.pets[1]).toEqual({ id: 'two' })
    expect(value.pets[0]).toMatchObject({
      id: 'one',
      size: 341,
      position: { corner: 'top-left', marginX: -900, marginY: 100 }
    })
  })
})
