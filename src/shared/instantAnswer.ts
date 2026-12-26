/**
 * 搜索框万能即时答案引擎（纯函数、离线、零 eval）。
 * 支持安全数学计算、人民币大写、进制互转、常用单位换算、时间戳/日期互转、
 * 颜色预览与格式互转、UUID / 强密码生成、以及 5 段 / 6 段 Cron 中文语义解析与下次触发推算。
 */

export type InstantAnswerCategory =
  | 'calculator'
  | 'radix'
  | 'unit'
  | 'timestamp'
  | 'color'
  | 'generator'
  | 'cron'

/**
 * 可点击一键复制的副结果芯片。
 */
export interface InstantAnswerChip {
  label: string
  value: string
  copyValue: string
}

/**
 * 渲染在搜索结果顶部的即时答案卡片数据。
 */
export interface InstantAnswerResult {
  id: string
  category: InstantAnswerCategory
  categoryLabel: string
  /** 输入表达式或语义副标题。 */
  subtitle: string
  /** 主展示结果文本。 */
  primaryValue: string
  /** 按 Enter 或点击卡片主区域时写入剪贴板的文本。 */
  copyValue: string
  /** 颜色类答案携带的 CSS 预览色值。 */
  colorSwatch?: string
  /** 是否支持重新生成（如 UUID / 随机密码）。 */
  regenerable?: boolean
  /** 附加的可单独点击复制的衍生结果芯片。 */
  chips: InstantAnswerChip[]
}

/**
 * 求值时的外部环境参数（便于单元测试注入确定性时间与随机源）。
 */
export interface InstantAnswerContext {
  now?: Date
  randomBytes?: (length: number) => Uint8Array
}

const MAX_INPUT_LENGTH = 256

/**
 * 根据用户输入文本计算即时答案；无匹配时返回 null。
 * @param rawQuery 搜索框中的原始输入文本。
 * @param context 可选的时间与随机源上下文。
 * @returns 命中的即时答案对象；未命中时返回 null。
 */
export function evaluateInstantAnswer(
  rawQuery: string,
  context: InstantAnswerContext = {}
): InstantAnswerResult | null {
  const query = rawQuery.trim()
  if (!query || query.length > MAX_INPUT_LENGTH) return null

  const now = context.now ?? new Date()

  // 按最明确的特征优先匹配，避免普通应用名/拼音误触发。
  return (
    evaluateGenerator(query, context.randomBytes) ??
    evaluateColor(query) ??
    evaluateCron(query, now) ??
    evaluateTimestampOrDate(query, now) ??
    evaluateRadix(query) ??
    evaluateUnitConversion(query) ??
    evaluateCalculator(query)
  )
}

// ━━━ 1. UUID 与强密码生成 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * 匹配 UUID / 随机强密码即时生成指令。
 * @param query 已去首尾空白的输入。
 * @param randomBytes 可选随机字节源。
 * @returns 生成结果或 null。
 */
function evaluateGenerator(
  query: string,
  randomBytes?: (length: number) => Uint8Array
): InstantAnswerResult | null {
  const lower = query.toLowerCase()
  if (lower === 'uuid' || lower === 'guid') {
    const uuid = generateUuidV4(randomBytes)
    const compact = uuid.replace(/-/g, '')
    const upper = uuid.toUpperCase()
    return {
      id: `generator:uuid:${uuid}`,
      category: 'generator',
      categoryLabel: 'UUID 生成',
      subtitle: '加密安全随机 UUID v4（回车复制）',
      primaryValue: uuid,
      copyValue: uuid,
      regenerable: true,
      chips: [
        { label: '无短横线', value: compact, copyValue: compact },
        { label: '大写', value: upper, copyValue: upper }
      ]
    }
  }

  const pwdMatch = query.match(/^(?:pwd|password|随机密码)(?:\s+(\d{1,2}))?$/i)
  if (pwdMatch) {
    const requested = pwdMatch[1] ? Number(pwdMatch[1]) : 16
    const length = Math.min(64, Math.max(8, requested))
    const strong = generateSecurePassword(length, true, randomBytes)
    const alnum = generateSecurePassword(length, false, randomBytes)
    return {
      id: `generator:pwd:${length}:${strong}`,
      category: 'generator',
      categoryLabel: '随机密码',
      subtitle: `${length} 位加密安全强密码（支持 pwd 24 自定义长度）`,
      primaryValue: strong,
      copyValue: strong,
      regenerable: true,
      chips: [{ label: '仅字母数字', value: alnum, copyValue: alnum }]
    }
  }

  return null
}

/**
 * 获取加密安全随机字节数组。
 * @param length 字节数。
 * @param customRandomBytes 测试注入的随机源。
 * @returns 随机字节数组。
 */
function getRandomBytes(
  length: number,
  customRandomBytes?: (length: number) => Uint8Array
): Uint8Array {
  if (customRandomBytes) return customRandomBytes(length)
  const bytes = new Uint8Array(length)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
    return bytes
  }
  for (let i = 0; i < length; i++) {
    bytes[i] = Math.floor(Math.random() * 256)
  }
  return bytes
}

/**
 * 生成 RFC 4122 v4 UUID 字符串。
 * @param randomBytes 可选随机源。
 * @returns 标准小写 UUID 字符串。
 */
