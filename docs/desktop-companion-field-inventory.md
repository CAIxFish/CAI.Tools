# 桌面伙伴融合 · M0 字段与 API 清单

> 状态：M0 交付（字段 / 接口盘点完成，未进入实现）
> 上游基线：dsh-pet `0.4.0`（锁定文件 `vendor/dsh-pet.lock.json`）
> 本地补丁：`patches/dsh-pet/` 共 9 个（编号 0001–0009；任务描述里的“8 个”与实际文件数不符）
> 交付范围：M2（对话 / 模型 / 余额无损迁入）开工前置
> 生成方式：只读扫描。未修改 `vendor/dsh-pet`、`patches/`、`src/main/**`、测试文件，未执行任何 git 写操作

> **归档说明（2026-11-04，B6）**：本文是 M0 盘点快照，不代表当前实现契约。字段归并、旧值归档与退役结论以 [`desktop-companion-config-contract.md`](./desktop-companion-config-contract.md) §4.5、§6.4 为准；本文中“旧接口仍可写”“建议归并方向”等描述凡与契约冲突，均已标注“已归档/已由契约取代”，仅保留作为历史证据，不得据此实现。

## 0. 结论

> 已归档：第 1、3 条是盘点时的事实，不是当前契约。旧 `desktopPet`、`desktopPetCompanion`、`desktop-pet-reactions` 的最终处理以契约 §4.5、§6.4 为准。

1. **清单完整**：`vendor/dsh-pet/assets/config.jsonc` 导出 82 个规范化字段路径（108 个具体路径，其中 27 个 `memes` 图片键折叠为 `memes.*`），与本文第 3 节逐项一致，**双向差集均为 0**。另有 2 个“代码支持、默认配置未出现”的字段单列在第 4 节。
2. **接口无遗漏**：`vendor/dsh-pet/src/host/routes` 下 23 个 `.ts` 文件（15 个业务路由模块 + 4 个 config 子模块 + 4 个基础设施文件），对账为 **54 条路由**，逐条登记于第 7 节。
3. **发现 8 处“两套配置逻辑”候选冲突**：7 处同一语义在两处持有配置键（显示开关、尺寸、位置、宠物身份、AI 反应、模型与凭据、碎碎念周期），另有 1 处前后端校验白名单双轨。详见第 8 节。

## 1. 统计

| 项目                                | 数量                               |
| ----------------------------------- | ---------------------------------- |
| 规范化字段路径（清单 A）            | 82                                 |
| 具体字段路径（含 `memes.*` 展开）   | 108                                |
| `memes` 动态图片键                  | 27                                 |
| 代码支持但默认配置未出现（清单 A2） | 2                                  |
| 独立模式 AI 设置（清单 B）          | 10（另有 2 个不落盘视图/补丁字段） |
| CAI 宿主侧设置（清单 C）            | 7                                  |
| 路由条目                            | 54                                 |
| 路由文件                            | 23                                 |
| 双轨冲突点                          | 8（7 处键/语义 + 1 处白名单双轨）  |

补充口径说明：

- “规范化字段路径”指把数组折叠为 `[]`、把 `memes` 的动态图片名折叠为 `memes.*`、不单列纯对象容器之后的集合；这是本清单与验收脚本共同使用的唯一口径。
- “路由条目”按“路径 + 方法”计数；`/todos/<id>` 这类同路径多方法按方法分行。
- 冲突计数只统计**同一语义存在两个可写配置键**（或两套校验白名单）的情况；仅“宿主持久化状态被引擎读取”的重叠不计入（见第 8 节“观察项”）。

## 2. 口径约定

### 2.1 配置层级

| 代号 | 文件 / 存储                                                                                     | 说明                                                                  |
| ---- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| L1   | `vendor/dsh-pet/assets/config.jsonc`                                                            | 内置默认，只读，合并基线                                              |
| L2   | `~/.dsh/dsh-pet/main-config.jsonc`（CAI 下为 `<数据根>/desktop-pet/dsh-pet/main-config.jsonc`） | 用户主配置，可编辑层；JSONC 允许注释                                  |
| L3   | `.../dsh-pet/pet/<entry>-config.jsonc`                                                          | 种类 / 文件宠物配置，可覆盖顶层“全局默认键”                           |
| L4   | CAI LMDB `ZTOOLS/` 设置文档                                                                     | 宿主侧设置（开关、暂停、旧版字段、迁移记录），不写入 dsh-pet 配置文件 |
| L5   | `<DSH_HOME>/dsh-pet/standalone-ai.json`                                                         | dsh-pet 独立模式 AI 设置，含明文 `apiKey`；CAI 内不对外暴露           |

合并规则（`vendor/dsh-pet/src/host/config/merge.ts`）：内置默认 → 用户层 / 种类层覆盖 → `pets[]` 实例覆盖；未知键在**合并结果中丢弃**，仅**顶层**未知键在保存时从磁盘原对象透传保留。

### 2.2 “是否可编辑”的判定

以 CAI 现有写入链为准，而不是“文件里存在就能改”：

- **是（控件）**：`DesktopCompanionSetting.vue` 有直接控件，走 `POST /pet-config` 或 `PUT /config`。
- **是（高级 JSON）**：仅能通过“高级偏好 JSON”编辑，受 `resources/dsh-pet-cai.cjs` 的 `editableConfigKeys` / `editablePetKeys` 白名单约束。
- **否（只读，仅手改 JSONC）**：引擎 `PUT /config` 白名单之外；CAI 前后端都会拒绝，只能手工编辑文件后 `POST /reload`。

### 2.3 未知值 / 非法值保留策略

