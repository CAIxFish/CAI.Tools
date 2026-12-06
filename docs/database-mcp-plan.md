# CAI.Tools 数据库 MCP 首版开发任务拆解

关联文档：[首版技术设计](database-mcp-design.md) · [现有 MCP 架构](desktop-mcp-hub-design.md)

## 总体推进顺序与并行策略

1. **先用隔离实测冻结边界（M0）：** 先锁定纯 JS 驱动、解析器版本与双引擎支持矩阵，避免在不确定方言细节上返工。
2. **核心层拆分并行（M1 / M2 → M3 / M4）：**
   - `M1`（共享类型、存储路由、系统加密凭据、数据源仓储）与 `M2`（字段分类、DDL 本地解析、SQL AST 审查与重建、结果脱敏器）互不强依赖引擎驱动，可并行推进并用纯单测验证。
   - `M1 + M2` 就绪后，并行推进 `M3`（双引擎连接池、最小权限元数据探针、三源取消、漂移检测）与 `M4`（MCP 宿主四阶段改造与 `cai_db_*` 内置工具）。
3. **上层服务与界面联调（M5 → M6）：** 完成 AI 识别服务与内置插件 IPC 通道后，落地设置页子组件与隔离 Electron E2E，并按设计稿 12 项验收标准全量核验。

```mermaid
flowchart LR
  M0["M0: 依赖与双引擎矩阵冻结"] --> M1["M1: 契约、存储路由与加密凭据"]
  M0 --> M2["M2: SQL 审查、AST 重建与脱敏器"]
  M1 --> M3["M3: 双引擎连接池、探针与取消"]
  M2 --> M3
  M1 --> M4["M4: 宿主四阶段改造与内置工具"]
  M2 --> M4
  M3 --> M4
  M1 --> M5["M5: AI 字段识别与内置 IPC"]
  M2 --> M5
  M3 --> M5
  M4 --> M6["M6: 设置页 UI 与全链路验收"]
  M5 --> M6
```

---

## M0：依赖选型与双引擎支持矩阵冻结

- [x] **T0.1 引入纯 JS 依赖并校验构建包体**
  - 文件：[package.json](../package.json)
  - 内容：引入 `mysql2`、`mssql`（含纯 JS `tedious`）与 `node-sql-parser`；验证 `electron-vite` 构建无原生编译或外部 ODBC 驱动依赖；核实 `node-sql-parser` 按 `mysql` / `transactsql` 子入口引入对主进程产物体积的影响。
- [x] **T0.2 搭建双引擎隔离实测脚本并冻结语法子集**
  - 内容：面向 MySQL 与 SQL Server 隔离实例（含常规只读账号及仅授单表部分列 `SELECT` 权限账号），实测并记录引擎版本、驱动/解析器版本、参数占位形式、期望/实际结果与拒绝变体，冻结 5 项基线场景：
    1. 普通字段绑定参数筛选
    2. 按允许字段分组计数
    3. 同库已授权对象按允许字段关联
    4. 掩码字段通过别名在最外层直接投影
    5. 最小权限账号仅授部分列 `SELECT` 权限时的元数据发现与查询
- **冻结记录**。通过 `node scripts/verify-db-mcp-matrix.mjs` 复跑四套隔离连接。MySQL 8.4.13 使用 mysql2 3.24.6 和 `?`，SQL Server 16.0.4275.2 使用 mssql 12.8.3、Tedious 20.4.3 和命名占位符。两端使用 node-sql-parser 5.4.0 和自定义 CA。五项场景的实际行和列权限均符合预期。通配投影、禁读列投影、掩码列参与筛选及未授权表由预检拒绝，列级账号直接读取未授列也由数据库拒绝。
- **阶段验证：** `pnpm build` 通过，形成双引擎冻结记录与不可越界语法清单。

---

## M1：共享契约、本地存储路由与系统加密凭据层

- [x] **T1.1 定义数据库 MCP 共享契约、错误码与限额常量**
  - 文件：`src/shared/mcp/mcpDbTypes.ts`（新建）
  - 内容：定义数据源配置、TLS/自定义 CA 选项、字段规则（`allow` / `mask_partial` / `mask_full` / `deny`）、结构指纹、客户端授权条目、7 个稳定错误码（`DB_SOURCE_UNAVAILABLE`、`DB_SCHEMA_STALE`、`QUERY_REJECTED`、`QUERY_TIMEOUT`、`DB_CONCURRENCY_LIMITED`、`DB_PERMISSION_DENIED`、`DB_EXECUTION_FAILED`）及默认限额常量（超时 `10_000 ms`、单源并发 `2`、最大行数 `200`）；所有对外/渲染层 DTO 严禁包含密码或私钥明文字段。
