import vm from 'node:vm'

const REGEX_STEP_TIMEOUT_MS = 1500
const MAX_FLOW_STEPS = 12

/**
 * 支持内置字符串处理流执行的全部确定性工具名称。
 */
export const BUILTIN_FLOW_TOOL_NAMES = [
  'comma-to-lines',
  'lines-to-comma',
  'remove-newlines',
  'unique-lines',
  'sql',
  'lines',
  'join',
  'case',
  'unicode',
  'replace',
  'extract',
  'url',
  'base64',
  'json',
  'json-format',
  'url-query',
  'timestamp-utc'
] as const

export type BuiltinFlowToolName = (typeof BUILTIN_FLOW_TOOL_NAMES)[number]

/**
 * 单个字符串处理步骤配置。
 */
export interface FlowStepInput {
  id?: string
  tool: string
  options?: Record<string, unknown>
}

/**
 * 已保存的常用处理流元数据。
 */
export interface SavedFlowPreset {
  id: string
  name: string
  steps: FlowStepInput[]
}

/**
 * 校验输入字符串不包含孤立 UTF-16 代理项，避免编码失真。
 * @param text 待校验文本。
 * @returns 原文本。
 * @throws 包含孤立代理项时抛出错误。
 */
function validateSurrogates(text: string): string {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error('文本包含未配对的 Unicode 高代理项')
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Error('文本包含未配对的 Unicode 低代理项')
    }
  }
  return text
}

/**
 * 按行或制表符拆项并可选去空格和去重。
 * @param text 原始文本。
 * @param options 拆项选项。
 * @returns 清理后的项列表。
 */
function cleanLines(
  text: string,
  options: { trim?: boolean; unique?: boolean; splitTabs?: boolean } = {}
): string[] {
  const lines = text === '' ? [] : text.split(options.splitTabs ? /\r\n|[\r\n\t]/ : /\r\n|[\r\n]/)
  const seen = new Set<string>()
  const values: string[] = []
  for (const line of lines) {
    const value = options.trim === false ? line : line.trim()
    if (!value.trim()) continue
    if (options.unique && seen.has(value)) continue
    seen.add(value)
    values.push(value)
  }
  return values
}

/**
 * 生成 SQL IN 列表文本，保持大整数和前导零编码不被浮点化。
 * @param text 多行或制表符分隔的文本。
 * @param options SQL 类型与清理选项。
 * @returns SQL 列表输出文本。
 * @throws 模式不支持或纯数字模式存在非数字项时抛出错误。
 */
function buildSqlList(text: string, options: Record<string, unknown> = {}): string {
  const mode = typeof options.mode === 'string' ? options.mode : 'auto'
  if (!['auto', 'text', 'number'].includes(mode)) {
    throw new Error('不支持的 SQL 类型模式')
  }
  const values = cleanLines(text, {
    trim: options.trim !== false,
    unique: options.unique !== false,
    splitTabs: true
  })
  const formatted = values.map((value) => {
    const numeric = /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)
    if (mode === 'number' && !numeric) {
      throw new Error('存在非普通数字或前导零编号，请使用自动识别或全部文本')
    }
    return mode !== 'text' && numeric ? value : `'${value.replace(/'/g, "''")}'`
  })
  const joined = formatted.join(',')
  return options.wrap === true && joined ? `(${joined})` : joined
}

/**
 * 按每行拆分驼峰、缩写和分隔符后转换命名或大小写。
 * @param text 原始文本。
 * @param mode 目标大小写或命名风格。
 * @returns 转换后的文本。
 * @throws 命名模式非法时抛出错误。
 */
function convertCase(text: string, mode: string): string {
  if (mode === 'lower') return text.toLowerCase()
  if (mode === 'upper') return text.toUpperCase()
  if (!['pascal', 'camel', 'snake', 'kebab'].includes(mode)) {
    throw new Error('不支持的命名模式')
  }
  return text
    .split(/\r\n|[\r\n]/)
    .map((line) => {
      const words =
        line
          .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
          .replace(/([a-z\d])([A-Z])/g, '$1 $2')
          .match(/[\p{L}\p{N}]+/gu) || []
      const lower = words.map((word) => word.toLowerCase())
      if (mode === 'snake' || mode === 'kebab') return lower.join(mode === 'snake' ? '_' : '-')
      return lower
        .map((word, index) =>
          mode === 'camel' && index === 0 ? word : word.charAt(0).toUpperCase() + word.slice(1)
        )
        .join('')
    })
    .join('\n')
}

