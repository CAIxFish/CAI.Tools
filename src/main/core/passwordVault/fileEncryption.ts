import { createCipheriv, createDecipheriv, randomBytes, type DecipherGCM } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import {
  appendFile,
  copyFile,
  link,
  lstat,
  mkdtemp,
  open,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
  type FileHandle
} from 'node:fs/promises'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { derivePasswordKey } from './crypto'
import type { UpsertVaultItemInput } from './service'
import { PasswordVaultError } from './types'

export const ENCRYPTED_FILE_EXTENSION = '.cai-enc'
export const MAX_MEMORY_EDIT_BYTES = 10 * 1024 * 1024
export type FileEncryptionMode = 'encrypt' | 'decrypt'

/**
 * 内存模式解密得到的文本内容与原文件版本元数据。
 */
export interface MemoryDecryptedFile {
  content: string
  hadBom: boolean
  byteLength: number
  initialSize: number
  initialMtimeMs: number
}

const MAGIC = Buffer.from('CAIFILE\x01', 'latin1')
const SALT_SIZE = 16
const IV_SIZE = 12
const TAG_SIZE = 16
const SIZE_OFFSET = MAGIC.length + SALT_SIZE + IV_SIZE
const HEADER_SIZE = SIZE_OFFSET + 8
const MAX_PLAINTEXT_BYTES = 2 ** 36 - 32
// 文件格式 v1 固定使用这组参数，密码箱主密码参数升级时仍可读取原文件。
const FILE_SCRYPT = { N: 131072, r: 8, p: 1, keyLen: 32, maxmem: 256 * 1024 * 1024 }

/**
 * 检查开始文件操作前的独立文件密码，保留用户输入的空白字符。
 * @param mode 加密或解密模式。
 * @param password 文件密码。
 * @param confirmation 加密时再次输入的密码。
 * @returns 校验后的文件密码。
 * @throws 密码缺失、长度非法或两次输入不一致时抛错。
 */
export function validateFilePassword(
  mode: FileEncryptionMode,
  password: unknown,
  confirmation?: unknown
): string {
  if (typeof password !== 'string' || !password.trim() || password.length > 1024) {
    throw new PasswordVaultError('请输入文件密码。', 'INVALID_FILE_PASSWORD')
  }
  if (mode === 'encrypt' && Array.from(password).length < 12) {
    throw new PasswordVaultError('请设置至少 12 个字符的文件密码。', 'INVALID_FILE_PASSWORD')
  }
  if (mode === 'encrypt' && confirmation !== password) {
    throw new PasswordVaultError('两次输入的文件密码不一致。', 'INVALID_FILE_PASSWORD')
  }
  return password
}

/**
 * 从用户选择的文件名生成另存为的默认名称。
 * @param mode 加密或解密模式。
 * @param source 通过原生文件选择器选中的路径。
 * @returns 带默认文件名的路径。
 */
export function getFileOutputSuggestion(mode: FileEncryptionMode, source: string): string {
  if (mode === 'encrypt') return source + ENCRYPTED_FILE_EXTENSION
  if (source.toLowerCase().endsWith(ENCRYPTED_FILE_EXTENSION)) {
    const name = path.basename(source).slice(0, -ENCRYPTED_FILE_EXTENSION.length)
    if (name && name !== '.' && name !== '..') return path.join(path.dirname(source), name)
  }
  return source + '.decrypted'
}

/**
 * 为内存编辑器“另存为新加密副本”生成不覆盖原文件的默认路径建议。
 * @param source 当前内存会话关联的原加密文件路径。
 * @returns 位于同目录且带 .cai-enc 后缀的新文件名建议路径。
 */
export function getEncryptedCopyOutputSuggestion(source: string): string {
  const dir = path.dirname(source)
  const base = path.basename(source)
  if (base.toLowerCase().endsWith(ENCRYPTED_FILE_EXTENSION)) {
    const stem = base.slice(0, -ENCRYPTED_FILE_EXTENSION.length)
    if (stem && stem !== '.' && stem !== '..') {
      return path.join(dir, `${stem}.copy${ENCRYPTED_FILE_EXTENSION}`)
    }
  }
  return path.join(dir, `${base}.copy${ENCRYPTED_FILE_EXTENSION}`)
}

/**
 * 按 Unicode 码点截断文本，确保 UTF-16 长度不超过上限且不拆断代理对。
 * @param text 原始文本。
 * @param maxLength 允许的最大 UTF-16 长度。
 * @returns 截断后的文本。
 */