function generateUuidV4(randomBytes?: (length: number) => Uint8Array): string {
  const bytes = Uint8Array.from(getRandomBytes(16, randomBytes))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * 生成指定长度的安全随机密码。
 * @param length 密码长度。
 * @param includeSymbols 是否包含特殊符号。
 * @param randomBytes 可选随机源。
 * @returns 随机密码字符串。
 */
function generateSecurePassword(
  length: number,
  includeSymbols: boolean,
  randomBytes?: (length: number) => Uint8Array
): string {
  const charset = includeSymbols
    ? 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_+='
    : 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  const bytes = getRandomBytes(length, randomBytes)
  let out = ''
  for (let i = 0; i < length; i++) {
    out += charset[bytes[i] % charset.length]
  }
  return out
}

// ━━━ 2. 颜色预览与 HEX / RGB / HSL 互转 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * 匹配 HEX / RGB / RGBA / HSL / HSLA 颜色值并输出实时色块与多格式转换。
 * @param query 已去首尾空白的输入。
 * @returns 颜色答案卡片或 null。
 */
function evaluateColor(query: string): InstantAnswerResult | null {
  const parsed = parseCssColor(query)
  if (!parsed) return null

  const { r, g, b, a, inputFormat } = parsed
  const hex = formatHexColor(r, g, b, a)
  const rgb = a < 1 ? `rgba(${r}, ${g}, ${b}, ${roundDecimals(a, 2)})` : `rgb(${r}, ${g}, ${b})`
  const { h, s, l } = rgbToHsl(r, g, b)
  const hsl = a < 1 ? `hsla(${h}, ${s}%, ${l}%, ${roundDecimals(a, 2)})` : `hsl(${h}, ${s}%, ${l}%)`

  const primaryValue = inputFormat === 'hex' ? rgb : hex
  const chips: InstantAnswerChip[] = [
    { label: 'HEX', value: hex, copyValue: hex },
    { label: 'RGB', value: rgb, copyValue: rgb },
    { label: 'HSL', value: hsl, copyValue: hsl }
  ]

  return {
    id: `color:${hex}`,
    category: 'color',
    categoryLabel: '颜色转换',
    subtitle: `${query}（点击下方色值芯片可单独复制）`,
    primaryValue,
    copyValue: primaryValue,
    colorSwatch: rgb,
    chips
  }
}

/**
 * 解析常见 CSS 颜色表达式。
 * @param input 颜色字符串。
 * @returns RGB 与透明度分量，无法解析时返回 null。
 */
function parseCssColor(
  input: string
): { r: number; g: number; b: number; a: number; inputFormat: 'hex' | 'rgb' | 'hsl' } | null {
  const hexMatch = input.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i)
  if (hexMatch) {
    const raw = hexMatch[1]
    if (raw.length === 3 || raw.length === 4) {
      const r = parseInt(raw[0] + raw[0], 16)
      const g = parseInt(raw[1] + raw[1], 16)
      const b = parseInt(raw[2] + raw[2], 16)
      const a = raw.length === 4 ? parseInt(raw[3] + raw[3], 16) / 255 : 1
      return { r, g, b, a, inputFormat: 'hex' }
    }
    const r = parseInt(raw.slice(0, 2), 16)
    const g = parseInt(raw.slice(2, 4), 16)
    const b = parseInt(raw.slice(4, 6), 16)
    const a = raw.length === 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1
    return { r, g, b, a, inputFormat: 'hex' }
  }

  const rgbMatch = input.match(
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i
  )
  if (rgbMatch) {
    const r = Number(rgbMatch[1])
    const g = Number(rgbMatch[2])
    const b = Number(rgbMatch[3])
    const a = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1
    if (r > 255 || g > 255 || b > 255 || a < 0 || a > 1) return null
    return { r, g, b, a, inputFormat: 'rgb' }
  }

  const hslMatch = input.match(
    /^hsla?\(\s*(\d{1,3}(?:\.\d+)?)\s*,\s*(\d{1,3}(?:\.\d+)?)%\s*,\s*(\d{1,3}(?:\.\d+)?)%(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i
  )
  if (hslMatch) {
    const h = Number(hslMatch[1])
    const s = Number(hslMatch[2])
    const l = Number(hslMatch[3])
    const a = hslMatch[4] !== undefined ? Number(hslMatch[4]) : 1
    if (h > 360 || s > 100 || l > 100 || a < 0 || a > 1) return null
    const { r, g, b } = hslToRgb(h, s, l)
    return { r, g, b, a, inputFormat: 'hsl' }
  }

  return null
}

/**
 * 将 RGBA 分量格式化为 HEX 字符串。
 * @param r 红色通道 0-255。
 * @param g 绿色通道 0-255。
 * @param b 蓝色通道 0-255。
 * @param a 透明度 0-1。
 * @returns 大写或小写规范 HEX 字符串。
 */
function formatHexColor(r: number, g: number, b: number, a: number): string {
  const toHex = (value: number): string => Math.round(value).toString(16).padStart(2, '0')
  const base = `#${toHex(r)}${toHex(g)}${toHex(b)}`
  if (a < 1) {
    return `${base}${toHex(Math.round(a * 255))}`.toUpperCase()
  }
  return base.toUpperCase()
}

/**
 * 将 RGB 通道转换为 HSL 整数百分比表示。
 * @param r 红色 0-255。
 * @param g 绿色 0-255。
 * @param b 蓝色 0-255。
 * @returns `{ h, s, l }` 对象。
 */
function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const delta = max - min
  const l = (max + min) / 2
  let h = 0
  let s = 0

  if (delta !== 0) {
    s = delta / (1 - Math.abs(2 * l - 1))
    if (max === rn) h = ((gn - bn) / delta) % 6
    else if (max === gn) h = (bn - rn) / delta + 2
    else h = (rn - gn) / delta + 4
    h = Math.round(h * 60)
    if (h < 0) h += 360
  }

  return {
    h: Math.round(h),
    s: Math.round(s * 100),
    l: Math.round(l * 100)
  }
}

/**
 * 将 HSL 分量转换为 RGB 0-255 通道。
 * @param h 色相 0-360。
 * @param s 饱和度 0-100。
 * @param l 亮度 0-100。
 * @returns `{ r, g, b }` 对象。
 */
function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const sn = s / 100
  const ln = l / 100
  const c = (1 - Math.abs(2 * ln - 1)) * sn
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = ln - c / 2
  let r1 = 0
  let g1 = 0
  let b1 = 0

  if (h < 60) [r1, g1, b1] = [c, x, 0]
  else if (h < 120) [r1, g1, b1] = [x, c, 0]
  else if (h < 180) [r1, g1, b1] = [0, c, x]
  else if (h < 240) [r1, g1, b1] = [0, x, c]
  else if (h < 300) [r1, g1, b1] = [x, 0, c]
  else [r1, g1, b1] = [c, 0, x]

  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255)
  }
}

// ━━━ 3. 时间戳与日期实时互转 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/**
 * 匹配时间戳、当前时间关键字与日期字符串互转。
 * @param query 已去首尾空白的输入。
 * @param now 当前参考时间。
 * @returns 时间答案卡片或 null。
 */
