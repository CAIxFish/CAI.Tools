import { randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import {
  DEFAULT_PLUGIN_SYNC_DISCOVERY_PORT,
  PLUGIN_SYNC_DISCOVERY_MAGIC,
  type PluginSyncManifest
} from '../../../shared/pluginSync'
import { extractAsar } from '../../utils/zpxArchive'
import { verifyAuthToken } from './manifestCore'

const MAX_MANIFEST_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_PACKAGE_TRANSFER_BYTES = 100 * 1024 * 1024
const DEFAULT_HTTP_TIMEOUT_MS = 6_000
const DEFAULT_PACKAGE_DOWNLOAD_TIMEOUT_MS = 60_000
const DISCOVERY_HEARTBEAT_INTERVAL_MS = 60_000

/**
 * 局域网广播发现报文协议结构。
 */
interface DiscoveryPacket {
  magic: typeof PLUGIN_SYNC_DISCOVERY_MAGIC
  type: 'hello' | 'reply'
  deviceId: string
  deviceName: string
  groupHash: string
  port: number
}

/**
 * 通过 UDP 自动发现到的同组局域网对端信息。
 */
export interface DiscoveredLanPeer {
  deviceId: string
  deviceName: string
  host: string
  port: number
}

/**
 * 本地私有插件待传输包体描述。
 */
export interface LocalPackagePayload {
  /** 要传输的文件路径（缓存原包或临时打包好的 .zip）。 */
  filePath: string
  /** 包扩展名（`.zpx` 或 `.zip`）。 */
  ext: '.zpx' | '.zip'
  /** 响应传输结束后需要清理的临时目录（若有）。 */
  cleanupDir?: string
}

/**
 * 启动局域网传输层所需的回调与配置。
 */
export interface LanTransportStartOptions {
  host?: string
  port: number
  enableDiscovery: boolean
  discoveryPort?: number
  deviceId: string
  deviceName: string
  groupHash: string
  authToken: string
  getManifest: () => PluginSyncManifest
  resolveLocalPackage: (pluginName: string) => Promise<LocalPackagePayload | null>
  onPeerDiscovered: (peer: DiscoveredLanPeer) => void
}

/**
 * 列举当前设备所有非回环 IPv4 地址，便于展示给用户作为手动连接兜底地址。
 * @returns 去重后的本机 IPv4 地址列表。
 */
export function listLocalIpv4Addresses(): string[] {
  const interfaces = os.networkInterfaces()
  const addresses = new Set<string>()
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal && entry.address) {
        addresses.add(entry.address)
      }
    }
  }
  return [...addresses]
}

/**
 * 计算当前设备各 IPv4 网段的定向广播地址，并包含全局广播地址 `255.255.255.255`。
 * @returns 去重后的广播目标地址列表。
 */
export function listBroadcastAddresses(): string[] {
  const targets = new Set<string>(['255.255.255.255'])
  const interfaces = os.networkInterfaces()
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal || !entry.address || !entry.netmask) {
        continue
      }
      const broadcast = computeSubnetBroadcast(entry.address, entry.netmask)
      if (broadcast) targets.add(broadcast)
    }
  }
  return [...targets]
}

/**
 * 按 IPv4 地址与子网掩码计算定向广播地址。
 * @param ip IPv4 地址字符串。
 * @param netmask 子网掩码字符串。
 * @returns 广播地址字符串；输入非法时返回 null。
 */
