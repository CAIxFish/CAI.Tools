/*! TRAE 个人版授权参数参考 JsonLing/trae-cn-provider c9bb0b4，MIT，见 resources/trae-quota.NOTICE.txt。 */
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { release } from 'node:os'
import { dirname, join } from 'node:path'
import { safeStorage, shell } from 'electron'
import type { AgentQuotaAdapter, AgentQuotaState } from '@shared/agentQuota'
import { getZToolsRoot } from '../appData/appDataPaths'
import { parseTraeQuota } from '../traeQuota/traeQuotaResponse'

const AUTHORIZATION_URL = 'https://www.trae.cn/authorization'
const TOKEN_URL = 'https://api.trae.cn/trae/api/v3/oauth/ExchangeToken'
const USAGE_URL = 'https://api.trae.cn/trae/api/v2/pay/web_user_ent_usage'
const CLIENT_ID = 'ono9krqynydwx5'
const CLIENT_VERSION = '3.4.1'
const MAX_RESPONSE_BYTES = 512 * 1024
const REQUEST_TIMEOUT = 15_000
const LOGIN_TIMEOUT = 15 * 60 * 1000
const numberFormat = new Intl.NumberFormat('en-US', {
  useGrouping: false,
  maximumFractionDigits: 4
})

interface TraeGrant {
  token: string
  expiresAt: number | null
}

interface TraeDependencies {
  openExternal: (url: string) => Promise<void>
  fetch: typeof fetch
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
 * 追加一次性设备标识，绑定本次授权码交换请求。
 * @returns TRAE 兼容授权所需的公开设备信息。
 */
function createDevice() {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const isMac = process.platform === 'darwin'
  return {
    DeviceID: randomUUID(),
    MachineID: createHash('sha512').update(randomUUID()).digest('hex'),
    PlatformCode: 'IDE_PC',
    DeviceType: 'PC',
    DeviceName: 'CAI.Tools',
    DeviceModel: '',
    DeviceBrand: isMac ? 'Apple' : 'PC',
    DeviceCPU: isMac && process.arch === 'arm64' ? 'Apple Silicon' : process.arch,
    OSInfo: isMac ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux',
    OSVersion: release(),
    ClientVersion: CLIENT_VERSION,
    DevicePublicKey: publicKey.export({ type: 'spki', format: 'pem' })
  }
}

/**
 * 构造固定官网域名下的授权页链接。
 * @param callbackUrl 本轮仅限回环网卡的临时回调地址。
 * @param traceId 厂商随授权回显的本轮随机标识。
 * @param verifier 保存在宿主进程中的 PKCE verifier。
 * @param device 本轮授权的设备信息。
 * @returns 可交给系统浏览器的授权地址。
 */
function authorizationUrl(
  callbackUrl: string,
  traceId: string,
  verifier: string,
  device: ReturnType<typeof createDevice>
): string {
  const url = new URL(AUTHORIZATION_URL)
  url.search = new URLSearchParams({
    login_version: '1',
    auth_from: 'trae',
    login_channel: 'native_ide',
    plugin_version: CLIENT_VERSION,
    auth_type: 'local',
    client_id: CLIENT_ID,
    redirect: '0',
    login_trace_id: traceId,
    auth_callback_url: callbackUrl,
    machine_id: device.MachineID,
    device_id: device.DeviceID,
    x_app_version: CLIENT_VERSION,
    x_app_type: 'stable',
    x_device_type:
      process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
    x_device_id: device.DeviceID,
    x_machine_id: device.MachineID,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256'
  }).toString()
  return url.href
}

/**
 * 从 TRAE 的封装对象读取授权码，限制所接受的对象深度。
 * @param value authCodeInfo 或其中一层对象。
 * @param depth 剩余可检查深度。
 * @returns 格式有效的授权码或 null。
 */
function findAuthCode(value: unknown, depth: number): string | null {
  const payload = record(value)
  const code = payload.AuthCode ?? payload.authCode ?? payload.auth_code ?? payload.code
  if (typeof code === 'string' && /^[!-~]{1,4096}$/.test(code)) return code
  if (depth <= 0) return null
  for (const item of Object.values(payload)) {
    const nested = findAuthCode(item, depth - 1)
    if (nested) return nested
  }
  return null
}

/**
 * 从已验证路径的回调读取已实测的 authCodeInfo 结构。
 * @param url 浏览器回调地址。
 * @returns 单个授权码，其他回调格式返回空值。
 */
function readCallbackCode(url: URL): string | null {
  const [value, duplicate] = url.searchParams.getAll('authCodeInfo')
  if (!value || duplicate !== undefined) return null
  try {
    return findAuthCode(JSON.parse(value), 3)
  } catch {
    return null
  }
}

/**
 * 返回本机回调页面，不写出授权码、凭据或服务端信息。
 * @param response 本机 HTTP 响应。
 * @param status HTTP 状态。
 * @param text 对用户显示的固定文案。
 * @returns 无返回值。
 */
function replyCallback(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    Connection: 'close'
  })
  response.end(text)
}

