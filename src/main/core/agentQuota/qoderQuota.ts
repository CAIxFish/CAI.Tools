/*! Qoder 设备授权与用量端点参考 zhanghaojie513/waygate-qoder，MIT，见 resources/qoder-quota.NOTICE.txt。 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { safeStorage, shell } from 'electron'
import type { AgentQuotaAdapter, AgentQuotaState } from '@shared/agentQuota'
import { getZToolsRoot } from '../appData/appDataPaths'
import { parseQoderQuota, parseQoderTimestamp } from './qoderQuotaResponse'

const AUTHORIZATION_URL = 'https://qoder.com/device/selectAccounts'
const POLL_URL = 'https://openapi.qoder.sh/api/v1/deviceToken/poll'
const REFRESH_URL = 'https://openapi.qoder.sh/api/v1/deviceToken/refresh'
const USAGE_URLS = [
  'https://openapi.qoder.sh/api/v2/quota/usage',
  'https://openapi.qoder.sh/sash/api/v2/me/usage'
] as const
const CLIENT_ID = 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb'
const CLIENT_TYPE = '10'
const MAX_RESPONSE_BYTES = 512 * 1024
const REQUEST_TIMEOUT = 15_000
const DEVICE_LOGIN_TIMEOUT = 5 * 60 * 1000
const DEFAULT_POLL_INTERVAL = 2_000
const REFRESH_MARGIN_MS = 5 * 60 * 1000
const MAX_CONSECUTIVE_POLL_ERRORS = 3
const TOKEN_PATTERN = /^[!-~]{1,8192}$/

interface QoderGrant {
  token: string
  refreshToken: string | null
  expiresAt: number | null
  refreshExpiresAt: number | null
  machineId: string
}

export interface QoderDependencies {
  openExternal: (url: string) => Promise<void>
  fetch: typeof fetch
  pollIntervalMs?: number
  loginTimeoutMs?: number
}

/**
 * 将第三方 JSON 限定为便于读取字段的对象。
 * @param value 未验证的数据。
 * @returns 普通对象或空对象。
 */
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * 校验来自上游或本地存储的令牌格式，拒绝空白与超长值。
 * @param value 待校验的令牌字符串。
 * @returns 合法令牌，否则返回 null。
 */
function validToken(value: unknown): string | null {
  return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : null
}

/**
 * 确认当前平台的 Electron 加密有系统密钥存储支持。
 * @returns 是否可持久化设备凭据。
 */
function hasEncryptedStorage(): boolean {
  return (
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
  )
}

/**
 * 获取本机 Qoder 国际版额度专用的加密凭据文件。
 * @returns 位于设备数据根目录下的路径。
 */
function credentialPath(): string {
  return join(getZToolsRoot(), 'agent-quota', 'qoder.dat')
}

/**
 * 获取本机 Qoder 国际版设备授权使用的稳定设备标识文件。
 * @returns 位于设备数据根目录下的路径。
 */
function machineIdPath(): string {
  return join(getZToolsRoot(), 'agent-quota', 'qoder-machine-id')
}

/**
 * 原子写入本机私有文件，避免并发或写入中断留下半份凭据。
 * @param destination 目标文件绝对路径。
 * @param content 待写入的文本或密文缓冲区。
 * @returns 无返回值。
 * @throws 目录创建、写入或原子替换失败时抛错。
 */