function evaluateTimestampOrDate(query: string, now: Date): InstantAnswerResult | null {
  const lower = query.toLowerCase()
  if (lower === 'now' || lower === 'timestamp' || query === '时间戳') {
    const sec = String(Math.floor(now.getTime() / 1000))
    const ms = String(now.getTime())
    const localStr = formatLocalDateTime(now)
    const isoStr = now.toISOString()
    return {
      id: `timestamp:now:${sec}`,
      category: 'timestamp',
      categoryLabel: '当前时间戳',
      subtitle: `${localStr} (${WEEKDAYS_ZH[now.getDay()]})`,
      primaryValue: sec,
      copyValue: sec,
      chips: [
        { label: '毫秒', value: ms, copyValue: ms },
        { label: '本地时间', value: localStr, copyValue: localStr },
        { label: 'ISO UTC', value: isoStr, copyValue: isoStr }
      ]
    }
  }

  // 10 位秒级时间戳或 13 位毫秒级时间戳（限定合理年份 1973~2286 避免普通数字误判）
  if (/^\d{10}$/.test(query) || /^\d{13}$/.test(query)) {
    const isMillis = query.length === 13
    const msNum = isMillis ? Number(query) : Number(query) * 1000
    const minMs = Date.UTC(1975, 0, 1)
    const maxMs = Date.UTC(2150, 0, 1)
    if (msNum < minMs || msNum > maxMs) return null

    const date = new Date(msNum)
    const localStr = formatLocalDateTime(date)
    const isoStr = date.toISOString()
    const relative = formatRelativeTime(msNum - now.getTime())
    const secStr = String(Math.floor(msNum / 1000))
    const msStr = String(msNum)

    return {
      id: `timestamp:epoch:${msStr}`,
      category: 'timestamp',
      categoryLabel: isMillis ? '毫秒时间戳' : '秒级时间戳',
      subtitle: `${WEEKDAYS_ZH[date.getDay()]} · ${relative}`,
      primaryValue: localStr,
      copyValue: localStr,
      chips: [
        { label: 'ISO UTC', value: isoStr, copyValue: isoStr },
        isMillis
          ? { label: '秒级', value: secStr, copyValue: secStr }
          : { label: '毫秒', value: msStr, copyValue: msStr }
      ]
    }
  }

  // 日期或日期时间字符串（如 2026-12-25 或 2026-12-25 09:30:00 或 2026/12/25 18:00）
  const dateMatch = query.match(
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/
  )
  if (dateMatch) {
    const year = Number(dateMatch[1])
    const month = Number(dateMatch[2])
    const day = Number(dateMatch[3])
    const hour = dateMatch[4] !== undefined ? Number(dateMatch[4]) : 0
    const minute = dateMatch[5] !== undefined ? Number(dateMatch[5]) : 0
    const second = dateMatch[6] !== undefined ? Number(dateMatch[6]) : 0
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return null
    }
    const date = new Date(year, month - 1, day, hour, minute, second)
    // 校验日期未发生月份溢出（例如 2026-02-31）。
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
      return null
    }
    const secStr = String(Math.floor(date.getTime() / 1000))
    const msStr = String(date.getTime())
    const relative = formatRelativeTime(date.getTime() - now.getTime())
    return {
      id: `timestamp:date:${msStr}`,
      category: 'timestamp',
      categoryLabel: '日期转时间戳',
      subtitle: `${formatLocalDateTime(date)} (${WEEKDAYS_ZH[date.getDay()]}) · ${relative}`,
      primaryValue: secStr,
      copyValue: secStr,
      chips: [
        { label: '毫秒', value: msStr, copyValue: msStr },
        { label: 'ISO UTC', value: date.toISOString(), copyValue: date.toISOString() }
      ]
    }
  }

  return null
}

/**
 * 将日期格式化为 `YYYY-MM-DD HH:mm:ss` 本地时间文本。
 * @param date 待格式化日期。
 * @returns 规范时间字符串。
 */
