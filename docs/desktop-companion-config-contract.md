# 桌面伙伴配置契约（施工唯一依据）

- 状态：已拍板，作为后续施工的唯一依据
- 版本：v1.0（2026-11-04）
- 适用工作树：`.agy-runs/desktop-companion-fusion`
- 上游定位：dsh-pet 固定 0.4.0
- 输入依据：
  - [desktop-companion-field-inventory.md](./desktop-companion-field-inventory.md)（M0，82 字段 / 54 路由 / 8 处冲突）
  - [desktop-companion-migration-sampling.md](./desktop-companion-migration-sampling.md)（只读抽样，含空库与明文凭据事实）
  - [desktop-companion-integration-design.md](./desktop-companion-integration-design.md)
  - [2026-11-03-desktop-companion-review.md](./reviews/2026-11-03-desktop-companion-review.md)
- 命名口径：字段、文档键、路由名一律以 M0 清单为准；本契约与清单冲突时，以清单为准。

## 0. 结论

1. M0 的 8 处冲突 **C1–C8 全部收敛**；C6 扩展为 **C6+**，纳入清单遗漏的第 8 个 L4 文档 `desktop-pet-reactions`。
2. 审计风险 **R1–R13 全部给出收敛条款与归属批次**；其中 R9–R13 为本契约新增的可观测性/迁移/凭据约束。
3. 仍需用户拍板的未决项 **2 项**：U1 旧小屁豚退役范围、U2 素材非商用许可。
4. P0 修复拆为 **7 个可独立验收的批次**；因 `resources/dsh-pet-cai.cjs`、`floatingBallManager.ts` 被多批共用，实际执行按第 6 节的 5 个波次串并行推进。
5. 迁移必须在“无旧数据”和“有旧数据”两种情况下都正确：空库走 `no-legacy` 记录 + 首次启动显式基线，不得让上游默认值生效。

---

## 1. 决策基线

| 编号 | 已拍板决策                              | 对本契约的硬约束                                                                                                |
| ---- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| D1   | 可见性唯一真相 = CAI 启用开关           | `floatingBallEnabled` 是唯一可编辑真相；`pets[].display` 由宿主派生写回，仅作引擎细节                           |
| D2   | 多宠物选择由 CAI 接管                   | 当前可见宠物、列表增删由 CAI 写；单宠物物理/字体/人设仍留引擎侧                                                 |
| D3   | 语音配置留引擎文件，写入口收归 CAI      | `voice*` 字段仍在 `main-config.jsonc`，只允许经 CAI 单一写队列写入；旧页只读                                    |
| D4   | 旧 dsh 设置页过渡一个版本只读           | 旧页只读 + 引导跳转，禁止任何写入；`saveSettings` 不得落盘                                                      |
| D5   | `standalone-ai.json` 迁移后 `.migrated` | 迁移成功即只读；凭据只写设备库 `ZTOOLS/local-ai-provider-credentials`，绝不复制明文                             |
| D6   | 优先不改 `vendor/dsh-pet`               | 写入队列在 `resources/dsh-pet-cai.cjs` 包路由；只有包不住时才走上游补丁，并按 `patches/dsh-pet/PATCHES.md` 记账 |
| D7   | 待办/记忆/日志维持引擎单文件单写        | CAI 通过受控 IPC 只读或在既有队列内受控写，不迁入 LMDB                                                          |

补充修正（必须并入本契约）：

- M0 漏列 `desktop-pet-reactions`；其 `modelRef` 非空且指向仍存在的 `mimo-v2.6-flash`，`desktop-pet-companion.modelRef` 为空。二者不能合并判断。
- 抽样机 `<数据根>/desktop-pet` 不存在；L2/L3/L5 与多宠物均无实值；契约必须同时覆盖空库与有旧数据。
- 上游默认值会与旧值冲突：`size=462`、`display=both`、位置右上、`whisperEnabled=true`、`balanceEnabled=true`。迁移写入必须显式赋值，禁止默认值生效。
- `companionMigration.ts` 第 29 行 `petId === 'dsh-pet'` 提前返回，且当前库与三份备份都没有 `desktopCompanionMigration` 记录；必须改为“以迁移记录 + L2 存在性为准”，提前返回要有理由与可观测日志。
- 设备库 `ZTOOLS/local-ai-provider-credentials` 存在 1 条明文 API key；本契约只允许原地复用，禁止读取值、复制、打印、迁移。

---

## 2. 数据位置与分层

