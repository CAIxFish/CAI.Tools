#!/usr/bin/env node
/**
 * CAI.Tools 离线密钥保险箱 (.kvault) 零依赖应急解密脚本。
 * 即使多年后未安装 CAI.Tools，也可直接通过 Node.js 还原全部明文台账 JSON。
 *
 * 用法示例：
 *   node decrypt-kvault.mjs ./team-backup.kvault --password "<主密码>"
 *   node decrypt-kvault.mjs ./team-backup.kvault --password "<主密码>" --keyfile ./vault.kvkey
 *   node decrypt-kvault.mjs ./team-backup.kvault --shares "SHAMIR1:2-3:1:..." "SHAMIR1:2-3:2:..."
 *   node decrypt-kvault.mjs ./team-backup.kvault --password "<主密码>" --out ./recovered.json
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

const ARCHIVE_FORMAT = 'cai-key-vault-archive'
const KEY_CHECK_PLAINTEXT = 'cai-key-vault:key-check:v1'
const KEYFILE_2FA_INFO = 'cai-key-vault:kek-2fa:v2'
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024
const MAX_KEYFILE_BYTES = 1024 * 1024
const SHAMIR_SHARE_PATTERN = /^SHAMIR1:(\d+)-(\d+):(\d+):([A-Za-z0-9+/=_-]+)$/

/**
 * 在 GF(2^8)（AES 不可约多项式 0x11b）中执行无分支常数时间乘法。
 * @param {number} a 左操作数。
 * @param {number} b 右操作数。
 * @returns {number} 有限域乘法结果。
 */
function gfMul(a, b) {
  let left = a & 0xff
  let right = b & 0xff
  let result = 0
  for (let bit = 0; bit < 8; bit++) {
    // 仅使用位掩码累加部分积，避免条件分支。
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
 * 计算 GF(2^8) 非零元素的乘法逆元（a^254）。
 * @param {number} a 非零字节值。
 * @returns {number} 逆元字节值。
 */
function gfInv(a) {
  const value = a & 0xff
  if (value === 0) {
    throw new Error('GF(2^8) 有限域中 0 不存在乘法逆元')
  }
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

/**
 * 组合 SHAMIR1 格式分片还原 256 位保险箱主密钥，并在存在额外分片时执行一致性校验。
 * @param {string[]} shares 不少于门限数量的 SHAMIR1 分片。
 * @returns {Buffer} 还原出的 32 字节密钥缓冲区。
 */
function combineShamirShares(shares) {
  if (!Array.isArray(shares) || shares.length === 0) {
    throw new Error('请提供至少一组 Shamir 分片')
  }

  const parsed = shares.map((raw) => {
    const match = SHAMIR_SHARE_PATTERN.exec(String(raw).trim())
    if (!match) {
      throw new Error('Shamir 分片格式无效，应为 SHAMIR1:<门限>-<总数>:<序号>:<载荷>')
    }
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
      throw new Error('Shamir 分片头部门限或序号无效')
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
      if (seen.has(item.index)) {
        throw new Error(`存在重复的分片序号 #${item.index}`)
      }
      seen.add(item.index)
    }
    if (parsed.length < threshold) {
      throw new Error(`分片数量不足：需要至少 ${threshold} 片，当前仅提供 ${parsed.length} 片`)
    }

    // 存在多余分片时，利用前 threshold 片插值多项式逐一校验额外分片是否一致。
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
          for (let i = 0; i < used.length; i++) {
            acc ^= gfMul(used[i].data[b], evalWeights[i])
          }
          expectedBuf[b] = acc
        }
        if (!crypto.timingSafeEqual(expectedBuf, extra.data)) {
          throw new Error(`Shamir 额外分片 #${extra.index} 校验不一致，可能已损坏或被篡改`)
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
      for (let i = 0; i < used.length; i++) {
        acc ^= gfMul(used[i].data[b], weights[i])
      }
      secret[b] = acc
    }
    return secret
  } finally {
    for (const item of parsed) item.data.fill(0)
  }
}

/**
 * 校验 .kvault 中的 scrypt KDF 参数是否在安全边界内。
 * @param {object} kdf 归档文件中的 kdf 配置对象。
 * @returns {object} 校验通过的 KDF 参数对象。
 */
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
  const saltBuf = Buffer.from(salt, 'base64')
  if (saltBuf.length < 8) {
    throw new Error('保险箱 KDF salt 长度不足 8 字节')
  }
  return kdf
}

/**
 * 计算 .kvault v2 规范化文件头 SHA-256 摘要，用于绑定所有加密载荷的 AAD。
 * @param {object} archive 解析后的保险箱归档对象。
 * @returns {string} 64 位小写十六进制摘要。
 */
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

/**
 * 读取 Keyfile 文件原文并计算 32 字节 SHA-256 摘要，随后清零原始文件缓冲区。
 * @param {string} keyfilePath Keyfile 文件路径。
 * @returns {Buffer} 32 字节 SHA-256 摘要缓冲区。
 */
function readKeyfileDigest(keyfilePath) {
  const trimmed = typeof keyfilePath === 'string' ? keyfilePath.trim() : ''
  if (!trimmed) {
    throw new Error('请提供有效的 --keyfile 密钥文件路径')
  }
  const resolved = path.resolve(trimmed)
  let stat
  try {
    stat = fs.statSync(resolved)
  } catch {
    throw new Error(`找不到 Keyfile 文件: ${resolved}`)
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

/**
 * 使用 AES-256-GCM 解密单个密文载荷。
 * @param {Buffer} key 32 字节密钥。
 * @param {{ iv: string, authTag: string, ciphertext: string }} blob 密文载荷。
 * @param {string} aad 关联认证数据。
 * @returns {Buffer} 明文缓冲区。
 */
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

/**
 * 使用 scrypt 参数从主密码派生 32 字节 KEK。
 * @param {string} password 主密码。
 * @param {{ salt: string, N: number, r: number, p: number, keyLen: number, maxmem: number }} kdf KDF 参数。
 * @returns {Promise<Buffer>} 派生密钥。
 */
function deriveScryptKey(password, kdf) {
  validateScryptParams(kdf)
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      Buffer.from(kdf.salt, 'base64'),
      kdf.keyLen,
      { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: kdf.maxmem },
      (err, derived) => {
        if (err) reject(err)
        else resolve(Buffer.from(derived))
      }
    )
  })
}

