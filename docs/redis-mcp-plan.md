# CAI.Tools Redis MCP 首版开发任务拆解

关联文档：[首版技术设计](redis-mcp-design.md) · [数据库 MCP 开发任务拆解](database-mcp-plan.md) · [现有 MCP 架构](https://github.com/CAIxFish/CAI.Tools/blob/636dd758e445c46bdd9150e7ee4d85d8c38d1284/docs/desktop-mcp-hub-design.md)

## 总体推进顺序与并行策略

1. **先用三拓扑隔离实测冻结边界（M0）：** 先锁定纯 JS `ioredis` 版本及 Standalone / Sentinel / Cluster 三拓扑的行为矩阵（ACL、TLS 自定义 CA、跨分片 `SCAN`、二进制安全读取），避免在拓扑细节与游标语义上返工。
2. **核心层拆分并行（M1 / M2 → M3 / M4）：**
   - `M1`（共享契约、设备存储路由、双凭据加密仓储、数据源仓储）与 `M2`（强禁凭据前缀与字段分类、Key 白名单审查、签名游标校验、多数据结构脱敏与最终字节预算裁切）互不强依赖 Redis 驱动，可并行推进并用纯单测验证。
   - `M1 + M2` 就绪后，并行推进 `M3`（Standalone / Sentinel / Cluster 连接适配器、受控样例探针、并发与三源取消执行器）与 `M4`（MCP 宿主四阶段接入与 `cai_redis_*` 三个内置工具）。
3. **上层服务与界面联调（M5 → M6）：** 完成 AI 辅助字段识别服务与内置设置插件 IPC 通道后，落地设置页子组件与源码 Electron E2E，并按设计稿 12 项验收标准全量核验。

```mermaid
flowchart LR
  M0["M0: 依赖选型与三拓扑矩阵冻结"] --> M1["M1: 契约、设备路由与加密凭据"]
  M0 --> M2["M2: Key 审查、游标校验与多类型脱敏"]
  M1 --> M3["M3: 三拓扑适配器、探针与三源取消"]
  M2 --> M3
  M1 --> M4["M4: 宿主四阶段接入与内置工具"]
  M2 --> M4
  M3 --> M4
  M1 --> M5["M5: AI 字段识别与内置 IPC"]
  M2 --> M5
  M3 --> M5
  M4 --> M6["M6: 设置页 UI 与全链路验收"]
  M5 --> M6
```

---

## M0：依赖选型与三拓扑支持矩阵冻结

- [ ] **T0.1 引入纯 JS Redis 依赖并校验构建包体**
  - 文件：[package.json](../package.json)
  - 内容：引入 `ioredis`；验证 `electron-vite` 构建无原生编译或外部系统库依赖；核实主进程产物体积增量及 Electron 运行时兼容性。
- [ ] **T0.2 搭建三拓扑隔离实测脚本并冻结行为基线**
  - 文件：`scripts/verify-redis-mcp-matrix.mjs`（新建）
  - 内容：面向隔离实例实测 Standalone（含逻辑库 `db`）、Sentinel（独立哨兵与主节点连接及主从切换）与 Cluster（多主分片），冻结 6 项基线场景与拒绝变体：
    1. Redis 6+ ACL 只读账号（`~allowed:* +@read -@write -@dangerous`）正常读取与越权触发 `NOPERM`
    2. 远程连接自定义 PEM CA TLS 与错误证书身份拒绝
    3. `String` / `Hash` / `List` / `Set` / `ZSet` 分页读取与 `Stream` 仅返回 `XLEN` 元信息
    4. Cluster 全主分片跨槽位顺序 `SCAN` 翻页（不漏不重）
    5. `getBuffer` 二进制载荷识别与 `STRLEN > 64 KiB` 超限截断保护
    6. 禁止命令（`KEYS`、`EVAL`、写入、`SELECT`）及未授权前缀拦截
- **阶段验证：** `pnpm build` 通过，沉淀三拓扑支持版本与行为基线记录。

---

## M1：共享契约、本地存储路由与系统加密凭据层

- [ ] **T1.1 定义 Redis MCP 共享契约、错误码与限额常量**
  - 文件：`src/shared/mcp/mcpRedisTypes.ts`、`src/shared/mcp/mcpRedisAiTypes.ts`（新建）
  - 内容：定义拓扑模式（`standalone` / `sentinel` / `cluster`）、节点与 TLS/自定义 CA 配置、授权前缀规则（`prefix`、`description`、`unlistedFieldPolicy`、`reviewStatus`、`fields`）、7 个稳定错误码（`REDIS_SOURCE_UNAVAILABLE`、`REDIS_PREFIX_UNCONFIRMED`、`REDIS_KEY_REJECTED`、`REDIS_QUERY_TIMEOUT`、`REDIS_CONCURRENCY_LIMITED`、`REDIS_PERMISSION_DENIED`、`REDIS_EXECUTION_FAILED`）及默认限额常量（操作超时 `5_000 ms`、单源并发 `2`、`SCAN` 单次最多 `50` 且最多 `5` 轮、集合分页上限 `50`、`String` 读取上限 `64 KiB`）；对外及渲染层 DTO 严禁包含任何明文或密文密码字段。
- [ ] **T1.2 注册设备本地存储键与防同步路由**
  - 文件：[storageKeys.ts](../src/shared/storageKeys.ts)、[storageRouting.ts](../src/main/core/storage/storageRouting.ts)
  - 内容：新增 `mcpRedisSources`（`mcp-redis-sources`）、`mcpRedisCredentials`（`mcp-redis-credentials`）与 `mcpRedisRecentBlocks`（`mcp-redis-recent-blocks`），全部显式注册进 `DEVICE_EXACT_KEYS`，确保仅驻留设备本地 LMDB，不进入 `account` 库、配置导出或 Git Mirror。
- [ ] **T1.3 实现系统加密凭据存储（支持主密码与 Sentinel 密码）**
  - 文件：`src/main/core/mcp/redis/redisCredentialStore.ts`（新建）
  - 内容：复用 `safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')` 强约束，不满足时拒绝保存密码；支持单源独立持久化与按需轮换主连接密码及可选 Sentinel 哨兵密码；单源密文损坏或密钥链重置时仅标记该数据源“凭据不可用”，不阻塞宿主及其他数据源启动。
- [ ] **T1.4 实现 Redis 数据源与前缀规则仓储**
  - 文件：`src/main/core/mcp/redis/redisSourceStore.ts`（新建）
  - 内容：实现数据源 CRUD、`ruleVersion` 递增、客户端授权管理、访问作用域代数（`getAccessRevision`）、近期受控拦截记录（环形上限 100 条），以及停用/删除/撤权/规则收紧/换密变更事件派发。
- **阶段验证：** 编写 `tests/main/mcp/redisCredentialAndStore.test.ts`（覆盖 `basic_text` 拒绝、双密码分字段加密与换密、单源损坏降级、访问代数与变更事件），运行 `pnpm typecheck:node` 与 `pnpm test tests/main/mcp/redisCredentialAndStore.test.ts`。

---

## M2：Key 审查、游标校验与多数据结构脱敏层（纯逻辑层）

- [ ] **T2.1 实现强禁凭据前缀与字段分类器**
  - 文件：`src/main/core/mcp/redis/redisKeyClassifier.ts`（新建）
  - 内容：基于分隔符（`:` / `/` / `.` / `-` / `_`）切分词段，强制识别 `session`、`sess`、`sid`、`token`、`jwt`、`auth`、`oauth`、`refresh`、`secret`、`apikey`、`private_key`、`passwd`、`password`、`pwd`、`credential`、`cookie`、`captcha`、`otp`、`totp`、`verify_code`、`sms_code`、`csrf` 等强禁凭据前缀与字段；结合保守统计词白名单（`token_count`、`token_usage`、`token_stats`、`session_count`、`auth_metrics`、`login_fail_count`）避免误杀，并标记不可覆盖的 `mandatoryCredential`。
- [ ] **T2.2 实现 Key 命名空间白名单、子模式与签名游标审查器**
  - 文件：`src/main/core/mcp/redis/redisKeyGuard.ts`（新建）
  - 内容：
    - 校验 `prefix` 合法性（禁止 `*`/`?`/`[`、控制字符、空串，长度 ≥ 2）并匹配已启用且已确认的授权前缀；
    - 校验 `subPattern`（受限字符集与最多 2 个 `*` 通配符）并严禁脱离前缀边界；
    - 校验 `cai_redis_get_value` 目标 `key` 精确归属已确认授权前缀且不含通配符或强禁凭据词段；
    - 实现与 `datasourceId + prefix + ruleVersion` 绑定的 HMAC/摘要签名不透明游标编解码（同时兼容 Standalone/Sentinel 单游标与 Cluster `(shardIndex, nodeCursor)` 复合游标），防篡改及防跨源复用；
    - 统一导出可安全收口的 `RedisGuardError`（仅携带稳定错误码与固定中文说明）。
- [ ] **T2.3 实现多数据结构脱敏、二进制检测与响应预算裁切器**
  - 文件：`src/main/core/mcp/redis/redisResultSanitizer.ts`（新建）
  - 内容：
    - 实现原始 `Buffer` 二进制载荷检测（Gzip / Java 序列化 / Zstd / 高占比不可打印控制字节 / 非法 UTF-8），命中统一返回 `[BINARY_OMITTED]`；
    - 实现合法 JSON 深度受限解析（最大 8 层）与规范点路径（含 `items[].field` 数组通配）规则脱敏；复用 `applyPartialMask` 与 `redactSecretsInText` 执行部分掩码、短值自动降级 `******` 及自由文本值级凭据兜底；
    - 支持 `unlistedFieldPolicy`（`deny` / `mask_full` / `allow`）及 `Hash` 显式 `fields` 前置剔除禁查字段；
    - 按**最终 MCP 响应序列化后的 UTF-8 总字节数**整项裁切 `SCAN` Key 列表与 `Hash`/`List`/`Set`/`ZSet` 条目数组，精确计算 `truncated` 与合并 `redacted` 状态。
- **阶段验证：** 编写 `tests/main/mcp/redisGuardAndSanitizer.test.ts`（覆盖强禁凭据拦截与统计词防误杀、子模式越界、Cluster 游标篡改拒收、二进制载荷、JSON 嵌套脱敏与 UTF-8 整项裁切），运行 `pnpm test tests/main/mcp/redisGuardAndSanitizer.test.ts`。

---

## M3：三拓扑连接适配器、只读探针与执行器

- [ ] **T3.1 实现三拓扑 `ioredis` 连接适配器**
  - 文件：`src/main/core/mcp/redis/redisClientAdapter.ts`（新建）
  - 内容：统一封装 Standalone、Sentinel（含 `sentinelUsername` / `sentinelPassword` / `enableTLSForSentinelMode`）与 Cluster（`scaleReads` 偏好、自定义 CA `redisOptions.tls`）的连接创建、健康探测与强制销毁；非回环节点禁止关闭 TLS；区分网络不可达、TLS 证书错误、认证失败、哨兵/集群拓扑异常与 ACL `NOPERM`。
- [ ] **T3.2 实现受控样例结构探测与本地样例解析合并器**
  - 文件：`src/main/core/mcp/redis/redisSchemaProbe.ts`（新建）
  - 内容：在线探测仅对已添加前缀执行低限额 `SCAN` 采样并提取 Hash 字段名、JSON 嵌套点路径与推断类型家族（绝不向调用方返回原始 Key 后缀或字段原值）；支持本地粘贴脱敏样例 JSON/字段清单解析；规则合并时保留未变字段的人工确认规则，新增字段保持 `pending` 并剔除/锁定 `mandatoryCredential`。
- [ ] **T3.3 实现执行器、并发控制、三源取消与安全换密**
  - 文件：`src/main/core/mcp/redis/redisQueryExecutor.ts`（新建）
  - 内容：
    - 强制单源并发上限（默认 2）与操作超时（默认 `5,000 ms`）；
    - 编排 Standalone/Sentinel `SCAN` 与 Cluster 跨主分片顺序 `SCAN`（每轮迭代合并最多 5 轮、单次最多 50 条并自动过滤强禁 Key）；
    - 执行 `String`（先 `STRLEN` 再 `getBuffer`）、`Hash`（过滤禁查字段后 `HMGET` 或 `HSCAN`）、`List`、`Set`、`ZSet` 分页及 `Stream` 仅 `XLEN` 元信息读取；
    - 同时监听超时、HTTP `AbortSignal` 与在途撤权/停用/规则收紧三类取消源，立即拒绝并销毁重建受阻连接；
    - 实现主密码与 Sentinel 密码独立换密：先建测试连接验证，成功后原子替换密文并关闭旧连接，失败保留原配置与旧连接；
    - 兜底捕获全部驱动异常并映射为 7 个稳定错误码，严禁任何连接串、Key 或值泄露。
- **阶段验证：** 编写 `tests/main/mcp/redisQueryExecutor.test.ts`（Mock 驱动验证三拓扑派发、Cluster 跨分片游标、三源取消与连接销毁、并发限额、换密回滚与 `NOPERM` 映射）及可选隔离实测 `tests/main/mcp/redisEngineIntegration.test.ts`。

---

## M4：宿主四阶段接入与三个内置 Redis MCP 工具

- [ ] **T4.1 升级宿主异常边界并注册三个内置 Redis 工具**
  - 文件：`src/main/core/mcp/builtinTools/redisTools.ts`（新建）、[builtinTools/index.ts](../src/main/core/mcp/builtinTools/index.ts)、[mcpHttpServer.ts](../src/main/core/mcp/mcpHttpServer.ts)、[mcpApprovalCoordinator.ts](../src/main/core/mcp/mcpApprovalCoordinator.ts)、[mcpServer.ts](../src/main/core/mcpServer.ts)
  - 内容：
    - 注册 `cai_redis_list_sources`、`cai_redis_scan_keys`、`cai_redis_get_value`，均设为 `R2`、`defaultDisabled: true`、`disallowLegacyShared: true`、`disallowRawSecretOnce: true` 及只读 `annotations`；
    - 阶段一预检即完成数据源授权、前缀白名单、强禁拦截与游标签名校验，违规不弹审批窗；`prepared.summary` 仅包含数据源显示名、操作类型与命中授权前缀名；
    - `sessionScope` 绑定 `datasourceId + ruleVersion + accessRevision`，保证按数据源隔离 15 分钟免审且改规则/撤权立即失效；
    - 在 `mcpHttpServer.ts` 将受控工具异常收口泛化（同时覆盖 `DbSqlGuardError` 与 `RedisGuardError`）；在 `mcpApprovalCoordinator.ts` 为三个工具补充中文人类可读摘要；在 `mcpServer.ts` 接入 `onStopProtectedTools` 与 `onClientRevoked` 联动关闭连接并撤权。
- **阶段验证：** 编写 `tests/main/mcp/mcpRedisTools.test.ts`（覆盖四阶段全流程、审批前拦截不弹窗、`legacy-shared` 拒绝、按源隔离免审、禁用 `allowRawSecretOnce`、在途撤权丢弃结果、完整 Key 与敏感原值零泄露），回归运行 `pnpm test tests/main/mcp/*.test.ts`。

---

## M5：AI 辅助字段识别与设置插件内部 IPC

- [ ] **T5.1 实现 Redis AI 辅助字段识别服务**
  - 文件：`src/main/core/mcp/redis/redisAiFieldAdvisor.ts`（新建）
  - 内容：复用 [aiProviderService.ts](../src/main/core/aiProviderService.ts) 列出可用供应商/模型及目标 API 域名；按用户选定供应商与模型生成两步预览并仅发送前缀名、业务说明、字段路径与推断类型（绝不含真实 Key 后缀、值或连接配置）；使用 `zod` 严格校验结构化输出，过滤幻觉字段与试图放开 `mandatoryCredential` 的建议。
- [ ] **T5.2 实现设置页聚合服务并注册内置 IPC 通道**
  - 文件：`src/main/core/mcp/redis/redisSettingsService.ts`（新建）、[internal.ts](../src/main/api/plugin/internal.ts)、[preload.js](../resources/preload.js) 及 `internal-plugins/setting` 类型声明文件
  - 内容：仅向授权内置设置插件开放 `internal:mcp-redis-*` 通道（数据源 CRUD、连接测试与双密码换密、前缀规则保存与受影响客户端查询、受控样例探测、本地样例 JSON 解析、AI 两步预览与识别、试运行 `SCAN`/读值诊断、客户端授权管理、近期拦截记录读取）；严格 `zod` 入参校验，绝不回显密码。
- **阶段验证：** 编写 `tests/main/mcp/redisAiFieldAdvisor.test.ts`，运行 `pnpm typecheck` 与 `pnpm test`。

---

## M6：设置页 UI（「设置 → MCP 服务 → Redis」）与端到端验收

- [ ] **T6.1 拆分实现设置页 Redis 管理子组件**
  - 文件：[McpServiceSetting.vue](../internal-plugins/setting/src/views/McpServiceSetting/McpServiceSetting.vue) 及同目录新增子组件（`McpRedisTab.vue`、`RedisSourceFormModal.vue`、`RedisPrefixRuleEditor.vue`、`RedisFieldReviewTable.vue`、`RedisAiAdvisorModal.vue`、`RedisClientGrantModal.vue`）
  - 内容：实现数据源切换、拓扑标识、连接状态/待确认规则/密文不可用告警/近期拦截原因展示；支持 Standalone/Sentinel/Cluster 连接与双密码换密表单（含 PEM 自定义 CA 与回环 TLS 开关）；支持前缀管理、受控样例探测、本地样例导入、字段脱敏规则编辑（批量采纳保留人工选择）、AI 识别两步预览确认弹窗、试运行验证及客户端授权视图。
- [ ] **T6.2 落地界面安全交互防线**
  - 内容：主密码与 Sentinel 密码框仅展示“已保存/未设置/已损坏”状态并支持单独更换，永不回显；修改共享前缀或字段规则前明确列出受影响客户端；开启客户端访问时列出可见前缀与各前缀的放行/掩码规则摘要供确认。
- [ ] **T6.3 编写源码 Electron E2E 并完成全量验收**
  - 文件：`tests/e2e/mcp-redis.spec.ts`（新建）
  - 内容：按 `AGENTS.md` 规范使用隔离临时数据目录与源码启动 Electron + 设置开发服务器（`ZTOOLS_SETTING_DEV_SERVER_URL=http://127.0.0.1:15177`），覆盖三拓扑配置流、AI 预览确认前零请求、脱敏试运行、换密、撤权及真实 MCP 客户端交互与审批验收；确认全量回归通过。
- **阶段验证：** 依次执行 `pnpm typecheck`、`pnpm test`、`pnpm test:e2e`。

---

## 附表 1：设计验收场景与测试落点映射

| 设计验收场景                                                          | 负责里程碑 | 自动化测试 / 验收落点                                                                     |
| --------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------- |
| Standalone / Sentinel / Cluster 接入与自定义 CA TLS                   | M0, M3, M6 | `T0.2` 隔离实测 + `redisEngineIntegration.test.ts` + `mcp-redis.spec.ts`                  |
| ACL 最小权限与 `NOPERM` 安全收敛                                      | M0, M3, M4 | `T0.2` + `redisQueryExecutor.test.ts` + `mcpRedisTools.test.ts`                           |
| 数据源与客户端隔离（`legacy-shared` 拒绝、按源隔离免审）              | M1, M4     | `mcpRedisTools.test.ts`                                                                   |
| 审批前安检与受控弹窗（违规不弹窗、仅展前缀、禁 `allowRawSecretOnce`） | M4         | `mcpRedisTools.test.ts`                                                                   |
| 强禁凭据前缀与统计词防误杀                                            | M2, M4     | `redisGuardAndSanitizer.test.ts` + `mcpRedisTools.test.ts`                                |
| Hash / JSON 字段脱敏、`unlistedFieldPolicy` 与值级兜底                | M2, M4     | `redisGuardAndSanitizer.test.ts` + `mcpRedisTools.test.ts`                                |
| 样例探测与 AI 辅助识别（无原值、两步预览、`zod` 过滤、保留人工调整）  | M3, M5, M6 | `redisAiFieldAdvisor.test.ts` + `mcp-redis.spec.ts`                                       |
| 多数据类型分页与 `Stream` 仅元信息                                    | M0, M3, M4 | `redisQueryExecutor.test.ts` + `redisEngineIntegration.test.ts` + `mcpRedisTools.test.ts` |
| 二进制 `[BINARY_OMITTED]`、大 String 保护与最终 UTF-8 字节预算        | M2, M3, M4 | `redisGuardAndSanitizer.test.ts` + `mcpRedisTools.test.ts`                                |
| 凭据生命周期与双密码加密（非 `basic_text`、损坏降级、换密回滚）       | M1, M3, M6 | `redisCredentialAndStore.test.ts` + `redisQueryExecutor.test.ts` + `mcp-redis.spec.ts`    |
| 在途撤权、超时与断连取消及连接销毁重建                                | M3, M4     | `redisQueryExecutor.test.ts` + `mcpRedisTools.test.ts`                                    |
| 全链路完整 Key 与敏感原值零泄露                                       | M4, M6     | `mcpRedisTools.test.ts` + `mcp-redis.spec.ts`                                             |

## 附表 2：关键工程防线与开发约束提醒

- **注释与代码规范：** 新增或实质修改的方法/函数必须按 `AGENTS.md` 规范在声明正上方编写多行 JSDoc（含 `@param`、`@returns`，主动抛错补 `@throws`），关键步骤前补充解释目的或边界的单行注释。
- **Preload 生效机制：** 修改 [preload.js](../resources/preload.js) 后不会触发 Vite 热重载，联调与 E2E 前必须重启应用或重新构建运行。
- **存储与安全红线：** 数据源元信息与加密凭据必须走设备库路由，严禁写入 `account` 库、配置导出或 Git Mirror；严禁在任何异常路径向客户端、AI 模型、审批预览或明文日志透传原始连接串、完整业务 Key、驱动报错或键值原文。
- **E2E 约束：** 严禁为 E2E 打包应用（不执行 `electron-builder`、`pnpm build:unpack`），必须使用源码 Electron 配合 `ZTOOLS_SETTING_DEV_SERVER_URL=http://127.0.0.1:15177` 与隔离临时数据目录运行，截图前等待正文稳定特征。
