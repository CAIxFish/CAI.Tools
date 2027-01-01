import crypto from 'node:crypto'
import {
  PasswordVaultError,
  type EncryptedBlob,
  type PasswordGeneratorOptions,
  type PasswordKeySlot,
  type PasswordStrengthResult,
  type ScryptParams,
  type TotpResult,
  type VaultAuditEntry,
  type VaultItemPayload,
  type VaultRecentEncryptedFileRecord
} from './types'

export const DEFAULT_SCRYPT_PARAMS: ScryptParams = {
  N: 131072,
  r: 8,
  p: 1,
  keyLen: 32,
  maxmem: 256 * 1024 * 1024
}

export const KEY_CHECK_PLAINTEXT = 'cai-password-vault:key-check:v1'
export const PASSWORD_SLOT_AAD = 'cai-password-vault:key-slot:password:v1'
export const KEY_CHECK_AAD = 'cai-password-vault:key-check:v1'
export const ITEM_AAD_PREFIX = 'cai-password-vault:item:v1:'
export const AUDIT_LOG_AAD = 'cai-password-vault:audit-log:v1'
export const RECENT_FILES_AAD = 'cai-password-vault:recent-files:v1'

const MIN_SCRYPT_N = 1024
const MAX_SCRYPT_N = 1048576
const MAX_SCRYPT_R = 16
const MAX_SCRYPT_P = 8
const MAX_SCRYPT_MEM = 512 * 1024 * 1024