function computeSubnetBroadcast(ip: string, netmask: string): string | null {
  const ipParts = ip.split('.').map(Number)
  const maskParts = netmask.split('.').map(Number)
  if (ipParts.length !== 4 || maskParts.length !== 4) return null
  if (ipParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  if (maskParts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  const broadcastParts = ipParts.map((octet, index) => (octet | (~maskParts[index] & 255)) & 255)
  return broadcastParts.join('.')
}

/**
 * 将已安装的本地插件实体（目录或 ASAR）实时打包为临时 `.zip`，用于兼容历史未缓存原包的本地插件传输。
 * @param pluginPath 已安装插件的物理路径。
 * @param storageKind 插件存储类型（`asar` 或 `directory`）。
 * @param tempRoot 临时目录根路径。
 * @returns 包含临时 `.zip` 路径及清理目录的载荷；实体不存在时返回 null。
 */
export async function packInstalledLocalPluginToTempZip(
  pluginPath: string,
  storageKind: 'asar' | 'directory' | undefined,
  tempRoot: string
): Promise<LocalPackagePayload | null> {
  if (!pluginPath || !fsSync.existsSync(pluginPath)) return null

  const workDir = path.join(tempRoot, `lan-pack-${randomUUID()}`)
  await fs.mkdir(workDir, { recursive: true })

  try {
    let sourceDir = pluginPath
    const isAsar = storageKind === 'asar' || pluginPath.toLowerCase().endsWith('.asar')
    if (isAsar) {
      sourceDir = path.join(workDir, 'extracted')
      await extractAsar(pluginPath, sourceDir)
    }

    const zipPath = path.join(workDir, 'plugin.zip')
    const zip = new AdmZip()
    zip.addLocalFolder(sourceDir)
    zip.writeZip(zipPath)

    const stat = await fs.stat(zipPath)
    if (stat.size > MAX_PACKAGE_TRANSFER_BYTES) {
      await fs.rm(workDir, { recursive: true, force: true })
      throw new Error('本地插件体积超过 100MB 局域网传输上限')
    }

    return {
      filePath: zipPath,
      ext: '.zip',
      cleanupDir: workDir
    }
  } catch (error) {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * 局域网插件同步传输层。
 * 统一封装局域网 HTTP 清单/包体服务、UDP 同组自动发现以及对端 HTTP 拉取客户端。
 */
export class LanSyncTransport {
  private httpServer: http.Server | null = null
  private udpSocket: dgram.Socket | null = null
  private discoveryTimer: ReturnType<typeof setInterval> | null = null
  private activeOptions: LanTransportStartOptions | null = null
  private actualPort: number | null = null

  /**
   * 获取当前已成功监听的 HTTP 端口号。
   * @returns 监听端口号；服务未启动时返回 null。
   */
  public getListeningPort(): number | null {
    return this.actualPort
  }

  /**
   * 返回 HTTP 局域网同步服务是否处于运行状态。
   * @returns 服务运行状态。
   */
  public isRunning(): boolean {
    return this.httpServer !== null && this.actualPort !== null
  }

  /**
   * 启动局域网 HTTP 服务，并按配置启动 UDP 自动发现。
   * @param options 监听端口、认证凭据与业务回调。
   * @returns 服务就绪后返回实际监听的 HTTP 端口。
   * @throws HTTP 端口监听失败时抛错。
   */
  public async start(options: LanTransportStartOptions): Promise<number> {
    await this.stop()
    this.activeOptions = options

    // 先启动带口令鉴权的局域网 HTTP 服务。
    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res)
    })

    const boundPort = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.port, options.host ?? '0.0.0.0', () => {
        server.removeListener('error', reject)
        const address = server.address()
        if (!address || typeof address === 'string') {
          reject(new Error('无法解析局域网服务监听端口'))
          return
        }
        resolve(address.port)
      })
    })

    this.httpServer = server
    this.actualPort = boundPort

    // UDP 自动发现作为辅助能力，若公司策略限制广播或端口被占用则降级，不影响手动 IP 同步。
    if (options.enableDiscovery) {
      await this.startDiscovery(options, boundPort)
    }

    return boundPort
  }

  /**
   * 停止 HTTP 服务、UDP 发现套接字与周期广播定时器。
   * @returns 资源全部关闭后的 Promise。
   */
  public async stop(): Promise<void> {
    if (this.discoveryTimer) {
      clearInterval(this.discoveryTimer)
      this.discoveryTimer = null
    }

    if (this.udpSocket) {
      const socket = this.udpSocket
      this.udpSocket = null
      await new Promise<void>((resolve) => {
        try {
          socket.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }

    if (this.httpServer) {
      const server = this.httpServer
      this.httpServer = null
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }

    this.actualPort = null
    this.activeOptions = null
  }

  /**
   * 主动向局域网发送一次 UDP 发现广播，触发同组在线设备即时响应。
   * @returns 无返回值。
   */
  public sendDiscoveryProbe(): void {
    if (!this.udpSocket || !this.activeOptions || this.actualPort === null) return
    const packet: DiscoveryPacket = {
      magic: PLUGIN_SYNC_DISCOVERY_MAGIC,
      type: 'hello',
      deviceId: this.activeOptions.deviceId,
      deviceName: this.activeOptions.deviceName,
      groupHash: this.activeOptions.groupHash,
      port: this.actualPort
    }
    const payload = Buffer.from(JSON.stringify(packet), 'utf-8')
    const discoveryPort = this.activeOptions.discoveryPort ?? DEFAULT_PLUGIN_SYNC_DISCOVERY_PORT
    for (const address of listBroadcastAddresses()) {
      try {
        this.udpSocket.send(payload, discoveryPort, address)
      } catch {
        // 单个网卡广播失败不影响其他网段。
      }
    }
  }

  /**
   * 通过局域网 HTTP 拉取指定对端设备的插件清单。
   * @param host 对端 IP 或主机名。
   * @param port 对端监听端口。
   * @param authToken 共享口令派生的认证令牌。
   * @param timeoutMs 请求超时毫秒数。
   * @returns 对端返回的原始清单 JSON 文本。
   * @throws 认证失败、超时、网络不可达或体积超限时抛错。
   */
  public async fetchPeerManifest(
    host: string,
    port: number,
    authToken: string,
    timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: host,
          port,
          path: '/api/plugin-sync/manifest',
          method: 'GET',
          headers: {
            Authorization: `Bearer ${authToken}`,
            Accept: 'application/json'
          },
          timeout: timeoutMs
        },
        (res) => {
          const status = res.statusCode ?? 0
          if (status === 401 || status === 403) {
            res.resume()
            reject(new Error('同步口令不匹配，对端拒绝访问'))
            return
          }
          if (status !== 200) {
            res.resume()
            reject(new Error(`对端返回异常状态码 ${status}`))
            return
          }

          const chunks: Buffer[] = []
          let totalBytes = 0
          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length
            if (totalBytes > MAX_MANIFEST_RESPONSE_BYTES) {
              req.destroy(new Error('对端插件清单体积超过上限'))
              return
            }
            chunks.push(chunk)
          })
          res.on('end', () => {
            resolve(Buffer.concat(chunks).toString('utf-8'))
          })
        }
      )

      req.on('timeout', () => {
        req.destroy(new Error('连接对端超时'))
      })
      req.on('error', (error) => {
        reject(error)
      })
      req.end()
    })
  }

  /**
   * 通过局域网 HTTP 从信任对端流式下载本地私有插件安装包到临时目录。
   * @param host 对端 IP 或主机名。
   * @param port 对端监听端口。
   * @param pluginName 插件名称。
   * @param authToken 共享口令派生的认证令牌。
   * @param destDir 下载目标临时目录。
   * @param timeoutMs 下载超时毫秒数。
   * @returns 下载完成后本地临时安装包绝对路径。
   * @throws 认证失败、包不存在、超时或体积超限时抛错。
   */
  public async downloadPeerPackage(
    host: string,
    port: number,
    pluginName: string,
    authToken: string,
    destDir: string,
    timeoutMs: number = DEFAULT_PACKAGE_DOWNLOAD_TIMEOUT_MS
  ): Promise<string> {
    await fs.mkdir(destDir, { recursive: true })
    const safeName = pluginName.replace(/[^a-zA-Z0-9._-]+/g, '_')

    return new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: host,
          port,
          path: `/api/plugin-sync/package/${encodeURIComponent(pluginName)}`,
          method: 'GET',
          headers: {
            Authorization: `Bearer ${authToken}`
          },
          timeout: timeoutMs
        },
        (res) => {
          const status = res.statusCode ?? 0
          if (status === 401 || status === 403) {
            res.resume()
            reject(new Error('同步口令不匹配，无法下载本地插件包'))
            return
          }
          if (status === 404) {
            res.resume()
            reject(new Error('对端未提供该本地插件安装包'))
            return
          }
          if (status !== 200) {
            res.resume()
            reject(new Error(`下载本地插件包失败，状态码 ${status}`))
            return
          }

          const headerExt = String(res.headers['x-plugin-package-ext'] || '').toLowerCase()
          const ext = headerExt === '.zpx' ? '.zpx' : '.zip'
          const targetPath = path.join(destDir, `${safeName}-${randomUUID()}${ext}`)
          const writeStream = fsSync.createWriteStream(targetPath)
          let receivedBytes = 0
          let aborted = false

          const fail = (err: Error): void => {
            if (aborted) return
            aborted = true
            writeStream.destroy()
            void fs.rm(targetPath, { force: true }).catch(() => undefined)
            reject(err)
          }

          res.on('data', (chunk: Buffer) => {
            receivedBytes += chunk.length
            if (receivedBytes > MAX_PACKAGE_TRANSFER_BYTES) {
              req.destroy()
              fail(new Error('本地插件包体积超过 100MB 限制'))
              return
            }
          })

          res.on('error', (err) => fail(err))
          writeStream.on('error', (err) => fail(err))
          writeStream.on('finish', () => {
            if (!aborted) resolve(targetPath)
          })

          res.pipe(writeStream)
        }
      )

      req.on('timeout', () => {
        req.destroy(new Error('下载本地插件包超时'))
      })
      req.on('error', (error) => {
        reject(error)
      })
      req.end()
    })
  }

  /**
   * 启动 UDP 广播监听与周期探测，发现同组局域网设备并单播回应。
   * @param options 传输启动配置。
   * @param boundPort 当前本机实际监听的 HTTP 端口。
   * @returns UDP 初始化完成后的 Promise（失败时静默降级）。
   */
  private async startDiscovery(
    options: LanTransportStartOptions,
    boundPort: number
  ): Promise<void> {
    const discoveryPort = options.discoveryPort ?? DEFAULT_PLUGIN_SYNC_DISCOVERY_PORT
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })

    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject)
        socket.bind(discoveryPort, () => {
          socket.removeListener('error', reject)
          try {
            socket.setBroadcast(true)
          } catch {
            // 部分沙箱环境可能禁止广播标志，忽略继续监听。
          }
          resolve()
        })
      })
    } catch (error) {
      console.warn('[PluginSync] UDP 局域网发现启动失败，已降级为仅手动地址连接:', error)
      try {
        socket.close()
      } catch {
        // 忽略关闭错误
      }
      return
    }

    socket.on('message', (msg, rinfo) => {
      this.handleDiscoveryMessage(msg, rinfo, boundPort)
    })

    socket.on('error', (error) => {
      console.warn('[PluginSync] UDP 发现通道异常:', error)
    })

    this.udpSocket = socket
    this.sendDiscoveryProbe()
    this.discoveryTimer = setInterval(() => {
      this.sendDiscoveryProbe()
    }, DISCOVERY_HEARTBEAT_INTERVAL_MS)
  }

  /**
   * 处理收到的 UDP 局域网发现报文，校验魔数与同组哈希后登记对端。
   * @param msg UDP 原始载荷。
   * @param rinfo 发送方地址信息。
   * @param boundPort 本机监听的 HTTP 端口。
   * @returns 无返回值。
   */
  private handleDiscoveryMessage(msg: Buffer, rinfo: dgram.RemoteInfo, boundPort: number): void {
    if (!this.activeOptions) return
    let parsed: Partial<DiscoveryPacket>
    try {
      parsed = JSON.parse(msg.toString('utf-8')) as Partial<DiscoveryPacket>
    } catch {
      return
    }

    if (parsed.magic !== PLUGIN_SYNC_DISCOVERY_MAGIC) return
    if (parsed.type !== 'hello' && parsed.type !== 'reply') return
    if (typeof parsed.deviceId !== 'string' || !parsed.deviceId) return
    if (parsed.deviceId === this.activeOptions.deviceId) return
    // 只接受相同口令分组的同组设备，忽略局域网内其他无关设备。
    if (parsed.groupHash !== this.activeOptions.groupHash) return
    if (typeof parsed.port !== 'number' || !Number.isInteger(parsed.port)) return

    const peer: DiscoveredLanPeer = {
      deviceId: parsed.deviceId,
      deviceName:
        typeof parsed.deviceName === 'string' && parsed.deviceName.trim()
          ? parsed.deviceName.trim()
          : rinfo.address,
      host: rinfo.address,
      port: parsed.port
    }
    this.activeOptions.onPeerDiscovered(peer)

    // 收到对方主动 hello 探测时，立即单播 reply 让对方也秒速发现自己。
    if (parsed.type === 'hello' && this.udpSocket) {
      const reply: DiscoveryPacket = {
        magic: PLUGIN_SYNC_DISCOVERY_MAGIC,
        type: 'reply',
        deviceId: this.activeOptions.deviceId,
        deviceName: this.activeOptions.deviceName,
        groupHash: this.activeOptions.groupHash,
        port: boundPort
      }
      const discoveryPort = this.activeOptions.discoveryPort ?? DEFAULT_PLUGIN_SYNC_DISCOVERY_PORT
      const replyBuffer = Buffer.from(JSON.stringify(reply), 'utf-8')
      try {
        this.udpSocket.send(replyBuffer, rinfo.port || discoveryPort, rinfo.address)
      } catch {
        // 忽略单播回应瞬时错误
      }
    }
  }

  /**
   * 处理局域网 HTTP 清单查询与本地私有插件安装包下载请求。
   * @param req HTTP 请求对象。
   * @param res HTTP 响应对象。
   * @returns 响应完成后的 Promise。
   */
  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    if (!this.activeOptions) {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: '服务未就绪' }))
      return
    }

    if (req.method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: '仅支持 GET 请求' }))
      return
    }

    // 所有接口强制校验同步口令派生的 Bearer 令牌。
    const authHeader = req.headers.authorization || ''
    const match = authHeader.match(/^Bearer\s+(.+)$/i)
    const token = match ? match[1].trim() : ''
    if (!verifyAuthToken(token, this.activeOptions.authToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: '同步口令认证失败' }))
      return
    }

    const requestUrl = new URL(req.url || '/', 'http://localhost')

    if (requestUrl.pathname === '/api/plugin-sync/manifest') {
      const manifest = this.activeOptions.getManifest()
      const body = JSON.stringify(manifest)
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(body)
      return
    }

    if (requestUrl.pathname.startsWith('/api/plugin-sync/package/')) {
      const rawName = requestUrl.pathname.slice('/api/plugin-sync/package/'.length)
      let pluginName = ''
      try {
        pluginName = decodeURIComponent(rawName)
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: '插件名称编码无效' }))
        return
      }

      await this.handlePackageDownloadRequest(pluginName, res)
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: '接口不存在' }))
  }

  /**
   * 响应信任对端的本地私有插件包下载请求，完成后自动清理临时打包目录。
   * @param pluginName 请求下载的插件名。
   * @param res HTTP 响应对象。
   * @returns 传输与清理结束后的 Promise。
   */
  private async handlePackageDownloadRequest(
    pluginName: string,
    res: http.ServerResponse
  ): Promise<void> {
    if (!this.activeOptions) {
      res.writeHead(503)
      res.end()
      return
    }

    let payload: LocalPackagePayload | null = null
    try {
      payload = await this.activeOptions.resolveLocalPackage(pluginName)
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          error: error instanceof Error ? error.message : '准备插件安装包失败'
        })
      )
      return
    }

    if (!payload || !fsSync.existsSync(payload.filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: '未找到对应的本地插件安装包' }))
      return
    }

    const cleanup = (): void => {
      if (payload?.cleanupDir) {
        void fs.rm(payload.cleanupDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    try {
      const stat = await fs.stat(payload.filePath)
      if (stat.size > MAX_PACKAGE_TRANSFER_BYTES) {
        cleanup()
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: '安装包体积超过限制' }))
        return
      }

      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(stat.size),
        'X-Plugin-Package-Ext': payload.ext,
        'Cache-Control': 'no-store'
      })

      const readStream = fsSync.createReadStream(payload.filePath)
      readStream.on('error', () => {
        cleanup()
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
      res.on('close', cleanup)
      readStream.pipe(res)
    } catch {
      cleanup()
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  }
}
