import { isIP } from 'node:net'
import { createClient } from '@redis/client'
import { createConnection } from 'mysql2'
import { Connection } from 'tedious'

const PORTS = { redis: 6379, mysql: 3306, sqlserver: 1433 } as const
const TIMEOUT_MS = 8_000
type Engine = keyof typeof PORTS
type FailureCode =
  | 'invalid'
  | 'unsupported'
  | 'network'
  | 'tls'
  | 'auth'
  | 'database'
  | 'timeout'
  | 'cancelled'

export type ConnectionTestResult =
  | { success: true; authenticated: true; databaseChecked: boolean }
  | { success: false; code: FailureCode; reason: string }

interface Target {
  engine: Engine
  host: string
  port: number
  instance?: string
  username: string
  password: string
  database: string
  tls: boolean
}

const FAILURE_MESSAGES: Record<FailureCode, string> = {
  invalid: '请检查主机、端口、库名和登录账号。',
  unsupported: '连通测试支持 Redis、MySQL 和 SQL Server。',
  network: '无法连接到服务，请检查主机、端口和网络。',
  tls: 'TLS 协商或证书校验失败，请检查连接加密设置和受信任证书。',
  auth: '服务拒绝登录，请检查账号、密码和登录权限。',
  database: '指定的库不存在，或该账号没有访问权限。',
  timeout: '连接或登录超时，请检查服务和网络后重试。',
  cancelled: '连通测试已取消。'
}

class ProbeFailure extends Error {
  /**
   * 创建仅携带安全错误分类的内部异常。
   * @param code 探测失败分类。
   * @returns 当前异常。
   */
  constructor(public readonly code: FailureCode) {
    super(FAILURE_MESSAGES[code])
  }
}

/**
 * 校验测试草稿只包含一个网络端点和允许的账号字段。
 * @param input 编辑器传入的尚未保存的连接字段。
 * @returns 可安全交给数据库驱动的连接目标。
 * @throws 不支持的引擎、不合法的端点或缺少账号时抛错。
 */
function parseTarget(input: Record<string, unknown>): Target {
  const { engine, tls } = input
  if (engine !== 'redis' && engine !== 'mysql' && engine !== 'sqlserver') {
    throw new ProbeFailure('unsupported')
  }
  if (
    typeof input.host !== 'string' ||
    input.host.length > 512 ||
    typeof input.username !== 'string' ||
    input.username.length > 320 ||
    typeof input.password !== 'string' ||
    input.password.length > 2048 ||
    typeof input.port !== 'string' ||
    typeof input.database !== 'string' ||
    input.database.length > 256
  ) {
    throw new ProbeFailure('invalid')
  }

  // 识别单个主机、IPv6 和 SQL Server 命名实例，拒绝在一次测试中连接多个节点。
  const address = input.host.trim()
  const endpoint = engine === 'sqlserver' ? address.replace(/^tcp:/i, '') : address
  const inline = /^(\[[\w:.%/-]+\]|[\p{L}\d_.-]+)(?:\\([\w$-]+))?(?:[:,](\d{1,5}))?$/u.exec(
    endpoint
  )
  const host = (inline?.[1] ?? endpoint).replace(/^\[|\]$/g, '')
  const instance = inline?.[2]
  const explicitPort = input.port.trim()
  const port = Number(inline?.[3] || explicitPort || PORTS[engine])
  const username = input.username.trim()
  const database = input.database.trim()
  if (
    (!isIP(host) && !/^[\p{L}\d_.-]+$/u.test(host)) ||
    (instance && engine !== 'sqlserver') ||
    (explicitPort && !/^\d{1,5}$/.test(explicitPort)) ||
    (inline?.[3] && explicitPort && Number(explicitPort) !== port) ||
    port < 1 ||
    port > 65535 ||
    (!username && (engine !== 'redis' || !input.password)) ||
    /[\p{Cc}]/u.test(database + username) ||
    (engine === 'redis' && database && !/^\d{1,10}$/.test(database))
  ) {
    throw new ProbeFailure('invalid')
  }
  return {
    engine,
    host,
    port,
    username,
    password: input.password,
    database,
    tls: tls === true,
    ...(instance && !inline?.[3] && !explicitPort ? { instance } : {})
  }
}

/**
 * 将驱动错误归类，原始错误不写日志、不返回给页面。
 * @param error 底层驱动异常。
 * @returns 可安全展示的错误分类。
 */
function classifyError(error: unknown): FailureCode {
  if (error instanceof ProbeFailure) return error.code
  const { code, number, message, cause } = (error ?? {}) as {
    code?: string
    number?: number
    message?: string
    cause?: unknown
  }
  if (
    number === 4060 ||
    number === 916 ||
    /^ER_(?:BAD_DB_ERROR|DBACCESS_DENIED_ERROR)$/.test(code ?? '') ||
    /cannot open database|無法開啟資料庫|无法打开数据库/i.test(message ?? '')
  )
    return 'database'
  if (/^(?:ELOGIN|ER_ACCESS_DENIED_ERROR|ER_ACCESS_DENIED_NO_PASSWORD_ERROR)$/.test(code ?? ''))
    return 'auth'
  if (/CERT|SSL|TLS|HANDSHAKE_SSL/i.test(code ?? '') || /certificate|TLS|SSL/i.test(message ?? ''))
    return 'tls'
  if (/TIMEOUT|ETIME/i.test(code ?? '') || /timed?\s*out/i.test(message ?? '')) return 'timeout'
  if (cause && cause !== error) return classifyError(cause)
  return 'network'
}

