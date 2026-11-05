# 桌面伙伴迁移抽样（M2 前置）

- 抽样日期：2026-11-04
- 抽样性质：只读。所有 LMDB 均在 `%TEMP%` 副本上以 `readOnly` 打开；未在 `~/.cai-tools`、`~/.ztools`、`~/.dsh` 或任何 dsh-pet 数据目录写入、改名、删除。
- 样本范围：1 台 Windows 设备、1 个当前 CAI 数据根、3 份历史 LMDB 备份快照。
- 字段依据：[desktop-companion-field-inventory.md](./desktop-companion-field-inventory.md)（M0）。

## 1. 结论

### 1.1 抽样是否可用

**部分可用**：

- **可用于验证宿主侧（L4）与模型/凭据假设**：`desktopPet` 旧字段、`floatingBallPosition`、`desktop-pet-companion`、`desktop-pet-reactions`、`desktop-pet-runner`、模型清单与凭据存在性都拿到了真实值。
- **不能用于验证 dsh-pet 运行时数据（L2/L3/L5）**：`<data root>/desktop-pet` 整个目录不存在，没有 `main-config.jsonc`、`main-config.json`、`standalone-ai.json`、`todos.json`、`memory.json`、图片或日志。
- **不能用于验证多宠物实例**：没有任何 `pets[]` 落盘，实际实例数为 0。
- **不能用于验证待办/记忆量级**：对应文件不存在，条数、坏 JSON、重复项均无样本。
- **不能用于验证键变体分布**：`automaticWhispers`、`whisperIntervalSec` 等 L5 旧键没有真实数据。

因此本报告可以支撑“宿主字段如何迁入 dsh-pet”和“模型/凭据不得复制”的结论；**不能**支撑“旧 L2/L3/L5 键已覆盖多少用户”“多宠物 id 是否冲突”“待办/记忆是否损坏”的泛化结论。

### 1.2 迁移假设是否成立

总体成立，但有三处必须修正：

1. **C6 需要扩展**：`desktop-pet-reactions` 是清单 L4 未列出的第 8 个宿主文档，且其 `modelRef` 非空，指向当前仍然存在的 `mimo-v2.6-flash`。`desktop-pet-companion.modelRef` 则为空。不能把“modelRef 已无写入方”简单理解为“所有 modelRef 都为空”。
2. **当前迁移守卫会把这位用户判成“已迁移”，从而不留下回滚记录**：`migrateDesktopCompanionSettings` 在 `petId === 'dsh-pet'` 时直接返回 `changed: false`（`src/main/core/desktopPet/companionMigration.ts:29`）。该用户当前正是 `petId = 'dsh-pet'`，所以三份备份与当前库里都没有 `desktopCompanionMigration`。**“迁移后可凭记录回滚”的假设在当前数据上不成立**。
3. **L5 路径要按 CAI 的 `home` 修正**：上游 `createStandaloneAi(options.home)` 实际读取 `<home>/dsh-pet/standalone-ai.json`（`vendor/dsh-pet/src/standalone/ai-storage.ts:52-57`），CAI 传入的 `home` 是 `<data root>/desktop-pet`，不是 `~/.dsh`。本机两个位置都不存在该文件，但迁移脚本不能再去探测 `~/.dsh/dsh-pet`。

另有一项高风险事实：**设备库中存在 1 条明文 API key**（位置与风险见 §3.6），迁移脚本不得读取、复制、打印或迁移该值。

## 2. 数据定位与抽样方法

### 2.1 代码依据

| 目标             | 代码位置                                            | 结论                                                                    |
| ---------------- | --------------------------------------------------- | ----------------------------------------------------------------------- |
| CAI 数据根       | `src/main/core/appData/appDataPaths.ts`             | `%USERPROFILE%\.cai-tools`；本次 `ZTOOLS_DATA_ROOT` 未设置              |
| LMDB 设备库      | `<data root>/lmdb/device`                           | 运行时真实路径                                                          |
| LMDB 默认账户库  | `<data root>/lmdb/accounts/default`                 | 运行时真实路径                                                          |
| dsh-pet 运行时根 | `src/main/core/desktopPet/dshPetRuntime.ts:87`      | `<data root>/desktop-pet`                                               |
| dsh-pet 用户配置 | `vendor/dsh-pet/src/standalone/options.ts:71-78`    | `<home>/dsh-pet/main-config.jsonc`，兼容旧 `main-config.json`           |
| dsh-pet 独立模型 | `vendor/dsh-pet/src/standalone/ai-storage.ts:52-57` | `<home>/dsh-pet/standalone-ai.json`                                     |
| 待办             | `vendor/dsh-pet/src/host/todo/store.ts:15`          | `<home>/dsh-pet/todos.json`                                             |
| 记忆             | `vendor/dsh-pet/src/host/plugin/chat-memory.ts:54`  | `<home>/dsh-pet/memory.json`                                            |
| 凭据归属         | `src/main/core/storage/storageRouting.ts`           | `ZTOOLS/local-ai-provider-credentials` 未列入账户精确键，按前缀落设备库 |