| 层级       | 内容                   | 实际位置                                                                                                                                                                                                         | 写者                         |
| ---------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| L1         | 引擎默认模板           | `<bundle>/assets/config.jsonc`                                                                                                                                                                                   | 只读，禁止改                 |
| L2         | 引擎用户配置           | `<数据根>/desktop-pet/dsh-pet/main-config.jsonc`                                                                                                                                                                 | CAI 单一写队列（经路由包装） |
| L2 旧名    | 旧配置文件             | `<数据根>/desktop-pet/dsh-pet/main-config.json`                                                                                                                                                                  | 只读，迁移时按需改名         |
| L3         | 引擎实例/宠物资源      | `<数据根>/desktop-pet/dsh-pet/pet/`、`images/`                                                                                                                                                                   | 引擎；CAI 只读或经受控路由   |
| L4         | 宿主设置文档           | LMDB `ZTOOLS/`：`settings-general`（含 `floatingBallEnabled`、`desktopPet`、`desktopCompanionMigration`）、`desktop-pet-companion`、`desktop-pet-reactions`、`desktop-pet-runner`、`desktop-pet-runner-position` | 对应唯一写者，见第 3 节      |
| L5         | 独立模型配置           | `<数据根>/desktop-pet/dsh-pet/standalone-ai.json` → 成功后 `standalone-ai.json.migrated`                                                                                                                         | 仅迁移一次；之后只读         |
| 设备凭据   | CAI provider 凭据      | LMDB `ZTOOLS/local-ai-provider-credentials`（设备库）                                                                                                                                                            | 仅 `aiProviderService`       |
| 引擎运行态 | 余额、当前宠物、暂停等 | 引擎进程内存，经 `/state`、`/pet` 暴露                                                                                                                                                                           | 引擎；不落盘                 |

路径推导以 `vendor/dsh-pet/src/standalone/options.ts` 与 `resources/dsh-pet-cai.cjs` 为准：CAI 传入的 `home = <数据根>/desktop-pet`，上游真实用户目录是 `<home>/dsh-pet`。禁止探测 `~/.dsh/dsh-pet`。

---

## 3. 唯一真相表

“其他入口降级”一列是本契约对旧页、旧 LMDB 文档、引擎菜单、迁移脚本的统一约束。