function truncateUtf16(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  let result = ''
  for (const ch of text) {
    if (result.length + ch.length > maxLength) break
    result += ch
  }
  return result
}

/**
 * 为已加密文件构造密码箱条目载荷，仅保留文件名与文件密码。
 * @param source 用户选择的源文件路径。
 * @param target 已生成的加密文件输出路径。
 * @param password 加密时使用的文件密码（保留原样，不做裁剪）。
 * @returns 可直接传给密码箱服务的条目输入。
 */
export function buildEncryptedFileVaultItemInput(
  source: string,
  target: string,
  password: string
): UpsertVaultItemInput {
  const sourceName = path.basename(source)
  const targetName = path.basename(target)
  const displayName = targetName.trim() || '未命名文件'
  return {
    title: truncateUtf16(`文件加密：${displayName}`, 120),
    username: '',
    password,
    url: '',
    category: 'api-key',
    tags: ['文件加密'],
    notes: `源文件：${sourceName}\n加密文件：${targetName}`,
    favorite: false
  }
}

/**
 * 从固定位置读取文件头或认证标签。
 * @param file 已打开的源文件。
 * @param bytes 需要的字节数。
 * @param position 从文件开始的偏移。
 * @returns 固定长度的缓冲区。
 * @throws 数据提前结束时判定为格式损坏。
 */
async function readExact(file: FileHandle, bytes: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(bytes)
  let offset = 0
  while (offset < bytes) {
    const result = await file.read(buffer, offset, bytes - offset, position + offset)
    if (!result.bytesRead)
      throw new PasswordVaultError('加密文件格式无效或已损坏。', 'INVALID_FILE')
    offset += result.bytesRead
  }
  return buffer
}

/**
 * 读取文件的指定范围，空文件也按正常加密流进行认证。
 * @param file 已打开的源文件。
 * @param start 起始偏移。
 * @param length 要流式读取的长度。
 * @returns 用于管道的读流。
 */
function readRange(file: FileHandle, start: number, length: number): Readable {
  return length
    ? file.createReadStream({ start, end: start + length - 1, autoClose: false })
    : Readable.from([])
}

/**
 * 将完成的文件发布到用户选定的位置，确保已存在的路径不会被替换。
 * @param temporary 认证与写入均已完成的临时文件。
 * @param target 用户选定的新输出文件。
 * @returns 发布完成后的 Promise。
 * @throws 目标已存在或文件系统写入失败时抛错。
 */
async function publishFile(temporary: string, target: string): Promise<void> {
  // 本地文件系统优先原子发布。兼容不支持硬链接的移动盘和共享目录。
  try {
    await link(temporary, target)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (!code || !['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EINVAL', 'EXDEV'].includes(code)) {
      throw error
    }
    await copyFile(temporary, target, constants.COPYFILE_EXCL)
  }
}

/**
 * 创建用于认证或输出的独立解密流。
 * @param key 本文件派生的密钥。
 * @param iv 随机 IV。
 * @param header 需要认证的文件头。
 * @param tag 文件末尾的认证标签。
 * @returns 已设置文件头和认证标签的解密流。
 */
function createFileDecipher(key: Buffer, iv: Buffer, header: Buffer, tag: Buffer): DecipherGCM {
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_SIZE })
  decipher.setAAD(header)
  decipher.setAuthTag(tag)
  return decipher
}

/**
 * 离线生成加密副本或恢复文件，验证通过后才发布输出。
 * @param mode 加密或解密模式。
 * @param source 已由用户选择的源文件路径。
 * @param target 已由用户选择的另存路径。
 * @param password 校验后的独立文件密码。
 * @param signal 密码箱锁定、页面关闭或用户取消的信号。
 * @returns 文件生成后的 Promise。
 * @throws 输入损坏、认证失败、输出冲突或取消时抛出安全提示。
 */