`~/.dsh` 只被上游独立模式使用；CAI 不把 `DSH_HOME` 指向它（`resources/dsh-pet-cai.cjs:97-100`），因此**不应把 `~/.dsh/dsh-pet` 当成 CAI 迁移来源**。`~/.ztools` 属于原版数据，按本地方案约定不自动导入，本次仅确认其中没有 `desktopPet` 字段。

### 2.2 抽样方法

1. 将 `~/.cai-tools/lmdb/device`、`~/.cai-tools/lmdb/accounts/default` 和三份备份的对应库复制到 `%TEMP%\cai-lmdb-sample-*`、`%TEMP%\cai-backup-sample-*`。
2. 用 `lmdb.open({ readOnly: true, encoding: 'string' })` 只读打开副本；枚举 `main` 库键，解析相关文档。
3. 对含凭据的文档只输出结构、键名、条数和 `hasKey` 布尔值；任何疑似 key/token/secret/password 的键和值都替换为 `<REDACTED>`。
4. 对 `~/.cai-tools/Local Storage/leveldb`、`~/.cai-tools/Partitions`、`~/.ztools/Local Storage/leveldb` 的 13 个 `.log/.ldb` 文件做二进制关键词扫描（`desktopPet|dsh-pet|floatingBall|petId|aiReactions|desktopCompanion`），结果为 0 命中。
5. 未读取账户库中剪贴板、AI 助手会话等无关文档内容，只枚举键名和数量。

### 2.3 样本量

| 项目               | 数量                                                                       |
| ------------------ | -------------------------------------------------------------------------- |
| 当前设备库文档     | 21（其中与桌宠相关 5 个）                                                  |
| 当前账户库文档     | 237（仅解析 `ai-models`、`ai-helper/selected_model`）                      |
| 备份快照           | 3（`20261031-logo-local22`、`20261031-020451-685`、`20261102-005108-124`） |
| LevelDB 文件扫描   | 13，0 命中                                                                 |
| dsh-pet 运行时文件 | 0                                                                          |
| 待办/记忆文件      | 0                                                                          |
| 模型               | 1 个 provider、2 个模型                                                    |
| 明文凭据条目       | 1（未输出值）                                                              |

## 3. 关键发现

### 3.1 `desktopPet` 实际值与默认值的差异

当前 `settings-general.data.desktopPet`：

```json
{
  "version": 1,
  "mode": "pet",
  "petId": "dsh-pet",
  "size": "small",
  "paused": false,
  "aiReactions": false,
  "lookEnabled": false
}
```

三份备份的值：

| 字段          | 2026-10-31 ×2     | 2026-11-02        | 当前 2026-11-03/04 | 当前规范化默认 | 判断                                                               |
| ------------- | ----------------- | ----------------- | ------------------ | -------------- | ------------------------------------------------------------------ |
| `mode`        | `pet`             | `pet`             | `pet`              | `pet`          | 未变，可丢弃                                                       |
| `petId`       | `builtin-default` | `builtin-default` | `dsh-pet`          | `dsh-pet`      | 11/2 后发生变化；两个值都是旧常量，必须按旧标识迁移，不可当实例 id |
| `size`        | `small`           | `small`           | `small`            | `medium`       | 非默认值；必须映射到引擎画布宽度                                   |
| `paused`      | `false`           | `false`           | `false`            | `false`        | 未变；它属于运行时状态，不是配置键                                 |
| `aiReactions` | 不存在            | 不存在            | `false`            | `false`        | 11/2 后由规范化补入；无真实 AI 反应数据                            |
| `lookEnabled` | `false`           | `false`           | `false`            | `false`        | 固定关闭，可丢弃                                                   |