| 代号 | 策略                                                                                             |
| ---- | ------------------------------------------------------------------------------------------------ |
| U1   | 顶层未知键：读取时丢弃、不出现在 `GET /config`；保存时从磁盘原对象原样透传，不因设置页保存被抹掉 |
| U2   | 实例未知键：读取丢弃；保存按固定键重建 `pets[]`，**未知键会被丢弃**（改动前需手工备份）          |
| U3   | 已知键的非法取值：读取告警并回落默认，保存整包拒绝（不写半成品、不静默截断）                     |

### 2.4 验证方法代号

| 代号 | 做法                                                                                                                                                      |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1   | 布尔：高级 JSON 写 `false` → 保存成功并重读；写字符串 `"false"` → 整包拒绝且草稿保留                                                                      |
| V2   | 枚举：写白名单外值 → 整包拒绝；手改文件非法值 → `GET /config` 回落默认并 `warnOnce`                                                                       |
| V3   | 数值：越界 / 非有限数 → 整包拒绝；手改越界 → 读取回落默认并告警                                                                                           |
| V4   | 文本 / 标识符：id 为空、含 `/ \ :` 或控制字符、`.`/`..`、超 64 字符、跨条目重名 → 整包拒绝；provider/model `trim` 后为空 → 拒绝；实例人设空串表示删除覆盖 |
| V5   | 结构体 / 数组 / 映射：缺必填键、动作名不在 `animations`、图片不存在、权重非法 → 读取告警并跳过该项；保存侧只校验已知结构                                  |
| V6   | 只读：`PUT /config` 不接收该键；改后 `POST /reload`，再 `GET /config` 核对值是否被合并丢弃                                                                |
| V7   | 容器节点：不单独校验，随子字段                                                                                                                            |

## 3. 配置字段清单 A：`assets/config.jsonc`（82 项）

> 来源文件统一为 `vendor/dsh-pet/assets/config.jsonc`；读写与校验分别见 `src/host/config/read.ts`、`save.ts`、`validate.ts`。