function writePrivateAtomic(destination: string, content: string | Buffer): void {
  const temporary = destination + '.' + randomUUID()
  try {
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/**
 * 读取或生成本机持久化机器标识，避免每次授权被上游识别为新设备。
 * @returns 稳定的设备标识字符串。
 */
function loadOrCreateMachineId(): string {
  const path = machineIdPath()
  try {
    if (statSync(path).size <= 256) {
      const saved = readFileSync(path, 'utf8').trim()
      if (/^[A-Za-z0-9._-]{8,128}$/.test(saved)) return saved
    }
  } catch {
    // 首次授权或文件损坏时重新生成。
  }
  const generated = `cai-tools-${randomUUID()}`
  try {
    writePrivateAtomic(path, generated)
  } catch {
    // 持久化失败不阻断本次授权。
  }
  return generated
}

/**
 * 读取本机通过系统密钥存储加密保存的 Qoder 令牌。
 * @returns 可解析的授权信息，缺失或无法解密时返回 null。
 */
function loadGrant(): QoderGrant | null {
  try {
    const path = credentialPath()
    if (!hasEncryptedStorage() || statSync(path).size > 64 * 1024) return null
    const parsed = record(JSON.parse(safeStorage.decryptString(readFileSync(path))))
    const token = validToken(parsed.token)
    if (!token) return null
    const refreshToken = validToken(parsed.refreshToken)
    const expiresAt =
      typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)
        ? parsed.expiresAt
        : null
    const refreshExpiresAt =
      typeof parsed.refreshExpiresAt === 'number' && Number.isFinite(parsed.refreshExpiresAt)
        ? parsed.refreshExpiresAt
        : null
    const machineId =
      typeof parsed.machineId === 'string' && /^[A-Za-z0-9._-]{8,128}$/.test(parsed.machineId)
        ? parsed.machineId
        : loadOrCreateMachineId()
    return { token, refreshToken, expiresAt, refreshExpiresAt, machineId }
  } catch {
    return null
  }
}

/**
 * 持久化加密凭据；系统密钥存储不可用或写入失败时清理旧凭据。
 * @param grant 已验证的访问与刷新令牌。
 * @returns 无返回值。
 */
function saveGrant(grant: QoderGrant): void {
  const destination = credentialPath()
  if (!hasEncryptedStorage()) {
    rmSync(destination, { force: true })
    return
  }
  try {
    writePrivateAtomic(destination, safeStorage.encryptString(JSON.stringify(grant)))
  } catch {
    // 写入失败时移除旧账号凭据，防止重启后回退到旧账号。
    rmSync(destination, { force: true })
  }
}

/**
 * 解析上游令牌响应中的到期时间，兼容绝对时间戳与相对秒数。
 * @param absolute 绝对时间戳字段（如 expires_at）。
 * @param relativeSeconds 相对有效期秒数字段（如 expires_in）。
 * @param now 当前毫秒时间戳。
 * @returns 毫秒到期时间，缺失时返回 null。
 */
function resolveExpiry(absolute: unknown, relativeSeconds: unknown, now: number): number | null {
  const parsedAbsolute = parseQoderTimestamp(absolute)
  if (parsedAbsolute !== undefined) return parsedAbsolute
  if (
    typeof relativeSeconds === 'number' &&
    Number.isFinite(relativeSeconds) &&
    relativeSeconds > 0
  ) {
    return Math.round(now + relativeSeconds * 1000)
  }
  return null
}

/**
 * 构造固定国际版域名下的设备授权页面链接。
 * @param challenge PKCE S256 挑战值。
 * @param nonce 本轮设备授权一次性标识。
 * @param machineId 本机持久化设备标识。
 * @returns 可交由系统浏览器打开的官网授权地址。
 */
function authorizationUrl(challenge: string, nonce: string, machineId: string): string {
  const url = new URL(AUTHORIZATION_URL)
  url.search = new URLSearchParams({
    challenge,
    challenge_method: 'S256',
    nonce,
    machine_id: machineId,
    client_id: CLIENT_ID
  }).toString()
  return url.href
}

/**
 * 向固定 Qoder 国际版 OpenAPI 发起受限 JSON 请求，拒绝跳转并限制响应体积。
 * @param fetchRequest HTTP 客户端。
 * @param url 固定的 HTTPS 接口地址。
 * @param method HTTP 方法。
 * @param signal 当前操作的取消信号。
 * @param options 可选请求头与 JSON 请求体。
 * @returns HTTP 状态与解析后的 JSON 对象。
 * @throws 网络失败、响应超限或操作取消时抛错。
 */
async function requestJson(
  fetchRequest: typeof fetch,
  url: string,
  method: 'GET' | 'POST',
  signal: AbortSignal,
  options: { headers?: Record<string, string>; body?: Record<string, unknown> } = {}
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'Qoder',
    ...options.headers
  }
  if (method === 'POST') headers['Content-Type'] = 'application/json'

  const response = await fetchRequest(url, {
    method,
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)])
  })

  const reader = response.body?.getReader()
  if (!reader) return { status: response.status, payload: {} }

  let size = 0
  const chunks: Buffer[] = []
  try {
    // 严格限制流式读取体积，且服务端原始文本不进入日志或界面。
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new Error('Qoder 接口响应过大')
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return { status: response.status, payload: {} }
  try {
    return { status: response.status, payload: record(JSON.parse(raw)) }
  } catch {
    return { status: response.status, payload: {} }
  }
}

