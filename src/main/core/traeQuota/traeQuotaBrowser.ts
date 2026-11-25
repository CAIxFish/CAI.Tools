import { BrowserWindow, session, shell, type Session, type WebContents } from 'electron'
import {
  TRAE_QUOTA_PAGE,
  TRAE_QUOTA_PARTITION,
  type TraeQuotaAction,
  type TraeQuotaState
} from '@shared/traeQuota'
import { parseTraeQuota } from './traeQuotaResponse'

const USAGE_PATHS = new Set([
  'https://api.trae.cn/trae/api/v2/pay/user_current_entitlement_list',
  'https://api.trae.cn/trae/api/v2/pay/web_user_ent_usage'
])
const MAX_RESPONSE_BYTES = 512 * 1024
const ACTIONS = new Set<TraeQuotaAction>([
  'inspect',
  'connect',
  'refresh',
  'disconnect',
  'open-official'
])

const IDLE: TraeQuotaState = { status: 'idle', quota: null }
let state = IDLE
let partition: Session | undefined
let active: { result: Promise<TraeQuotaState>; cancel: () => void } | undefined
let clearing: Promise<void> | undefined

/**
 * 为 TRAE 用量页取得独立浏览器会话。
 * @returns 专用浏览器会话，凭据由 Chromium 管理。
 */
function getPartition(): Session {
  if (!partition) {
    partition = session.fromPartition(TRAE_QUOTA_PARTITION)
    // 专用登录页只需要正常的网页请求和表单输入。
    partition.setPermissionCheckHandler(() => false)
    partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    partition.on('will-download', (event) => event.preventDefault())
  }
  return partition
}

/**
 * 检查地址是否属于 TRAE 或其账号登录站点。
 * @param url 浏览器请求打开的地址。
 * @returns 是否允许作为顶层页面打开。
 */
function isLoginPage(url: string): boolean {
  if (url === 'about:blank') return true
  try {
    const target = new URL(url)
    return (
      target.protocol === 'https:' &&
      !target.username &&
      !target.password &&
      !target.port &&
      /(^|\.)(trae\.cn|trae\.com\.cn|doubao\.com|feishu\.cn|feishu\.com)$/.test(target.hostname)
    )
  } catch {
    return false
  }
}

/**
 * 限制官网窗口及其登录弹窗的顶层导航。
 * @param contents 官网页面的 WebContents。
 * @returns 无返回值。
 */
function restrictNavigation(contents: WebContents): void {
  /**
   * 阻止专用窗口将其他站点展示为 TRAE 登录页面。
   * @param event 包含目标地址的导航事件。
   * @returns 无返回值。
   */
  const guard = (event: {
    url: string
    isMainFrame: boolean
    preventDefault: () => void
  }): void => {
    if (event.isMainFrame && !isLoginPage(event.url)) event.preventDefault()
  }
  contents.on('will-frame-navigate', guard)
  contents.on('will-redirect', guard)
  contents.setWindowOpenHandler(({ url }) =>
    isLoginPage(url) ? { action: 'allow' } : { action: 'deny' }
  )
  contents.on('did-create-window', (child) => restrictNavigation(child.webContents))
}

/**
 * 确认当前页面是发起查询的 TRAE CN 官网用量页。
 * @param url 当前浏览器地址。
 * @returns 是否允许采用其额度接口响应。
 */
function isUsagePage(url: string): boolean {
  try {
    const page = new URL(url)
    return page.origin === 'https://www.trae.cn' && page.pathname === '/dashboard'
  } catch {
    return false
  }
}

/**
 * 在官网窗口中查询积分，浏览器负责登录和请求鉴权。
 * @param visible 是否显示窗口以便用户登录。
 * @param parent 发起登录的设置窗口。
 * @returns 本轮查询或登录结束后的状态。
 */