function formatLocalDateTime(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

/**
 * 将毫秒差值格式化为易读中文相对时间。
 * @param diffMs 目标时间减当前时间的毫秒差。
 * @returns 相对时间文本（如 `3 天后` / `2 小时前`）。
 */
function formatRelativeTime(diffMs: number): string {
  const absSec = Math.round(Math.abs(diffMs) / 1000)
  if (absSec < 5) return '刚刚'
  const suffix = diffMs >= 0 ? '后' : '前'
  if (absSec < 60) return `${absSec} 秒${suffix}`
  const absMin = Math.round(absSec / 60)
  if (absMin < 60) return `${absMin} 分钟${suffix}`
  const absHour = Math.round(absMin / 60)
  if (absHour < 24) return `${absHour} 小时${suffix}`
  const absDay = Math.round(absHour / 24)
  if (absDay < 365) return `${absDay} 天${suffix}`
  const absYear = roundDecimals(absDay / 365, 1)
  return `${absYear} 年${suffix}`
}

// ━━━ 4. Cron 5 段 / 6 段表达式语义解析与下次触发推算 ━━━━━━━━━━━━━━━━━━━━━━━

const CRON_MONTH_ALIASES: Record<string, string> = {
  JAN: '1',
  FEB: '2',
  MAR: '3',
  APR: '4',
  MAY: '5',
  JUN: '6',
  JUL: '7',
  AUG: '8',
  SEP: '9',
  OCT: '10',
  NOV: '11',
  DEC: '12'
}

const CRON_DOW_ALIASES: Record<string, string> = {
  SUN: '0',
  MON: '1',
  TUE: '2',
  WED: '3',
  THU: '4',
  FRI: '5',
  SAT: '6'
}

/**
 * 匹配标准 5 段（分 时 日 月 周）或 6 段（秒 分 时 日 月 周）Cron 表达式，
 * 支持可选 `cron ` 前缀、`?` 占位符及常见英文星期/月份缩写，返回中文含义及接下来 3 次执行时间。
 * @param query 已去首尾空白的输入。
 * @param now 当前参考时间。
 * @returns Cron 解析答案卡片或 null。
 */
function evaluateCron(query: string, now: Date): InstantAnswerResult | null {
  const expr = query.replace(/^cron\s+/i, '').trim()
  const parts = expr.split(/\s+/)
  if (parts.length !== 5 && parts.length !== 6) return null
  // 必须至少包含一个 Cron 特征字符（`*`、`/`、`?`），避免普通 5~6 个单词句子误判。
  if (!parts.some((p) => p.includes('*') || p.includes('/') || p === '?')) {
    return null
  }

  const hasSeconds = parts.length === 6
  const [secRaw, minRaw, hourRaw, domRaw, monthRaw, dowRaw] = hasSeconds
    ? parts
    : ['0', parts[0], parts[1], parts[2], parts[3], parts[4]]

  const normalizedMonth = replaceCronAliases(monthRaw, CRON_MONTH_ALIASES)
  const normalizedDow = replaceCronAliases(dowRaw, CRON_DOW_ALIASES)

  const seconds = hasSeconds ? parseCronField(secRaw, 0, 59) : new Set([0])
  const minutes = parseCronField(minRaw, 0, 59)
  const hours = parseCronField(hourRaw, 0, 23)
  const daysOfMonth = parseCronField(domRaw, 1, 31, { allowQuestionMark: true })
  const months = parseCronField(normalizedMonth, 1, 12)
  const daysOfWeek = parseCronField(normalizedDow, 0, 7, {
    wrapSunday: true,
    allowQuestionMark: true
  })
  if (!seconds || !minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null

  const summary = describeCronZh({
    hasSeconds,
    sec: secRaw,
    min: minRaw,
    hour: hourRaw,
    dom: domRaw,
    month: normalizedMonth,
    dow: normalizedDow
  })
  const nextRuns = computeNextCronRuns(
    {
      hasSeconds,
      seconds,
      minutes,
      hours,
      daysOfMonth,
      months,
      daysOfWeek,
      rawDom: domRaw,
      rawDow: normalizedDow
    },
    now,
    3
  )

  return {
    id: `cron:${expr}`,
    category: 'cron',
    categoryLabel: hasSeconds ? 'Cron 表达式（6 段）' : 'Cron 表达式',
    subtitle: expr,
    primaryValue: summary,
    copyValue: summary,
    chips: nextRuns.map((date, idx) => {
      const full = formatLocalDateTime(date)
      return {
        label: `第 ${idx + 1} 次`,
        value: hasSeconds ? full : full.slice(0, 16),
        copyValue: full
      }
    })
  }
}

/**
 * 将 Cron 月份或星期英文缩写替换为数字文本，便于统一解析与语义描述。
 * @param field 原始字段文本。
 * @param aliasMap 英文缩写到数字字符串的映射表。
 * @returns 替换后的字段文本。
 */
function replaceCronAliases(field: string, aliasMap: Record<string, string>): string {
  return field.toUpperCase().replace(/\b[A-Z]{3}\b/g, (word) => aliasMap[word] ?? word)
}

/**
 * 解析单个 Cron 字段为合法整数集合。
 * @param field 单个字段表达式（如 `* / 15`、`0/10`、`1-5`、`0,30`、`?`）。
 * @param min 允许最小值。
 * @param max 允许最大值。
 * @param options 字段校验选项（是否归一化周日 7→0、是否允许 `?` 占位符）。
 * @returns 合法取值集合；语法非法时返回 null。
 */
function parseCronField(
  field: string,
  min: number,
  max: number,
  options: { wrapSunday?: boolean; allowQuestionMark?: boolean } = {}
): Set<number> | null {
  const { wrapSunday = false, allowQuestionMark = false } = options
  if (field === '?') {
    if (!allowQuestionMark) return null
    const all = new Set<number>()
    for (let v = min; v <= max; v++) {
      all.add(wrapSunday && v === 7 ? 0 : v)
    }
    return all
  }

  const values = new Set<number>()
  const segments = field.split(',')

  for (const segment of segments) {
    const stepParts = segment.split('/')
    if (stepParts.length > 2) return null
    const rangeExpr = stepParts[0]
    const step = stepParts[1] !== undefined ? Number(stepParts[1]) : 1
    if (!Number.isInteger(step) || step <= 0) return null

    let start = min
    let end = max
    if (rangeExpr === '*') {
      // 使用完整范围
    } else if (rangeExpr.includes('-')) {
      const [s, e] = rangeExpr.split('-')
      if (!/^\d+$/.test(s) || !/^\d+$/.test(e)) return null
      start = Number(s)
      end = Number(e)
      if (start < min || end > max || start > end) return null
    } else {
      if (!/^\d+$/.test(rangeExpr)) return null
      start = Number(rangeExpr)
      end = stepParts[1] !== undefined ? max : start
      if (start < min || start > max) return null
    }

    for (let v = start; v <= end; v += step) {
      values.add(wrapSunday && v === 7 ? 0 : v)
    }
  }

  return values.size > 0 ? values : null
}

/**
 * 提取类似 `星号/N` 或 `0/N` 的等间隔步进值。
 * @param field 单个字段文本。
 * @returns 步进字符串；非纯间隔写法时返回 null。
 */
function extractCronStep(field: string): string | null {
  const match = field.match(/^(?:\*|0)\/(\d+)$/)
  return match ? match[1] : null
}

/**
 * 判断日或周字段是否为通配占位（`*` 或 `?`）。
 * @param field 字段文本。
 * @returns 是否不限制该维度。
 */
function isCronAny(field: string): boolean {
  return field === '*' || field === '?'
}

/**
 * 将常见 5 段或 6 段 Cron 表达式翻译为简洁中文描述。
 * @param fields 拆解后的 Cron 字段集合。
 * @returns 中文执行频率说明。
 */
function describeCronZh(fields: {
  hasSeconds: boolean
  sec: string
  min: string
  hour: string
  dom: string
  month: string
  dow: string
}): string {
  const { hasSeconds, sec, min, hour, dom, month, dow } = fields
  const pad2 = (value: string): string => (/^\d+$/.test(value) ? value.padStart(2, '0') : value)
  const secStep = hasSeconds ? extractCronStep(sec) : null
  const minStep = extractCronStep(min)
  const hourStep = extractCronStep(hour)

  if (
    hasSeconds &&
    secStep &&
    min === '*' &&
    hour === '*' &&
    isCronAny(dom) &&
    month === '*' &&
    isCronAny(dow)
  ) {
    return `每隔 ${secStep} 秒执行一次`
  }
  if (
    hasSeconds &&
    sec === '*' &&
    min === '*' &&
    hour === '*' &&
    isCronAny(dom) &&
    month === '*' &&
    isCronAny(dow)
  ) {
    return '每秒执行一次'
  }
  if (
    /^\d+$/.test(sec) &&
    minStep &&
    hour === '*' &&
    isCronAny(dom) &&
    month === '*' &&
    isCronAny(dow)
  ) {
    return hasSeconds && sec !== '0'
      ? `每隔 ${minStep} 分钟的第 ${sec} 秒执行`
      : `每隔 ${minStep} 分钟执行一次`
  }
  if (
    /^\d+$/.test(sec) &&
    /^\d+$/.test(min) &&
    hourStep &&
    isCronAny(dom) &&
    month === '*' &&
    isCronAny(dow)
  ) {
    return hasSeconds && sec !== '0'
      ? `每隔 ${hourStep} 小时的 ${pad2(min)}:${pad2(sec)} 执行`
      : `每隔 ${hourStep} 小时的第 ${min} 分执行`
  }
  if (
    /^\d+$/.test(sec) &&
    /^\d+$/.test(min) &&
    /^\d+$/.test(hour) &&
    isCronAny(dom) &&
    month === '*'
  ) {
    const timeText = hasSeconds
      ? `${pad2(hour)}:${pad2(min)}:${pad2(sec)}`
      : `${pad2(hour)}:${pad2(min)}`
    if (isCronAny(dow)) return `每天 ${timeText} 执行`
    if (dow === '1-5') return `每个工作日（周一至周五）${timeText} 执行`
    if (dow === '0,6' || dow === '6,0' || dow === '6,7') return `每周末 ${timeText} 执行`
    return `每周 ${formatCronDowZh(dow)} ${timeText} 执行`
  }
  if (
    /^\d+$/.test(sec) &&
    /^\d+$/.test(min) &&
    /^\d+$/.test(hour) &&
    /^\d+$/.test(dom) &&
    month === '*' &&
    isCronAny(dow)
  ) {
    const timeText = hasSeconds
      ? `${pad2(hour)}:${pad2(min)}:${pad2(sec)}`
      : `${pad2(hour)}:${pad2(min)}`
    return `每月 ${dom} 日 ${timeText} 执行`
  }

  return hasSeconds
    ? `秒(${sec}) 分(${min}) 时(${hour}) 日(${dom}) 月(${month}) 周(${dow})`
    : `分(${min}) 时(${hour}) 日(${dom}) 月(${month}) 周(${dow})`
}

/**
 * 将周几字段转换为中文星期片段。
 * @param dow 周字段文本。
 * @returns 中文星期描述。
 */
function formatCronDowZh(dow: string): string {
  return dow.replace(/\b([0-7])\b/g, (digit) => {
    const n = Number(digit) % 7
    return WEEKDAYS_ZH[n] ?? digit
  })
}

/**
 * 推算指定 5 段或 6 段 Cron 表达式从当前时间起的下 N 次执行时间（采用大步跳过避免长跨度卡顿）。
 * @param spec 已解析的 Cron 字段集合。
 * @param now 起始时间。
 * @param count 需要推算的次数。
 * @returns 未来执行时间列表。
 */
function computeNextCronRuns(
  spec: {
    hasSeconds: boolean
    seconds: Set<number>
    minutes: Set<number>
    hours: Set<number>
    daysOfMonth: Set<number>
    months: Set<number>
    daysOfWeek: Set<number>
    rawDom: string
    rawDow: string
  },
  now: Date,
  count: number
): Date[] {
  const results: Date[] = []
  const cursor = new Date(now.getTime())
  if (spec.hasSeconds) {
    cursor.setMilliseconds(0)
    cursor.setSeconds(cursor.getSeconds() + 1)
  } else {
    cursor.setSeconds(0, 0)
    cursor.setMinutes(cursor.getMinutes() + 1)
  }

  const maxDateMs = now.getTime() + 4 * 366 * 24 * 60 * 60 * 1000
  const maxIterations = 500_000
  for (
    let i = 0;
    i < maxIterations && results.length < count && cursor.getTime() <= maxDateMs;
    i++
  ) {
    const month = cursor.getMonth() + 1
    if (!spec.months.has(month)) {
      cursor.setMonth(cursor.getMonth() + 1, 1)
      cursor.setHours(0, 0, 0, 0)
      continue
    }

    const domMatch = spec.daysOfMonth.has(cursor.getDate())
    const dowMatch = spec.daysOfWeek.has(cursor.getDay())
    const dayMatches =
      !isCronAny(spec.rawDom) && !isCronAny(spec.rawDow)
        ? domMatch || dowMatch
        : domMatch && dowMatch
    if (!dayMatches) {
      cursor.setDate(cursor.getDate() + 1)
      cursor.setHours(0, 0, 0, 0)
      continue
    }

    if (!spec.hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0)
      continue
    }

    if (!spec.minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0)
      continue
    }

    if (spec.hasSeconds && !spec.seconds.has(cursor.getSeconds())) {
      cursor.setSeconds(cursor.getSeconds() + 1, 0)
      continue
    }

    results.push(new Date(cursor.getTime()))
    if (spec.hasSeconds) {
      cursor.setSeconds(cursor.getSeconds() + 1, 0)
    } else {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0)
    }
  }

  return results
}