/**
 * 判断响应是否表示访问令牌已失效或被拒绝。
 * @param status HTTP 状态码。
 * @param payload 响应 JSON 对象。
 * @returns 是否需要刷新令牌或重新授权。
 */
function isAuthRejected(status: number, payload: Record<string, unknown>): boolean {
  if (status === 401 || status === 403) return true
  const code = payload.code ?? payload.errorCode
  return (
    code === 401 ||
    code === 403 ||
    code === '401' ||
    code === '403' ||
    code === 'TOKEN_INVALID' ||
    code === 'Unauthorized'
  )
}

/**
 * 使用轮询接口等待用户在系统浏览器完成 Qoder 国际版设备授权。
 * @param fetchRequest HTTP 客户端。
 * @param nonce 本轮授权随机标识。
 * @param verifier 本轮 PKCE verifier。
 * @param machineId 本机稳定设备标识。
 * @param pollIntervalMs 轮询间隔毫秒数。
 * @param deadline 含取消与超时的截止信号。
 * @returns 成功交换到的授权凭据。
 * @throws 授权超时、被取消或上游拒绝时抛错。
 */
async function pollDeviceToken(
  fetchRequest: typeof fetch,
  nonce: string,
  verifier: string,
  machineId: string,
  pollIntervalMs: number,
  deadline: AbortSignal
): Promise<QoderGrant> {
  const url = new URL(POLL_URL)
  url.search = new URLSearchParams({
    nonce,
    verifier,
    challenge_method: 'S256'
  }).toString()

  let consecutiveErrors = 0
  for (;;) {
    deadline.throwIfAborted()
    let status: number
    let payload: Record<string, unknown>
    try {
      const result = await requestJson(fetchRequest, url.href, 'GET', deadline)
      status = result.status
      payload = result.payload
      consecutiveErrors = 0
    } catch (error) {
      deadline.throwIfAborted()
      // 容忍短时连接抖动，连续失败超限时中止等待。
      consecutiveErrors++
      if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) throw error
      await delay(pollIntervalMs, undefined, { signal: deadline })
      continue
    }

    // 404 / 202 表示用户尚未在浏览器完成确认，继续轮询。
    if (status === 404 || status === 202) {
      await delay(pollIntervalMs, undefined, { signal: deadline })
      continue
    }
    if (status !== 200) {
      throw new Error('Qoder 设备授权轮询失败')
    }

    const token = validToken(
      payload.token ?? payload.device_token ?? payload.access_token ?? payload.accessToken
    )
    if (!token) {
      await delay(pollIntervalMs, undefined, { signal: deadline })
      continue
    }

    const now = Date.now()
    return {
      token,
      refreshToken: validToken(payload.refresh_token ?? payload.refreshToken),
      expiresAt: resolveExpiry(payload.expires_at ?? payload.expiresAt, payload.expires_in, now),
      refreshExpiresAt: resolveExpiry(
        payload.refresh_token_expires_at ?? payload.refreshTokenExpiresAt,
        payload.refresh_token_expires_in,
        now
      ),
      machineId
    }
  }
}

