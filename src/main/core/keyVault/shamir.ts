import crypto from 'node:crypto'
import { KeyVaultError } from './types'

const SHAMIR_PREFIX = 'SHAMIR1:'
const SHAMIR_SHARE_PATTERN = /^SHAMIR1:(\d+)-(\d+):(\d+):([A-Za-z0-9+/=_-]+)$/
const HEX_64_PATTERN = /^[0-9a-fA-F]{64}$/

/**
 * 解析后的 Shamir 分片结构。
 */
export interface ParsedShamirShare {
  threshold: number
  total: number
  index: number
  data: Buffer
}

/**
 * 在 GF(2^8) 有限域内执行加法（按位异或）。
 * @param a 第一个字节操作数。
 * @param b 第二个字节操作数。
 * @returns 有限域加法结果。
 */
export function gfAdd(a: number, b: number): number {
  return (a ^ b) & 0xff
}

/**
 * 在 GF(2^8) 有限域（AES 不可约多项式 0x11b）内执行无分支常数时间位掩码乘法。
 * @param a 第一个字节操作数。
 * @param b 第二个字节操作数。
 * @returns 有限域乘法结果。
 */
export function gfMul(a: number, b: number): number {
  let left = a & 0xff
  let right = b & 0xff
  let result = 0

  for (let bit = 0; bit < 8; bit++) {
    // 仅通过位掩码累积部分积，避免条件分支引发的时序侧信道。
    const mask = -(right & 1)
    result ^= left & mask
    // 最高位溢出时按不可约多项式低 8 位 0x1b 执行无分支模归约。
    const carry = -((left & 0x80) >> 7)
    left = ((left << 1) ^ (0x1b & carry)) & 0xff
    right >>= 1
  }

  return result & 0xff
}

/**
 * 计算 GF(2^8) 有限域元素的乘法逆元（利用费马小定理 a^254）。
 * @param a 待求逆元的非零字节值。
 * @returns 乘法逆元字节值。
 * @throws 当输入为 0 时抛错。
 */
export function gfInv(a: number): number {
  const value = a & 0xff
  if (value === 0) {
    throw new KeyVaultError('GF(2^8) 有限域中 0 不存在乘法逆元', 'INVALID_SHAMIR_SHARE')
  }

  // 在 GF(2^8) 中，乘法群阶为 255，因此 a^-1 = a^254。
  let result = 1
  let base = value
  let exponent = 254
  while (exponent > 0) {
    if ((exponent & 1) !== 0) {
      result = gfMul(result, base)
    }
    base = gfMul(base, base)
    exponent >>= 1
  }
  return result
}

/**
 * 在 GF(2^8) 有限域内执行除法（a * b^-1）。
 * @param a 被除数。
 * @param b 非零除数。
 * @returns 有限域除法结果。
 * @throws 当除数为 0 时抛错。
 */
export function gfDiv(a: number, b: number): number {
  return gfMul(a, gfInv(b))
}

/**
 * 判断字符串是否带有 Shamir 分片前缀。
 * @param share 待检查的分片文本。
 * @returns 以 SHAMIR1: 开头时返回 true。
 */
export function isShamirShare(share: string): boolean {
  return typeof share === 'string' && share.trim().startsWith(SHAMIR_PREFIX)
}

/**
 * 解析并校验标准 Shamir 分片文本（SHAMIR1:<threshold>-<total>:<index>:<base64>）。
 * @param share 编码后的 Shamir 分片字符串。
 * @returns 解析出的门限、总片数、分片序号及字节载荷。
 * @throws 当分片格式非法、参数越界或载荷为空时抛错。
 */
export function parseShamirShare(share: string): ParsedShamirShare {
  if (typeof share !== 'string') {
    throw new KeyVaultError('Shamir 分片格式无效', 'INVALID_SHAMIR_SHARE')
  }
  const match = SHAMIR_SHARE_PATTERN.exec(share.trim())
  if (!match) {
    throw new KeyVaultError(
      'Shamir 分片格式无效，应为 SHAMIR1:<门限>-<总数>:<序号>:<载荷>',
      'INVALID_SHAMIR_SHARE'
    )
  }

  const threshold = Number.parseInt(match[1], 10)
  const total = Number.parseInt(match[2], 10)
  const index = Number.parseInt(match[3], 10)
  if (
    !Number.isSafeInteger(threshold) ||
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(index) ||
    threshold < 2 ||
    total < threshold ||
    total > 255 ||
    index < 1 ||
    index > total
  ) {
    throw new KeyVaultError('Shamir 分片头部门限或序号越界', 'INVALID_SHAMIR_SHARE')
  }

  const normalizedB64 = match[4].replace(/-/g, '+').replace(/_/g, '/')
  const data = Buffer.from(normalizedB64, 'base64')
  if (data.length === 0) {
    throw new KeyVaultError('Shamir 分片载荷不能为空', 'INVALID_SHAMIR_SHARE')
  }

  return { threshold, total, index, data }
}

