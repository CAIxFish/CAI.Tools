import crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  combineShamir,
  combineXor3,
  convertXor3ToShamir3of5,
  gfAdd,
  gfInv,
  gfMul,
  reconstructKeyAuto,
  splitShamir,
  splitXor3
} from '../../src/main/core/keyVault/shamir'
import { decryptStructured } from '../../src/main/core/keyVault/sdkCrypto'
import { KeyVaultError } from '../../src/main/core/keyVault/types'

/**
 * 翻转 SHAMIR1 分片载荷中指定字节的 1 个比特，用于模拟分片损坏或篡改。
 * @param share 原始 SHAMIR1 分片字符串。
 * @param byteOffset 待翻转的载荷字节下标。
 * @returns 被篡改 1 比特后的 SHAMIR1 分片字符串。
 */
function flipSharePayloadBit(share: string, byteOffset = 0): string {
  const parts = share.split(':')
  const buf = Buffer.from(parts[3], 'base64')
  buf[byteOffset % buf.length] ^= 0x01
  parts[3] = buf.toString('base64')
  return parts.join(':')
}

describe('keyVault Shamir & XOR share reconstruction', () => {
  it('supports all 10 3-of-5 combinations and rejects 1 or 2 shares', () => {
    const secret = crypto.randomBytes(32)
    const shares = splitShamir(secret, 5, 3)
    expect(shares).toHaveLength(5)
    expect(shares.every((s) => s.startsWith('SHAMIR1:3-5:'))).toBe(true)

    let combinations = 0
    for (let i = 0; i < 5; i++) {
      for (let j = i + 1; j < 5; j++) {
        for (let k = j + 1; k < 5; k++) {
          const restored = combineShamir([shares[i], shares[j], shares[k]])
          expect(restored.equals(secret)).toBe(true)
          restored.fill(0)
          combinations++
        }
      }
    }
    expect(combinations).toBe(10)

    expect(() => combineShamir([shares[0]])).toThrow(/数量不足/)
    expect(() => combineShamir([shares[0], shares[1]])).toThrow(/数量不足/)
    expect(() => combineShamir([shares[0], shares[0], shares[1]])).toThrow(/重复/)
    secret.fill(0)
  })

  it('supports all 3 2-of-3 custodian share combinations and rejects single share', () => {
    const vaultKey = crypto.randomBytes(32)
    const shares = splitShamir(vaultKey, 3, 2)
    expect(shares).toHaveLength(3)
    expect(shares.every((s) => s.startsWith('SHAMIR1:2-3:'))).toBe(true)

    for (const pair of [
      [shares[0], shares[1]],
      [shares[0], shares[2]],
      [shares[1], shares[2]]
    ]) {
      const restored = combineShamir(pair)
      expect(restored.equals(vaultKey)).toBe(true)
      restored.fill(0)
    }

    expect(() => combineShamir([shares[1]])).toThrow(/数量不足/)
    vaultKey.fill(0)
  })

  it('losslessly converts legacy 3-of-3 XOR shares into Shamir 3-of-5 and decrypts legacy ciphertext', () => {
    const legacyKey = crypto.randomBytes(32)
    const xorShares = splitXor3(legacyKey)
    expect(combineXor3(xorShares).equals(legacyKey)).toBe(true)

    // 用旧版无前缀 AES-GCM-256 格式（iv:ct:tag）加密存量密文。
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv)
    const ct = Buffer.concat([cipher.update('redis://prod-secret:6379', 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    const legacyCiphertext = `${iv.toString('base64')}:${ct.toString('base64')}:${tag.toString('base64')}`

    const converted = convertXor3ToShamir3of5(xorShares)
    expect(converted.shares).toHaveLength(5)
    expect(converted.fingerprint).toBe(
      crypto.createHash('sha256').update(legacyKey).digest('hex').slice(0, 8)
    )

    // 任取 3 片 Shamir 分片（如 #2, #4, #5）还原出的密钥应与原密钥逐比特一致，且能直接解开旧密文。
    const routed = reconstructKeyAuto([
      converted.shares[1],
      converted.shares[3],
      converted.shares[4]
    ])
    expect(routed.mode).toBe('shamir-3of5')
    expect(routed.key.equals(legacyKey)).toBe(true)

    const decrypted = decryptStructured(routed.key, legacyCiphertext, {
      system: 'legacy-app',
      env: 'prod',
      category: 'middleware'
    })
    expect(decrypted.format).toBe('legacy')
    expect(decrypted.plaintext).toBe('redis://prod-secret:6379')

    routed.key.fill(0)
    legacyKey.fill(0)
  })

  it('auto-routes Shamir vs XOR and rejects mixed formats or hex invalid lengths', () => {
    const key = crypto.randomBytes(32)
    const shamir = splitShamir(key, 5, 3)
    const xor = splitXor3(key)

    const routedXor = reconstructKeyAuto(xor)
    expect(routedXor.mode).toBe('xor-3of3')
    expect(routedXor.key.equals(key)).toBe(true)
    routedXor.key.fill(0)

    // 支持 64 位 hex 格式存量 XOR 分片。
    const hexShares = xor.map((b64) => Buffer.from(b64, 'base64').toString('hex'))
    const routedHex = reconstructKeyAuto(hexShares)
    expect(routedHex.key.equals(key)).toBe(true)
    routedHex.key.fill(0)

    expect(() => reconstructKeyAuto([shamir[0], xor[1], xor[2]])).toThrow(/混用/)
    expect(() => combineXor3([xor[0], xor[1]])).toThrow(/恰好 3 个/)
    key.fill(0)
  })

  it('verifies extra shares beyond threshold and rejects corrupted #4 or #5 with CORRUPTED_EXTRA_SHARE', () => {
    const secret = crypto.randomBytes(32)
    const shares = splitShamir(secret, 5, 3)

    // 传入全部 5 份合法分片时应通过额外分片多项式一致性校验并精确还原。
    const restoredAll5 = combineShamir(shares)
    expect(restoredAll5.equals(secret)).toBe(true)
    restoredAll5.fill(0)

    const corrupted4 = flipSharePayloadBit(shares[3], 5)
    try {
      combineShamir([shares[0], shares[1], shares[2], corrupted4, shares[4]])
      expect.unreachable('should reject corrupted share #4')
    } catch (error) {
      expect(error).toBeInstanceOf(KeyVaultError)
      expect((error as KeyVaultError).code).toBe('CORRUPTED_EXTRA_SHARE')
      expect((error as Error).message).toContain('#4')
    }

    const corrupted5 = flipSharePayloadBit(shares[4], 12)
    try {
      combineShamir([shares[0], shares[1], shares[2], shares[3], corrupted5])
      expect.unreachable('should reject corrupted share #5')
    } catch (error) {
      expect(error).toBeInstanceOf(KeyVaultError)
      expect((error as KeyVaultError).code).toBe('CORRUPTED_EXTRA_SHARE')
      expect((error as Error).message).toContain('#5')
    }

    secret.fill(0)
  })

  it('branchless gfMul satisfies GF(2^8) inverse, commutativity, and distributivity identities', () => {
    expect(() => gfInv(0)).toThrow(KeyVaultError)

    for (let a = 1; a <= 255; a++) {
      expect(gfMul(a, 0)).toBe(0)
      expect(gfMul(0, a)).toBe(0)
      expect(gfMul(a, 1)).toBe(a)
      expect(gfMul(a, gfInv(a))).toBe(1)
    }

    // 抽样与全量交叉检验交换律与分配律。
    const samples = [0, 1, 2, 3, 0x1b, 0x57, 0x80, 0xa5, 0xfe, 0xff]
    for (const a of samples) {
      for (const b of samples) {
        expect(gfMul(a, b)).toBe(gfMul(b, a))
        for (const c of samples) {
          expect(gfMul(a, gfAdd(b, c))).toBe(gfAdd(gfMul(a, b), gfMul(a, c)))
        }
      }
    }
  })
})
