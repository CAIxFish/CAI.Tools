import { inflateRawSync } from 'node:zlib'
import { readAgentResponse, type AgentFetch } from './agentHttp'

interface DirectoryEntry {
  compression: number
  size: number
  compressed: number
  offset: number
}

interface PackageIdentity {
  name: string
  architecture: string
  publisher: string
  version: string
}

const MAX_DIRECTORY = 2 * 1024 * 1024
const MAX_MANIFEST = 128 * 1024
const ZIP64_MARKER = 0xffffffff

/**
 * 读取目录中的 AppxManifest.xml 条目及其 ZIP64 扩展。
 * @param directory ZIP 中央目录。
 * @returns 清单的压缩方式、长度和文件偏移。
 * @throws 目录、长度或清单条目无效时抛错。
 */
function findManifest(directory: Buffer): DirectoryEntry {
  for (let cursor = 0; cursor + 46 <= directory.length; ) {
    if (directory.readUInt32LE(cursor) !== 0x02014b50) break
    const nameEnd = cursor + 46 + directory.readUInt16LE(cursor + 28)
    const extraEnd = nameEnd + directory.readUInt16LE(cursor + 30)
    const next = extraEnd + directory.readUInt16LE(cursor + 32)
    if (next > directory.length) break
    if (directory.toString('utf8', cursor + 46, nameEnd).toLowerCase() === 'appxmanifest.xml') {
      if (directory.readUInt16LE(cursor + 8) & 1) break
      const entry = {
        compression: directory.readUInt16LE(cursor + 10),
        size: directory.readUInt32LE(cursor + 24),
        compressed: directory.readUInt32LE(cursor + 20),
        offset: directory.readUInt32LE(cursor + 42)
      }
      const zip64Fields = (['size', 'compressed', 'offset'] as const).filter(
        (field) => entry[field] === ZIP64_MARKER
      )
      if (!zip64Fields.length) return entry

      // ZIP64 按原字段顺序存储被占位的偏移和大小。
      for (let extra = nameEnd; extra + 4 <= extraEnd; ) {
        const length = directory.readUInt16LE(extra + 2)
        const end = extra + 4 + length
        if (end > extraEnd) break
        if (directory.readUInt16LE(extra) === 1 && length >= zip64Fields.length * 8) {
          for (const [index, field] of zip64Fields.entries()) {
            entry[field] = Number(directory.readBigUInt64LE(extra + 4 + index * 8))
          }
          return entry
        }
        extra = end
      }
      break
    }
    cursor = next
  }
  throw new Error('MSIX 缺少有效应用清单')
}

/**
 * 从 MSIX 的有限 HTTP 字节范围读取包身份，支持 ZIP 与 ZIP64。
 * @param url 官方架构对应的 MSIX 地址。
 * @param fetcher 统一的 HTTP 请求方法。
 * @param signal 限制整轮读取时间并支持取消。
 * @returns 从应用清单读取的包名、发布者、架构和版本。
 * @throws 服务器不支持范围请求、包有变更或结构无效时抛错。
 */