/**
 * 使用密码学安全随机数在 GF(2^8) 上将密钥拆分为指定门限的 Shamir 分片。
 * @param secret 待拆分的原始密钥缓冲区（如 32 字节 AES-256 密钥）。
 * @param total 生成的分片总数（2 到 255）。
 * @param threshold 还原所需最少分片门限（2 到 total）。
 * @returns SHAMIR1 格式编码的分片字符串数组。
 * @throws 当密钥为空或门限/总片数不合法时抛错。
 */
export function splitShamir(secret: Buffer, total = 5, threshold = 3): string[] {
  if (!Buffer.isBuffer(secret) || secret.length === 0) {
    throw new KeyVaultError('待拆分的密钥不能为空', 'INVALID_KEY')
  }
  if (
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(threshold) ||
    threshold < 2 ||
    total < threshold ||
    total > 255
  ) {
    throw new KeyVaultError('Shamir 分片门限参数无效', 'INVALID_SHAMIR_PARAMS')
  }

  // 为每个字节位置构造 (threshold - 1) 阶随机多项式；严格使用 CSPRNG。
  const randomCoeffs = crypto.randomBytes(secret.length * (threshold - 1))
  const shareBuffers = Array.from({ length: total }, () => Buffer.alloc(secret.length))

  try {
    for (let byteIdx = 0; byteIdx < secret.length; byteIdx++) {
      const coeffs = new Uint8Array(threshold)
      coeffs[0] = secret[byteIdx]
      for (let degree = 1; degree < threshold; degree++) {
        coeffs[degree] = randomCoeffs[byteIdx * (threshold - 1) + (degree - 1)]
      }

      // 使用 Horner 法则在 x = 1..total 处求多项式值。
      for (let shareIdx = 0; shareIdx < total; shareIdx++) {
        const x = shareIdx + 1
        let y = 0
        for (let degree = threshold - 1; degree >= 0; degree--) {
          y = gfAdd(gfMul(y, x), coeffs[degree])
        }
        shareBuffers[shareIdx][byteIdx] = y
      }

      coeffs.fill(0)
    }

    return shareBuffers.map(
      (buf, idx) => `${SHAMIR_PREFIX}${threshold}-${total}:${idx + 1}:${buf.toString('base64')}`
    )
  } finally {
    randomCoeffs.fill(0)
    for (const buf of shareBuffers) {
      buf.fill(0)
    }
  }
}

/**
 * 使用 GF(2^8) 拉格朗日插值在 x=0 处还原 Shamir 密钥，并在提供多余分片时逐片校验多项式一致性。
 * @param shares 不少于门限数量的 SHAMIR1 分片字符串数组。
 * @returns 还原出的原始密钥缓冲区。
 * @throws 当分片格式不一致、序号重复、数量不足门限或额外分片校验不一致时抛错。
 */