**真正被用户改过、且有跨备份证据的字段**：`floatingBallPosition`（见 §3.2）。`size='small'` 相对当前默认 `medium` 是非默认值，但无法证明是用户主动选择还是旧版本默认；迁移必须按旧值处理。

### 3.2 坐标与开关

| 字段                             | 值                                            | 证据                                                                   |
| -------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------- |
| `floatingBallEnabled`            | `true`                                        | 三份备份及当前均为 true；当前默认 false，说明至少被启用过              |
| `floatingBallPosition`           | 备份 `{x:1270,y:620}` → 当前 `{x:1176,y:515}` | 位置在 11/2 后发生变化，是本次样本中唯一可确证的“用户改动”             |
| `floatingBallDoubleClickCommand` | `"AI助手"`                                    | 三份备份及当前一致，非本次迁移范围                                     |
| `desktop-pet-runner-position`    | `{version:1,x:426,y:474}`                     | 独立的跑酷窗口坐标，与桌宠坐标不同源，**不要迁移到 `pets[].position`** |

旧坐标只有全局像素 `x/y`，没有 `corner/marginX/marginY`；旧 `size` 只有 `small/medium/large` 预设，没有数值画布宽度。C3 的“坐标双轨”假设成立。

### 3.3 其他宿主文档

| 文档                                 | 当前值                                                      | 代码读取方                 | 结论                                                                       |
| ------------------------------------ | ----------------------------------------------------------- | -------------------------- | -------------------------------------------------------------------------- |
| `ZTOOLS/desktop-pet-companion`       | `{version:1, modelRef:"", reviewsEnabled:true}`，`_rev=1`   | `companionManager.ts` 读取 | 有读取、无写入痕迹；`modelRef` 为空，不能作为模型迁移来源                  |
| `ZTOOLS/desktop-pet-reactions`       | `{version:1, enabled:true, modelRef:"3894cd66…"}`，`_rev=7` | **全仓库无引用**           | 清单遗漏的第 8 个 L4 文档；孤儿数据，但 `modelRef` 指向仍存在的 flash 模型 |
| `ZTOOLS/desktop-pet-runner`          | `{version:1, bestDistance:5466}`，`_rev=6`                  | 跑酷功能                   | 独立功能，保留在 L4，不迁入 dsh-pet 配置                                   |
| `ZTOOLS/desktop-pet-runner-position` | `{version:1,x:426,y:474}`，`_rev=12`                        | 跑酷功能                   | 同上                                                                       |

`desktop-pet-reactions` 在 `src`、`vendor`、`patches` 中均无匹配（`Grep` 结果为空）；`git log -S "desktop-pet-reactions" -- src` 也没有提交记录。它是旧“小屁豚”时期的遗留文档。

### 3.4 多宠物实例

**实际 `pets[]` 数量：0。** 没有 L2 用户配置，也没有 `pet/<id>` 目录，因此无法统计实例 id、`size`/`position`/`display` 的真实形态。

代码侧只能确认：

- 旧宿主 `petId` 类型被限定为 `'builtin-default' | 'dsh-pet'`（`src/shared/desktopPetTypes.ts:25`）。
- 当前规范化会把 `petId` 强制写成 `'dsh-pet'`（同文件 `:98-105`）。
- 上游默认模板的实例 id 是 `'main'`（`vendor/dsh-pet/assets/config.jsonc:247`）。

也就是说，**旧 `petId` 与引擎实例 id 不是同一命名空间**；C4 的常量冲突风险成立，但本样本没有多宠物数据可用于验证冲突表现。

### 3.5 待办与记忆

**0 个文件、0 条记录。** `<data root>/desktop-pet` 不存在，`todos.json`、`memory.json` 均不存在；没有坏 JSON 或重复项可报告。

代码行为参考：记忆 JSON 解析失败时只记日志并按空记忆处理，不改写源文件（`vendor/dsh-pet/src/host/plugin/chat-memory.ts:59-60`）；待办采用单文件原子写。迁移脚本不应主动创建空文件，也不应“修复”用户已有的坏文件。

### 3.6 模型与凭据