export async function readChatGptMsixIdentity(
  url: string,
  fetcher: AgentFetch,
  signal: AbortSignal
): Promise<PackageIdentity> {
  const head = await fetcher(url, { method: 'HEAD', redirect: 'error', signal })
  const length = Number(head.headers.get('content-length'))
  const etag = head.headers.get('etag')
  if (!head.ok || !etag || etag.startsWith('W/') || !Number.isSafeInteger(length) || length < 22) {
    throw new Error('MSIX 下载源缺少有效的包长度或标识')
  }

  /**
   * 严格校验响应范围和 ETag，防止混用文件版本或下载整个安装包。
   * @param start 起始字节，包含该字节。
   * @param end 结束字节，包含该字节。
   * @returns 已核对长度的片段。
   * @throws 不支持指定范围、响应超量或文件发生变化时抛错。
   */
  async function range(start: number, end: number): Promise<Buffer> {
    const size = end - start + 1
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      end >= length ||
      size < 1 ||
      size > MAX_DIRECTORY
    ) {
      throw new Error('MSIX 字节范围超限')
    }
    const response = await fetcher(url, {
      redirect: 'error',
      headers: { Range: `bytes=${start}-${end}`, 'If-Match': etag!, 'Accept-Encoding': 'identity' },
      signal
    })
    if (
      response.status !== 206 ||
      response.headers.get('content-range') !== `bytes ${start}-${end}/${length}` ||
      response.headers.get('etag') !== etag
    ) {
      await response.body?.cancel().catch(() => {})
      throw new Error('MSIX 下载源未返回预期的字节范围')
    }
    const bytes = await readAgentResponse(response, size)
    if (bytes.length !== size) throw new Error('MSIX 响应长度不符')
    return bytes
  }

  // ZIP 的最大注释长度为 65535，只需读取文件尾部查找中央目录。
  const tailStart = Math.max(0, length - (65535 + 22))
  const tail = await range(tailStart, length - 1)
  let marker = tail.length - 22
  for (; marker >= 0; marker--) {
    if (
      tail.readUInt32LE(marker) === 0x06054b50 &&
      marker + 22 + tail.readUInt16LE(marker + 20) === tail.length
    )
      break
  }
  if (marker < 0 || tail.readUInt16LE(marker + 4) || tail.readUInt16LE(marker + 6)) {
    throw new Error('MSIX 中央目录无效')
  }
  let directoryLength = tail.readUInt32LE(marker + 12)
  let directoryStart = tail.readUInt32LE(marker + 16)
  let directoryLimit = tailStart + marker
  if (directoryLength === ZIP64_MARKER || directoryStart === ZIP64_MARKER) {
    const locator = marker - 20
    if (locator < 0 || tail.readUInt32LE(locator) !== 0x07064b50) {
      throw new Error('MSIX 缺少 ZIP64 定位记录')
    }
    const offset = Number(tail.readBigUInt64LE(locator + 8))
    if (!Number.isSafeInteger(offset) || offset + 56 > tailStart + locator) {
      throw new Error('MSIX ZIP64 定位超限')
    }
    const zip64 =
      offset < tailStart
        ? await range(offset, offset + 55)
        : tail.subarray(offset - tailStart, offset - tailStart + 56)
    if (zip64.readUInt32LE() !== 0x06064b50 || zip64.readUInt32LE(16) || zip64.readUInt32LE(20)) {
      throw new Error('MSIX ZIP64 目录无效')
    }
    directoryLength = Number(zip64.readBigUInt64LE(40))
    directoryStart = Number(zip64.readBigUInt64LE(48))
    directoryLimit = offset
  }
  const directoryEnd = directoryStart + directoryLength
  if (
    !Number.isSafeInteger(directoryEnd) ||
    directoryEnd > directoryLimit ||
    directoryLength < 46 ||
    directoryLength > MAX_DIRECTORY
  ) {
    throw new Error('MSIX 中央目录范围无效')
  }
  // 复用已经读取的文件尾部，避免重复请求中央目录。
  const fromTail = tail.subarray(
    Math.max(0, directoryStart - tailStart),
    Math.max(0, directoryEnd - tailStart)
  )
  const directory =
    directoryStart < tailStart
      ? Buffer.concat([
          await range(directoryStart, Math.min(tailStart, directoryEnd) - 1),
          fromTail
        ])
      : fromTail
  const entry = findManifest(directory)
  if (
    entry.size < 1 ||
    entry.size > MAX_MANIFEST ||
    entry.compressed < 1 ||
    entry.compressed > MAX_MANIFEST ||
    !Number.isSafeInteger(entry.offset) ||
    entry.offset + 30 >= directoryStart
  )
    throw new Error('MSIX 应用清单范围无效')
  const local = await range(entry.offset, entry.offset + 29)
  if (local.readUInt32LE() !== 0x04034b50 || local.readUInt16LE(8) !== entry.compression) {
    throw new Error('MSIX 应用清单标头无效')
  }
  const start = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
  if (start + entry.compressed > directoryStart) throw new Error('MSIX 应用清单数据超限')
  const compressed = await range(start, start + entry.compressed - 1)
  const uncompressed =
    entry.compression === 8
      ? inflateRawSync(compressed, { maxOutputLength: MAX_MANIFEST })
      : entry.compression === 0
        ? compressed
        : null
  if (uncompressed?.length !== entry.size) throw new Error('MSIX 应用清单长度无效')

  // 仅提取官方包清单的 Identity 属性，不解析 XML 外部实体。
  const identity = /<Identity\s+([^>]+)>/.exec(uncompressed.toString('utf8'))?.[1] ?? ''
  const attributes = Object.fromEntries(
    Array.from(identity.matchAll(/(?:^|\s)([A-Za-z]+)\s*=\s*["']([^"']+)["']/g), (match) => [
      match[1],
      match[2]
    ])
  )
  if (
    !attributes.Name ||
    !attributes.Publisher ||
    !attributes.ProcessorArchitecture ||
    !attributes.Version
  ) {
    throw new Error('MSIX 包身份字段不完整')
  }
  return {
    name: attributes.Name,
    architecture: attributes.ProcessorArchitecture,
    publisher: attributes.Publisher,
    version: attributes.Version
  }
}