- [x] **T1.2 注册设备本地存储键与防同步路由**
  - 文件：[storageKeys.ts](../src/shared/storageKeys.ts)、[storageRouting.ts](../src/main/core/storage/storageRouting.ts)
  - 内容：新增数据源配置/规则/授权键与加密凭据键（物理分键），全部显式注册进 `DEVICE_EXACT_KEYS`，确保仅存设备本地 LMDB，不进入 `account` 库、配置导出或 Git Mirror。
- [x] **T1.3 实现系统加密凭据存储**
  - 文件：`src/main/core/mcp/db/dbCredentialStore.ts`（新建）
  - 内容：复用 `safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')` 强约束，不满足时拒绝保存密码；支持换密校验通过后原子替换密文；单库密文解密失败（如密钥链重置）时仅标记该数据源“凭据不可用”，不阻塞宿主及其他数据源启动。
- [x] **T1.4 实现数据源与规则仓储**
  - 文件：`src/main/core/mcp/db/dbSourceStore.ts`（新建）
  - 内容：实现数据源 CRUD、规则版本号递增、客户端授权管理、对象列结构指纹存储，以及停用数据源/撤销客户端授权/收紧规则变更事件派发（供在途查询中断与连接池清理消费）。
- **阶段验证：** 编写 `tests/main/mcp/dbCredentialAndStore.test.ts`（覆盖安全加密可用性判定、Linux `basic_text` 拒绝、密钥链损坏单库降级、换密与版本号递增），运行 `pnpm typecheck:node` 与 `pnpm test tests/main/mcp/dbCredentialAndStore.test.ts`。

---

## M2：SQL 审查器、AST 重建、字段分类与结果脱敏器（纯逻辑层）

- [x] **T2.1 实现内置凭据识别与防误杀分类器**
  - 文件：`src/main/core/mcp/db/dbFieldClassifier.ts`（新建）
  - 内容：基于**词根边界 + 字段数据类型**识别 API Key、访问/刷新令牌、客户端密钥、密码及其哈希、私钥等高危凭据，避免将 `token_count`、`password_updated_at`、`sort_key`、`auth_type` 等日期/数值/布尔/枚举字段误杀；强禁凭据不可覆盖，未确认的 JSON 或自由文本列默认禁用。
- [x] **T2.2 实现 DDL 本地解析与结构合并器**
  - 文件：`src/main/core/mcp/db/dbDdlParser.ts`（新建）
  - 内容：仅在本地解析粘贴 DDL 或 `.sql` 文件（绝不触发数据库执行）；按“实际库结构 ∩ 账号权限 ∩ 用户选择”计算可授权范围；重新导入时保留结构未变字段的人工规则，新增、改名、定义变化或现实库失配字段自动回到待确认状态。
- [x] **T2.3 实现双引擎 SQL AST 审查与规范化重建**
  - 文件：`src/main/core/mcp/db/dbSqlGuard.ts`（新建）
  - 内容：
    - 仅放行单条可完整识别的 `SELECT` 语句，支持规则覆盖内的筛选、聚合与同库关联；
    - 拒绝多语句、写入/DDL/DCL/事务控制、显式加锁、`SELECT ... INTO`、变量赋值、`INTO OUTFILE`/`DUMPFILE`、`OPTION (...)`、外部数据源及通配 `*`；
    - 严格内置函数白名单（禁止 `SLEEP`、`BENCHMARK`、`LOAD_FILE`、`WAITFOR`、`@@version`/`@@datadir`、`USER()`、`DATABASE()`、`SUSER_SNAME()`、`SERVERPROPERTY()`、`xp_*`/`sp_*` 等）；
    - 按真实物理来源判定字段规则，禁止访问字段不可出现在任意位置，**掩码列仅允许作为最外层 `SELECT` 列表中的裸列投影（可带 `AS alias`）**，禁止参与 `WHERE`、`JOIN`、`ORDER BY`、`GROUP BY`、`HAVING`、`DISTINCT`、`COUNT(DISTINCT ...)`、表达式/条件函数、窗口函数及子查询/CTE 内部计算；
    - 校验标量绑定参数白名单（仅 `string | number | boolean | null`，明确不支持 `IN (?)` 数组展开）；
    - **由校验通过的 AST 重新生成规范化 SQL 并剥离全部注释与 Hint**（消除条件注释等 Parser Differential 风险），并提取规范化参数与受影响表清单。