function inspectWebsite(visible: boolean, parent?: BrowserWindow): Promise<TraeQuotaState> {
  if (active) return active.result
  const window = new BrowserWindow({
    title: 'TRAE CN · 用量管理',
    width: 960,
    height: 720,
    show: visible,
    parent,
    autoHideMenuBar: true,
    webPreferences: {
      session: getPartition(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  })
  const contents = window.webContents
  const inspector = contents.debugger
  restrictNavigation(contents)

  // 仅在一个窗口内运行查询。切换账号或刷新时丢弃旧的余额快照。
  state = { status: visible ? 'connecting' : 'checking', quota: null }
  let settle: (value: TraeQuotaState) => void
  const result = new Promise<TraeQuotaState>((resolve) => {
    settle = resolve
  })
  const candidates = new Map<string, number>()
  let finished = false
  const failure: TraeQuotaState = { status: 'unavailable', quota: null }
  const timeout = setTimeout(() => finish(failure), visible ? 180_000 : 20_000)

  /**
   * 发布一次查询结果并销毁只为本轮查询创建的窗口。
   * @param next 本轮查询的终态。
   * @returns 无返回值。
   */
  function finish(next: TraeQuotaState): void {
    if (finished) return
    finished = true
    clearTimeout(timeout)
    active = undefined
    state = next
    if (!contents.isDestroyed() && inspector.isAttached()) inspector.detach()
    if (!window.isDestroyed()) window.destroy()
    settle(next)
  }

  /**
   * 读取已经完整加载的用量响应，仅发布解析后的余额字段。
   * @param requestId Chromium 网络请求标识。
   * @returns 本次响应处理完成后的 Promise。
   */
  async function readBalance(requestId: string): Promise<void> {
    try {
      const body = await inspector.sendCommand('Network.getResponseBody', { requestId })
      if (finished || !isUsagePage(contents.getURL()) || typeof body.body !== 'string') return
      const bytes = Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8')
      const quota =
        bytes.length <= MAX_RESPONSE_BYTES
          ? parseTraeQuota(JSON.parse(bytes.toString('utf8')), Date.now())
          : null
      if (quota) finish({ status: 'ready', quota })
    } catch {
      // 同一页面可能发出多次用量请求，仍可等到有效响应或超时。
    }
  }

  active = { result, cancel: () => finish(IDLE) }
  window.once('closed', () => finish(visible ? IDLE : failure))
  inspector.once('detach', () => finish(failure))
  inspector.on(
    'message',
    /**
     * 只追踪官网用量页的两条积分查询响应。
     * @param _event Chromium 调试事件。
     * @param method 通知名称。
     * @param params 通知数据。
     * @returns 无返回值。
     */
    (_event, method, params) => {
      if (finished || typeof params?.requestId !== 'string') return
      if (method === 'Network.responseReceived') {
        if (
          (params.type === 'XHR' || params.type === 'Fetch') &&
          USAGE_PATHS.has(params.response?.url) &&
          isUsagePage(contents.getURL())
        ) {
          candidates.set(params.requestId, params.response.status)
        }
      } else if (method === 'Network.loadingFailed') {
        candidates.delete(params.requestId)
      } else if (method === 'Network.loadingFinished' && candidates.has(params.requestId)) {
        const status = candidates.get(params.requestId)
        candidates.delete(params.requestId)
        if (status === 200) void readBalance(params.requestId)
        else if (!visible && (status === 401 || status === 403)) {
          finish({ status: 'sign-in-required', quota: null })
        }
      }
    }
  )

  // 先启动空白页的渲染进程，再开启监听并导航，避免漏读已登录时的首个请求。
  void window
    .loadURL('about:blank')
    .then(() => {
      if (finished) return
      inspector.attach('1.3')
      return inspector.sendCommand('Network.enable', { maxResourceBufferSize: MAX_RESPONSE_BYTES })
    })
    .then(() => (finished ? undefined : window.loadURL(TRAE_QUOTA_PAGE)))
    .catch(() => finish(failure))
  return result
}

/**
 * 执行由可信设置页触发的 TRAE CN 积分操作。
 * @param action 需要验证的设置页操作。
 * @param parent 可选的登录窗口父级。
 * @returns 执行后的脱敏状态。
 * @throws 操作无效、清除会话失败或系统打不开官方页面时抛错。
 */
export async function manageTraeQuota(
  action: unknown,
  parent?: BrowserWindow
): Promise<TraeQuotaState> {
  if (typeof action !== 'string' || !ACTIONS.has(action as TraeQuotaAction)) {
    throw new Error('无效的 TRAE 积分操作')
  }
  if (clearing) await clearing
  switch (action as TraeQuotaAction) {
    case 'inspect':
      return state
    case 'connect':
      return inspectWebsite(true, parent)
    case 'refresh':
      return inspectWebsite(false)
    case 'open-official':
      await shell.openExternal(TRAE_QUOTA_PAGE)
      return state
    case 'disconnect':
      // 禁止清理过程中启动新页面，避免旧会话重新写入登录状态。
      active?.cancel()
      state = IDLE
      clearing = getPartition().clearStorageData()
      try {
        await clearing
      } finally {
        clearing = undefined
      }
      return state
  }
}
