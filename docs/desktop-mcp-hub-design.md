# CAI.Tools 桌面 MCP 枢纽架构与接口设计（Desktop MCP Hub）

> 状态：设计定稿（待 M1 实施）  
> 协议基线：MCP `2025-06-18`（JSON-RPC 2.0 over HTTP，可选 stdio 桥接）  
> 安全基线：`fail-closed`、本地免登录、设备凭据隔离、严禁通过 Git Mirror 同步 Token 与审计记录

---

## 1. 背景、目标与安全红线

### 1.1 定位演进

当前 [src/main/core/mcpServer.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/core/mcpServer.ts) 仅作为插件工具（`pluginToolsAPI`）的轻量转发端点存在。本方案将其演进为 **CAI Desktop MCP Hub**：在不破坏第三方插件既有工具暴露的前提下，把 CAI.Tools 已具备的桌面感知（剪贴板、活动窗口、区域截图）、确定性工具（`string-tools` 处理流、离线翻译）、多 Agent 态势（`agentQuota` / `agentUpdates`）与隔离浏览器（`zbrowser`）收口为受控的内置桌面 MCP 工具集，并补齐多调用方鉴权、分级权限、数据脱敏、桌面人机审批和审计能力。

### 1.2 现状安全隐患（必须优先整改）

经核查现网 [src/main/core/mcpServer.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/core/mcpServer.ts) 与 [src/main/api/plugin/tools.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/api/plugin/tools.ts)，暴露内置桌面能力前必须修复以下 4 个问题：

1. **全网卡监听**：`server.listen(port, '0.0.0.0')`（第 149 行）允许局域网任意主机直接探测并调用本地端口。
2. **通配跨域头**：`Access-Control-Allow-Origin: *`（第 186 行）未限制 `Origin` 与 `Host`，存在浏览器跨站探测与 DNS Rebinding 风险。
3. **单一全局密钥与 URL 参数鉴权**：所有外部客户端共享同一个 `apiKey` 且支持 `?key=` 查询参数（第 231–239 行），既无法区分调用方身份，也容易把密钥泄露到日志或进程命令行中。
4. **粗粒度插件级开关**：仅通过 `settings-mcp-disabled-plugins` 控制整包插件启停，缺乏只读/写回/高危操作分级与运行时人机审批机制。

### 1.3 绝对红线（Never Expose）

以下能力**在框架层永久不暴露为内置 MCP 工具**，不依赖用户配置兜底：

- **禁止通用 Shell 执行**：不提供 `run_shell` / `exec_command` 类工具（外部 Coding Agent 自身已有受控终端，CAI 不提供权限逃逸面）。
- **禁止任意键鼠宏脚本**：不暴露 `simulateMouseClick(x, y)`、`simulateKeyboardTap` 裸接口，防止 Prompt Injection 操控系统弹窗。
- **禁止全盘任意文件读写与原始 LMDB 读取**：严禁读取设备库中的 `local-ai-provider-credentials` 或第三方 Agent 的本机 Auth Token / Cookie。
- **禁止静默后台全屏截屏**：桌面截图只能以用户可见、手动框选确认的方式触发。

---

## 2. 总体架构与调用链路

### 2.1 分层组件图

```mermaid
flowchart LR
  C["External MCP Clients (Antigravity / Codex / TRAE / Qoder / Custom)"] -->|"HTTP POST /mcp or stdio cai-mcp-bridge"| T["McpHttpTransport (127.0.0.1 + Host/Origin + Bearer Auth)"]
  T --> RL["McpRateLimiter (Per-Client Quota)"]
  RL --> REG["McpToolRegistry (cai_* Builtins + Plugin Tools)"]
  REG --> PE["McpPolicyEngine (R0-R3 x Allow/Ask/AskOnce/Deny)"]
  PE -->|"Deny / KillSwitch"| AUD["McpAuditLogger (Device LMDB Ring Buffer)"]
  PE -->|"Ask / AskOnce miss"| AC["McpApprovalCoordinator (30s Fail-Closed Queue)"]
  AC -->|"State-driven cue"| PET["Desktop Companion Event Bus (Bubble Cue Only)"]
  AC -->|"Non-focus-stealing card"| WIN["Approval Window (Approve / Once / Deny)"]
  AC -->|"Approved"| EX["Tool Executor (Builtin / Plugin)"]
  PE -->|"Allow / Session Grant Hit"| EX
  EX --> DG["McpDataGuard (Secret Redaction + Privacy Filter + Truncate)"]
  DG --> AUD
  DG -->|"Sanitized MCP Result"| T
```

### 2.2 `tools/call` 时序与取消语义