- [x] **T2.4 实现结果脱敏、类型序列化与预算裁切器**
  - 文件：`src/main/core/mcp/db/dbResultSanitizer.ts`（新建）
  - 内容：
    - 按 `maskedColumnIndexes` 列序号执行部分掩码与完全遮盖，避免重名列混淆；
    - `NULL` 保持 `null`；部分掩码长度不足以遮盖目标内容时自动降级为 `******`；
    - `BIGINT`/`DECIMAL`/`NUMERIC` 统一转字符串返回；`BLOB`/`BINARY`/`VARBINARY` 默认禁访或返回 `[BINARY_OMITTED]`；
    - 对放行的自由文本/JSON 列执行值级凭据模式兜底脱敏且不破坏已生成掩码占位符；
    - 配合 `N + 1` 行读取精确判定 `truncated`（达上限且耗尽为 `false`，因行数或字节预算省略任意完整行为 `true`），按最终 MCP 响应序列化 UTF-8 总字节数裁切完整行并计算合并 `redacted` 状态。
- **阶段验证：** 编写 `tests/main/mcp/dbFieldClassifier.test.ts`、`tests/main/mcp/dbSqlGuard.test.ts`、`tests/main/mcp/dbResultSanitizer.test.ts`，运行 `pnpm test tests/main/mcp/db*.test.ts`。

---

## M3：双引擎连接池、最小权限元数据探针、取消控制与漂移检测

- [x] **T3.1 实现 MySQL 与 SQL Server 连接适配器**
  - 文件：`src/main/core/mcp/db/engines/types.ts`、`src/main/core/mcp/db/engines/mysqlAdapter.ts`、`src/main/core/mcp/db/engines/mssqlAdapter.ts`（新建）
  - 内容：封装连接测试、连接池管理、只读参数化执行及取消能力。远程强制 TLS、服务器证书和主机名校验，支持可选 PEM 自定义 CA，仅回环地址允许显式关闭 TLS。MySQL 锁定 `multipleStatements: false`，通过 `-LOCAL_FILES` 关闭本地文件协议能力，并使用只读事务。连接测试区分网络不可达、证书校验失败、账号验证失败与指定对象缺少读取权限。
- [x] **T3.2 实现最小权限元数据读取与运行时漂移检测**
  - 文件：`src/main/core/mcp/db/dbSchemaInspector.ts`（新建）
  - 内容：MySQL 使用 `INFORMATION_SCHEMA.COLUMNS.PRIVILEGES` 读取有效列权限。SQL Server 使用 `sys.columns` 与列级 `HAS_PERMS_BY_NAME`，隔离实测覆盖缺少 `VIEW DEFINITION` 的账号。查询结果核对列数、顺序和类型。刷新、建池及缓存到期时比对列结构指纹，检测到漂移时标记受影响对象，查询返回 `DB_SCHEMA_STALE`。
- [x] **T3.3 实现查询执行器、并发限额、三源取消与换密热切换**
  - 文件：`src/main/core/mcp/db/dbQueryExecutor.ts`（新建）
  - 内容：
    - 强制单源并发上限（默认 2）与查询超时（默认 10s），执行 `N + 1` 行探测（兼容 SQL 自带更小上限）；
    - 同时监听超时、HTTP `AbortSignal` 断连、在途撤权/停用/规则收紧三类取消源：SQL Server 调用 `request.cancel()` 发送 TDS `ATTENTION`；MySQL 记录 `threadId` 后通过独立控制连接执行 `KILL QUERY <threadId>` 并直接销毁原连接不再回池；仅确认服务端查询结束且连接可安全复用时归还连接池；
    - 换密先用新凭据建连验证，成功后原子替换密文并关闭旧连接池，失败保留原配置与旧连接；
    - 兜底捕获全部驱动与网络异常并映射为 7 个稳定错误码，严禁原始报错、SQL 或参数值泄露。
