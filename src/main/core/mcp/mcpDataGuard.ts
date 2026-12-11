import type { McpDataGuardConfig } from '../../../shared/mcp/mcpTypes'
import { HOST_STORAGE_KEYS } from '../../../shared/storageKeys'
import type { McpKeyValueStore } from './mcpStorageAdapter'

const REDACTED_MARKER = '[REDACTED_SECRET]'
const MIN_RESPONSE_BYTES = 1024
const MAX_RESPONSE_BYTES = 262144
const MIN_RATE_LIMIT = 1
const MAX_RATE_LIMIT = 600
const DEFAULT_RESPONSE_BYTES = 32768
const DEFAULT_RATE_LIMIT = 30

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g
const TOKEN_PATTERNS: RegExp[] = [
  /\bcai_mcp_[a-f0-9]{32}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
]
const BEARER_HEADER_RE = /(Authorization\s*:\s*Bearer\s+)([^\s"'`,;]+)/gi
const KEY_VALUE_SECRET_RE =
  /((?:password|passwd|secret|api_?key|access_?token)\s*[:=]\s*["']?)([^\s"',;}{]{6,})(["']?)/gi

/**
 * 构造默认的 Data Guard 防护配置。
 * @returns 默认 Data Guard 配置对象。
 */
export function createDefaultDataGuardConfig(): McpDataGuardConfig {
  return {
    redactSecrets: true,
    maxTextResponseBytes: DEFAULT_RESPONSE_BYTES,
    rateLimitPerMinute: DEFAULT_RATE_LIMIT
  }
}

/**
 * 管理 Data Guard 配置的读取、校验与持久化。
 */
export class McpDataGuardStore {
  /**
   * 构造 Data Guard 存储器。
   * @param store 底层键值存储适配器。
   */
  constructor(private readonly store: McpKeyValueStore) {}

  /**
   * 读取并规范化 Data Guard 配置。
   * @returns 规范化后的防护配置。
   */
  public load(): McpDataGuardConfig {
    const defaults = createDefaultDataGuardConfig()
    const raw = this.store.get<Partial<McpDataGuardConfig>>(HOST_STORAGE_KEYS.mcpDataGuard)
    if (!raw || typeof raw !== 'object') {
      return defaults
    }

    return {
      redactSecrets:
        raw.redactSecrets !== undefined ? raw.redactSecrets === true : defaults.redactSecrets,
      maxTextResponseBytes: this.clampInt(
        raw.maxTextResponseBytes,
        MIN_RESPONSE_BYTES,
        MAX_RESPONSE_BYTES,
        defaults.maxTextResponseBytes
      ),
      rateLimitPerMinute: this.clampInt(
        raw.rateLimitPerMinute,
        MIN_RATE_LIMIT,
        MAX_RATE_LIMIT,
        defaults.rateLimitPerMinute
      )
    }
  }

  /**
   * 合并保存 Data Guard 配置。
   * @param patch 需要更新的字段。
   * @returns 保存后的完整配置。
   */
  public save(patch: Partial<McpDataGuardConfig>): McpDataGuardConfig {
    const current = this.load()
    const merged: McpDataGuardConfig = {
      redactSecrets:
        patch.redactSecrets !== undefined ? patch.redactSecrets === true : current.redactSecrets,
      maxTextResponseBytes:
        patch.maxTextResponseBytes !== undefined
          ? this.clampInt(
              patch.maxTextResponseBytes,
              MIN_RESPONSE_BYTES,
              MAX_RESPONSE_BYTES,
              current.maxTextResponseBytes
            )
          : current.maxTextResponseBytes,
      rateLimitPerMinute:
        patch.rateLimitPerMinute !== undefined
          ? this.clampInt(
              patch.rateLimitPerMinute,
              MIN_RATE_LIMIT,
              MAX_RATE_LIMIT,
              current.rateLimitPerMinute
            )
          : current.rateLimitPerMinute
    }

    this.store.put(HOST_STORAGE_KEYS.mcpDataGuard, merged)
    return merged
  }

  /**
   * 将整数限制在闭区间 [min, max] 内。
   * @param value 输入数值。
   * @param min 最小值。
   * @param max 最大值。
   * @param fallback 非法输入时的回退值。
   * @returns 合法范围内的整数。
   */
  private clampInt(value: unknown, min: number, max: number, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    return Math.min(max, Math.max(min, Math.trunc(value)))
  }
}

/**
 * 识别并脱敏文本中的高熵密钥、Token、PEM 私钥与常见凭据字段。
 * @param text 原始文本。
 * @returns 脱敏后的文本及是否命中脱敏的标记。
 */
export function redactSecretsInText(text: string): { text: string; redacted: boolean } {
  if (!text) return { text, redacted: false }

  let output = text
  let redacted = false

  output = output.replace(PEM_PRIVATE_KEY_RE, () => {
    redacted = true
    return REDACTED_MARKER
  })

  for (const pattern of TOKEN_PATTERNS) {
    output = output.replace(pattern, () => {
      redacted = true
      return REDACTED_MARKER
    })
  }

  output = output.replace(BEARER_HEADER_RE, (_full, prefix: string, secret: string) => {
    if (secret === REDACTED_MARKER) return `${prefix}${secret}`
    redacted = true
    return `${prefix}${REDACTED_MARKER}`
  })

  output = output.replace(
    KEY_VALUE_SECRET_RE,
    (_full, prefix: string, secret: string, suffix: string) => {
      if (secret === REDACTED_MARKER) return `${prefix}${secret}${suffix}`
      redacted = true
      return `${prefix}${REDACTED_MARKER}${suffix}`
    }
  )

  return { text: output, redacted }
}

/**
 * 按 UTF-8 字节上限安全截断字符串，避免截断多字节字符或超出上下文限制。
 * @param text 原始文本。
 * @param maxBytes 允许的最大 UTF-8 字节数。
 * @returns 截断后的文本及截断标记。
 */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0 || !text) {
    return { text: '', truncated: Boolean(text) }
  }
  const byteLength = Buffer.byteLength(text, 'utf8')
  if (byteLength <= maxBytes) {
    return { text, truncated: false }
  }

  // 逐字符累计 UTF-8 字节数，保证多字节 Emoji/汉字不会被切成半个代理对。
  let accBytes = 0
  let cutIndex = 0
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (accBytes + chBytes > maxBytes) break
    accBytes += chBytes
    cutIndex += ch.length
  }

  return {
    text: `${text.slice(0, cutIndex)}\n...[TRUNCATED]`,
    truncated: true
  }
}

