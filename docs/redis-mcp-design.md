# CAI.Tools Redis MCP 首版设计

状态为技术方案已收口，待实现与验收。开发任务拆解见 [redis-mcp-plan.md](redis-mcp-plan.md)。

关联基线：[桌面 MCP 枢纽架构](https://github.com/CAIxFish/CAI.Tools/blob/636dd758e445c46bdd9150e7ee4d85d8c38d1284/docs/desktop-mcp-hub-design.md) · [数据库 MCP 首版设计](database-mcp-design.md)

## 已确认的核心决策

| 决策               | 首版方案                                                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 部署拓扑           | 首版同时覆盖 **Standalone（单机 + 逻辑库 DB 0–15）**、**Sentinel（哨兵高可用 + 逻辑库）**、**Cluster（分片集群，固定 DB 0）**。                                                  |
| 账号与凭据         | 支持 Redis 6+ ACL 只读账号（`username + password`）及传统 `AUTH` 密码；Sentinel 支持独立哨兵节点凭据。密码经系统加密能力持久化在本机设备库，拒绝明文降级存储。                   |
| 安全命令边界       | 绝不暴露自由命令接口（无 `raw_command`）；永久禁止 `KEYS *`、写入命令、Lua 脚本（`EVAL`/`EVALSHA`/`FCALL`）、`MONITOR`/`DEBUG`/`CONFIG`/`CLIENT`/`DUMP`/`SELECT`；读取强制分页。 |
| 授权与脱敏粒度     | **默认零放行**。必须显式配置 Key 前缀白名单 + 内置高危凭据前缀强禁规则 + 按前缀配置 Hash/JSON 字段级脱敏规则（支持 AI 辅助识别），未登记字段默认禁用或受控兜底。                 |
| 数据类型范围       | `String`、`Hash`、`List`、`Set`、`ZSet` 均支持受控分页只读；`Stream` 首版仅返回长度与基础元信息（不读取消息体）；二进制/序列化载荷统一返回 `[BINARY_OMITTED]`。                  |
| 权限隔离与审批时机 | 禁用旧版共享密钥；工具对未显式授权客户端默认不可用；15 分钟会话免审按数据源隔离；禁用 `allowRawSecretOnce`。先过前缀白名单与强禁安检，合规后再弹受控表级/前缀级摘要审批窗。      |

## 使用流程

入口为「设置 → MCP 服务 → Redis」（与「数据库」同属 MCP 受保护数据域入口）。设置页可切换数据源，查看拓扑模式、连接状态、已授权客户端、待确认前缀/字段规则和最近拦截原因。

1. **添加数据源。** 选择 `Standalone`、`Sentinel` 或 `Cluster`，填写名称、节点地址（`host:port` 或节点列表）、Sentinel 主节点名（`masterName`）、逻辑库（Standalone/Sentinel 支持 `0–15`，Cluster 固定 `0`）及只读账号密码（Sentinel 可选填独立的哨兵用户名与密码），支持选填自定义 CA 证书（PEM，适配企业内网私有 CA）。远程连接默认强制开启 TLS 并校验服务器证书与主机名，仅节点全部为 `127.0.0.1` / `localhost` / `::1` 的本地隔离测试实例允许显式关闭 TLS（Sentinel 模式若任一哨兵节点或解析出的主节点为非回环地址则强制要求 TLS）。连接测试需区分网络不可达、证书校验失败、账号认证失败、哨兵/集群拓扑不可达及 ACL 只读权限不足。
2. **配置授权前缀与字段规则。** 默认不放行任何 Key，用户显式添加允许访问的文字前缀（如 `order:cache:`、`feature:flag:`，最小长度 ≥ 2，禁止通配符 `*`/`?`/`[` 与控制字符）并填写业务说明。可在前缀下配置「Hash / JSON 字段脱敏规则」与未登记字段默认策略（`unlistedFieldPolicy`：默认 `deny`，低敏业务前缀可手动设为 `mask_full` 或 `allow`）：
   - **在线探测样例结构：** 可选对当前已添加前缀执行一次受控探测（仅 `SCAN` 采样少量 Key 抽取 Hash 字段名、JSON 嵌套点路径与推断类型家族），探测过程绝不将原始 Key 后缀或字段值持久化或回显给 AI/MCP。
   - **本地样例导入：** 也可粘贴脱敏样例 JSON 或字段清单（仅在本地解析结构，不触发 Redis 执行），辅助快速生成待复核字段清单。
3. **生成并复核字段建议。** 可手动配置，或点「AI 识别字段」打开预览弹窗：在弹窗中**显式选择已配置的 AI 供应商与模型**（对接 [AI 供应商服务](../src/main/core/aiProviderService.ts)），同时清晰展示将发送的前缀名称、业务说明、字段路径、推断类型及目标 API 域名，确认后发起请求。真实 Key 业务后缀、字段原值、连接地址和凭据保留在本机。模型返回结果必须经 `zod` 结构化校验，自动过滤不在当前前缀字段范围内的幻觉字段，以及任何试图放开强禁凭据字段的建议。列表显示建议、理由和样例掩码效果，支持批量采纳、仅看待确认、逐项修改；批量采纳保留人工已调整的选择。
4. **保存、试运行与客户端授权。** 在设置页使用授权前缀或精确 Key 验证一条受控 `SCAN` 或读取操作，查看命中前缀、脱敏字段以及拦截原因。待确认的前缀与字段对外保持禁用，已确认规则可先试用。开启 MCP 访问时，授权页列出该客户端将可见的前缀清单、各前缀的字段放行与掩码规则，供用户确认。

**规则变更与版本协同：**

- 每个数据源维护独立的 `ruleVersion`。新增/修改授权前缀、调整 `unlistedFieldPolicy` 或字段脱敏规则前，设置页提示受影响的已授权客户端；保存后递增 `ruleVersion`，使在途旧审批快照立即失效并触发运行时复核。
- 当新增字段通过探测或样例导入进入规则列表时，默认保持 `pending`（不可被 MCP 发现或返回），保留已有未变化字段的人工确认规则。

## 三拓扑连接、权限模型与凭据安全

### 数据源与客户端权限隔离

- 每个 Redis 数据源拥有独立的 ID、拓扑模式（`standalone` / `sentinel` / `sentinel` 节点列表或 `cluster` 种子节点）、连接配置、加密凭据、授权前缀与字段规则清单、客户端授权清单、规则版本号及最近拦截摘要。Agent 只能发现已对当前客户端显式授权且处于启用状态的数据源和已确认前缀。操作必须携带 `datasourceId`，失败时不跨源切换。
- **客户端与策略边界（对齐 [MCP 策略引擎](../src/main/core/mcp/mcpPolicyEngine.ts)）：**
  - **禁止旧版共享密钥：** `legacy-shared` 虚拟客户端严禁发现或调用任何 Redis MCP 工具。
  - **默认不自动暴露：** 三个 Redis 工具注册为受控只读能力（`R2`、`defaultDisabled: true`），不随 `observer`、`developer` 或 `custom` 预设自动放行；客户端必须同时满足“全局客户端允许该工具”且“在 Redis 授权页被显式授予目标数据源访问权”才能发现和调用。
  - **会话免审按数据源隔离：** 交互审批的“15 分钟内允许”沿用 `prepared.sessionScope` 机制按 `clientId + toolName + datasourceId` 作用域隔离缓存（参见 [MCP HTTP 服务端](../src/main/core/mcp/mcpHttpServer.ts)），严禁跨数据源复用。
  - **禁用单次原文放行：** 设置 `disallowRawSecretOnce: true`，确保任何审批操作都无法绕过字段脱敏或强禁前缀规则。

### 三拓扑连接与集群约束

| 拓扑模式   | 地址与库绑定                                             | 连接安全与读取策略                                                                                                                               | 游标与取消处理                                                                                                                                                                       |
| ---------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Standalone | 单一 `host:port`，绑定配置 `db`（`0–15`），禁止 `SELECT` | 远程强制 TLS + 证书主机名校验；支持自定义 PEM CA；连接初始化禁用自由切库                                                                         | 原生单节点 `SCAN` 游标（绑定前缀哈希校验）；超时/撤权时中止等待并视状态销毁复用连接                                                                                                  |
| Sentinel   | 哨兵节点列表 + `masterName` + 绑定 `db`（`0–15`）        | 支持主节点凭据与可选独立 `sentinelUsername` / `sentinelPassword`；支持 `enableTLSForSentinelMode` + 自定义 CA；任一节点非回环即禁止关 TLS        | 由 `ioredis` 哨兵解析当前 `master`；发生主从切换或认证变更时安全失效旧游标并返回 `REDIS_QUERY_TIMEOUT` 或执行失败                                                                    |
| Cluster    | 种子节点列表，固定 `db = 0`                              | 支持集群 TLS（`scaleReads`: 默认 `master`，可选 `slave` 只读分片并自动发送 `READONLY`）；支持自定义 CA 透传至全部槽位节点与 `natMap`（按需预留） | `cai_redis_scan_keys` 使用**签名不透明复合游标**（记录 `shardIndex`、`nodeCursor` 与 `datasourceId/prefix/ruleVersion` 摘要），跨分片依次 `SCAN` 并在单次调用内限制总轮次与 Key 上限 |

### 本机凭据加密与存储路由

- **系统加密强约束：** 主节点密码及可选 Sentinel 哨兵密码仅由主进程在内存中使用，持久化前复用项目既有安全判定条件：`safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')`。系统加密不可用或 Linux 退化为 `basic_text` 明文后端时拒绝保存密码并给出明确提示。
- **物理分键与路由注册：** 数据源元信息/前缀字段规则/客户端授权（`mcpRedisSources`）、加密凭据（`mcpRedisCredentials`，按源分别存储 `primaryCipherBase64` 与可选 `sentinelCipherBase64`）与近期拦截摘要（`mcpRedisRecentBlocks`）全部显式注册到 [存储键定义](../src/shared/storageKeys.ts) 与 [存储路由](../src/main/core/storage/storageRouting.ts) 的 `DEVICE_EXACT_KEYS`（仅驻留设备本地 LMDB，严禁进入 `account` 库、配置导出或 Git Mirror）。设置页仅接收“已保存/未设置/已损坏”状态，密码永不回显，也不出现在工具响应、AI 请求或明文日志中。
- **密文损坏/密钥链重置降级：** 重启后若解密失败，仅将该数据源标记为“凭据不可用，需重新录入”并拒绝执行，不影响宿主及其他数据源启动。
- **换密与撤权生命周期：** 更换主密码或 Sentinel 密码先用新凭据建连验证（含 ACL 探测），成功后原子覆盖密文并关闭旧客户端实例；失败则保留原配置与旧连接并提示原因。停用数据源或撤销客户端授权后，立即触发作用域代数递增与变更事件，使会话免审失效并在途调用中止。

## 四阶段调用链路、Key 审查与结果脱敏

宿主鉴权后复用现有 [MCP 工具注册表](../src/main/core/mcp/mcpToolRegistry.ts) 的 `prepare` / `validate` / `execute` 机制与 [MCP HTTP 服务端](../src/main/core/mcp/mcpHttpServer.ts) 四阶段受控调用管道，确保“先安检后弹窗、异常不漏审、原文不出链”。

### 四阶段调用链路

1. **阶段一：审批前安检（不触发桌面弹窗）**
   - 客户端鉴权（拒绝 `legacy-shared`）→ 熔断与限流校验 → 校验 `datasourceId` 存在、已启用且当前客户端获准访问（未授权与不存在统一返回 `REDIS_SOURCE_UNAVAILABLE`）→ 校验 `prefix` / `key`、游标签名与分页参数合法性，核验命中已确认授权前缀且不命中强禁凭据前缀（不合规直接返回 `REDIS_KEY_REJECTED` 或 `REDIS_PREFIX_UNCONFIRMED` 并入审计，**不弹审批窗**）。
   - 生成**Redis 专用安全摘要**（写入 `prepared.summary`，同时服务审批预览与审计 `argSummary`）：仅包含 `datasource` 显示名、操作类型（`list_sources` / `scan_keys` / `get_value`）及命中的**授权前缀名**（例如 `order:cache:`），绝不展示含用户 ID/订单号/令牌片段的完整 `key`、`subPattern` 详情或返回值。
2. **阶段二：交互审批（按策略触发，对齐 [审批协调器](../src/main/core/mcp/mcpApprovalCoordinator.ts)）**
   - 审批弹窗仅展示受控摘要：`客户端名称`、`操作类型`、`数据源显示名`、`命中的授权前缀`。绝不展示完整 Key、值内容或驱动异常堆栈。
   - 禁用 `allowRawSecretOnce`；“15 分钟内允许”仅针对当前 `clientId + toolName + datasourceId` 生效。
3. **阶段三：执行前复核与受控执行**
   - 审批通过后进入执行阶段前，复核客户端是否被撤权、数据源是否仍启用及 `ruleVersion` / 访问代数是否变化。
   - 仅执行预检放行的只读命令族；并发占满时按单数据源上限直接拒绝（`REDIS_CONCURRENCY_LIMITED`）。
   - 同时监听三类取消源：**查询超时定时器**、**HTTP 请求 `AbortSignal` 断连**、**在途撤权/停用/规则收紧事件**。
4. **阶段四：交付前复核、脱敏与出站协同**
   - 执行数据类型对应的结构脱敏（Hash/JSON 字段规则 + 值级凭据兜底脱敏 + 二进制检测 `[BINARY_OMITTED]`）→ 按**最终 MCP 响应序列化后的 UTF-8 总字节数**（对齐 `maxTextResponseBytes`，默认 `32 KiB`）整项裁切数组/成员并计算 `truncated` 与合并 `redacted` → **交付前最后一次复核客户端授权、数据源状态与规则版本号**（任一变更立即丢弃结果并返回错误）→ 写入含实际交付条目数与脱敏状态的审计记录。

### Key 命名空间审查与强禁凭据前缀

- **合法性审查：**
  - 拒绝空字符串、超长 Key（> 512 字节）、含 `\r` / `\n` / `\0` 控制字符的 `prefix`、`subPattern` 或 `key`。
  - `cai_redis_scan_keys` 的 `prefix` 必须等于某个已启用且已确认（`reviewStatus === 'confirmed'`）的授权前缀，或为其严格子前缀（`prefix.startsWith(allowedPrefix)`）。`subPattern` 若提供，仅允许字母、数字、`:`、`_`、`-`、`.`、`/` 与最多 2 个 `*`，严禁出现 `?`、`[...]` 字符类或绕过前缀的写法。
  - `cai_redis_get_value` 的 `key` 必须严格匹配某个已启用且已确认的授权前缀，且严禁在参数中传入通配符。
- **内置强禁凭据前缀规则（不可覆盖）与防误杀：**
  - 对命中的 Key 按常见分隔符（`:`、`/`、`.`、`-`、`_`）切分词段，识别 `session`、`sess`、`sid`、`token`、`jwt`、`auth`、`oauth`、`refresh`、`secret`、`apikey`、`api_key`、`private_key`、`passwd`、`password`、`pwd`、`credential`、`cookie`、`captcha`、`otp`、`totp`、`verify_code`、`sms_code`、`csrf` 等高危凭据词段。
  - **保守防误杀：** 仅对明确的统计/指标/只读非凭据复合词放行（如 `token_count`、`token_usage`、`token_stats`、`session_count`、`auth_metrics`、`login_fail_count`）；凡未命中明确安全统计词的高危词段一律按强禁处理。
  - `cai_redis_scan_keys` 扫描阶段若个别 Key 命中强禁规则，在服务端静默剔除不计入返回；`cai_redis_get_value` 若目标 Key 直接命中强禁规则，则在阶段一立即以 `REDIS_KEY_REJECTED` 拒绝。

### 多数据结构受控读取、脱敏与预算控制

| 数据类型 | 执行命令组合                                                    | 分页与大小上限                                                        | 脱敏与输出行为                                                                                                                                                            |
| -------- | --------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `String` | `TTL` + `STRLEN` → 校验大小后 `GET`（以原始 `Buffer` 接收）     | `STRLEN > 64 KiB` 时不拉全量正文（仅返回元信息与 `truncated: true`）  | 检测非 UTF-8/Gzip/Java 序列化/Protobuf 二进制载荷并返回 `[BINARY_OMITTED]`；合法 JSON 按点路径规则脱敏，纯文本截断至 `8 KiB` 并过值级凭据脱敏                             |
| `Hash`   | `TTL` + `HLEN` + 显式 `fields` 过滤后 `HMGET`，或默认 `HSCAN`   | 单次最多返回 50 个字段，`HSCAN` 最多 3 轮                             | 显式指定 `fields` 时先剔除 `deny`/`pending`/`mandatoryCredential` 再向 Redis 查询；每个字段按前缀规则执行 `allow` / `mask_partial` / `mask_full` / 省略，并过值级凭据兜底 |
| `List`   | `TTL` + `LLEN` + `LRANGE`                                       | `offset` ≥ 0，`limit` 默认 20、上限 50                                | 逐元素按 UTF-8 / JSON / 二进制检测与值级凭据脱敏处理；总大小超限按整项裁切                                                                                                |
| `Set`    | `TTL` + `SCARD` + `SSCAN`（按前缀安全匹配）                     | 单次最多返回 50 个成员，`SSCAN` 最多 3 轮，返回内部分页游标           | 逐成员执行二进制检测与值级凭据脱敏；超预算按整项裁切                                                                                                                      |
| `ZSet`   | `TTL` + `ZCARD` + `ZRANGE` / `ZREVRANGE ... WITHSCORES`         | `offset` ≥ 0，`limit` 默认 20、上限 50，支持 `order: 'asc' \| 'desc'` | 返回 `[member, score]` 有序列表；对 `member` 执行二进制检测与值级凭据脱敏                                                                                                 |
| `Stream` | `TTL` + `XLEN`（可选基础统计元信息，不调用 `XRANGE` / `XREAD`） | 不返回消息体明细                                                      | 仅返回 `{ type: 'stream', ttlSeconds, length, note: 'Stream 仅返回元信息' }`                                                                                              |

- **JSON 嵌套字段路径规则：** 针对 String 中存储的 JSON 对象（解析深度上限 8 层），支持以规范点路径（如 `phone`、`user.mobile`、`items[].idCard`）绑定 `allow` / `mask_partial` / `mask_full` / `deny`；`unlistedFieldPolicy` 默认 `deny`（省略该键），若前缀显式配置为 `mask_full` 则遮盖为 `******`，设为 `allow` 则保留但仍强制经过值级凭据模式兜底脱敏。
- **跳过宿主单字段静默截断：** 复用 `prepared` 工具直出通道，跳过 [Data Guard](../src/main/core/mcp/mcpDataGuard.ts) 的 `sanitizeToolOutput` 逐字段截断，由 Redis 结果脱敏器按**最终 MCP 响应序列化后的 UTF-8 总字节数**整项裁切并精确设置 `truncated` 与合并 `redacted`。

### 三源取消与异常收敛

- Redis 服务端不存在类似 SQL `KILL QUERY` 的无权限温和取消原语（且严禁授予 `CLIENT KILL` 管理权限）。当触发**查询超时**、**HTTP `AbortSignal` 断连**或**在途撤权/停用/规则收紧**时：
  1. 立即拒绝外层请求 Promise 并丢弃随后到达的任何网络响应，确保阶段四不再交付旧数据；
  2. 对正在等待阻塞/慢命令的单条连接执行客户端侧 `disconnect(false)` 销毁并重建干净连接，保证后续请求不被粘滞状态污染。
- 全部异常在离开 Redis 模块前捕获并映射为 7 个固定错误码（参见 [MCP HTTP 服务端](../src/main/core/mcp/mcpHttpServer.ts) 的 `DbSqlGuardError` 错误收口机制，建议抽离或复用统一的受控工具异常基类），禁止原始错误堆栈、连接串、Key 名或值内容穿透到响应或 `console.error`。

## Agent 工具契约、错误码与默认限额

### 工具列表

所有 Redis 工具均使用 `cai_` 平台保留前缀注册，风险等级为 `R2`，声明统一只读注解 `annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }`，且配置 `defaultDisabled: true`、`disallowLegacyShared: true`、`disallowRawSecretOnce: true`：

| 工具名                   | 输入                                                                                                                 | 成功结果                                                                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `cai_redis_list_sources` | 无                                                                                                                   | 当前客户端获准访问且已启用的 Redis 数据源列表（`datasourceId`、`displayName`、`topology`、`db`、已确认前缀及说明摘要）。              |
| `cai_redis_scan_keys`    | `datasourceId`、`prefix`、可选 `subPattern`、可选 `cursor`（不透明游标）、可选 `limit`（1–50，默认 20）              | `items`（`key`、`type`、`ttlSeconds`）、`nextCursor`（空串或省略表示结束）、`scannedCount`、`truncated`。                             |
| `cai_redis_get_value`    | `datasourceId`、`key`、可选 `metaOnly`（布尔）、`fields?: string[]`（仅 Hash）、`cursor`、`offset`、`limit`、`order` | `key`、`type`、`ttlSeconds`、`size`（字节数或成员基数）、`value`（按类型脱敏后的结构化载荷）、`nextCursor`、`redacted`、`truncated`。 |

未授权与不存在的数据源向客户端返回完全一致的 `REDIS_SOURCE_UNAVAILABLE` 错误。

### 稳定错误码

| 错误码                      | 触发场景                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------ |
| `REDIS_SOURCE_UNAVAILABLE`  | 数据源不存在、未启用、未向当前客户端授权、凭据不可用或连接/拓扑不可达                |
| `REDIS_PREFIX_UNCONFIRMED`  | 目标前缀或子字段规则尚未确认，或处于等待重审状态                                     |
| `REDIS_KEY_REJECTED`        | Key/前缀不在白名单、包含非法字符/通配越界、命中强禁凭据前缀，或游标签名/参数校验失败 |
| `REDIS_QUERY_TIMEOUT`       | 操作超时或因连接中断/在途撤权触发中止                                                |
| `REDIS_CONCURRENCY_LIMITED` | 超出单数据源并发读取上限                                                             |
| `REDIS_PERMISSION_DENIED`   | Redis ACL 只读账号在服务端返回 `NOPERM` 权限不足                                     |
| `REDIS_EXECUTION_FAILED`    | 其他不可归类的执行期异常（固定说明，不含驱动原始信息或敏感值）                       |

### 默认运行限额基线

| 限额项                 | 首版默认值                                     | 说明                                                   |
| ---------------------- | ---------------------------------------------- | ------------------------------------------------------ |
| 单次操作超时           | `5,000 ms`（上限可调至 `10,000 ms`）           | 超时即中止等待并销毁重建卡死连接                       |
| 单数据源最大并发       | `2`                                            | 防止连续扫描或大 Hash 读取拖垮业务 Redis 单线程        |
| `SCAN` 单次最多返回数  | `50`（默认 `20`），最多迭代 `5` 轮             | 防止稀疏前缀触发全库空转扫描                           |
| 集合/Hash 分页上限     | `50`（默认 `20`），`HSCAN`/`SSCAN` 最多 `3` 轮 | 严格限制单次 `LRANGE`/`ZRANGE`/`HSCAN`/`SSCAN` 开销    |
| 单 String 文本读取上限 | `STRLEN` 阈值 `64 KiB`，文本预览上限 `8 KiB`   | 超过 `64 KiB` 不拉全量，返回元信息与 `truncated: true` |
| 最终响应字节预算       | 对齐 `maxTextResponseBytes`（默认 `32 KiB`）   | 按最终 MCP 响应序列化 UTF-8 总字节数整项裁切           |

### 依赖选型原则

延续纯 JS 优先、零原生编译原则：

- Redis 客户端驱动：`ioredis`（原生 TypeScript 支持，统一覆盖 Standalone、Sentinel 与 Cluster 三种拓扑，原生支持 TLS + 自定义 `ca`、Redis 6+ ACL `username`/`password`、`sentinelUsername`/`sentinelPassword` 以及 `getBuffer` 二进制安全读取）。

## 验收

| 场景                                 | 通过标准                                                                                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Standalone / Sentinel / Cluster 接入 | 三种拓扑隔离实例分别验证连接测试、自定义 PEM CA TLS、错误证书身份拒绝；非回环地址禁止关闭 TLS；Cluster 跨分片 `SCAN` 通过不透明签名游标完整翻页无重无漏。                                              |
| ACL 最小权限与 `NOPERM`              | 为 Redis ACL 只读账号仅授予特定前缀读权限（`~allowed:* +@read -@write -@dangerous`），验证正常读取成功，触及未授权限返回 `REDIS_PERMISSION_DENIED` 且不泄露服务端堆栈。                                |
| 数据源与客户端权限隔离               | 未授权客户端无法发现或读取该 Redis 源，返回 `REDIS_SOURCE_UNAVAILABLE`；`legacy-shared` 被拒绝；新建 `developer` 客户端默认不可见 Redis 工具；15 分钟会话免审按数据源严格隔离。                        |
| 审批前安检与受控弹窗                 | 越权前缀、强禁前缀或非法游标在阶段一直接拦截且不弹审批窗；合法请求弹窗仅展示数据源名、操作类型与命中的授权前缀名（不含完整业务 Key）；确认禁用 `allowRawSecretOnce`。                                  |
| 强禁凭据前缀与防误杀                 | `session:`、`token:`、`jwt:`、`auth:`、`otp:` 等在任何情况下不可放行（`SCAN` 自动剔除、单 Key 直接拒绝）；`token_stats:` 等保守统计前缀不误杀。                                                        |
| Hash / JSON 字段规则与兜底           | 显式 `fields` 查询在发送 `HMGET` 前先剔除 `deny`/`pending` 字段；JSON 嵌套路径脱敏正确；`unlistedFieldPolicy` 生效；放行字段内嵌的高熵密钥仍被值级凭据模式兜底脱敏。                                   |
| 样例探测与 AI 辅助识别               | 在线探测仅向设置页返回字段路径与推断类型（无原值）；AI 弹窗显式选择供应商与模型并展示目标域名，确认前零外发请求；发送负载不含真实 Key 后缀与原值；`zod` 过滤幻觉字段且禁止放开强禁规则，保留人工调整。 |
| 多数据类型分页与 Stream 约束         | `String`、`Hash`、`List`、`Set`、`ZSet` 分页、排序与游标均符合上限限制；`Stream` 仅返回 `XLEN` 与基础元信息，不返回任何消息明细。                                                                      |
| 二进制与大值、字节预算               | Gzip/Protobuf/非 UTF-8 载荷返回 `[BINARY_OMITTED]`；超过 `64 KiB` 的 String 不拉全量；列表/Hash 结果按最终 MCP 响应序列化 UTF-8 总字节数整项裁切，`truncated` 精确。                                   |
| 凭据生命周期与双密码安全             | 仅在系统安全加密可用（非 `basic_text`）时允许保存；主密码与 Sentinel 密码分键存设备库、永不回显也不进入 Git Mirror；密钥链损坏单源降级；换密验证失败不覆盖旧配置，成功时重建连接。                     |
| 在途撤权、超时与断连取消             | 慢命令或延迟响应期间触发超时、HTTP 断连、撤权或停用数据源，客户端立刻终止且收不到旧结果；底层卡死连接被销毁重建。                                                                                      |
| 全链路敏感值零泄露                   | 构造含虚构敏感前缀与唯一虚构业务值的测试数据，分别触发成功、策略拒绝、限流、需审批及驱动报错；在响应、审计记录、宿主日志（含 `console.error`）和审批预览中检索完整 Key 与敏感原值均零命中。            |

验收从 CAI.Tools 设置页和真实 MCP 客户端入口发起。三种拓扑版本、驱动行为细节及真实例换密均在实现阶段通过隔离实例实测验证与冻结。