// ━━━ 5. 程序员进制互转 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * 匹配前缀进制字面量（0x/0b/0o）或显式进制转换指令（如 `255 to hex`、`255转二进制`）。
 * @param query 已去首尾空白的输入。
 * @returns 进制转换答案卡片或 null。
 */
function evaluateRadix(query: string): InstantAnswerResult | null {
  // 1. 直接输入 0x... / 0b... / 0o...
  const literalMatch = query.match(/^(0x[0-9a-f]+|0b[01]+|0o[0-7]+)$/i)
  if (literalMatch) {
    const raw = literalMatch[1].toLowerCase()
    const base = raw.startsWith('0x') ? 16 : raw.startsWith('0b') ? 2 : 8
    const value = parseInt(raw.slice(2), base)
    if (!Number.isSafeInteger(value)) return null
    return buildRadixResult(value, 'dec', `${raw}（${base} 进制）`)
  }

  // 2. 显式进制转换（如 `255 to hex` / `0xff 转 bin`）
  const convertMatch = query.match(
    /^(0x[0-9a-f]+|0b[01]+|0o[0-7]+|\d+)\s*(?:to|in|转|=>|=)\s*(hex|bin|oct|dec|十六进制|二进制|八进制|十进制|16|2|8|10)$/i
  )
  if (convertMatch) {
    const numStr = convertMatch[1].toLowerCase()
    const targetRaw = convertMatch[2].toLowerCase()
    const value = numStr.startsWith('0x')
      ? parseInt(numStr.slice(2), 16)
      : numStr.startsWith('0b')
        ? parseInt(numStr.slice(2), 2)
        : numStr.startsWith('0o')
          ? parseInt(numStr.slice(2), 8)
          : Number(numStr)
    if (!Number.isSafeInteger(value)) return null

    const target: 'hex' | 'bin' | 'oct' | 'dec' =
      targetRaw === 'hex' || targetRaw === '十六进制' || targetRaw === '16'
        ? 'hex'
        : targetRaw === 'bin' || targetRaw === '二进制' || targetRaw === '2'
          ? 'bin'
          : targetRaw === 'oct' || targetRaw === '八进制' || targetRaw === '8'
            ? 'oct'
            : 'dec'
    return buildRadixResult(value, target, query)
  }

  return null
}

/**
 * 构造统一的进制转换结果卡片。
 * @param value 安全整数值。
 * @param primaryTarget 主展示进制类型。
 * @param subtitle 卡片副标题。
 * @returns 进制答案卡片。
 */
