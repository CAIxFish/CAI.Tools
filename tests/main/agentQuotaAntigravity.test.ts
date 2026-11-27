import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createAntigravityQuotaAdapter,
  readCachedAntigravityQuota
} from '../../src/main/core/agentQuota/antigravityQuota'
import { mapAntigravityQuota } from '../../src/main/core/agentQuota/antigravityQuotaResponse'

let cliConfigDir: string

beforeEach(() => {
  const root = process.env.ZTOOLS_DATA_ROOT!
  rmSync(join(root, 'agent-quota', 'antigravity'), { recursive: true, force: true })
  cliConfigDir = join(root, 'mock-agy-cli-config')
  rmSync(cliConfigDir, { recursive: true, force: true })
  mkdirSync(cliConfigDir, { recursive: true })
})

describe('Antigravity 额度指标解析', () => {
  it('按固定顺序映射模型组百分比并忽略 1970 零值重置时间', () => {
    const checkedAt = Date.parse('2026-11-26T15:00:00Z')
    const metrics = mapAntigravityQuota(
      {
        '3p-weekly': {
          remaining_fraction: 1,
          reset_time: '1970-01-01T00:00:00Z',
          reset_in_seconds: 0
        },
        'gemini-weekly': {
          remaining_fraction: 0.84313935,
          reset_time: '2026-12-03T07:39:19Z',
          reset_in_seconds: 577691
        },
        'gemini-5h': {
          remaining_fraction: 0.53715926,
          reset_time: '2026-11-26T18:44:49Z',
          reset_in_seconds: 12821
        },
        '3p-5h': {
          remaining_fraction: 1,
          reset_time: '1970-01-01T00:00:00Z',
          reset_in_seconds: 0
        },
        'ai-credits': {
          remaining_amount: 42.5
        },
        'disabled-bucket': {
          remaining_fraction: 0.5,
          disabled: true
        }
      },
      checkedAt
    )

    expect(metrics).toEqual([
      {
        label: 'Gemini · 5 小时',
        unit: '%',
        remaining: '53.72',
        expiresAt: Date.parse('2026-11-26T18:44:49Z')
      },
      {
        label: 'Gemini · 每周',
        unit: '%',
        remaining: '84.31',
        expiresAt: Date.parse('2026-12-03T07:39:19Z')
      },
      {
        label: '第三方模型 · 5 小时',
        unit: '%',
        remaining: '100'
      },
      {
        label: '第三方模型 · 每周',
        unit: '%',
        remaining: '100'
      },
      {
        label: 'ai-credits',
        unit: 'Credits',
        remaining: '42.5'
      }
    ])
  })
})

describe('Antigravity CLI statusLine 额度适配器', () => {
  it('未安装 agy CLI 时返回先决条件提示', async () => {
    const adapter = createAntigravityQuotaAdapter({
      findCli: vi.fn().mockResolvedValue(undefined),
      runRefresh: vi.fn(),
      cliConfigDir: () => cliConfigDir,
      runtimeExecutable: () => process.execPath
    })

    const result = await adapter.refresh(new AbortController().signal)
    expect(result).toMatchObject({ status: 'prerequisite', reading: null })
  })

  it('安装只读 statusLine 桥接、脱敏落盘并在移除时无损恢复原有配置', async () => {
    const settingsFile = join(cliConfigDir, 'settings.json')
    const trustedDir = join(process.env.ZTOOLS_DATA_ROOT!, 'trusted-workspace')
    mkdirSync(trustedDir, { recursive: true })
    const originalStatusLine = {
      type: 'command',
      command: 'echo custom-bar',
      stack_with_default: false
    }
    writeFileSync(
      settingsFile,
      JSON.stringify(
        {
          permissions: { allow: ['read_file(*)'] },
          trustedWorkspaces: [trustedDir],
          statusLine: originalStatusLine
        },
        null,
        2
      )
    )

    let observedWorkDir = ''
    const runRefresh = vi.fn(async (_exe, workDir) => {
      observedWorkDir = workDir
      const script = join(
        process.env.ZTOOLS_DATA_ROOT!,
        'agent-quota',
        'antigravity',
        'antigravity-statusline.cjs'
      )
      const payload = JSON.stringify({
        agent_state: 'idle',
        plan_tier: 'Pro',
        email: 'secret-user@example.com',
        transcript_path: '/private/transcript.jsonl',
        quota: {
          'gemini-5h': {
            remaining_fraction: 0.625,
            reset_time: '2026-11-26T20:00:00Z',
            reset_in_seconds: 3600
          }
        }
      })
      const run = spawnSync(process.execPath, [script], { input: payload, encoding: 'utf8' })
      expect(run.status).toBe(0)
    })

    const adapter = createAntigravityQuotaAdapter({
      findCli: vi.fn().mockResolvedValue('C:\\mock\\agy.exe'),
      runRefresh,
      cliConfigDir: () => cliConfigDir,
      runtimeExecutable: () => process.execPath
    })

    const result = await adapter.refresh(new AbortController().signal)
    expect(observedWorkDir).toBe(trustedDir)
    expect(result).toMatchObject({
      status: 'ready',
      reading: {
        metrics: [
          {
            label: 'Gemini · 5 小时',
            unit: '%',
            remaining: '62.5',
            expiresAt: Date.parse('2026-11-26T20:00:00Z')
          }
        ]
      }
    })

    // 确认快照不包含邮箱、对话路径等无关隐私字段。
    const snapshotRaw = readFileSync(
      join(process.env.ZTOOLS_DATA_ROOT!, 'agent-quota', 'antigravity', 'quota-snapshot.json'),
      'utf8'
    )
    expect(snapshotRaw).not.toContain('secret-user@example.com')
    expect(snapshotRaw).not.toContain('transcript.jsonl')
    expect(readCachedAntigravityQuota()?.status).toBe('ready')

    // 确认卸载后完整恢复用户原有的 statusLine 和其他字段。
    adapter.disconnect()
    const restored = JSON.parse(readFileSync(settingsFile, 'utf8'))
    expect(restored.statusLine).toEqual(originalStatusLine)
    expect(restored.permissions).toEqual({ allow: ['read_file(*)'] })
    expect(existsSync(join(process.env.ZTOOLS_DATA_ROOT!, 'agent-quota', 'antigravity'))).toBe(
      false
    )
  })

  it('未登录停留在 authenticating 状态时提示在终端完成登录', async () => {
    const adapter = createAntigravityQuotaAdapter({
      findCli: vi.fn().mockResolvedValue('C:\\mock\\agy.exe'),
      runRefresh: vi.fn(async () => {
        const script = join(
          process.env.ZTOOLS_DATA_ROOT!,
          'agent-quota',
          'antigravity',
          'antigravity-statusline.cjs'
        )
        spawnSync(process.execPath, [script], {
          input: JSON.stringify({ agent_state: 'authenticating' }),
          encoding: 'utf8'
        })
      }),
      cliConfigDir: () => cliConfigDir,
      runtimeExecutable: () => process.execPath
    })

    const result = await adapter.refresh(new AbortController().signal)
    expect(result).toMatchObject({ status: 'sign-in-required', reading: null })
  })
})