```mermaid
sequenceDiagram
  participant Client as "MCP Client"
  participant Http as "McpHttpTransport"
  participant Policy as "McpPolicyEngine"
  participant Coord as "McpApprovalCoordinator"
  participant UI as "Approval Window"
  participant Exec as "Tool Executor"
  participant Guard as "McpDataGuard"
  participant Audit as "McpAuditLogger"

  Client->>Http: "POST /mcp (Bearer token, tools/call)"
  Http->>Http: "Verify Host/Origin, SHA-256 tokenHash, RateLimit"
  Http->>Policy: "Evaluate(client, toolName, args)"
  alt "KillSwitch or Deny"
    Policy-->>Audit: "Record denied"
    Policy-->>Client: "MCP Result (isError=true)"
  else "Allow or Active AskOnce Grant"
    Policy->>Exec: "Run with AbortSignal"
  else "Requires Interactive Approval"
    Policy->>Coord: "Enqueue McpApprovalRequest (30s timer)"
    Coord->>UI: "Show non-focus-stealing card + emit pet cue"
    alt "Client HTTP socket closes early"
      Http->>Coord: "AbortSignal.abort()"
      Coord-->>Audit: "Record cancelled"
    else "30s Timeout or User Deny"
      Coord-->>Audit: "Record timeout/denied"
      Coord-->>Client: "MCP Result (isError=true)"
    else "User Approves (Once or 15m Session)"
      UI->>Coord: "resolve(requestId, decision)"
      Coord->>Exec: "Run tool"
    end
  end
  Exec->>Guard: "Validate and sanitize output"
  Guard->>Audit: "Persist sanitized McpAuditRecord"
  Guard-->>Client: "JSON-RPC 2.0 Result"
```

---

## 3. 代码模块拆分与既有模块复用边界