| 语义                     | 唯一写者                                         | 唯一存储位置                                                                                                | 派生/读取规则                                                                                                                                                                                                                                       | 其他入口降级                                                                                          | 覆盖冲突 |
| ------------------------ | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------- |
| 可见性（是否显示桌宠）   | CAI `floatingBallManager.setFloatingBallEnabled` | LMDB `ZTOOLS/settings-general.floatingBallEnabled`                                                          | `true → pets[target].display='desktop'`；`false → 'none'`，经同一写队列写回。桌面是否真正显示还要过 CAI surface 门                                                                                                                                  | 引擎菜单/路由的显示切换只作运行时瞬态，不回写开关；下次启动以 CAI 开关重新派生。旧页只读              | C1       |
| 宠物选择（当前可见实例） | CAI `desktopPet.petId` 语义改为“当前实例 id”     | LMDB `ZTOOLS/settings-general.desktopPet.petId`                                                             | 必须在 `pets[].id` 中唯一命中；缺失或候选多于一个视为歧义，按 `skipped-ambiguous` 跳过写入，**不得回落 `pets[0]`**（依据：`resolveCompanionTarget` 与 §6.1 第 5 条，实现取更安全的“歧义即跳过”口径）；引擎 `/pet` 仅为运行时镜像，启动时由 CAI 推送 | 引擎侧切换只在运行时生效，由宿主回读并落盘；禁止直接写 `settings-general`。禁止把旧 `petId` 当实例 id | C4       |
| 尺寸                     | CAI 配置写队列                                   | `main-config.jsonc` → `pets[target].size`（整数，120–1000）                                                 | 迁移映射 `small→228`、`medium→341`、`large→455`；写入后删除 `sizePercent`                                                                                                                                                                           | 旧 `desktopPet.size` 只读，仅迁移输入；旧页只读；引擎侧尺寸菜单写入经同一队列                         | C2       |
| 位置                     | CAI 配置写队列                                   | `main-config.jsonc` → `pets[target].position {corner,marginX,marginY}`                                      | 旧全局 `{x,y}` 按 `screen.getDisplayMatching(旧 bbox).workArea` 夹取后换算为相对主屏原点的 `top-left`；不硬编码                                                                                                                                     | 旧 `floatingBallPosition` 只读；`desktop-pet-runner-position` 不迁移、不共用                          | C3       |
| 暂停                     | CAI `desktopPet.paused`                          | LMDB `ZTOOLS/settings-general.desktopPet.paused`                                                            | 启动时先恢复暂停态再显示；不写引擎 L2                                                                                                                                                                                                               | 引擎无暂停配置字段；任何引擎侧暂停动作经 CAI IPC 归口                                                 | —        |
| 形态（展示面）           | 派生字段，无独立编辑器                           | `main-config.jsonc` → `pets[target].display`                                                                | 只允许 `desktop` / `none`；`web`/`both` 视为旧值，首次派生写回时归一化                                                                                                                                                                              | 旧页只读；不得出现无消费方的 `web` 形态                                                               | C1       |
| 语音                     | CAI 配置写队列                                   | `main-config.jsonc` → `voiceEnabled`、`voiceName`、`voiceVolume`、`voiceWhisperEnabled`、`voiceTodoEnabled` | 运行时只读；识别/TTS 服务不写配置                                                                                                                                                                                                                   | 旧页只读；语音数据不迁入 LMDB                                                                         | —        |
| 聊天模型                 | CAI 配置写队列                                   | `main-config.jsonc` → `chatModel`                                                                           | 有可用 ref 时写 `{provider:'cai', model:<ref>}`；无 ref 或解析不到时写显式空选择 `{provider:'', model:''}`（语义=跟随当前对话模型）。上游要求 provider 与 model 同时空或同时非空，禁止写 `{provider:'cai', model:''}`                               | `standalone-ai.json` 只读回退；旧页只读；`desktop-pet-companion.modelRef` 为空时不得猜模型            | C6       |
| 碎碎念模型               | CAI 配置写队列                                   | `main-config.jsonc` → `whisperModel`，轮询周期在 `eventsRefreshSec.whisper`                                 | 与聊天模型同一规则：有 ref 写 `{provider:'cai', model:<ref>}`，否则写 `{provider:'', model:''}`；未解析时不发请求                                                                                                                                   | 旧 `automaticWhispers` / `whisperIntervalSec` 不再读取；旧页只读                                      | C6 / C7  |
| 余额                     | 引擎余额轮询（`/state` 运行态）                  | 引擎进程内存 `state.balance`，不落盘                                                                        | 凭据经 `balanceAuth` 从“当前选中 provider”取得；provider 映射不到时返回空 provider，轮询直接跳过                                                                                                                                                    | CAI 不复制余额、不写 LMDB；`pets[].balanceEnabled` 仅开关                                             | C6       |
| 碎碎念开关               | CAI 配置写队列                                   | `main-config.jsonc` → `pets[target].whisperEnabled`（`eventsRefreshSec.whisper` 仅调周期）                  | 开关为唯一门禁；旧 `automaticWhispers=false` 不再阻断                                                                                                                                                                                               | 旧页只读；引擎不得以 `automaticWhispers` 作为总闸                                                     | C7       |
| 待办                     | dsh-pet 引擎单文件写                             | `<数据根>/desktop-pet/dsh-pet/todos.json`                                                                   | CAI 通过受控 IPC / `/todos` 路由读写，写入由引擎完成                                                                                                                                                                                                | 不迁入 LMDB；CAI 不保留第二份镜像                                                                     | —        |
| 记忆                     | dsh-pet 引擎单文件写                             | `<数据根>/desktop-pet/dsh-pet/memory.json`                                                                  | CAI 只读或经 `/chat/memory` 受控删除；不复制                                                                                                                                                                                                        | 不迁入 LMDB；不建 CAI 镜像                                                                            | —        |
| 运行记录/日志            | dsh-pet 引擎追加写                               | `<数据根>/desktop-pet/dsh-pet/logs.txt`                                                                     | CAI `logCollector` 只读；日志不得出现凭据值                                                                                                                                                                                                         | 跑酷成绩 `desktop-pet-runner` 是独立功能，仍由 CAI 写，不并入日志                                     | —        |
| 旧 AI 反应（新增）       | 无（已退役）                                     | LMDB `ZTOOLS/desktop-pet-reactions`（冻结）                                                                 | 只归档，不映射；其 `modelRef` 绝不导入聊天/碎碎念模型                                                                                                                                                                                               | 全仓库无读取方；标记 `retired`，保留原文一版                                                          | C6+      |
| 模型凭据                 | 仅 `aiProviderService`                           | LMDB `ZTOOLS/local-ai-provider-credentials`（设备库）                                                       | 允许原地复用；对外只暴露 `hasKey`                                                                                                                                                                                                                   | dsh 引擎、旧页、迁移脚本、日志一律不得持有明文；禁止复制到 `standalone-ai.json`                       | C6       |
| 独立模型配置             | 迁移器（一次性）                                 | `standalone-ai.json` → `standalone-ai.json.migrated`                                                        | 迁移只读 `model` 名称用于兼容展示；忽略 `apiKey`、`baseUrl`、余额配置                                                                                                                                                                               | 迁移成功即只读；`.migrated` 保留一版供回滚，不参与运行                                                | C6       |

---

## 4. 写入契约

### 4.1 单一队列

1. 所有 L2 变更必须经过 `resources/desktop-pet-storage.cjs` 的 `runConfigRoute`（由 `patches/dsh-pet/0005-unified-storage.patch` 接入上游 `PUT /config`、宠物增删、显示切换等路由）。CAI 页面、旧 dsh 页、引擎菜单三条入口共用同一队列。
2. CAI 的 `saveConfiguration` 只能调用包装后的路由；禁止在 `dsh-pet-cai.cjs`、`dshPetModelService.ts`、`floatingBallManager.ts` 中直接读写 `main-config.jsonc`。
3. 队列按 `userRoot` 串行；一次事务内完成“读取快照 → 合并草稿 → 写入 → 重新读取校验”。
4. 不允许“先删除旧文件再写新文件”，不允许直接 `fs.writeFile`。

### 4.2 revision 与并发