| 项目                                          | 事实                                                                                                               | 风险/说明                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| 账户库 `ZTOOLS/ai-models`                     | 1 个 provider：`mimo`（id 前缀 `7db0c8a8…`），`apiFormat=openai-responses`；provider 对象内 **没有** `apiKey` 字段 | 模型配置与凭据分离                                                |
| 模型                                          | `mimo-v2.6-flash`（ref 前缀 `3894cd66…`）、`mimo-v2.6-pro`（ref 前缀 `7110394d…`）                                 | 两个模型都可用                                                    |
| AI 助手选择                                   | `PLUGIN/ai-helper/selected_model` = `"mimo - mimo-v2.6-pro"`                                                       | 与桌宠选择无直接关系                                              |
| 设备库 `ZTOOLS/local-ai-provider-credentials` | `data.keys` 下 1 个 provider 条目，值为非空字符串                                                                  | **明文 API key，高风险**；只报告位置与存在性，不输出值            |
| `standalone-ai.json`                          | 不存在                                                                                                             | 无独立模型、无独立 key、无 `automaticWhispers/whisperIntervalSec` |
| `desktop-pet-companion.modelRef`              | 空字符串                                                                                                           | 不应导入                                                          |
| `desktop-pet-reactions.modelRef`              | 指向 `mimo-v2.6-flash`（`3894cd66…`）                                                                              | 语义是旧“AI 反应”，不是聊天/碎碎念模型；不应导入                  |

结论：

- 凭据已经是设备级、与模型配置分离的形态，**迁移不得新建 provider、不得复制 key、不得把 key 写进 `standalone-ai.json` 或 `main-config.jsonc`**。
- `desktop-pet-reactions.modelRef` 非空这一事实，修正了清单 C6 的表述；迁移若把该 ref 当聊天模型，会让桌宠意外使用 flash，而用户当前 AI 助手选择是 pro。

### 3.7 缺失数据清单

| 期望位置                                                | 场景             | 实际             |
| ------------------------------------------------------- | ---------------- | ---------------- |
| `<data root>/desktop-pet/`                              | dsh-pet 运行时根 | 不存在           |
| `<data root>/desktop-pet/dsh-pet/main-config.jsonc`     | L2 用户配置      | 不存在           |
| `<data root>/desktop-pet/dsh-pet/main-config.json`      | L2 旧文件名      | 不存在           |
| `<data root>/desktop-pet/dsh-pet/standalone-ai.json`    | L5 独立模型      | 不存在           |
| `<data root>/desktop-pet/dsh-pet/todos.json`            | 待办             | 不存在           |
| `<data root>/desktop-pet/dsh-pet/memory.json`           | 记忆             | 不存在           |
| `<data root>/desktop-pet/dsh-pet/images/`、`pet/`、日志 | 素材/日志        | 不存在           |
| `~/.dsh/dsh-pet/*`                                      | 独立模式误放位置 | 不存在           |
| LevelDB / localStorage                                  | 旧界面偏好       | 13 个文件 0 命中 |

补充推断：上游在创建 AI 服务时会 `mkdirSync(<home>/dsh-pet)`（`vendor/dsh-pet/src/standalone/ai-storage.ts:52-55`）。该目录连 `dsh-pet` 子目录都不存在，说明 **dsh-pet 运行时在本机的 CAI 下未完成过一次启动并走到 AI 服务创建阶段**；不能据此推断其它机器也没有数据。

## 4. 对清单假设的验证结论

| 假设                                       | 本样本证据                                                                                           | 结论                                                                     |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| C1 `display` 与 `floatingBallEnabled` 双轨 | 旧配置无 `display`；`floatingBallEnabled=true` 稳定存在                                              | 成立，迁移时必须由宿主开关派生一次，不能沿用 L1 默认 `both`              |
| C2 `size` 双轨                             | 旧 `size='small'`，无数值画布宽度；L1 默认 `462`                                                     | 成立，必须映射；当前应迁为 `228`（见 §5.2）                              |
| C3 坐标双轨                                | 旧全局 `{x,y}`；引擎要 `corner/marginX/marginY`                                                      | 成立，必须换算并夹取；不能硬编码当前值                                   |
| C4 宠物身份常量                            | 备份为 `builtin-default`，当前为 `dsh-pet`；引擎默认 id 为 `main`                                    | 成立，且旧值有两种；旧 `petId` 不得作为实例 id                           |
| C5 `aiReactions`                           | 字段存在且为 `false`，无写入方                                                                       | 成立；应退役，不映射为碎碎念开关                                         |
| C6 模型/凭据                               | companion `modelRef` 空；reactions `modelRef` 非空且指向 flash；设备库有明文 key；无 standalone 文件 | **部分成立，需修正**：存在第二个遗留 ref，且凭据必须在原地复用、不得复制 |
| C7 碎碎念旧键                              | `automaticWhispers/whisperIntervalSec` 在 LMDB、文件、LevelDB 中均无出现                             | **无法验证分布**，只能确认本用户没有                                     |
| C8 前后端白名单                            | 与用户数据无关，本样本不涉及                                                                         | **无法从数据验证**，继续以代码为准                                       |
| L2/L3 旧键变体                             | 无任何 L2/L3 文件                                                                                    | **无法验证**                                                             |
| 多宠物 id 冲突                             | 无 `pets[]`                                                                                          | **无法验证**                                                             |
| 待办/记忆损坏/重复                         | 无文件                                                                                               | **无法验证**                                                             |
| 迁移记录可回滚                             | 当前与三份备份均无 `desktopCompanionMigration`                                                       | **不成立**，需在 M2 修复守卫并新增档案                                   |

