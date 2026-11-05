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
  reactions: undefined as any,
  idleOrigin: 0,
  idleRead: vi.fn(),
  autoSleepAdapter: null as any,
  put: vi.fn(),
  stat: vi.fn(),
  copyFile: vi.fn(),
  tray: vi.fn(),
  refresh: vi.fn(),
  runtime: {
    setSuppressed: vi.fn(),
    setPaused: vi.fn(),
    getAutoSleepAdapter: vi.fn(),
    canAutoSleep: vi.fn(),
    startService: vi.fn(),
    setSurfaceVisible: vi.fn(),
    shutdown: vi.fn(),
    openSettings: vi.fn(),
    request: vi.fn(),
    getConfiguration: vi.fn(),
    saveConfiguration: vi.fn(),
    restoreConfiguration: vi.fn(),
    openOfflineConfiguration: vi.fn()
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
    getSystemIdleTime: () => m.idleRead(),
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
vi.mock('node:fs', () => ({
  constants: { COPYFILE_EXCL: 1 },
  promises: { stat: m.stat, copyFile: m.copyFile }
}))
vi.mock('../../src/main/api/shared/database', () => ({
  default: {
    dbGet: (key: string) => (key === 'desktop-pet-reactions' ? m.reactions : m.data),
    dbPut: m.put
  }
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
function barrier(): { promise: Promise<void>; resolve: () => void } {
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
async function flush(): Promise<void> {
  for (let i = 0; i < 15; i++) await Promise.resolve()
}
/**
 * 推进宿主 fake timer 并排空由采样触发的异步同步。
 * @param seconds 虚拟经过的秒数。
 * @returns 定时器与异步状态收敛后的 Promise。
 */
async function advanceHost(seconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(seconds * 1000)
  await flush()
}
/**
 * 构建可观察所有权的自动睡眠适配器替身。
 * @param ids 当前可见且候选的伙伴标识。
 * @returns 适配器与自动/手动睡眠 token 状态。
 */
function sleepAdapter(ids: string[]) {
  const sleeping = new Map<string, string>()
  return {
    sleeping,
    adapter: {
      listEligibleIds: vi.fn(() => ids.filter((id) => !sleeping.has(id))),
      enter: vi.fn((id: string, token: string, allowed: () => boolean) => {
        if (!allowed() || sleeping.has(id)) return false
        sleeping.set(id, token)
        return true
      }),
      owns: vi.fn((id: string, token: string) => sleeping.get(id) === token),
      wake: vi.fn((id: string, token: string) => {
        if (sleeping.get(id) !== token) return false
        sleeping.delete(id)
        return true
      })
    }
  }
}
/**
 * 每例载入独立宿主实例。
 * @returns 新宿主实例。
 */
async function host(): Promise<typeof import('../../src/main/core/floatingBallManager').default> {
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
  m.reactions = undefined
  m.idleOrigin = 0
  m.idleRead.mockReset().mockImplementation(() => Math.max(0, Math.floor(Date.now() / 1000) - m.idleOrigin))
  m.autoSleepAdapter = null
  m.copyFile.mockReset()
  m.copyFile.mockResolvedValue(undefined)
  m.put.mockImplementation((_key, value) => {
    m.data = value
    return { ok: true }
  })
  for (const fn of Object.values(m.runtime)) fn.mockReset().mockResolvedValue(undefined)
  m.runtime.getAutoSleepAdapter.mockImplementation(() => m.autoSleepAdapter)
  m.runtime.canAutoSleep.mockImplementation(() => !!m.autoSleepAdapter)
  // 离线门面复用同一桩对象，启动前迁移仍走既有的读取与写入断言。
  m.runtime.openOfflineConfiguration.mockImplementation(async () => m.runtime)
  m.runtime.request.mockResolvedValue({ user: 'C:\\pet\\user.json' })
  m.runtime.getConfiguration.mockResolvedValue({
    revision: 'r1',
    config: { main: { pets: [{ id: 'one' }, { id: 'two' }], other: 'keep' } }
  })
  m.runtime.saveConfiguration.mockImplementation(async (input: any) => ({
    ok: true,
    snapshot: { revision: 'r2', config: { main: input.value } }
  }))
  m.runtime.restoreConfiguration.mockImplementation(async (input: any) => ({
    ok: true,
    snapshot: { revision: 'r2', config: { main: input.value } }
  }))
  m.runner.isActive.mockReturnValue(false)
  m.stat.mockReset()
  m.drop = null
})

afterEach(() => {
  vi.useRealTimers()
})

describe('桌面伙伴宿主回归', () => {
  it('读取旧 aiReactions 时忽略该键且不回写', async () => {
    m.data.desktopPet = {
      version: 1,
      mode: 'pet',
      petId: 'dsh-pet',
      size: 'medium',
      paused: false,
      aiReactions: true,
      lookEnabled: false
    }
    const h = await host()
    await h.init()
    // 投影只暴露仍生效字段，退役键不得出现在设置页数据里。
    expect(h.getSnapshot().config).not.toHaveProperty('aiReactions')
    // 迁移写回后活跃配置同样不得携带退役键，原始值只保留在回滚快照中。
    expect(m.data.desktopPet).not.toHaveProperty('aiReactions')
    expect(m.data.desktopCompanionMigration.previousDesktopPet.aiReactions).toBe(true)
  })

  it('已完成迁移时仍清理遗留 aiReactions', async () => {
    m.data.desktopCompanionMigration = {
      version: 2,
      migratedAt: 1,
      reason: 'already-applied',
      geometryStatus: 'applied',
      previousDesktopPet: { petId: 'builtin-default' },
      previousReactions: null
    }
    m.data.desktopPet = {
      version: 1,
      mode: 'pet',
      petId: 'dsh-pet',
      size: 'medium',
      paused: true,
      aiReactions: true,
      lookEnabled: false
    }
    const h = await host()
    await h.init()
    // 终态记录默认不重写迁移，但退役键必须在启动读取时从活跃配置清除。
    expect(h.getSnapshot().config).not.toHaveProperty('aiReactions')
    expect(m.data.desktopPet).not.toHaveProperty('aiReactions')
  })

  it('列出与恢复迁移快照，恢复先备份并经引擎配置路由写回', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-host-snapshot-'))
    const configDir = path.join(root, 'desktop-pet', 'dsh-pet')
    const userConfig = path.join(configDir, 'main-config.jsonc')
    const snapshot = 'main-config.jsonc.bak-2026-11-04T09-00-00-000Z'
    const previousRoot = process.env.ZTOOLS_DATA_ROOT
    try {
      await fs.mkdir(configDir, { recursive: true })
      await fs.writeFile(userConfig, '{"pets":[{"id":"current"}]}')
      await fs.writeFile(path.join(configDir, snapshot), '{"pets":[{"id":"old"}]}')
      process.env.ZTOOLS_DATA_ROOT = root
      m.runtime.request.mockImplementation(
        async (route: string, method: string, layer?: unknown) =>
          method === 'PUT' ? { ok: true } : { user: userConfig, layer }
      )
      const h = await host()
      await h.init()
      await expect(h.listCompanionSnapshots()).resolves.toMatchObject([
        { name: snapshot, kind: 'backup' }
      ])
      const result = await h.restoreCompanionSnapshot(snapshot)
      expect(m.runtime.restoreConfiguration).toHaveBeenCalledWith({
        revision: 'r1',
        entry: 'main',
        value: { pets: [{ id: 'old' }] }
      })
      expect(result.backupPath).toContain('main-config.jsonc.bak-')
      // 新备份必须保存恢复前的当前层内容。
      expect(await fs.readFile(result.backupPath!, 'utf8')).toBe('{"pets":[{"id":"current"}]}')
      expect(await fs.readFile(path.join(configDir, snapshot), 'utf8')).toBe(
        '{"pets":[{"id":"old"}]}'
      )
    } finally {
      if (previousRoot === undefined) delete process.env.ZTOOLS_DATA_ROOT
      else process.env.ZTOOLS_DATA_ROOT = previousRoot
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('恢复前固定版本遇到并发更新时拒绝覆盖并保留备份', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-host-retry-'))
    const configDir = path.join(root, 'desktop-pet', 'dsh-pet')
    const userConfig = path.join(configDir, 'main-config.jsonc')
    const snapshot = 'main-config.jsonc.bak-2026-11-04T09-00-00-000Z'
    const previousRoot = process.env.ZTOOLS_DATA_ROOT
    try {
      await fs.mkdir(configDir, { recursive: true })
      await fs.writeFile(userConfig, '{"pets":[{"id":"current"}]}')
      await fs.writeFile(path.join(configDir, snapshot), '{"pets":[{"id":"old"}]}')
      process.env.ZTOOLS_DATA_ROOT = root
      let revision = 'r1'
      m.runtime.getConfiguration.mockImplementation(async () => ({
        revision,
        config: { main: { pets: [{ id: 'dsh-pet', display: 'desktop' }] } }
      }))
      m.runtime.restoreConfiguration.mockImplementation(async (input: any) => {
        // 模拟另一设置入口在恢复确认期间先写入新版本；旧版本条件写必须被拒绝。
        expect(input.revision).toBe('r1')
        revision = 'r2'
        await fs.writeFile(userConfig, '{"pets":[{"id":"concurrent"}]}')
        return { ok: false, code: 'conflict', error: '伙伴配置在此期间已被修改，恢复已取消。请重试。' }
      })
      const h = await host()
      await h.init()
      await expect(h.restoreCompanionSnapshot(snapshot)).rejects.toThrow('恢复已取消')
      // 只提交一次旧版本条件写，不能重读 r2 后把用户刚写入的内容覆盖掉。
      expect(m.runtime.restoreConfiguration).toHaveBeenCalledOnce()
      expect(m.runtime.restoreConfiguration.mock.calls[0][0].revision).toBe('r1')
      expect(await fs.readFile(userConfig, 'utf8')).toBe('{"pets":[{"id":"concurrent"}]}')
      const backups = (await fs.readdir(configDir)).filter((name) => name.startsWith('main-config.jsonc.bak-'))
      expect(backups.length).toBeGreaterThan(1)
      expect(
        await fs.readFile(
          path.join(configDir, backups.find((name) => name !== snapshot)!),
          'utf8'
        )
      ).toBe('{"pets":[{"id":"current"}]}')
      expect(await fs.readFile(path.join(configDir, snapshot), 'utf8')).toBe(
        '{"pets":[{"id":"old"}]}'
      )
    } finally {
      if (previousRoot === undefined) delete process.env.ZTOOLS_DATA_ROOT
      else process.env.ZTOOLS_DATA_ROOT = previousRoot
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('首次条件写冲突即拒绝恢复并保留源快照与恢复前备份', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-host-conflict-'))
    const configDir = path.join(root, 'desktop-pet', 'dsh-pet')
    const userConfig = path.join(configDir, 'main-config.jsonc')
    const snapshot = 'main-config.jsonc.bak-2026-11-04T09-00-00-000Z'
    const previousRoot = process.env.ZTOOLS_DATA_ROOT
    try {
      await fs.mkdir(configDir, { recursive: true })
      await fs.writeFile(userConfig, '{"pets":[{"id":"current"}]}')
      await fs.writeFile(path.join(configDir, snapshot), '{"pets":[{"id":"old"}]}')
      process.env.ZTOOLS_DATA_ROOT = root
      m.runtime.getConfiguration.mockResolvedValue({
        revision: 'r1',
        config: { main: { pets: [{ id: 'dsh-pet', display: 'desktop' }] } }
      })
      m.runtime.restoreConfiguration.mockResolvedValue({
        ok: false,
        code: 'conflict',
        error: '伙伴配置在此期间已被修改，恢复已取消。请重试。'
      })
      const h = await host()
      await h.init()
      await expect(h.restoreCompanionSnapshot(snapshot)).rejects.toThrow('恢复已取消')
      expect(m.runtime.restoreConfiguration).toHaveBeenCalledOnce()
      // 拒绝后配置保持原样，源快照与恢复前备份均未被删除。
      expect(await fs.readFile(userConfig, 'utf8')).toBe('{"pets":[{"id":"current"}]}')
      expect(await fs.readFile(path.join(configDir, snapshot), 'utf8')).toBe(
        '{"pets":[{"id":"old"}]}'
      )
      const backups = await fs.readdir(configDir)
      expect(backups.some((name) => name.startsWith('main-config.jsonc.bak-2026'))).toBe(true)
    } finally {
      if (previousRoot === undefined) delete process.env.ZTOOLS_DATA_ROOT
      else process.env.ZTOOLS_DATA_ROOT = previousRoot
      await fs.rm(root, { recursive: true, force: true })
    }
  })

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

  it.each(['hide', 'lock', 'quit'] as const)('已安排的文件投递在 %s 后取消', async (action) => {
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
  })

  it('文件校验期间显示代次变化时丢弃过期投递', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-host-drop-'))
    try {
      const file = path.join(root, 'hello.txt')
      await fs.writeFile(file, 'hello')
      const gate = barrier()
      const h = await host()
      await h.init()
      await h.setEnabled(true)
      m.stat.mockImplementation(async (name) => {
        await gate.promise
        return fs.stat(name)
      })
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
  it('启用开关派生唯一目标实例 display，并在显示前经统一配置队列写回', async () => {
    m.stat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    m.runtime.getConfiguration.mockResolvedValue({
      revision: 'r1',
      config: { main: { pets: [{ id: 'one' }], other: 'keep' } }
    })
    const h = await host()
    await h.init()
    await h.setEnabled(true)
    const shownAt = m.runtime.setSurfaceVisible.mock.invocationCallOrder[0]
    const saveInput = m.runtime.saveConfiguration.mock.calls.at(-1)![0]
    // 只改目标实例 display，顶层与实例的未知字段随快照原样回传。
    expect(saveInput).toMatchObject({ entry: 'main', revision: 'r1' })
    expect(saveInput.value.pets[0]).toMatchObject({ id: 'one', display: 'desktop' })
    expect(saveInput.value.other).toBe('keep')
    expect(m.runtime.saveConfiguration.mock.invocationCallOrder.at(-1)!).toBeLessThan(shownAt)
    await h.setEnabled(false)
    expect(m.runtime.saveConfiguration.mock.calls.at(-1)![0].value.pets[0].display).toBe('none')
  })
  it('空库首次启用时基线先落盘，再启动引擎', async () => {
    m.data = { floatingBallEnabled: false }
    m.stat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    m.runtime.getConfiguration.mockResolvedValue({
      revision: 'r1',
      config: {
        main: {
          pets: [
            { id: 'main', size: 462, display: 'both', whisperEnabled: true, balanceEnabled: true }
          ]
        }
      }
    })
    const h = await host()
    await h.init()
    await h.setEnabled(true)
    const baseline = m.runtime.saveConfiguration.mock.calls[0][0].value
    expect(baseline.pets[0]).toMatchObject({
      size: 341,
      display: 'desktop',
      whisperEnabled: false,
      balanceEnabled: false
    })
    // 顺序断言：写入必须发生在引擎启动之前，否则默认值会先于基线生效。
    expect(m.runtime.saveConfiguration.mock.invocationCallOrder[0]).toBeLessThan(
      m.runtime.startService.mock.invocationCallOrder[0]
    )
    expect(m.data.desktopCompanionMigration).toMatchObject({ geometryStatus: 'applied' })
  })
  it('多实例且无唯一目标时可见性派生跳过写入并告警', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = await host()
      await h.init()
      await h.setEnabled(true)
      expect(m.runtime.saveConfiguration).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith(
        '[DesktopPet] 显示派生跳过：无法唯一确定目标实例',
        expect.objectContaining({ desired: 'desktop', detail: 'missing-target', count: 2 })
      )
    } finally {
      warn.mockRestore()
    }
  })
  it('display 派生按 CAI 记录的目标实例写回，不盲改第一个实例', async () => {
    m.data = {
      floatingBallEnabled: false,
      desktopCompanionMigration: {
        geometryStatus: 'applied',
        targetPetId: 'two',
        reason: 'no-legacy'
      }
    }
    const h = await host()
    await h.init()
    await h.setEnabled(true)
    const pets = m.runtime.saveConfiguration.mock.calls.at(-1)![0].value.pets
    expect(pets[1]).toMatchObject({ id: 'two', display: 'desktop' })
    expect(pets[0].display).toBeUndefined()
  })
  it(
    '定时空闲采样遵守显示、暂停、锁屏、游戏与退出门控',
    /**
     * 验证宿主定时采样不会越过生命周期或可见性边界。
     * @returns 用例完成后的 Promise。
     */
    async () => {
      vi.useFakeTimers({ now: 0 })
      m.idleRead.mockImplementation(
        () => Math.max(0, Math.floor(Date.now() / 1000) - m.idleOrigin)
      )
      const ids = ['one', 'two']
      const { adapter, sleeping } = sleepAdapter(ids)
      m.autoSleepAdapter = adapter
      const h = await host()
      await h.init()

      // 隐藏期间的定时采样不能触发新的自动入睡。
      await advanceHost(31)
      expect(adapter.enter).not.toHaveBeenCalled()
      await h.setEnabled(true)
      await advanceHost(31)
      expect([...sleeping.keys()]).toEqual(['one', 'two'])

      // 手动接管 one 后，宿主不得用旧 token 唤醒它。
      const autoOne = sleeping.get('one')
      const autoTwo = sleeping.get('two')
      sleeping.set('one', 'manual-token')
      // 隐藏期间发生输入时保留剩余自动睡眠，重新显示后再条件唤醒。
      m.idleOrigin = Math.floor(Date.now() / 1000)
      await h.setEnabled(false)
      await advanceHost(2)
      expect(sleeping.get('one')).toBe('manual-token')
      expect(sleeping.get('two')).toEqual(expect.any(String))
      await h.setEnabled(true)
      expect([...sleeping.keys()]).toEqual(['one'])
      expect(adapter.wake).toHaveBeenCalledOnce()
      expect(adapter.wake).toHaveBeenCalledWith('two', autoTwo)
      expect(adapter.wake).not.toHaveBeenCalledWith('one', autoOne)

      // 暂停时不创建新睡眠；恢复后仍可按空闲阈值继续采样。
      ids.push('three')
      const paused = {
        version: 1,
        mode: 'pet',
        petId: 'dsh-pet',
        size: 'medium',
        paused: true,
        lookEnabled: false
      }
      h.setPetConfig(paused)
      await flush()
      const callsBeforePause = adapter.enter.mock.calls.length
      await advanceHost(31)
      expect(adapter.enter).toHaveBeenCalledTimes(callsBeforePause)
      h.setPetConfig({ ...paused, paused: false })
      await flush()
      await advanceHost(31)
      expect(sleeping.has('three')).toBe(true)

      // 锁屏和独立游戏都暂停新入睡，回到桌面后计时才继续。
      ids.push('four')
      m.listeners.get('lock-screen')!()
      await flush()
      const callsBeforeLock = adapter.enter.mock.calls.length
      await advanceHost(31)
      expect(adapter.enter).toHaveBeenCalledTimes(callsBeforeLock)
      m.listeners.get('unlock-screen')!()
      await flush()
      await advanceHost(1)
      expect(sleeping.has('four')).toBe(true)

      ids.push('five')
      m.runner.isActive.mockReturnValue(true)
      m.runnerOptions.hide()
      await flush()
      const callsBeforeGame = adapter.enter.mock.calls.length
      await advanceHost(31)
      expect(adapter.enter).toHaveBeenCalledTimes(callsBeforeGame)
      m.runner.isActive.mockReturnValue(false)
      m.runnerOptions.restore()
      await flush()
      await advanceHost(1)
      expect(sleeping.has('five')).toBe(true)

      // 退出会释放本代 token 并清除间隔器，后续虚拟时间不得再采样或入睡。
      ids.push('six')
      await h.cleanup()
      const readsAtExit = m.idleRead.mock.calls.length
      const entersAtExit = adapter.enter.mock.calls.length
      await advanceHost(31)
      expect(m.idleRead).toHaveBeenCalledTimes(readsAtExit)
      expect(adapter.enter).toHaveBeenCalledTimes(entersAtExit)
      expect([...sleeping.entries()]).toEqual([['one', 'manual-token']])
    }
  )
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
    m.runtime.getConfiguration.mockResolvedValue({
      revision: 'r1',
      config: { main: { pets: [{ id: 'one', size: 500, display: 'both' }] } }
    })
    await h.getCompanionConfiguration()
    expect(m.data.desktopCompanionMigration.geometryStatus).toBe('preserved-existing')
    expect(m.runtime.startService).toHaveBeenCalled()
    expect(m.handlers.size).toBe(6)
    expect(m.handles).toBe(6)
  })
  it('保留现有用户配置；多实例歧义只留记录不改配置', async () => {
    m.data = {
      floatingBallEnabled: false,
      desktopPet: { petId: 'builtin-default', size: 'medium' },
      floatingBallPosition: { x: -900, y: 100 }
    }
    m.stat.mockResolvedValueOnce({})
    m.runtime.getConfiguration.mockResolvedValue({
      revision: 'r1',
      config: {
        main: {
          pets: [{ id: 'one', size: 500, display: 'both' }],
          chatModel: { provider: 'openai', model: 'mimo-v2.6-flash' }
        }
      }
    })
    const existing = await host()
    await existing.init()
    await existing.getCompanionConfiguration()
    expect(m.runtime.saveConfiguration).not.toHaveBeenCalled()
    expect(m.copyFile).not.toHaveBeenCalled()
    expect(m.data.desktopCompanionMigration).toMatchObject({
      geometryStatus: 'preserved-existing',
      reason: 'preserved-existing'
    })
    vi.resetModules()
    m.handlers.clear()
    m.listeners.clear()
    m.runtime.startService.mockClear()
    m.runtime.getConfiguration.mockResolvedValue({
      revision: 'r1',
      config: { main: { pets: [{ id: 'one' }, { id: 'two' }] } }
    })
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
    expect(m.runtime.saveConfiguration).not.toHaveBeenCalled()
    expect(m.data.desktopCompanionMigration).toMatchObject({
      geometryStatus: 'pending',
      reason: 'skipped-ambiguous'
    })
  })
  it('空库走 no-legacy 并写入显式基线，归档旧反应模型但不使用它', async () => {
    m.data = { floatingBallEnabled: false }
    m.reactions = { enabled: true, modelRef: 'mimo-v2.6-flash' }
    m.stat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    m.runtime.getConfiguration.mockResolvedValue({
      revision: 'r1',
      config: {
        main: {
          pets: [
            {
              id: 'main',
              size: 462,
              sizePercent: 1.25,
              display: 'both',
              whisperEnabled: true,
              balanceEnabled: true,
              workStatusEnabled: true,
              fixedEnabled: true,
              position: { corner: 'bottom-right', marginX: 24, marginY: 80 }
            }
          ],
          chatModel: { provider: 'openai', model: 'mimo-v2.6-flash' },
          whisperModel: { provider: 'local', model: 'whisper-1' }
        }
      }
    })
    const h = await host()
    await h.init()
    expect(m.data.desktopCompanionMigration).toMatchObject({
      version: 2,
      reason: 'no-legacy',
      previousDesktopPet: null,
      previousReactions: { enabled: true, modelRef: 'mimo-v2.6-flash', retired: true }
    })
    await h.getCompanionConfiguration()
    const value = m.runtime.saveConfiguration.mock.calls[0][0].value
    expect(value.pets[0]).toMatchObject({
      id: 'main',
      size: 341,
      display: 'none',
      whisperEnabled: false,
      balanceEnabled: false,
      workStatusEnabled: true,
      fixedEnabled: true,
      position: { corner: 'bottom-right', marginX: 24, marginY: 80 }
    })
    expect(value.chatModel).toEqual({ provider: '', model: '' })
    expect(value.whisperModel).toEqual({ provider: '', model: '' })
    expect(m.data.desktopCompanionMigration).toMatchObject({
      geometryStatus: 'applied',
      targetPetId: 'main',
      reason: 'no-legacy'
    })
  })
  it('旧 small 覆盖上游 462，并按旧开关显式派生 display', async () => {
    m.data = {
      floatingBallEnabled: true,
      desktopPet: { petId: 'dsh-pet', size: 'small' }
    }
    m.stat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    m.runtime.getConfiguration.mockResolvedValue({
      revision: 'r1',
      config: {
        main: {
          pets: [
            { id: 'main', size: 462, display: 'both', whisperEnabled: true, balanceEnabled: true }
          ],
          chatModel: { provider: 'openai', model: 'mimo-v2.6-flash' }
        }
      }
    })
    const h = await host()
    await h.init()
    await h.getCompanionConfiguration()
    const value = m.runtime.saveConfiguration.mock.calls[0][0].value
    expect(value.pets[0]).toMatchObject({
      size: 228,
      display: 'desktop',
      whisperEnabled: false,
      balanceEnabled: false
    })
    expect(value.chatModel).toEqual({ provider: '', model: '' })
    expect(m.data.desktopCompanionMigration).toMatchObject({
      geometryStatus: 'applied',
      reason: 'legacy-host'
    })
  })
  it('基线校验失败不写 applied，保留可重试的 pending 记录', async () => {
    m.data = { floatingBallEnabled: false }
    m.stat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    m.runtime.getConfiguration.mockResolvedValue({
      revision: 'r1',
      config: { main: { pets: [{ id: 'main', size: 462, display: 'both' }] } }
    })
    m.runtime.saveConfiguration.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        revision: 'r2',
        config: { main: { pets: [{ id: 'main', size: 462, display: 'both' }] } }
      }
    })
    const h = await host()
    await h.init()
    await expect(h.getCompanionConfiguration()).rejects.toThrow('迁移校验失败')
    // 基线失败必须阻止引擎启动，避免默认值先产生真实副作用。
    expect(m.runtime.startService).not.toHaveBeenCalled()
    expect(m.data.desktopCompanionMigration).toMatchObject({
      geometryStatus: 'pending',
      baselineAttemptAt: expect.any(Number),
      baselinePendingSnapshot: expect.stringContaining('.pending-')
    })
    expect(m.copyFile).toHaveBeenCalledOnce()
    expect(String(m.copyFile.mock.calls[0][1])).toMatch(/\.pending-/)
  })
  it('pending + 已存在用户层先重试补写，成功后转 applied 并保留快照', async () => {
    const pending = {
      version: 2,
      migratedAt: 1,
      previousDesktopPet: { petId: 'dsh-pet', size: 'small' },
      previousPosition: null,
      previousFloatingBallEnabled: false,
      geometryStatus: 'pending',
      reason: 'legacy-host',
      previousReactions: null,
      baselineAttemptAt: 5
    }
    m.data = { floatingBallEnabled: true, desktopCompanionMigration: pending }
    m.stat.mockResolvedValue({})
    m.runtime.getConfiguration.mockResolvedValue({
      revision: 'r1',
      config: {
        main: {
          pets: [
            { id: 'main', size: 462, display: 'both', whisperEnabled: true, balanceEnabled: true }
          ],
          chatModel: { provider: 'openai', model: 'mimo-v2.6-flash' }
        }
      }
    })
    const h = await host()
    await h.init()
    await h.getCompanionConfiguration()
    // 首次调用是显式基线；后续派生写回来自“显示前重新派生 display”，不改变基线内容。
    expect(m.runtime.saveConfiguration.mock.calls[0][0].value.pets[0]).toMatchObject({
      size: 228,
      display: 'desktop',
      whisperEnabled: false,
      balanceEnabled: false
    })
    expect(m.copyFile).toHaveBeenCalledTimes(2)
    expect(String(m.copyFile.mock.calls[0][1])).toMatch(/\.bak-/)
    expect(String(m.copyFile.mock.calls[1][1])).toMatch(/\.pending-/)
    expect(m.data.desktopCompanionMigration).toMatchObject({
      geometryStatus: 'applied',
      targetPetId: 'main',
      baselineAttemptAt: expect.any(Number),
      baselinePendingSnapshot: expect.stringContaining('.pending-'),
      baselineBackupSnapshot: expect.stringContaining('.bak-')
    })
  })
  it('pending 重试先校验，已与基线一致时不再重复写入', async () => {
    const pending = {
      version: 2,
      migratedAt: 1,
      previousDesktopPet: { petId: 'dsh-pet', size: 'small' },
      previousPosition: null,
      previousFloatingBallEnabled: false,
      geometryStatus: 'pending',
      reason: 'legacy-host',
      previousReactions: null,
      baselineAttemptAt: 5,
      baselinePendingSnapshot: 'C:\\pet\\user.json.pending-2026-11-04T14-30-00-000Z'
    }
    m.data = { floatingBallEnabled: true, desktopCompanionMigration: pending }
    m.stat.mockResolvedValue({})
    m.runtime.getConfiguration.mockResolvedValue({
      revision: 'r1',
      config: {
        main: {
          pets: [
            {
              id: 'main',
              size: 228,
              display: 'desktop',
              whisperEnabled: false,
              balanceEnabled: false,
              position: { corner: 'top-right', marginX: 24, marginY: 100 }
            }
          ],
          chatModel: { provider: '', model: '' },
          whisperModel: { provider: '', model: '' }
        }
      }
    })
    const h = await host()
    await h.init()
    await h.getCompanionConfiguration()
    expect(m.runtime.saveConfiguration).not.toHaveBeenCalled()
    expect(m.copyFile).not.toHaveBeenCalled()
    expect(m.data.desktopCompanionMigration).toMatchObject({
      geometryStatus: 'applied',
      targetPetId: 'main',
      baselinePendingSnapshot: 'C:\\pet\\user.json.pending-2026-11-04T14-30-00-000Z'
    })
  })
})
