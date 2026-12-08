import crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  computeKeyFingerprint,
  decryptStructured,
  deriveAllSubKeyFingerprints,
  deriveSubKey,
  encryptStructured,
  preflightVerifyCiphertexts
} from '../../src/main/core/keyVault/sdkCrypto'

describe('keyVault HKDF isolation, structured AES-GCM & preflight checks', () => {
  it('derives distinct 256-bit subkeys across middleware/api/auth and computes 8-char fingerprints', () => {
    const rootKey = crypto.randomBytes(32)
    const mw = deriveSubKey(rootKey, 'order-service', 'prod', 'middleware')
    const api = deriveSubKey(rootKey, 'order-service', 'prod', 'api')
    const auth = deriveSubKey(rootKey, 'order-service', 'prod', 'auth')
    const prodDifferentSys = deriveSubKey(rootKey, 'billing-service', 'prod', 'middleware')

    expect(mw.equals(api)).toBe(false)
    expect(mw.equals(auth)).toBe(false)
    expect(api.equals(auth)).toBe(false)
    expect(mw.equals(prodDifferentSys)).toBe(false)

    const fps = deriveAllSubKeyFingerprints(rootKey, 'order-service', 'prod')
    expect(fps.middleware).toMatch(/^[0-9a-f]{8}$/)
    expect(fps.middleware).toBe(computeKeyFingerprint(mw))
    expect(fps.api).toBe(computeKeyFingerprint(api))
    expect(fps.auth).toBe(computeKeyFingerprint(auth))
    expect(new Set([fps.middleware, fps.api, fps.auth]).size).toBe(3)

    mw.fill(0)
    api.fill(0)
    auth.fill(0)
    prodDifferentSys.fill(0)
    rootKey.fill(0)
  })

  it('intercepts cross-system, cross-env, and cross-category mismatches with expected vs actual details', () => {
    const rootKey = crypto.randomBytes(32)
    const prodMw = deriveSubKey(rootKey, 'order-service', 'prod', 'middleware')
    const testMw = deriveSubKey(rootKey, 'order-service', 'test', 'middleware')
    const prodApi = deriveSubKey(rootKey, 'order-service', 'prod', 'api')

    const ciphertext = encryptStructured(prodMw, 'db-pass-123', {
      system: 'order-service',
      env: 'prod',
      category: 'middleware'
    })

    expect(
      decryptStructured(prodMw, ciphertext, {
        system: 'order-service',
        env: 'prod',
        category: 'middleware'
      }).plaintext
    ).toBe('db-pass-123')

    // 环境错配（test 读取 prod 密文）
    expect(() =>
      decryptStructured(testMw, ciphertext, {
        system: 'order-service',
        env: 'test',
        category: 'middleware'
      })
    ).toThrow(/环境名不匹配.*期望值: test.*密文实际值: prod/)

    // 类别错配（api 读取 middleware 密文）
    expect(() =>
      decryptStructured(prodApi, ciphertext, {
        system: 'order-service',
        env: 'prod',
        category: 'api'
      })
    ).toThrow(/密钥类别不匹配.*期望值: api.*密文实际值: middleware/)

    // 同系统同环境同类别但使用错误密钥（指纹不匹配）
    const wrongKey = crypto.randomBytes(32)
    expect(() =>
      decryptStructured(wrongKey, ciphertext, {
        system: 'order-service',
        env: 'prod',
        category: 'middleware'
      })
    ).toThrow(/密钥指纹不匹配.*期望值:.*密文实际值:/)

    wrongKey.fill(0)
    prodMw.fill(0)
    testMw.fill(0)
    prodApi.fill(0)
    rootKey.fill(0)
  })

  it('rejects any 1-byte tampering on IV, ciphertext, or authTag', () => {
    const key = crypto.randomBytes(32)
    const ciphertext = encryptStructured(key, 'sensitive-token', {
      system: 'auth-center',
      env: 'prod',
      category: 'auth'
    })

    const parts = ciphertext.split('|')
    expect(parts).toHaveLength(8)

    for (const partIndex of [5, 6, 7]) {
      const cloned = [...parts]
      const buf = Buffer.from(cloned[partIndex], 'base64')
      buf[0] ^= 0x01
      cloned[partIndex] = buf.toString('base64')
      expect(() =>
        decryptStructured(key, cloned.join('|'), {
          system: 'auth-center',
          env: 'prod',
          category: 'auth'
        })
      ).toThrow(/解密校验失败|认证/)
    }

    key.fill(0)
  })

  it('aggregates all failures during preflight verification without short-circuiting', () => {
    const key = crypto.randomBytes(32)
    const otherKey = crypto.randomBytes(32)
    const okCipher = encryptStructured(key, 'v1', {
      system: 'pay',
      env: 'prod',
      category: 'api'
    })
    const badEnvCipher = encryptStructured(key, 'v2', {
      system: 'pay',
      env: 'test',
      category: 'api'
    })
    const badFpCipher = encryptStructured(otherKey, 'v3', {
      system: 'pay',
      env: 'prod',
      category: 'api'
    })

    const report = preflightVerifyCiphertexts(
      key,
      [
        { keyName: 'Pay.ApiKey', ciphertext: okCipher },
        { keyName: 'Pay.TestLeak', ciphertext: badEnvCipher },
        { keyName: 'Pay.WrongKey', ciphertext: badFpCipher }
      ],
      { system: 'pay', env: 'prod', category: 'api' }
    )

    expect(report.passed).toBe(false)
    expect(report.total).toBe(3)
    expect(report.okCount).toBe(1)
    expect(report.failures.map((f) => f.keyName)).toEqual(['Pay.TestLeak', 'Pay.WrongKey'])

    key.fill(0)
    otherKey.fill(0)
  })
})