## 5. 对迁移脚本的具体要求

### 5.1 数据源与覆盖规则

1. **只读来源优先级**：L2/L3 用户配置 > L1 内置默认 > L4 宿主设置。L4 只在目标引擎配置缺失时作为种子。
2. **绝不覆盖已有 L2/L3**：若 `main-config.jsonc` 已存在，只做 `preserved-existing` 标记，不修改 `pets[]`、位置、大小、模型；需要修正时必须由用户在设置页显式操作。
3. **不跨数据根探测**：只处理 `<data root>/desktop-pet`；不读取 `~/.dsh/dsh-pet`、不读取 `~/.ztools`、不做原版数据自动导入。
4. **只处理当前账户**：模型 ref 在账户库解析；解析不到时清空选择并回落 CAI 当前模型，不得跨账户猜测。

### 5.2 必须迁移的键

| 旧来源                 | 新目标                                  | 规则                                                                                                                      | 本样本结果                          |
| ---------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `desktopPet.size`      | `pets[0].size`                          | `small→228`、`medium→341`、`large→455`（沿用 `legacyCompanionGeometry` 的 96/144/192 画框换算）；写入后删除 `sizePercent` | `small → 228`                       |
| `floatingBallPosition` | `pets[0].position`                      | 用 `screen.getDisplayMatching(旧 bbox).workArea` 夹取，再转成相对主屏原点的 `top-left` `marginX/marginY`；不硬编码        | 需运行时计算；不可直接写 `1176/515` |
| `floatingBallEnabled`  | `pets[0].display`                       | `true → "desktop"`，`false → "none"`；迁移只派生一次，之后宿主开关是唯一写入方                                            | `desktop`                           |
| `desktopPet.paused`    | 宿主运行时状态                          | 不写入 L2；启动时恢复暂停态                                                                                               | `false`                             |
| 旧 `desktopPet.petId`  | `desktopCompanionMigration.targetPetId` | 只作为迁移输入；不得写成 `pets[].id`；目标实例 id 优先沿用已有 `pets[].id`，否则用 `main`                                 | 旧值 `dsh-pet` 不进入配置           |

### 5.3 可以丢弃/归档的键

| 键/文档                                              | 处理                                           | 理由                                     |
| ---------------------------------------------------- | ---------------------------------------------- | ---------------------------------------- |
| `desktopPet.mode`                                    | 丢弃                                           | 恒为 `pet`，新引擎无球/宠切换            |
| `desktopPet.aiReactions`                             | 归档，不映射                                   | 无真实 AI 反应数据；不得自动打开碎碎念   |
| `desktopPet.lookEnabled`                             | 丢弃                                           | 固定 `false`，无迁移价值                 |
| `desktopPet.version`                                 | 丢弃                                           | 旧宿主 schema 版本                       |
| `desktop-pet-reactions` 整份                         | 归档，标记 retired                             | 全仓库无读取方；其 `modelRef` 语义已失效 |
| `desktop-pet-companion.modelRef`                     | 丢弃                                           | 当前为空；无可靠模型来源                 |
| `desktop-pet-companion.reviewsEnabled`               | 若 M2 保留“回顾”功能则保留为功能开关；否则归档 | 当前有读取方，不能静默删除               |
| `desktop-pet-runner` / `desktop-pet-runner-position` | 留在 L4，不迁移                                | 独立跑酷功能，与桌宠位置/尺寸不同源      |