export async function transformVaultFile(
  mode: FileEncryptionMode,
  source: string,
  target: string,
  password: string,
  signal: AbortSignal
): Promise<void> {
  let input: FileHandle | undefined
  let temporaryDirectory: string | undefined
  let temporary: string | undefined
  let key: Buffer | undefined
  try {
    signal.throwIfAborted()
    // 输出路径必须全新。末尾的排他发布仍会处理检查后的并发创建。
    try {
      await lstat(target)
      throw new PasswordVaultError('目标文件已存在，请另选文件名。', 'FILE_EXISTS')
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
    input = await open(source, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const initial = await input.stat()
    if (!initial.isFile()) throw new PasswordVaultError('请选择普通文件。', 'INVALID_FILE')

    const length = mode === 'encrypt' ? initial.size : initial.size - HEADER_SIZE - TAG_SIZE
    if (length < 0) throw new PasswordVaultError('加密文件格式无效或已损坏。', 'INVALID_FILE')
    if (length > MAX_PLAINTEXT_BYTES) {
      throw new PasswordVaultError('文件超过单次处理大小上限。', 'FILE_TOO_LARGE')
    }
    const header =
      mode === 'encrypt'
        ? Buffer.concat([MAGIC, randomBytes(SALT_SIZE), randomBytes(IV_SIZE), Buffer.alloc(8)])
        : await readExact(input, HEADER_SIZE, 0)
    if (mode === 'encrypt') {
      header.writeBigUInt64BE(BigInt(length), SIZE_OFFSET)
    } else if (
      !header.subarray(0, MAGIC.length).equals(MAGIC) ||
      header.readBigUInt64BE(SIZE_OFFSET) !== BigInt(length)
    ) {
      throw new PasswordVaultError('加密文件格式无效或已损坏。', 'INVALID_FILE')
    }
    const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_SIZE)
    const iv = header.subarray(MAGIC.length + SALT_SIZE, SIZE_OFFSET)
    key = await derivePasswordKey(password, salt, FILE_SCRYPT)
    signal.throwIfAborted()

    // 在目标目录下暂存，并限制临时明文的访问权限；认证失败不发布到最终路径。
    temporaryDirectory = await mkdtemp(path.join(path.dirname(target), '.cai-file-'))
    temporary = path.join(temporaryDirectory, 'output.part')
    if (mode === 'encrypt') {
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_SIZE })
      cipher.setAAD(header)
      await writeFile(temporary, header, { flag: 'wx', mode: 0o600 })
      await pipeline(
        readRange(input, 0, length),
        cipher,
        createWriteStream(temporary, { flags: 'r+', start: HEADER_SIZE }),
        { signal }
      )
      await appendFile(temporary, cipher.getAuthTag())
    } else {
      const tag = await readExact(input, TAG_SIZE, HEADER_SIZE + length)
      // 先把解密字节交给空流完成认证，确认密码和密文有效后才写入任何明文。
      const discard = new Writable({
        /**
         * 丢弃认证阶段的临时字节。
         * @param _data 已解密的片段。
         * @param _encoding 数据编码。
         * @param finish 完成当前写入的回调。
         * @returns 无返回值。
         */
        write(_data, _encoding, finish) {
          finish()
        }
      })
      await pipeline(
        readRange(input, HEADER_SIZE, length),
        createFileDecipher(key, iv, header, tag),
        discard,
        { signal }
      )
      await pipeline(
        readRange(input, HEADER_SIZE, length),
        createFileDecipher(key, iv, header, tag),
        createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
        { signal }
      )
    }

    // 文件处理中被替换、改写或截断时，清理草稿并提示重新选择。
    const after = await input.stat()
    const output = await stat(temporary)
    const expectedOutput = mode === 'encrypt' ? HEADER_SIZE + length + TAG_SIZE : length
    if (
      after.size !== initial.size ||
      after.mtimeMs !== initial.mtimeMs ||
      output.size !== expectedOutput
    ) {
      throw new PasswordVaultError('源文件在处理时发生变化，请重试。', 'FILE_CHANGED')
    }
    signal.throwIfAborted()
    await publishFile(temporary, target)
  } catch (error) {
    if (signal.aborted) throw new PasswordVaultError('文件操作已取消。', 'FILE_CANCELLED')
    if (error instanceof PasswordVaultError) throw error
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new PasswordVaultError('目标文件已存在，请另选文件名。', 'FILE_EXISTS')
    }
    if (mode === 'decrypt' && error instanceof Error && /authenticate data/i.test(error.message)) {
      throw new PasswordVaultError('文件密码不正确，或加密文件已损坏。', 'FILE_AUTH_FAILED')
    }
    throw new PasswordVaultError('无法读取或写入文件，请检查路径和权限。', 'FILE_IO_FAILED')
  } finally {
    key?.fill(0)
    await input?.close().catch(() => {})
    if (temporary) await unlink(temporary).catch(() => {})
    if (temporaryDirectory) await rmdir(temporaryDirectory).catch(() => {})
  }
}