- **阶段验证：** 编写 `tests/main/mcp/dbQueryExecutor.test.ts`（Mock 驱动验证三源取消、连接池容量恢复、并发拒单、换密回滚、漂移中断与错误码收敛）及可选隔离实例集成测试 `tests/main/mcp/dbEngineIntegration.test.ts`。
- **隔离实测记录**。MySQL 8.4.13 与 SQL Server 2022（16.0.4275.2）通过列级授权探针、绑定参数、分组计数、同库关联、别名投影脱敏及直接高精度列验证。两端均实测自定义 CA、错误证书身份拒绝、服务器端取消与连接池恢复。当前 mysql2 对 IP 字面量省略 TLS 身份名称，启用 TLS 的 MySQL 数据源使用证书上的 DNS 名称。SQL Server 无法可靠解码的复杂高精度表达式返回执行错误。
- **复测入口**。向 `dbEngineIntegration.test.ts` 提供 `CAI_DB_M3_MYSQL_URL` 或 `CAI_DB_M3_MSSQL_CONNECTION`。隔离库预置 `cai_mcp_m3_probe`，其中 `id BIGINT` 和 `amount DECIMAL(24,4)` 的样例值分别为 `9007199254740993` 和 `9007199254740993.1234`，另有一列不向只读账号授权。可分别设置 `CAI_DB_M3_MYSQL_CA_FILE` 和 `CAI_DB_M3_MSSQL_CA_FILE` 验证测试 CA。仅对可丢弃的隔离实例设置 `CAI_DB_M3_LOCK_FIXTURE_PASSWORD`，测试会用管理员连接持有样例表锁以验证取消。

---

## M4：MCP 宿主四阶段改造与三个内置数据库工具

- [x] **T4.1 升级 MCP 宿主安全策略、审批与审计闭环**
  - 文件：[mcpTypes.ts](../src/shared/mcp/mcpTypes.ts)、[mcpToolRegistry.ts](../src/main/core/mcp/mcpToolRegistry.ts)、[mcpPolicyEngine.ts](../src/main/core/mcp/mcpPolicyEngine.ts)、[mcpApprovalCoordinator.ts](../src/main/core/mcp/mcpApprovalCoordinator.ts)、[mcpHttpServer.ts](../src/main/core/mcp/mcpHttpServer.ts)、[mcpDataGuard.ts](../src/main/core/mcp/mcpDataGuard.ts)
  - 内容：
    - 扩展工具描述符与调用策略能力：支持 `disallowLegacyShared`、默认不随预设自动放行（`defaultDisabled` / 工具级显式授权门控）、`disallowRawSecretOnce`、专用参数摘要器（同时接管 `mcpDataGuard.summarizeArgs` 与 `mcpApprovalCoordinator` 预览）、会话免审作用域键（`clientId:toolName:datasourceId`）；
    - 在 `handleToolCall` 支持工具级“审批前预检钩子”：越权数据源与非法 SQL 在审批前直接拦截并入审计，不弹审批窗；合法请求向审批卡片传递受控摘要（数据源显示名 + 目标表名列表）；
    - 支持跳过 `sanitizeToolOutput` 的单字段静默截断，改为按数据库模块最终响应预算控制，并将工具返回的 `rowCount` 与合并 `redacted` 状态写入成功审计；
    - 为 `executeTool()` 补齐 `try/catch` 审计闭环，工具抛错或返回 `isError: true` 时写入审计并禁止原始异常冒泡至外层 `handleRequest` 的 `console.error` 或返回给客户端。
- [x] **T4.2 实现并注册三个数据库内置 MCP 工具**
  - 文件：`src/main/core/mcp/builtinTools/databaseTools.ts`（新建）、[builtinTools/index.ts](../src/main/core/mcp/builtinTools/index.ts)、[mcpServer.ts](../src/main/core/mcpServer.ts)
  - 内容：注册 `cai_db_list_sources`、`cai_db_describe_schema`（支持可选 `tables?: string[]` 过滤）、`cai_db_query`，全部附带只读 `annotations`；落地阶段一预检、阶段二受控摘要、阶段三执行前授权/状态/规则版本复核、阶段四交付前授权/状态/规则版本复核与丢弃逻辑；`mcpServer.ts` 退出或熔断时联动释放数据库连接池。
