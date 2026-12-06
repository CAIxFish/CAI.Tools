import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQoderQuotaAdapter } from '../../src/main/core/agentQuota/qoderQuota'
import { parseQoderQuota } from '../../src/main/core/agentQuota/qoderQuotaResponse'

vi.mock('electron', () => ({
  shell: { openExternal: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'kwallet6',
    encryptString: (value: string) => Buffer.from(value, 'utf8').reverse(),
    decryptString: (value: Buffer) => Buffer.from(value).reverse().toString('utf8')
  }
}))

beforeEach(() => {
  rmSync(join(process.env.ZTOOLS_DATA_ROOT!, 'agent-quota', 'qoder.dat'), { force: true })
  rmSync(join(process.env.ZTOOLS_DATA_ROOT!, 'agent-quota', 'qoder-machine-id'), { force: true })
})

describe('Qoder 国际版纯 HTTPS 额度适配器', () => {
  it('完成浏览器设备授权、PKCE 轮询取票、加密落盘与清除授权', async () => {
    let challenge: string | null = null
    let expectedNonce: string | null = null
    let pollCalls = 0
    let usageCalls = 0
    const expiresAt = Date.now() + 86_400_000

    const fetchRequest: typeof fetch = vi.fn(async (input, options) => {
      expect(options?.redirect).toBe('error')
      const url = new URL(String(input))
      if (url.pathname === '/api/v1/deviceToken/poll') {
        pollCalls++
        expect(url.origin).toBe('https://openapi.qoder.sh')
        expect(url.searchParams.get('nonce')).toBe(expectedNonce)
        expect(url.searchParams.get('challenge_method')).toBe('S256')
        const verifier = url.searchParams.get('verifier')!
        expect(createHash('sha256').update(verifier, 'ascii').digest('base64url')).toBe(challenge)
        if (pollCalls === 1) {
          return Response.json(
            { errorCode: 'NotFound', errorMessage: 'Not found' },
            { status: 404 }
          )
        }
        if (pollCalls === 2) {
          return Response.json({}, { status: 202 })
        }
        return Response.json({
          token: 'dt-fixture-access-token',
          refresh_token: 'drt-fixture-refresh-token',
          expires_in: 3600,
          refresh_token_expires_in: 86400
        })
      }

      expect(url.href).toBe('https://openapi.qoder.sh/api/v2/quota/usage')
      expect(new Headers(options?.headers).get('authorization')).toBe(
        'Bearer dt-fixture-access-token'
      )
      usageCalls++
      return Response.json({
        expiresAt,
        userQuota: { total: 2000, used: 345.67891, remaining: 1654.32109 },
        addOnQuota: { total: 500, used: 0, remaining: 500 },
        orgResourcePackage: { cap: 10000, used: 2500, remaining: 7500 }
      })
    })

    const openExternal = vi.fn(async (authorize: string) => {
      const url = new URL(authorize)
      expect(url.origin).toBe('https://qoder.com')
      expect(url.pathname).toBe('/device/selectAccounts')
      expect(url.searchParams.get('challenge_method')).toBe('S256')
      expect(url.searchParams.get('client_id')).toBe('e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb')
      expect(url.searchParams.get('machine_id')).toMatch(/^cai-tools-/)
      challenge = url.searchParams.get('challenge')
      expectedNonce = url.searchParams.get('nonce')
    })

    const adapter = createQoderQuotaAdapter({
      fetch: fetchRequest,
      openExternal,
      pollIntervalMs: 1
    })

    const connected = await adapter.connect(new AbortController().signal)
    expect(connected).toMatchObject({
      status: 'ready',
      reading: {
        metrics: [
          {
            label: '套餐积分',
            unit: 'Credits',
            total: '2000',
            used: '345.6789',
            remaining: '1654.3211',
            expiresAt
          },
          {
            label: '加购积分',
            unit: 'Credits',
            total: '500',
            used: '0',
            remaining: '500'
          },
          {
            label: '组织共享积分',
            unit: 'Credits',
            total: '10000',
            used: '2500',
            remaining: '7500'
          }
        ]
      }
    })
    expect(pollCalls).toBe(3)
    expect(usageCalls).toBe(1)

    const filename = join(process.env.ZTOOLS_DATA_ROOT!, 'agent-quota', 'qoder.dat')
    const stored = readFileSync(filename)
    expect(stored.toString()).not.toContain('dt-fixture-access-token')
    expect(stored.toString()).not.toContain('drt-fixture-refresh-token')
    expect(JSON.parse(Buffer.from(stored).reverse().toString())).toMatchObject({
      token: 'dt-fixture-access-token',
      refreshToken: 'drt-fixture-refresh-token'
    })

    const restarted = createQoderQuotaAdapter({
      fetch: fetchRequest,
      openExternal,
      pollIntervalMs: 1
    })
    expect((await restarted.refresh(new AbortController().signal)).status).toBe('ready')
    expect(usageCalls).toBe(2)
    expect(openExternal).toHaveBeenCalledTimes(1)

    restarted.disconnect()
    expect(existsSync(filename)).toBe(false)
    expect((await restarted.refresh(new AbortController().signal)).status).toBe('sign-in-required')
  })

  it('在 401 时使用 refresh_token 自动续期、写回轮换令牌并支持回退 sash 端点', async () => {
    let refreshed = false
    const fetchRequest: typeof fetch = vi.fn(async (input, options) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/v1/deviceToken/poll') {
        return Response.json({
          token: 'dt-expired-token',
          refresh_token: 'drt-old-refresh',
          expires_in: 3600
        })
      }
      if (url.pathname === '/api/v1/deviceToken/refresh') {
        refreshed = true
        const body = JSON.parse(String(options?.body))
        expect(body.refresh_token).toBe('drt-old-refresh')
        expect(body.machine_id).toMatch(/^cai-tools-/)
        return Response.json({
          device_token: 'dt-fresh-token',
          refresh_token: 'drt-rotated-refresh',
          expires_in: 7200
        })
      }
      const auth = new Headers(options?.headers).get('authorization')
      if (auth === 'Bearer dt-expired-token') {
        return Response.json({ code: 'TOKEN_INVALID', message: 'invalid token' }, { status: 401 })
      }
      if (url.pathname === '/api/v2/quota/usage') {
        return Response.json({ code: 'NOT_FOUND' }, { status: 404 })
      }
      expect(url.href).toBe('https://openapi.qoder.sh/sash/api/v2/me/usage')
      expect(auth).toBe('Bearer dt-fresh-token')
      return Response.json({
        qoderUsage: {
          userQuota: { total: 1000, used: 100, remaining: 900 },
          addOnQuota: { total: 200, used: 50, remaining: 150 }
        }
      })
    })

    const adapter = createQoderQuotaAdapter({
      fetch: fetchRequest,
      openExternal: vi.fn().mockResolvedValue(undefined),
      pollIntervalMs: 1
    })

    const result = await adapter.connect(new AbortController().signal)
    expect(refreshed).toBe(true)
    expect(result).toMatchObject({
      status: 'ready',
      reading: {
        metrics: [
          { label: '套餐积分', unit: 'Credits', total: '1000', used: '100', remaining: '900' },
          { label: '加购积分', unit: 'Credits', total: '200', used: '50', remaining: '150' }
        ]
      }
    })

    const filename = join(process.env.ZTOOLS_DATA_ROOT!, 'agent-quota', 'qoder.dat')
    expect(JSON.parse(Buffer.from(readFileSync(filename)).reverse().toString())).toMatchObject({
      token: 'dt-fresh-token',
      refreshToken: 'drt-rotated-refresh'
    })
  })

  it('取消轮询后立即中止等待，不保存未完成的授权', async () => {
    const controller = new AbortController()
    const fetchRequest: typeof fetch = vi.fn(async () => {
      queueMicrotask(() => controller.abort(new Error('取消 Qoder 授权')))
      return Response.json({ errorCode: 'NotFound' }, { status: 404 })
    })
    const adapter = createQoderQuotaAdapter({
      fetch: fetchRequest,
      openExternal: vi.fn().mockResolvedValue(undefined),
      pollIntervalMs: 60_000
    })

    await expect(adapter.connect(controller.signal)).rejects.toThrow('取消 Qoder 授权')
    expect(existsSync(join(process.env.ZTOOLS_DATA_ROOT!, 'agent-quota', 'qoder.dat'))).toBe(false)
  })

  it('兼容 snake_case 与 billing_period 账期到期格式', () => {
    const metrics = parseQoderQuota({
      user_quota: { total_credits: 2000, used_credits: 250 },
      addon_quota: { total_credits: 300, used_credits: 300, remaining_credits: 0 },
      billing_period: { expire_at: '2026-12-01T00:00:00Z' }
    })
    expect(metrics).toEqual([
      {
        label: '套餐积分',
        unit: 'Credits',
        total: '2000',
        used: '250',
        remaining: '1750',
        expiresAt: Date.parse('2026-12-01T00:00:00Z')
      },
      {
        label: '加购积分',
        unit: 'Credits',
        total: '300',
        used: '300',
        remaining: '0'
      }
    ])
  })
})