/**
 * 判断缓冲区是否以 UTF-8 BOM（EF BB BF）开头。
 * @param buffer 待检查的字节缓冲区。
 * @returns 包含 UTF-8 BOM 时返回 true。
 */
function hasUtf8Bom(buffer: Buffer): boolean {
  return buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
}

/**
 * 将加密文件直接解密为内存中的 UTF-8 文本，全程不在磁盘写入任何明文或临时文件。
 * @param source 已由用户选择的加密文件路径。
 * @param password 校验后的独立文件密码。
 * @param signal 密码箱锁定、页面关闭或用户取消的信号。
 * @returns 解密后的文本内容与原文件校验元数据。
 * @throws 密码错误、文件格式损坏、超限、非 UTF-8 文本或取消时抛错。
 */
export async function decryptVaultFileToMemory(
  source: string,
  password: string,
  signal: AbortSignal
): Promise<MemoryDecryptedFile> {
  let input: FileHandle | undefined
  let key: Buffer | undefined
  let plaintext: Buffer | undefined
  try {
    signal.throwIfAborted()
    input = await open(source, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const initial = await input.stat()
    if (!initial.isFile()) throw new PasswordVaultError('请选择普通文件。', 'INVALID_FILE')

    const length = initial.size - HEADER_SIZE - TAG_SIZE
    if (length < 0) throw new PasswordVaultError('加密文件格式无效或已损坏。', 'INVALID_FILE')
    if (length > MAX_MEMORY_EDIT_BYTES) {
      throw new PasswordVaultError(
        '内存模式仅支持 10 MB 以内的文本文件，请改用另存为文件解密。',
        'FILE_TOO_LARGE'
      )
    }

    const header = await readExact(input, HEADER_SIZE, 0)
    if (
      !header.subarray(0, MAGIC.length).equals(MAGIC) ||
      header.readBigUInt64BE(SIZE_OFFSET) !== BigInt(length)
    ) {
      throw new PasswordVaultError('加密文件格式无效或已损坏。', 'INVALID_FILE')
    }

    const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_SIZE)
    const iv = header.subarray(MAGIC.length + SALT_SIZE, SIZE_OFFSET)
    const tag = await readExact(input, TAG_SIZE, HEADER_SIZE + length)
    key = await derivePasswordKey(password, salt, FILE_SCRYPT)
    signal.throwIfAborted()

    // 仅在内存中读取密文并完成 AES-GCM 解密认证，不创建任何磁盘临时文件。
    const ciphertext = length > 0 ? await readExact(input, length, HEADER_SIZE) : Buffer.alloc(0)
    const decipher = createFileDecipher(key, iv, header, tag)
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])

    const after = await input.stat()
    if (after.size !== initial.size || after.mtimeMs !== initial.mtimeMs) {
      throw new PasswordVaultError('源文件在处理时发生变化，请重试。', 'FILE_CHANGED')
    }
    signal.throwIfAborted()

    // 含 NUL 字节或非法 UTF-8 序列视作二进制文件，拒绝进入文本编辑器以防保存损毁。
    if (plaintext.includes(0)) {
      throw new PasswordVaultError(
        '该文件不是 UTF-8 文本文件，内存模式暂不支持二进制编辑，请改用另存为文件解密。',
        'UNSUPPORTED_BINARY_FILE'
      )
    }
    const hadBom = hasUtf8Bom(plaintext)
    const body = hadBom ? plaintext.subarray(3) : plaintext
    let content: string
    try {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)
    } catch (error) {
      if (error instanceof TypeError) {
        throw new PasswordVaultError(
          '该文件不是 UTF-8 文本文件，内存模式暂不支持二进制编辑，请改用另存为文件解密。',
          'UNSUPPORTED_BINARY_FILE'
        )
      }
      throw error
    }

    return {
      content,
      hadBom,
      byteLength: plaintext.length,
      initialSize: initial.size,
      initialMtimeMs: initial.mtimeMs
    }
  } catch (error) {
    if (signal.aborted) throw new PasswordVaultError('文件操作已取消。', 'FILE_CANCELLED')
    if (error instanceof PasswordVaultError) throw error
    if (error instanceof Error && /authenticate data/i.test(error.message)) {
      throw new PasswordVaultError('文件密码不正确，或加密文件已损坏。', 'FILE_AUTH_FAILED')
    }
    throw new PasswordVaultError('无法读取或解密文件，请检查路径和权限。', 'FILE_IO_FAILED')
  } finally {
    key?.fill(0)
    plaintext?.fill(0)
    await input?.close().catch(() => {})
  }
}

