import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { resolveInsidePluginRoot } from './manifest'
import type { DshPluginRouteInfo } from '../../../shared/dshPluginTypes'

/**
 * 插件注册到 webServer 服务的路由定义。
 */
export interface DshRegisteredRoute {
  pluginId: string
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse) => unknown
}

interface ClientAssetEntry {
  pluginDirReal: string
  clientRelative: string
}

/**
 * 校验 Host 头是否指向本机回环地址，防止 DNS 重绑定攻击。
 * @param hostHeader 请求头中的 Host 字符串。
 * @returns 属于本机回环地址返回 true。
 */
function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false
  const hostname = hostHeader.split(':')[0]?.toLowerCase()
  return hostname === '127.0.0.1' || hostname === 'localhost'
}

/**
 * 为已启动的 DeepSeek 插件提供惰性拉起的本机回环 HTTP 路由与客户端静态入口宿主。
 */
export class DshPluginHttpHost {
  private server: Server | null = null
  private port = 0
  private startPromise: Promise<number> | null = null
  private readonly sessionToken = crypto.randomBytes(32).toString('hex')
  private readonly routes: DshRegisteredRoute[] = []
  private readonly clients = new Map<string, ClientAssetEntry>()

  /**
   * 惰性启动仅监听 127.0.0.1 的临时 HTTP 服务并返回实际端口。
   * @returns 服务监听的本机端口号。
   */
  public async ensureStarted(): Promise<number> {
    if (this.server && this.port > 0) {
      return this.port
    }
    if (this.startPromise) {
      return this.startPromise
    }

    this.startPromise = new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res)
      })
      server.once('error', (error) => {
        this.startPromise = null
        reject(error)
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') {
          this.startPromise = null
          reject(new Error('无法解析 DSH 插件 HTTP 端口'))
          return
        }
        this.server = server
        this.port = address.port
        this.startPromise = null
        resolve(this.port)
      })
    })

    return this.startPromise
  }

  /**
   * 获取当前已绑定的回环端口号（未启动时返回 0）。
   * @returns 当前端口号。
   */
  public getPort(): number {
    return this.port
  }

  /**
   * 为本地服务地址附加当前会话的鉴权 token 查询参数。
   * @param baseUrl 原始本地 URL。
   * @returns 携带会话 token 的鉴权 URL。
   */
  public authenticatedUrl(baseUrl: string): string {
    try {
      const parsed = new URL(baseUrl)
      parsed.searchParams.set('token', this.sessionToken)
      return parsed.toString()
    } catch {
      const sep = baseUrl.includes('?') ? '&' : '?'
      return `${baseUrl}${sep}token=${this.sessionToken}`
    }
  }

  /**
   * 为插件构造可直接打开的鉴权前端入口地址。
   * @param pluginId 插件内部标识。
   * @returns 带会话 token 的完整本地地址；服务未启动时返回 undefined。
   */
  public getPluginClientUrl(pluginId: string): string | undefined {
    if (!this.clients.has(pluginId) || this.port <= 0) {
      return undefined
    }
    const base = `http://127.0.0.1:${this.port}/plugins/${encodeURIComponent(pluginId)}/`
    return this.authenticatedUrl(base)
  }

  /**
   * 登记插件的前端 `./client` 模块路径映射。
   * @param pluginId 插件内部标识。
   * @param pluginDirReal 插件根目录真实路径。
   * @param clientRelative 相对插件根目录的客户端模块路径。
   * @returns 无返回值。
   */
  public setClientAsset(pluginId: string, pluginDirReal: string, clientRelative: string): void {
    this.clients.set(pluginId, { pluginDirReal, clientRelative })
  }

  /**
   * 注册一条插件 HTTP 路由，返回精确注销回调。
   * @param pluginId 插件内部标识。
   * @param spec 路由匹配模式、路径和处理函数。
   * @returns 注销该条路由的清理函数。
   */
  public registerRoute(
    pluginId: string,
    spec: {
      kind?: string
      path: string
      handler: (req: IncomingMessage, res: ServerResponse) => unknown
    }
  ): () => void {
    const normalizedPath = spec.path.startsWith('/') ? spec.path : `/${spec.path}`
    const route: DshRegisteredRoute = {
      pluginId,
      kind: spec.kind === 'exact' ? 'exact' : 'prefix',
      path: normalizedPath,
      handler: spec.handler
    }
    this.routes.push(route)

    return () => {
      const idx = this.routes.indexOf(route)
      if (idx >= 0) {
        this.routes.splice(idx, 1)
      }
    }
  }

  /**
   * 列出指定插件当前注册的全部活跃路由摘要。
   * @param pluginId 插件内部标识。
   * @returns 路由摘要数组。
   */
  public listRoutesForPlugin(pluginId: string): DshPluginRouteInfo[] {
    return this.routes
      .filter((route) => route.pluginId === pluginId)
      .map((route) => ({ kind: route.kind, path: route.path }))
  }

  /**
   * 卸载指定插件的全部路由与前端资源登记。
   * @param pluginId 插件内部标识。
   * @returns 无返回值。
   */
  public unregisterPlugin(pluginId: string): void {
    for (let i = this.routes.length - 1; i >= 0; i--) {
      if (this.routes[i].pluginId === pluginId) {
        this.routes.splice(i, 1)
      }
    }
    this.clients.delete(pluginId)
  }

  /**
   * 停止 HTTP 服务并清空全部已注册路由。
   * @returns 服务完全关闭后结束的 Promise。
   */
  public async stop(): Promise<void> {
    this.routes.length = 0
    this.clients.clear()
    this.port = 0

    const current = this.server
    this.server = null
    if (!current) return

    await new Promise<void>((resolve) => {
      current.close(() => resolve())
    })
  }

  /**
   * 校验回环主机头与会话令牌并分发至匹配的插件路由或客户端入口。
   * @param req Node HTTP 请求。
   * @param res Node HTTP 响应。
   * @returns 请求处理完成后的 Promise。
   */
  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Forbidden host' }))
      return
    }

    const requestUrl = new URL(req.url || '/', `http://127.0.0.1:${this.port || 80}`)
    const headerToken = req.headers['x-cai-dsh-token']
    const queryToken = requestUrl.searchParams.get('token')
    const providedToken = typeof headerToken === 'string' ? headerToken : queryToken

    // 使用固定长度时间恒定比较拦截未携带合法会话 token 的访问。
    const tokenOk =
      typeof providedToken === 'string' &&
      providedToken.length === this.sessionToken.length &&
      crypto.timingSafeEqual(Buffer.from(providedToken), Buffer.from(this.sessionToken))

    if (!tokenOk) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Unauthorized DSH plugin request' }))
      return
    }

    const pathname = requestUrl.pathname

    // 优先响应 `/plugins/<id>/` 与 `/plugins/<id>/client.js` 标准浏览器端承载入口。
    const clientMatch = pathname.match(/^\/plugins\/([^/]+)\/(client\.js)?$/)
    if (clientMatch) {
      const pluginId = decodeURIComponent(clientMatch[1])
      const asset = this.clients.get(pluginId)
      if (!asset) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'Plugin client not found' }))
        return
      }
      if (!clientMatch[2]) {
        const scriptSrc = `./client.js?token=${encodeURIComponent(this.sessionToken)}`
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>DSH Plugin · ${pluginId}</title>
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="${scriptSrc}"></script>
  </body>
</html>`)
        return
      }

      try {
        const resolved = await resolveInsidePluginRoot(
          asset.pluginDirReal,
          asset.clientRelative,
          '前端模块'
        )
        const content = await readFile(resolved.absPath, 'utf8')
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
        res.end(content)
      } catch {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'Plugin client module unavailable' }))
      }
      return
    }

    const exact = this.routes.find((route) => route.kind === 'exact' && route.path === pathname)
    const matched =
      exact ??
      this.routes
        .filter((route) => route.kind === 'prefix' && pathname.startsWith(route.path))
        .sort((a, b) => b.path.length - a.path.length)[0]

    if (!matched) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Route not found' }))
      return
    }

    try {
      await matched.handler(req, res)
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : 'DSH plugin route error'
          })
        )
      }
    }
  }
}