function buildRadixResult(
  value: number,
  primaryTarget: 'dec' | 'hex' | 'bin' | 'oct',
  subtitle: string
): InstantAnswerResult {
  const dec = String(value)
  const hex = `0x${value.toString(16).toUpperCase()}`
  const bin = `0b${value.toString(2)}`
  const oct = `0o${value.toString(8)}`
  const primaryValue =
    primaryTarget === 'hex'
      ? hex
      : primaryTarget === 'bin'
        ? bin
        : primaryTarget === 'oct'
          ? oct
          : dec

  return {
    id: `radix:${primaryTarget}:${value}`,
    category: 'radix',
    categoryLabel: '进制转换',
    subtitle,
    primaryValue,
    copyValue: primaryValue,
    chips: [
      { label: 'DEC', value: dec, copyValue: dec },
      { label: 'HEX', value: hex, copyValue: hex },
      { label: 'BIN', value: bin, copyValue: bin },
      { label: 'OCT', value: oct, copyValue: oct }
    ]
  }
}

// ━━━ 6. 常用单位实时换算 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

interface UnitSpec {
  group: 'data' | 'length' | 'weight' | 'time' | 'css' | 'temp'
  canonical: string
  toBase: (v: number) => number
  fromBase: (v: number) => number
}

const UNIT_DEFS: Array<{ aliases: string[]; spec: UnitSpec }> = [
  // 存储容量（按 1024 进制）
  { aliases: ['b', 'byte', 'bytes', '字节'], spec: linearUnit('data', 'B', 1) },
  { aliases: ['kb', 'kib'], spec: linearUnit('data', 'KB', 1024) },
  { aliases: ['mb', 'mib'], spec: linearUnit('data', 'MB', 1024 ** 2) },
  { aliases: ['gb', 'gib'], spec: linearUnit('data', 'GB', 1024 ** 3) },
  { aliases: ['tb', 'tib'], spec: linearUnit('data', 'TB', 1024 ** 4) },
  { aliases: ['pb', 'pib'], spec: linearUnit('data', 'PB', 1024 ** 5) },
  // 长度（基准：米）
  { aliases: ['mm', '毫米'], spec: linearUnit('length', 'mm', 0.001) },
  { aliases: ['cm', '厘米'], spec: linearUnit('length', 'cm', 0.01) },
  { aliases: ['m', '米'], spec: linearUnit('length', 'm', 1) },
  { aliases: ['km', '公里', '千米'], spec: linearUnit('length', 'km', 1000) },
  { aliases: ['in', 'inch', '英寸'], spec: linearUnit('length', 'in', 0.0254) },
  { aliases: ['ft', 'foot', 'feet', '英尺'], spec: linearUnit('length', 'ft', 0.3048) },
  { aliases: ['mi', 'mile', '英里'], spec: linearUnit('length', 'mi', 1609.344) },
  // 重量（基准：克）
  { aliases: ['mg', '毫克'], spec: linearUnit('weight', 'mg', 0.001) },
  { aliases: ['g', '克'], spec: linearUnit('weight', 'g', 1) },
  { aliases: ['jin', '斤'], spec: linearUnit('weight', '斤', 500) },
  { aliases: ['kg', '千克', '公斤'], spec: linearUnit('weight', 'kg', 1000) },
  { aliases: ['t', 'ton', '吨'], spec: linearUnit('weight', 't', 1_000_000) },
  { aliases: ['oz', '盎司'], spec: linearUnit('weight', 'oz', 28.349523125) },
  { aliases: ['lb', 'lbs', '磅'], spec: linearUnit('weight', 'lb', 453.59237) },
  // 时间（基准：秒）
  { aliases: ['ms', '毫秒'], spec: linearUnit('time', 'ms', 0.001) },
  { aliases: ['s', 'sec', '秒'], spec: linearUnit('time', 's', 1) },
  { aliases: ['min', '分钟', '分'], spec: linearUnit('time', 'min', 60) },
  { aliases: ['h', 'hr', 'hour', '小时'], spec: linearUnit('time', 'h', 3600) },
  { aliases: ['d', 'day', '天'], spec: linearUnit('time', 'd', 86400) },
  { aliases: ['w', 'week', '周'], spec: linearUnit('time', 'w', 604800) },
  // 前端像素（按默认 16px = 1rem）
  { aliases: ['px'], spec: linearUnit('css', 'px', 1) },
  { aliases: ['rem'], spec: linearUnit('css', 'rem', 16) },
  { aliases: ['em'], spec: linearUnit('css', 'em', 16) },
  // 温度（基准：摄氏度）
  {
    aliases: ['c', '°c', '℃', '摄氏度'],
    spec: { group: 'temp', canonical: '°C', toBase: (v) => v, fromBase: (v) => v }
  },
  {
    aliases: ['f', '°f', '℉', '华氏度'],
    spec: {
      group: 'temp',
      canonical: '°F',
      toBase: (v) => ((v - 32) * 5) / 9,
      fromBase: (v) => (v * 9) / 5 + 32
    }
  },
  {
    aliases: ['k', '开尔文'],
    spec: {
      group: 'temp',
      canonical: 'K',
      toBase: (v) => v - 273.15,
      fromBase: (v) => v + 273.15
    }
  }
]

const UNIT_MAP = new Map<string, UnitSpec>()
for (const def of UNIT_DEFS) {
  for (const alias of def.aliases) {
    UNIT_MAP.set(alias.toLowerCase(), def.spec)
  }
}

/**
 * 构建按比例系数换算的线性单位描述。
 * @param group 单位维度分组。
 * @param canonical 展示用规范单位符号。
 * @param factor 1 个当前单位等于多少基准单位。
 * @returns 单位换算描述对象。
 */
function linearUnit(group: UnitSpec['group'], canonical: string, factor: number): UnitSpec {
  return {
    group,
    canonical,
    toBase: (v) => v * factor,
    fromBase: (v) => v / factor
  }
}

/**
 * 匹配 `<数值><源单位> to/转/= <目标单位>` 换算请求。
 * @param query 已去首尾空白的输入。
 * @returns 单位换算答案卡片或 null。
 */