/**
 * 解码 `\uXXXX`、`\\u{...}` 与 `U+...` Unicode 转义。
 * @param text 含转义序列的文本。
 * @returns 解码后的文本。
 * @throws 转义语法或码点范围非法时抛出错误。
 */
function decodeUnicode(text: string): string {
  const decoded = text.replace(/\\u(?:\{[^}]*\}?|[\s\S]{0,4})|\bU\+[0-9a-z]+/gi, (token) => {
    let digits: string
    let codePoint = false
    if (/^U\+/i.test(token)) {
      digits = token.slice(2)
      codePoint = true
      if (!/^[\da-f]{4,6}$/i.test(digits)) throw new Error('U+ 码点需要 4–6 位十六进制数字')
    } else if (token.startsWith('\\u{') || token.startsWith('\\U{')) {
      if (!/^\\u\{[\da-f]{1,6}\}$/i.test(token)) throw new Error('Unicode 花括号码点格式不正确')
      digits = token.slice(3, -1)
      codePoint = true
    } else {
      if (!/^\\u[\da-f]{4}$/i.test(token)) throw new Error('Unicode 转义需要 4 位十六进制数字')
      digits = token.slice(2)
    }
    const point = Number.parseInt(digits, 16)
    if (point > 0x10ffff || (codePoint && point >= 0xd800 && point <= 0xdfff)) {
      throw new Error('Unicode 码点无效或超出范围')
    }
    return String.fromCodePoint(point)
  })
  return validateSurrogates(decoded)
}

/**
 * 将非 ASCII 字符编码为 `\uXXXX` 转义。
 * @param text 原始文本。
 * @returns 编码后的文本。
 */
function encodeUnicode(text: string): string {
  validateSurrogates(text)
  return text.replace(
    /[\u0080-\uffff]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
}

/**
 * 解析分隔符中的基础排版转义（\n / \r / \t / \\）。
 * @param value 原始分隔符字符串。
 * @returns 解释后的分隔符。
 */
function decodeSeparator(value: string): string {
  const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', '\\': '\\' }
  return value.replace(/\\([nrt\\])/g, (_match, ch: string) => escapes[ch] ?? ch)
}

/**
 * 按分隔符拆项并拼接前后缀。
 * @param text 原始文本。
 * @param options 拼接选项。
 * @returns 拼接结果文本。
 */
function joinText(text: string, options: Record<string, unknown> = {}): string {
  const input = typeof options.input === 'string' ? options.input : 'newline'
  const delimiters: Record<string, string | RegExp> = {
    newline: /\r\n|[\r\n]/,
    comma: ',',
    semicolon: ';',
    tab: '\t'
  }
  let delimiter: string | RegExp
  if (input === 'custom') {
    delimiter = decodeSeparator(typeof options.delimiter === 'string' ? options.delimiter : '')
    if (!delimiter) throw new Error('自定义输入分隔符不能为空')
  } else {
    if (!Object.hasOwn(delimiters, input)) throw new Error('不支持的输入分隔方式')
    delimiter = delimiters[input]
  }
  const values: string[] = []
  const seen = new Set<string>()
  const trim = options.trim !== false
  const unique = options.unique === true
  const prefix = typeof options.prefix === 'string' ? options.prefix : ''
  const suffix = typeof options.suffix === 'string' ? options.suffix : ''

  for (const item of text === '' ? [] : text.split(delimiter)) {
    const value = trim ? item.trim() : item
    if (!value.trim()) continue
    if (unique && seen.has(value)) continue
    seen.add(value)
    values.push(`${prefix}${value}${suffix}`)
  }
  const separator = decodeSeparator(typeof options.separator === 'string' ? options.separator : ',')
  return values.join(separator)
}

/**
 * 解析字符串中的十进制数字，供精确数字排序使用。
 * @param value 原始行文本。
 * @returns 拆解后的符号、整数部与小数部。
 */
function decimalParts(value: string): { negative: boolean; integer: string; fraction: string } {
  const text = value.trim()
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
    throw new Error('数字排序仅支持普通十进制数字')
  }
  const [whole, decimal = ''] = text.replace(/^[+-]/, '').split('.')
  const integer = whole.replace(/^0+/, '') || '0'
  const fraction = decimal.replace(/0+$/, '')
  return {
    negative: text.startsWith('-') && (integer !== '0' || fraction !== ''),
    integer,
    fraction
  }
}