/**
 * 在系统浏览器开启授权并等待本轮一次性回环回调。
 * @param openExternal 系统浏览器打开接口。
 * @param verifier 本轮 PKCE verifier。
 * @param device 本轮授权的设备信息。
 * @param signal 用户取消或等待超时信号。
 * @returns 已穿过临时回调校验的授权码。
 * @throws 监听失败、浏览器打开失败或授权等待取消时抛错。
 */
async function receiveAuthorization(
  openExternal: TraeDependencies['openExternal'],
  verifier: string,
  device: ReturnType<typeof createDevice>,
  signal: AbortSignal
): Promise<string> {
  signal.throwIfAborted()
  // 官网使用固定回调路径，通过回显的随机标识与 PKCE 绑定本轮授权。
  const callbackPath = '/authorize'
  const traceId = randomUUID()
  const server = createServer({
    headersTimeout: 10_000,
    requestTimeout: 15_000,
    maxHeaderSize: 16_384
  })
  server.maxConnections = 8

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('TRAE 回调端口不可用')
    const authority = '127.0.0.1:' + address.port
    const origin = 'http://' + authority
    signal.throwIfAborted()

    let received = false
    let abort: (() => void) | undefined
    try {
      return await new Promise<string>((resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        server.on('error', reject)
        server.on(
          'request',
          /**
           * 校验本次授权的回环请求，只接收一个有效授权码。
           * @param request 本机浏览器发起的 HTTP 请求。
           * @param response 回调页面响应。
           * @returns 无返回值。
           */
          (request: IncomingMessage, response: ServerResponse): void => {
            const target = request.url
            if (
              request.method !== 'GET' ||
              request.headers.host !== authority ||
              !target?.startsWith(callbackPath + '?') ||
              target.length > 8192 ||
              received ||
              signal.aborted
            ) {
              replyCallback(response, 404, '授权回调不可用。')
              return
            }
            const callback = new URL(target, origin)
            const [returnedTrace, duplicateTrace] = callback.searchParams.getAll('loginTraceID')
            if (returnedTrace !== traceId || duplicateTrace !== undefined) {
              replyCallback(response, 403, '授权回调与本轮请求不匹配。')
              return
            }
            const code = readCallbackCode(callback)
            if (!code) {
              replyCallback(response, 400, '未收到有效授权码，请重新完成官网授权。')
              return
            }
            received = true
            replyCallback(response, 200, '授权信息已收到，请返回 CAI.Tools 查看结果。')
            resolve(code)
          }
        )
        // 等本机监听就绪后交给默认浏览器，设置页不承载登录文档。
        void openExternal(authorizationUrl(origin + callbackPath, traceId, verifier, device)).catch(
          reject
        )
      })
    } finally {
      if (abort) signal.removeEventListener('abort', abort)
    }
  } finally {
    server.close()
    // 用户取消后清理挂起的连接，正常回调响应则由关闭头结束。
    if (signal.aborted) server.closeAllConnections()
  }
}

/**
 * 向固定的 TRAE 接口提交 JSON，拒绝跳转并限制返回体积。
 * @param fetchRequest HTTP 客户端。
 * @param url 本模块固定的 HTTPS 接口。
 * @param body 请求数据。
 * @param signal 当前操作取消信号。
 * @param headers 可选的签入头。
 * @returns HTTP 状态及验证过体积的响应对象。
 * @throws 网络失败、响应异常或请求取消时抛错。
 */