| 字段路径                                    | 来源文件              | 配置层级               | CAI 页面归属   | 默认值                                 | 是否可编辑                                      | 未知值保留策略 | 验证方法 |
| ------------------------------------------- | --------------------- | ---------------------- | -------------- | -------------------------------------- | ----------------------------------------------- | -------------- | -------- |
| `animationWeights.idle`                     | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `10`                                   | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animationWeights.move`                     | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `5`                                    | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animationWeights.turn`                     | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `5`                                    | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.categories[]`                   | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | 对象数组，n=5                          | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.categories[].actions[]`         | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `深度思考碎碎念`                       | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.categories[].id`                | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `文字`                                 | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.categories[].noMirror`          | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `true`                                 | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.categories[].weight`            | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `10`                                   | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.clicks[]`                       | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `点击回应-元气挥手`                    | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.drag[]`                         | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `被鼠标拖拽悬空反馈`                   | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.events.balance[]`               | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `余额-分文不剩`                        | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.events.whisper[]`               | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `碎碎念-对屏碎碎念`                    | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.events.workStatus[]`            | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `工作状态-垂头叹气冒汗`                | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.idle[]`                         | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `待机呼吸休闲`                         | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.actions[]`                | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | 对象数组，n=3                          | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.actions[].name`           | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `原地左转奔跑`                         | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.actions[].params.leadSec` | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `1.75`                                 | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.actions[].params.maxDist` | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `320`                                  | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.actions[].params.minDist` | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `120`                                  | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.actions[].params.tailSec` | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `4.8`                                  | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.default.leadSec`          | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `2`                                    | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.default.margin`           | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `20`                                   | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.default.maxDist`          | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `240`                                  | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.default.minDist`          | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `60`                                   | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.moves.default.tailSec`          | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `2`                                    | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.sleep[]`                        | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | 对象数组，n=1                          | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.sleep[].end[]`                  | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `睡觉-起来`                            | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.sleep[].loop[]`                 | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `睡觉-循环`                            | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.sleep[].start[]`                | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `睡觉-开始`                            | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `animations.turn[]`                         | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `东张西望`                             | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `chatAnimationEnabled`                      | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 声音与提醒     | `true`                                 | 是（控件）                                      | U1             | V1       |
| `chatImageEnabled`                          | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 声音与提醒     | `true`                                 | 是（控件）                                      | U1             | V1       |
| `chatImageLimit`                            | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `20`                                   | 是（高级 JSON）                                 | U1             | V3       |
| `chatMemoryRounds`                          | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `10`                                   | 是（高级 JSON）                                 | U1             | V3       |
| `chatModel.model`                           | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `""`                                   | 是（高级 JSON）                                 | U1             | V4       |
| `chatModel.provider`                        | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `""`                                   | 是（高级 JSON）                                 | U1             | V4       |
| `clickSoundEnabled`                         | `assets/config.jsonc` | L1→L3 条目级           | 声音与提醒     | `true`                                 | 是（控件）                                      | U1             | V1       |
| `confineToScreen`                           | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 声音与提醒     | `false`                                | 是（控件）                                      | U1             | V1       |
| `eventsRefreshSec.balance`                  | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 只读（无入口） | `1800`                                 | 否（只读，仅手改 JSONC）                        | U1             | V3       |
| `eventsRefreshSec.sleepTalk`                | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 只读（无入口） | `60`                                   | 否（只读，仅手改 JSONC）                        | U1             | V3       |
| `eventsRefreshSec.whisper`                  | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 只读（无入口） | `300`                                  | 否（只读，仅手改 JSONC）                        | U1             | V3       |
| `font.family`                               | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `candy`                                | 是（高级 JSON）                                 | U1             | V2       |
| `font.followPet`                            | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `true`                                 | 是（高级 JSON）                                 | U1             | V1       |
| `font.size`                                 | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `21`                                   | 是（高级 JSON）                                 | U1             | V3       |
| `memes.*`                                   | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `assets/memes/*.png`                   | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `notificationsEnabled`                      | `assets/config.jsonc` | L1→L3 条目级           | 声音与提醒     | `true`                                 | 是（控件）                                      | U1             | V1       |
| `pets[]`                                    | `assets/config.jsonc` | L1→L2/L3 实例数组      | —（数组容器）  | 对象数组，n=1                          | —                                               | U2             | V7       |
| `pets[].balanceEnabled`                     | `assets/config.jsonc` | L1→L2/L3 实例          | 我的伙伴       | `true`                                 | 是（控件）                                      | U2             | V1       |
| `pets[].display`                            | `assets/config.jsonc` | L1→L2/L3 实例          | 我的伙伴       | `both`                                 | 是（控件）                                      | U2             | V2       |
| `pets[].fixedEnabled`                       | `assets/config.jsonc` | L1→L2/L3 实例          | 我的伙伴       | `false`                                | 是（控件）                                      | U2             | V1       |
| `pets[].id`                                 | `assets/config.jsonc` | L1→L2/L3 实例          | 高级偏好 JSON  | `main`                                 | 是（高级 JSON）                                 | U2             | V4       |
| `pets[].name`                               | `assets/config.jsonc` | L1→L2/L3 实例          | 我的伙伴       | `蓝毛小女仆`                           | 是（控件）                                      | U2             | V4       |
| `pets[].position.corner`                    | `assets/config.jsonc` | L1→L2/L3 实例          | 我的伙伴       | `top-right`                            | 是（控件）                                      | U2             | V2       |
| `pets[].position.marginX`                   | `assets/config.jsonc` | L1→L2/L3 实例          | 我的伙伴       | `24`                                   | 是（控件）                                      | U2             | V3       |
| `pets[].position.marginY`                   | `assets/config.jsonc` | L1→L2/L3 实例          | 我的伙伴       | `100`                                  | 是（控件）                                      | U2             | V3       |
| `pets[].size`                               | `assets/config.jsonc` | L1→L2/L3 实例          | 我的伙伴       | `462`                                  | 是（控件）                                      | U2             | V3       |
| `pets[].whisperEnabled`                     | `assets/config.jsonc` | L1→L2/L3 实例          | 我的伙伴       | `true`                                 | 是（控件）                                      | U2             | V1       |
| `pets[].workStatusEnabled`                  | `assets/config.jsonc` | L1→L2/L3 实例          | 我的伙伴       | `true`                                 | 是（控件）                                      | U2             | V1       |
| `physics.ceilingBounce`                     | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `true`                                 | 是（高级 JSON）                                 | U1             | V1       |
| `physics.gravity`                           | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `1400`                                 | 是（高级 JSON）                                 | U1             | V3       |
| `physics.groundFriction`                    | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `2.5`                                  | 是（高级 JSON）                                 | U1             | V3       |
| `physics.hapticEnabled`                     | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `true`                                 | 是（高级 JSON）                                 | U1             | V1       |
| `physics.petCollision`                      | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `true`                                 | 是（高级 JSON）                                 | U1             | V1       |
| `physics.restitution`                       | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `0.78`                                 | 是（高级 JSON）                                 | U1             | V3       |
| `physics.shakeThrow`                        | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `true`                                 | 是（高级 JSON）                                 | U1             | V1       |
| `physics.throwPower`                        | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `1`                                    | 是（高级 JSON）                                 | U1             | V3       |
| `physics.tiltGravity`                       | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `true`                                 | 是（高级 JSON）                                 | U1             | V1       |
| `sleepEndTexts[]`                           | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `睡饱啦，主人！`                       | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `sleepRefuseTexts[]`                        | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `呼……呼……（装作没听见）`               | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `sleepStartTexts[]`                         | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `那我去睡啦，晚安。`                   | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `trayEnabled`                               | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `true`                                 | 否（有意不可编辑：CAI 下托盘无生效路径，见 C8） | U1             | V1       |
| `voiceEnabled`                              | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 声音与提醒     | `false`                                | 是（控件）                                      | U1             | V1       |
| `voiceName`                                 | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `zh-CN-XiaoyiNeural`                   | 是（高级 JSON）                                 | U1             | V2       |
| `voiceTodoEnabled`                          | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 声音与提醒     | `false`                                | 是（控件）                                      | U1             | V1       |
| `voiceVolume`                               | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `1`                                    | 是（高级 JSON）                                 | U1             | V3       |
| `voiceWhisperEnabled`                       | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 声音与提醒     | `false`                                | 是（控件）                                      | U1             | V1       |
| `whisperImageEnabled`                       | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `true`                                 | 是（高级 JSON）                                 | U1             | V1       |
| `whisperModel.model`                        | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `""`                                   | 是（高级 JSON）                                 | U1             | V4       |
| `whisperModel.provider`                     | `assets/config.jsonc` | L1→L2 全局默认→L3 覆盖 | 高级偏好 JSON  | `""`                                   | 是（高级 JSON）                                 | U1             | V4       |
| `whisperPrompt`                             | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `你是主人桌面上的Q版蓝发小女仆，会时…` | 否（只读，仅手改 JSONC）                        | U1             | V4       |
| `workStatusTexts[]`                         | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | 二维数组，n=6                          | 否（只读，仅手改 JSONC）                        | U1             | V5       |
| `workStatusTexts[][]`                       | `assets/config.jsonc` | L1→L3 条目级           | 只读（无入口） | `这里卡了一下，再等等你呢`             | 否（只读，仅手改 JSONC）                        | U1             | V5       |

阅读提示：

