import { expect, it, vi } from 'vitest'
import type { AgentInventory } from '../../src/main/core/agentUpdates/agentInventory'
import type { AgentAppId } from '../../src/shared/agentUpdates'

const dependencies = vi.hoisted(() => ({
  scan: vi.fn(),
  release: vi.fn(),
  get: vi.fn(),
  put: vi.fn(),
  on: vi.fn(),
  show: vi.fn(),
  close: vi.fn(),
  notification: vi.fn()
}))

vi.mock('electron', () => ({
  net: { fetch },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
  shell: { openExternal: vi.fn() },
  Notification: Object.assign(
    class {
      constructor(options: unknown) {
        dependencies.notification(options)
      }
      on = dependencies.on
      show = dependencies.show
      close = dependencies.close
    },
    { isSupported: () => true }
  )
}))
vi.mock('../../src/main/core/lmdb/lmdbInstance', () => ({
  default: { get: dependencies.get, put: dependencies.put }
}))
vi.mock('../../src/main/core/agentUpdates/agentReleaseSources', () => ({
  queryAgentRelease: dependencies.release
}))
vi.mock('../../src/main/core/agentUpdates/agentInventory', () => ({
  scanAgentInstallations: dependencies.scan
}))

/**
 * 创建两款已安装应用，用于验证通知合并和渠道失败降级。
 * @param dsh 已安装的 DSH 版本或卸载状态。
 * @returns 供监控使用的安装快照。
 */
function inventory(dsh: string | null = '0.2.1-rc.5'): AgentInventory {
  return {
    registryFailed: false,
    packagesFailed: false,
    installations: [
      ...(dsh
        ? [
            {
              id: 'dsh' as const,
              version: dsh,
              channel: 'Nightly',
              architecture: 'x64' as const,
              scope: 'user' as const
            }
          ]
        : []),
      { id: 'trae-cn', version: '3.4.20', channel: '国内版', architecture: 'x64', scope: 'user' }
    ]
  }
}

it('合并通知、重启后去重、保留上次成功时间并清除卸载项' /**
 * 通过真实的监控生命周期检查后台行为和设备保存。
 * @returns 验证和清理后的 Promise。
 */, async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  vi.useFakeTimers()
  let stored: { _rev?: string; data?: unknown } | null = null
  dependencies.get.mockImplementation(() => stored)
  dependencies.put.mockImplementation((document) => {
    expect(document._rev).toBe(stored?._rev)
    stored = { ...document, _rev: String(Date.now()) }
    return { ok: true }
  })
  dependencies.scan.mockResolvedValue(inventory())
  const versions: Partial<Record<AgentAppId, string>> = {
    dsh: '0.2.3-alpha.2',
    'trae-cn': '3.4.24'
  }
  dependencies.release.mockImplementation(async ({ id }: { id: AgentAppId }) => {
    const version = versions[id]
    if (!version) throw new Error('模拟查询失败')
    return version
  })
  const showPage = vi.fn()
  let monitor = (await import('../../src/main/core/agentUpdates/agentUpdatesMonitor')).default
  try {
    monitor.start(showPage)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(dependencies.notification).toHaveBeenCalledOnce()
    expect(dependencies.notification).toHaveBeenCalledWith(
      expect.objectContaining({ title: '2 款 AI 应用有更新' })
    )
    dependencies.on.mock.calls.find(([event]) => event === 'click')?.[1]()
    expect(showPage).toHaveBeenCalledOnce()
    expect((await monitor.inspect()).rows.map((row) => row.status)).toEqual(['update', 'update'])

    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000)
    expect(dependencies.release).toHaveBeenCalledTimes(4)
    expect(dependencies.notification).toHaveBeenCalledOnce()

    // 在新进程实例使用设备库已有的通知记录。
    monitor.stop()
    vi.resetModules()
    monitor = (await import('../../src/main/core/agentUpdates/agentUpdatesMonitor')).default
    monitor.start(showPage)
    await vi.advanceTimersByTimeAsync(12_000)
    expect(dependencies.notification).toHaveBeenCalledOnce()

    dependencies.scan.mockResolvedValue(inventory('0.2.3-alpha.2'))
    monitor.applicationsChanged('DeepSeek Harness.lnk')
    await vi.advanceTimersByTimeAsync(0)
    expect((await monitor.inspect()).rows.find((row) => row.id === 'dsh')).toMatchObject({
      installedVersion: '0.2.3-alpha.2',
      status: 'unchecked'
    })
    dependencies.scan.mockResolvedValue(inventory(null))
    delete versions['trae-cn']
    const lastSuccess = (await monitor.inspect()).rows.find(
      (row) => row.id === 'trae-cn'
    )?.lastSuccessfulCheck
    const checked = await monitor.check()
    expect(checked.rows).toMatchObject([
      {
        id: 'trae-cn',
        status: 'unavailable',
        availableVersion: null,
        lastSuccessfulCheck: lastSuccess
      }
    ])
    expect(monitor.setAutoCheck(false).autoCheck).toBe(false)
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000)
    expect(dependencies.notification).toHaveBeenCalledOnce()
  } finally {
    monitor.stop()
    vi.useRealTimers()
    Object.defineProperty(process, 'platform', platform)
  }
})