async function postJson(
  fetchRequest: typeof fetch,
  url: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  headers: Record<string, string> = {}
): Promise<{ status: number; payload: Record<string, unknown> }> {
  const response = await fetchRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)])
  })
  if (!response.ok) {
    await response.body?.cancel()
    return { status: response.status, payload: {} }
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('TRAE 接口未返回响应正文')
  let size = 0
  const chunks: Buffer[] = []
  try {
    // 从流读取上限内的 JSON，服务端正文与错误信息均不进入日志或界面。
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new Error('TRAE 接口响应过大')
      chunks.push(Buffer.from(value))
    }
    return {
      status: response.status,
      payload: record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/**
 * 解析服务器给出的令牌过期时间。
 * @param value 绝对秒数、毫秒数或时间字符串。
 * @returns 毫秒时间戳，缺失时交由服务端判断。
 */
function expiresAt(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const number = Number(value)
  const time = Number.isFinite(number)
    ? number < 1e12
      ? number * 1000
      : number
    : typeof value === 'string'
      ? Date.parse(value)
      : NaN
  return Number.isFinite(time) && time > 0 ? time : null
}

/**
 * 用匹配的 PKCE verifier 交换授权码，只保留读取额度使用的访问令牌。
 * @param deps 浏览器及请求依赖。
 * @param code 已验证的授权码。
 * @param verifier 与授权挑战匹配的 PKCE verifier。
 * @param device 本轮授权的设备信息。
 * @param signal 当前操作取消信号。
 * @returns 访问令牌和可选的失效时间。
 * @throws 授权交换被拒绝或未返回令牌时抛错。
 */
async function exchangeCode(
  deps: TraeDependencies,
  code: string,
  verifier: string,
  device: ReturnType<typeof createDevice>,
  signal: AbortSignal
): Promise<TraeGrant> {
  const { status, payload } = await postJson(
    deps.fetch,
    TOKEN_URL,
    {
      ClientID: CLIENT_ID,
      AuthCode: code,
      CodeVerifier: verifier,
      DeviceInfo: device,
      IDEVersion: CLIENT_VERSION
    },
    signal
  )
  const envelopeError = record(record(payload.ResponseMetadata).Error)
  const result = record(payload.Result ?? payload.Data)
  const token = result.Token ?? result.token ?? result.AccessToken
  if (
    status !== 200 ||
    (payload.code !== undefined && payload.code !== 0 && payload.code !== '0') ||
    Object.keys(envelopeError).length > 0 ||
    typeof token !== 'string' ||
    !/^[!-~]{1,8192}$/.test(token)
  ) {
    throw new Error('TRAE 登录交换失败')
  }
  return {
    token,
    expiresAt: expiresAt(result.TokenExpireAt ?? result.tokenExpireAt ?? result.expiredAt)
  }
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
 * 获取本机 TRAE 额度专用的加密凭据文件。
 * @returns 路径位于设备的数据根目录下。
 */
function credentialPath(): string {
  return join(getZToolsRoot(), 'agent-quota', 'trae-cn.dat')
}

/**
 * 读取本机通过系统密钥存储加密的访问令牌。
 * @returns 可解析的访问令牌，缺失或无法解密时返回 null。
 */
function loadGrant(): TraeGrant | null {
  try {
    const path = credentialPath()
    if (!hasEncryptedStorage() || statSync(path).size > 64 * 1024) return null
    const { token, expiresAt: time } = record(
      JSON.parse(safeStorage.decryptString(readFileSync(path)))
    )
    if (typeof token !== 'string' || !/^[!-~]{1,8192}$/.test(token)) return null
    return { token, expiresAt: typeof time === 'number' && Number.isFinite(time) ? time : null }
  } catch {
    return null
  }
}

/**
 * 持久化本轮加密凭据，写入失败则移除旧账号凭据并保留内存会话。
 * @param grant 已交换成功的访问令牌。
 * @returns 无返回值。
 * @throws 无法移除旧账号凭据时抛错。
 */
function saveGrant(grant: TraeGrant): void {
  const destination = credentialPath()
  if (!hasEncryptedStorage()) {
    rmSync(destination, { force: true })
    return
  }
  const temporary = destination + '.' + randomUUID()
  try {
    // 同目录原子替换，避免失败之后仍从磁盘读到旧账号。
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, safeStorage.encryptString(JSON.stringify(grant)), {
      flag: 'wx',
      mode: 0o600
    })
    renameSync(temporary, destination)
  } catch {
    rmSync(destination, { force: true })
  } finally {
    rmSync(temporary, { force: true })
  }
}

/**
 * 读取汇总中的非负数值并按用量页精度去掉浮点尾差。
 * @param value 积分数值或十进制字符串。
 * @returns 显示字符串，缺失时返回 undefined。
 */
function displayCredits(value: unknown): string | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(\.\d+)?$/.test(value)))
    return
  const amount = Number(value)
  return Number.isFinite(amount) && amount >= 0 ? numberFormat.format(amount) : undefined
}