- **阶段验证：** 编写 `tests/main/mcp/mcpDatabaseTools.test.ts`（覆盖四阶段全流程、审批前拦截不弹窗、`legacy-shared` 拒绝、跨库会话免审隔离、禁用 `allowRawSecretOnce`、在途撤权丢弃结果、敏感参数零泄漏与执行失败入审计），回归运行 `pnpm test tests/main/mcp/*.test.ts`。

---

## M5：AI 辅助敏感字段识别与设置插件内部 IPC

- [x] **T5.1 实现 AI 字段识别服务**
  - 文件：`src/main/core/mcp/db/dbAiFieldAdvisor.ts`（新建）
  - 内容：对接 [aiProviderService.ts](../src/main/core/aiProviderService.ts) 列出可用供应商/模型及目标 API 域名；按用户选定供应商与模型仅发送已预览确认的表名、字段名与字段类型；使用 `zod` 严格校验响应结构，剔除不在目标表范围内的幻觉字段及试图放开强制凭据规则字段的建议，输出建议分类、理由与示例掩码效果。
- [x] **T5.2 注册设置插件专属内部 IPC 与 Preload 接口**
  - 文件：[internal.ts](../src/main/api/plugin/internal.ts)、[preload.js](../resources/preload.js) 及 `internal-plugins/setting` 相关类型声明文件
  - 内容：仅向授权内置设置插件开放 `internal:mcp-db-*` 通道（数据源 CRUD、连接测试、换密、元数据探针刷新、DDL 本地解析、字段规则保存与受影响客户端查询、AI 模型列表与字段识别、试运行只读查询与拦截诊断、客户端数据源授权管理、近期拦截记录读取）；严格校验入参并绝不向渲染层回显密码明文。
- **阶段验证：** 编写 `tests/main/mcp/dbAiFieldAdvisor.test.ts`，运行 `pnpm typecheck` 与 `pnpm test`。

---

## M6：设置页 UI（「设置 → MCP 服务 → 数据库」）与端到端验收

- [x] **T6.1 拆分实现设置页数据库管理子组件**
  - 文件：[McpServiceSetting.vue](../internal-plugins/setting/src/views/McpServiceSetting/McpServiceSetting.vue) 及同目录子组件（如 `McpDatabaseTab.vue`、`DbSourceFormModal.vue`、`DbFieldReviewTable.vue`、`DbAiAdvisorModal.vue`、`DbClientGrantModal.vue` 等）
  - 内容：实现数据源切换、连接状态/待确认字段/结构漂移/密文不可用告警/最近拦截原因展示；支持连接与换密表单（含可选 PEM 自定义 CA 输入与本地回环测试 TLS 开关）、DDL 粘贴/`.sql` 导入、字段规则列表（批量采纳保留人工选择、仅看待确认、逐项调整）、AI 识别预览与供应商/模型显式选择弹窗、试运行查询及客户端授权确认视图。
- [x] **T6.2 落地界面安全交互防线**
  - 内容：密码框仅支持“重新录入/更换”状态展示，永不回显已存密码；修改共享字段规则前明确列出受影响客户端；开启客户端访问时展示可见表、原样字段与掩码字段清单供确认。
- [x] **T6.3 编写源码 Electron E2E 并完成全量验收**
  - 文件：`tests/e2e/mcp-database.spec.ts`（新建）
  - 内容：按 `AGENTS.md` 规范使用隔离临时数据目录与源码启动 Electron + 设置开发服务器，覆盖设置页完整配置流、脱敏试运行、无 DDL/无 AI 手工路径及真实 MCP 客户端端到端交互验证；确认全部回归通过。
- **阶段验证：** 依次执行 `pnpm typecheck`、`pnpm test`、`pnpm test:e2e`。
- **真库验收入口**。为 `mcp-database.spec.ts` 设置 `CAI_DB_E2E_MYSQL` 和 `CAI_DB_E2E_MSSQL`，值为隔离测试数据源 JSON，可用 `caFile` 指定测试 CA 文件。使用 T0.2 的列级账号和样例表。用例从设置页配置两种引擎，通过独立的 Bearer 客户端调用本机 MCP。AI 路径使用回环模拟供应商，核对确认前无请求以及确认后收到的元数据。MySQL 路径覆盖手工复核，并验证换密和撤权。
- **Windows 验收记录**。源码构建和类型检查通过，156 个测试文件的 1500 项单元和集成测试全部通过。Electron 全量 35 个用例中 32 个首轮通过，AI 应用页和字符串上下文用例经定向复验通过，1 个系统剪贴板用例按环境保护条件跳过。数据库用例在同一次全量运行中通过两种真实数据库、换密、规则复核、脱敏和 MCP 审批验证。两个临时数据库容器已移除。