- 本表“来源文件”统一指 `vendor/dsh-pet/assets/config.jsonc`；结构校验见 `src/host/config/validate.ts`，写入白名单见 `src/host/config/save.ts` 与 `resources/dsh-pet-cai.cjs`，页面控件见 `internal-plugins/setting/src/views/DesktopCompanionSetting/DesktopCompanionSetting.vue`。
- `trayEnabled` 标注“有意不可编辑”的原因：CAI 运行时下 dsh 托盘**完全不会创建**（`resources/dsh-pet-cai.cjs` 仅在 `options.createTray !== false` 时调用上游 `createTray`，而 `dshPetRuntime.ts` 固定传 `createTray: false`；`runtime/electron-helper/main/tray.js` 的 `trayEnabled` 只在 `createTray` 内部的 `buildMenu` 被读取，该路径走不到），因此共享白名单 `src/shared/desktopCompanionEditable.ts` 有意排除该键，并由负向断言（`createTray === false` 且白名单不含 `trayEnabled`）守护（见 C8）。
- 只读项并非“不可配置”，而是 CAI 没有入口：`whisperPrompt`（条目级全局人设，页面只能改实例级）、`eventsRefreshSec`（碎碎念 / 余额 / 睡眠周期）、`animations`、`animationWeights`、`memes`、`workStatusTexts`、`sleep*Texts` 均需手工编辑 JSONC。

## 4. 配置字段 A2：代码支持、默认配置未出现（2 项）

| 字段路径               | 来源文件                                                         | 配置层级   | CAI 页面归属               | 默认值                                          | 是否可编辑             | 未知值保留策略 | 验证方法 |
| ---------------------- | ---------------------------------------------------------------- | ---------- | -------------------------- | ----------------------------------------------- | ---------------------- | -------------- | -------- |
| `pets[].sizePercent`   | `config.jsonc` 无；`host/config/save.ts`、`shared/pet-size.ts`   | L2/L3 实例 | 高级偏好 JSON              | 缺省（未写=按 `size` 像素）                     | 是（高级 JSON）        | U2             | V3       |
| `pets[].whisperPrompt` | `config.jsonc` 无；`host/config/save.ts`、`host/config/merge.ts` | L2/L3 实例 | 我的伙伴（实例人设输入框） | 缺省（回落到条目级 `whisperPrompt` / 内置人设） | 是（控件 / 高级 JSON） | U2             | V4       |

说明：`pet-size.ts` 的 `isValidSizePercent` 约束为 ≥ 1 的有限数，无上限；`sizePercent` 缺省表示“不用百分比”，保存侧不会回填。

## 5. 配置字段 B：dsh-pet 独立模式 AI 设置（`standalone-ai.json`，10 项持久化）

> 来源：`src/standalone/ai-config.ts`（`persistedSchema`，`.strict()`）、`src/standalone/ai-storage.ts`。文件位于 `<DSH_HOME>/dsh-pet/standalone-ai.json`，独立模式专用；CAI 内由 `dshPetModelService` 以 `CAI_PROVIDER` 取代，但文件可能残留在旧安装中。

| 字段路径             | 来源文件                  | 配置层级 | CAI 页面归属          | 默认值              | 是否可编辑           | 未知值保留策略             | 验证方法                                                                |
| -------------------- | ------------------------- | -------- | --------------------- | ------------------- | -------------------- | -------------------------- | ----------------------------------------------------------------------- |
| `protocol`           | `standalone/ai-config.ts` | L5       | 不暴露                | `openai-compatible` | 否（独立模式设置页） | 严格校验，未知键整文件失败 | V2                                                                      |
| `baseUrl`            | `standalone/ai-config.ts` | L5       | 不暴露                | `""`                | 否（独立模式设置页） | 同上                       | V4（仅 http/https、禁账号/查询/片段/空白/反斜杠）                       |
| `model`              | `standalone/ai-config.ts` | L5       | 不暴露                | `""`                | 否                   | 同上                       | V4（trim、≤200、禁控制字符）                                            |
| `balanceProvider`    | `standalone/ai-config.ts` | L5       | 不暴露                | `""`                | 否                   | 同上                       | V2（`""`/`deepseek-official`/`opencode-go`/`commandcode`）              |
| `enabled`            | `standalone/ai-config.ts` | L5       | 不暴露                | `true`              | 否                   | 同上                       | V1（遗留位，保存时强制写回 `true`）                                     |
| `automaticWhispers`  | `standalone/ai-config.ts` | L5       | 不暴露                | `false`             | 否                   | 同上                       | V1（遗留字段，不参与调度）                                              |
| `whisperIntervalSec` | `standalone/ai-config.ts` | L5       | 不暴露                | `300`               | 否                   | 同上                       | V3（60–86400 整数；遗留，碎碎念周期以 `eventsRefreshSec.whisper` 为准） |
| `maxTokens`          | `standalone/ai-config.ts` | L5       | 不暴露                | `1024`              | 否                   | 同上                       | V3（128–4096 整数）                                                     |
| `timeoutMs`          | `standalone/ai-config.ts` | L5       | 不暴露                | `30000`             | 否                   | 同上                       | V3（1000–60000 整数）                                                   |
| `apiKey`             | `standalone/ai-config.ts` | L5       | 不暴露（仅 `hasKey`） | `""`                | 否                   | 同上                       | V4（≤4096、禁空白/控制字符；清空与写入不可同时提交）                    |

附：`hasKey` 是对外脱敏视图字段（不落盘）；`clearApiKey` 是保存补丁的临时标记（不落盘）。

## 6. 配置字段 C：CAI 宿主侧设置（7 项）

> 存储位于 LMDB `ZTOOLS/` 设置文档。它们是“宿主状态”，不是 dsh-pet 配置字段；M1 必须保持单一写入，不得反向写回 `config.jsonc`。

