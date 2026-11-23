const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/**
 * 校验调用方选择的转换方向。
 * @param {string} mode 转换方向。
 * @returns {void} 无返回值。
 * @throws {Error} 方向不是 encode 或 decode 时抛出。
 */
function validateMode(mode) {
  if (mode !== 'encode' && mode !== 'decode') {
    throw new Error('转换方向无效，请选择编码或解码。')
  }
}

/**
 * 拒绝 UTF-8 无法无损表示的孤立代理项，避免编码时静默替换。
 * @param {string} text 待校验文本。
 * @returns {void} 无返回值。
 * @throws {Error} 文本包含孤立 Unicode 代理项时抛出。
 */
function validateUnicode(text) {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error('文本包含不完整的 Unicode 字符（孤立代理项），无法无损转换。')
      }
      index += 1
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Error('文本包含不完整的 Unicode 字符（孤立代理项），无法无损转换。')
    }
  }
}

/**
 * 按 URL 组件规则编码或仅解码一次；加号转空格需要显式启用。
 * @param {string} text 原始文本或 URL 编码文本。
 * @param {{mode?: string, plusAsSpace?: boolean}} options 转换方向与加号处理设置。
 * @returns {string} 转换后的文本，空输入仍为空。
 * @throws {Error} 方向无效、Unicode 不完整或 URL 百分号编码无效时抛出。
 */
export function convertUrl(text, { mode = 'decode', plusAsSpace = false } = {}) {
  validateMode(mode)
  if (text === '') return ''
  // 在原生编解码前拒绝孤立代理项，不允许原始文本中的坏字符漏过校验。
  validateUnicode(text)
  try {
    return mode === 'encode'
      ? encodeURIComponent(text)
      : decodeURIComponent(plusAsSpace ? text.replace(/\+/g, ' ') : text)
  } catch {
    throw new Error('URL 编码无效：请检查百分号转义和 UTF-8 字符是否完整。')
  }
}

/**
 * 将字节按 RFC 4648 标准字母表编码，分块收集输出以支持大文本。
 * @param {Uint8Array} bytes UTF-8 字节。
 * @returns {string} 带标准填充的 Base64 文本。
 */
function encodeBase64Bytes(bytes) {
  const chunks = []
  let chunk = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index]
    const hasSecond = index + 1 < bytes.length
    const hasThird = index + 2 < bytes.length
    const second = hasSecond ? bytes[index + 1] : 0
    const third = hasThird ? bytes[index + 2] : 0
    chunk +=
      BASE64_ALPHABET[first >> 2] +
      BASE64_ALPHABET[((first & 3) << 4) | (second >> 4)] +
      (hasSecond ? BASE64_ALPHABET[((second & 15) << 2) | (third >> 6)] : '=') +
      (hasThird ? BASE64_ALPHABET[third & 63] : '=')
    if (chunk.length >= 16384) {
      chunks.push(chunk)
      chunk = ''
    }
  }
  if (chunk) chunks.push(chunk)
  return chunks.join('')
}

/**
 * 校验标准 Base64 的字符、填充及尾部位，然后转换为字节。
 * @param {string} text 允许包含 ASCII 空白的 Base64 文本。
 * @returns {Uint8Array} 解码后的字节。
 * @throws {Error} 字符、长度、填充或尾部未使用位不合法时抛出。
 */
function decodeBase64Bytes(text) {
  // 仅移除 ASCII 空白，其他不可见字符仍必须接受格式校验。
  const compact = text.replace(/[\u0009-\u000d\u0020]/g, '')
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new Error('Base64 编码无效：只能使用标准字母表与末尾的 = 填充。')
  }
  const payload = compact.replace(/=+$/, '')
  const padding = compact.length - payload.length
  const remainder = payload.length % 4
  if (remainder === 1 || (padding > 0 && (compact.length % 4 !== 0 || padding !== 4 - remainder))) {
    throw new Error('Base64 编码无效：长度或 = 填充不正确。')
  }
  // 最后一个字符的未使用位必须为零；不能静默接受多个编码表示同一字节。
  const tail = BASE64_ALPHABET.indexOf(payload.at(-1) ?? 'A')
  if ((remainder === 2 && (tail & 15) !== 0) || (remainder === 3 && (tail & 3) !== 0)) {
    throw new Error('Base64 编码无效：末尾包含非规范的填充位。')
  }
  const bytes = new Uint8Array(Math.floor((payload.length * 6) / 8))
  let buffer = 0
  let bits = 0
  let offset = 0
  for (let index = 0; index < payload.length; index += 1) {
    buffer = (buffer << 6) | BASE64_ALPHABET.indexOf(payload[index])
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes[offset++] = (buffer >> bits) & 255
      buffer &= (1 << bits) - 1
    }
  }
  return bytes
}