const UPPERCASE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const LOWERCASE_CHARS = 'abcdefghijklmnopqrstuvwxyz'
const NUMBER_CHARS = '0123456789'
const SYMBOL_CHARS = '!@#$%^&*()-_=+[]{};:,.?'
const AMBIGUOUS_CHAR_PATTERN = /[0O1lI|`'"\\]/g
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const TOTP_PERIOD_SECONDS = 30

/**
 * 生成 256 位随机密码箱主密钥（DEK）。
 * @returns 32 字节随机密钥缓冲区。
 */
export function generateVaultKey(): Buffer {
  return crypto.randomBytes(32)
}

/**
 * 校验 scrypt 密钥派生参数上下界，防范畸形参数导致内存溢出或算法降级。
 * @param params 待校验的 scrypt 参数。
 * @returns 无返回值。
 * @throws 当参数非整数、N 非 2 的幂或内存需求超出允许范围时抛出异常。
 */
export function validateScryptParams(params: ScryptParams): void {
  if (!params || typeof params !== 'object') {
    throw new PasswordVaultError('密码派生参数缺失或无效', 'CORRUPTED_VAULT')
  }
  const { N, r, p, keyLen, maxmem } = params
  const isPowerOfTwo = Number.isInteger(N) && N > 0 && (N & (N - 1)) === 0
  if (
    !isPowerOfTwo ||
    N < MIN_SCRYPT_N ||
    N > MAX_SCRYPT_N ||
    !Number.isInteger(r) ||
    r < 1 ||
    r > MAX_SCRYPT_R ||
    !Number.isInteger(p) ||
    p < 1 ||
    p > MAX_SCRYPT_P ||
    keyLen !== 32 ||
    !Number.isInteger(maxmem) ||
    maxmem <= 0 ||
    maxmem > MAX_SCRYPT_MEM ||
    128 * N * r > maxmem
  ) {
    throw new PasswordVaultError('密码派生参数超出安全范围', 'CORRUPTED_VAULT')
  }
}

/**
 * 使用 scrypt 从主密码和盐值派生 256 位密钥加密密钥（KEK）。
 * @param password 用户输入的主密码。
 * @param salt 随机盐值缓冲区。
 * @param params scrypt 派生参数。
 * @returns 派生得到的密钥缓冲区。
 * @throws 当密码或参数无效导致派生失败时抛出异常。
 */
export async function derivePasswordKey(
  password: string,
  salt: Buffer,
  params: ScryptParams = DEFAULT_SCRYPT_PARAMS
): Promise<Buffer> {
  if (!password || !Buffer.isBuffer(salt) || salt.length < 8) {
    throw new PasswordVaultError('主密码或盐值无效', 'INVALID_KEY_DERIVATION')
  }
  validateScryptParams(params)
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      params.keyLen,
      {
        N: params.N,
        r: params.r,
        p: params.p,
        maxmem: params.maxmem
      },
      (error, derived) => {
        if (error) {
          reject(error)
          return
        }
        resolve(Buffer.from(derived))
      }
    )
  })
}

/**
 * 使用 AES-256-GCM 加密明文缓冲区并绑定关联认证数据（AAD）。
 * @param key 32 字节 AES-256 密钥。
 * @param plaintext 待加密的明文缓冲区。
 * @param aad 关联认证数据文本，防止密文被跨上下文替换。
 * @returns 包含随机 IV、认证标签和密文的 Base64 编码对象。
 * @throws 当密钥长度不是 32 字节时抛出异常。
 */
export function encryptAesGcm(key: Buffer, plaintext: Buffer, aad: string): EncryptedBlob {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new PasswordVaultError('加密密钥格式无效', 'INVALID_AES_KEY')
  }

  // 每次加密必须使用独立的 96 位随机 IV。
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const authTag = cipher.getAuthTag()

  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64')
  }
}

/**
 * 使用 AES-256-GCM 解密密文并校验认证标签与 AAD。
 * @param key 32 字节 AES-256 密钥。
 * @param blob 待解密的密文结构。
 * @param aad 必须与加密时一致的关联认证数据。
 * @returns 解密后的明文缓冲区。
 * @throws 当密钥、密文格式无效或认证标签校验失败时抛出异常。
 */
export function decryptAesGcm(key: Buffer, blob: EncryptedBlob, aad: string): Buffer {
  if (
    !Buffer.isBuffer(key) ||
    key.length !== 32 ||
    !blob ||
    typeof blob.iv !== 'string' ||
    typeof blob.authTag !== 'string' ||
    typeof blob.ciphertext !== 'string'
  ) {
    throw new PasswordVaultError('加密数据格式无效', 'INVALID_ENCRYPTED_BLOB')
  }

  try {
    const iv = Buffer.from(blob.iv, 'base64')
    const authTag = Buffer.from(blob.authTag, 'base64')
    const ciphertext = Buffer.from(blob.ciphertext, 'base64')
    if (iv.length !== 12 || authTag.length !== 16) {
      throw new PasswordVaultError('密文认证参数无效', 'INVALID_ENCRYPTED_BLOB')
    }

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(authTag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch (error) {
    if (error instanceof PasswordVaultError) {
      throw error
    }
    throw new PasswordVaultError('解密失败，密钥错误或数据已损坏', 'DECRYPT_FAILED')
  }
}

/**
 * 用主密码派生密钥封装密码箱主密钥（DEK），生成主密码密钥槽。
 * @param vaultKey 待封装的 32 字节主密钥。
 * @param password 用户设置的主密码。
 * @param scryptParams 可选 scrypt 派生参数，默认使用强安全参数 DEFAULT_SCRYPT_PARAMS。
 * @returns 可持久化的主密码密钥槽。
 * @throws 当主密钥、主密码或派生参数无效时抛出异常。
 */
export async function wrapVaultKeyWithPassword(
  vaultKey: Buffer,
  password: string,
  scryptParams: ScryptParams = DEFAULT_SCRYPT_PARAMS
): Promise<PasswordKeySlot> {
  validateScryptParams(scryptParams)
  const salt = crypto.randomBytes(16)
  const kek = await derivePasswordKey(password, salt, scryptParams)
  try {
    const wrapped = encryptAesGcm(kek, vaultKey, PASSWORD_SLOT_AAD)
    return {
      salt: salt.toString('base64'),
      scrypt: { ...scryptParams },
      wrapped
    }
  } finally {
    // 封装完成后立即擦除临时派生密钥。
    kek.fill(0)
  }
}

/**
 * 使用用户输入的密码解封主密码密钥槽，还原密码箱主密钥。
 * @param slot 持久化保存的主密码密钥槽。
 * @param password 用户输入的主密码。
 * @returns 解封出的 32 字节主密钥。
 * @throws 当密码错误或密钥槽损坏时抛出异常。
 */
export async function unwrapVaultKeyWithPassword(
  slot: PasswordKeySlot,
  password: string
): Promise<Buffer> {
  if (!slot || typeof slot.salt !== 'string' || !slot.scrypt || !slot.wrapped) {
    throw new PasswordVaultError('主密码密钥槽数据无效', 'CORRUPTED_VAULT')
  }

  const salt = Buffer.from(slot.salt, 'base64')
  validateScryptParams(slot.scrypt)
  const kek = await derivePasswordKey(password, salt, slot.scrypt)
  try {
    const vaultKey = decryptAesGcm(kek, slot.wrapped, PASSWORD_SLOT_AAD)
    if (vaultKey.length !== 32) {
      vaultKey.fill(0)
      throw new PasswordVaultError('主密钥长度异常', 'CORRUPTED_VAULT')
    }
    return vaultKey
  } catch (error) {
    if (error instanceof PasswordVaultError && error.code === 'DECRYPT_FAILED') {
      throw new PasswordVaultError('主密码错误', 'WRONG_PASSWORD')
    }
    throw error
  } finally {
    kek.fill(0)
  }
}

/**
 * 创建主密钥校验凭证，用于后续解锁时验证主密钥正确性。
 * @param vaultKey 32 字节密码箱主密钥。
 * @returns 加密后的校验密文。
 */
export function createKeyCheck(vaultKey: Buffer): EncryptedBlob {
  return encryptAesGcm(vaultKey, Buffer.from(KEY_CHECK_PLAINTEXT, 'utf8'), KEY_CHECK_AAD)
}

/**
 * 验证解封得到的主密钥是否与密码箱校验凭证匹配（使用常数时间比较并清零临时明文）。
 * @param vaultKey 解封得到的主密钥。
 * @param keyCheck 持久化保存的校验密文。
 * @returns 主密钥校验通过返回 true，否则返回 false。
 */
export function verifyKeyCheck(vaultKey: Buffer, keyCheck: EncryptedBlob): boolean {
  let plainBuf: Buffer | null = null
  try {
    plainBuf = decryptAesGcm(vaultKey, keyCheck, KEY_CHECK_AAD)
    const expectedBuf = Buffer.from(KEY_CHECK_PLAINTEXT, 'utf8')
    if (plainBuf.length !== expectedBuf.length) {
      return false
    }
    return crypto.timingSafeEqual(plainBuf, expectedBuf)
  } catch {
    return false
  } finally {
    plainBuf?.fill(0)
  }
}

/**
 * 使用密码箱主密钥加密安全审计日志条目列表。
 * @param vaultKey 32 字节密码箱主密钥。
 * @param entries 待加密的审计日志数组。
 * @returns AES-256-GCM 密文对象。
 */
export function encryptAuditLog(vaultKey: Buffer, entries: VaultAuditEntry[]): EncryptedBlob {
  const encoded = Buffer.from(JSON.stringify(entries), 'utf8')
  try {
    return encryptAesGcm(vaultKey, encoded, AUDIT_LOG_AAD)
  } finally {
    encoded.fill(0)
  }
}

/**
 * 解密密码箱安全审计日志并校验结构有效性。
 * @param vaultKey 32 字节密码箱主密钥。
 * @param blob 加密的审计日志载荷。
 * @returns 解析出的合法审计日志数组。
 * @throws 当密文损坏或日志结构异常时抛出异常。
 */
export function decryptAuditLog(vaultKey: Buffer, blob: EncryptedBlob): VaultAuditEntry[] {
  const plainBuf = decryptAesGcm(vaultKey, blob, AUDIT_LOG_AAD)
  try {
    const parsed = JSON.parse(plainBuf.toString('utf8')) as unknown
    if (!Array.isArray(parsed)) {
      throw new PasswordVaultError('密码箱审计日志格式损坏', 'CORRUPTED_VAULT')
    }
    return parsed.filter(
      (item): item is VaultAuditEntry =>
        !!item &&
        typeof item === 'object' &&
        typeof (item as VaultAuditEntry).id === 'string' &&
        typeof (item as VaultAuditEntry).at === 'number' &&
        typeof (item as VaultAuditEntry).action === 'string' &&
        typeof (item as VaultAuditEntry).summary === 'string'
    )
  } catch (error) {
    if (error instanceof PasswordVaultError) {
      throw error
    }
    throw new PasswordVaultError('密码箱审计日志解析失败', 'CORRUPTED_VAULT')
  } finally {
    plainBuf.fill(0)
  }
}

/**
 * 使用密码箱主密钥加密最近加密/解密文件记录列表。
 * @param vaultKey 32 字节密码箱主密钥。
 * @param records 待加密的最近文件记录数组。
 * @returns AES-256-GCM 密文对象。
 */
export function encryptRecentEncryptedFiles(
  vaultKey: Buffer,
  records: VaultRecentEncryptedFileRecord[]
): EncryptedBlob {
  const encoded = Buffer.from(JSON.stringify(records), 'utf8')
  try {
    return encryptAesGcm(vaultKey, encoded, RECENT_FILES_AAD)
  } finally {
    encoded.fill(0)
  }
}

/**
 * 解密最近加密/解密文件记录列表并过滤非法结构。
 * @param vaultKey 32 字节密码箱主密钥。
 * @param blob 加密的最近文件记录载荷。
 * @returns 解析出的合法最近文件记录数组。
 * @throws 当密文损坏或记录结构异常时抛出异常。
 */
export function decryptRecentEncryptedFiles(
  vaultKey: Buffer,
  blob: EncryptedBlob
): VaultRecentEncryptedFileRecord[] {
  const plainBuf = decryptAesGcm(vaultKey, blob, RECENT_FILES_AAD)
  try {
    const parsed = JSON.parse(plainBuf.toString('utf8')) as unknown
    if (!Array.isArray(parsed)) {
      throw new PasswordVaultError('密码箱最近文件记录格式损坏', 'CORRUPTED_VAULT')
    }
    return parsed.filter(
      (item): item is VaultRecentEncryptedFileRecord =>
        !!item &&
        typeof item === 'object' &&
        typeof (item as VaultRecentEncryptedFileRecord).id === 'string' &&
        typeof (item as VaultRecentEncryptedFileRecord).path === 'string' &&
        typeof (item as VaultRecentEncryptedFileRecord).name === 'string' &&
        typeof (item as VaultRecentEncryptedFileRecord).lastOpenedAt === 'number' &&
        ((item as VaultRecentEncryptedFileRecord).lastMode === 'memory' ||
          (item as VaultRecentEncryptedFileRecord).lastMode === 'disk') &&
        ((item as VaultRecentEncryptedFileRecord).lastAction === 'encrypt' ||
          (item as VaultRecentEncryptedFileRecord).lastAction === 'decrypt') &&
        ((item as VaultRecentEncryptedFileRecord).lastVaultItemId === undefined ||
          typeof (item as VaultRecentEncryptedFileRecord).lastVaultItemId === 'string')
    )
  } catch (error) {
    if (error instanceof PasswordVaultError) {
      throw error
    }
    throw new PasswordVaultError('密码箱最近文件记录解析失败', 'CORRUPTED_VAULT')
  } finally {
    plainBuf.fill(0)
  }
}

/**
 * 加密单条密码条目载荷，绑定条目 ID 作为 AAD。
 * @param vaultKey 32 字节密码箱主密钥。
 * @param id 条目唯一标识。
 * @param payload 条目明文载荷。
 * @returns AES-256-GCM 密文对象。
 */
export function encryptVaultItem(
  vaultKey: Buffer,
  id: string,
  payload: VaultItemPayload
): EncryptedBlob {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8')
  try {
    return encryptAesGcm(vaultKey, encoded, `${ITEM_AAD_PREFIX}${id}`)
  } finally {
    encoded.fill(0)
  }
}

/**
 * 解密单条密码条目记录并校验条目 ID 关联上下文。
 * @param vaultKey 32 字节密码箱主密钥。
 * @param id 条目唯一标识。
 * @param encrypted 条目密文对象。
 * @returns 解密后的条目业务载荷。
 * @throws 当密文损坏或解析失败时抛出异常。
 */
export function decryptVaultItem(
  vaultKey: Buffer,
  id: string,
  encrypted: EncryptedBlob
): VaultItemPayload {
  const plainBuf = decryptAesGcm(vaultKey, encrypted, `${ITEM_AAD_PREFIX}${id}`)
  try {
    const parsed = JSON.parse(plainBuf.toString('utf8')) as Partial<VaultItemPayload>
    const rawConn =
      parsed.connection &&
      typeof parsed.connection === 'object' &&
      !Array.isArray(parsed.connection)
        ? parsed.connection
        : undefined
    return {
      title: typeof parsed.title === 'string' ? parsed.title : '',
      username: typeof parsed.username === 'string' ? parsed.username : '',
      password: typeof parsed.password === 'string' ? parsed.password : '',
      url: typeof parsed.url === 'string' ? parsed.url : '',
      category: parsed.category ?? 'login',
      tags: Array.isArray(parsed.tags)
        ? parsed.tags.filter((item): item is string => typeof item === 'string')
        : [],
      notes: typeof parsed.notes === 'string' ? parsed.notes : '',
      totpSecret: typeof parsed.totpSecret === 'string' ? parsed.totpSecret : '',
      favorite: parsed.favorite === true,
      ...(parsed.category === 'database' && parsed.pinned === true ? { pinned: true } : {}),
      ...(rawConn
        ? {
            connection: {
              engine: typeof rawConn.engine === 'string' ? rawConn.engine : 'other',
              host: typeof rawConn.host === 'string' ? rawConn.host : '',
              port: typeof rawConn.port === 'string' ? rawConn.port : '',
              database: typeof rawConn.database === 'string' ? rawConn.database : '',
              environment: typeof rawConn.environment === 'string' ? rawConn.environment : '',
              tls: rawConn.tls === true,
              extraParams: typeof rawConn.extraParams === 'string' ? rawConn.extraParams : ''
            }
          }
        : {})
    }
  } catch {
    throw new PasswordVaultError('密码条目数据已损坏', 'CORRUPTED_ITEM')
  } finally {
    plainBuf.fill(0)
  }
}

/**
 * 使用密码学安全随机数生成强密码，并保证每个已选字符集至少出现一次。
 * @param options 随机密码长度与字符集选项。
 * @returns 生成的随机密码字符串。
 * @throws 当长度越界或未启用任何字符集时抛出异常。
 */
export function generateRandomPassword(options: PasswordGeneratorOptions): string {
  const length = Number(options.length)
  if (!Number.isSafeInteger(length) || length < 8 || length > 64) {
    throw new PasswordVaultError('密码长度需在 8 到 64 位之间')
  }

  const filterCharset = (chars: string): string =>
    options.excludeAmbiguous ? chars.replace(AMBIGUOUS_CHAR_PATTERN, '') : chars

  const groups: string[] = []
  if (options.uppercase) groups.push(filterCharset(UPPERCASE_CHARS))
  if (options.lowercase) groups.push(filterCharset(LOWERCASE_CHARS))
  if (options.numbers) groups.push(filterCharset(NUMBER_CHARS))
  if (options.symbols) groups.push(filterCharset(SYMBOL_CHARS))

  const activeGroups = groups.filter((group) => group.length > 0)
  if (activeGroups.length === 0) {
    throw new PasswordVaultError('请至少选择一种字符类型')
  }

  // 先从每个启用的字符组随机选取一个字符，保证复杂度要求。
  const chars: string[] = activeGroups.map((group) => group[crypto.randomInt(group.length)])
  const combinedPool = activeGroups.join('')
  while (chars.length < length) {
    chars.push(combinedPool[crypto.randomInt(combinedPool.length)])
  }

  // 使用 Fisher-Yates 洗牌打乱必需字符与填充字符的位置。
  for (let i = chars.length - 1; i > 0; i--) {
    const swapIndex = crypto.randomInt(i + 1)
    const temp = chars[i]
    chars[i] = chars[swapIndex]
    chars[swapIndex] = temp
  }

  return chars.join('')
}

/**
 * 评估主密码或条目密码的基础强度等级。
 * @param password 待评估的密码文本。
 * @returns 0-4 级强度分值与中文描述。
 */
export function evaluatePasswordStrength(password: string): PasswordStrengthResult {
  if (!password) {
    return { score: 0, label: '极弱' }
  }

  let variety = 0
  if (/[a-z]/.test(password)) variety++
  if (/[A-Z]/.test(password)) variety++
  if (/\d/.test(password)) variety++
  if (/[^a-zA-Z0-9]/.test(password)) variety++

  let points = 0
  if (password.length >= 6) points++
  if (password.length >= 10) points++
  if (password.length >= 14) points++
  if (variety >= 2) points++
  if (variety >= 3) points++
  if (variety >= 4 && password.length >= 12) points++

  if (password.length < 6 || points <= 1) return { score: 0, label: '极弱' }
  if (points === 2) return { score: 1, label: '较弱' }
  if (points === 3) return { score: 2, label: '一般' }
  if (points === 4 || points === 5) return { score: 3, label: '较强' }
  return { score: 4, label: '强' }
}

/**
 * 将 Base32 编码的双重验证密钥解码为字节缓冲区。
 * @param secret Base32 密钥字符串（允许包含空格、连字符和尾随等号）。
 * @returns 解码后的字节缓冲区；格式非法或为空时返回 null。
 */
function decodeBase32(secret: string): Buffer | null {
  const normalized = secret
    .replace(/[\s-]+/g, '')
    .replace(/=+$/g, '')
    .toUpperCase()
  if (!normalized) {
    return null
  }

  let bits = 0
  let value = 0
  const bytes: number[] = []

  for (const ch of normalized) {
    const index = BASE32_ALPHABET.indexOf(ch)
    if (index === -1) {
      return null
    }
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }

  return bytes.length > 0 ? Buffer.from(bytes) : null
}

/**
 * 按 RFC 6238 (SHA-1, 30 秒步长, 6 位数字) 生成 TOTP 一次性验证码。
 * @param base32Secret Base32 格式的 TOTP 密钥。
 * @param timestampMs 可选时间戳（毫秒），默认取当前时间。
 * @returns 包含 6 位验证码和剩余有效秒数的对象；密钥无效或为空时返回 null。
 */
export function generateTotpCode(
  base32Secret: string,
  timestampMs: number = Date.now()
): TotpResult | null {
  if (typeof base32Secret !== 'string' || !base32Secret.trim()) {
    return null
  }

  const key = decodeBase32(base32Secret)
  if (!key) {
    return null
  }

  try {
    const epochSeconds = Math.floor(timestampMs / 1000)
    const counter = Math.floor(epochSeconds / TOTP_PERIOD_SECONDS)
    const counterBuffer = Buffer.alloc(8)
    counterBuffer.writeBigUInt64BE(BigInt(counter))

    const hmac = crypto.createHmac('sha1', key).update(counterBuffer).digest()
    const offset = hmac[hmac.length - 1] & 0x0f
    const binaryCode =
      ((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)

    const code = String(binaryCode % 1_000_000).padStart(6, '0')
    const remainingSeconds = TOTP_PERIOD_SECONDS - (epochSeconds % TOTP_PERIOD_SECONDS)

    return {
      code,
      remainingSeconds,
      period: TOTP_PERIOD_SECONDS
    }
  } finally {
    key.fill(0)
  }
}

/**
 * 计算文本的 UTF-8 SHA-256 十六进制摘要。
 * @param text 原始字符串。
 * @returns 64 位小写十六进制摘要。
 */
export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}