| 字段路径                    | 来源文件                       | 配置层级 | CAI 页面归属           | 默认值                         | 是否可编辑           | 未知值保留策略     | 验证方法                    |
| --------------------------- | ------------------------------ | -------- | ---------------------- | ------------------------------ | -------------------- | ------------------ | --------------------------- |
| `floatingBallEnabled`       | 设置文档（`settings-general`） | L4       | 概览“显示桌面伙伴”     | `false`                        | 是（控件）           | 文档合并保留未知键 | 切换后观察宠物 Surface 显隐 |
| `floatingBallPosition`      | 设置文档（`settings-general`） | L4       | 无（旧浮动球坐标）     | 缺省                           | 是（拖拽，不暴露）   | 同上               | 迁移后应只读                |
| `desktopPet`                | 设置文档（`settings-general`） | L4       | 无（旧版字段）         | 见 `desktopPetTypes.ts`        | 是（旧接口仍可写）   | 同上               | 迁移 dry-run 后归档         |
| `desktopPetCompanion`       | `src/shared/storageKeys.ts`    | L4       | 无                     | `{modelRef?, reviewsEnabled?}` | 否（只读遗留）       | 同上               | 确认无写路径                |
| `desktopCompanionMigration` | 设置文档                       | L4       | 无                     | 缺省                           | 否（迁移一次性写入） | 同上               | dry-run 输出核对            |
| `desktopPetRunner`          | `src/shared/storageKeys.ts`    | L4       | 无（运行记录）         | 缺省                           | 否（运行服务写入）   | 同上               | 重启后仍可读                |
| `desktopPetRunnerPosition`  | `src/shared/storageKeys.ts`    | L4       | 无（运行记录窗口坐标） | 缺省                           | 否（运行时写入）     | 同上               | 与旧窗口坐标不冲突          |

> 已归档（2026-11-04）：上表“旧接口仍可写”的描述已由契约 §4.5 取代——旧 `desktopPet` 与 `desktopPetCompanion` 在 B2 后不再接受新写入，旧 `desktopPetCompanion.modelRef` 按契约 §6.4 只归档、不映射成引擎模型引用；`desktop-pet-reactions` 归档为 `{enabled, modelRef, retired:true}` 并原样保留原值。

## 7. API 清单（54 条）

> 路由前缀统一为 `/dsh-pet-7340`；下表省略前缀。
> 鉴权：`A1` = GET/HEAD 公开读（`/chat`、`/whisper` 除外）；`A2` = 非 GET/HEAD 必须带 `X-DSH-Pet-Token` 或 `dsh_pet_token` Cookie；`A3` = 私密读，GET 也强制 Token。

| 路由                       | 方法   | 鉴权 | 是否已由宿主适配                   | 剩余调用方                                   | 迁移优先级 |
| -------------------------- | ------ | ---- | ---------------------------------- | -------------------------------------------- | ---------- |
| `/config`                  | GET    | A1   | 已适配（IPC 白名单 + CAI 设置页）  | CAI 设置页、dsh-pet 渲染端、独立模式设置页   | P0         |
| `/config`                  | PUT    | A2   | 已适配                             | CAI 控件 / 高级 JSON 保存                    | P0         |
| `/config`                  | POST   | A2   | 已适配（白名单内，页面未用）       | 独立模式“同步默认”                           | P2         |
| `/config/meta`             | GET    | A1   | 已适配                             | CAI 设置页冲突基线                           | P0         |
| `/pet-display`             | POST   | A2   | 已适配                             | CAI 实例“显示位置”下拉                       | P0         |
| `/pet-config`              | POST   | A2   | 已适配                             | CAI 实例 / 种类保存                          | P0         |
| `/reload`                  | POST   | A2   | 已适配                             | CAI 兼容视图、设置页                         | P1         |
| `/quit`                    | GET    | A1   | 未适配（CAI `canQuit=false` 拒绝） | 独立模式托盘                                 | P3         |
| `/quit`                    | POST   | A2   | 未适配                             | 独立模式托盘、第三方                         | P3         |
| `/menu/item`               | POST   | A2   | 已适配                             | dsh-pet 渲染端右键菜单                       | P1         |
| `/menu/item`               | DELETE | A2   | 已适配                             | 同上                                         | P1         |
| `/menu/events`             | GET    | A1   | 已适配                             | 同上                                         | P1         |
| `/menu/click`              | POST   | A2   | 已适配                             | 同上                                         | P1         |
| `/models`                  | GET    | A1   | 已适配                             | CAI 设置页模型选择、渲染端                   | P0         |
| `/state`                   | GET    | A1   | 已适配                             | CAI 概览状态、渲染端                         | P0         |
| `/work-status`             | POST   | A2   | 已适配                             | CAI 工作状态上报                             | P1         |
| `/work-status`             | DELETE | A2   | 已适配                             | 同上                                         | P1         |
| `/focus-session`           | POST   | A2   | 已适配                             | CAI / IDE 会话联动                           | P1         |
| `/balance`                 | POST   | A2   | 已适配                             | CAI 余额刷新                                 | P0         |
| `/lock`                    | POST   | A2   | 已适配                             | dsh-pet 渲染端动作锁                         | P1         |
| `/lock/release`            | POST   | A2   | 已适配                             | 同上                                         | P1         |
| `/whisper`                 | POST   | A2   | 已适配                             | 外部调用 / 周期碎碎念                        | P1         |
| `/broadcast`               | POST   | A2   | 已适配                             | 外部调用 / 待办提醒                          | P1         |
| `/bubble/clear`            | POST   | A2   | 已适配                             | dsh-pet 渲染端                               | P1         |
| `/anim`                    | POST   | A2   | 已适配                             | CAI 动作指令、第三方 / MCP                   | P1         |
| `/position`                | POST   | A2   | 已适配                             | 第三方 / MCP                                 | P1         |
| `/throw`                   | POST   | A2   | 已适配                             | 第三方 / MCP                                 | P1         |
| `/pose`                    | GET    | A1   | 已适配                             | 第三方轮询姿态                               | P1         |
| `/pose/report`             | POST   | A2   | 已适配                             | 同上                                         | P1         |
| `/playback/<id>`           | GET    | A1   | 未进 IPC 白名单（渲染端同源可得）  | 第三方等待动作结束                           | P3         |
| `/playback/<id>/report`    | POST   | A2   | 同上                               | 第三方                                       | P3         |
| `/sleep`                   | POST   | A2   | 已适配                             | CAI 睡眠联动                                 | P1         |
| `/wake`                    | POST   | A2   | 已适配                             | 同上                                         | P1         |
| `/chat`                    | GET    | A3   | 已适配                             | CAI 对话面板、渲染端                         | P0         |
| `/chat`                    | POST   | A2   | 已适配                             | 同上                                         | P0         |
| `/chat`                    | DELETE | A2   | 已适配                             | CAI 清空对话                                 | P0         |
| `/chat/memory`             | GET    | A3   | 已适配                             | CAI 记忆查看                                 | P0         |
| `/chat/memory`             | DELETE | A2   | 已适配                             | CAI 清空记忆                                 | P1         |
| `/todos`                   | GET    | A1   | 已适配                             | CAI 伴侣插件、渲染端                         | P0         |
| `/todos`                   | POST   | A2   | 已适配                             | 同上                                         | P0         |
| `/todos/<id>`              | PATCH  | A2   | 已适配                             | 同上                                         | P0         |
| `/todos/<id>`              | DELETE | A2   | 已适配                             | 同上                                         | P0         |
| `/voice/voices`            | GET    | A1   | 已适配                             | CAI 音色下拉                                 | P1         |
| `/voice/speak`             | POST   | A2   | 已适配                             | CAI 朗读                                     | P1         |
| `/voice/hear`              | POST   | A2   | 已适配                             | CAI 语音识别（识别服务由 CAI 提供）          | P1         |
| `/pet-avatar`              | POST   | A2   | 未进 IPC 白名单（渲染端同源）      | dsh-pet 渲染端头像上传                       | P2         |
| `/attachment`              | GET    | A1   | 未进 IPC 白名单（渲染端同源）      | 渲染端附件预览                               | P2         |
| `/logo`                    | GET    | A1   | 未进 IPC 白名单（桥接同源）        | 渲染端                                       | P2         |
| `/font/<file>`             | GET    | A1   | 同上                               | 渲染端字体                                   | P2         |
| `/pic/<file>`              | GET    | A1   | 同上                               | 渲染端动作图                                 | P2         |
| `/pic/memes/<file>`        | GET    | A1   | 同上                               | 渲染端兼容旧表情路径                         | P2         |
| `/pic/memes/<root>/<file>` | GET    | A1   | 同上                               | 渲染端表情包                                 | P2         |
| `/sound/<file>`            | GET    | A1   | 同上                               | 渲染端音效                                   | P2         |
| `/thumb/<root>/<file>`     | GET    | A1   | 同上                               | 渲染端缩略图（`petId` 复用同一条标识符校验） | P2         |