/**
 * 将内存编辑后的文本重新加密并原子回写到原加密文件，磁盘上仅写入密文。
 * @param target 原加密文件路径。
 * @param content 编辑后的文本内容。
 * @param password 当前会话保留的文件密码。
 * @param expected 打开文件时记录的 BOM 与原文件尺寸/修改时间基线。
 * @param signal 密码箱锁定、页面关闭或用户取消的信号。
 * @returns 回写完成后目标文件的新尺寸与修改时间。
 * @throws 文件被外部改动、超限、写权限不足或操作取消时抛错。
 */
export async function encryptMemoryContentToVaultFile(
  target: string,
  content: string,
  password: string,
  expected: { hadBom: boolean; expectedSize: number; expectedMtimeMs: number },
  signal: AbortSignal
): Promise<{ size: number; mtimeMs: number }> {
  let key: Buffer | undefined
  let plaintext: Buffer | undefined
  let temporaryDirectory: string | undefined
  let temporary: string | undefined
  let published = false
  try {
    signal.throwIfAborted()
    const bodyBuf = Buffer.from(content, 'utf8')
    plaintext =
      expected.hadBom && !content.startsWith('\uFEFF')
        ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bodyBuf])
        : bodyBuf
    if (plaintext.length > MAX_MEMORY_EDIT_BYTES) {
      throw new PasswordVaultError('文本内容超过内存模式 10 MB 大小上限。', 'FILE_TOO_LARGE')
    }

    // 回写前核对原文件仍存在且未被外部改写，防止覆盖他人并发修改。
    let current
    try {
      current = await lstat(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new PasswordVaultError('原加密文件已不存在，无法回写。', 'INVALID_FILE')
      }
      throw error
    }
    if (!current.isFile()) {
      throw new PasswordVaultError('目标路径不是普通文件，无法回写。', 'INVALID_FILE')
    }
    if (current.size !== expected.expectedSize || current.mtimeMs !== expected.expectedMtimeMs) {
      throw new PasswordVaultError(
        '原加密文件在编辑期间已被外部修改，为避免覆盖已中止回写。',
        'FILE_CHANGED'
      )
    }

    // 每次回写都重新生成随机 salt 和 IV，再在内存中完成 AES-256-GCM 加密。
    const header = Buffer.concat([
      MAGIC,
      randomBytes(SALT_SIZE),
      randomBytes(IV_SIZE),
      Buffer.alloc(8)
    ])
    header.writeBigUInt64BE(BigInt(plaintext.length), SIZE_OFFSET)
    const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_SIZE)
    const iv = header.subarray(MAGIC.length + SALT_SIZE, SIZE_OFFSET)
    key = await derivePasswordKey(password, salt, FILE_SCRYPT)
    signal.throwIfAborted()

    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_SIZE })
    cipher.setAAD(header)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const authTag = cipher.getAuthTag()
    const outputBytes = Buffer.concat([header, ciphertext, authTag])

    // 临时文件只写入已认证加密的密文载荷，明文始终不落盘。
    temporaryDirectory = await mkdtemp(path.join(path.dirname(target), '.cai-file-'))
    temporary = path.join(temporaryDirectory, 'output.part')
    await writeFile(temporary, outputBytes, { flag: 'wx', mode: 0o600 })

    const tempStat = await stat(temporary)
    if (tempStat.size !== HEADER_SIZE + plaintext.length + TAG_SIZE) {
      throw new PasswordVaultError('加密写入校验失败，请重试。', 'FILE_IO_FAILED')
    }

    const latest = await lstat(target)
    if (latest.size !== expected.expectedSize || latest.mtimeMs !== expected.expectedMtimeMs) {
      throw new PasswordVaultError(
        '原加密文件在编辑期间已被外部修改，为避免覆盖已中止回写。',
        'FILE_CHANGED'
      )
    }
    signal.throwIfAborted()

    await rename(temporary, target)
    published = true
    const after = await stat(target)
    return { size: after.size, mtimeMs: after.mtimeMs }
  } catch (error) {
    if (signal.aborted) throw new PasswordVaultError('文件操作已取消。', 'FILE_CANCELLED')
    if (error instanceof PasswordVaultError) throw error
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      throw new PasswordVaultError(
        '无法回写加密文件，请检查文件是否被其他程序占用或只读。',
        'FILE_IO_FAILED'
      )
    }
    throw new PasswordVaultError('无法回写加密文件，请检查路径和权限。', 'FILE_IO_FAILED')
  } finally {
    key?.fill(0)
    plaintext?.fill(0)
    if (!published && temporary) await unlink(temporary).catch(() => {})
    if (temporaryDirectory) await rmdir(temporaryDirectory).catch(() => {})
  }
}