/**
 * 对多行文本执行清理、筛选与排序。
 * @param text 原始多行文本。
 * @param options 行整理配置。
 * @returns 整理后的多行文本。
 */
function organizeLines(text: string, options: Record<string, unknown> = {}): string {
  const sort = typeof options.sort === 'string' ? options.sort : 'original'
  const filter = typeof options.filter === 'string' ? options.filter : 'include'
  if (!['original', 'text', 'number', 'natural'].includes(sort)) {
    throw new Error('不支持的排序方式')
  }
  if (!['include', 'exclude'].includes(filter)) {
    throw new Error('不支持的筛选方式')
  }
  let values = cleanLines(text, {
    trim: options.trim !== false,
    unique: options.unique !== false
  })
  const keyword = typeof options.keyword === 'string' ? options.keyword : ''
  const ignoreCase = options.ignoreCase === true
  const needle = ignoreCase ? keyword.toLowerCase() : keyword
  if (keyword) {
    values = values.filter((value) => {
      const haystack = ignoreCase ? value.toLowerCase() : value
      const matches = haystack.includes(needle)
      return filter === 'exclude' ? !matches : matches
    })
  }
  if (sort === 'number') {
    values = values
      .map((value) => ({ value, parts: decimalParts(value) }))
      .sort((left, right) => {
        if (left.parts.negative !== right.parts.negative) return left.parts.negative ? -1 : 1
        const sign = left.parts.negative ? -1 : 1
        const lenDiff = left.parts.integer.length - right.parts.integer.length
        const intDiff =
          left.parts.integer < right.parts.integer
            ? -1
            : left.parts.integer > right.parts.integer
              ? 1
              : 0
        const fracDiff =
          left.parts.fraction < right.parts.fraction
            ? -1
            : left.parts.fraction > right.parts.fraction
              ? 1
              : 0
        return sign * (lenDiff || intDiff || fracDiff)
      })
      .map((item) => item.value)
  } else if (sort === 'natural') {
    const collator = new Intl.Collator('zh-CN', { numeric: true })
    values.sort(collator.compare)
  } else if (sort === 'text') {
    values.sort()
  }
  if (options.reverse === true) {
    values.reverse()
  }
  return values.join('\n')
}

/**
 * 在独立 VM 沙箱与严格超时限制下执行正则替换，防止恶意 ReDoS 拖死主进程。
 * @param text 原始文本。
 * @param options 查找与替换选项。
 * @returns 替换结果文本。
 * @throws 正则语法错误或超时时抛出错误。
 */
function replaceTextWithTimeout(text: string, options: Record<string, unknown> = {}): string {
  const decodeNewlines = (val: string): string =>
    val.replace(/\\([nr\\])/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch === 'r' ? '\r' : '\\'))

  let search = typeof options.search === 'string' ? options.search : ''
  let replacement = typeof options.replacement === 'string' ? options.replacement : ''
  if (!search) return text

  const useRegex = options.regex === true
  if (options.interpretNewlines === true) {
    if (!useRegex) search = decodeNewlines(search)
    replacement = decodeNewlines(replacement)
  }

  if (!useRegex) {
    const literalPattern = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const flags = `${options.all === false ? '' : 'g'}${options.ignoreCase === true ? 'i' : ''}${options.multiline === true ? 'm' : ''}`
    return text.replace(new RegExp(literalPattern, flags), () => replacement)
  }

  const flags = `${options.all === false ? '' : 'g'}${options.ignoreCase === true ? 'i' : ''}${options.multiline === true ? 'm' : ''}`
  try {
    new RegExp(search, flags)
  } catch {
    throw new Error('正则表达式无效，请检查括号、转义和字符范围')
  }

  try {
    return vm.runInNewContext(
      'text.replace(new RegExp(pattern, flags), replacement)',
      { text, pattern: search, flags, replacement },
      { timeout: REGEX_STEP_TIMEOUT_MS }
    ) as string
  } catch (error) {
    if (error instanceof Error && error.message.includes('timed out')) {
      throw new Error('正则替换超时，请简化表达式后重试')
    }
    throw error
  }
}

/**
 * 在独立 VM 沙箱与超时限制下执行正则提取。
 * @param text 原始文本。
 * @param options 正则模式与捕获组设置。
 * @returns 换行分隔的提取结果。
 * @throws 正则语法错误或超时时抛出错误。
 */