export function combineShamir(shares: string[]): Buffer {
  if (!Array.isArray(shares) || shares.length === 0) {
    throw new KeyVaultError('请提供 Shamir 分片以还原密钥', 'INSUFFICIENT_SHARES')
  }

  const parsed = shares.map((item) => parseShamirShare(item))
  try {
    const { threshold, total } = parsed[0]
    const secretLen = parsed[0].data.length
    const seenIndices = new Set<number>()

    for (const item of parsed) {
      if (item.threshold !== threshold || item.total !== total) {
        throw new KeyVaultError(
          'Shamir 分片组参数不一致，请确认来自同一组密钥',
          'INVALID_SHAMIR_SHARE'
        )
      }
      if (item.data.length !== secretLen) {
        throw new KeyVaultError('Shamir 分片长度不一致', 'INVALID_SHAMIR_SHARE')
      }
      if (seenIndices.has(item.index)) {
        throw new KeyVaultError(
          `存在重复的 Shamir 分片序号 #${item.index}`,
          'DUPLICATE_SHARE_INDEX'
        )
      }
      seenIndices.add(item.index)
    }

    if (parsed.length < threshold) {
      throw new KeyVaultError(
        `Shamir 分片数量不足：需要至少 ${threshold} 片，当前仅提供 ${parsed.length} 片`,
        'INSUFFICIENT_SHAMIR_SHARES'
      )
    }

    // 仅取前 threshold 个已去重分片确定插值多项式，再逐一验证所有额外分片。
    const used = parsed.slice(0, threshold)
    for (let k = threshold; k < parsed.length; k++) {
      const extra = parsed[k]
      const x = extra.index
      const evalWeights = used.map((item, i) => {
        let numerator = 1
        let denominator = 1
        for (let j = 0; j < used.length; j++) {
          if (i === j) continue
          // 在 GF(2^8) 中 x - x_j = x ^ x_j，x_i - x_j = x_i ^ x_j。
          numerator = gfMul(numerator, gfAdd(x, used[j].index))
          denominator = gfMul(denominator, gfAdd(item.index, used[j].index))
        }
        return gfDiv(numerator, denominator)
      })

      const expectedBuf = Buffer.alloc(secretLen)
      try {
        for (let byteIdx = 0; byteIdx < secretLen; byteIdx++) {
          let acc = 0
          for (let i = 0; i < used.length; i++) {
            acc = gfAdd(acc, gfMul(used[i].data[byteIdx], evalWeights[i]))
          }
          expectedBuf[byteIdx] = acc
        }
        // 使用常数时间比较校验额外分片是否落在同一多项式上。
        if (!crypto.timingSafeEqual(expectedBuf, extra.data)) {
          throw new KeyVaultError(
            `Shamir 额外分片 #${extra.index} 校验不一致，可能已损坏或被篡改`,
            'CORRUPTED_EXTRA_SHARE'
          )
        }
      } finally {
        expectedBuf.fill(0)
      }
    }

    const lagrangeWeights = used.map((item, i) => {
      let numerator = 1
      let denominator = 1
      for (let j = 0; j < used.length; j++) {
        if (i === j) continue
        // 在 GF(2^8) 中 0 - x_j = x_j，x_i - x_j = x_i ^ x_j。
        numerator = gfMul(numerator, used[j].index)
        denominator = gfMul(denominator, gfAdd(item.index, used[j].index))
      }
      return gfDiv(numerator, denominator)
    })

    const secret = Buffer.alloc(secretLen)
    for (let byteIdx = 0; byteIdx < secretLen; byteIdx++) {
      let acc = 0
      for (let i = 0; i < used.length; i++) {
        acc = gfAdd(acc, gfMul(used[i].data[byteIdx], lagrangeWeights[i]))
      }
      secret[byteIdx] = acc
    }

    return secret
  } finally {
    for (const item of parsed) {
      item.data.fill(0)
    }
  }
}

/**
 * 将单个 32 字节存量 XOR 分片（支持 64 位十六进制或 Base64）解码为缓冲区。
 * @param share 分片编码文本。
 * @returns 32 字节分片缓冲区。
 * @throws 当分片格式或解码长度不是 32 字节时抛错。
 */
export function decodeRawShare(share: string): Buffer {
  if (typeof share !== 'string' || !share.trim()) {
    throw new KeyVaultError('XOR 分片不能为空', 'INVALID_XOR_SHARE')
  }
  const trimmed = share.trim()
  let buf: Buffer
  if (HEX_64_PATTERN.test(trimmed)) {
    buf = Buffer.from(trimmed, 'hex')
  } else {
    buf = Buffer.from(trimmed, 'base64')
    // 严格校验规范 Base64，避免静默忽略非法字符。
    if (
      buf.length !== 32 ||
      buf.toString('base64').replace(/=+$/, '') !== trimmed.replace(/=+$/, '')
    ) {
      buf.fill(0)
      throw new KeyVaultError(
        'XOR 分片须为 64 位十六进制或 32 字节标准 Base64',
        'INVALID_XOR_SHARE'
      )
    }
  }

  if (buf.length !== 32) {
    buf.fill(0)
    throw new KeyVaultError('XOR 分片长度必须为 32 字节（256 位）', 'INVALID_XOR_SHARE')
  }
  return buf
}

/**
 * 将 32 字节密钥按位拆分为 3 个等长 3-of-3 XOR 分片（Base64 编码）。
 * @param secret 32 字节主密钥。
 * @returns 3 个 Base64 编码的 XOR 分片。
 * @throws 当密钥长度不是 32 字节时抛错。
 */