function evaluateUnitConversion(query: string): InstantAnswerResult | null {
  const match = query.match(
    /^(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*([^\d\s=>]+)\s*(?:to|in|转|=>|=)\s*([^\d\s=>]+)$/i
  )
  if (!match) return null

  const num = Number(match[1].replace(/,/g, ''))
  if (!Number.isFinite(num)) return null

  const fromUnit = UNIT_MAP.get(match[2].trim().toLowerCase())
  const toUnit = UNIT_MAP.get(match[3].trim().toLowerCase())
  if (!fromUnit || !toUnit || fromUnit.group !== toUnit.group) return null

  const converted = toUnit.fromBase(fromUnit.toBase(num))
  if (!Number.isFinite(converted)) return null

  const numberText = formatCleanNumber(converted)
  const displayValue = `${numberText} ${toUnit.canonical}`
  return {
    id: `unit:${num}:${fromUnit.canonical}:${toUnit.canonical}`,
    category: 'unit',
    categoryLabel: '单位换算',
    subtitle: `${formatCleanNumber(num)} ${fromUnit.canonical} → ${toUnit.canonical}`,
    primaryValue: displayValue,
    copyValue: numberText,
    chips: [
      { label: '纯数值', value: numberText, copyValue: numberText },
      { label: '带单位', value: displayValue, copyValue: displayValue }
    ]
  }
}

// ━━━ 7. 安全数学表达式解析器（递归下降，零 eval） ━━━━━━━━━━━━━━━━━━━━━━━━━━

type MathToken =
  | { type: 'number'; value: number }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: '+' | '-' | '*' | '/' | '%' | '^' }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' }

const MATH_CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E
}

const MATH_FUNCTIONS: Record<string, (...args: number[]) => number> = {
  sqrt: (x) => Math.sqrt(x),
  abs: (x) => Math.abs(x),
  round: (x, digits = 0) => roundDecimals(x, digits),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  sin: (x) => Math.sin(x),
  cos: (x) => Math.cos(x),
  tan: (x) => Math.tan(x),
  log: (x) => Math.log10(x),
  ln: (x) => Math.log(x),
  pow: (a, b) => Math.pow(a, b),
  min: (...args) => Math.min(...args),
  max: (...args) => Math.max(...args)
}

/**
 * 安全解析并求值数学表达式，附带千分位与人民币中文大写结果。
 * @param query 已去首尾空白的输入。
 * @returns 计算器答案卡片或 null。
 */
function evaluateCalculator(query: string): InstantAnswerResult | null {
  // 避免非法日期（如 2026-02-31）落入计算器被误算为连续减法。
  if (/^\d{4}-\d{2}-\d{2}$/.test(query)) return null

  // 支持中文全角运算符号并剥离末尾等号。
  const normalized = query
    .replace(/[×xX](?=\s*[\d(])/g, '*')
    .replace(/÷/g, '/')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/＝/g, '=')
    .replace(/=$/, '')
    .trim()

  if (!normalized) return null

  const tokens = tokenizeMath(normalized)
  if (!tokens || tokens.length === 0) return null

  // 防止纯单个数字（如搜索 "360"）或纯单个标识符触发计算器：必须含运算符、函数或后缀百分号。
  const hasOperatorOrFunc = tokens.some(
    (token) =>
      token.type === 'op' ||
      (token.type === 'ident' && Object.prototype.hasOwnProperty.call(MATH_FUNCTIONS, token.value))
  )
  if (!hasOperatorOrFunc) return null

  const result = parseAndEvaluateMath(tokens)
  if (result === null || !Number.isFinite(result)) return null

  const cleanText = formatCleanNumber(result)
  const chips: InstantAnswerChip[] = []

  if (Math.abs(result) >= 1000) {
    const grouped = formatGroupedNumber(result)
    chips.push({ label: '千分位', value: grouped, copyValue: grouped })
  }

  if (Number.isInteger(result) && result >= 0 && Number.isSafeInteger(result)) {
    const hex = `0x${result.toString(16).toUpperCase()}`
    chips.push({ label: 'HEX', value: hex, copyValue: hex })
  }

  if (result >= 0 && result < 1_000_000_000_000) {
    const rmb = formatChineseRmb(result)
    if (rmb) {
      chips.push({ label: '人民币大写', value: rmb, copyValue: rmb })
    }
  }

  return {
    id: `calc:${normalized}`,
    category: 'calculator',
    categoryLabel: '即时计算',
    subtitle: `${normalized} =`,
    primaryValue: cleanText,
    copyValue: cleanText,
    chips
  }
}

/**
 * 将数学表达式字符串切分为词法 Token 流。
 * @param input 规范化后的数学表达式。
 * @returns Token 列表；遇到非法字符时返回 null。
 */
function tokenizeMath(input: string): MathToken[] | null {
  const tokens: MathToken[] = []
  let i = 0

  while (i < input.length) {
    const ch = input[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }

    if (/\d/.test(ch) || (ch === '.' && /\d/.test(input[i + 1] ?? ''))) {
      let numStr = ''
      let hasDot = false
      while (i < input.length) {
        const c = input[i]
        if (/\d/.test(c)) {
          numStr += c
          i++
        } else if (c === ',' && /\d{3}/.test(input.slice(i + 1, i + 4))) {
          // 兼容千分位数字（例如 1,200 * 3）。
          i++
        } else if (c === '.' && !hasDot) {
          hasDot = true
          numStr += c
          i++
        } else {
          break
        }
      }
      const value = Number(numStr)
      if (!Number.isFinite(value)) return null
      tokens.push({ type: 'number', value })
      continue
    }

    if (/[a-zA-Z]/.test(ch)) {
      let ident = ''
      while (i < input.length && /[a-zA-Z0-9_]/.test(input[i])) {
        ident += input[i].toLowerCase()
        i++
      }
      if (
        !Object.prototype.hasOwnProperty.call(MATH_FUNCTIONS, ident) &&
        !Object.prototype.hasOwnProperty.call(MATH_CONSTANTS, ident)
      ) {
        return null
      }
      tokens.push({ type: 'ident', value: ident })
      continue
    }

    if (ch === '*' && input[i + 1] === '*') {
      tokens.push({ type: 'op', value: '^' })
      i += 2
      continue
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
      tokens.push({ type: 'op', value: ch })
      i++
      continue
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' })
      i++
      continue
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' })
      i++
      continue
    }
    if (ch === ',') {
      tokens.push({ type: 'comma' })
      i++
      continue
    }
    return null
  }

  return tokens
}

/**
 * 使用递归下降语法解析器对 Token 流安全求值（支持优先级、括号、函数调用和百分比）。
 * @param tokens 词法 Token 列表。
 * @returns 求值结果；语法非法或深度超限时返回 null。
 */
