import crypto from 'node:crypto'
import {
  KeyVaultError,
  type CiphertextContext,
  type KeyCategory,
  type PreflightCiphertextEntry,
  type PreflightFailureItem,
  type PreflightReport
} from './types'

const STRUCTURED_VERSION = 'KV1'
const LEGACY_DELIMITER_PATTERN = /^([A-Za-z0-9+/=]+)([:.])([A-Za-z0-9+/=]+)\2([A-Za-z0-9+/=]+)$/
const KEY_CATEGORIES: KeyCategory[] = ['middleware', 'api', 'auth']

/**
 * 使用常数时间比较两个字符串（先校验字节长度相等再调用 timingSafeEqual），并在结束时清零临时缓冲区。
 * @param expected 期望字符串。
 * @param actual 实际字符串。
 * @returns 内容完全一致时返回 true。
 */
function timingSafeEqualText(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8')
  const actualBuf = Buffer.from(actual, 'utf8')
  try {
    if (expectedBuf.length !== actualBuf.length) {
      return false
    }
    return crypto.timingSafeEqual(expectedBuf, actualBuf)
  } finally {
    expectedBuf.fill(0)
    actualBuf.fill(0)
  }
}

/**
 * 解析后的结构化密文头部与载荷。
 */
export interface ParsedStructuredCiphertext {
  version: string
  system: string
  env: string
  category: string
  fingerprint: string
  iv: Buffer
  ciphertext: Buffer
  authTag: Buffer
  aad: string
}

/**
 * 计算 256 位 AES 密钥的 8 位小写十六进制指纹（SHA-256 前 4 字节）。
 * @param key 32 字节 AES-256 密钥缓冲区。
 * @returns 8 位小写十六进制指纹字符串。
 * @throws 当密钥不是 32 字节时抛错。
 */
export function computeKeyFingerprint(key: Buffer): string {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new KeyVaultError('计算指纹失败：密钥长度必须为 32 字节', 'INVALID_AES_KEY')
  }
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 8)
}

/**
 * 使用 HKDF-SHA256 从系统根密钥派生指定分类的 256 位子密钥。
 * @param masterKey 32 字节系统根密钥缓冲区。
 * @param system 系统标识名称。
 * @param env 环境名称（如 prod、test、dev）。
 * @param category 密钥分类（middleware、api 或 auth）。
 * @returns 32 字节独立派生子密钥缓冲区。
 * @throws 当根密钥、系统名、环境名或分类无效时抛错。
 */
export function deriveSubKey(
  masterKey: Buffer,
  system: string,
  env: string,
  category: KeyCategory
): Buffer {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) {
    throw new KeyVaultError('HKDF 派生失败：根密钥必须为 32 字节', 'INVALID_AES_KEY')
  }
  const normalizedSystem = typeof system === 'string' ? system.trim() : ''
  const normalizedEnv = typeof env === 'string' ? env.trim() : ''
  if (!normalizedSystem || !normalizedEnv || !KEY_CATEGORIES.includes(category)) {
    throw new KeyVaultError('HKDF 派生失败：系统名、环境名或密钥类别无效', 'INVALID_CONTEXT')
  }

  const derived = crypto.hkdfSync(
    'sha256',
    masterKey,
    Buffer.from(normalizedSystem, 'utf8'),
    Buffer.from(`${normalizedSystem}:${normalizedEnv}:${category}`, 'utf8'),
    32
  )
  return Buffer.from(derived)
}

/**
 * 一次性计算根密钥下三类业务子密钥（中间件、API、鉴权）的 8 位指纹，并立即清零派生子密钥。
 * @param masterKey 32 字节系统根密钥缓冲区。
 * @param system 系统标识名称。
 * @param env 环境名称。
 * @returns 三类子密钥的 8 位十六进制指纹映射。
 */
export function deriveAllSubKeyFingerprints(
  masterKey: Buffer,
  system: string,
  env: string
): Record<KeyCategory, string> {
  const result = {} as Record<KeyCategory, string>
  for (const category of KEY_CATEGORIES) {
    const subKey = deriveSubKey(masterKey, system, env, category)
    try {
      result[category] = computeKeyFingerprint(subKey)
    } finally {
      subKey.fill(0)
    }
  }
  return result
}