export function splitXor3(secret: Buffer): string[] {
  if (!Buffer.isBuffer(secret) || secret.length !== 32) {
    throw new KeyVaultError('XOR 拆分仅支持 32 字节（256 位）密钥', 'INVALID_KEY')
  }

  const s1 = crypto.randomBytes(32)
  const s2 = crypto.randomBytes(32)
  const s3 = Buffer.alloc(32)
  try {
    for (let i = 0; i < 32; i++) {
      s3[i] = secret[i] ^ s1[i] ^ s2[i]
    }
    return [s1.toString('base64'), s2.toString('base64'), s3.toString('base64')]
  } finally {
    s1.fill(0)
    s2.fill(0)
    s3.fill(0)
  }
}

/**
 * 将 3 个 32 字节 XOR 分片按位异或还原出 256 位主密钥。
 * @param shares 恰好 3 个 XOR 分片字符串。
 * @returns 还原出的 32 字节主密钥缓冲区。
 * @throws 当分片数量不是 3 个或格式非法时抛错。
 */
export function combineXor3(shares: string[]): Buffer {
  if (!Array.isArray(shares) || shares.length !== 3) {
    throw new KeyVaultError('XOR 3-of-3 模式必须提供恰好 3 个分片', 'INVALID_XOR_SHARE_COUNT')
  }

  const decoded = shares.map((item) => decodeRawShare(item))
  try {
    const secret = Buffer.alloc(32)
    for (let i = 0; i < 32; i++) {
      secret[i] = decoded[0][i] ^ decoded[1][i] ^ decoded[2][i]
    }
    return secret
  } finally {
    for (const buf of decoded) {
      buf.fill(0)
    }
  }
}

/**
 * 根据分片前缀自动路由 Shamir 或存量 3-of-3 XOR 还原 256 位主密钥。
 * @param shares 分片数组（允许带空白项，内部先清洗过滤空值）。
 * @returns 识别出的分片模式及 32 字节主密钥缓冲区。
 * @throws 当分片为空、混用格式或还原失败时抛错。
 */
export function reconstructKeyAuto(shares: string[]): {
  mode: 'shamir-3of5' | 'xor-3of3'
  key: Buffer
} {
  const normalized = Array.isArray(shares)
    ? shares.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean)
    : []
  if (normalized.length === 0) {
    throw new KeyVaultError('请至少输入需要拼装的密钥分片', 'INSUFFICIENT_SHARES')
  }

  const shamirCount = normalized.filter((item) => isShamirShare(item)).length
  if (shamirCount > 0 && shamirCount !== normalized.length) {
    throw new KeyVaultError('禁止混用 Shamir 分片与存量 XOR 分片', 'MIXED_SHARE_FORMATS')
  }

  if (shamirCount > 0) {
    const key = combineShamir(normalized)
    if (key.length !== 32) {
      key.fill(0)
      throw new KeyVaultError('还原得到的密钥长度不是 32 字节', 'INVALID_KEY')
    }
    return { mode: 'shamir-3of5', key }
  }

  const key = combineXor3(normalized)
  return { mode: 'xor-3of3', key }
}

/**
 * 将存量 3-of-3 XOR 分片无损重拆为 Shamir 3-of-5 分片，并在内存中做逐比特等效自检。
 * @param xorShares 3 个存量 XOR 分片。
 * @returns 新生成的 5 个 Shamir 分片与 8 位小写十六进制密钥指纹。
 * @throws 当 XOR 分片无效或自检未通过时抛错。
 */
export function convertXor3ToShamir3of5(xorShares: string[]): {
  shares: string[]
  fingerprint: string
} {
  const originalKey = combineXor3(xorShares)
  let shamirShares: string[] = []
  let checkA: Buffer | null = null
  let checkB: Buffer | null = null

  try {
    shamirShares = splitShamir(originalKey, 5, 3)
    // 抽检前 3 片与后 3 片两组互异组合，保证无损还原。
    checkA = combineShamir(shamirShares.slice(0, 3))
    checkB = combineShamir(shamirShares.slice(2, 5))
    if (!originalKey.equals(checkA) || !originalKey.equals(checkB)) {
      throw new KeyVaultError('XOR 转 Shamir 逐比特一致性自检失败', 'CONVERSION_SELF_CHECK_FAILED')
    }

    const fingerprint = crypto.createHash('sha256').update(originalKey).digest('hex').slice(0, 8)
    return { shares: shamirShares, fingerprint }
  } finally {
    originalKey.fill(0)
    checkA?.fill(0)
    checkB?.fill(0)
  }
}