对账说明：

- 23 个 `.ts` 文件 = 17 个承载路由的 handler（15 个业务模块 `assets`、`attachment`、`avatar`、`balance`、`chat`、`desktop`、`interaction`、`menu`、`motion`、`playback`、`session`、`sleep`、`state`、`todos`、`voice` + `config/index.ts`、`config/save.ts`）+ 6 个辅助 / 基础设施文件（`routes/index.ts`（分发器）、`result.ts`、`types.ts`、`config/display.ts`、`config/entry.ts`、`config/layer.ts`）。
- `/config` 的 GET 由 `config/index.ts` 处理，PUT / POST 由 `config/save.ts` 处理；两者在清单中合并计数为 6 条。
- “已适配”判定分两层：CAI 页面/插件经 `desktop-pet-cai` 的 IPC 代理只能访问 31 个端点 + `/todos/<id>` 模式（`resources/desktop-pet-surface.cjs`）；渲染端窗口通过同源 HTTP 直接访问全部 GET 资源（token 由会话注入）。表内“未进 IPC 白名单”不代表不可用，而是不对 CAI 页面暴露。

## 8. 两套配置逻辑：候选冲突点（8 处）

> **已归档（2026-11-04，B6）**：本节“建议归并方向”为 M0 讨论稿，不代表最终实现。现行结论以契约 §4.5（旧字段退役与单一写入）与 §6.4（旧文档归档映射）为准；冲突项的实际归并进度以各批次交付记录为准，不得仅依据本表开始改造。