---

## 附表 1：设计验收场景与测试落点映射

| 设计验收场景                                                                       | 负责里程碑 | 自动化测试 / 验收落点                                                                  |
| ---------------------------------------------------------------------------------- | ---------- | -------------------------------------------------------------------------------------- |
| MySQL 和 SQL Server 分别接入（含最小权限部分列账号与自定义 CA）                    | M0, M3, M6 | `T0.2` 隔离实测 + `dbEngineIntegration.test.ts` + `mcp-database.spec.ts`               |
| 数据源和权限隔离（`legacy-shared` 拒绝、`developer` 默认不可见、同错返回）         | M1, M4     | `mcpDatabaseTools.test.ts`                                                             |
| 审批前安检与受控弹窗（非法 SQL 不弹窗、禁用 `allowRawSecretOnce`、按库隔离免审）   | M4         | `mcpDatabaseTools.test.ts`                                                             |
| SQL 拦截与 AST 重建（条件注释、函数白名单、掩码列投影限制）                        | M2, M4     | `dbSqlGuard.test.ts` + `mcpDatabaseTools.test.ts`                                      |
| DDL 与 AI（DDL 不执行、显式选型与目标域名展示、`zod` 过滤、保留人工调整）          | M2, M5, M6 | `dbFieldClassifier.test.ts` + `dbAiFieldAdvisor.test.ts` + `mcp-database.spec.ts`      |
| 凭据字段与脱敏结果（防误杀、短值降级 `******`、`NULL`、`BIGINT`/`DECIMAL` 精度）   | M2, M4     | `dbFieldClassifier.test.ts` + `dbResultSanitizer.test.ts`                              |
| 密码生命周期与安全存储（非 `basic_text` 门控、分键设备库、密钥链损坏降级、换密）   | M1, M3, M6 | `dbCredentialAndStore.test.ts` + `dbQueryExecutor.test.ts` + `mcp-database.spec.ts`    |
| 无 DDL、无 AI 的配置（直连读元数据、手工确认掩码字段、真实客户端查询）             | M3, M6     | `mcp-database.spec.ts`                                                                 |
| 共享字段规则与结构漂移（多客户端共享、单方撤权、`DB_SCHEMA_STALE`）                | M1, M3, M4 | `dbQueryExecutor.test.ts` + `mcpDatabaseTools.test.ts`                                 |
| 在途撤权、断连与超时（丢弃旧结果、SQL Server Cancel / MySQL `KILL QUERY`、池恢复） | M3, M4     | `dbQueryExecutor.test.ts` + `dbEngineIntegration.test.ts` + `mcpDatabaseTools.test.ts` |
| 查询结果边界（`N + 1`、`truncated`、字节预算、重名列 `maskedColumnIndexes`）       | M2, M4     | `dbResultSanitizer.test.ts` + `mcpDatabaseTools.test.ts`                               |
| 敏感值贯穿宿主调用链（响应、审计、宿主 `console.error` 与审批预览零命中）          | M4, M6     | `mcpDatabaseTools.test.ts` + `mcp-database.spec.ts`                                    |

## 附表 2：关键工程防线与开发约束提醒

- **注释与代码规范：** 新增或实质修改的方法/函数必须按 `AGENTS.md` 规范在声明正上方编写多行 JSDoc（含 `@param`、`@returns`，主动抛错补 `@throws`），关键步骤前补充解释目的或边界的单行注释。
- **Preload 生效机制：** 修改 [preload.js](../resources/preload.js) 后不会触发 Vite 热重载，联调与 E2E 前必须重启应用或重新构建运行。
- **存储与安全红线：** 数据源元信息与加密凭据必须走设备库路由，严禁写入 `account` 库、配置导出或 Git Mirror；严禁在任何异常路径向客户端或明文日志透传原始 SQL、绑定参数、驱动报错或行数据。
- **E2E 约束：** 严禁为 E2E 打包应用（不执行 `electron-builder`、`pnpm build:unpack`），必须使用源码 Electron 配合 `ZTOOLS_SETTING_DEV_SERVER_URL=http://127.0.0.1:15177` 与隔离临时数据目录运行，截图前等待正文稳定特征。
