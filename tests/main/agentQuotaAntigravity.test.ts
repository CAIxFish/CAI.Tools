import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAntigravityQuotaAdapter } from '../../src/main/core/agentQuota/antigravityQuota'
import {
  mapAntigravityQuota,
  parseAntigravityUsagePayload
} from '../../src/main/core/agentQuota/antigravityQuotaResponse'

let cliConfigDir: string

beforeEach(() => {
  const root = process.env.ZTOOLS_DATA_ROOT!
  rmSync(join(root, 'agent-quota', 'antigravity'), { recursive: true, force: true })
  cliConfigDir = join(root, 'mock-agy-cli-config')
  rmSync(cliConfigDir, { recursive: true, force: true })
  mkdirSync(cliConfigDir, { recursive: true })
})

describe('Antigravity 额度指标解析', () => {
  it('解析真实 agy usage --json 响应，按固定顺序投影并处理零值重置时间与计数项', () => {
    const checkedAt = Date.parse('2026-12-15T15:30:00Z')
    const payload = {
      conversation_id: '',
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  window: 'weekly',
                  remaining_fraction: 0.8315801620483398,
                  reset_time: '2026-12-21T01:31:03Z'
                },
                {
                  id: 'gemini-5h',
                  window: '5h',
                  remaining_fraction: 0.8673580288887024,
                  reset_time: '2026-12-15T19:48:25Z'
                }
              ]
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  window: 'weekly',
                  remaining_fraction: 1,
                  reset_time: '1970-01-01T00:00:00Z'
                },
                {
                  id: '3p-5h',
                  window: '5h',
                  remaining_fraction: 1
                },
                {
                  id: 'disabled-bucket',
                  remaining_fraction: 0.5,
                  disabled: true
                }
              ]
            },
            {
              name: 'AI Credits',
              buckets: [
                {
                  id: 'ai-credits',
                  remaining_amount: 42.5
                },
                {
                  id: 'extra-requests',
                  window: 'weekly',
                  remaining_count: 15,
                  unit: '次'
                }
              ]
            }
          ]
        }
      }
    }

    const metrics = mapAntigravityQuota(payload, checkedAt)
    expect(metrics).toEqual([
      {
        label: 'Gemini · 5 小时',
        unit: '%',
        remaining: '86.74',
        expiresAt: Date.parse('2026-12-15T19:48:25Z')
      },
      {
        label: 'Gemini · 每周',
        unit: '%',
        remaining: '83.16',
        expiresAt: Date.parse('2026-12-21T01:31:03Z')
      },
      {
        label: 'AI Credits · ai-credits',
        unit: 'Credits',
        remaining: '42.5'
      },
      {
        label: 'AI Credits · 每周',
        unit: '次',
        remaining: '15'
      }
    ])
  })

  it('非 SUCCESS 状态信封返回诊断信息且不产出额度项', () => {
    const result = parseAntigravityUsagePayload(
      {
        status: 'ERROR',
        error: { message: 'User is not logged in. Run agy login.' },
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ id: 'gemini-5h', remaining_fraction: 0.5 }]
              }
            ]
          }
        }
      },
      Date.now()
    )

    expect(result.metrics).toEqual([])
    expect(result.errorMessage).toContain('not logged in')
  })
})