/**
 * 解密解析后的 .kvault 保险箱对象（兼容 v1 与 v2）并返回明文载荷。
 * @param {object} archive 解析后的 .kvault JSON 对象。
 * @param {{ password?: string, keyfilePath?: string, shares?: string[] }} credentials 解密凭据。
 * @returns {Promise<object>} 解密后的保险箱载荷对象。
 */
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

  // v2 归档将文件头摘要绑定进所有密文槽位的 AAD，防止头字段降级或篡改。
  const headerDigest = archive.version === 2 ? computeArchiveHeaderDigest(archive) : ''
  const passwordSlotAad =
    archive.version === 2
      ? `cai-key-vault:slot:password:v2:${archive.vaultId}:${headerDigest}`
      : `cai-key-vault:slot:password:v1:${archive.vaultId}`
  const keyCheckAad =
    archive.version === 2
      ? `cai-key-vault:key-check:v2:${archive.vaultId}:${headerDigest}`
      : `cai-key-vault:key-check:v1:${archive.vaultId}`
  const payloadAad =
    archive.version === 2
      ? `cai-key-vault:payload:v2:${archive.vaultId}:${archive.unlockMode}:${headerDigest}`
      : `cai-key-vault:payload:v1:${archive.vaultId}:${archive.unlockMode}`

  let vaultKey = null
  try {
    if (archive.unlockMode === 'password') {
      if (!credentials?.password) {
        throw new Error('该保险箱使用主密码保护，请提供 --password')
      }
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
        if (kek !== passwordKek) {
          kek.fill(0)
        }
      }
    } else if (archive.unlockMode === 'shamir-2of3') {
      if (!Array.isArray(credentials?.shares) || credentials.shares.length < 2) {
        throw new Error('该保险箱使用 2-of-3 多人共管解锁，请提供至少 2 份 --shares 分片')
      }
      vaultKey = combineShamirShares(credentials.shares)
    } else {
      throw new Error(`不支持的解锁模式: ${archive.unlockMode}`)
    }

    // 使用常数时间比较验证解密哨兵明文。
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
    if (!checkMatched) {
      throw new Error('主密钥校验失败，凭据不正确或文件已损坏')
    }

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

/**
 * 解析命令行参数并执行离线应急解密。
 * @param {string[]} argv 命令行参数列表（不含 node 与脚本路径）。
 * @returns {Promise<void>} 执行完成的 Promise。
 */
async function runCli(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(
      '用法: node decrypt-kvault.mjs <file.kvault> [--password <pwd> [--keyfile <path>] | --shares <s1> <s2>] [--out <file.json>]'
    )
    return
  }

  const filePath = argv[0]
  let password = ''
  let keyfilePath = ''
  const shares = []
  let outPath = ''

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--password' && argv[i + 1]) {
      password = argv[++i]
    } else if (arg === '--keyfile' && argv[i + 1]) {
      keyfilePath = argv[++i]
    } else if (arg === '--out' && argv[i + 1]) {
      outPath = argv[++i]
    } else if (arg === '--shares') {
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        shares.push(argv[++i])
      }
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
  const formatted = JSON.stringify(
    {
      vaultId: archive.vaultId,
      vaultName: archive.vaultName,
      unlockMode: archive.unlockMode,
      exportedAt: new Date().toISOString(),
      ...payload
    },
    null,
    2
  )

  if (outPath) {
    fs.writeFileSync(path.resolve(outPath), formatted, { encoding: 'utf8', mode: 0o600 })
    console.error(`已解密输出到: ${path.resolve(outPath)}`)
  } else {
    process.stdout.write(`${formatted}\n`)
  }
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error('解密失败:', error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
