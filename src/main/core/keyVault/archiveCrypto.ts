import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { combineShamir, splitShamir } from './shamir'
import {
  KeyVaultError,
  type ArchiveScryptParams,
  type EncryptedBlob,
  type KeyVaultArchiveFile,
  type KeyVaultArchivePayload,
  type VaultUnlockMode
} from './types'

export const ARCHIVE_FORMAT = 'cai-key-vault-archive'
export const ARCHIVE_VERSION = 2 as const
export const ARCHIVE_KEY_CHECK_PLAINTEXT = 'cai-key-vault:key-check:v1'
export const KEYFILE_FORMAT = 'cai-key-vault-keyfile'
export const KEYFILE_2FA_INFO = 'cai-key-vault:kek-2fa:v2'
export const MIN_ARCHIVE_PASSWORD_LENGTH = 12
export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024
export const MAX_KEYFILE_BYTES = 1024 * 1024

export const DEFAULT_ARCHIVE_SCRYPT_PARAMS: Omit<ArchiveScryptParams, 'algorithm' | 'salt'> = {
  N: 131072,
  r: 8,
  p: 1,
  keyLen: 32,
  maxmem: 256 * 1024 * 1024
}

/**
 * 参与 v2 文件头完整性摘要计算的核心头字段集合。
 */
export type KeyVaultArchiveHeaderFields = Pick<
  KeyVaultArchiveFile,
  'format' | 'version' | 'vaultId' | 'vaultName' | 'unlockMode' | 'cipher' | 'hasKeyfile' | 'kdf'
>

/**
 * 校验 scrypt 数值参数是否在安全允许边界内（防止 DoS 或降级参数）。
 * @param params scrypt 数值参数对象。
 * @returns 无返回值。
 * @throws 当参数非整数、N 非 2 的幂、内存越界或参数组合不安全时抛错。
 */
function validateScryptBounds(params: {
  N?: unknown
  r?: unknown
  p?: unknown
  keyLen?: unknown
  maxmem?: unknown
}): void {
  const { N, r, p, keyLen, maxmem } = params
  if (
    typeof N !== 'number' ||
    !Number.isSafeInteger(N) ||
    N < 1024 ||
    N > 1048576 ||
    (N & (N - 1)) !== 0 ||
    typeof r !== 'number' ||
    !Number.isSafeInteger(r) ||
    r < 1 ||
    r > 16 ||
    typeof p !== 'number' ||
    !Number.isSafeInteger(p) ||
    p < 1 ||
    p > 8 ||
    keyLen !== 32 ||
    typeof maxmem !== 'number' ||
    !Number.isSafeInteger(maxmem) ||
    maxmem <= 0 ||
    maxmem > 512 * 1024 * 1024 ||
    128 * N * r > maxmem
  ) {
    throw new KeyVaultError('保险箱 scrypt KDF 参数无效或超出安全范围', 'CORRUPTED_VAULT')
  }
}

/**
 * 校验并规范化归档文件头中的完整 scrypt KDF 参数结构。
 * @param kdf 待校验的 KDF 对象。
 * @returns 校验通过的 ArchiveScryptParams 对象。
 * @throws 当算法不为 scrypt、参数越界或盐值不足 8 字节时抛错。
 */
export function validateScryptParams(kdf: unknown): ArchiveScryptParams {
  if (!kdf || typeof kdf !== 'object') {
    throw new KeyVaultError('保险箱缺少 KDF 配置', 'CORRUPTED_VAULT')
  }
  const candidate = kdf as Partial<ArchiveScryptParams>
  if (candidate.algorithm !== 'scrypt') {
    throw new KeyVaultError('不支持的 KDF 算法', 'CORRUPTED_VAULT')
  }

  // 校验数值参数边界，拦截超大 N/r/maxmem 导致的拒绝服务或弱参数降级。
  validateScryptBounds(candidate)

  if (typeof candidate.salt !== 'string' || !candidate.salt.trim()) {
    throw new KeyVaultError('保险箱 KDF salt 缺失', 'CORRUPTED_VAULT')
  }
  const saltBuf = Buffer.from(candidate.salt, 'base64')
  if (saltBuf.length < 8) {
    throw new KeyVaultError('保险箱 KDF salt 无效或长度不足 8 字节', 'CORRUPTED_VAULT')
  }

  return {
    algorithm: 'scrypt',
    N: candidate.N as number,
    r: candidate.r as number,
    p: candidate.p as number,
    keyLen: candidate.keyLen as number,
    maxmem: candidate.maxmem as number,
    salt: candidate.salt
  }
}

/**
 * 计算 .kvault 文件头的规范化 SHA-256 十六进制摘要，用于将文件头字段绑定到 v2 AES-GCM AAD。
 * @param archive 包含关键头字段的归档对象或头元信息。
 * @returns 64 位小写十六进制 SHA-256 摘要。
 */