1. `revision` 由三份配置文件内容哈希生成（默认模板 + 用户文件 + 旧文件名），读取快照时返回。
2. 所有写入必须携带快照 `revision`，服务端以 `If-Match` 校验；不一致返回冲突，不得强制覆盖。
3. CAI 页面保存冲突时保留草稿、提示“配置已被其他入口修改”，用户确认后重新拉取再保存。
4. 读-改-写事务遇到 revision 冲突最多重试 3 次；仍失败则返回可重试错误，不写半成品。

### 4.3 原子替换

1. 写入顺序：同目录临时文件 `.<name>.<uuid>.tmp` → 写入内容 → `fsync` → 校验 JSONC 可解析 → `rename` 覆盖目标。
2. 覆盖前保留旧文件直到 `rename` 成功；失败时删除临时文件，目标文件保持原样。
3. 迁移写入前额外复制 `main-config.jsonc.bak-<ISO8601>`；普通保存不需要 `.bak`。

### 4.4 未知字段保留

1. **禁止白名单重建**：CAI 不得用固定键集合重新拼装 `pets[]` 或配置层。
2. 顶端未知键：UI 草稿必须整层回传，后端仅校验可编辑键；未编辑键必须原值透传。
3. 每宠物未知键：依赖 `patches/dsh-pet/0005-unified-storage.patch` 的“同 id 保留未知实例字段”；CAI 合并草稿时只替换可编辑键，其余键（物理、字体、人设及未来上游新增字段）原样保留。
4. 新增宠物没有历史对象时，允许未知键缺省；删除宠物必须由用户显式操作，禁止因保存而丢实例。
5. 验收必须包含“注入未知 per-pet 字段 → 保存 → 再读仍存在”的用例。

### 4.5 失败回滚点

| 场景                     | 回滚点                                                                                                                    | 失败语义                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 普通保存                 | 旧目标文件（rename 前未被破坏）                                                                                           | 返回错误，草稿保留，revision 不变                                                  |
| 迁移写 L2                | `main-config.jsonc.bak-<ISO8601>` + 迁移记录 `previous*`                                                                  | 恢复 `.bak`，记录保持 `pending`，下次可重试                                        |
| 迁移校验失败             | `main-config.jsonc.bak-<ISO8601>` + `previous*`；若写入前无用户文件，则保留校验前的 `main-config.jsonc.pending-<ISO8601>` | 不写 `applied`；恢复可恢复快照；记录保持 `pending`；日志记录字段级差异，不记录凭据 |
| 迁移记录写入失败         | 先写记录再写 L2；记录失败则整体不写                                                                                       | 返回失败，不改动任何用户配置                                                       |
| `standalone-ai` 改名失败 | 原文件保留                                                                                                                | 记录保持 `pending`；不得复制第二份凭据                                             |

### 4.6 `.migrated` 文件处理

1. 迁移读取 `standalone-ai.json` 时只允许取 `model` 名称用于兼容展示；`apiKey`、`baseUrl`、余额字段一律忽略，不记录值。
2. 只有“导入完成 + 重新读取校验通过”后，才在同一次事务内把文件重命名为 `standalone-ai.json.migrated`。
3. `.migrated` 只用于回滚与审计，永远不参与运行；不得作为凭据来源。
4. 保留一个发布版本；下一版本删除需另行拍板并记入变更日志。

---

## 5. AI 委托契约

### 5.1 优先级

| 条件                                                     | 行为                                         |
| -------------------------------------------------------- | -------------------------------------------- |
| CAI provider store 有可用模型且有 key                    | 使用 CAI 模型；`provider='cai'`              |
| CAI 无可用模型，但 `standalone-ai.json` 仍可作为只读回退 | 使用回退模型；禁止写入该文件                 |
| 两者都不可用                                             | 不发起模型请求；聊天与碎碎念均报“未配置模型” |

`currentSelection` 必须 CAI 优先；只有 CAI 选择为空时才读取回退选择。模型 ref 为空时按当前选择解析，不猜测、不跨账户。

### 5.2 `getSettings` / `saveSettings`

| 上游字段                  | CAI 代理来源                                                                     |
| ------------------------- | -------------------------------------------------------------------------------- |
| `protocol`                | 当前 provider `apiFormat`：`anthropic-* → anthropic`，其余 `→ openai-compatible` |
| `baseUrl`                 | 当前 provider `apiUrl`                                                           |
| `model`                   | 当前解析后的模型 id                                                              |
| `balanceProvider`         | 由当前 provider 映射；映射不到返回空串                                           |
| `automaticWhispers`       | 恒为 `false`，已废弃；不得作为任何门禁                                           |
| `whisperIntervalSec`      | 固定值（默认 300），仅兼容旧接口                                                 |
| `maxTokens` / `timeoutMs` | 固定常量，不参与能力判断                                                         |
| `hasKey`                  | 当前 provider 是否存在凭据，只输出布尔                                           |
| `enabled`                 | 当前是否有可解析的 CAI 选择                                                      |