### 5.4 默认值策略与会冲突项

新建 L2 时不能直接复制 L1 默认模板，必须覆盖以下项：

| 键                       | L1 默认                   | 本用户旧值                 | 必须覆盖为                   | 原因                                                   |
| ------------------------ | ------------------------- | -------------------------- | ---------------------------- | ------------------------------------------------------ |
| `pets[0].size`           | `462`                     | `small`                    | `228`                        | 否则桌宠宽度约为旧视觉的 2 倍                          |
| `pets[0].display`        | `both`                    | `floatingBallEnabled=true` | `desktop`                    | 避免出现没有消费方的 web 端显示                        |
| `pets[0].position`       | `top-right / 24 / 100`    | `{1176,515}`               | 迁移换算值                   | 否则跳到右上角                                         |
| `pets[0].whisperEnabled` | `true`                    | `aiReactions=false`        | `false`                      | 旧用户未启用 AI 反应；不得默认产生模型调用             |
| `pets[0].balanceEnabled` | `true`                    | 无独立余额配置             | `false`                      | 本机无 standalone 余额凭据，开启只会轮询失败           |
| `chatModel`              | `{provider:"", model:""}` | 无桌宠模型                 | `{provider:"cai", model:""}` | 显式走 CAI，避免未来出现 standalone 文件后误走独立模型 |
| `whisperModel`           | `{provider:"", model:""}` | 无桌宠模型                 | `{provider:"cai", model:""}` | 同上                                                   |

不建议在迁移中主动改写的默认项：`pets[0].name`、`id`（沿用模板/已有值）、`workStatusEnabled`、`fixedEnabled`、`trayEnabled`、`physics`、`font`、`confineToScreen`。它们在本样本中没有旧值冲突，且 CAI 的运行参数已限制托盘等宿主能力。

### 5.5 模型与凭据规则

1. **禁止读取/打印/复制** `ZTOOLS/local-ai-provider-credentials` 的值；迁移日志只允许出现 `hasKey: true/false`。
2. **禁止新建 provider**；桌宠通过 `DshPetModelService` 复用现有 CAI provider（本样本 `7db0c8a8…`）。
3. **禁止把 `desktop-pet-reactions.modelRef` 导入**为聊天/碎碎念模型；该 ref 指 flash，而当前聊天选择是 pro。
4. `desktop-pet-companion.modelRef` 为空时，不要猜模型；写入 `provider:"cai"`、`model:""`，由运行时按当前选择解析。
5. 若未来存在 `standalone-ai.json`，只允许读取 `model` 名称用于兼容展示；**忽略 `apiKey`、`baseUrl`、余额配置**，且不得改写或删除该文件。
6. 模型 ref 若在当前账户不存在，清空并回落，不得跨账户或跨设备查找。

### 5.6 写入顺序、幂等与校验

1. 预检：确认数据根、L2 是否存在、`pets[]` 数量、旧 `desktopPet` 是否存在；输出 dry-run 报告。
2. 归档：先写 `desktopCompanionMigration`（`previousDesktopPet`、`previousPosition`、`previousFloatingBallEnabled`、`geometryStatus:'pending'`、`targetPetId`）。**即使 `petId === 'dsh-pet'` 也必须写**，除非已存在有效记录或已确认 `preserved-existing`。
3. 写 L2：先复制 `main-config.jsonc` 为 `main-config.jsonc.bak-<timestamp>`，再写临时文件，校验 JSONC 可解析后原子 `rename`。
4. 校验：重新读取 `/config` 或文件，核对 `pets[0].size/position/display/whisperEnabled/balanceEnabled` 与 `chatModel/whisperModel`；不一致则恢复 `.bak`，记录保持 `pending`。
5. 成功：把记录改为 `geometryStatus:'applied'`，保留 `previous*` 不清理。
6. 幂等：已有 `applied` 记录或已有用户 L2 时直接返回；重复运行不得再次缩放宽高、不得再次偏移坐标。
7. 多宠物：只对 `targetPetId` 对应实例生效；找不到或存在多个候选时跳过并告警，禁止默认改 `pets[0]`。
8. 日志：只记录字段名、存在性、映射前后值（坐标可记录，凭据永不出现在日志）。

## 6. 回滚策略

### 6.1 当前回滚点现状