/**
 * 建立 TRAE 额度适配器，专用令牌不经过设置页或 Electron 网页会话。
 * @param deps 可为测试替换的系统浏览器及请求接口。
 * @returns 额度查询以及本地授权清除方法。
 */
export function createTraeQuotaAdapter(
  deps: TraeDependencies
): AgentQuotaAdapter & { disconnect(): void } {
  let grant: TraeGrant | null = null

  /**
   * 清除 CAI.Tools 本地的 TRAE 授权。
   * @returns 无返回值。
   * @throws 删除加密凭据失败时抛错。
   */
  function disconnect(): void {
    grant = null
    rmSync(credentialPath(), { force: true })
  }

  /**
   * 只读查询本次授权账号的 TRAE 个人积分。
   * @param signal 当前操作取消信号。
   * @returns 可供设置页显示的额度状态。
   * @throws 请求取消时抛错。
   */
  async function refresh(signal: AbortSignal): Promise<AgentQuotaState> {
    signal.throwIfAborted()
    grant ??= loadGrant()
    if (grant && grant.expiresAt !== null && grant.expiresAt <= Date.now()) {
      disconnect()
    }
    if (!grant) return { status: 'sign-in-required', reading: null }
    const token = grant.token

    try {
      const { status, payload } = await postJson(
        deps.fetch,
        USAGE_URL,
        { require_usage: true },
        signal,
        {
          Authorization: 'Cloud-IDE-JWT ' + token,
          'X-Cloudide-Token': token,
          'X-Ide-Token': token,
          'User-Agent': 'Trae/3.4.6'
        }
      )
      signal.throwIfAborted()
      if (
        [401, 403].includes(status) ||
        [401, 403, '401', '403'].includes(payload.code as number | string)
      ) {
        if (grant?.token === token) disconnect()
        return { status: 'sign-in-required', reading: null }
      }

      const checkedAt = Date.now()
      const quota = status === 200 && parseTraeQuota(payload, checkedAt)
      if (quota) {
        const summary = record(record(payload.data ?? payload).usage_summary)
        return {
          status: 'ready',
          reading: {
            checkedAt,
            metrics: [
              {
                label: '个人积分',
                unit: '积分',
                remaining: displayCredits(quota.remaining),
                total: displayCredits(summary.total_amount),
                used: displayCredits(summary.consumed_amount)
              },
              ...quota.packs.map((pack) => ({
                label: pack.name,
                unit: '积分',
                remaining: displayCredits(pack.remaining),
                expiresAt: pack.expiresAt ?? undefined
              }))
            ]
          }
        }
      }
    } catch {
      signal.throwIfAborted()
    }
    return {
      status: 'unavailable',
      reading: null,
      message: '暂时无法读取 TRAE CN 个人积分，请稍后重试。'
    }
  }

  /**
   * 发起外部网页登录，完成本轮授权后立即查询积分。
   * @param signal 当前操作取消信号。
   * @returns 查询得到的额度状态。
   * @throws 用户取消时抛错。
   */
  async function connect(signal: AbortSignal): Promise<AgentQuotaState> {
    try {
      const verifier = randomBytes(48).toString('base64url')
      const device = createDevice()
      const code = await receiveAuthorization(
        deps.openExternal,
        verifier,
        device,
        AbortSignal.any([signal, AbortSignal.timeout(LOGIN_TIMEOUT)])
      )
      const next = await exchangeCode(deps, code, verifier, device, signal)
      signal.throwIfAborted()
      // 只有本轮换码成功后才替换设备上保存的授权。
      saveGrant(next)
      grant = next
      return await refresh(signal)
    } catch (error) {
      signal.throwIfAborted()
      const message =
        error instanceof DOMException && error.name === 'TimeoutError'
          ? '浏览器授权等待已超时，请重新连接 TRAE CN。'
          : 'TRAE CN 授权未完成，请重新连接。'
      return { status: 'unavailable', reading: null, message }
    }
  }

  return { connect, refresh, disconnect }
}

export const traeQuotaAdapter = createTraeQuotaAdapter({
  openExternal: (url) => shell.openExternal(url),
  /**
   * 通过宿主的 Fetch 发出本次只读授权或额度请求。
   * @param input 固定的厂商请求地址。
   * @param options 本次请求的参数和取消信号。
   * @returns 厂商响应。
   */
  fetch: (input, options) => fetch(input, options)
})