1. `getSettings` 只做 CAI provider store 的只读投影，不读取设备库明文值，不返回 `apiKey`。
2. `saveSettings` 在旧页只读版本中一律拒绝，返回稳定错误 `settings-readonly`；不得写 `standalone-ai.json`，不得写任何 provider 文件。旧页的保存按钮必须禁用。若未来解除只读，也只允许委托 `aiProviderService` 写 CAI provider store，禁止恢复文件写入。
3. `testConnection` / `discoverModels` 只在当前选择为回退模型时允许，且不得持久化输入值。

### 5.3 `balanceAuth`

1. 当前选择为 CAI 模型时：按当前 provider 返回 `{ provider: <映射后的余额 provider>, apiKey: <该 provider 的凭据> }`。
2. 映射不到余额 provider 时返回 `{ provider: '', apiKey: '' }`，引擎余额轮询跳过，不报错、不重试。
3. 当前选择为回退模型时才调用回退实现的 `balanceAuth`。
4. `dsh-pet-cai.cjs` 不得直接访问设备库；凭据只能由 `aiProviderService` 解析后传入。

### 5.4 门禁修复

1. 删除 `resources/dsh-pet-cai.cjs` 中 `ai.isReady() && getSettings().automaticWhispers === true` 的复合门禁，改为只判断 `ai.isReady()`；旧键值不参与。
2. `aiReactions` 退役：
   - 从 `DesktopPetConfig`、归一化、校验、保存中移除；
   - 旧调用方仍传入时“接受并忽略”，不报校验错误，也不持久化；
   - 任何 UI 不得以 `aiReactions` 作为 AI 开关；
   - 碎碎念唯一门禁是 `pets[target].whisperEnabled` + 可解析的 `whisperModel`。
3. 旧 `automaticWhispers`、`whisperIntervalSec` 只归档，不读取；`eventsRefreshSec.whisper` 是唯一周期来源。

---

## 6. 迁移契约

### 6.1 入口与幂等

`migrateDesktopCompanionSettings` 的目标语义改为“以迁移记录 + L2 存在性为准”，不再以 `petId` 判断：

1. 预检：数据根、L2 是否存在、`pets[]` 数量、旧 `desktopPet` 是否存在；输出 dry-run 结论。
2. 迁移记录 `desktopCompanionMigration` **无条件写入**（除已有有效 `applied` 或 `preserved-existing` 记录）。必须包含 `previousDesktopPet`、`previousPosition`、`previousFloatingBallEnabled`、`geometryStatus`、`targetPetId`、`reason`、`previousReactions`。
3. `petId === 'dsh-pet'` 只能作为输入事实，不能作为“已迁移”依据；提前返回必须带 `reason` 与结构化日志（字段名、存在性、映射前后值），禁止静默跳过。
4. 幂等：已有 `applied` 记录或已有用户 L2 时直接返回；重复运行不得再次缩放、偏移、改写模型。
5. 多宠物：只对 `targetPetId` 生效；找不到或候选多于一个时 `skipped-ambiguous` 并告警，禁止默认改 `pets[0]`。
6. `pending` 优先重试：启动时发现 `geometryStatus='pending'`，必须先重试校验/补写，再决定是否接受现有 L2；禁止仅凭“L2 已存在”把 `pending` 改写为 `preserved-existing` 而吞掉不一致。校验重试仍失败时，保留 `previous*` 与 §4.5 定义的可恢复快照，并继续向用户提示恢复入口。

### 6.2 默认值显式覆盖

新建或补写 L2 时，禁止复制 L1 默认模板后放任默认值生效。必须显式赋值：

| 键                            | L1 默认                   | 迁移/首次基线必须为                                                                                             |
| ----------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `pets[target].size`           | `462`                     | 旧值映射：`small→228`、`medium→341`、`large→455`；无旧值用 `341`                                                |
| `pets[target].display`        | `both`                    | `floatingBallEnabled ? 'desktop' : 'none'`                                                                      |
| `pets[target].position`       | `top-right / 24 / 100`    | 旧坐标换算并夹取；无旧值保留引擎默认，但必须显式写入                                                            |
| `pets[target].whisperEnabled` | `true`                    | 旧 `aiReactions` 不映射；显式 `false`                                                                           |
| `pets[target].balanceEnabled` | `true`                    | 无 CAI 余额 provider 时显式 `false`                                                                             |
| `chatModel`                   | `{provider:'', model:''}` | 显式空选择 `{provider:'', model:''}`（“跟随当前对话模型”）；有可解析 ref 时才写 `{provider:'cai', model:<ref>}` |
| `whisperModel`                | `{provider:'', model:''}` | 显式空选择 `{provider:'', model:''}`（“跟随当前对话模型”）；有可解析 ref 时才写 `{provider:'cai', model:<ref>}` |

模型选择必须满足上游 `modelSelectionValid`：`provider` 与 `model` 同时为空或同时非空。禁止写 `{provider:'cai', model:''}` 这类半空组合，否则整包保存会被拒绝。空选择不是“未配置”，其语义是“跟随 CAI 当前对话模型”。

