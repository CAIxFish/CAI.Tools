import { EventEmitter } from 'node:events'
import { win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { codexQuotaAdapter, mapCodexQuota } from '../../src/main/core/agentQuota/codexQuota'
import { qoderQuotaAdapter, readQoderLoginUrl } from '../../src/main/core/agentQuota/cliQuota'
import { harnessQuotaAdapter } from '../../src/main/core/agentQuota/harnessQuota'

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  openExternal: vi.fn().mockResolvedValue(undefined),
  openPath: vi.fn().mockResolvedValue(''),
  firstExecutable: vi.fn(),
  readWindowsUserPath: vi.fn(),
  stat: vi.fn(),
  mkdir: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn().mockRejectedValue(new Error('Missing local config'))
}))

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: mocks.spawn
}))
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
  it.skipIf(process.platform !== 'win32')('从新注册的用户 PATH 找到自定义安装目录', async () => {
    vi.stubEnv('PATH', 'C:\\old-path')
    vi.stubEnv('DSH_HOME', 'C:\\isolated-cai-test-dsh-home')
    const root = 'D:\\Custom Apps\\Harness'
    mocks.readWindowsUserPath.mockImplementation(async (key) =>
      key === 'Environment' ? win32.join(root, 'resources', 'runtime', 'cli', 'bin') : undefined
    )
    mocks.stat.mockImplementation(async (file) => ({ isFile: () => file.startsWith(root) }))
    const result = await harnessQuotaAdapter.connect(new AbortController().signal)
    expect(mocks.openPath).toHaveBeenCalledExactlyOnceWith(win32.join(root, 'DeepSeek Harness.exe'))
    expect(result).toMatchObject({ status: 'prerequisite' })
  })
})

describe('Qoder 网页授权', () => {
  it('只交接 CLI 输出中的官方 HTTPS 授权地址', () => {
    const url = 'https://qoder.com/device/selectAccounts?test=1'
    expect(readQoderLoginUrl(`\u001b[32m${url}\u001b[0m\r\n`)).toBe(url)
    expect(readQoderLoginUrl(url)).toBeUndefined()
    expect(
      readQoderLoginUrl('https://qoder.com.example/device/selectAccounts?test=1\n')
    ).toBeUndefined()
    expect(
      readQoderLoginUrl('https://qoder.com/device/selectAccounts-evil?test=1\n')
    ).toBeUndefined()
  })

  it('兼容官方 qoder 命令和分块输出，只打开一次授权页', async () => {
    const name = process.platform === 'win32' ? 'qoder.exe' : 'qoder'
    mocks.firstExecutable.mockResolvedValue(name)
    const child = childProcess()
    mocks.spawn.mockReturnValue(child)
    const result = qoderQuotaAdapter.connect(new AbortController().signal)
    await vi.waitFor(() =>
      expect(mocks.spawn).toHaveBeenCalledWith(name, ['login'], expect.any(Object))
    )
    child.stdout.write('https://qoder.com/device/select')
    child.stderr.write('另一个输出流的日志\n')
    child.stdout.write('Accounts?test=2\r\n')
    child.stderr.write('https://qoder.com/device/selectAccounts?test=2\r\n')
    child.emit('close', 1)
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(
      'https://qoder.com/device/selectAccounts?test=2'
    )
    await expect(result).resolves.toMatchObject({ status: 'sign-in-required' })
  })

  it('缺少 CLI 时打开官方安装说明并显示先决条件', async () => {
    mocks.firstExecutable.mockResolvedValue(undefined)
    const result = await qoderQuotaAdapter.connect(new AbortController().signal)
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(mocks.openExternal).toHaveBeenCalledExactlyOnceWith(
      'https://docs.qoder.com/cli/installation'
    )
    expect(result).toMatchObject({ status: 'prerequisite' })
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