function parseAndEvaluateMath(tokens: MathToken[]): number | null {
  let pos = 0
  let depth = 0
  const MAX_DEPTH = 32

  const peek = (): MathToken | undefined => tokens[pos]
  const consume = (): MathToken => tokens[pos++]

  const parseAddSub = (): number | null => {
    let left = parseMulDiv()
    if (left === null) return null
    while (true) {
      const next = peek()
      if (!next || next.type !== 'op' || (next.value !== '+' && next.value !== '-')) break
      consume()
      const right = parseMulDiv()
      if (right === null) return null
      left = next.value === '+' ? left + right : left - right
    }
    return left
  }

  const parseMulDiv = (): number | null => {
    let left = parsePower()
    if (left === null) return null
    while (true) {
      const next = peek()
      if (!next || next.type !== 'op') break
      if (next.value === '*' || next.value === '/') {
        consume()
        const right = parsePower()
        if (right === null) return null
        if (next.value === '/' && right === 0) return null
        left = next.value === '*' ? left * right : left / right
      } else if (next.value === '%') {
        // 如果 `%` 后紧跟数字/括号/标识符，视为取模运算；否则已在 parsePostfix 中按百分号处理。
        const after = tokens[pos + 1]
        if (
          after &&
          (after.type === 'number' || after.type === 'lparen' || after.type === 'ident')
        ) {
          consume()
          const right = parsePower()
          if (right === null || right === 0) return null
          left = left % right
        } else {
          break
        }
      } else {
        break
      }
    }
    return left
  }

  const parsePower = (): number | null => {
    const base = parseUnary()
    if (base === null) return null
    const next = peek()
    if (next && next.type === 'op' && next.value === '^') {
      consume()
      const exp = parsePower()
      if (exp === null) return null
      return Math.pow(base, exp)
    }
    return base
  }

  const parseUnary = (): number | null => {
    const next = peek()
    if (next && next.type === 'op' && (next.value === '+' || next.value === '-')) {
      consume()
      const val = parseUnary()
      if (val === null) return null
      return next.value === '-' ? -val : val
    }
    return parsePostfix()
  }

  const parsePostfix = (): number | null => {
    let val = parsePrimary()
    if (val === null) return null
    while (true) {
      const next = peek()
      if (next && next.type === 'op' && next.value === '%') {
        const after = tokens[pos + 1]
        const isBinaryMod =
          after && (after.type === 'number' || after.type === 'lparen' || after.type === 'ident')
        if (isBinaryMod) break
        consume()
        val = val / 100
      } else {
        break
      }
    }
    return val
  }

  const parsePrimary = (): number | null => {
    if (++depth > MAX_DEPTH) return null
    try {
      const next = peek()
      if (!next) return null

      if (next.type === 'number') {
        consume()
        return next.value
      }

      if (next.type === 'ident') {
        consume()
        if (peek()?.type === 'lparen') {
          const fn = MATH_FUNCTIONS[next.value]
          if (!fn) return null
          consume() // '('
          const args: number[] = []
          if (peek()?.type !== 'rparen') {
            while (true) {
              const arg = parseAddSub()
              if (arg === null) return null
              args.push(arg)
              if (peek()?.type === 'comma') {
                consume()
              } else {
                break
              }
            }
          }
          if (peek()?.type !== 'rparen') return null
          consume() // ')'
          if (args.length === 0) return null
          return fn(...args)
        }
        if (Object.prototype.hasOwnProperty.call(MATH_CONSTANTS, next.value)) {
          return MATH_CONSTANTS[next.value]
        }
        return null
      }

      if (next.type === 'lparen') {
        consume()
        const inner = parseAddSub()
        if (inner === null || peek()?.type !== 'rparen') return null
        consume()
        return inner
      }

      return null
    } finally {
      depth--
    }
  }

  const result = parseAddSub()
  if (result === null || pos !== tokens.length) return null
  return result
}

/**
 * 按指定小数位四舍五入，消除常见 IEEE-754 尾数误差。
 * @param value 原始数值。
 * @param digits 保留小数位数。
 * @returns 四舍五入后的数值。
 */
function roundDecimals(value: number, digits: number): number {
  const factor = Math.pow(10, Math.max(0, Math.min(10, Math.round(digits))))
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/**
 * 格式化计算结果，去掉无意义浮点的尾部零（如 `0.1 + 0.2` → `0.3`）。
 * @param value 有限数值。
 * @returns 干净的数字字符串。
 */
function formatCleanNumber(value: number): string {
  if (Object.is(value, -0)) return '0'
  if (Number.isInteger(value) && Math.abs(value) < 1e15) {
    return String(value)
  }
  const rounded = Number(value.toPrecision(12))
  return String(rounded)
}

/**
 * 生成带千分位分隔符的数字文本。
 * @param value 有限数值。
 * @returns 千分位数字文本。
 */
function formatGroupedNumber(value: number): string {
  const clean = formatCleanNumber(value)
  const [intPart, fracPart] = clean.split('.')
  const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return fracPart ? `${groupedInt}.${fracPart}` : groupedInt
}

/**
 * 将非负金额转换为财务规范人民币中文大写（精确到分）。
 * @param amount 非负金额（元）。
 * @returns 人民币中文大写字符串；超限时返回 null。
 */
export function formatChineseRmb(amount: number): string | null {
  if (!Number.isFinite(amount) || amount < 0 || amount >= 1_000_000_000_000) return null
  const digits = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖']
  const radices = ['', '拾', '佰', '仟']
  const bigRadices = ['', '万', '亿']

  const cents = Math.round(amount * 100)
  if (cents === 0) return '零元整'

  const intPart = Math.floor(cents / 100)
  const jiao = Math.floor((cents % 100) / 10)
  const fen = cents % 10

  let intText = ''
  if (intPart > 0) {
    const str = String(intPart)
    let zeroCount = 0
    for (let i = 0; i < str.length; i++) {
      const p = str.length - i - 1
      const d = Number(str[i])
      const quotient = Math.floor(p / 4)
      const modulus = p % 4
      if (d === 0) {
        zeroCount++
      } else {
        if (zeroCount > 0) intText += '零'
        zeroCount = 0
        intText += digits[d] + radices[modulus]
      }
      if (modulus === 0 && zeroCount < 4) {
        intText += bigRadices[quotient]
        zeroCount = 0
      }
    }
    intText += '元'
  }

  let decText = ''
  if (jiao === 0 && fen === 0) {
    decText = '整'
  } else {
    if (jiao > 0) decText += `${digits[jiao]}角`
    else if (intPart > 0) decText += '零'
    if (fen > 0) decText += `${digits[fen]}分`
  }

  return intText + decText
}