/**
 * 解析并校验 KV1 结构化密文格式（KV1|<system>|<env>|<category>|<fp8>|<iv>|<ct>|<tag>）。
 * @param rawCiphertext 待解析的密文文本。
 * @returns 解析后的密文头部与二进制字段。
 * @throws 当密文不符合 KV1 结构化格式或认证参数长度异常时抛错。
 */
export function parseStructuredCiphertext(rawCiphertext: string): ParsedStructuredCiphertext {
  const parts = rawCiphertext.trim().split('|')
  if (parts.length !== 8 || parts[0] !== STRUCTURED_VERSION) {
    throw new KeyVaultError('结构化密文格式无效', 'INVALID_CIPHERTEXT_FORMAT')
  }

  const [version, system, env, category, fingerprint, ivB64, ctB64, tagB64] = parts
  if (!system || !env || !category || !/^[0-9a-f]{8}$/i.test(fingerprint)) {
    throw new KeyVaultError('结构化密文头部元数据无效', 'INVALID_CIPHERTEXT_FORMAT')
  }

  const iv = Buffer.from(ivB64, 'base64')
  const ciphertext = Buffer.from(ctB64, 'base64')
  const authTag = Buffer.from(tagB64, 'base64')
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new KeyVaultError('结构化密文 IV 或认证标签长度无效', 'INVALID_CIPHERTEXT_FORMAT')
  }

  return {
    version,
    system,
    env,
    category,
    fingerprint: fingerprint.toLowerCase(),
    iv,
    ciphertext,
    authTag,
    aad: `${version}|${system}|${env}|${category}|${fingerprint.toLowerCase()}`
  }
}

/**
 * 使用 AES-256-GCM 加密明文并生成携带系统、环境、类别与 8 位密钥指纹的结构化密文。
 * @param key 32 字节实际用于加密的 AES-256 密钥。
 * @param plaintext 待加密的明文字符串。
 * @param ctx 当前业务上下文（系统名、环境名、密钥类别）。
 * @returns KV1 格式结构化密文字符串。
 * @throws 当密钥或上下文无效时抛错。
 */
export function encryptStructured(key: Buffer, plaintext: string, ctx: CiphertextContext): string {
  if (typeof plaintext !== 'string') {
    throw new KeyVaultError('待加密明文必须为字符串', 'INVALID_PLAINTEXT')
  }
  const system = ctx?.system?.trim() ?? ''
  const env = ctx?.env?.trim() ?? ''
  const category = ctx?.category
  if (
    !system ||
    !env ||
    !KEY_CATEGORIES.includes(category) ||
    system.includes('|') ||
    env.includes('|')
  ) {
    throw new KeyVaultError('加密上下文无效，系统名和环境名不能为空且不能包含 |', 'INVALID_CONTEXT')
  }

  const fingerprint = computeKeyFingerprint(key)
  const aad = `${STRUCTURED_VERSION}|${system}|${env}|${category}|${fingerprint}`
  // 每次加密必须重新生成随机 12 字节 IV。
  const iv = crypto.randomBytes(12)
  const plainBuf = Buffer.from(plaintext, 'utf8')

  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(aad, 'utf8'))
    const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()])
    const authTag = cipher.getAuthTag()
    return [
      aad,
      iv.toString('base64'),
      encrypted.toString('base64'),
      authTag.toString('base64')
    ].join('|')
  } finally {
    plainBuf.fill(0)
  }
}

/**
 * 解密结构化密文或兼容存量老格式密文，并在 KV1 模式下执行严格防呆上下文与指纹校验。
 * @param key 32 字节当前上下文 AES-256 密钥。
 * @param ciphertext 待解密的密文字符串（KV1|... 或存量 iv:ct:tag / iv.ct.tag）。
 * @param expectedCtx 期望的系统、环境与密钥类别上下文。
 * @returns 解密后的明文字符串与密文元数据信息。
 * @throws 当上下文/指纹不匹配或密文认证校验失败时抛出含期望值与实际值明细的异常。
 */