function extractMatchesWithTimeout(text: string, options: Record<string, unknown> = {}): string {
  const pattern = typeof options.pattern === 'string' ? options.pattern : ''
  if (!pattern) return ''
  const capture = options.capture === true

  try {
    new RegExp(pattern, 'g')
  } catch {
    throw new Error('正则表达式无效，请检查括号、转义和字符范围')
  }

  try {
    return vm.runInNewContext(
      `(() => {
        const expr = new RegExp(pattern, 'g');
        const values = [];
        for (const match of text.matchAll(expr)) {
          const val = match[capture ? 1 : 0];
          if (val) values.push(val);
        }
        return values.join('\\n');
      })()`,
      { text, pattern, capture },
      { timeout: REGEX_STEP_TIMEOUT_MS }
    ) as string
  } catch (error) {
    if (error instanceof Error && error.message.includes('timed out')) {
      throw new Error('正则提取超时，请简化表达式后重试')
    }
    throw error
  }
}

/**
 * 执行单个确定性字符串处理步骤。
 * @param text 当前步骤输入文本。
 * @param step 处理步骤配置（工具名与参数）。
 * @returns 步骤输出文本。
 * @throws 工具未知或参数非法时抛出错误。
 */
export function runFlowStep(text: string, step: FlowStepInput): string {
  const options = step.options ?? {}
  const lineEnding = /\r\n|[\r\n]/g

  switch (step.tool) {
    case 'comma-to-lines':
      return text.replace(/[,，]/g, '\n')
    case 'lines-to-comma':
      return text.replace(lineEnding, ',')
    case 'remove-newlines':
      return text.replace(lineEnding, '')
    case 'unique-lines':
      return [...new Set(text.split(lineEnding))].join('\n')
    case 'sql':
      return buildSqlList(text, options)
    case 'lines':
      return organizeLines(text, options)
    case 'join':
      return joinText(text, options)
    case 'case':
      return convertCase(text, typeof options.mode === 'string' ? options.mode : 'lower')
    case 'unicode':
      return options.mode === 'encode' ? encodeUnicode(text) : decodeUnicode(text)
    case 'replace':
      return replaceTextWithTimeout(text, options)
    case 'extract':
      return extractMatchesWithTimeout(text, options)
    case 'url': {
      const mode = typeof options.mode === 'string' ? options.mode : 'decode'
      if (mode !== 'encode' && mode !== 'decode') throw new Error('转换方向无效')
      if (text === '') return ''
      validateSurrogates(text)
      try {
        return mode === 'encode'
          ? encodeURIComponent(text)
          : decodeURIComponent(options.plusAsSpace === true ? text.replace(/\+/g, ' ') : text)
      } catch {
        throw new Error('URL 编码无效')
      }
    }
    case 'base64': {
      const mode = typeof options.mode === 'string' ? options.mode : 'decode'
      if (mode !== 'encode' && mode !== 'decode') throw new Error('转换方向无效')
      if (text === '') return ''
      if (mode === 'encode') {
        validateSurrogates(text)
        return Buffer.from(text, 'utf8').toString('base64')
      }
      const compact = text.replace(/[\t\n\v\f\r ]/g, '')
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 !== 0) {
        throw new Error('Base64 编码格式无效')
      }
      const decodedBytes = Buffer.from(compact, 'base64')
      try {
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(decodedBytes)
      } catch {
        throw new Error('Base64 解码结果不是有效 UTF-8 文本')
      }
    }
    case 'json': {
      const mode = typeof options.mode === 'string' ? options.mode : 'decode'
      if (mode !== 'encode' && mode !== 'decode') throw new Error('转换方向无效')
      if (text === '') return ''
      if (mode === 'encode') return JSON.stringify(text)
      const parsed = JSON.parse(text)
      if (typeof parsed !== 'string') {
        throw new Error('JSON 解码仅接受完整 JSON 字符串')
      }
      return parsed
    }
    case 'json-format': {
      const mode = typeof options.mode === 'string' ? options.mode : 'format'
      if (mode !== 'format' && mode !== 'compact') throw new Error('JSON 格式模式无效')
      if (!text.trim()) return ''
      const parsed = JSON.parse(text)
      return mode === 'compact' ? JSON.stringify(parsed) : JSON.stringify(parsed, null, 2)
    }
    case 'url-query': {
      const input = text.trim()
      if (!input) return ''
      validateSurrogates(input)
      let query = input.split('#', 1)[0]
      if (/^[a-z][a-z\d+.-]*:\/\//i.test(input)) {
        const parsedUrl = new URL(input)
        if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
          throw new Error('仅支持 HTTP(S) 网址或查询串')
        }
        query = parsedUrl.search
      } else if (!query.startsWith('?') && !query.includes('=')) {
        throw new Error('请输入有效网址或查询串')
      }
      const params = new Map<string, string | string[]>()
      for (const pair of query.replace(/^\?/, '').split('&')) {
        if (!pair) continue
        const sep = pair.indexOf('=')
        const key = decodeURIComponent((sep === -1 ? pair : pair.slice(0, sep)).replace(/\+/g, ' '))
        const val = sep === -1 ? '' : decodeURIComponent(pair.slice(sep + 1).replace(/\+/g, ' '))
        const prev = params.get(key)
        if (Array.isArray(prev)) prev.push(val)
        else params.set(key, prev === undefined ? val : [prev, val])
      }
      return JSON.stringify(Object.fromEntries(params), null, 2)
    }
    case 'timestamp-utc': {
      const input = text.trim()
      if (!input) return ''
      if (!/^[+-]?\d+$/.test(input)) throw new Error('请输入整数 Unix 时间戳')
      let unit = typeof options.unit === 'string' ? options.unit : 'auto'
      const digits = input.replace(/^[+-]/, '').length
      if (unit === 'auto') {
        if (digits !== 10 && digits !== 13) throw new Error('请选择秒或毫秒单位')
        unit = digits === 10 ? 'seconds' : 'milliseconds'
      }
      if (unit !== 'seconds' && unit !== 'milliseconds') throw new Error('时间戳单位无效')
      const ms = Number(input) * (unit === 'seconds' ? 1000 : 1)
      const date = new Date(ms)
      if (!Number.isSafeInteger(ms) || Number.isNaN(date.getTime())) {
        throw new Error('时间戳超出可表示的日期范围')
      }
      return date.toISOString()
    }
    default:
      throw new Error(`未知的处理流工具: ${step.tool}`)
  }
}