/**
 * 发起一次 Redis AUTH，并在填写了 DB 编号时验证 SELECT。
 * @param target 已验证的 Redis 目标。
 * @param signal 取消或超时信号。
 * @returns 连接、认证与可选选库完成后的 Promise。
 */
async function checkRedis(target: Target, signal: AbortSignal): Promise<void> {
  const client = createClient({
    socket: {
      host: target.host,
      port: target.port,
      reconnectStrategy: false,
      connectTimeout: TIMEOUT_MS,
      ...(target.tls ? { tls: true, servername: isIP(target.host) ? undefined : target.host } : {})
    },
    disableClientInfo: true
  })
  /**
   * 中断连接并终止所有挂起的 Redis 命令。
   * @returns 无返回值。
   */
  const close = (): void => {
    if (client.isOpen) client.destroy()
  }
  // 网络错误由等待中的操作处理，事件监听防止驱动重复抛出未处理异常。
  client.on('error', () => {})
  signal.addEventListener('abort', close, { once: true })
  try {
    signal.throwIfAborted()
    await client.connect()
    await client
      .sendCommand(['AUTH', ...(target.username ? [target.username] : []), target.password])
      .catch(
        /**
         * Redis 服务器拒绝 AUTH 时返回固定错误。
         * @param error 驱动抛出的错误。
         * @returns 无返回值。
         * @throws 认证拒绝或原网络错误。
         */
        (error: unknown): never => {
          if (error instanceof Error && /^(?:ERR|WRONGPASS|NOAUTH|NOPERM)\b/.test(error.message)) {
            throw new ProbeFailure('auth')
          }
          throw error
        }
      )
    if (target.database) {
      try {
        await client.sendCommand(['SELECT', target.database])
      } catch (error) {
        if (error instanceof Error && /^(?:ERR|NOPERM)\b/.test(error.message)) {
          throw new ProbeFailure('database')
        }
        throw error
      }
    }
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}

/**
 * 等待 MySQL 驱动完成握手、认证和指定库选择。
 * @param target 已验证的 MySQL 目标。
 * @param signal 取消或超时信号。
 * @returns 认证完成后的 Promise。
 */
async function checkMysql(target: Target, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const client = createConnection({
    host: target.host,
    port: target.port,
    user: target.username,
    password: target.password,
    database: target.database || undefined,
    connectTimeout: TIMEOUT_MS,
    ...(target.tls ? { ssl: { rejectUnauthorized: true, verifyIdentity: true } } : {})
  })
  try {
    await new Promise<void>(
      /**
       * 把一次性握手结果及取消事件转换为 Promise。
       * @param resolve 登录成功回调。
       * @param reject 登录失败或取消回调。
       * @returns 无返回值。
       */
      (resolve, reject) => {
        /**
         * 处理握手结果并释放取消监听。
         * @param error MySQL 握手结果。
         * @returns 无返回值。
         */
        const done = (error?: Error | null): void => {
          signal.removeEventListener('abort', cancel)
          if (error) reject(error)
          else resolve()
        }
        /**
         * 取消仍在进行的连接，套接字由 finally 销毁。
         * @returns 无返回值。
         */
        const cancel = (): void => done(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
        client.connect(done)
      }
    )
  } finally {
    client.destroy()
  }
}

/**
 * 以 SQL Server 登录账号对指定实例和数据库做一次连接。
 * @param target 已验证的 SQL Server 目标。
 * @param signal 取消或超时信号。
 * @returns 驱动收到认证结果后的 Promise。
 */
async function checkSqlServer(target: Target, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const connection = new Connection({
    server: target.host,
    authentication: {
      type: 'default',
      options: { userName: target.username, password: target.password }
    },
    options: {
      ...(target.instance ? { instanceName: target.instance } : { port: target.port }),
      database: target.database || undefined,
      encrypt: target.tls,
      trustServerCertificate: false,
      connectTimeout: TIMEOUT_MS,
      maxRetriesOnTransientErrors: 0
    }
  })
  try {
    await new Promise<void>(
      /**
       * 把 Tedious 的单次连接结果转换为可取消的 Promise。
       * @param resolve 登录成功回调。
       * @param reject 登录失败或取消回调。
       * @returns 无返回值。
       */
      (resolve, reject) => {
        /**
         * 处理驱动的登录回调并撤销取消监听。
         * @param error 登录错误。
         * @returns 无返回值。
         */
        const done = (error?: Error): void => {
          signal.removeEventListener('abort', cancel)
          if (error) reject(error)
          else resolve()
        }
        /**
         * 结束当前登录等待。
         * @returns 无返回值。
         */
        const cancel = (): void => done(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
        connection.on('error', done)
        connection.connect(done)
      }
    )
  } finally {
    connection.close()
  }
}

const check = { redis: checkRedis, mysql: checkMysql, sqlserver: checkSqlServer }

/**
 * 只连接用户指定的地址，验证其登录和可选库访问，结束后释放连接。
 * @param input 从当前密码箱编辑表单发来的连接草稿。
 * @param signal 密码箱窗口隐藏、锁定或编辑取消时触发的信号。
 * @returns 不包含账号、密码或驱动原始错误的测试结果。
 */
export async function testVaultConnection(
  input: Record<string, unknown>,
  signal: AbortSignal
): Promise<ConnectionTestResult> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const lifetime = AbortSignal.any([timeout, signal])
  try {
    const target = parseTarget(input)
    await check[target.engine](target, lifetime)
    lifetime.throwIfAborted()
    return { success: true, authenticated: true, databaseChecked: Boolean(target.database) }
  } catch (error) {
    const code = signal.aborted ? 'cancelled' : timeout.aborted ? 'timeout' : classifyError(error)
    return { success: false, code, reason: FAILURE_MESSAGES[code] }
  }
}
