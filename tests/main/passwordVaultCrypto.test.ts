import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SCRYPT_PARAMS,
  createKeyCheck,
  decryptAesGcm,
  decryptAuditLog,
  decryptVaultItem,
  encryptAesGcm,
  encryptAuditLog,
  encryptVaultItem,
  evaluatePasswordStrength,
  generateRandomPassword,
  generateTotpCode,
  generateVaultKey,
  unwrapVaultKeyWithPassword,
  validateScryptParams,
  verifyKeyCheck,
  wrapVaultKeyWithPassword
} from '../../src/main/core/passwordVault/crypto'

describe('passwordVault crypto', () => {
  it('supports AES-256-GCM round-trip and rejects tampered ciphertext or wrong AAD', () => {
    const key = generateVaultKey()
    const blob = encryptAesGcm(key, Buffer.from('secret-payload', 'utf8'), 'aad-context-1')
    expect(decryptAesGcm(key, blob, 'aad-context-1').toString('utf8')).toBe('secret-payload')

    // 修改关联认证数据必须解密失败。
    expect(() => decryptAesGcm(key, blob, 'aad-context-2')).toThrow()

    // 篡改密文认证标签必须解密失败。
    const tampered = { ...blob, authTag: Buffer.alloc(16, 1).toString('base64') }
    expect(() => decryptAesGcm(key, tampered, 'aad-context-1')).toThrow()
  })

  it('wraps and unwraps vault key with master password and validates keyCheck', async () => {
    const vaultKey = generateVaultKey()
    const keyCheck = createKeyCheck(vaultKey)
    const fastParams = { N: 1024, r: 8, p: 1, keyLen: 32, maxmem: 16 * 1024 * 1024 }
    const slot = await wrapVaultKeyWithPassword(vaultKey, 'MasterPass!2026', fastParams)

    const unwrapped = await unwrapVaultKeyWithPassword(slot, 'MasterPass!2026')
    expect(unwrapped.equals(vaultKey)).toBe(true)
    expect(verifyKeyCheck(unwrapped, keyCheck)).toBe(true)

    await expect(unwrapVaultKeyWithPassword(slot, 'WrongPass!2026')).rejects.toThrow('主密码错误')
    expect(verifyKeyCheck(generateVaultKey(), keyCheck)).toBe(false)
  })

  it('encrypts and decrypts vault items bound to item ID AAD', () => {
    const vaultKey = generateVaultKey()
    const payload = {
      title: 'GitHub',
      username: 'alice@example.com',
      password: 's3cr3t-value',
      url: 'https://github.com',
      category: 'login' as const,
      tags: ['dev', 'code'],
      notes: 'two-factor enabled',
      totpSecret: 'JBSWY3DPEHPK3PXP',
      favorite: true
    }

    const encrypted = encryptVaultItem(vaultKey, 'item-1', payload)
    expect(encrypted.ciphertext).not.toContain('s3cr3t-value')
    expect(decryptVaultItem(vaultKey, 'item-1', encrypted)).toEqual(payload)
    expect(() => decryptVaultItem(vaultKey, 'item-2', encrypted)).toThrow()
  })

  it('generates strong random passwords respecting length and charset options', () => {
    const generated = generateRandomPassword({
      length: 20,
      uppercase: true,
      lowercase: true,
      numbers: true,
      symbols: true,
      excludeAmbiguous: true
    })

    expect(generated).toHaveLength(20)
    expect(generated).toMatch(/[A-Z]/)
    expect(generated).toMatch(/[a-z]/)
    expect(generated).toMatch(/[0-9]/)
    expect(generated).toMatch(/[!@#$%^&*()\-_=+[\]{};:,.?]/)
    expect(generated).not.toMatch(/[0O1lI|`'"\\]/)
  })

  it('evaluates password strength tiers consistently', () => {
    expect(evaluatePasswordStrength('123').score).toBe(0)
    expect(evaluatePasswordStrength('abcdef').score).toBe(0)
    expect(evaluatePasswordStrength('Abc123!@#xyz99').score).toBeGreaterThanOrEqual(3)
  })

  it('computes RFC 6238 SHA-1 TOTP code matching known test vector', () => {
    // RFC 6238 Appendix B: ASCII "12345678901234567890" Base32 为 GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ。
    const totp = generateTotpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59 * 1000)
    expect(totp).toEqual({
      code: '287082',
      remainingSeconds: 1,
      period: 30
    })
    expect(generateTotpCode('invalid!@#')).toBeNull()
  })

  it('uses N=131072 by default, enforces scrypt bounds, keeps N=16384 compatibility, and encrypts audit logs', async () => {
    expect(DEFAULT_SCRYPT_PARAMS.N).toBe(131072)

    // 畸形或 DoS/降级 scrypt 参数必须被拦截。
    expect(() =>
      validateScryptParams({ N: 16, r: 8, p: 1, keyLen: 32, maxmem: 64 * 1024 * 1024 })
    ).toThrow(/超出安全范围/)
    expect(() =>
      validateScryptParams({ N: 1000, r: 8, p: 1, keyLen: 32, maxmem: 64 * 1024 * 1024 })
    ).toThrow(/超出安全范围/)
    expect(() => validateScryptParams({ N: 131072, r: 8, p: 1, keyLen: 32, maxmem: 1024 })).toThrow(
      /超出安全范围/
    )

    // 实测默认强参数 N=131072 封装（单次验证默认值），再验证历史 N=16384 兼容解封。
    const vaultKey = generateVaultKey()
    const defaultSlot = await wrapVaultKeyWithPassword(vaultKey, 'StrongDefault#2026')
    expect(defaultSlot.scrypt.N).toBe(131072)

    const { PASSWORD_SLOT_AAD, derivePasswordKey } =
      await import('../../src/main/core/passwordVault/crypto')
    const legacyParams = { N: 16384, r: 8, p: 1, keyLen: 32, maxmem: 64 * 1024 * 1024 }
    const legacySalt = Buffer.from(defaultSlot.salt, 'base64')
    const legacyKek = await derivePasswordKey('LegacyPass#2026', legacySalt, legacyParams)
    const wrappedLegacy = encryptAesGcm(legacyKek, vaultKey, PASSWORD_SLOT_AAD)
    const unwrappedLegacy = await unwrapVaultKeyWithPassword(
      { salt: defaultSlot.salt, scrypt: legacyParams, wrapped: wrappedLegacy },
      'LegacyPass#2026'
    )
    expect(unwrappedLegacy.equals(vaultKey)).toBe(true)
    legacyKek.fill(0)
    unwrappedLegacy.fill(0)

    // 审计日志加密往返与篡改检测。
    const entries = [
      { id: 'e1', at: 1_700_000_000_000, action: 'vault_initialized', summary: '初始化' }
    ]
    const blob = encryptAuditLog(vaultKey, entries)
    expect(blob.ciphertext).not.toContain('vault_initialized')
    expect(decryptAuditLog(vaultKey, blob)).toEqual(entries)
    expect(() => decryptAuditLog(generateVaultKey(), blob)).toThrow()
    vaultKey.fill(0)
  })
})