不主动改写：`name`、`id`（沿用已有/模板）、`workStatusEnabled`、`fixedEnabled`、`trayEnabled`、`physics`、`font`、`confineToScreen`。

### 6.3 无旧数据与有旧数据

| 场景                                    | 判定                                           | 动作                                                                                                                          |
| --------------------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| A 空库（`<数据根>/desktop-pet` 不存在） | 无 L2、无 L5、无旧字段                         | 写 `reason='no-legacy'` 记录；首次启动前用“显式基线”创建 L2；不写 `.bak`；不触碰 reactions                                    |
| B 仅旧 LMDB（本机）                     | 有 `desktopPet` / `floatingBallEnabled`，无 L2 | 写 `previous*`；按 6.2 创建 L2；无 `.bak`（文件不存在）；服务不可用时 `geometryStatus='pending'`                              |
| C 已有 L2                               | 用户配置存在且记录不是 `pending`               | `reason='preserved-existing'`，不修改 `pets[]`、位置、尺寸、模型；只写记录。若记录为 `pending`，先按 6.1-6 重试，不得直接接受 |
| D 已有 L2 且旧值冲突                    | L2 与 L4 同时存在                              | 保留 L2；冲突项只在用户于 CAI 设置页显式操作时修改                                                                            |
| E L2 损坏                               | JSONC 解析失败                                 | 不覆盖；`reason='failed-parse'`，提示用户选择恢复；保留原文件                                                                 |
| F 多宠物歧义                            | 多个候选或缺 `targetPetId`                     | `reason='skipped-ambiguous'`，跳过并告警                                                                                      |
| G 仅有 reactions                        | 其他数据缺失                                   | 只归档 `previousReactions`；`reason='no-legacy'`；不写 L2                                                                     |

空库路径的硬要求：`createStandaloneAi` 会创建 `<home>/dsh-pet`。显式基线必须在此之前的宿主初始化阶段完成；基线写入失败时桌宠保持隐藏，不得以引擎默认值启动并产生虚假碎碎念/余额轮询。

### 6.4 `desktop-pet-reactions` 映射

1. 作为 C6+ 纳入迁移记录：`previousReactions = { enabled, modelRef, retired: true }`。
2. 只归档，不导入 `chatModel` / `whisperModel`；`mimo-v2.6-flash` 不得成为桌宠模型。
3. 原文保留一版；本契约不授权删除。删除属于 U1。

### 6.5 凭据与模型

1. 禁止读取、打印、复制 `ZTOOLS/local-ai-provider-credentials` 的值；日志只允许 `hasKey`。
2. 禁止新建 provider；复用现有 CAI provider。
3. `standalone-ai.json` 存在时只读 `model` 名称，忽略凭据与余额；成功后改名 `.migrated`。
4. `desktop-pet-companion.modelRef` 为空时不猜模型；写入显式空选择 `{provider:'', model:''}`（跟随当前对话模型），不得写半空的 `{provider:'cai', model:''}`。

---

## 7. 实施批次

命令统一在 `.agy-runs/desktop-companion-fusion` 执行；`pnpm` 为包管理器。

### B1 白名单单一来源（C8）

- 范围：前后端可编辑键只留一份；`trayEnabled` 从 CAI 可编辑面移除（CAI surface 无托盘消费方），`aiReactions` 一并移除。
- 涉及文件：
  - 新增 `src/shared/desktopCompanionEditable.ts`
  - `internal-plugins/setting/src/views/DesktopCompanionSetting/companionDrafts.ts`
  - `resources/dsh-pet-cai.cjs`
  - `src/main/core/desktopPet/dshPetRuntime.ts`（把键集合注入 cjs，避免 cjs 直接 require TS）
  - `tests/main/desktopCompanionDrafts.test.ts`、`tests/main/dshPetConfig.test.ts`
- 验收：`pnpm vitest run tests/main/desktopCompanionDrafts.test.ts tests/main/dshPetConfig.test.ts`；`pnpm typecheck:node`；`pnpm typecheck:web`；`pnpm lint`
- 回滚：还原上述文件；无数据变更。
- 冲突：与 B3/B4/B5 共用 `dsh-pet-cai.cjs`，必须串行。

### B2 迁移、记录与默认值（C1/C2/C3/C4/C5/C6+）

- 范围：迁移守卫改为记录驱动；记录 v2；显式默认值（模型空选择写法按 §6.2）；reactions 归档；空库/有旧数据路径；`pending` 启动优先重试与可恢复快照。
- 涉及文件：
  - `src/main/core/desktopPet/companionMigration.ts`
  - `src/shared/desktopCompanionContracts.ts`（记录类型扩展）
  - `src/main/core/floatingBallManager.ts`（记录写入、基线种子、恢复入口）
  - `tests/main/desktopCompanionMigration.test.ts`、`tests/main/desktopCompanionHost.test.ts`、`tests/main/desktopPetGeometry.test.ts`