/**
 * 在 UTF-8 文本与标准 Base64 之间转换，拒绝二进制及损坏编码。
 * @param {string} text 原始文本或 Base64 文本。
 * @param {{mode?: string}} options 转换方向。
 * @returns {string} 转换后的文本，空输入仍为空。
 * @throws {Error} 方向无效、Unicode 不完整、Base64 不规范或解码字节不是 UTF-8 时抛出。
 */
export function convertBase64(text, { mode = 'decode' } = {}) {
  validateMode(mode)
  if (text === '') return ''
  if (mode === 'encode') {
    // TextEncoder 会替换孤立代理项，先校验才能保证无损转换。
    validateUnicode(text)
    return encodeBase64Bytes(new TextEncoder().encode(text))
  }
  const bytes = decodeBase64Bytes(text)
  try {
    // fatal 拒绝二进制，ignoreBOM 保留文本原有的首个 U+FEFF。
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error('Base64 解码结果不是有效的 UTF-8 文本，可能是二进制数据或损坏内容。')
  }
}

/**
 * 在原始文本与完整的 JSON 字符串字面量之间转换。
 * @param {string} text 原始文本或包含双引号的 JSON 字符串。
 * @param {{mode?: string}} options 转换方向。
 * @returns {string} 编码后的完整字符串字面量，或解码后的字符串；空输入仍为空。
 * @throws {Error} 方向无效、JSON 语法无效或解析结果不是字符串时抛出。
 */
export function convertJsonString(text, { mode = 'decode' } = {}) {
  validateMode(mode)
  if (text === '') return ''
  if (mode === 'encode') return JSON.stringify(text)
  let result
  try {
    result = JSON.parse(text)
  } catch {
    throw new Error('JSON 字符串无效：请输入包含双引号的完整字符串，并检查转义字符。')
  }
  // JSON.parse 也接受对象和数字，必须限制为此工具承诺的字符串类型。
  if (typeof result !== 'string') {
    throw new Error('JSON 解码仅接受字符串，不接受对象、数组、数字、布尔值或 null。')
  }
  return result
}

/**
 * 将 HTTP(S) 网址或查询串转换成 JSON，重复键按顺序收集为数组。
 * @param {string} text 完整网址或查询串。
 * @returns {string} 格式化 JSON，空输入返回空文本。
 * @throws {Error} 网址、查询串或百分号编码无效时抛出。
 */
export function convertUrlQuery(text) {
  const input = text.trim()
  if (!input) return ''
  validateUnicode(input)

  // 完整网址只取查询组件，裸查询串按同样规则忽略片段。
  let query = input.split('#', 1)[0]
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(input)) {
    let url
    try {
      url = new URL(input)
    } catch {
      throw new Error('网址无效，请检查协议和主机名。')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      throw new Error('请输入 HTTP(S) 网址或查询串。')
    query = url.search
  } else if (!query.startsWith('?') && !query.includes('=')) {
    throw new Error('请输入 HTTP(S) 网址或查询串，例如 ?tag=api。')
  }

  const params = new Map()
  const decoding = { plusAsSpace: true }
  for (const pair of query.replace(/^\?/, '').split('&')) {
    if (!pair) continue
    // 在解码前切分，参数内的编码分隔符和后续等号都属于值。
    const separator = pair.indexOf('=')
    const key = convertUrl(separator === -1 ? pair : pair.slice(0, separator), decoding)
    const value = separator === -1 ? '' : convertUrl(pair.slice(separator + 1), decoding)
    const prior = params.get(key)
    if (Array.isArray(prior)) prior.push(value)
    else params.set(key, prior === undefined ? value : [prior, value])
  }
  return JSON.stringify(Object.fromEntries(params), null, 2)
}

/**
 * 将整数 Unix 时间戳转换为 ISO 8601 的 UTC 时间。
 * @param {string} text 待转换的整数时间戳。
 * @param {{unit?: 'auto'|'seconds'|'milliseconds'}} options 输入单位。
 * @returns {string} 带 Z 后缀的 UTC 时间，空输入返回空文本。
 * @throws {Error} 输入不是整数、单位不明确或超出日期范围时抛出。
 */
export function timestampToUtc(text, { unit = 'auto' } = {}) {
  const input = text.trim()
  if (!input) return ''
  if (!/^[+-]?\d+$/.test(input)) throw new Error('请输入整数 Unix 时间戳。')

  const digits = input.replace(/^[+-]/, '').length
  if (unit === 'auto') {
    // 自动模式只识别常见长度，短时间戳等有歧义的输入需要显式选择单位。
    if (digits !== 10 && digits !== 13) throw new Error('请选择秒或毫秒作为时间戳单位。')
    unit = digits === 10 ? 'seconds' : 'milliseconds'
  }
  if (unit !== 'seconds' && unit !== 'milliseconds') throw new Error('时间戳单位无效。')
  const milliseconds = Number(input) * (unit === 'seconds' ? 1000 : 1)
  const date = new Date(milliseconds)
  if (!Number.isSafeInteger(milliseconds) || Number.isNaN(date.getTime()))
    throw new Error('时间戳超出可表示的日期范围。')
  return date.toISOString()
}