| 编号 | 冲突 A（dsh-pet / 独立模式）                                                                          | 冲突 B（CAI 宿主）                                                  | 证据                                                                                                                                                                    | 建议归并方向                                                                                                                                       | 风险                                                           |
| ---- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| C1   | `pets[].display`（`both`/`desktop`/`web`/`none`）                                                     | `floatingBallEnabled`（概览“显示桌面伙伴”）                         | 两个开关都能决定“桌面上是否看得见”，且互不读取                                                                                                                          | `floatingBallEnabled` 保留为唯一总开关；写入时派生 `pets[].display`，或页面删除 `display` 控件只留总开关                                           | 当前可出现“总开关开、display=none”或反之，用户无法判断哪边生效 |
| C2   | `pets[].size` + `pets[].sizePercent`                                                                  | `desktopPet.size`（`small`/`medium`/`large`）                       | 迁移只归档旧值，旧接口仍可读写                                                                                                                                          | dsh-pet 为准；旧 `desktopPet.size` 只读归档（`desktopCompanionMigration.previousDesktopPet`），关闭旧写入路径                                      | 两处尺寸在迁移后继续分叉                                       |
| C3   | `pets[].position.{corner,marginX,marginY}`                                                            | `floatingBallPosition` / `desktopPetRunnerPosition`                 | 旧坐标与新角落模型并存                                                                                                                                                  | dsh-pet 为准；旧坐标仅作迁移备份，不再驱动布局                                                                                                     | 迁移后拖拽结果写回不同位置                                     |
| C4   | `pets[].id`                                                                                           | `desktopPet.petId`（固定 `dsh-pet`）                                | CAI 旧配置把宠物身份硬编码为 `dsh-pet`，而引擎允许改名 / 多实例                                                                                                         | 以 `pets[].id` 为准；宿主侧用“当前实例 id”而非常量，旧常量只作回落                                                                                 | 多宠物或改名后宿主找不到实例                                   |
| C5   | `chatModel` / `whisperModel` / `whisperEnabled`                                                       | `desktopPet.aiReactions`                                            | 旧布尔已无消费者，但仍在校验与保存；新链路按模型与开关决策                                                                                                              | **已由契约 §6.4 取代**：旧 `desktop-pet-reactions` 只归档为 `{enabled, modelRef, retired:true}`，不读取、不映射；模型由 `chatModel` + 相关布尔决定 | 旧字段被误读为“已关闭 AI”，实际无效                            |
| C6   | `chatModel`/`whisperModel` 的 `{provider,model}` + `standalone-ai.json` 的 `baseUrl`/`model`/`apiKey` | `desktopPetCompanion.modelRef` + CAI AI 凭据（`aiProviderService`） | 模型选择与密钥各有两套；`modelRef` 已无写入方，仅遗留读取                                                                                                               | **已由契约 §6.4 取代**：凭据唯一存 CAI 设备本地；`mimo-v2.6-flash` 等旧 `modelRef` 只归档、不转成引擎模型引用；迁移时不导入明文密钥                | M2 迁入时密钥可能被复制成第二份，或多处选择互相覆盖            |
| C7   | `eventsRefreshSec.whisper`                                                                            | `standalone-ai.json` 的 `automaticWhispers` / `whisperIntervalSec`  | 备注明确“遗留字段，不参与调度”                                                                                                                                          | 以 `eventsRefreshSec.whisper` 为唯一周期来源；旧文件读入后一次性迁移并停止使用旧字段                                                               | 升级后周期取自错误字段                                         |
| C8   | `PUT /config` 可写键（引擎白名单）                                                                    | CAI 共享白名单（`src/shared/desktopCompanionEditable.ts`）          | **已收敛**：CAI 下 `createTray` 恒为 `false`，托盘从不创建，`trayEnabled` 无生效路径，故有意不可编辑；负向断言守护（`createTray === false` 且白名单不含 `trayEnabled`） | 保持排除；若未来开放需成套放开（白名单 + `createTray` + CAI 设置页开关），不得只改一处                                                             | 未来只放开白名单而未创建托盘，导致“能存不生效”                 |

观察项（不计入冲突数）：

- **暂停**：`desktopPet.paused` 是 CAI 唯一持久化键，dsh-pet 只有运行态 `setPaused`，没有配置文件字段。建议保持现状，禁止向 `config.jsonc` 增加 `paused`。
- **语音**：`voiceEnabled`/`voiceName`/`voiceVolume` 归 dsh-pet；识别服务归 CAI。目前无重复键，但若 CAI 增加“朗读回复”开关，必须复用 `voiceEnabled`。
- **待办 / 记忆**：`todos.json`、`memory.json` 由引擎单一写入，CAI 仅代理。若未来 CAI 自建 LMDB 待办，即为新增第二写入方，应在 M1 明确禁止。

## 9. M2 前置建议

1. **先收敛 C1–C4**（显示 / 尺寸 / 位置 / 身份）：这四项直接决定“打开设置页看到的和实际桌面状态是否一致”，且都能在 M1 内解决，不必等 M2。
2. **C6 单独立迁移任务**：凭据不复制、`modelRef` 退役、`standalone-ai.json` 只导入模型名。该项决定“无损”能否成立。
3. **C8 已收敛**：可写键集合已抽到 `src/shared/desktopCompanionEditable.ts` 单一来源并由负向断言守护；M2 新增字段沿用该常量，不再产生第三份名单。托盘开关保持排除，开放时须成套改动。
4. 其余（C5、C7）随各自功能下线处理；观察项写入 M1 的“单一写入”约束。

## 10. 验收证据

### 10.1 字段双向差集

一次性只读脚本（写入 `%TEMP%`，运行后删除；不提交、不留存）。输入为 `vendor/dsh-pet/assets/config.jsonc` 与本文档：

```
node %TEMP%\cai-inventory-verify.cjs <repo> <repo>\docs\desktop-companion-field-inventory.md
```

实测输出（2026-11-04）：

```
FIELDS config=82 docTable=82 docAppendix=82
FIELDS missingInDoc(table)=[] extraInDoc(table)=[]
FIELDS missingInDoc(appendix)=[] extraInDoc(appendix)=[]
```

两个方向均为空：配置中每个规范化路径都在清单中，清单中也不存在配置里没有的路径。`docTable=82` 已扣除第 4 节两个“代码支持、默认配置未出现”的字段（`pets[].sizePercent`、`pets[].whisperPrompt`），避免误判为多余项。

### 10.2 路由文件与清单条目对账

另一个一次性只读脚本按“承载文件 → rest 前缀”的显式映射核对（不按 URL 首段猜模块），并校验每个文件确实含有对应路径字面量：

```
ROUTES allTsFiles=23 handlerFiles=17 docRows=54
ROUTES mapped=54 unmapped=[]
ROUTES uncoveredHandlerFiles=[]
ROUTES literalCheck=[]
ROUTES perFile=[["assets.ts",7],["attachment.ts",1],["avatar.ts",1],["balance.ts",1],["chat.ts",5],["config/index.ts",4],["config/save.ts",2],["desktop.ts",3],["interaction.ts",5],["menu.ts",4],["motion.ts",5],["playback.ts",2],["session.ts",1],["sleep.ts",2],["state.ts",4],["todos.ts",4],["voice.ts",3]]
ROUTES infraFiles=["config/display.ts","config/entry.ts","config/layer.ts","index.ts","result.ts","types.ts"]
```