/**
 * 顺序执行多步骤确定性处理链。
 * @param text 起始原文。
 * @param steps 处理步骤数组（1 至 12 步）。
 * @returns 最终输出文本。
 * @throws 步骤为空、超过上限或任一步骤执行失败时抛出错误。
 */
export function runFlowChain(text: string, steps: FlowStepInput[]): string {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error('处理链至少需要包含一个步骤')
  }
  if (steps.length > MAX_FLOW_STEPS) {
    throw new Error(`单次处理链最多支持 ${MAX_FLOW_STEPS} 个步骤`)
  }
  let current = text
  for (const step of steps) {
    current = runFlowStep(current, step)
  }
  return current
}

/**
 * 只读解析 LMDB 中保存的 `string-flows-v1` 文档，提取合法的常用处理流列表。
 * @param rawDoc `PLUGIN/string-tools/string-flows-v1` 文档对象。
 * @returns 已保存的处理流预设列表。
 */
export function parseSavedFlowsDoc(rawDoc: unknown): SavedFlowPreset[] {
  if (!rawDoc || typeof rawDoc !== 'object') return []
  const rawData = (rawDoc as { data?: unknown }).data
  let parsed: unknown = rawData
  if (typeof rawData === 'string') {
    try {
      parsed = JSON.parse(rawData)
    } catch {
      return []
    }
  }
  if (!parsed || typeof parsed !== 'object') return []
  const favorites = (parsed as { favorites?: unknown }).favorites
  if (!Array.isArray(favorites)) return []

  const result: SavedFlowPreset[] = []
  for (const flow of favorites) {
    if (!flow || typeof flow !== 'object') continue
    const item = flow as { id?: unknown; name?: unknown; steps?: unknown }
    if (
      typeof item.id !== 'string' ||
      typeof item.name !== 'string' ||
      !Array.isArray(item.steps)
    ) {
      continue
    }
    const validSteps = item.steps.filter(
      (step): step is FlowStepInput =>
        Boolean(step) &&
        typeof step === 'object' &&
        typeof (step as FlowStepInput).tool === 'string'
    )
    if (validSteps.length > 0) {
      result.push({
        id: item.id,
        name: item.name,
        steps: validSteps
      })
    }
  }
  return result
}