/**
 * 对工具返回值执行递归脱敏与文本长度限制，跳过图片二进制 base64 字段以免误伤图像。
 * @param output 原始工具输出。
 * @param config 当前 Data Guard 配置。
 * @returns 净化后的返回值、脱敏标记与截断标记。
 */
export function sanitizeToolOutput(
  output: unknown,
  config: McpDataGuardConfig
): { value: unknown; redacted: boolean; truncated: boolean } {
  let redacted = false
  let truncated = false

  const walk = (node: unknown, parentKey?: string): unknown => {
    if (typeof node === 'string') {
      let current = node
      if (config.redactSecrets) {
        const res = redactSecretsInText(current)
        current = res.text
        if (res.redacted) redacted = true
      }
      const cap = truncateUtf8(current, config.maxTextResponseBytes)
      if (cap.truncated) truncated = true
      return cap.text
    }

    if (Array.isArray(node)) {
      return node.map((item) => walk(item))
    }

    if (node && typeof node === 'object') {
      const record = node as Record<string, unknown>
      // 跳过标准 MCP 多模态图片块中的 base64 data 字段，避免误替换图像字节。
      if (record.type === 'image' && typeof record.data === 'string') {
        return { ...record }
      }
      const next: Record<string, unknown> = {}
      for (const [key, val] of Object.entries(record)) {
        if (key === 'data' && parentKey === 'image') {
          next[key] = val
          continue
        }
        next[key] = walk(val, key)
      }
      return next
    }

    return node
  }

  return {
    value: walk(output),
    redacted,
    truncated
  }
}

/**
 * 生成用于审计日志的安全参数摘要（先脱敏，再截断至 200 字符）。
 * @param args 原始工具调用参数。
 * @returns 脱敏且定长的参数摘要字符串。
 */
export function summarizeArgs(args: unknown): string {
  let serialized = ''
  try {
    serialized = args === undefined ? '{}' : JSON.stringify(args)
  } catch {
    serialized = '[Unserializable Args]'
  }
  const { text } = redactSecretsInText(serialized)
  if (text.length <= 200) return text
  return `${text.slice(0, 197)}...`
}
