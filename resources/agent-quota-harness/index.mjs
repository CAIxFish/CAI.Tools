import { randomUUID } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'cai-agent-quota-harness'
export const inject = ['deepseekAccount']

const REQUEST_NAME = /^request-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.json$/
const WALLET_CURRENCY = /^[A-Z]{3}$/
const WALLET_BALANCE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
const REQUEST_LIMIT = 1024
const MAX_REQUEST_AGE_MS = 60_000

/**
 * 读取单次查询请求，忽略非普通文件、过期及协议不匹配的请求。
 * @param {string} pathname 桥接目录内的请求文件。
 * @param {string} id 从文件名提取的请求标识。
 * @returns {{id: string, expiresAt: number} | null} 有效请求或空值。
 */
function readRequest(pathname, id) {
  try {
    // 只取固定大小的数据，避免异常文件占用宿主内存。
    if (!lstatSync(pathname).isFile()) return null
    const fd = openSync(pathname, 'r')
    try {
      if (!fstatSync(fd).isFile()) return null
      const bytes = Buffer.alloc(REQUEST_LIMIT + 1)
      const length = readSync(fd, bytes, 0, bytes.length, 0)
      if (length > REQUEST_LIMIT) return null
      const request = JSON.parse(bytes.subarray(0, length).toString('utf8'))
      const now = Date.now()
      if (
        request?.id !== id ||
        !Number.isSafeInteger(request.expiresAt) ||
        request.expiresAt <= now ||
        request.expiresAt > now + MAX_REQUEST_AGE_MS
      )
        return null
      return request
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
}

/**
 * 将 Harness 钱包数组缩减为币种与精确十进制字符串。
 * @param {unknown} value 从宿主账号服务读取的钱包。
 * @returns {{currency: string, balance: string}[]} 可返回给 CAI.Tools 的余额字段。
 */
function projectWallets(value) {
  if (!Array.isArray(value)) return []
  return value
    .slice(0, 32)
    .filter(
      (wallet) =>
        typeof wallet?.currency === 'string' &&
        WALLET_CURRENCY.test(wallet.currency) &&
        typeof wallet.balance === 'string' &&
        wallet.balance.length <= 80 &&
        WALLET_BALANCE.test(wallet.balance)
    )
    .map(({ currency, balance }) => ({ currency, balance }))
}

/**
 * 将响应以单次原子改名发布给 CAI.Tools。
 * @param {string} directory 仅用于额度桥接的目录。
 * @param {string} id 请求标识。
 * @param {object} response 已脱敏的响应。
 * @returns {void} 无返回值。
 * @throws {Error} 文件不可写或不能发布时抛出。
 */
function publish(directory, id, response) {
  const destination = join(directory, `response-${id}.json`)
  const temp = join(directory, `publish-${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, JSON.stringify(response), { flag: 'wx', mode: 0o600 })
    renameSync(temp, destination)
  } finally {
    rmSync(temp, { force: true })
  }
}

/**
 * 通过 Harness 自己的账号服务处理本地只读余额请求。
 * @param {object} ctx Harness 插件上下文。
 * @returns {void} 无返回值，监听器随插件生命周期释放。
 */
export function apply(ctx) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const directory = join(home, 'cai-agent-quota-harness')
  const active = new Set()
  let disposed = false
  let watcher

  /**
   * 消费指定文件对应的单个查询，并保证已取消的请求不再产生响应。
   * @param {unknown} filename 桥接目录发出的文件名。
   * @returns {Promise<void>} 处理本次查询后结束。
   */
  async function onRequest(filename) {
    if (disposed || typeof filename !== 'string') return
    const id = REQUEST_NAME.exec(filename)?.[1]
    if (!id || active.has(id) || active.size >= 4) return

    const requestPath = join(directory, filename)
    if (!readRequest(requestPath, id)) return
    active.add(id)
    try {
      let response
      try {
        // 凭据由 Harness 所有，调用方只会看到状态与钱包金额。
        const snapshot = await ctx.deepseekAccount.getBalance({
          version: '1.0.0',
          locale: 'zh-CN',
          timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60
        })
        response =
          snapshot === null
            ? { status: 'sign-in-required' }
            : snapshot?.status === 'ready'
              ? {
                  status: 'ready',
                  wallets: projectWallets(snapshot.value),
                  bonusWallets: projectWallets(snapshot.bonusWallets)
                }
              : { status: 'unavailable' }
      } catch {
        // 账户服务报错时只返回可展示的通用状态。
        response = { status: 'unavailable' }
      }
      if (!disposed && readRequest(requestPath, id)) {
        publish(directory, id, { ...response, id, checkedAt: Date.now() })
      }
    } catch {
      // 本地目录已被移除或不可写时，CAI.Tools 会在超时后提示重试。
    } finally {
      active.delete(id)
    }
  }

  try {
    // 先监听再处理启动前的请求，避免在启动 Harness 的间隙丢失请求。
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (!lstatSync(directory).isDirectory()) return
    watcher = watch(
      directory,
      { persistent: false },
      (_event, filename) => void onRequest(filename)
    )
    watcher.on('error', () => watcher.close())
    for (const filename of readdirSync(directory).slice(0, 256)) void onRequest(filename)
  } catch {
    watcher?.close()
    return
  }

  ctx.on('dispose', () => {
    disposed = true
    watcher.close()
  })
}