describe('Antigravity CLI usage 额度适配器', () => {
  it('未安装 agy CLI 时返回先决条件提示', async () => {
    const adapter = createAntigravityQuotaAdapter({
      findCli: vi.fn().mockResolvedValue(undefined),
      runUsage: vi.fn(),
      cliConfigDir: () => cliConfigDir
    })

    const result = await adapter.refresh(new AbortController().signal)
    expect(result).toMatchObject({ status: 'prerequisite', reading: null })
  })

  it('直接通过 agy usage --json 获取额度，无旧桥接时不修改用户 settings.json', async () => {
    const settingsFile = join(cliConfigDir, 'settings.json')
    const originalSettings = JSON.stringify(
      {
        permissions: { allow: ['read_file(*)'] },
        statusLine: { type: 'command', command: 'echo user-bar', stack_with_default: false }
      },
      null,
      2
    )
    writeFileSync(settingsFile, originalSettings)

    const adapter = createAntigravityQuotaAdapter({
      findCli: vi.fn().mockResolvedValue('C:\\mock\\agy.exe'),
      runUsage: vi.fn().mockResolvedValue({
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify({
          status: 'SUCCESS',
          command: {
            name: 'usage',
            data: {
              groups: [
                {
                  name: 'Gemini Models',
                  buckets: [
                    {
                      id: 'gemini-5h',
                      remaining_fraction: 0.625,
                      reset_time: '2026-12-15T20:00:00Z'
                    }
                  ]
                }
              ]
            }
          }
        })
      }),
      cliConfigDir: () => cliConfigDir
    })

    const result = await adapter.refresh(new AbortController().signal)
    expect(result).toMatchObject({
      status: 'ready',
      reading: {
        metrics: [
          {
            label: 'Gemini · 5 小时',
            unit: '%',
            remaining: '62.5',
            expiresAt: Date.parse('2026-12-15T20:00:00Z')
          }
        ]
      }
    })
    expect(readFileSync(settingsFile, 'utf8')).toBe(originalSettings)
  })

  it('检测到旧版 statusLine 桥接残留时自动无损恢复原配置并清理旧目录', async () => {
    const settingsFile = join(cliConfigDir, 'settings.json')
    const bridgeDir = join(process.env.ZTOOLS_DATA_ROOT!, 'agent-quota', 'antigravity')
    const originalStatusLine = {
      type: 'command',
      command: 'echo user-bar',
      stack_with_default: false
    }
    mkdirSync(bridgeDir, { recursive: true })
    writeFileSync(
      join(bridgeDir, 'bridge-meta.json'),
      JSON.stringify({ hadPrevious: true, previous: originalStatusLine })
    )
    writeFileSync(
      settingsFile,
      JSON.stringify({
        permissions: { allow: ['read_file(*)'] },
        statusLine: { type: 'command', command: 'call "C:\\legacy\\antigravity-statusline.cmd"' }
      })
    )

    const usageResponse = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', remaining_fraction: 1 }] }]
        }
      }
    }
    const adapter = createAntigravityQuotaAdapter({
      findCli: vi.fn().mockResolvedValue('C:\\mock\\agy.exe'),
      runUsage: vi.fn().mockResolvedValue({
        exitCode: 0,
        stderr: '',
        stdout: JSON.stringify(usageResponse)
      }),
      cliConfigDir: () => cliConfigDir
    })

    const restoredResult = await adapter.refresh(new AbortController().signal)
    expect(restoredResult.status).toBe('ready')
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual({
      permissions: { allow: ['read_file(*)'] },
      statusLine: originalStatusLine
    })
    expect(existsSync(bridgeDir)).toBe(false)

    // 原先不存在自定义 statusLine 时，清理后应直接移除 statusLine 字段。
    writeFileSync(
      settingsFile,
      JSON.stringify({
        permissions: { allow: ['read_file(*)'] },
        statusLine: { type: 'command', command: 'call "C:\\legacy\\antigravity-statusline.cmd"' }
      })
    )
    await adapter.refresh(new AbortController().signal)
    expect(JSON.parse(readFileSync(settingsFile, 'utf8'))).toEqual({
      permissions: { allow: ['read_file(*)'] }
    })
  })

  it('准确识别未登录、旧版 CLI、API Key 限制、超时与取消信号', async () => {
    const runUsage = vi.fn()
    const adapter = createAntigravityQuotaAdapter({
      findCli: vi.fn().mockResolvedValue('C:\\mock\\agy.exe'),
      runUsage,
      cliConfigDir: () => cliConfigDir
    })

    runUsage.mockResolvedValueOnce({
      exitCode: 1,
      stdout: '',
      stderr: 'Error: not logged in. Please run `agy login`.'
    })
    expect(await adapter.refresh(new AbortController().signal)).toMatchObject({
      status: 'sign-in-required',
      reading: null
    })

    runUsage.mockResolvedValueOnce({
      exitCode: 2,
      stdout: '',
      stderr: 'unknown command "usage" for "agy"'
    })
    expect(await adapter.refresh(new AbortController().signal)).toMatchObject({
      status: 'prerequisite',
      reading: null
    })

    runUsage.mockResolvedValueOnce({
      exitCode: 1,
      stdout: JSON.stringify({
        status: 'ERROR',
        message: 'agy usage is not available when using a Gemini API key; check AI Studio.'
      }),
      stderr: ''
    })
    expect(await adapter.refresh(new AbortController().signal)).toMatchObject({
      status: 'unavailable',
      reading: null,
      message: expect.stringContaining('API Key')
    })

    runUsage.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
    expect(await adapter.refresh(new AbortController().signal)).toMatchObject({
      status: 'unavailable',
      reading: null,
      message: expect.stringContaining('超时')
    })

    const controller = new AbortController()
    runUsage.mockImplementationOnce(async (_exe, signal) => {
      controller.abort()
      signal.throwIfAborted()
      return { exitCode: 0, stdout: '', stderr: '' }
    })
    await expect(adapter.refresh(controller.signal)).rejects.toThrow()
  })
})