结论：54 条清单条目全部映射到 17 个 handler 文件（各文件计数之和为 54），无未映射条目，也无未贡献路由的 handler；剩余 6 个 `.ts` 为分发器 / 类型 / 辅助函数，不含路由注册。`/config` 的 GET 归 `config/index.ts`，PUT / POST 归 `config/save.ts`。

### 10.3 评审“最小落地顺序”第 1 条对照

评审要求：**先盘点原始上游、本地补丁、全部字段和旧数据；干净重建，验证文件删除与冲突停止。**

| 子项         | 是否满足               | 证据 / 缺口                                                                                                                                                         |
| ------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原始上游盘点 | 满足                   | `vendor/dsh-pet.lock.json` 锁定 0.4.0；`patches/dsh-pet/provenance.json` 记录来源与文件哈希                                                                         |
| 本地补丁盘点 | 满足（并修正数量）     | `patches/dsh-pet/` 实际 9 个补丁（0001–0009），任务描述称 8 个                                                                                                      |
| 全部字段盘点 | 满足                   | 本文第 3–6 节：82 + 2 + 10 + 7                                                                                                                                      |
| 旧数据盘点   | **部分满足**           | 已盘点 `main-config.jsonc`（含旧 `main-config.json` 回落）、`standalone-ai.json`、`todos.json`/`memory.json` 的归属；仓库内无可验证的真实用户样本，未做实机数据抽样 |
| 干净重建     | 满足（由既有测试覆盖） | `tests/scripts/desktopPetUpstream.test.ts` 覆盖“重建目标目录、补丁顺序应用、清理未声明文件”                                                                         |
| 文件删除验证 | 满足（由既有测试覆盖） | 同上：未在清单中声明的产物必须被删除                                                                                                                                |
| 冲突停止     | 满足（由既有测试覆盖） | 同上：补丁上下文不匹配时停止而非猜测；另有 `tests/main/desktopCompanionDrafts.test.ts` 覆盖 revision 冲突                                                           |

结论：第 1 条**除“旧数据实机抽样”外均满足**；该项不阻塞 M1，但 M2 前需补一次真实用户目录的只读抽样。

### 10.4 类型检查

在工作树根只运行一次 `pnpm typecheck`：

```
$ pnpm typecheck
$ pnpm typecheck:node && pnpm typecheck:web && pnpm typecheck:context-menu
$ tsc --noEmit -p tsconfig.node.json --composite false
$ vue-tsc --noEmit -p tsconfig.web.json --composite false
$ vue-tsc --noEmit -p internal-plugins/windows-context-menu/tsconfig.json
```

退出码 `0`，三个子检查均无诊断输出，说明本次只写了文档、未意外触碰代码。

运行前的依赖校验告警（不影响检查结果，如实记录）：`pnpm` 因 `internal-plugins/setting/node_modules` 的 hoist 目录不是真实目录而跳过了安装（“workspace hoist directory is not a real directory”），未写入任何依赖。

`git status --porcelain` 同时确认：本次唯一新增文件为本文档（`?? docs/desktop-companion-field-inventory.md`）；其余 `M` 条目是本工作树开工前就存在的未提交改动，本次会话未触碰，也未执行任何 git 写操作。

## 附录 A：规范化字段路径集合（机器可读）

```text
animationWeights.idle
animationWeights.move
animationWeights.turn
animations.categories[]
animations.categories[].actions[]
animations.categories[].id
animations.categories[].noMirror
animations.categories[].weight
animations.clicks[]
animations.drag[]
animations.events.balance[]
animations.events.whisper[]
animations.events.workStatus[]
animations.idle[]
animations.moves.actions[]
animations.moves.actions[].name
animations.moves.actions[].params.leadSec
animations.moves.actions[].params.maxDist
animations.moves.actions[].params.minDist
animations.moves.actions[].params.tailSec
animations.moves.default.leadSec
animations.moves.default.margin
animations.moves.default.maxDist
animations.moves.default.minDist
animations.moves.default.tailSec
animations.sleep[]
animations.sleep[].end[]
animations.sleep[].loop[]
animations.sleep[].start[]
animations.turn[]
chatAnimationEnabled
chatImageEnabled
chatImageLimit
chatMemoryRounds
chatModel.model
chatModel.provider
clickSoundEnabled
confineToScreen
eventsRefreshSec.balance
eventsRefreshSec.sleepTalk
eventsRefreshSec.whisper
font.family
font.followPet
font.size
memes.*
notificationsEnabled
pets[]
pets[].balanceEnabled
pets[].display
pets[].fixedEnabled
pets[].id
pets[].name
pets[].position.corner
pets[].position.marginX
pets[].position.marginY
pets[].size
pets[].whisperEnabled
pets[].workStatusEnabled
physics.ceilingBounce
physics.gravity
physics.groundFriction
physics.hapticEnabled
physics.petCollision
physics.restitution
physics.shakeThrow
physics.throwPower
physics.tiltGravity
sleepEndTexts[]
sleepRefuseTexts[]
sleepStartTexts[]
trayEnabled
voiceEnabled
voiceName
voiceTodoEnabled
voiceVolume
voiceWhisperEnabled
whisperImageEnabled
whisperModel.model
whisperModel.provider
whisperPrompt
workStatusTexts[]
workStatusTexts[][]
```

## 附录 B：上游基线与补丁

- 基线：`vendor/dsh-pet.lock.json`（dsh-pet 0.4.0，含提交与内容哈希）
- 补丁目录：`patches/dsh-pet/`（0001–0009 + `NOTICE.md` + `PATCHES.md` + `provenance.json`）
- 补丁用途以 `patches/dsh-pet/PATCHES.md` 为准；本文不改动补丁内容。