export function decryptStructured(
  key: Buffer,
  ciphertext: string,
  expectedCtx: CiphertextContext
): { plaintext: string; format: 'kv1' | 'legacy'; fingerprint: string } {
  const actualFingerprint = computeKeyFingerprint(key)
  const trimmed = typeof ciphertext === 'string' ? ciphertext.trim() : ''
  if (!trimmed) {
    throw new KeyVaultError('密文不能为空', 'INVALID_CIPHERTEXT_FORMAT')
  }

  if (trimmed.startsWith(`${STRUCTURED_VERSION}|`)) {
    const parsed = parseStructuredCiphertext(trimmed)
    const mismatches: string[] = []
    if (parsed.system !== expectedCtx.system.trim()) {
      mismatches.push(
        `系统名不匹配（期望值: ${expectedCtx.system.trim()}，密文实际值: ${parsed.system}）`
      )
    }
    if (parsed.env !== expectedCtx.env.trim()) {
      mismatches.push(
        `环境名不匹配（期望值: ${expectedCtx.env.trim()}，密文实际值: ${parsed.env}）`
      )
    }
    if (parsed.category !== expectedCtx.category) {
      mismatches.push(
        `密钥类别不匹配（期望值: ${expectedCtx.category}，密文实际值: ${parsed.category}）`
      )
    }
    // 使用常数时间比较固定长度密钥指纹，防止指纹侧信道泄露。
    if (!timingSafeEqualText(actualFingerprint, parsed.fingerprint)) {
      mismatches.push(
        `密钥指纹不匹配（期望值: ${actualFingerprint}，密文实际值: ${parsed.fingerprint}）`
      )
    }

    if (mismatches.length > 0) {
      throw new KeyVaultError(`密文防呆校验拦截：${mismatches.join('；')}`, 'CONTEXT_MISMATCH')
    }

    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, parsed.iv)
      decipher.setAAD(Buffer.from(parsed.aad, 'utf8'))
      decipher.setAuthTag(parsed.authTag)
      const plainBuf = Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()])
      try {
        return {
          plaintext: plainBuf.toString('utf8'),
          format: 'kv1',
          fingerprint: parsed.fingerprint
        }
      } finally {
        plainBuf.fill(0)
      }
    } catch {
      throw new KeyVaultError(
        'AES-GCM 解密校验失败，密文主体、IV 或认证标签可能已被篡改',
        'DECRYPT_FAILED'
      )
    }
  }

  // 非 KV1 前缀自动降级按存量老格式（iv:ct:tag 或 iv.ct.tag）执行 AES-256-GCM 解密。
  const legacyMatch = LEGACY_DELIMITER_PATTERN.exec(trimmed)
  if (!legacyMatch) {
    throw new KeyVaultError(
      '无法识别的密文格式（非 KV1 且不符合 iv:ct:tag 存量格式）',
      'INVALID_CIPHERTEXT_FORMAT'
    )
  }

  const iv = Buffer.from(legacyMatch[1], 'base64')
  const ct = Buffer.from(legacyMatch[3], 'base64')
  const authTag = Buffer.from(legacyMatch[4], 'base64')
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new KeyVaultError('存量密文 IV 或认证标签长度无效', 'INVALID_CIPHERTEXT_FORMAT')
  }

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(authTag)
    const plainBuf = Buffer.concat([decipher.update(ct), decipher.final()])
    try {
      return {
        plaintext: plainBuf.toString('utf8'),
        format: 'legacy',
        fingerprint: actualFingerprint
      }
    } finally {
      plainBuf.fill(0)
    }
  } catch {
    throw new KeyVaultError('存量格式密文 AES-GCM 解密失败，密钥错误或数据已损坏', 'DECRYPT_FAILED')
  }
}

/**
 * 执行批量干跑预检：遍历全部待解密密文并一次性汇总所有失败明细，不在首条错误处短路。
 * @param key 32 字节当前上下文 AES-256 密钥。
 * @param entries 待检查的配置键与密文条目列表。
 * @param ctx 期望的业务上下文。
 * @returns 包含总条数、通过数及全部失败原因列表的预检报告。
 */
export function preflightVerifyCiphertexts(
  key: Buffer,
  entries: PreflightCiphertextEntry[],
  ctx: CiphertextContext
): PreflightReport {
  const failures: PreflightFailureItem[] = []
  let okCount = 0

  for (const entry of entries) {
    try {
      decryptStructured(key, entry.ciphertext, ctx)
      okCount += 1
    } catch (error) {
      failures.push({
        keyName: entry.keyName,
        reason: error instanceof Error ? error.message : String(error)
      })
    }
  }

  return {
    passed: failures.length === 0,
    total: entries.length,
    okCount,
    failures
  }
}
