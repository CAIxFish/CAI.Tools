import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createTraeQuotaAdapter } from '../../src/main/core/agentQuota/traeQuota'

vi.mock('electron', () => ({
  shell: { openExternal: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'kwallet6',
    encryptString: (value: string) => Buffer.from(value, 'utf8').reverse(),
    decryptString: (value: Buffer) => Buffer.from(value).reverse().toString('utf8')
  }
}))

/**
 * 读取回环地址并传入本轮测试授权码。
 * @param authorize 社区兼容授权地址。
 * @returns 模拟浏览器回调及上游 PKCE 挑战。
 */
function callbackFor(authorize: string): { callback: URL; challenge: string | null } {
  const url = new URL(authorize)
  const callback = new URL(url.searchParams.get('auth_callback_url')!)
  callback.searchParams.set('loginTraceID', url.searchParams.get('login_trace_id')!)
  callback.searchParams.set('authCodeInfo', JSON.stringify({ Data: { AuthCode: 'fixture-code' } }))
  return { callback, challenge: url.searchParams.get('code_challenge') }
}

describe('TRAE CN external browser quota adapter', () => {
  it('validates the local callback, exchanges via PKCE, and keeps only device-encrypted access data', async () => {
    let challenge: string | null = null
    let usageCalls = 0
    const fetchRequest: typeof fetch = vi.fn(async (url, options) => {
      expect(options?.redirect).toBe('error')
      if (String(url).endsWith('/ExchangeToken')) {
        const body = JSON.parse(String(options?.body))
        expect(body.AuthCode).toBe('fixture-code')
        expect(createHash('sha256').update(body.CodeVerifier).digest('base64url')).toBe(challenge)
        return Response.json({
          Result: {
            Token: 'fixture-access-token',
            RefreshToken: 'not-needed',
            TokenExpireAt: Date.now() + 60_000
          }
        })
      }
      expect(url).toBe('https://api.trae.cn/trae/api/v2/pay/web_user_ent_usage')
      expect(new Headers(options?.headers).get('authorization')).toBe(
        'Cloud-IDE-JWT fixture-access-token'
      )
      usageCalls++
      return Response.json({
        code: 0,
        data: { usage_summary: { total_amount: 1700, consumed_amount: 577.39 } }
      })
    })
    const openExternal = vi.fn(async (authorize: string) => {
      expect(new URL(authorize).origin).toBe('https://www.trae.cn')
      const details = callbackFor(authorize)
      challenge = details.challenge
      expect(details.callback.hostname).toBe('127.0.0.1')
      expect(details.callback.pathname).toBe('/authorize')
      const wrong = new URL(details.callback)
      wrong.pathname = '/unknown'
      const denied = await fetch(wrong)
      expect(denied.status).toBe(404)
      await denied.text()
      const mismatched = new URL(details.callback)
      mismatched.searchParams.set('loginTraceID', 'other-flow')
      const stale = await fetch(mismatched)
      expect(stale.status).toBe(403)
      await stale.text()
      const malformed = new URL(details.callback)
      malformed.searchParams.delete('authCodeInfo')
      malformed.searchParams.set('userJwt', 'not-supported')
      const rejected = await fetch(malformed)
      expect(rejected.status).toBe(400)
      await rejected.text()
      const callback = await fetch(details.callback)
      expect(callback.status).toBe(200)
      expect(await callback.text()).not.toContain('fixture-code')
    })

    const adapter = createTraeQuotaAdapter({ fetch: fetchRequest, openExternal })
    expect(await adapter.connect(new AbortController().signal)).toMatchObject({
      status: 'ready',
      reading: {
        metrics: [
          { label: '个人积分', remaining: '1122.61', used: '577.39', total: '1700', unit: '积分' }
        ]
      }
    })

    const filename = join(process.env.ZTOOLS_DATA_ROOT!, 'agent-quota', 'trae-cn.dat')
    const stored = readFileSync(filename)
    expect(stored.toString()).not.toContain('fixture-access-token')
    expect(JSON.parse(Buffer.from(stored).reverse().toString())).toEqual({
      token: 'fixture-access-token',
      expiresAt: expect.any(Number)
    })

    const restarted = createTraeQuotaAdapter({ fetch: fetchRequest, openExternal })
    expect((await restarted.refresh(new AbortController().signal)).status).toBe('ready')
    expect(usageCalls).toBe(2)
    expect(openExternal).toHaveBeenCalledTimes(1)
    restarted.disconnect()
    expect(existsSync(filename)).toBe(false)
    expect((await restarted.refresh(new AbortController().signal)).status).toBe('sign-in-required')
  })

  it('closes the temporary listener on cancel without calling the TRAE API', async () => {
    let opened: (value: string) => void
    const url = new Promise<string>((resolve) => {
      opened = resolve
    })
    const fetchRequest = vi.fn<typeof fetch>()
    const adapter = createTraeQuotaAdapter({
      fetch: fetchRequest,
      openExternal: async (value) => opened(value)
    })
    const controller = new AbortController()
    const login = adapter.connect(controller.signal)
    const callback = callbackFor(await url).callback
    const rejected = expect(login).rejects.toThrow('取消测试授权')
    controller.abort(new Error('取消测试授权'))
    await rejected
    await expect(fetch(callback)).rejects.toThrow()
    expect(fetchRequest).not.toHaveBeenCalled()
  })
})