/**
 * 建立 Qoder 国际版纯 HTTPS 额度适配器，支持系统浏览器设备授权、自动续期与清除授权。
 * @param deps 可为测试替换的系统浏览器及请求依赖。
 * @returns 额度查询及本地授权清除适配器。
 */
export function createQoderQuotaAdapter(
  deps: QoderDependencies
): AgentQuotaAdapter & { disconnect(): void } {
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL
  const loginTimeoutMs = deps.loginTimeoutMs ?? DEVICE_LOGIN_TIMEOUT
  let grant: QoderGrant | null = null

  /**
   * 清除 CAI.Tools 本地保存的 Qoder 国际版加密授权。
   * @returns 无返回值。
   */
  function disconnect(): void {
    grant = null
    rmSync(credentialPath(), { force: true })
  }

  /**
   * 尝试使用 refresh_token 续期并立即原子写回轮换后的新令牌。
   * @param current 当前持有的授权。
   * @param signal 当前操作取消信号。
   * @returns 续期后的授权；刷新令牌失效或不存在时返回 null。
   * @throws 网络抖动、上游 5xx 或操作取消时抛错，此时不删除已有凭据。
   */
  async function renewGrant(current: QoderGrant, signal: AbortSignal): Promise<QoderGrant | null> {
    if (
      !current.refreshToken ||
      (current.refreshExpiresAt !== null && current.refreshExpiresAt <= Date.now())
    ) {
      if (grant?.token === current.token) disconnect()
      return null
    }

    const { status, payload } = await requestJson(deps.fetch, REFRESH_URL, 'POST', signal, {
      body: {
        refresh_token: current.refreshToken,
        machine_id: current.machineId,
        machine_type: 'cli'
      }
    })
    signal.throwIfAborted()

    if (status === 400 || isAuthRejected(status, payload)) {
      if (grant?.token === current.token) disconnect()
      return null
    }
    if (status !== 200) throw new Error('Qoder 刷新令牌接口异常')

    const nextToken = validToken(
      payload.device_token ?? payload.token ?? payload.access_token ?? payload.accessToken
    )
    if (!nextToken) throw new Error('Qoder 刷新响应缺少有效令牌')

    const now = Date.now()
    const next: QoderGrant = {
      token: nextToken,
      // refresh_token 会轮换，优先保留服务端返回的新值并立即落盘。
      refreshToken:
        validToken(payload.refresh_token ?? payload.refreshToken) ?? current.refreshToken,
      expiresAt: resolveExpiry(payload.expires_at ?? payload.expiresAt, payload.expires_in, now),
      refreshExpiresAt:
        resolveExpiry(
          payload.refresh_token_expires_at ?? payload.refreshTokenExpiresAt,
          payload.refresh_token_expires_in,
          now
        ) ?? current.refreshExpiresAt,
      machineId: current.machineId
    }
    saveGrant(next)
    grant = next
    return next
  }

  /**
   * 带单次连接抖动重试的只读额度请求，依次尝试 OpenAPI v2 与 sash v2 端点。
   * @param token 当前有效的访问令牌。
   * @param signal 当前操作取消信号。
   * @returns 成功解析后的额度项、鉴权拒绝信号或暂不可用状态。
   * @throws 操作取消时抛错。
   */
  async function fetchUsage(
    token: string,
    signal: AbortSignal
  ): Promise<
    | { kind: 'ok'; metrics: ReturnType<typeof parseQoderQuota> }
    | { kind: 'auth-rejected' }
    | { kind: 'unavailable' }
  > {
    const headers = {
      Authorization: 'Bearer ' + token,
      'Cosy-ClientType': CLIENT_TYPE
    }

    for (const endpoint of USAGE_URLS) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const { status, payload } = await requestJson(deps.fetch, endpoint, 'GET', signal, {
            headers
          })
          signal.throwIfAborted()
          if (isAuthRejected(status, payload)) return { kind: 'auth-rejected' }
          if (status === 200) {
            const metrics = parseQoderQuota(payload)
            if (metrics.length > 0) return { kind: 'ok', metrics }
          }
          // 收到非网络类 HTTP 响应后不再同端点重试，直接切换备选端点。
          break
        } catch {
          signal.throwIfAborted()
          if (attempt === 0) continue
        }
      }
    }
    return { kind: 'unavailable' }
  }

  /**
   * 只读查询已授权 Qoder 国际版账号的实时额度，临期或 401 时自动续期。
   * @param signal 当前操作取消信号。
   * @returns 可供设置页展示的额度状态。
   * @throws 操作取消时抛错。
   */
  async function refresh(signal: AbortSignal): Promise<AgentQuotaState> {
    signal.throwIfAborted()
    grant ??= loadGrant()
    if (!grant) return { status: 'sign-in-required', reading: null }

    let active: QoderGrant | null = grant
    let renewed = false
    try {
      // 距离过期不足 5 分钟时先主动续期，减少无谓 401 往返。
      if (active.expiresAt !== null && active.expiresAt - Date.now() <= REFRESH_MARGIN_MS) {
        active = await renewGrant(active, signal)
        renewed = true
        if (!active) return { status: 'sign-in-required', reading: null }
      }

      let outcome = await fetchUsage(active.token, signal)
      if (outcome.kind === 'auth-rejected' && !renewed) {
        active = await renewGrant(active, signal)
        if (!active) return { status: 'sign-in-required', reading: null }
        outcome = await fetchUsage(active.token, signal)
      }

      if (outcome.kind === 'auth-rejected') {
        if (grant?.token === active.token) disconnect()
        return { status: 'sign-in-required', reading: null }
      }
      if (outcome.kind === 'ok') {
        return {
          status: 'ready',
          reading: { checkedAt: Date.now(), metrics: outcome.metrics }
        }
      }
    } catch {
      signal.throwIfAborted()
    }

    return {
      status: 'unavailable',
      reading: null,
      message: '暂时无法读取 Qoder 国际版额度，请稍后重试。'
    }
  }

  /**
   * 在系统默认浏览器发起 Qoder 国际版 PKCE 设备授权，成功后立即查询额度。
   * @param signal 用户取消操作的信号。
   * @returns 授权或查询的最终状态。
   * @throws 用户取消时抛错。
   */
  async function connect(signal: AbortSignal): Promise<AgentQuotaState> {
    signal.throwIfAborted()
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url')
    const nonce = randomUUID()
    const machineId = loadOrCreateMachineId()
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(loginTimeoutMs)])

    try {
      // 先交由系统浏览器打开固定国际版授权页，设置页不承载登录文档。
      await deps.openExternal(authorizationUrl(challenge, nonce, machineId))
      const next = await pollDeviceToken(
        deps.fetch,
        nonce,
        verifier,
        machineId,
        pollIntervalMs,
        deadline
      )
      signal.throwIfAborted()
      // 只有整轮设备取票成功后才替换本机保存的加密授权。
      saveGrant(next)
      grant = next
      return await refresh(signal)
    } catch (error) {
      signal.throwIfAborted()
      const message =
        error instanceof DOMException && error.name === 'TimeoutError'
          ? '浏览器授权等待已超时，请重新连接 Qoder 国际版。'
          : 'Qoder 国际版授权未完成，请重新连接。'
      return { status: 'unavailable', reading: null, message }
    }
  }

  return { connect, refresh, disconnect }
}

export const qoderQuotaAdapter = createQoderQuotaAdapter({
  openExternal: (url) => shell.openExternal(url),
  /**
   * 通过宿主原生 Fetch 发出只读设备授权、续期或额度请求。
   * @param input 固定的厂商请求地址。
   * @param options 本次请求的参数和取消信号。
   * @returns 厂商响应。
   */
  fetch: (input, options) => fetch(input, options)
})