/**
 * 将内存编辑中的文本重新加密并排他发布为全新的加密文件，用于原文件冲突或另存副本。
 * @param target 用户通过系统保存对话框选定的新加密文件路径。
 * @param content 当前内存中的文本内容。
 * @param password 当前内存会话保留的文件密码。
 * @param hadBom 原文件是否包含 UTF-8 BOM。
 * @param signal 密码箱锁定、页面关闭或用户取消的信号。
 * @returns 新建加密文件的尺寸与修改时间。
 * @throws 目标已存在、内容超限、权限不足或操作取消时抛错。
 */
export async function encryptMemoryContentToNewVaultFile(
  target: string,
  content: string,
  password: string,
  hadBom: boolean,
  signal: AbortSignal
): Promise<{ size: number; mtimeMs: number }> {
  let key: Buffer | undefined
  let plaintext: Buffer | undefined
  let temporaryDirectory: string | undefined
  let temporary: string | undefined
  try {
    signal.throwIfAborted()
    // 另存为目标必须全新，避免覆盖原文件或其他已存在的密文。
    try {
      await lstat(target)
      throw new PasswordVaultError('目标文件已存在，请另选文件名。', 'FILE_EXISTS')
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }

    const bodyBuf = Buffer.from(content, 'utf8')
    plaintext =
      hadBom && !content.startsWith('\uFEFF')
        ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bodyBuf])
        : bodyBuf
    if (plaintext.length > MAX_MEMORY_EDIT_BYTES) {
      throw new PasswordVaultError('文本内容超过内存模式 10 MB 大小上限。', 'FILE_TOO_LARGE')
    }

    // 每次另存均生成独立的随机 salt 和 IV，明文仅在内存中加密不落盘。
    const header = Buffer.concat([
      MAGIC,
      randomBytes(SALT_SIZE),
      randomBytes(IV_SIZE),
      Buffer.alloc(8)
    ])
    header.writeBigUInt64BE(BigInt(plaintext.length), SIZE_OFFSET)
    const salt = header.subarray(MAGIC.length, MAGIC.length + SALT_SIZE)
    const iv = header.subarray(MAGIC.length + SALT_SIZE, SIZE_OFFSET)
    key = await derivePasswordKey(password, salt, FILE_SCRYPT)
    signal.throwIfAborted()

    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_SIZE })
    cipher.setAAD(header)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const authTag = cipher.getAuthTag()
    const outputBytes = Buffer.concat([header, ciphertext, authTag])

    temporaryDirectory = await mkdtemp(path.join(path.dirname(target), '.cai-file-'))
    temporary = path.join(temporaryDirectory, 'output.part')
    await writeFile(temporary, outputBytes, { flag: 'wx', mode: 0o600 })

    const tempStat = await stat(temporary)
    if (tempStat.size !== HEADER_SIZE + plaintext.length + TAG_SIZE) {
      throw new PasswordVaultError('加密写入校验失败，请重试。', 'FILE_IO_FAILED')
    }
    signal.throwIfAborted()

    await publishFile(temporary, target)
    const after = await stat(target)
    return { size: after.size, mtimeMs: after.mtimeMs }
  } catch (error) {
    if (signal.aborted) throw new PasswordVaultError('文件操作已取消。', 'FILE_CANCELLED')
    if (error instanceof PasswordVaultError) throw error
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'EEXIST') {
      throw new PasswordVaultError('目标文件已存在，请另选文件名。', 'FILE_EXISTS')
    }
    if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
      throw new PasswordVaultError(
        '无法保存新加密文件，请检查目标目录权限或文件占用。',
        'FILE_IO_FAILED'
      )
    }
    throw new PasswordVaultError('无法保存新加密文件，请检查路径和权限。', 'FILE_IO_FAILED')
  } finally {
    key?.fill(0)
    plaintext?.fill(0)
    if (temporary) await unlink(temporary).catch(() => {})
    if (temporaryDirectory) await rmdir(temporaryDirectory).catch(() => {})
  }
}