export function computeArchiveHeaderDigest(archive: KeyVaultArchiveHeaderFields): string {
  const canonical = {
    format: archive.format,
    version: archive.version,
    vaultId: archive.vaultId,
    vaultName: archive.vaultName,
    unlockMode: archive.unlockMode,
    cipher: archive.cipher,
    hasKeyfile: archive.hasKeyfile === true,
    kdf: archive.kdf
      ? {
          algorithm: archive.kdf.algorithm,
          N: archive.kdf.N,
          r: archive.kdf.r,
          p: archive.kdf.p,
          keyLen: archive.kdf.keyLen,
          maxmem: archive.kdf.maxmem,
          salt: archive.kdf.salt
        }
      : null
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

/**
 * 构造主密码槽位绑定 AAD（v2 绑定完整文件头摘要，v1 保留向后兼容格式）。
 * @param archive 归档文件头字段。
 * @param precomputedDigest 可选已计算的文件头摘要。
 * @returns AAD 字符串。
 */
function getPasswordSlotAad(
  archive: KeyVaultArchiveHeaderFields,
  precomputedDigest?: string
): string {
  if (archive.version === 2) {
    const headerDigest = precomputedDigest ?? computeArchiveHeaderDigest(archive)
    return `cai-key-vault:slot:password:v2:${archive.vaultId}:${headerDigest}`
  }
  return `cai-key-vault:slot:password:v1:${archive.vaultId}`
}

/**
 * 构造密钥校验密文绑定 AAD（v2 绑定完整文件头摘要，v1 保留向后兼容格式）。
 * @param archive 归档文件头字段。
 * @param precomputedDigest 可选已计算的文件头摘要。
 * @returns AAD 字符串。
 */
function getKeyCheckAad(archive: KeyVaultArchiveHeaderFields, precomputedDigest?: string): string {
  if (archive.version === 2) {
    const headerDigest = precomputedDigest ?? computeArchiveHeaderDigest(archive)
    return `cai-key-vault:key-check:v2:${archive.vaultId}:${headerDigest}`
  }
  return `cai-key-vault:key-check:v1:${archive.vaultId}`
}

/**
 * 构造保险箱加密载荷绑定 AAD（v2 绑定完整文件头摘要，v1 保留向后兼容格式）。
 * @param vaultId 保险箱唯一 ID。
 * @param unlockMode 解锁模式。
 * @param archiveHeader 可选归档文件头（传入 v2 文件头时启用 v2 AAD 绑定）。
 * @returns AAD 字符串。
 */
function getPayloadAad(
  vaultId: string,
  unlockMode: VaultUnlockMode,
  archiveHeader?: KeyVaultArchiveHeaderFields
): string {
  if (archiveHeader?.version === 2) {
    const headerDigest = computeArchiveHeaderDigest(archiveHeader)
    return `cai-key-vault:payload:v2:${vaultId}:${unlockMode}:${headerDigest}`
  }
  return `cai-key-vault:payload:v1:${vaultId}:${unlockMode}`
}

/**
 * 使用常数时间比较校验解密后的 keyCheck 哨兵缓冲区，并在结束后清零。
 * @param checkBuf 解密得到的哨兵明文缓冲区。
 * @returns 校验通过时返回 true。
 */
function verifyAndZeroKeyCheckBuffer(checkBuf: Buffer): boolean {
  const expectedBuf = Buffer.from(ARCHIVE_KEY_CHECK_PLAINTEXT, 'utf8')
  try {
    if (checkBuf.length !== expectedBuf.length) {
      return false
    }
    return crypto.timingSafeEqual(checkBuf, expectedBuf)
  } finally {
    checkBuf.fill(0)
  }
}

/**
 * 在指定路径生成一个高熵 256 位 Keyfile（.kvkey）密钥文件，使用独占临时文件 + fsync + 原子替换写入。
 * @param targetPath 目标文件路径（若未以 .kvkey 结尾则自动补全）。
 * @returns 规范化后的绝对文件路径。
 * @throws 当路径为空或文件写入失败时抛错。
 */
export function generateKeyfileFile(targetPath: string): string {
  const trimmed = typeof targetPath === 'string' ? targetPath.trim() : ''
  if (!trimmed) {
    throw new KeyVaultError('请提供 Keyfile 保存路径', 'INVALID_KEYFILE')
  }
  const withExt = trimmed.toLowerCase().endsWith('.kvkey') ? trimmed : `${trimmed}.kvkey`
  const resolved = path.resolve(withExt)
  const dir = path.dirname(resolved)
  fs.mkdirSync(dir, { recursive: true })

  const randomKey = crypto.randomBytes(32)
  const payloadObj = {
    format: KEYFILE_FORMAT,
    version: 1,
    key: randomKey.toString('base64')
  }
  const contentBuf = Buffer.from(`${JSON.stringify(payloadObj, null, 2)}\n`, 'utf8')
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.tmp-${crypto.randomUUID()}`)
  let fd: number | null = null

  try {
    // 使用 wx 与 0o600 权限创建独占临时文件并持久化刷盘后再原子替换。
    fd = fs.openSync(tmpPath, 'wx', 0o600)
    let offset = 0
    while (offset < contentBuf.length) {
      offset += fs.writeSync(fd, contentBuf, offset, contentBuf.length - offset)
    }
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(tmpPath, resolved)
    return resolved
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // 忽略关闭文件描述符失败。
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath)
      }
    } catch {
      // 忽略清理临时文件失败。
    }
    throw new KeyVaultError(
      `生成 Keyfile 密钥文件失败: ${error instanceof Error ? error.message : String(error)}`,
      'INVALID_KEYFILE'
    )
  } finally {
    randomKey.fill(0)
    contentBuf.fill(0)
  }
}

/**
 * 读取 Keyfile 原文字节并计算 32 字节 SHA-256 摘要，随后立即清零原始文件缓冲区。
 * @param keyfilePath Keyfile 文件路径。
 * @returns 32 字节 SHA-256 摘要缓冲区。
 * @throws 当文件不存在、非常规文件、空文件或超过 1 MiB 上限时抛错。
 */
export function readKeyfileDigest(keyfilePath: string): Buffer {
  const trimmed = typeof keyfilePath === 'string' ? keyfilePath.trim() : ''
  if (!trimmed) {
    throw new KeyVaultError('请选择有效的 .kvkey 密钥文件', 'INVALID_KEYFILE')
  }
  const resolved = path.resolve(trimmed)
  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved)
  } catch {
    throw new KeyVaultError(`找不到 Keyfile 密钥文件: ${resolved}`, 'INVALID_KEYFILE')
  }

  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_KEYFILE_BYTES) {
    throw new KeyVaultError('Keyfile 密钥文件无效、为空或超过 1 MiB 限制', 'INVALID_KEYFILE')
  }

  const rawBuf = fs.readFileSync(resolved)
  try {
    if (rawBuf.length <= 0 || rawBuf.length > MAX_KEYFILE_BYTES) {
      throw new KeyVaultError('Keyfile 密钥文件无效、为空或超过 1 MiB 限制', 'INVALID_KEYFILE')
    }
    return crypto.createHash('sha256').update(rawBuf).digest()
  } finally {
    rawBuf.fill(0)
  }
}

/**
 * 使用 HKDF-SHA256 将主密码派生的 KEK 与 Keyfile 摘要混合为双因素最终 KEK。
 * @param passwordKek 32 字节 scrypt 主密码派生密钥。
 * @param keyfileDigest 32 字节 Keyfile SHA-256 摘要。
 * @returns 32 字节双因素融合 KEK 缓冲区。
 * @throws 当输入缓冲区长度不是 32 字节时抛错。
 */
export function combinePasswordAndKeyfileKek(passwordKek: Buffer, keyfileDigest: Buffer): Buffer {
  if (!Buffer.isBuffer(passwordKek) || passwordKek.length !== 32) {
    throw new KeyVaultError('主密码派生 KEK 长度无效', 'INVALID_KEY_DERIVATION')
  }
  if (!Buffer.isBuffer(keyfileDigest) || keyfileDigest.length !== 32) {
    throw new KeyVaultError('Keyfile 摘要长度无效', 'INVALID_KEYFILE')
  }

  const derived = crypto.hkdfSync(
    'sha256',
    passwordKek,
    keyfileDigest,
    Buffer.from(KEYFILE_2FA_INFO, 'utf8'),
    32
  )
  return Buffer.from(derived)
}

/**
 * 使用 AES-256-GCM 加密任意缓冲区并绑定 AAD。
 * @param key 32 字节 AES-256 密钥。
 * @param plaintext 待加密明文缓冲区。
 * @param aad 关联认证数据。
 * @returns AES-256-GCM 密文载荷对象。
 * @throws 当密钥长度不是 32 字节时抛错。
 */
export function encryptBlob(key: Buffer, plaintext: Buffer, aad: string): EncryptedBlob {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new KeyVaultError('保险箱加密密钥格式无效', 'INVALID_AES_KEY')
  }

  // 每次加密必须生成独立 12 字节随机 IV。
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
 * 使用 AES-256-GCM 解密密文载荷并校验 AAD 与认证标签。
 * @param key 32 字节 AES-256 密钥。
 * @param blob 密文载荷对象。
 * @param aad 必须与加密时一致的关联认证数据。
 * @returns 解密后的明文缓冲区。
 * @throws 当格式非法或认证标签校验失败时抛错。
 */
export function decryptBlob(key: Buffer, blob: EncryptedBlob, aad: string): Buffer {
  if (
    !Buffer.isBuffer(key) ||
    key.length !== 32 ||
    !blob ||
    typeof blob.iv !== 'string' ||
    typeof blob.authTag !== 'string' ||
    typeof blob.ciphertext !== 'string'
  ) {
    throw new KeyVaultError('保险箱密文数据格式无效', 'INVALID_ENCRYPTED_BLOB')
  }

  try {
    const iv = Buffer.from(blob.iv, 'base64')
    const authTag = Buffer.from(blob.authTag, 'base64')
    const ciphertext = Buffer.from(blob.ciphertext, 'base64')
    if (iv.length !== 12 || authTag.length !== 16) {
      throw new KeyVaultError('密文 IV 或认证标签长度无效', 'INVALID_ENCRYPTED_BLOB')
    }

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(Buffer.from(aad, 'utf8'))
    decipher.setAuthTag(authTag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch (error) {
    if (error instanceof KeyVaultError) {
      throw error
    }
    throw new KeyVaultError('解密失败，凭据错误或文件已被篡改', 'DECRYPT_FAILED')
  }
}

/**
 * 使用 scrypt 从主密码派生 256 位密钥加密密钥（KEK）。
 * @param password 主密码文本。
 * @param salt 盐值缓冲区（至少 8 字节）。
 * @param scryptParams scrypt 派生参数。
 * @returns 32 字节派生 KEK 缓冲区。
 * @throws 当密码、盐值或参数越界时抛错。
 */
export async function deriveArchiveKey(
  password: string,
  salt: Buffer,
  scryptParams: Omit<ArchiveScryptParams, 'algorithm' | 'salt'> = DEFAULT_ARCHIVE_SCRYPT_PARAMS
): Promise<Buffer> {
  if (!password || !Buffer.isBuffer(salt) || salt.length < 8) {
    throw new KeyVaultError('主密码或盐值无效', 'INVALID_KEY_DERIVATION')
  }
  validateScryptBounds(scryptParams)

  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      scryptParams.keyLen,
      {
        N: scryptParams.N,
        r: scryptParams.r,
        p: scryptParams.p,
        maxmem: scryptParams.maxmem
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
 * 加密保险箱业务台账载荷（当提供 v2 文件头时绑定完整头摘要 AAD）。
 * @param vaultKey 32 字节保险箱主密钥（DEK）。
 * @param vaultId 保险箱唯一 ID。
 * @param unlockMode 当前解锁模式。
 * @param payload 业务台账明文对象。
 * @param archiveHeader 可选归档文件头字段，用于在 v2 归档写盘时绑定文件头摘要。
 * @returns 加密后的 payload 密文结构。
 */
export function encryptArchivePayload(
  vaultKey: Buffer,
  vaultId: string,
  unlockMode: VaultUnlockMode,
  payload: KeyVaultArchivePayload,
  archiveHeader?: KeyVaultArchiveHeaderFields
): EncryptedBlob {
  const plainBuf = Buffer.from(JSON.stringify(payload), 'utf8')
  try {
    return encryptBlob(vaultKey, plainBuf, getPayloadAad(vaultId, unlockMode, archiveHeader))
  } finally {
    plainBuf.fill(0)
  }
}

/**
 * 解密保险箱业务台账载荷（兼容 v1 与 v2 文件头 AAD）。
 * @param vaultKey 32 字节保险箱主密钥（DEK）。
 * @param archive 已解析的保险箱文件对象。
 * @returns 解密后的保险箱载荷对象。
 * @throws 当密文损坏或 JSON 结构异常时抛错。
 */
export function decryptArchivePayload(
  vaultKey: Buffer,
  archive: KeyVaultArchiveFile
): KeyVaultArchivePayload {
  const plainBuf = decryptBlob(
    vaultKey,
    archive.payload,
    getPayloadAad(archive.vaultId, archive.unlockMode, archive)
  )
  try {
    const parsed = JSON.parse(plainBuf.toString('utf8')) as Partial<KeyVaultArchivePayload>
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.records) || !parsed.settings) {
      throw new KeyVaultError('保险箱载荷结构损坏', 'CORRUPTED_VAULT')
    }
    return {
      version: 1,
      settings: parsed.settings,
      records: parsed.records,
      ...(Array.isArray(parsed.auditLog) ? { auditLog: parsed.auditLog } : {})
    }
  } catch (error) {
    if (error instanceof KeyVaultError) throw error
    throw new KeyVaultError('保险箱载荷解析失败', 'CORRUPTED_VAULT')
  } finally {
    plainBuf.fill(0)
  }
}

/**
 * 验证离线主密码长度是否符合强制强度策略（至少 12 个字符）。
 * @param password 待校验的主密码。
 * @returns 合法主密码原文。
 * @throws 当主密码为空、过短或超长时抛错。
 */
export function validateArchivePassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < MIN_ARCHIVE_PASSWORD_LENGTH) {
    throw new KeyVaultError(
      `离线保险箱主密码至少需要 ${MIN_ARCHIVE_PASSWORD_LENGTH} 个字符`,
      'WEAK_PASSWORD'
    )
  }
  if (password.length > 256) {
    throw new KeyVaultError('主密码长度不能超过 256 个字符', 'INVALID_PASSWORD')
  }
  return password
}

/**
 * 根据密码和可选 Keyfile 派生用于保护 DEK 的最终 KEK（调用方负责清零返回的缓冲区）。
 * @param password 主密码文本。
 * @param salt 盐值缓冲区。
 * @param scryptSpec scrypt 派生参数。
 * @param keyfilePath 可选 Keyfile 文件路径。
 * @returns 32 字节最终 KEK 缓冲区。
 * @throws 当 Keyfile 读取失败或派生失败时抛错。
 */
async function deriveEffectivePasswordKek(
  password: string,
  salt: Buffer,
  scryptSpec: Omit<ArchiveScryptParams, 'algorithm' | 'salt'>,
  keyfilePath?: string
): Promise<Buffer> {
  const trimmedKeyfile = typeof keyfilePath === 'string' ? keyfilePath.trim() : ''
  const passwordKek = await deriveArchiveKey(password, salt, scryptSpec)
  if (!trimmedKeyfile) {
    return passwordKek
  }

  let keyfileDigest: Buffer | null = null
  try {
    keyfileDigest = readKeyfileDigest(trimmedKeyfile)
    return combinePasswordAndKeyfileKek(passwordKek, keyfileDigest)
  } finally {
    passwordKek.fill(0)
    keyfileDigest?.fill(0)
  }
}

/**
 * 构建新的 v2 加密离线保险箱归档对象。
 * 注意：shamir-2of3 模式下生成的 3 份共管分片仅随本次返回值给出一次，绝不写入磁盘文件。
 * @param options 创建选项（名称、解锁模式、可选 Keyfile 路径、初始载荷及可选测试用 scrypt 参数）。
 * @returns 归档文件对象、驻留内存的主密钥与可选的 3 份 2-of-3 共管分片。
 * @throws 当参数无效、Keyfile 非法或密码强度不足时抛错。
 */
export async function createArchiveFile(options: {
  vaultName: string
  unlockMode: VaultUnlockMode
  masterPassword?: string
  keyfilePath?: string
  payload: KeyVaultArchivePayload
  nowMs?: number
  scryptParams?: Omit<ArchiveScryptParams, 'algorithm' | 'salt'>
}): Promise<{
  archive: KeyVaultArchiveFile
  vaultKey: Buffer
  custodianShares?: string[]
}> {
  const vaultName = typeof options.vaultName === 'string' ? options.vaultName.trim() : ''
  if (!vaultName || vaultName.length > 80) {
    throw new KeyVaultError('保险箱名称需为 1 到 80 个字符', 'INVALID_VAULT_NAME')
  }

  const nowMs = options.nowMs ?? Date.now()
  const vaultId = crypto.randomUUID()
  const vaultKey = crypto.randomBytes(32)
  let keptInMemory = false

  try {
    if (options.unlockMode === 'password') {
      const password = validateArchivePassword(options.masterPassword)
      const scryptSpec = options.scryptParams ?? DEFAULT_ARCHIVE_SCRYPT_PARAMS
      validateScryptBounds(scryptSpec)
      const salt = crypto.randomBytes(16)
      const normalizedKeyfile =
        typeof options.keyfilePath === 'string' ? options.keyfilePath.trim() : ''
      const hasKeyfile = normalizedKeyfile.length > 0

      // 先构建完整的 v2 文件头元信息，再计算摘要并绑定到所有槽位 AAD。
      const headerMeta: KeyVaultArchiveHeaderFields = {
        format: ARCHIVE_FORMAT,
        version: ARCHIVE_VERSION,
        vaultId,
        vaultName,
        unlockMode: 'password',
        cipher: 'aes-256-gcm',
        hasKeyfile,
        kdf: {
          algorithm: 'scrypt',
          N: scryptSpec.N,
          r: scryptSpec.r,
          p: scryptSpec.p,
          keyLen: scryptSpec.keyLen,
          maxmem: scryptSpec.maxmem,
          salt: salt.toString('base64')
        }
      }
      const headerDigest = computeArchiveHeaderDigest(headerMeta)
      const kek = await deriveEffectivePasswordKek(
        password,
        salt,
        scryptSpec,
        hasKeyfile ? normalizedKeyfile : undefined
      )

      try {
        const passwordSlot = encryptBlob(
          kek,
          vaultKey,
          getPasswordSlotAad(headerMeta, headerDigest)
        )
        const keyCheck = encryptBlob(
          vaultKey,
          Buffer.from(ARCHIVE_KEY_CHECK_PLAINTEXT, 'utf8'),
          getKeyCheckAad(headerMeta, headerDigest)
        )
        const encryptedPayload = encryptArchivePayload(
          vaultKey,
          vaultId,
          'password',
          options.payload,
          headerMeta
        )

        const archive: KeyVaultArchiveFile = {
          ...headerMeta,
          createdAt: nowMs,
          updatedAt: nowMs,
          passwordSlot,
          keyCheck,
          payload: encryptedPayload
        }
        keptInMemory = true
        return { archive, vaultKey }
      } finally {
        kek.fill(0)
      }
    }

    if (options.unlockMode === 'shamir-2of3') {
      const headerMeta: KeyVaultArchiveHeaderFields = {
        format: ARCHIVE_FORMAT,
        version: ARCHIVE_VERSION,
        vaultId,
        vaultName,
        unlockMode: 'shamir-2of3',
        cipher: 'aes-256-gcm',
        hasKeyfile: false
      }
      const headerDigest = computeArchiveHeaderDigest(headerMeta)
      const keyCheck = encryptBlob(
        vaultKey,
        Buffer.from(ARCHIVE_KEY_CHECK_PLAINTEXT, 'utf8'),
        getKeyCheckAad(headerMeta, headerDigest)
      )
      const encryptedPayload = encryptArchivePayload(
        vaultKey,
        vaultId,
        'shamir-2of3',
        options.payload,
        headerMeta
      )
      const custodianShares = splitShamir(vaultKey, 3, 2)
      const archive: KeyVaultArchiveFile = {
        ...headerMeta,
        createdAt: nowMs,
        updatedAt: nowMs,
        keyCheck,
        payload: encryptedPayload
      }
      keptInMemory = true
      return { archive, vaultKey, custodianShares }
    }

    throw new KeyVaultError('不支持的解锁模式', 'INVALID_UNLOCK_MODE')
  } finally {
    if (!keptInMemory) {
      vaultKey.fill(0)
    }
  }
}

/**
 * 解析并校验磁盘上的 .kvault 文件头部结构（兼容 v1 与 v2，不解密 payload）。
 * @param rawText 文件 UTF-8 文本内容。
 * @returns 校验通过的 KeyVaultArchiveFile 对象。
 * @throws 当 JSON 无效、格式不符、KDF 越界或缺少必要密文字段时抛错。
 */
export function parseArchiveHeader(rawText: string): KeyVaultArchiveFile {
  let parsed: Partial<KeyVaultArchiveFile>
  try {
    parsed = JSON.parse(rawText) as Partial<KeyVaultArchiveFile>
  } catch {
    throw new KeyVaultError('保险箱文件不是合法的 JSON 格式', 'CORRUPTED_VAULT')
  }

  if (
    !parsed ||
    parsed.format !== ARCHIVE_FORMAT ||
    (parsed.version !== 1 && parsed.version !== 2) ||
    parsed.cipher !== 'aes-256-gcm' ||
    typeof parsed.vaultId !== 'string' ||
    !parsed.vaultId ||
    typeof parsed.vaultName !== 'string' ||
    !parsed.vaultName ||
    !parsed.keyCheck ||
    !parsed.payload
  ) {
    throw new KeyVaultError('不支持或已损坏的 .kvault 保险箱文件', 'CORRUPTED_VAULT')
  }

  if (parsed.unlockMode === 'password') {
    if (!parsed.passwordSlot) {
      throw new KeyVaultError('密码解锁模式的保险箱缺少密钥槽', 'CORRUPTED_VAULT')
    }
    validateScryptParams(parsed.kdf)
  } else if (parsed.unlockMode !== 'shamir-2of3') {
    throw new KeyVaultError('保险箱文件解锁模式无效', 'CORRUPTED_VAULT')
  }

  return parsed as KeyVaultArchiveFile
}

/**
 * 使用主密码（及可选 Keyfile）解锁 .kvault 保险箱文件并返回主密钥及解密载荷（兼容 v1 与 v2）。
 * @param archive 已解析的保险箱文件对象。
 * @param password 用户输入的主密码。
 * @param keyfilePath 当保险箱启用 Keyfile 双因素保护时传入的 .kvkey 文件路径。
 * @returns 32 字节主密钥缓冲区与解密载荷。
 * @throws 当解锁模式不匹配、缺少或无效 Keyfile、主密码错误或密文损坏时抛错。
 */
export async function unlockArchiveWithPassword(
  archive: KeyVaultArchiveFile,
  password: string,
  keyfilePath?: string
): Promise<{ vaultKey: Buffer; payload: KeyVaultArchivePayload }> {
  if (archive.unlockMode !== 'password' || !archive.kdf || !archive.passwordSlot) {
    throw new KeyVaultError('该保险箱采用 2-of-3 共管解锁，请使用共管分片打开', 'WRONG_UNLOCK_MODE')
  }
  if (typeof password !== 'string' || !password) {
    throw new KeyVaultError('请输入主密码', 'INVALID_PASSWORD')
  }

  const validatedKdf = validateScryptParams(archive.kdf)
  const normalizedKeyfile = typeof keyfilePath === 'string' ? keyfilePath.trim() : ''
  if (archive.hasKeyfile === true && !normalizedKeyfile) {
    throw new KeyVaultError(
      '该保险箱已启用 Keyfile 双因素保护，请选择对应的 .kvkey 密钥文件',
      'KEYFILE_REQUIRED'
    )
  }

  const salt = Buffer.from(validatedKdf.salt, 'base64')
  const kek = await deriveEffectivePasswordKek(
    password,
    salt,
    validatedKdf,
    archive.hasKeyfile === true ? normalizedKeyfile : undefined
  )
  let vaultKey: Buffer
  try {
    vaultKey = decryptBlob(kek, archive.passwordSlot, getPasswordSlotAad(archive))
  } catch (error) {
    if (error instanceof KeyVaultError && error.code === 'DECRYPT_FAILED') {
      throw new KeyVaultError(
        archive.hasKeyfile ? '主密码或 Keyfile 密钥文件错误' : '主密码错误',
        'WRONG_PASSWORD'
      )
    }
    throw error
  } finally {
    kek.fill(0)
  }

  try {
    if (vaultKey.length !== 32) {
      throw new KeyVaultError('保险箱主密钥长度异常', 'CORRUPTED_VAULT')
    }
    const checkBuf = decryptBlob(vaultKey, archive.keyCheck, getKeyCheckAad(archive))
    if (!verifyAndZeroKeyCheckBuffer(checkBuf)) {
      throw new KeyVaultError(
        archive.hasKeyfile ? '主密码或 Keyfile 密钥文件错误' : '主密码错误',
        'WRONG_PASSWORD'
      )
    }

    const payload = decryptArchivePayload(vaultKey, archive)
    return { vaultKey, payload }
  } catch (error) {
    vaultKey.fill(0)
    if (error instanceof KeyVaultError && error.code === 'DECRYPT_FAILED') {
      throw new KeyVaultError('主密码错误或文件数据已损坏', 'WRONG_PASSWORD')
    }
    throw error
  }
}

/**
 * 使用至少 2 份共管 Shamir 分片解锁 2-of-3 模式的 .kvault 保险箱文件（兼容 v1 与 v2）。
 * @param archive 已解析的保险箱文件对象。
 * @param shares 共管持有人提供的 Shamir 分片数组。
 * @returns 32 字节主密钥缓冲区与解密载荷。
 * @throws 当解锁模式不匹配、分片不足或分片错误时抛错。
 */
export function unlockArchiveWithShares(
  archive: KeyVaultArchiveFile,
  shares: string[]
): { vaultKey: Buffer; payload: KeyVaultArchivePayload } {
  if (archive.unlockMode !== 'shamir-2of3') {
    throw new KeyVaultError('该保险箱采用主密码保护，请使用主密码解锁', 'WRONG_UNLOCK_MODE')
  }

  const vaultKey = combineShamir(shares)
  try {
    if (vaultKey.length !== 32) {
      throw new KeyVaultError('共管分片还原出的主密钥长度异常', 'WRONG_SHARES')
    }

    let checkPassed = false
    try {
      const checkBuf = decryptBlob(vaultKey, archive.keyCheck, getKeyCheckAad(archive))
      checkPassed = verifyAndZeroKeyCheckBuffer(checkBuf)
    } catch {
      throw new KeyVaultError('共管分片校验失败，请确认分片来自当前保险箱', 'WRONG_SHARES')
    }

    if (!checkPassed) {
      throw new KeyVaultError('共管分片校验失败', 'WRONG_SHARES')
    }

    const payload = decryptArchivePayload(vaultKey, archive)
    return { vaultKey, payload }
  } catch (error) {
    vaultKey.fill(0)
    throw error
  }
}

/**
 * 为已解锁保险箱执行完整 DEK 轮换并升级至 v2 归档格式（支持主密码、Keyfile 2FA 与 2-of-3 共管分片切换）。
 * @param options 重封装参数（原归档头、当前台账明文、目标解锁模式、新密码/可选 Keyfile 路径及可选 scrypt 参数）。
 * @returns 更新后的 v2 归档对象、全新生成的 32 字节主密钥（DEK）及可选 2-of-3 共管分片。
 * @throws 当解锁模式不支持、密码强度不足或 Keyfile 读取失败时抛错。
 */
export async function rekeyArchive(options: {
  archive: KeyVaultArchiveFile
  vaultKey?: Buffer
  payload: KeyVaultArchivePayload
  nextMode: VaultUnlockMode
  nextPassword?: string
  keyfilePath?: string
  nowMs?: number
  scryptParams?: Omit<ArchiveScryptParams, 'algorithm' | 'salt'>
}): Promise<{
  archive: KeyVaultArchiveFile
  nextVaultKey: Buffer
  custodianShares?: string[]
}> {
  const { archive, payload, nextMode, nextPassword } = options
  const nowMs = options.nowMs ?? Date.now()
  // 执行完整 DEK 轮换：生成全新 256 位主密钥并由调用方负责清零旧 vaultKey。
  const nextVaultKey = crypto.randomBytes(32)
  let keptInMemory = false

  try {
    if (nextMode === 'password') {
      const validated = validateArchivePassword(nextPassword)
      const scryptSpec = options.scryptParams ?? DEFAULT_ARCHIVE_SCRYPT_PARAMS
      validateScryptBounds(scryptSpec)
      const salt = crypto.randomBytes(16)
      const normalizedKeyfile =
        typeof options.keyfilePath === 'string' ? options.keyfilePath.trim() : ''
      const hasKeyfile = normalizedKeyfile.length > 0

      // 构造新 v2 文件头后再计算 headerDigest，确保 passwordSlot / keyCheck / payload 共用同一摘要。
      const headerMeta: KeyVaultArchiveHeaderFields = {
        format: ARCHIVE_FORMAT,
        version: ARCHIVE_VERSION,
        vaultId: archive.vaultId,
        vaultName: archive.vaultName,
        unlockMode: 'password',
        cipher: 'aes-256-gcm',
        hasKeyfile,
        kdf: {
          algorithm: 'scrypt',
          N: scryptSpec.N,
          r: scryptSpec.r,
          p: scryptSpec.p,
          keyLen: scryptSpec.keyLen,
          maxmem: scryptSpec.maxmem,
          salt: salt.toString('base64')
        }
      }
      const headerDigest = computeArchiveHeaderDigest(headerMeta)
      const kek = await deriveEffectivePasswordKek(
        validated,
        salt,
        scryptSpec,
        hasKeyfile ? normalizedKeyfile : undefined
      )

      try {
        const passwordSlot = encryptBlob(
          kek,
          nextVaultKey,
          getPasswordSlotAad(headerMeta, headerDigest)
        )
        const keyCheck = encryptBlob(
          nextVaultKey,
          Buffer.from(ARCHIVE_KEY_CHECK_PLAINTEXT, 'utf8'),
          getKeyCheckAad(headerMeta, headerDigest)
        )
        const encryptedPayload = encryptArchivePayload(
          nextVaultKey,
          archive.vaultId,
          'password',
          payload,
          headerMeta
        )

        keptInMemory = true
        return {
          archive: {
            ...headerMeta,
            createdAt: archive.createdAt,
            updatedAt: nowMs,
            passwordSlot,
            keyCheck,
            payload: encryptedPayload
          },
          nextVaultKey
        }
      } finally {
        kek.fill(0)
      }
    }

    if (nextMode === 'shamir-2of3') {
      const headerMeta: KeyVaultArchiveHeaderFields = {
        format: ARCHIVE_FORMAT,
        version: ARCHIVE_VERSION,
        vaultId: archive.vaultId,
        vaultName: archive.vaultName,
        unlockMode: 'shamir-2of3',
        cipher: 'aes-256-gcm',
        hasKeyfile: false
      }
      const headerDigest = computeArchiveHeaderDigest(headerMeta)
      const keyCheck = encryptBlob(
        nextVaultKey,
        Buffer.from(ARCHIVE_KEY_CHECK_PLAINTEXT, 'utf8'),
        getKeyCheckAad(headerMeta, headerDigest)
      )
      const encryptedPayload = encryptArchivePayload(
        nextVaultKey,
        archive.vaultId,
        'shamir-2of3',
        payload,
        headerMeta
      )
      const custodianShares = splitShamir(nextVaultKey, 3, 2)

      keptInMemory = true
      return {
        archive: {
          ...headerMeta,
          createdAt: archive.createdAt,
          updatedAt: nowMs,
          keyCheck,
          payload: encryptedPayload
        },
        nextVaultKey,
        custodianShares
      }
    }

    throw new KeyVaultError('不支持的解锁模式', 'INVALID_UNLOCK_MODE')
  } finally {
    if (!keptInMemory) {
      nextVaultKey.fill(0)
    }
  }
}

/**
 * 读取并解析磁盘上的 .kvault 保险箱文件，同时返回原始文件字节的 SHA-256 哈希以供乐观并发校验。
 * @param filePath 保险箱文件路径。
 * @returns 已校验的 KeyVaultArchiveFile 对象与文件 SHA-256 十六进制摘要。
 * @throws 当文件不存在、非常规文件、体积超限或内容损坏时抛错。
 */
export function readArchiveFileWithHash(filePath: string): {
  archive: KeyVaultArchiveFile
  sha256: string
} {
  const resolved = path.resolve(filePath)
  let stat: fs.Stats
  try {
    stat = fs.statSync(resolved)
  } catch {
    throw new KeyVaultError(`找不到保险箱文件: ${resolved}`, 'FILE_NOT_FOUND')
  }

  if (!stat.isFile()) {
    throw new KeyVaultError('保险箱目标路径不是有效文件', 'CORRUPTED_VAULT')
  }
  if (stat.size > MAX_ARCHIVE_BYTES) {
    throw new KeyVaultError('保险箱文件体积超过 16 MiB 安全上限', 'CORRUPTED_VAULT')
  }

  const rawBuf = fs.readFileSync(resolved)
  if (rawBuf.length > MAX_ARCHIVE_BYTES) {
    throw new KeyVaultError('保险箱文件体积超过 16 MiB 安全上限', 'CORRUPTED_VAULT')
  }

  const sha256 = crypto.createHash('sha256').update(rawBuf).digest('hex')
  const archive = parseArchiveHeader(rawBuf.toString('utf8'))
  return { archive, sha256 }
}

/**
 * 读取并解析磁盘上的 .kvault 保险箱文件。
 * @param filePath 保险箱文件路径。
 * @returns 已校验的 KeyVaultArchiveFile 对象。
 * @throws 当文件不存在、无法读取或内容损坏时抛错。
 */
export function readArchiveFile(filePath: string): KeyVaultArchiveFile {
  return readArchiveFileWithHash(filePath).archive
}

/**
 * 以独占临时文件 + fsync 刷盘 + 原子替换的方式保存 .kvault 文件，并支持乐观并发哈希检测。
 * @param filePath 目标文件路径。
 * @param archive 归档文件对象。
 * @param options 可选乐观并发校验参数（传入上一次读取或写入的磁盘 SHA-256）。
 * @returns 新写入文件内容的 SHA-256 小写十六进制摘要。
 * @throws 当检测到外部进程修改、写入或替换失败时抛错，并在失败时清理临时文件。
 */
export function writeArchiveAtomically(
  filePath: string,
  archive: KeyVaultArchiveFile,
  options?: { expectedPreviousSha256?: string }
): string {
  const resolved = path.resolve(filePath)

  // 若调用方提供基线 SHA-256 且目标文件仍存在，先检测是否被外部进程篡改/覆盖。
  if (options?.expectedPreviousSha256 && fs.existsSync(resolved)) {
    const stat = fs.statSync(resolved)
    if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES) {
      throw new KeyVaultError(
        '保险箱文件已被外部进程修改，为防止数据覆盖已中止保存，请重新打开文件',
        'CONFLICT_EXTERNAL_MODIFICATION'
      )
    }
    const diskBuf = fs.readFileSync(resolved)
    const currentSha256 = crypto.createHash('sha256').update(diskBuf).digest('hex')
    if (currentSha256 !== options.expectedPreviousSha256) {
      throw new KeyVaultError(
        '保险箱文件已被外部进程修改，为防止数据覆盖已中止保存，请重新打开文件',
        'CONFLICT_EXTERNAL_MODIFICATION'
      )
    }
  }

  const dir = path.dirname(resolved)
  fs.mkdirSync(dir, { recursive: true })

  const tmpPath = path.join(dir, `.${path.basename(resolved)}.tmp-${crypto.randomUUID()}`)
  const serialized = `${JSON.stringify(archive, null, 2)}\n`
  const contentBuf = Buffer.from(serialized, 'utf8')
  const nextSha256 = crypto.createHash('sha256').update(contentBuf).digest('hex')
  let fd: number | null = null

  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600)
    let offset = 0
    while (offset < contentBuf.length) {
      offset += fs.writeSync(fd, contentBuf, offset, contentBuf.length - offset)
    }
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(tmpPath, resolved)
    return nextSha256
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // 忽略关闭文件句柄失败。
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath)
      }
    } catch {
      // 忽略清理临时文件失败，保留原始写入错误向上抛出。
    }
    throw new KeyVaultError(
      `保存保险箱文件失败: ${error instanceof Error ? error.message : String(error)}`,
      'WRITE_FAILED'
    )
  }
}

/**
 * 生成不依赖 CAI.Tools 宿主的纯 Node.js 零依赖应急解密脚本内容（同步支持 v1/v2、Keyfile 2FA 与额外分片校验）。
 * @returns 可直接保存为 decrypt-kvault.mjs 并用 node 运行的 ESM 脚本源码。
 */
export function buildStandaloneRecoveryScript(): string {
  return `#!/usr/bin/env node
/**
 * CAI.Tools 离线密钥保险箱 (.kvault) 零依赖应急解密脚本。
 * 用法：
 *   node decrypt-kvault.mjs <file.kvault> --password "<主密码>"
 *   node decrypt-kvault.mjs <file.kvault> --password "<主密码>" --keyfile ./vault.kvkey
 *   node decrypt-kvault.mjs <file.kvault> --shares "SHAMIR1:2-3:1:..." "SHAMIR1:2-3:2:..."
 *   node decrypt-kvault.mjs <file.kvault> --password "<主密码>" --out ./recovered.json
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

const ARCHIVE_FORMAT = '${ARCHIVE_FORMAT}'
const KEY_CHECK_PLAINTEXT = '${ARCHIVE_KEY_CHECK_PLAINTEXT}'
const KEYFILE_2FA_INFO = '${KEYFILE_2FA_INFO}'
const MAX_ARCHIVE_BYTES = ${MAX_ARCHIVE_BYTES}
const MAX_KEYFILE_BYTES = ${MAX_KEYFILE_BYTES}
const SHAMIR_SHARE_PATTERN = /^SHAMIR1:(\\d+)-(\\d+):(\\d+):([A-Za-z0-9+/=_-]+)$/

function gfMul(a, b) {
  let left = a & 0xff
  let right = b & 0xff
  let result = 0
  for (let bit = 0; bit < 8; bit++) {
    const mask = -(right & 1)
    result ^= left & mask
    const carry = -((left & 0x80) >> 7)
    left = ((left << 1) ^ (0x1b & carry)) & 0xff
    right >>= 1
  }
  return result & 0xff
}

function gfInv(a) {
  const value = a & 0xff
  if (value === 0) throw new Error('GF(2^8) 有限域中 0 不存在乘法逆元')
  let result = 1
  let base = value
  let exp = 254
  while (exp > 0) {
    if ((exp & 1) !== 0) result = gfMul(result, base)
    base = gfMul(base, base)
    exp >>= 1
  }
  return result
}

function combineShamirShares(shares) {
  if (!Array.isArray(shares) || shares.length === 0) {
    throw new Error('请提供至少一组 Shamir 分片')
  }
  const parsed = shares.map((raw) => {
    const match = SHAMIR_SHARE_PATTERN.exec(String(raw).trim())
    if (!match) throw new Error('Shamir 分片格式无效')
    const threshold = Number.parseInt(match[1], 10)
    const total = Number.parseInt(match[2], 10)
    const index = Number.parseInt(match[3], 10)
    const data = Buffer.from(match[4].replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    if (
      !Number.isSafeInteger(threshold) ||
      !Number.isSafeInteger(total) ||
      !Number.isSafeInteger(index) ||
      threshold < 2 ||
      total < threshold ||
      total > 255 ||
      index < 1 ||
      index > total ||
      data.length === 0
    ) {
      throw new Error('Shamir 分片参数无效')
    }
    return { threshold, total, index, data }
  })
  try {
    const { threshold, total } = parsed[0]
    const len = parsed[0].data.length
    const seen = new Set()
    for (const item of parsed) {
      if (item.threshold !== threshold || item.total !== total || item.data.length !== len) {
        throw new Error('Shamir 分片不属于同一组密钥')
      }
      if (seen.has(item.index)) throw new Error(\`存在重复的分片序号 #\${item.index}\`)
      seen.add(item.index)
    }
    if (parsed.length < threshold) throw new Error('Shamir 分片数量不足')
    const used = parsed.slice(0, threshold)
    for (let k = threshold; k < parsed.length; k++) {
      const extra = parsed[k]
      const x = extra.index
      const evalWeights = used.map((item, i) => {
        let num = 1
        let den = 1
        for (let j = 0; j < used.length; j++) {
          if (i === j) continue
          num = gfMul(num, x ^ used[j].index)
          den = gfMul(den, item.index ^ used[j].index)
        }
        return gfMul(num, gfInv(den))
      })
      const expectedBuf = Buffer.alloc(len)
      try {
        for (let b = 0; b < len; b++) {
          let acc = 0
          for (let i = 0; i < used.length; i++) acc ^= gfMul(used[i].data[b], evalWeights[i])
          expectedBuf[b] = acc
        }
        if (!crypto.timingSafeEqual(expectedBuf, extra.data)) {
          throw new Error(\`Shamir 额外分片 #\${extra.index} 校验不一致，可能已损坏或被篡改\`)
        }
      } finally {
        expectedBuf.fill(0)
      }
    }
    const weights = used.map((item, i) => {
      let num = 1
      let den = 1
      for (let j = 0; j < used.length; j++) {
        if (i === j) continue
        num = gfMul(num, used[j].index)
        den = gfMul(den, item.index ^ used[j].index)
      }
      return gfMul(num, gfInv(den))
    })
    const secret = Buffer.alloc(len)
    for (let b = 0; b < len; b++) {
      let acc = 0
      for (let i = 0; i < used.length; i++) acc ^= gfMul(used[i].data[b], weights[i])
      secret[b] = acc
    }
    return secret
  } finally {
    for (const item of parsed) item.data.fill(0)
  }
}

function validateScryptParams(kdf) {
  if (!kdf || typeof kdf !== 'object' || kdf.algorithm !== 'scrypt') {
    throw new Error('保险箱 KDF 算法或参数无效')
  }
  const { N, r, p, keyLen, maxmem, salt } = kdf
  if (
    !Number.isSafeInteger(N) ||
    N < 1024 ||
    N > 1048576 ||
    (N & (N - 1)) !== 0 ||
    !Number.isSafeInteger(r) ||
    r < 1 ||
    r > 16 ||
    !Number.isSafeInteger(p) ||
    p < 1 ||
    p > 8 ||
    keyLen !== 32 ||
    !Number.isSafeInteger(maxmem) ||
    maxmem <= 0 ||
    maxmem > 512 * 1024 * 1024 ||
    128 * N * r > maxmem
  ) {
    throw new Error('保险箱 scrypt 参数超出安全允许范围')
  }
  if (typeof salt !== 'string' || !salt.trim()) {
    throw new Error('保险箱 KDF salt 无效')
  }
  if (Buffer.from(salt, 'base64').length < 8) {
    throw new Error('保险箱 KDF salt 长度不足 8 字节')
  }
  return kdf
}

function computeArchiveHeaderDigest(archive) {
  const canonical = {
    format: archive.format,
    version: archive.version,
    vaultId: archive.vaultId,
    vaultName: archive.vaultName,
    unlockMode: archive.unlockMode,
    cipher: archive.cipher,
    hasKeyfile: archive.hasKeyfile === true,
    kdf: archive.kdf
      ? {
          algorithm: archive.kdf.algorithm,
          N: archive.kdf.N,
          r: archive.kdf.r,
          p: archive.kdf.p,
          keyLen: archive.kdf.keyLen,
          maxmem: archive.kdf.maxmem,
          salt: archive.kdf.salt
        }
      : null
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

function readKeyfileDigest(keyfilePath) {
  const trimmed = typeof keyfilePath === 'string' ? keyfilePath.trim() : ''
  if (!trimmed) throw new Error('请提供有效的 --keyfile 密钥文件路径')
  const resolved = path.resolve(trimmed)
  let stat
  try {
    stat = fs.statSync(resolved)
  } catch {
    throw new Error(\`找不到 Keyfile 文件: \${resolved}\`)
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_KEYFILE_BYTES) {
    throw new Error('Keyfile 文件无效或体积超过 1 MiB 安全限制')
  }
  const rawBuf = fs.readFileSync(resolved)
  try {
    if (rawBuf.length <= 0 || rawBuf.length > MAX_KEYFILE_BYTES) {
      throw new Error('Keyfile 文件无效或体积超过 1 MiB 安全限制')
    }
    return crypto.createHash('sha256').update(rawBuf).digest()
  } finally {
    rawBuf.fill(0)
  }
}

function decryptAesGcm(key, blob, aad) {
  const iv = Buffer.from(blob.iv, 'base64')
  const authTag = Buffer.from(blob.authTag, 'base64')
  const ciphertext = Buffer.from(blob.ciphertext, 'base64')
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error('密文 IV 或认证标签长度无效')
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(authTag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function deriveScryptKey(password, kdf) {
  validateScryptParams(kdf)
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      Buffer.from(kdf.salt, 'base64'),
      kdf.keyLen,
      { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: kdf.maxmem },
      (err, derived) => (err ? reject(err) : resolve(Buffer.from(derived)))
    )
  })
}

export async function decryptKvaultArchive(archive, credentials) {
  if (
    !archive ||
    archive.format !== ARCHIVE_FORMAT ||
    (archive.version !== 1 && archive.version !== 2) ||
    archive.cipher !== 'aes-256-gcm' ||
    typeof archive.vaultId !== 'string' ||
    !archive.vaultId
  ) {
    throw new Error('不支持的保险箱文件格式或版本')
  }
  const headerDigest = archive.version === 2 ? computeArchiveHeaderDigest(archive) : ''
  const passwordSlotAad =
    archive.version === 2
      ? \`cai-key-vault:slot:password:v2:\${archive.vaultId}:\${headerDigest}\`
      : \`cai-key-vault:slot:password:v1:\${archive.vaultId}\`
  const keyCheckAad =
    archive.version === 2
      ? \`cai-key-vault:key-check:v2:\${archive.vaultId}:\${headerDigest}\`
      : \`cai-key-vault:key-check:v1:\${archive.vaultId}\`
  const payloadAad =
    archive.version === 2
      ? \`cai-key-vault:payload:v2:\${archive.vaultId}:\${archive.unlockMode}:\${headerDigest}\`
      : \`cai-key-vault:payload:v1:\${archive.vaultId}:\${archive.unlockMode}\`

  let vaultKey = null
  try {
    if (archive.unlockMode === 'password') {
      if (!credentials?.password) throw new Error('请提供 --password')
      if (archive.hasKeyfile === true && !credentials?.keyfilePath) {
        throw new Error('该保险箱已启用 Keyfile 双因素保护，请提供 --keyfile <path>')
      }
      const passwordKek = await deriveScryptKey(credentials.password, archive.kdf)
      let kek = passwordKek
      let keyfileDigest = null
      try {
        if (archive.hasKeyfile === true) {
          keyfileDigest = readKeyfileDigest(credentials.keyfilePath)
          kek = Buffer.from(
            crypto.hkdfSync(
              'sha256',
              passwordKek,
              keyfileDigest,
              Buffer.from(KEYFILE_2FA_INFO, 'utf8'),
              32
            )
          )
        }
        vaultKey = decryptAesGcm(kek, archive.passwordSlot, passwordSlotAad)
      } finally {
        passwordKek.fill(0)
        keyfileDigest?.fill(0)
        if (kek !== passwordKek) kek.fill(0)
      }
    } else if (archive.unlockMode === 'shamir-2of3') {
      if (!Array.isArray(credentials?.shares) || credentials.shares.length < 2) {
        throw new Error('请提供至少 2 份 --shares 分片')
      }
      vaultKey = combineShamirShares(credentials.shares)
    } else {
      throw new Error('不支持的解锁模式')
    }
    const checkBuf = decryptAesGcm(vaultKey, archive.keyCheck, keyCheckAad)
    const expectedCheckBuf = Buffer.from(KEY_CHECK_PLAINTEXT, 'utf8')
    let checkMatched = false
    try {
      checkMatched =
        checkBuf.length === expectedCheckBuf.length &&
        crypto.timingSafeEqual(checkBuf, expectedCheckBuf)
    } finally {
      checkBuf.fill(0)
    }
    if (!checkMatched) throw new Error('主密钥校验失败')
    const payloadBuf = decryptAesGcm(vaultKey, archive.payload, payloadAad)
    try {
      return JSON.parse(payloadBuf.toString('utf8'))
    } finally {
      payloadBuf.fill(0)
    }
  } finally {
    vaultKey?.fill(0)
  }
}

async function runCli(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log('用法: node decrypt-kvault.mjs <file.kvault> [--password <pwd> [--keyfile <path>] | --shares <s1> <s2>] [--out <file.json>]')
    return
  }
  const filePath = argv[0]
  let password = ''
  let keyfilePath = ''
  const shares = []
  let outPath = ''
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--password' && argv[i + 1]) password = argv[++i]
    else if (arg === '--keyfile' && argv[i + 1]) keyfilePath = argv[++i]
    else if (arg === '--out' && argv[i + 1]) outPath = argv[++i]
    else if (arg === '--shares') {
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) shares.push(argv[++i])
    }
  }
  const resolvedFile = path.resolve(filePath)
  const stat = fs.statSync(resolvedFile)
  if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES) {
    throw new Error('保险箱文件无效或体积超过 16 MiB 安全上限')
  }
  const archive = JSON.parse(fs.readFileSync(resolvedFile, 'utf8'))
  if (archive.unlockMode === 'password') {
    if (!password) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr })
      password = await rl.question('请输入保险箱主密码: ')
      rl.close()
    }
    if (archive.hasKeyfile === true && !keyfilePath) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr })
      keyfilePath = await rl.question('请输入 Keyfile (.kvkey) 文件路径: ')
      rl.close()
    }
  } else if (archive.unlockMode === 'shamir-2of3' && shares.length < 2) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr })
    shares.push(await rl.question('请输入第 1 份共管分片 (SHAMIR1:...): '))
    shares.push(await rl.question('请输入第 2 份共管分片 (SHAMIR1:...): '))
    rl.close()
  }
  const payload = await decryptKvaultArchive(archive, { password, keyfilePath, shares })
  const formatted = JSON.stringify({ vaultId: archive.vaultId, vaultName: archive.vaultName, unlockMode: archive.unlockMode, exportedAt: new Date().toISOString(), ...payload }, null, 2)
  if (outPath) {
    fs.writeFileSync(path.resolve(outPath), formatted, { encoding: 'utf8', mode: 0o600 })
    console.error('已解密输出到: ' + path.resolve(outPath))
  } else {
    process.stdout.write(formatted + '\\n')
  }
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isDirectEntry) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error('解密失败:', err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}
`
}