- 验收：`pnpm vitest run tests/main/desktopCompanionMigration.test.ts tests/main/desktopCompanionHost.test.ts tests/main/desktopPetGeometry.test.ts`；`pnpm typecheck:node`
- 回滚：`desktopCompanionMigration.previous*` + `main-config.jsonc.bak-*`；代码回滚不自动撤销已写 L2。
- 冲突：与 B3/B6 共用 `floatingBallManager.ts`，必须串行。

### B3 写入队列与可见性派生（C1/C7）

- 范围：确认所有 L2 入口走 `runConfigRoute`；启用开关派生 `display` 写回；暂停/尺寸/位置/语音统一队列；未知 per-pet 字段保留用例。
- 涉及文件：
  - `resources/dsh-pet-cai.cjs`
  - `resources/desktop-pet-storage.cjs`（只在发现未包住的路由时补齐）
  - `src/main/core/floatingBallManager.ts`
  - `tests/main/desktopPetWriteQueue.test.ts`、`tests/main/desktopPetStorage.test.ts`、`tests/main/dshPetConfig.test.ts`
- 验收：`pnpm vitest run tests/main/desktopPetWriteQueue.test.ts tests/main/desktopPetStorage.test.ts tests/main/dshPetConfig.test.ts`；`pnpm typecheck:node`
- 回滚：仅代码回滚；已派生值可保留（由开关再次派生覆盖）。
- 冲突：与 B1 共用 cjs，与 B2/B6 共用 `floatingBallManager.ts`；必须串行在 B1、B2 之后。

### B4 AI 委托与门禁（C5/C6/C7）

- 范围：CAI 优先、standalone 只读回退；`getSettings/saveSettings` 代理；`balanceAuth`；删除 `automaticWhispers` 门禁；`aiReactions` 退役。
- 涉及文件：
  - `src/main/core/desktopPet/dshPetModelService.ts`
  - `resources/dsh-pet-cai.cjs`
  - `src/shared/desktopPetTypes.ts`
  - `tests/main/dshPetModelService.test.ts`、`tests/main/dshPetAiAdapter.test.ts`、`tests/main/dshPetAutomaticGeneration.test.ts`
- 验收：`pnpm vitest run tests/main/dshPetModelService.test.ts tests/main/dshPetAiAdapter.test.ts tests/main/dshPetAutomaticGeneration.test.ts`；`pnpm typecheck:node`
- 回滚：代码回滚；模型选择与凭据不动。
- 冲突：与 B1/B3 共用 cjs；必须串行在 B3 之后。

### B5 旧页只读与 `.migrated`（D4/D5）

- 范围：旧 dsh 设置页只读 + 引导跳转；`saveSettings` 只读拒绝；`standalone-ai.json` 成功后改名并只读。
- 涉及文件：
  - `resources/dsh-pet-cai.cjs`
  - `src/main/core/desktopPet/dshPetModelService.ts`
  - `tests/main/dshPetModelService.test.ts`、`tests/e2e/desktop-pet-companion.spec.ts`
- 验收：`pnpm vitest run tests/main/dshPetModelService.test.ts`；`pnpm exec playwright test tests/e2e/desktop-pet-companion.spec.ts --config=playwright.e2e.config.ts`；`pnpm typecheck:node`
- 回滚：代码回滚；若测试环境生成了 `.migrated`，仅把文件名改回（生产回滚同样只做改名）。
- 冲突：与 B4 共用 cjs 与 model service；必须串行在 B4 之后。

### B6 遗留文档退役与恢复入口（C6+）

- 范围：`desktop-pet-reactions` 标记 `retired`；`desktop-pet-companion.reviewsEnabled` 若保留“回顾”则保留开关，否则归档；设置页提供“恢复迁移前设置”。
- 前置：U1 拍板后才能进入“删除/退役旧小屁豚资产”部分；本批只做非破坏性归档与恢复入口。
- 涉及文件：`src/main/core/desktopPet/companionManager.ts`、`src/main/core/floatingBallManager.ts`、`internal-plugins/setting/src/views/DesktopCompanionSetting/*`、`tests/main/desktopCompanionHost.test.ts`
- 验收：`pnpm vitest run tests/main/desktopCompanionHost.test.ts`；`pnpm typecheck:web`
- 回滚：归档字段保留原文；恢复入口只还原 `previous*` 与 `.bak`。
- 冲突：与 B2/B3 共用 `floatingBallManager.ts`；可并行于 B4（文件不同），但不能先于 B3。

### B7 端到端验收

- 范围：空库、仅旧 LMDB、已有 L2 三种 fixture；旧页只读；可见性派生；未知字段保留。
- 涉及文件：`tests/e2e/dsh-pet.spec.ts`、`tests/e2e/desktop-pet-companion.spec.ts`、`tests/e2e/companion-todos.spec.ts`、必要 fixture。
- 验收：`pnpm test:e2e`；`pnpm typecheck`；`pnpm lint`
- 环境事实：源码 Electron 的 `isPackaged=true` 问题已修复，E2E 走开发分支，不打包；`companion-todos.spec.ts` 当前 2/2 通过。
- 回滚：无生产数据；测试数据目录隔离。

