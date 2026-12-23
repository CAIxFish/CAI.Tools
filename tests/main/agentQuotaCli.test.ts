import { EventEmitter } from 'node:events'
import { win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { codexQuotaAdapter, mapCodexQuota } from '../../src/main/core/agentQuota/codexQuota'
import {
  formatHarnessBalance,
  harnessQuotaAdapter,
  projectHarnessMetrics
} from '../../src/main/core/agentQuota/harnessQuota'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn().mockResolvedValue({ stdout: '', stderr: '' }),
  openExternal: vi.fn().mockResolvedValue(undefined),
  openPath: vi.fn().mockResolvedValue(''),
  firstExecutable: vi.fn(),
  readWindowsUserPath: vi.fn(),
  stat: vi.fn(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn().mockRejectedValue(new Error('Missing local config'))
}))

vi.mock('node:child_process', async (original) => {
  const { promisify } = await import('node:util')
  return {
    ...(await original<typeof import('node:child_process')>()),
    // Windows 安装发现会用 promisify(execFile) 查询卸载记录，单测使用空注册表结果。
    execFile: Object.assign(vi.fn(), { [promisify.custom]: mocks.execFile }),
    spawn: mocks.spawn
  }
})
vi.mock('electron', () => ({
  app: {},
  shell: { openExternal: mocks.openExternal, openPath: mocks.openPath }
}))
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  mkdir: mocks.mkdir,
  readFile: mocks.readFile,
  stat: mocks.stat
}))
vi.mock('../../src/main/core/appData/appDataPaths', () => ({ getZToolsRoot: () => 'isolated' }))
vi.mock('../../src/main/core/agentQuota/agentCliPaths', async (original) => ({
  ...(await original<typeof import('../../src/main/core/agentQuota/agentCliPaths')>()),
  firstExecutable: mocks.firstExecutable,
  readWindowsUserPath: mocks.readWindowsUserPath
}))

/**
 * 创建可模拟标准输入输出和异步退出的 CLI 子进程。
 * @returns 子进程夹具。
 */
function childProcess() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    killed: false,
    kill: vi.fn()
  })
  return child
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('ZTOOLS_E2E', '0')
})

afterEach(() => vi.unstubAllEnvs())

describe('DeepSeek Harness CLI 发现', () => {
  it.skipIf(process.platform !== 'win32')(
    '从新注册的用户 PATH 找到自定义安装目录，并兼容 Electron 将 app.asar 识别为目录',
    async () => {
      vi.stubEnv('PATH', 'C:\\old-path')
      vi.stubEnv('DSH_HOME', 'C:\\isolated-cai-test-dsh-home')
      const root = 'D:\\Custom Apps\\Harness'
      mocks.readWindowsUserPath.mockImplementation(async (key) =>
        key === 'Environment' ? win32.join(root, 'resources', 'runtime', 'cli', 'bin') : undefined
      )
      mocks.stat.mockImplementation(async (file: string) => {
        if (!file.startsWith(root)) throw new Error('ENOENT')
        const isAsar = file.endsWith('app.asar')
        return { isFile: () => !isAsar, isDirectory: () => isAsar }
      })
      const result = await harnessQuotaAdapter.connect(new AbortController().signal)
      expect(mocks.execFile).toHaveBeenCalledTimes(1)
      expect(mocks.openPath).toHaveBeenCalledExactlyOnceWith(
        win32.join(root, 'DeepSeek Harness.exe')
      )
      expect(result).toMatchObject({ status: 'prerequisite' })
    }
  )

  it('将 DeepSeek Harness 钱包余额格式化为两位小数且过滤溢出或非法项', () => {
    expect(formatHarnessBalance('8.7413203600000000')).toBe('8.74')
    expect(formatHarnessBalance('0.0000000000000000')).toBe('0.00')
    expect(formatHarnessBalance('-0.0000000000000000')).toBe('0.00')
    expect(formatHarnessBalance('-0.001')).toBe('0.00')
    expect(formatHarnessBalance('12')).toBe('12.00')
    expect(formatHarnessBalance('12.0000000000000000')).toBe('12.00')
    expect(formatHarnessBalance('86.4')).toBe('86.40')
    expect(formatHarnessBalance('1234.5678')).toBe('1234.57')
    expect(formatHarnessBalance('-5.5')).toBe('-5.50')
    expect(formatHarnessBalance('1e309')).toBeNull()
    expect(formatHarnessBalance('abc')).toBeNull()

    expect(
      projectHarnessMetrics(
        [
          { currency: 'CNY', balance: '8.7413203600000000' },
          { currency: 'USD', balance: '1234.5678' },
          { currency: 'CNY', balance: '1e309' },
          { currency: 'cny', balance: '10' },
          { currency: 'CNY', balance: 'abc' }
        ],
        '充值余额'
      )
    ).toEqual([
      { label: '充值余额', unit: 'CNY', remaining: '8.74' },
      { label: '充值余额', unit: 'USD', remaining: '1234.57' }
    ])
  })
})

describe('Codex 只读额度', () => {
  it('保留真实零、按秒转换重置时间并呈现独立的计量额度', () => {
    expect(
      mapCodexQuota({
        rateLimits: { limitId: 'codex', primary: { usedPercent: 30 } },
        rateLimitsByLimitId: {
          codex: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1700000000 } },
          codex_other: {
            limitName: '其他额度',
            secondary: { usedPercent: 0, windowDurationMins: 10080 }
          }
        }
      })
    ).toEqual([
      { label: '5 小时', remaining: '0', unit: '%', expiresAt: 1700000000000 },
      { label: '其他额度 · 每周', remaining: '100', unit: '%' }
    ])
  })

  it('只请求初始化、账号状态与 ChatGPT 限额', async () => {
    mocks.firstExecutable.mockResolvedValue('codex')
    const child = childProcess()
    mocks.spawn.mockReturnValue(child)
    const requests: Array<{ method: string; id?: number }> = []
    child.stdin.on('data', (data: Buffer) => {
      const request = JSON.parse(data.toString())
      requests.push(request)
      switch (request.method) {
        case 'initialize':
          child.stdout.write('{"id":1,"result":{}}\n')
          break
        case 'account/read':
          child.stdout.write('{"id":2,"result":{"account":{"type":"chatgpt"}}}\n')
          break
        case 'account/rateLimits/read':
          child.stdout.write(
            '{"id":3,"result":{"rateLimits":{"primary":{"usedPercent":25,"windowDurationMins":300}}}}\n'
          )
          break
      }
    })
    const result = await codexQuotaAdapter.refresh(new AbortController().signal)
    expect(requests.map((request) => request.method)).toEqual([
      'initialize',
      'initialized',
      'account/read',
      'account/rateLimits/read'
    ])
    expect(requests[2]).toMatchObject({ params: { refreshToken: false } })
    expect(result.reading?.metrics).toEqual([{ label: '5 小时', remaining: '75', unit: '%' }])
    expect(child.kill).toHaveBeenCalledTimes(1)
  })
})