| 回滚点                                | 是否存在   | 问题                                                                         |
| ------------------------------------- | ---------- | ---------------------------------------------------------------------------- |
| `desktopCompanionMigration.previous*` | **不存在** | 当前 `petId='dsh-pet'` 触发提前返回；三份备份也没有该记录                    |
| L2 `.bak`                             | 不存在     | L2 文件本身还不存在                                                          |
| LMDB 备份目录                         | 存在 3 份  | 最新为 `20261102-005108-124`；设备库在 11/3 22:30 已变化，**备份已落后一天** |
| 代码自动备份                          | 未发现     | 仓库中没有任何引用 `cai-tools-backups` 的代码，备份是人工产物，不能依赖      |

### 6.2 M2 必须提供的回滚点

1. **L2 预映像**：写入前复制 `main-config.jsonc`（若存在）为 `.bak-<ISO8601>`；回滚时删除新文件并还原 `.bak`。
2. **文档级档案**：`desktopCompanionMigration` 必须无条件保存旧值；这是唯一能证明“用户原设置是什么”的应用内记录。
3. **运行前快照**：迁移开始前对 `lmdb/device` 的 `settings-general` 做一次文档级复制（写到一个专用归档文档或 JSON 文件）；不要求整库复制，但必须可还原该文档。
4. **失败语义**：L2 写入失败或校验失败 → 还原 `.bak`，记录保持 `pending`，下次可重试；不要写 `applied`。
5. **用户可见恢复**：设置页提供“恢复迁移前设置”，只还原 `previous*` 与 `.bak`，不触碰待办、记忆、凭据、模型。

## 7. 无法验证项与风险

| 项目                                                                                  | 状态                      | 风险                                                                                                                          |
| ------------------------------------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| L2/L3/L5 旧键变体（`automaticWhispers`、`whisperIntervalSec`、`eventsRefreshSec` 等） | 无文件，无法统计          | 若其它用户有文件，本样本的“可丢弃”判断不适用；迁移脚本仍须按字段是否存在逐项判断                                              |
| 多宠物 `pets[]`、id 冲突、逐实例 `size/position/display`                              | 0 数据                    | C4 的实际冲突表现未知；必须补多宠物 fixture                                                                                   |
| 待办/记忆条数、坏 JSON、重复                                                          | 0 数据                    | 解析失败策略未在真实数据上验证                                                                                                |
| 旧 localStorage 偏好                                                                  | 13 个 LevelDB 文件 0 命中 | 低风险，但不能证明压缩块中绝对没有                                                                                            |
| 明文凭据                                                                              | 1 条，位置明确            | **高风险**：静态明文存储；M2 只能原地复用，不能复制/导出/打日志                                                               |
| 默认尺寸跳变                                                                          | 462 vs 228                | 迁移若漏掉 `size` 会明显放大桌宠，属可见回归                                                                                  |
| 默认碎碎念/余额                                                                       | L1 为 true                | 若忘记覆盖，可能产生无效模型/余额轮询；本用户无 standalone 凭据，碎碎念还受 L5 `automaticWhispers=false` 兜底，但不应依赖兜底 |
| 备份新鲜度                                                                            | 最新备份早于当前设备库    | 直接整库回滚会丢掉 11/3 之后的变化                                                                                            |
| 坐标换算                                                                              | 未在真实多屏/DPI 下运行   | 当前只做了静态公式核对，最终 `marginX/marginY` 需 dry-run 实机确认                                                            |
| macOS/Linux                                                                           | 未抽样                    | 路径与工作区 API 差异未验证                                                                                                   |
| `desktop-pet-reactions` 语义                                                          | 无代码引用                | 若未来恢复该功能，需要新的字段设计，不能复用旧 `modelRef`                                                                     |

## 8. 一句话给 M2 的实施建议

先把 `migrateDesktopCompanionSettings` 的“`petId==='dsh-pet'` 即视为已迁移”改成“以迁移记录和 L2 是否存在为准”，再在同一个迁移事务里完成 `size/position/display` 三个可见字段的换算，并把 `whisperEnabled/balanceEnabled` 显式关掉、模型显式指向 `cai`；凭据保持原地不动。这样本样本用户才会真正从“旧的 small 桌宠 + 右下角坐标”平滑过渡到 dsh-pet，而不是突然得到一只 462 宽、默认碎碎念、位于右上角的新宠物。