### 7.1 串并行关系

```
波次 1：B1 ∥ B2
波次 2：B3
波次 3：B4 ∥ B6（B6 仅非破坏部分）
波次 4：B5
波次 5：B7
```

必须串行的文件冲突：

- `resources/dsh-pet-cai.cjs`：B1 → B3 → B4 → B5。
- `src/main/core/floatingBallManager.ts`：B2 → B3 → B6。
- `src/main/core/desktopPet/dshPetModelService.ts`：B4 → B5。
- `internal-plugins/setting/.../companionDrafts.ts`：B1 独占；B6 只改视图，不改键定义。

---

## 8. 未决与风险

### 8.1 未决项（2 项）

| 编号 | 未决内容                                                                                         | 阻塞范围                | 当前处理                                                     |
| ---- | ------------------------------------------------------------------------------------------------ | ----------------------- | ------------------------------------------------------------ |
| U1   | 旧小屁豚退役范围：`desktop-pet-reactions`、旧 `desktopPet` 字段、旧资源与设置页是否删除/保留多久 | B6 的删除部分、版本清理 | 本契约只归档、不删除；`desktop-pet-reactions` 冻结并保留原文 |
| U2   | dsh-pet 素材/形象为非商用 + CC BY-NC-SA，商业化分发路径未决                                      | 打包、发布、商店上架    | 不影响本地开发；发布前必须单独拍板                           |

### 8.2 审计风险 R1–R13 收敛

编号沿用“配置双轨审计”风险清单；描述为本契约采用的口径。

| 风险                       | 收敛条款                                                                       | 批次     | 残余                                         |
| -------------------------- | ------------------------------------------------------------------------------ | -------- | -------------------------------------------- |
| R1 可见性双轨              | 开关唯一真相 + `display` 派生写回                                              | B3       | 引擎菜单瞬态可在一次启动内短暂不一致         |
| R2 尺寸双轨                | 旧预设映射 228/341/455，显式写入并删除 `sizePercent`                           | B2       | 多屏 DPI 需实机 dry-run                      |
| R3 坐标双轨                | 运行时按 workArea 夹取换算，不硬编码                                           | B2       | 负坐标/多屏边界需实机验证                    |
| R4 身份常量与多宠物        | `petId` 语义改为当前实例 id，必须存在于 `pets[]`                               | B2       | 无多宠物样本，需 fixture                     |
| R5 `aiReactions` 假门禁    | 字段退役、接受并忽略；碎碎念改由 `whisperEnabled` 控制                         | B4       | 旧第三方调用方可能仍发送该字段，按忽略处理   |
| R6 模型/凭据双轨（含 C6+） | CAI provider store 唯一；standalone 只读回退；reactions ref 归档               | B2/B4/B5 | 回退期间可能仍显示旧模型名                   |
| R7 碎碎念旧键              | 只认 `whisperEnabled` + `eventsRefreshSec.whisper`；`automaticWhispers` 不读取 | B4       | 其他用户旧键分布无法验证，按存在性逐项判断   |
| R8 前后端白名单漂移        | 单一来源注入 cjs；`trayEnabled` 从可编辑面移除                                 | B1       | 需 drift 测试防回归                          |
| R9 静默迁移跳过            | 记录驱动 + `reason` + 结构化日志                                               | B2       | 旧库无记录，首次运行才会补齐                 |
| R10 空库/首次启动默认      | `no-legacy` 记录 + 显式基线，先于引擎启动                                      | B2       | 需空库 fixture 验证                          |
| R11 默认值跳变             | 6.2 显式覆盖表，禁止模板默认生效                                               | B2       | 无旧值用户使用 341 基线，需产品确认观感      |
| R12 无回滚记录             | 无条件写 `previous*`；迁移前 `.bak`；失败保持 `pending` 且下次启动优先重试     | B2       | LMDB 人工备份已落后，不能作为回滚依据        |
| R13 明文凭据复制/泄露      | 原地复用，禁止读写值/复制/日志；只暴露 `hasKey`                                | B2/B4/B5 | 静态明文存储本身仍是已知风险，需后续加密方案 |

### 8.3 验收摘要

放行必须同时满足：

1. `pnpm typecheck`、`pnpm lint`、相关 `vitest` 全绿。
2. 迁移 fixture 覆盖第 6.3 节 A–G 场景，且空库启动不产生模型/余额请求。
3. `pending` 记录在下次启动时优先重试校验；失败时仍有可恢复快照，且不会被 `preserved-existing` 静默覆盖。
4. `chatModel` / `whisperModel` 的空选择写为 `{provider:'', model:''}`，保存不被 `modelSelectionValid` 拒绝。
5. 未知 per-pet 字段保存后仍在。
6. 旧页任何保存入口均返回只读错误，且不产生文件写入。
7. 可见性开关关闭后，引擎 `display` 派生为 `none`；重新开启恢复 `desktop`。
8. 日志、IPC 响应、迁移记录中不出现任何凭据值。