为保持 [src/main/appMain.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/appMain.ts#L256)、[src/main/api/index.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/api/index.ts#L184) 与 [src/main/api/plugin/internal.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/api/plugin/internal.ts#L1958) 的既有导入契约稳定，保留 `src/main/core/mcpServer.ts` 作为外观（Facade）单例，内部能力拆分为独立模块。

### 3.1 新增目录与模块职责

| 文件路径                                      | 核心职责                                                                                                                                                       |
| :-------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/shared/mcp/mcpTypes.ts`                  | 主进程、渲染进程与内置设置页共享的纯类型契约（风险等级、策略、客户端档案、审批载荷、审计记录、Data Guard 配置）。                                              |
| `src/main/core/mcp/mcpServerConfigStore.ts`   | 读取并迁移 `settings-mcp-server` 配置，负责 `bindHost`、`allowLan`、`killSwitch`、`allowLegacyApiKey` 默认值收敛。                                             |
| `src/main/core/mcp/mcpClientStore.ts`         | 管理 `McpClientProfile` 生命周期、预设模板初始化、Token 签发（仅返回一次明文）与 `SHA-256` 哈希校验。                                                          |
| `src/main/core/mcp/mcpPolicyEngine.ts`        | 执行 Kill Switch、客户端启用态、`R0–R3` 策略计算、动态 `tools/list` 裁剪以及 `AskOnce` 15 分钟内存态授权缓存。                                                 |
| `src/main/core/mcp/mcpDataGuard.ts`           | 高熵密钥/凭据正则脱敏、隐私应用来源过滤、ZBrowser SSRF/内网网段拦截、文本/列表截断与每客户端限频。                                                             |
| `src/main/core/mcp/mcpApprovalCoordinator.ts` | 串行审批队列管理、`30s` fail-closed 超时器、HTTP 断连 `AbortSignal` 联动、非抢焦审批窗口管理与事件派发。                                                       |
| `src/main/core/mcp/mcpAuditLogger.ts`         | 写入设备库 `mcp-audit-log` 环形缓冲区（上限 500 条），仅落盘脱敏后的参数摘要与决策结论。                                                                       |
| `src/main/core/mcp/mcpToolRegistry.ts`        | 统一聚合内置 `cai_*` 工具与 `pluginToolsAPI.getAllDeclaredToolEntries()`，强制隔离 `cai_` 保留前缀。                                                           |
| `src/main/core/mcp/builtinTools/`             | 按域拆分的内置工具适配层：`index.ts`、`clipboardTools.ts`、`desktopTools.ts`、`flowTools.ts`、`hubTools.ts`、`browserTools.ts`（V2）、`actionTools.ts`（V2）。 |
| `src/main/core/mcp/mcpAgentOnboarding.ts`     | 复用 `agentInventory` 探测本机 AI 客户端，提供 MCP 配置预览、原值校验、`.bak` 快照写入、回滚与自检探测。                                                       |

### 3.2 既有模块复用边界

| 内置工具域           | 复用的现有模块与符号                                                                                                                                                                                                                                                                                                  | 适配与隔离说明                                                                                                                                                           |
| :------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **剪贴板域**         | [src/main/managers/clipboardManager.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/managers/clipboardManager.ts)（`ClipboardItem`、`ClipboardHistoryQuery`、`writeContent`）、[src/main/core/native/index.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/core/native/index.ts)（`getClipboardFiles`） | 需在 `clipboardManager` 暴露受控只读查询与 `writeContent` 入口，跳过自动模拟粘贴，并在写入历史时依据隐私应用列表标记私有条目。                                           |
| **桌面上下文与截图** | [src/main/core/native/index.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/core/native/index.ts)（`getActiveWindow`、`activateWindow`、`FileLocationWindowInfo`、`startRegionCaptureWithPrimedFrame`）                                                                                                        | `active_context` 返回切到当前工具前的最近活动窗口或当前前台窗口；`capture_region` 强制 `autoConfirm: true`，由用户框选出图。                                             |
| **确定性处理流**     | [internal-plugins/string-tools/public/flowModel.mjs](file:///c:/Workspace/ai-100/002-CAI.Tools/internal-plugins/string-tools/public/flowModel.mjs)（`FLOW_CONFIG_ID`、`FLOW_TOOLS`）、`transforms.mjs`、`codecs.mjs`                                                                                                  | 将纯 JS 转换引擎抽离为共享纯函数模块供主进程直接调用，**不启动隐藏插件 WebContentsView**；只读读取 `PLUGIN/string-tools/string-flows-v1`，正则步骤保留 Worker 超时终止。 |
| **离线翻译**         | [src/main/core/translationManager.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/core/translationManager.ts)                                                                                                                                                                                                  | 仅在翻译引擎就绪（`status === 'ready'`）时执行离线翻译；未下载模型时明确返回未就绪提示，不静默触发外部网络下载。                                                         |
| **多 Agent 态势**    | [src/main/core/agentQuota/agentQuotaController.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/core/agentQuota/agentQuotaController.ts)（`AgentQuotaController.inspect`）、`agentUpdatesMonitor.ts`、[agentCatalog.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/core/agentUpdates/agentCatalog.ts)   | 仅读取当前内存缓存读数与安装版本清单，**绝不读取或透传任何授权文件/Cookie**。                                                                                            |
| **通知与桌宠联动**   | 现有系统 Toast（`src/main/api/plugin/toast.ts`）与 `desktopPet` 运行时状态通道                                                                                                                                                                                                                                        | 仅通过主进程内事件总线推送状态提示，严禁在桌宠上增加任何交互控制按钮（遵循 `AGENTS.md` 桌宠交互原则）。                                                                  |
| **隔离浏览器（V2）** | [src/main/core/zbrowser/zbrowserManager.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/core/zbrowser/zbrowserManager.ts)（`ZBrowserManager`）+ `turndown`                                                                                                                                                     | 为内置 MCP 使用专用 `runtimeNamespace`（如 `cai-mcp.zbrowser`），强制经过 Data Guard URL 校验与域名白名单。                                                              |

---

## 4. 传输层安全、鉴权与协议规范

### 4.1 协议与生命周期方法

- 保持 `MCP_PROTOCOL_VERSION = '2025-06-18'`，端点为 `POST /mcp`（`GET /mcp` 仅返回非敏感元信息，不暴露内部配置或工具列表）。
- 支持方法：`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`。
- `tools/list` 根据当前认证成功的 `McpClientProfile` **动态裁剪**：处于 `deny` 的工具、以及处于关闭状态的客户端/Kill Switch 期间不返回工具列表（或直接拒绝）。

### 4.2 网络加固规则

1. **默认回环绑定**：`bindHost` 默认为 `'127.0.0.1'`（`allowLan: false`）；仅当用户在设置页显式开启局域网开关并二次确认时才监听 `'0.0.0.0'`。
2. **禁止通配 CORS**：移除 `Access-Control-Allow-Origin: *`。当请求携带非空 `Origin` 头（典型来自浏览器网页恶意探测）时，直接返回 HTTP `403 Forbidden`。
3. **DNS Rebinding 防护**：`allowLan === false` 时严格校验 `req.headers.host`，仅放行 `127.0.0.1:<port>`、`localhost:<port>`、`[::1]:<port>`，其余一律拒绝并返回 `403`。
4. **请求体与并发限制**：保留 `1 MiB` JSON 请求体上限；每个客户端实施滑动窗口限频（默认 `30 req/min`）。

### 4.3 多客户端鉴权与兼容迁移

- **Token 格式**：`cai_mcp_<32位十六进制随机数>`（`randomBytes(16).toString('hex')`），便于本地密钥扫描器识别与脱敏。
- **存储与校验**：客户端档案只保存 `SHA-256(token)`；鉴权时对请求头 `Authorization: Bearer <token>` 计算 `SHA-256` 后使用 `crypto.timingSafeEqual` 常量时间比对。
- **旧配置兼容策略**：
  - 全新安装：`allowLegacyApiKey` 固定默认为 `false`，拒绝 `?key=` 查询参数和全局共享 `apiKey`。
  - 升级用户：若检测到 `settings-mcp-server` 曾启用且尚无 `mcp-clients` 记录，保留 `allowLegacyApiKey: true` 过渡开关并在设置页标黄提示迁移，不自动把旧密钥写入新客户端表；关闭兼容开关后即彻底禁用 `?key=`。

### 4.4 可选 `stdio` 轻桥接（`cai-mcp-bridge`）

针对仅支持 `stdio` 启动的外部客户端，随包或脚本提供一个轻量桥接入口：从环境变量 `CAI_MCP_TOKEN` 读取客户端 Token，从 `stdin` 逐行读取 JSON-RPC 2.0 消息并以 `Authorization: Bearer` 转发至 `http://127.0.0.1:${CAI_MCP_PORT || 36579}/mcp`，将响应原样写回 `stdout`。

### 4.5 错误码约定

| 层级        | 错误码 / 字段                  | 触发场景                                                                      | Agent 侧处理预期                                 |
| :---------- | :----------------------------- | :---------------------------------------------------------------------------- | :----------------------------------------------- |
| JSON-RPC    | `-32600` / `-32601` / `-32602` | 非法 JSON-RPC 结构、未知方法、参数 Schema 校验失败                            | 修正调用格式或参数                               |
| JSON-RPC    | `-32001`                       | 缺失或无效的 Bearer Token                                                     | 提示用户检查接入 Token                           |
| JSON-RPC    | `-32003`                       | 全局紧急熔断（Kill Switch）已开启，或该客户端被禁用                           | 停止重试，提示已在 CAI 端暂停                    |
| JSON-RPC    | `-32004`                       | 超出该客户端每分钟频率限制                                                    | 退避等待                                         |
| Tool Result | `isError: true`                | 用户拒绝审批、30s 审批超时、策略设为 `Deny`、URL 被 SSRF 拦截、离线引擎未就绪 | **优雅降级**（不把拒批当成传输崩溃，不无限重试） |

---

## 5. 内置桌面 MCP 工具规格清单（Tool Catalog & JSON Schema）

### 5.1 命名与标注规范

- 工具名正则强制约束为 `^[a-z0-9_]{1,64}$`，严禁出现 `.` 或 `/`。
- `cai_` 为平台保留前缀；[src/main/api/plugin/tools.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/api/plugin/tools.ts) 在生成第三方插件 `mcpName` 时，若插件名或拼接结果以 `cai_` 开头，必须改写为 `plugin_<sanitizedName>` 并记录告警，防止工具名劫持。
- 所有内置工具均填充 MCP `annotations`（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）。

### 5.2 V1 MVP 工具清单（11 个核心工具）

| 工具名                       | 域            | 风险 | MCP Annotations                    | 核心输入与输出摘要                                                           |
| :--------------------------- | :------------ | :--: | :--------------------------------- | :--------------------------------------------------------------------------- |
| `cai_clipboard_get_latest`   | 剪贴板        | `R1` | `readOnly: true`                   | 读取最新 1 条非隐私剪贴板（文本截断 ≤ 8 KiB / 文件元信息 / 图片占位与 `id`） |
| `cai_clipboard_search`       | 剪贴板        | `R1` | `readOnly: true`                   | 按关键词/类型/时间窗搜索，仅返回 `id` 与 160 字预览（默认最多 10 条）        |
| `cai_clipboard_get_item`     | 剪贴板        | `R1` | `readOnly: true`                   | 按 `id` 获取完整内容；图片返回标准 MCP `image` 多模态块（受体积上限控制）    |
| `cai_clipboard_write`        | 剪贴板        | `R2` | `idempotent: true`                 | 写入纯文本或已存在路径列表到系统剪贴板，不触发键盘粘贴                       |
| `cai_desktop_active_context` | 桌面上下文    | `R1` | `readOnly: true`                   | 获取活动（或切前最近）窗口的应用名、标题及资源管理器/Finder 当前路径         |
| `cai_desktop_capture_region` | 桌面上下文    | `R2` | `openWorld: false`                 | 唤起交互式区域截图，用户框选确认后返回 PNG `image` 内容                      |
| `cai_flow_list`              | 处理流        | `R0` | `readOnly: true`                   | 列出 `string-tools` 已保存常用处理流的名称、ID 与步骤摘要                    |
| `cai_flow_run`               | 处理流        | `R0` | `readOnly: true, idempotent: true` | 执行已保存处理流或显式工具步骤链，毫秒级返回结果且不写入历史                 |
| `cai_translate_offline`      | 离线翻译      | `R0` | `readOnly: true, idempotent: true` | 调用本地 Bergamot WASM 引擎完成离线文本翻译（当前基线支持 `en` → `zh`）      |
| `cai_agents_status`          | 多 Agent 枢纽 | `R1` | `readOnly: true`                   | 返回已探测 AI 应用版本状态及缓存额度/重置倒计时（无任何密钥字段）            |
| `cai_notify_user`            | 多 Agent 枢纽 | `R2` | `destructive: false`               | 发送桌面 Toast 或桌宠气泡提醒（受单客户端每分钟频率限制）                    |

#### V1 工具完整 JSON Schema 定义

```ts
export const MVP_BUILTIN_TOOL_SCHEMAS = {
  cai_clipboard_get_latest: {
    description: '读取当前系统剪贴板最新一条非隐私记录（文本、文件列表或图片摘要）。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        maxTextChars: { type: 'integer', minimum: 100, maximum: 32768, default: 8192 },
        includeImageData: { type: 'boolean', default: false }
      }
    }
  },
  cai_clipboard_search: {
    description: '按关键词、类型与时间范围检索本地剪贴板历史，仅返回摘要与记录 ID。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', maxLength: 200 },
        type: { type: 'string', enum: ['all', 'text', 'image', 'file'], default: 'all' },
        sinceHours: { type: 'integer', minimum: 1, maximum: 168, default: 24 },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 },
        includeFavorites: { type: 'boolean', default: false }
      }
    }
  },
  cai_clipboard_get_item: {
    description: '根据记录 ID 读取单条剪贴板历史的完整文本、文件路径或图片内容。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 128 },
        maxTextChars: { type: 'integer', minimum: 100, maximum: 32768, default: 16384 }
      }
    }
  },
  cai_clipboard_write: {
    description: '将文本或本地文件路径写入系统剪贴板（仅写入，不自动模拟粘贴）。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['type'],
      properties: {
        type: { type: 'string', enum: ['text', 'file'] },
        text: { type: 'string', maxLength: 131072 },
        files: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 20 }
      }
    }
  },
  cai_desktop_active_context: {
    description:
      '获取当前（或切入代理前最近一个）桌面活动窗口的应用名、窗口标题及文件管理器当前目录路径。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        preferLastNonAgentWindow: { type: 'boolean', default: true }
      }
    }
  },
  cai_desktop_capture_region: {
    description: '在桌面上唤起区域截图框，由用户手动框选确认后返回 PNG 图片内容。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reason: { type: 'string', maxLength: 160, description: '向用户说明此次截图用途的简短提示' }
      }
    }
  },
  cai_flow_list: {
    description: '列出用户在字符串工具中保存的常用处理流预设（仅元数据与步骤摘要）。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {}
    }
  },
  cai_flow_run: {
    description:
      '对输入文本执行已保存的处理流预设或临时确定性步骤链（纯本地执行，不保存输入历史）。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', maxLength: 262144 },
        flowId: { type: 'string', minLength: 1, maxLength: 128 },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: {
            type: 'object',
            required: ['tool'],
            properties: {
              tool: { type: 'string', minLength: 1, maxLength: 64 },
              options: { type: 'object' }
            }
          }
        }
      }
    }
  },
  cai_translate_offline: {
    description: '使用内置 Bergamot WASM 引擎执行离线文本翻译（不访问任何外部网络）。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 16384 },
        from: { type: 'string', enum: ['en'], default: 'en' },
        to: { type: 'string', enum: ['zh'], default: 'zh' }
      }
    }
  },
  cai_agents_status: {
    description: '读取本机已安装的受支持 AI 应用列表、更新状态及当前缓存的额度与重置倒计时。',
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeUpdates: { type: 'boolean', default: true },
        includeQuotas: { type: 'boolean', default: true }
      }
    }
  },
  cai_notify_user: {
    description: '通过桌面轻提醒或桌宠气泡向用户发送任务完成/状态通知。',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'message'],
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 80 },
        message: { type: 'string', minLength: 1, maxLength: 300 },
        channel: { type: 'string', enum: ['auto', 'toast', 'companion'], default: 'auto' }
      }
    }
  }
} as const
```

### 5.3 V2 演进工具清单（7 个进阶工具）

| 工具名                         | 域            | 风险 | 职责与核心限制                                                                        |
| :----------------------------- | :------------ | :--: | :------------------------------------------------------------------------------------ |
| `cai_desktop_activate_window`  | 桌面上下文    | `R2` | 唤醒并前置匹配应用名/窗口标题的桌面窗口，不附带键鼠操作                               |
| `cai_user_ask_confirm`         | 多 Agent 枢纽 | `R2` | 在桌面端弹出带预设选项的确认卡片，阻塞等待用户选择后回传给 CLI Agent                  |
| `cai_browser_fetch_markdown`   | 隔离浏览器    | `R2` | 在 `zbrowser` 受控会话加载白名单域名网页并经 `turndown` 转 Markdown 返回              |
| `cai_browser_open_interactive` | 隔离浏览器    | `R2` | 打开可见（强制 `show: true`）`zbrowser` 窗口供用户手动登录或核验，返回 `windowId`     |
| `cai_browser_run_steps`        | 隔离浏览器    | `R3` | 仅在白名单会话内执行结构化操作（click/fill/wait/extract），禁止任意 `javascript` 注入 |
| `cai_command_launch`           | 受控动作      | `R3` | 按用户白名单内的指令/插件启动能力（复用 `httpServer` 统一 `pluginLauncher`）          |
| `cai_input_paste_to_active`    | 受控动作      | `R3` | 将文本写入剪贴板并向目标窗口执行一次粘贴；强制展示目标窗口名并逐次审批                |

---

## 6. 权限策略引擎、数据守卫与审批状态机

### 6.1 核心类型契约（`src/shared/mcp/mcpTypes.ts`）

```ts
export type McpRiskLevel = 'R0' | 'R1' | 'R2' | 'R3'

export type McpPermissionDecision = 'allow' | 'ask' | 'ask_once' | 'deny'

export type McpClientPreset = 'observer' | 'developer' | 'custom'

export interface McpClientProfile {
  clientId: string
  displayName: string
  tokenHash: string
  tokenPrefix: string
  preset: McpClientPreset
  enabled: boolean
  toolPolicies: Record<string, McpPermissionDecision>
  pluginPolicies: Record<string, McpPermissionDecision>
  domainAllowlist: string[]
  createdAt: number
  lastSeenAt?: number
}

export interface McpDataGuardConfig {
  redactSecrets: boolean
  privacyAppBlacklist: string[]
  allowFavoriteClipboardSearch: boolean
  maxTextResponseBytes: number
  rateLimitPerMinute: number
  browserDomainAllowlist: string[]
}

export interface McpApprovalRequest {
  requestId: string
  clientId: string
  clientDisplayName: string
  toolName: string
  riskLevel: McpRiskLevel
  humanSummary: string
  sanitizedArgsPreview: string
  warnings: string[]
  allowSessionGrant: boolean
  createdAt: number
  expiresAt: number
}

export interface McpApprovalResolution {
  requestId: string
  outcome: 'approved_once' | 'approved_session' | 'denied' | 'timeout' | 'aborted'
  allowRawSecretOnce?: boolean
}

export interface McpAuditRecord {
  id: string
  timestamp: number
  clientId: string
  clientDisplayName: string
  toolName: string
  riskLevel: McpRiskLevel
  decision:
    | 'allow'
    | 'approved_once'
    | 'approved_session'
    | 'denied'
    | 'timeout'
    | 'aborted'
    | 'rate_limited'
  redacted: boolean
  durationMs: number
  argSummary: string
}
```

### 6.2 风险等级与策略矩阵（含强制不变量）

| 风险等级                     | `observer` 预设默认             | `developer` 预设默认 | 允许的最高策略（不变量）                        |
| :--------------------------- | :------------------------------ | :------------------- | :---------------------------------------------- |
| **`R0` 确定性本地计算**      | `allow`                         | `allow`              | `allow`                                         |
| **`R1` 敏感上下文只读**      | `ask_once`                      | `allow`              | `allow`                                         |
| **`R2` 受控写入 / 交互采集** | `deny`（不出现在 `tools/list`） | `ask`                | `allow`（需用户显式修改）                       |
| **`R3` 高危桌面交互**        | `deny`（不出现在 `tools/list`） | `ask`                | **`ask`（严格禁止设为 `allow` 或 `ask_once`）** |

策略求值顺序（`McpPolicyEngine.evaluate`）：

1. 全局 `killSwitch === true` → 立即拒绝（`-32003`）。
2. 客户端档案不存在或 `enabled === false` → 拒绝（`-32001` / `-32003`）。
3. 工具存在性校验，以及对 `R3` 工具执行 **不可绕过的强制收窄**：即使配置数据被外部篡改写入 `allow` 或 `ask_once`，运行时也强行折算为 `ask`。
4. 若解析结果为 `ask_once`，检查内存中 `sessionGrants`（键为 `${clientId}:${toolName}`，TTL = `15 * 60 * 1000` ms）；命中且未过期则直接放行。
5. **会话授权清理条件**：应用退出、触发 `killSwitch`、以及 `powerMonitor` 监听到 `suspend` 或 `lock-screen` 时，立即清空全部 `sessionGrants`。

### 6.3 Data Guard 防护管道（`McpDataGuard`）

1. **高熵凭据与密钥自动脱敏**：
   - 默认开启正则识别：`sk-[A-Za-z0-9_-]{16,}`、`sk-ant-[A-Za-z0-9_-]{16,}`、`gh[pousr]_[A-Za-z0-9]{20,}`、`AKIA[0-9A-Z]{16}`、JWT（`eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`）、PEM 私钥头（`-----BEGIN .* PRIVATE KEY-----`）、以及通用 `Authorization: Bearer ...` / `password=...` 模式。
   - 命中时将明文替换为 `[REDACTED_SECRET]`，并在结果与审计记录中标记 `redacted: true`；在需要原文的 `Ask` 场景，用户可在审批卡片勾选「本次允许返回原文」。
2. **隐私应用来源黑名单**：
   - 默认包含 `1Password`、`Bitwarden`、`KeePass`、`KeePassXC`、`Keychain Access` 等进程/应用标识。
   - 剪贴板写入来源于黑名单应用时标记 `private: true`，`cai_clipboard_*` 工具在查询层直接剔除，对 MCP 彻底不可见；`cai_desktop_active_context` 命中黑名单时隐藏窗口标题与路径，仅返回 `masked: true`。
3. **SSRF 与内网访问拦截（`zbrowser` 工具前置校验）**：
   - 仅允许 `https:` / `http:`（`http:` 仅允许明确配置且非本地网段），强制拦截 `file:`、`chrome:`、`data:`、`javascript:`。
   - 对解析后的 IP 地址（含 IPv4 / IPv6 映射地址）拒绝 `127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`::1`、`fc00::/7`、`fe80::/10` 及 `localhost`，防止外部提示词注入打回 CAI 的 `36578` / `36579` 端口。
4. **体积与收藏隔离**：
   - 文本单次响应上限 `32 KiB`，超限截断并附带 `truncated: true`。
   - `cai_clipboard_search` 默认 `includeFavorites: false`；仅在 Data Guard `allowFavoriteClipboardSearch` 为 `true` 时允许检索收藏夹。

### 6.4 审批协调器（`McpApprovalCoordinator`）

- **串行单卡队列**：同一时间仅在右下角工作区展示 1 张当前审批卡片，并发请求排队并显示等待计数，避免弹窗风暴。
- **不抢占焦点**：审批窗口使用独立轻量 `BrowserWindow`（`focusable: false`、`alwaysOnTop: true`、`skipTaskbar: true`，调用 `showInactive()` 显示），防止打断用户在 IDE 或终端的打字流。
- **Fail-Closed 超时与断连**：每条请求绑定 `30s` 定时器；超时、窗口意外关闭、系统锁屏/休眠或 HTTP 请求提前断开（`req.on('close')` 触发 `AbortController`）均立即按拒绝收口并从队列移除。
- **人话摘要生成**：每种内置工具提供人类可读摘要构造器（例如：`Codex CLI 请求读取最近 24 小时包含 "nginx" 的剪贴板记录（最多 10 条）`），原始参数默认折叠。
- **桌宠状态联动（可选）**：仅发布进程内事件 `mcp:approval-pending` / `mcp:approval-resolved`，由 `desktopPet` 决定是否显示轻量提醒气泡；不给桌宠加操作按钮。

---

## 7. 存储布局与 Git Mirror 隔离约束

### 7.1 LMDB 键设计与路由校验

严格遵循 [src/shared/storageKeys.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/shared/storageKeys.ts) 与 [src/main/core/storage/storageRouting.ts](file:///c:/Workspace/ai-100/002-CAI.Tools/src/main/core/storage/storageRouting.ts) 的设备/账户分库边界：

| 键常量（`HOST_STORAGE_KEYS`） | 文档 ID（`ZTOOLS/...`）                | 目标物理库（`storageRouting.ts`）    | 内容与同步策略                                                                 |
| :---------------------------- | :------------------------------------- | :----------------------------------- | :----------------------------------------------------------------------------- |
| `mcpServerSettings`（既有）   | `ZTOOLS/settings-mcp-server`           | `device`（`ZTOOLS/` 默认路由）       | 服务端口、`enabled`、`bindHost`、`allowLan`、`killSwitch`、`allowLegacyApiKey` |
| `mcpClients`（新增）          | `ZTOOLS/mcp-clients`                   | `device`（写入 `DEVICE_EXACT_KEYS`） | 客户端档案、`tokenHash`、逐工具策略、域名白名单（**严禁出机**）                |
| `mcpDataGuard`（新增）        | `ZTOOLS/mcp-data-guard`                | `device`（写入 `DEVICE_EXACT_KEYS`） | 脱敏开关、隐私应用黑名单、限频与字节上限                                       |
| `mcpAuditLog`（新增）         | `ZTOOLS/mcp-audit-log`                 | `device`（写入 `DEVICE_EXACT_KEYS`） | 最近 500 条脱敏后的调用审计记录                                                |
| `mcpDisabledPlugins`（既有）  | `ZTOOLS/settings-mcp-disabled-plugins` | `device`（写入 `DEVICE_EXACT_KEYS`） | 保持既有第三方插件 MCP 禁用集合兼容                                            |

上述所有键均不命中 `ACCOUNT_SYNC_PREFIXES`（`isAccountSyncDoc(docId)` 返回 `false`），因此客户端密钥哈希、设备权限策略与调用审计日志**永远不会进入 `account` LMDB 或 Git Mirror 导出投影**。

### 7.2 剪贴板敏感源兼容扩展

- `clipboardManager.ts` 中的 `ClipboardItem` 新增可选字段 `private?: boolean`（缺省等价于 `false`）。
- 仅在复制发生时检测到来源应用命中 `privacyAppBlacklist` 时标记 `private: true`，不改变历史记录已有迁移数据结构。

---

## 8. IPC 契约（管理端 + 审批浮窗 + 事件联动）

### 8.1 设置插件专用 IPC（`src/main/api/plugin/internal.ts`）

所有新增管理通道均须通过 `requireInternalPlugin(this.pluginManager, event)` 校验，挂载至 `resources/preload.js` 的 `window.ztools.internal.*`，并同步补充 `internal-plugins/setting/src/env.d.ts` 类型声明。

1. **保留既有通道（向后兼容）**：
   - `internal:mcp-server-get-config`、`internal:mcp-server-save-config`、`internal:mcp-server-regenerate-key`、`internal:mcp-server-status`、`internal:mcp-server-tools`（返回数据扩充内置 `cai_*` 工具条目与 `source: 'builtin' | 'plugin'`、`riskLevel` 字段）。
2. **新增配置与熔断通道**：
   - `internal:mcp-set-kill-switch`：`(enabled: boolean)` → 立即开启/关闭紧急熔断，开启时同步中止待审批队列与会话缓存。
   - `internal:mcp-data-guard-get` / `internal:mcp-data-guard-save`：读写 `McpDataGuardConfig`。
3. **新增客户端与 Token 管理通道**：
   - `internal:mcp-clients-list`：返回客户端列表（不含明文 Token）。
   - `internal:mcp-client-create`：`(input: { displayName, preset, clientType? })` → 创建并返回**一次性明文 `plainToken`**。
   - `internal:mcp-client-update`：`(clientId, patch)` → 修改启停、预设、单工具策略、域名白名单。
   - `internal:mcp-client-rotate-token`：`(clientId)` → 轮换哈希并返回新的**一次性明文 `plainToken`**。
   - `internal:mcp-client-delete`：`(clientId)` → 吊销并删除客户端。
4. **新增审计日志通道**：
   - `internal:mcp-audit-list`：`(options?: { limit?: number; clientId?: string })`
   - `internal:mcp-audit-clear`：`()`
5. **新增本机 Agent 一键接入通道**：
   - `internal:mcp-onboarding-detect`：扫描本机已安装的受支持 AI 应用及现有 MCP 配置状态。
   - `internal:mcp-onboarding-preview`：`(agentId, clientId)` → 生成 HTTP / `stdio` 接入片段与目标配置文件差异预览。
   - `internal:mcp-onboarding-apply`：`(agentId, clientId, expectedHash)` → 核对原文件哈希、写 `.bak` 快照后原子更新。
   - `internal:mcp-onboarding-rollback`：`(agentId)` → 从最新快照还原并回读校验。
   - `internal:mcp-onboarding-probe`：`(clientId)` → 通过本机回环发起一次 `initialize` + `tools/list` 自检并返回耗时与工具数。

### 8.2 独立审批窗口 IPC（严格绑定窗口 WebContents ID）

- 审批浮窗不通过插件体系加载，由主进程 `McpApprovalCoordinator` 直接托管，IPC 仅校验 `event.sender.id === approvalWindow.webContents.id`，对所有第三方及内置插件不可见：
  - `mcp-approval:get-pending`（`invoke`）：拉取当前队首 `McpApprovalRequest` 与队列剩余长度。
  - `mcp-approval:resolve`（`invoke`）：提交 `McpApprovalResolution`。
  - `mcp-approval:queue-updated`（`webContents.send`）：主进程推送最新队首、倒计时截止时间或清空信号。

---

## 9. 一键接入本机 Agent 设计（Onboarding）

1. **探测复用**：调用 `src/main/core/agentUpdates/agentInventory.ts` 的安装扫描能力，识别本机是否存在 Antigravity、Codex、TRAE、Qoder 等目标客户端及其默认配置路径。
2. **双模式接入**：
   - **安全直写模式**（适用于结构明确的标准 JSON/TOML 配置文件）：遵循 CAI 在 `windows-context-menu` 与 `companionSnapshots` 中验证过的安全链路——先生成只读差异预览（Draft Diff），写入前核对目标文件当前哈希是否被外部篡改（冲突则 `fail-closed` 拒绝覆盖），先写入 `.bak` 备份再执行临时文件原子替换，并支持一键回滚。
   - **一键复制模式**（零风险兜底）：提供标准 Streamable HTTP 配置片段与 `cai-mcp-bridge` `stdio` 配置片段复制按钮。
3. **接入后即时验活**：用户点击「探测连通性」，主进程使用该客户端配置通道测通 `initialize` + `tools/list`，在设置页直观显示可用工具数与响应延迟。

---

## 10. 测试策略与 M1–M3 实施里程碑

### 10.1 Vitest 单元测试与集成测试（`tests/main/mcp/`）

| 测试文件                         | 核心覆盖场景                                                                                                                                                       |
| :------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcpTransportSecurity.test.ts`   | 默认 `127.0.0.1` 绑定、`Origin` 非空拒绝 `403`、`Host` DNS Rebinding 拦截、`timingSafeEqual` Token 校验、旧 `?key=` 兼容开关关闭后拒绝访问                         |
| `mcpPolicyEngine.test.ts`        | `R0–R3` × `observer / developer / custom` 矩阵、`R3` 强制不可配置为 `allow` / `ask_once` 不变量、动态 `tools/list` 裁剪、`15m` 授权在锁屏与 Kill Switch 时立即失效 |
| `mcpDataGuard.test.ts`           | 各类 API Key/JWT/PEM 正则脱敏、`redacted: true` 标记、隐私应用剪贴板彻底隐藏、ZBrowser SSRF 内网 IP 与 `file://` 拦截、32 KiB 截断与限频熔断                       |
| `mcpApprovalCoordinator.test.ts` | 串行排队顺序、同意/拒绝分发、`30s` 超时 fail-closed、HTTP socket 提前关闭触发 `AbortSignal` 取消、并发请求状态隔离                                                 |
| `mcpBuiltinTools.test.ts`        | 11 个 MVP 内置工具在 mock 剪贴板/窗口/处理流/翻译/额度适配器下的参数校验、`cai_` 前缀冲突改写、离线引擎未就绪降级                                                  |

### 10.2 Playwright Electron E2E 测试（遵循 `AGENTS.md` 规范）

- 使用 `pnpm test:e2e`（源码 Electron 启动 + 隔离临时 `ZTOOLS_DATA_ROOT`，严禁读写 `~/.cai-tools` 或 `~/.ztools`）。
- **核心 E2E 用例**：
  1. 设置页 → MCP 服务开关、创建 `developer` 客户端档案、验证一次性 Token 展示及二次刷新脱敏掩码、验证 Kill Switch 生效。
  2. 真实向 `http://127.0.0.1:<port>/mcp` 发起 `cai_clipboard_search`（`Ask`）：验证桌面审批浮窗渲染出人话摘要，点击「拒绝」返回 `isError: true`；再次发起并点击「允许」，验证含 `sk-...` 测试串的剪贴板被脱敏为 `[REDACTED_SECRET]`；最后在审计页签核对两条日志记录完整呈现。

### 10.3 分阶段实施里程碑（M1–M3）

| 里程碑                            | 目标范围                            | 交付内容                                                                                                        | 退出验收标准（Exit Criteria）                                                                          |
| :-------------------------------- | :---------------------------------- | :-------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| **M1：安全底座与客户端治理**      | 传输加固 + 策略引擎 + 审计          | 拆分 `src/main/core/mcp/*`、绑定 `127.0.0.1`、多客户端 Token、Kill Switch、审计日志、新版设置页基础面板         | `mcpTransportSecurity` / `mcpPolicyEngine` / `mcpDataGuard` 单测全绿，旧设置项向后兼容                 |
| **M2：MVP 11 工具与桌面审批闭环** | V1 内置工具 + Data Guard + 审批浮窗 | 剪贴板 4 工具、桌面上下文 2 工具、处理流 2 工具、离线翻译 1 工具、枢纽 2 工具；独立非抢焦审批浮窗与桌宠状态提示 | 11 个工具单测 + Playwright 真实 `tools/call` 审批与脱敏 E2E 全绿，通过 `pnpm typecheck` 与 `pnpm test` |
| **M3：一键接入与 V2 扩展能力**    | Onboarding 向导 + V2 7 工具         | `mcpAgentOnboarding` 安全预览/备份/回滚/自检、`cai-mcp-bridge`、V2 ZBrowser（含 SSRF 防护）与受控动作工具       | 在 Windows 本机验证至少 2 个已安装 Agent 一键配置 + 真实调用闭环                                       |

---

## 待拍板决策（进入 M1 开发前确认）

1. **旧版兼容策略**：升级老用户若此前已开启 MCP，默认保留 `allowLegacyApiKey: true` 并在设置页提示迁移，还是强制重启后切为新客户端 Token 体系？
2. **桌宠审批联动强度**：当有 `Ask` 请求进入队列时，是仅由独立审批浮窗展示，还是同时让小薄荷桌宠弹出一条同步提示气泡（严格遵循无按钮、状态驱动原则）？
3. **`cai-mcp-bridge` 形态**：先随包提供一段可直接运行的 Node 轻脚本命令（零额外构建负担），还是打包进独立可执行 shim？
