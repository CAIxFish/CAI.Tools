import { BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from 'electron'
import type { McpApprovalQueueSnapshot, McpApprovalResolution } from '../../../shared/mcp/mcpTypes'
import type { McpApprovalPresenter } from './mcpApprovalCoordinator'

const WINDOW_WIDTH = 410
const WINDOW_HEIGHT = 320
const WORKAREA_MARGIN = 16

/**
 * 构建独立审批浮窗的自包含页面 HTML（全部动态字段均使用 textContent 赋值，杜绝 XSS）。
 * @returns 可直接通过 data URL 加载的 HTML 字符串。
 */
function buildApprovalWindowHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    background: transparent;
    color: #1f2328;
  }
  @media (prefers-color-scheme: dark) {
    body { color: #e6edf3; }
    .card { background: #1c2128 !important; border-color: #30363d !important; box-shadow: 0 10px 30px rgba(0,0,0,0.5) !important; }
    .meta-badge { background: #2d333b !important; color: #adbac7 !important; }
    .summary { color: #e6edf3 !important; }
    .args-box { background: #22272e !important; color: #adbac7 !important; border-color: #30363d !important; }
    .btn { background: #2d333b !important; color: #e6edf3 !important; border-color: #444c56 !important; }
    .btn:hover { background: #373e47 !important; }
  }
  .wrap { padding: 8px; height: 100%; }
  .card {
    height: 100%;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    background: #ffffff;
    border: 1px solid #d0d7de;
    border-radius: 12px;
    padding: 14px 16px;
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.16);
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .meta-badge {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    background: #f3f4f6;
    color: #374151;
  }
  .risk-R1 { background: #dbeafe; color: #1d4ed8; }
  .risk-R2 { background: #fef3c7; color: #b45309; }
  .risk-R3 { background: #fee2e2; color: #b91c1c; }
  .countdown { font-size: 12px; font-weight: 600; color: #6b7280; white-space: nowrap; }
  .body { flex: 1; overflow-y: auto; margin: 10px 0; }
  .tool-name {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    color: #6b7280;
    margin-bottom: 4px;
  }
  .summary { font-size: 14px; font-weight: 600; line-height: 1.45; margin-bottom: 8px; }
  .warnings { margin: 0 0 8px 0; padding-left: 16px; color: #cf222e; font-size: 12px; }
  details { font-size: 12px; }
  summary { cursor: pointer; color: #6b7280; user-select: none; }
  .args-box {
    margin: 6px 0 0 0;
    padding: 8px;
    border-radius: 6px;
    border: 1px solid #e5e7eb;
    background: #f9fafb;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    white-space: pre-wrap;
    word-break: break-all;
    max-height: 82px;
    overflow-y: auto;
  }
  .actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
  .btn {
    border: 1px solid #d0d7de;
    background: #f6f8fa;
    color: #24292f;
    border-radius: 6px;
    padding: 6px 12px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
  }
  .btn-deny { color: #cf222e; }
  .btn-primary {
    background: #0969da !important;
    border-color: #0969da !important;
    color: #ffffff !important;
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="header">
        <div class="badges">
          <span id="clientBadge" class="meta-badge"></span>
          <span id="riskBadge" class="meta-badge"></span>
          <span id="queueBadge" class="meta-badge hidden"></span>
        </div>
        <span id="countdown" class="countdown"></span>
      </div>
      <div class="body">
        <div id="toolName" class="tool-name"></div>
        <div id="humanSummary" class="summary"></div>
        <ul id="warningsList" class="warnings hidden"></ul>
        <details>
          <summary>查看参数摘要</summary>
          <pre id="argsPreview" class="args-box"></pre>
        </details>
      </div>
      <div class="actions">
        <button id="btnDeny" class="btn btn-deny" type="button">拒绝</button>
        <button id="btnSession" class="btn hidden" type="button">15 分钟内允许</button>
        <button id="btnOnce" class="btn btn-primary" type="button">仅允许本次</button>
      </div>
    </div>
  </div>
  <script>
    const { ipcRenderer } = require('electron');
    let currentRequest = null;
    let timerId = null;

    function updateCountdown() {
      const el = document.getElementById('countdown');
      if (!currentRequest) { el.textContent = ''; return; }
      const remain = Math.max(0, Math.ceil((currentRequest.expiresAt - Date.now()) / 1000));
      el.textContent = remain + 's 后拒绝';
    }

    function renderSnapshot(snapshot) {
      const req = snapshot && snapshot.current ? snapshot.current : null;
      currentRequest = req;
      if (!req) {
        if (timerId) { clearInterval(timerId); timerId = null; }
        return;
      }
      document.getElementById('clientBadge').textContent = req.clientDisplayName || 'MCP Client';
      const riskEl = document.getElementById('riskBadge');
      riskEl.textContent = req.riskLevel;
      riskEl.className = 'meta-badge risk-' + req.riskLevel;

      const queueEl = document.getElementById('queueBadge');
      if (snapshot.pendingCount > 0) {
        queueEl.textContent = '排队 +' + snapshot.pendingCount;
        queueEl.classList.remove('hidden');
      } else {
        queueEl.classList.add('hidden');
      }

      document.getElementById('toolName').textContent = req.toolName;
      document.getElementById('humanSummary').textContent = req.humanSummary;
      document.getElementById('argsPreview').textContent = req.sanitizedArgsPreview || '{}';

      const warningsEl = document.getElementById('warningsList');
      warningsEl.textContent = '';
      if (Array.isArray(req.warnings) && req.warnings.length > 0) {
        for (const w of req.warnings) {
          const li = document.createElement('li');
          li.textContent = w;
          warningsEl.appendChild(li);
        }
        warningsEl.classList.remove('hidden');
      } else {
        warningsEl.classList.add('hidden');
      }

      const btnSession = document.getElementById('btnSession');
      if (req.allowSessionGrant) {
        btnSession.classList.remove('hidden');
      } else {
        btnSession.classList.add('hidden');
      }

      updateCountdown();
      if (!timerId) {
        timerId = setInterval(updateCountdown, 300);
      }
    }

    async function submitDecision(outcome) {
      if (!currentRequest) return;
      await ipcRenderer.invoke('mcp-approval:resolve', {
        requestId: currentRequest.requestId,
        outcome
      });
    }

    document.getElementById('btnDeny').addEventListener('click', () => submitDecision('denied'));
    document.getElementById('btnOnce').addEventListener('click', () => submitDecision('approved_once'));
    document.getElementById('btnSession').addEventListener('click', () => submitDecision('approved_session'));

    ipcRenderer.on('mcp-approval:queue-updated', (_event, snapshot) => {
      renderSnapshot(snapshot);
    });

    ipcRenderer.invoke('mcp-approval:get-pending').then((snapshot) => {
      renderSnapshot(snapshot);
    });
  </script>
</body>
</html>`
}

/**
 * 独立非抢焦 Electron 审批浮窗展示器，仅向自身 WebContents 开放审批 IPC。
 */
export class McpApprovalWindow implements McpApprovalPresenter {
  private window: BrowserWindow | null = null
  private latestSnapshot: McpApprovalQueueSnapshot = { current: null, pendingCount: 0 }
  private ipcRegistered = false

  /**
   * 构造审批窗口展示器。
   * @param onResolve 用户提交或窗口意外关闭时的回调。
   */
  constructor(private readonly onResolve: (resolution: McpApprovalResolution) => void) {}

  /**
   * 展示或刷新当前待审批卡片（使用 showInactive 避免抢占焦点）。
   * @param snapshot 最新审批队列快照。
   * @returns 无返回值。
   */
  public show(snapshot: McpApprovalQueueSnapshot): void {
    this.latestSnapshot = snapshot
    this.ensureIpcHandlers()
    const win = this.ensureWindow()

    // 若页面尚在加载，did-finish-load 与页面主动 get-pending 均会拉取最新快照。
    if (!win.webContents.isLoading()) {
      win.webContents.send('mcp-approval:queue-updated', snapshot)
    }

    if (!win.isVisible()) {
      win.showInactive()
    }
  }

  /**
   * 清空当前展示并隐藏审批窗口。
   * @returns 无返回值。
   */
  public hide(): void {
    this.latestSnapshot = { current: null, pendingCount: 0 }
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send('mcp-approval:queue-updated', this.latestSnapshot)
      this.window.hide()
    }
  }

  /**
   * 销毁审批窗口并注销专用 IPC 处理器。
   * @returns 无返回值。
   */
  public destroy(): void {
    if (this.ipcRegistered) {
      ipcMain.removeHandler('mcp-approval:get-pending')
      ipcMain.removeHandler('mcp-approval:resolve')
      this.ipcRegistered = false
    }
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy()
    }
    this.window = null
  }

  /**
   * 注册严格校验发送方 WebContents ID 的审批窗口私有 IPC。
   * @returns 无返回值。
   */
  private ensureIpcHandlers(): void {
    if (this.ipcRegistered) return
    this.ipcRegistered = true

    ipcMain.handle('mcp-approval:get-pending', (event: IpcMainInvokeEvent) => {
      if (!this.isOwnSender(event)) {
        throw new Error('Unauthorized MCP approval IPC caller')
      }
      return this.latestSnapshot
    })

    ipcMain.handle(
      'mcp-approval:resolve',
      (event: IpcMainInvokeEvent, resolution: McpApprovalResolution) => {
        if (!this.isOwnSender(event)) {
          throw new Error('Unauthorized MCP approval IPC caller')
        }
        if (resolution && typeof resolution.requestId === 'string') {
          this.onResolve(resolution)
        }
        return { success: true }
      }
    )
  }

  /**
   * 校验 IPC 调用方是否为当前受托管的审批浮窗自身。
   * @param event Electron IPC 调用事件。
   * @returns 校验通过返回 true。
   */
  private isOwnSender(event: IpcMainInvokeEvent): boolean {
    return (
      this.window !== null &&
      !this.window.isDestroyed() &&
      event.sender.id === this.window.webContents.id
    )
  }

  /**
   * 创建或复用右下角无焦点置顶窗口，并禁用所有外部导航。
   * @returns 可用的 BrowserWindow 实例。
   */
  private ensureWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) {
      return this.window
    }

    const workArea = screen.getPrimaryDisplay().workArea
    const x = Math.max(workArea.x, workArea.x + workArea.width - WINDOW_WIDTH - WORKAREA_MARGIN)
    const y = Math.max(workArea.y, workArea.y + workArea.height - WINDOW_HEIGHT - WORKAREA_MARGIN)

    const win = new BrowserWindow({
      width: WINDOW_WIDTH,
      height: WINDOW_HEIGHT,
      x,
      y,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      focusable: false,
      show: false,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false
      }
    })

    // 禁止审批浮窗发生任何站外导航或弹出新窗口。
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => {
      event.preventDefault()
    })

    win.webContents.once('did-finish-load', () => {
      if (!win.isDestroyed()) {
        win.webContents.send('mcp-approval:queue-updated', this.latestSnapshot)
      }
    })

    win.on('closed', () => {
      const pendingRequestId = this.latestSnapshot.current?.requestId
      this.window = null
      if (pendingRequestId) {
        // 窗口被外部强行关闭时执行 fail-closed 拒绝。
        this.onResolve({ requestId: pendingRequestId, outcome: 'denied' })
      }
    })

    const html = buildApprovalWindowHtml()
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    this.window = win
    return win
  }
}
