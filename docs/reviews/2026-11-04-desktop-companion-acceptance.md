# 桌面伙伴配置契约验收记录（B7）

- 验收日期：2026-11-04
- 工作树：`c:\Workspace\ai-100\002-CAI.Tools\.agy-runs\desktop-companion-fusion`
- 验收范围：B1 白名单单一来源、B2 迁移/pending/默认值、B3 写入队列+原子写+可见性派生、B4 AI 委托与门禁、B5 旧页只读与 `.migrated`、B6 归档与快照恢复、B8 `aiReactions` 退役
- 约束执行情况：未执行 git 写操作；未修改主工作树源码；未修改 `vendor/dsh-pet`；未改版本号/changelog；未删除用户数据或快照；测试截图与 trace 输出在 `test-results/playwright`

## 结论（先看这里）

**B1–B8 的产品代码与契约实现基本成立，但不能按“全部测试全绿”的标准宣布整体可交付。**

- 代码层：`pnpm typecheck`、setting 插件类型检查、companion 控制器 `node:test` 全部通过；B1–B8 涉及的单元测试在单文件/单进程下全部通过。
- 测试门禁：全量 vitest 与全量 E2E 均非全绿。失败项已逐一定位，**绝大部分不是 B1–B8 产品缺陷**，而是测试套件债务与 Windows 并行文件系统敏感问题。
- 唯一需要产品侧修复的契约偏差：**显式基线写入发生在引擎 `startService()` 之后**，违反契约 §6.3 与 R10 的“必须在 `createStandaloneAi` 之前完成”。详见 P1-1。
- 发布建议：若“交付”只指 B1–B8 代码与配套单测，可带条件交付；若发布要求全量单测/E2E 全绿，则被 P1-2、P1-3 与 P2-1 阻塞，建议先执行 B9 测试套件批次。

## 验证矩阵

| #   | 命令                                                                          | 结果                                               | 耗时   | 说明                                                          |
| --- | ----------------------------------------------------------------------------- | -------------------------------------------------- | ------ | ------------------------------------------------------------- |
| 1   | `pnpm typecheck`                                                              | ✅ exit 0                                          | 15.6s  | node + web + windows-context-menu                             |
| 2   | `internal-plugins/setting` → `pnpm exec vue-tsc --noEmit`                     | ✅ exit 0                                          | 约 30s | 补测 `GeneralSetting.vue`（根 typecheck 未覆盖 setting 项目） |
| 3   | `node --test internal-plugins/companion/tests/controller.test.mjs`            | ✅ 9 passed / 0 failed                             | 0.14s  | 该测试不在 vitest 全量内，需单独执行                          |
| 4   | `pnpm exec vitest run`（首轮）                                                | ❌ 23 failed / 6 failed files                      | 236.0s | 见下方失败清单                                                |
| 5   | `pnpm exec vitest run`（修复测试 mock 后复跑）                                | ❌ 11 failed / 1392 passed / 2 skipped（142 文件） | 188.3s | 失败仍为 5 个 Windows 文件系统敏感文件；5 文件单跑全通过      |
| 6   | `pnpm test:e2e`（全量）                                                       | ❌ 18 passed / 7 failed / 4 skipped                | 18.3m  | 含 `electron-vite build`；隔离数据、源码 Electron，未打包     |
| 7   | `playwright test tests/e2e/dsh-pet.spec.ts:501`（修复夹具后单跑）             | ✅ 1 passed                                        | 56.9s  | 迁移用例修复后通过                                            |
| 8   | `playwright test tests/e2e/string-tools.spec.ts`（单跑）                      | ✅ 4 passed / 1 skipped                            | 2.8m   | 全量失败为负载抖动                                            |
| 9   | `vitest run tests/main/windowsContextMenuIPC.test.ts`（修复 mock 后单跑）     | ✅ 8 passed                                        | 约 1s  | 修复前 8 例全失败                                             |
| 10  | `vitest run desktopPetStorage + gitMirrorFormat + desktopPetUpstream`（单跑） | ✅ 81 passed                                       | 约 40s | 全量失败的三类文件单跑全通过                                  |
| 11  | `vitest run tests/main/pluginInstaller.test.ts`（单跑）                       | ✅ 10 passed                                       | 约 10s | 全量失败，单跑通过                                            |

### 全量 vitest 失败清单与根因

首轮 6 个失败文件、23 例；修复 `windowsContextMenuIPC` 的 mock 后剩 5 个文件、11 例。所有 5 个文件单独执行均通过，说明不是产品代码路径失败，而是并行执行下的 Windows 文件系统/临时目录敏感问题。

| 文件                                       | 失败表现                                                                             | 单跑            | 根因判定                                                                                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tests/main/windowsContextMenuIPC.test.ts` | 8 例：`The "path" argument must be of type string. Received undefined`               | 修复后 8/8 通过 | **测试缺陷**：`electron` mock 只有 `getPath`，缺 `app.isPackaged`；`isDevelopmentRuntime()` 把 `undefined` 判为生产态后读取 `process.resourcesPath`。已按例外规则只修测试 mock |
| `tests/main/pluginInstaller.test.ts`       | 7 例 `result.success=false`，错误 `EPERM mkdir C:\tmp\ztools-plugin-installer-<pid>` | ✅              | **测试夹具/环境问题**：Windows 下使用 POSIX `/tmp` 硬编码路径，并共享固定目录名；并行与残留目录导致 EPERM                                                                      |
| `tests/main/desktopPetStorage.test.ts`     | junction 用例 `ENOENT mkdir ...\data\pet`；硬链接用例 `EISDIR`                       | ✅              | **测试环境问题**：Windows junction/硬链接在并行清理与重命名时语义不稳定                                                                                                        |
| `tests/main/gitMirrorFormat.test.ts`       | junction 未被拒绝、清理 `ENOTEMPTY`                                                  | ✅              | 同上，junction 检测/清理竞态                                                                                                                                                   |
| `tests/scripts/desktopPetUpstream.test.ts` | 期望 `Symbolic link`，实得 `EPERM rename`                                            | ✅              | 同上，junction 被并发重命名                                                                                                                                                    |
| `tests/scripts/fullPetBuild.test.ts`       | 文件级失败：`EPERM rename staging -> resources/dsh-pet`                              | ✅              | **环境问题**：全量并行时 `resources/dsh-pet` 被其他进程/扫描器占用，无法原子替换                                                                                               |

结论：全量 vitest 的 11 例失败**不构成 B1–B8 产品缺陷证据**；但它们使“全量单测全绿”不成立，属于测试基础设施债务（P2-1/P2-2）。

### 全量 E2E 失败清单与根因

首轮 7 例失败；其中 1 例已修复并单跑通过，1 例单跑通过，剩余 5 例：

| 用例                                                            | 失败表现                                              | 根因判定                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `desktop-pet-companion.spec.ts:183` 移除文字聊天面板后菜单/快跑 | `enablePet` 等待 `desktop-pet.html` 60s 超时          | **既有套件债务**：`src/renderer/desktop-pet.html` 已不再接入 `electron.vite.config.ts`（仅保留 `desktop-pet-runner`），当前完整桌宠使用 vendor `runtime/electron-helper/index.html`。该 spec 文件未被 B1–B8 修改，属基线既有问题。已单跑复现，非本批引入 |
| `desktop-pet-natural.spec.ts:278` 自然动作                      | 等待设置页正文 `桌面宠物` 超时                        | **既有套件债务 + 文案过期**：B6 将设置页标题改为“桌面伙伴”，该 spec 未同步；即使修正文案，后续仍会命中旧 `desktop-pet.html` 入口                                                                                                                         |
| `desktop-pet.spec.ts:525` / `:991`                              | 同上，`openGeneralSettings` 等待 `桌面宠物`           | 同上；文件未被 B1–B8 修改                                                                                                                                                                                                                                |
| `dsh-pet.spec.ts:329` 完整桌宠媒体/多宠物/访问控制              | 旧兼容页 `#pet-save` 60s 不可点                       | **B5 引入的测试债**：B5 按契约把旧兼容设置页设为只读，`#pet-save` 被禁用；该多宠物用例仍通过旧页保存，未迁移到原生设置页。产品行为符合 B5，测试需更新                                                                                                    |
| `string-tools.spec.ts:254`                                      | 状态等待 `超时` 未出现（仍在“正在从原文执行处理流…”） | **负载抖动**：单跑 4 passed / 1 skipped，通过。与 B1–B8 无关                                                                                                                                                                                             |
| `dsh-pet.spec.ts:501` 旧桌宠迁移并保留备份（已修复）            | `previousDesktopPet` 为 null                          | **B4 测试夹具缺陷**：首次启动已写入 `no-legacy` 迁移记录，测试再注入旧偏好时记录仍存在，迁移按“已有终态记录不重复迁移”跳过。已在测试中先删除该记录，复跑通过                                                                                             |

## 载入后一致性核对（多批共用热点文件）

| 文件                                              | 结论                             | 证据                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resources/dsh-pet-cai.cjs`                       | ✅ 无互相回退                    | B1 白名单校验在 `validateConfigurationDraft`（L41）由宿主注入 `editableKeys`；B3 `saveConfiguration`（L749）校验 revision 后走引擎配置路由；B5 `readonlySettingsScript`（L72/L917）。未发现直接读写 `main-config.jsonc`。`automaticWhispers` 仅出现在 L452 注释，门禁只看运行时/模型状态          |
| `src/main/core/floatingBallManager.ts`            | ⚠️ 集成成立，但启动顺序违背 §6.3 | `setEnabled` L356–371：先持久化开关，启用走 `syncFullPet`，关闭先隐藏再 `deriveCompanionDisplay(false)`；`deriveCompanionDisplay` L603–626 通过统一队列写 `display`。但 `prepareService` L419 先 `startService()`（会创建 `<home>/dsh-pet`），L425/L436 才执行 `migrateGeometry()` 写基线（P1-1） |
| `src/main/core/desktopPet/companionMigration.ts`  | ✅                               | `migrateDesktopCompanionSettings` 无条件写 `previous*`；空库 `reason:'no-legacy'`；`pending` 在启动时优先重试；`applyCompanionBaseline` 删除 `sizePercent`、按开关写 `display`、显式空模型；尺寸经 96/144/192 + 16:9 换算得到 228/341/455，与契约一致                                             |
| `src/main/core/desktopPet/dshPetRuntime.ts`       | ✅                               | L94 在 `startService()` 前归档 standalone-ai；L99 注入 `editableKeys`；L105 `createTray:false`；surface 初始隐藏、启动代次校验齐全                                                                                                                                                                |
| `internal-plugins/setting/.../GeneralSetting.vue` | ✅（功能）/ ⚠️（测试）           | 快照列表与恢复入口存在（E2E `companion-snapshots` 通过）；B6 标题改为“桌面伙伴”，但旧 E2E 仍等待“桌面宠物”（P1-2）                                                                                                                                                                                |

未发现两批同时对同一职责写入两条路径、或后一批覆盖前一批逻辑的回退迹象。唯一的产品契约偏差是上面的启动顺序问题。

## 契约覆盖表

图例：✅ 已实现且有测试；⚠️ 实现成立但本批未直接覆盖/有边界偏差；❌ 未实现。

### C1–C8 两套配置逻辑候选冲突点

| 项                                            | 结论              | 实现位置                                                                               | 对应测试                                                               |
| --------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| C1 显示：`display` vs `floatingBallEnabled`   | ✅（P2-4 小偏差） | `floatingBallManager.setEnabled` / `deriveCompanionDisplay`；`desktop-pet-surface.cjs` | `desktopCompanionHost.test.ts`、`desktopPetStorageIntegration.test.ts` |
| C2 尺寸：`size` vs `desktopPet.size`          | ✅                | `companionMigration.applyCompanionBaseline`                                            | `desktopCompanionMigration.test.ts`、`companionSnapshots.test.ts`      |
| C3 位置：`floatingBallPosition` vs `position` | ✅                | `companionMigration.migrateGeometry`                                                   | `desktopCompanionMigration.test.ts`、`desktopCompanionHost.test.ts`    |
| C4 宠物身份：旧 `petId` vs `pets[].id`        | ✅                | `src/shared/desktopPetTypes.ts` 归一化；`companionMigration`                           | `dshPetConfig.test.ts`、`desktopCompanionDrafts.test.ts`               |
| C5 `aiReactions` vs 碎碎念                    | ✅                | `desktopPetTypes` 退役并忽略；`dsh-pet-cai.cjs` L452 门禁                              | `desktopCompanionDrafts.test.ts`、`dshPetAutomaticGeneration.test.ts`  |
| C6 模型/凭据：CAI 与 standalone-ai            | ✅                | `dshPetModelService.ts`；`standaloneAiArchive.ts`                                      | `dshPetModelService.test.ts`、`standaloneAiArchive.test.ts`            |
| C7 `eventsRefreshSec.whisper` vs 说话间隔     | ✅                | `dsh-pet-cai.cjs` 门禁 + 刷新配置                                                      | `dshPetAutomaticGeneration.test.ts`                                    |
| C8 可编辑白名单                               | ✅                | `src/shared/desktopCompanionEditable.ts`（单一来源，经 `dshPetRuntime` 注入 cjs）      | `desktopCompanionDrafts.test.ts`、`dshPetConfig.test.ts`（摘要漂移）   |

### R1–R13 规则条目

| 风险                    | 结论             | 实现/测试                                                                                                                  |
| ----------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| R1 可见性双轨           | ✅               | `floatingBallManager.setEnabled`/`deriveCompanionDisplay`；`desktopCompanionHost.test.ts`                                  |
| R2 尺寸双轨             | ✅               | `applyCompanionBaseline` 显式写 228/341/455 并删 `sizePercent`；`desktopCompanionMigration.test.ts`                        |
| R3 坐标双轨             | ✅（待实机）     | `migrateGeometry` 按 workArea 夹取；`desktopCompanionMigration.test.ts`；负坐标/多屏未实机                                 |
| R4 身份常量与多宠物     | ⚠️               | `petId` 改为当前实例 id 已成立；但缺 `targetPetId` 时回退 `pets[0]`（P2-2），无多宠物 fixture                              |
| R5 `aiReactions` 假门禁 | ✅               | 字段退役并接受忽略；碎碎念只认 `whisperEnabled`；`desktopCompanionDrafts.test.ts`                                          |
| R6 模型/凭据双轨        | ✅               | CAI provider store 唯一、standalone 只读回退、reactions ref 归档；`dshPetModelService.test.ts`                             |
| R7 碎碎念旧键           | ✅               | 只认 `whisperEnabled` + `eventsRefreshSec.whisper`，`automaticWhispers` 不读取；`dshPetAutomaticGeneration.test.ts`        |
| R8 前后端白名单漂移     | ✅               | 单一来源注入 cjs，`trayEnabled` 排除；`desktopCompanionDrafts.test.ts`、`dshPetConfig.test.ts`                             |
| R9 静默迁移跳过         | ✅               | 记录驱动 + `reason` + 结构化日志；`desktopCompanionMigration.test.ts`                                                      |
| R10 空库/首次启动默认   | ❌               | **契约要求“显式基线先于引擎启动”，实际在 `startService()` 之后写基线（P1-1）**；`no-legacy` 记录本身成立                   |
| R11 默认值跳变          | ✅（待产品确认） | §6.2 显式覆盖表；`desktopCompanionMigration.test.ts`；341 基线观感需实机确认                                               |
| R12 无回滚记录          | ✅               | 无条件写 `previous*`、迁移前 `.bak`、失败保持 `pending` 并下次优先重试；单测 + 迁移 E2E                                    |
| R13 明文凭据复制/泄露   | ✅（残余风险）   | 原地复用、不读写值、只暴露 `hasKey`；`standaloneAiArchive.test.ts`、`dshPetModelService.test.ts`；静态明文存储仍是已知风险 |

## 发现的问题（按严重度）

### P1-1 显式基线写入晚于引擎启动，违背契约 §6.3

- 位置：`src/main/core/floatingBallManager.ts` L410–436；`src/main/core/desktopPet/dshPetRuntime.ts` L80–105
- 现象：`prepareService()` 先 `await fullPet.startService()`（引擎会创建 `<home>/dsh-pet`），之后才 `await migrateGeometry()` 写显式基线。
- 影响：空库首次启动时，引擎会先以 L1 默认值（`whisperEnabled=true`、`balanceEnabled=true`、`display=both`）开始运行，随后才被基线覆盖。窗口期很短，且 surface 尚未显示，但余额轮询等后台任务可能已开始；若基线写入失败，引擎仍处于已启动状态。
- 契约要求：基线必须在 `createStandaloneAi` 之前完成；失败时桌宠保持隐藏、不得以引擎默认值启动。
- 现状的失败边界：迁移失败会向上抛出，`setSurfaceVisible` 不会执行，显示层隐藏成立；但“引擎已以默认值启动”这一点未满足。
- 建议修复批次：B10（宿主预置基线与启动顺序）。修复后需新增断言：空库启动时 `startService` 前 `main-config.jsonc` 已存在基线字段。

### P1-2 既有 E2E 套件仍指向已下线入口与旧文案

- 涉及：`desktop-pet-companion.spec.ts:183`、`desktop-pet-natural.spec.ts:278`、`desktop-pet.spec.ts:525/:991`
- 根因：测试等待 `desktop-pet.html`；该入口未接入 `electron.vite.config.ts`，完整桌宠已改用 vendor `runtime/electron-helper/index.html`。另外旧测试等待“桌面宠物”，B6 已改为“桌面伙伴”。
- 归属：这些 spec 文件未被 B1–B8 修改，属基线遗留；不是本批产品缺陷，但阻塞“全量 E2E 全绿”。
- 建议修复批次：B9（E2E 现代化）。

### P1-3 B5 只读化后，多宠物旧页保存用例失效

- 位置：`tests/e2e/dsh-pet.spec.ts:329`
- 现象：旧兼容页 `#pet-save` 被 B5 禁用，测试 60s 不可点。
- 判定：产品行为符合 B5 契约，测试未迁移到原生设置页。属 B5 引入的测试债。
- 建议修复批次：B9（将该用例改用原生 `DesktopCompanionSetting` 的配置保存路径）。

### P2-1 全量 vitest 的 Windows 文件系统并行抖动

- 涉及 5 个文件：`pluginInstaller`、`desktopPetStorage`、`gitMirrorFormat`、`desktopPetUpstream`、`fullPetBuild`
- 现象：并行时 `EPERM/ENOENT/EISDIR/ENOTEMPTY`，单跑全通过。
- 归属：测试基础设施；非产品代码。
- 建议：统一用 `os.tmpdir()+mkdtemp`（替换 `/tmp` 硬编码），把 junction/硬链接/重命名类用例串行化或加互斥锁，构建类测试避免在共享 `resources/dsh-pet` 上并发。

### P2-2 可见性派生在缺失 `targetPetId` 时回退第一个实例

- 位置：`floatingBallManager.ts` L616–626
- 现象：迁移记录缺 `targetPetId` 时写入 `pets[0].display`；多宠物场景下可能写错实例。
- 影响：当前仅单实例 + tray 场景可用；多宠物扩展前需改为“缺目标则跳过并记录 pending”。

### P3-1 pnpm 依赖校验警告

- 每次 `pnpm` 运行前都会尝试安装依赖并报 `workspace hoist directory is not a real directory`（`internal-plugins/setting/node_modules` 为 junction），随后继续执行脚本。
- 影响：不影响结果，但会产生误导性警告并可能触发工作树外临时目录清理。属工作树搭建方式问题，建议后续改为真实目录或 `.npmrc` 关闭 `verifyDepsBeforeRun`。

### P3-2 companion 控制器测试不在 vitest 全量内

- `internal-plugins/companion/tests/controller.test.mjs` 使用 `node:test`，`pnpm exec vitest run` 不会收集。
- 本次已单独执行并通过（9/9）。建议纳入统一测试脚本，避免发布前漏跑。

## 已修复项（仅测试，B7 允许的例外）

1. `tests/main/windowsContextMenuIPC.test.ts`：给 `electron` mock 补 `app.isPackaged: false`，使 `isDevelopmentRuntime()` 在单测中走源码目录分支，避免读取不存在的 `process.resourcesPath`。复跑 8/8 通过。
2. `tests/e2e/dsh-pet.spec.ts`：迁移用例注入旧偏好前删除首次启动写入的 `desktopCompanionMigration` 记录，模拟真实旧库升级。复跑通过（41.3s）。

未修改任何产品代码、发布配置、版本号、changelog、`vendor/dsh-pet` 或主工作树。

## 待人工确认项

- 真实模型/TTS：本地版本地模型、远端 OpenAI 兼容模型、流式中断、密钥缺失时的门禁。
- 空库首次启动：在已配置 CAI 模型与余额查询的前提下，观察引擎启动到基线写入之间是否产生虚假碎碎念/余额请求（对应 P1-1）。
- 多宠物与角色能力：确认原生 `DesktopCompanionSetting` 是否完整覆盖旧页的“添加同类、删除、角色切换、访问控制”，再决定 B9 用例迁移方式。
- 109 段 WebM 逐段视觉、音频与缩放；多屏 DPI 与负坐标/工作区夹取。
- macOS、Linux 实机；安装包验收；Windows 右键菜单真实注册表回归。
- R9/R10：损坏 JSONC 的用户可见诊断、`${...}` 变量是否保持原样。

## 建议后续批次

1. **B9：E2E 套件现代化**（P1-2/P1-3）
   - 4 个旧 `desktop-pet.html` 用例改为当前完整桌宠 surface/原生设置页断言；
   - 多宠物用例改用原生设置保存路径；
   - 统一“桌面伙伴”文案，补充 `desktop-pet.html` 已下线的事实说明。
2. **B10：启动顺序与失败边界**（P1-1）
   - 在 `startService()` 之前完成显式基线写入；
   - 基线失败时保持服务未启动/隐藏，并保留 pending 重试；
   - 增加“空库启动前基线已存在”的单测与 E2E。
3. **B11：测试基础设施**（P2-1/P3-2）
   - 临时目录统一 `mkdtemp`，去除 `/tmp` 硬编码；
   - 文件系统/junction/构建类用例串行化；
   - 将 companion `node:test` 纳入统一测试入口；
   - 评估关闭 `verifyDepsBeforeRun` 或修复 setting `node_modules` 的 junction。
4. **B12：实机验收**（待人工确认项）
   - 真实模型/TTS/麦克风、多屏 DPI、109 段视觉、macOS/Linux、安装包与右键菜单。

---

# 最终复跑（B12，2026-11-05）

- 工作树：`c:\Workspace\ai-100\002-CAI.Tools\.agy-runs\desktop-companion-fusion`
- 环境：Windows，Electron 41.4.0（源码启动，未打包），Playwright 1.62.1，vitest 4.0.18
- 执行范围：只跑验证，不改产品代码、版本号、changelog、`vendor/dsh-pet`；未执行 git 写操作；未触碰主工作树
- 日志：`.agy-b12-typecheck.log`、`.agy-b12-typecheck-timed.log`、`.agy-b12-vitest-serial.log`、`.agy-b12-vitest-focused.log`、`.agy-b12-e2e.log`

## 交付判断

**有条件可以交付。**

- 条件 1：剩余 4 个 vitest 文件、11 例失败全部判定为测试基础设施缺陷（聚焦复跑 91 例全过），按 B11 测试基础设施批次处理，不作为产品阻塞项。
- 条件 2：真实模型/TTS/麦克风、多屏 DPI/负坐标、109 段逐段视觉、macOS/Linux、安装包与真实注册表回归仍需实机验收，本文件“待人工确认项”继续有效。
- 若发布标准要求“全量单测/E2E 全绿”，则仍被上述 4 个测试文件阻塞，不可直接放行。

## 门禁矩阵

| #   | 命令                                                               | 结果                                  | 耗时                    | 失败项/说明                                                                                |
| --- | ------------------------------------------------------------------ | ------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------ |
| 1   | `pnpm typecheck`（node + web + context-menu）                      | ✅ exit 0                             | 11.6s                   | 三项依次通过；仅有 P3-1 的 pnpm `verifyDepsBeforeRun` 警告，不影响结果                     |
| 2   | `pnpm exec vitest run --maxWorkers=1`（全量 142 文件）             | ❌ 1396 passed / 11 failed（4 文件）  | 295.34s                 | 见下方失败清单；用单 worker 串行执行，目的是消除 `/tmp` 硬编码与 junction 的跨文件并发争用 |
| 3   | 4 个失败文件聚焦复跑（同一进程内 4 文件）                          | ✅ 91 passed（34+23+10+24）/ 0 failed | exit 0                  | 与全量结果对照，证明失败依赖全量上下文而非产品断言                                         |
| 4   | `pnpm test:e2e`（含 `electron-vite build`）                        | ✅ 22 passed / 4 skipped / 0 failed   | 构建约 41s + 用例 11.0m | 源码 Electron、隔离数据目录、未打包；启动前 15177/15178 均空闲                             |
| 5   | `node --test internal-plugins/companion/tests/controller.test.mjs` | ✅ 9 passed                           | 0.13s                   | 该测试仍不在 vitest 收集范围（P3-2）                                                       |

### 全量 vitest 失败清单与根因归类（B12）

| 文件                                       | 失败例 | 全量表现                                                                             | 聚焦复跑 | 根因归类                                                                                               |
| ------------------------------------------ | ------ | ------------------------------------------------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------ |
| `tests/main/pluginInstaller.test.ts`       | 7      | `result.success=false`，`EPERM mkdir 'C:\tmp\ztools-plugin-installer-<pid>'`         | ✅ 10/10 | **测试基础设施**：POSIX `/tmp` 硬编码在 Windows 落到 `C:\tmp`，共享固定路径名易受残留目录/外部占用影响 |
| `tests/main/desktopPetStorage.test.ts`     | 2      | junction 用例 `ENOENT mkdir ...\data\pet`，随后清理 `ENOTEMPTY`；硬链接用例 `EISDIR` | ✅ 23/23 | **测试基础设施**：Windows junction/硬链接与递归清理语义不稳定，属夹具问题                              |
| `tests/main/gitMirrorFormat.test.ts`       | 1      | junction 未被拒绝（promise resolved），随后清理 `ENOTEMPTY`                          | ✅ 34/34 | **测试基础设施**：junction 创建/解析与清理时序在同进程多文件上下文下不稳定                             |
| `tests/scripts/desktopPetUpstream.test.ts` | 1      | 期望 `Symbolic link`，实得 `EPERM rename staging -> resources/dsh-pet`               | ✅ 24/24 | **测试基础设施**：输出 junction 下 `rename` 先在 Windows 返回 EPERM，未走到链接守卫断言                |
| `tests/scripts/fullPetBuild.test.ts`       | 0      | 本次全量通过                                                                         | ✅ 2/2   | 上一轮 `EPERM rename` 未复现，已消除                                                                   |

说明：即使 `maxWorkers=1`（文件级串行）全量仍失败，而同一批文件聚焦复跑全过，且失败断言全部集中在临时目录/junction/硬链接/清理语义，未触及任何产品行为断言。因此归类为**测试隔离与文件系统夹具缺陷**，不是 B1–B10 产品回归。与上一轮“纯并行抖动”的表述相比，本次更准确的结论是“全量上下文依赖 + Windows 文件系统语义敏感”。

### 全量 E2E 矩阵（26 例）

| #     | 用例                                                                                     | 结果                               | 耗时  |
| ----- | ---------------------------------------------------------------------------------------- | ---------------------------------- | ----- |
| 1     | `aiChat.spec.ts:572` 第三方插件通过宿主 aiChat 流式调用并管理工具循环                    | ✅                                 | 30.3s |
| 2     | `auto-update.spec.ts:52` 私有发布入口、更新限制及设置与插件目录重启保留                  | ✅                                 | 32.1s |
| 3     | `branding.spec.ts:72` CAI 品牌、Caicy 项目信息与原作者致谢                               | ✅                                 | 19.1s |
| 4     | `compact-header.spec.ts:135` 紧凑顶部栏作用于搜索页和插件页并可持久化                    | ✅                                 | 31.7s |
| 5     | `companion-snapshots.spec.ts:75` 设置页列出迁移快照并恢复，恢复前生成新备份              | ✅                                 | 20.2s |
| 6     | `companion-todos.spec.ts:116` 隐藏伙伴时原生待办与兼容视图共享并跨重启保存               | ✅                                 | 40.1s |
| 7     | `desktop-pet-companion.spec.ts:145` 完整桌宠菜单保留日常入口且旧文字聊天面板已移除       | ✅                                 | 20.9s |
| 8     | `desktop-pet-companion.spec.ts:197` 旧兼容设置页在 CAI 下只读且不泄露旧密钥              | ✅                                 | 20.1s |
| 9     | `desktop-pet-runner.spec.ts:135` 快跑：真实跳跃、失焦暂停、结算重开、返回恢复与重启纪录  | ✅                                 | 53.1s |
| 10    | `desktop-pet-runner.spec.ts:247` 游戏期间关闭桌宠设置不会恢复隐藏宠物                    | ✅                                 | 23.7s |
| 11    | `desktop-pet-runner.spec.ts:305` 拖动设备位置恢复与 LV1/LV3 飞鸟、圆形下蹲、阶段横幅截图 | ✅                                 | 34.2s |
| 12    | `dsh-pet.spec.ts:385` 完整桌宠媒体、多宠物、待办、角色切换和访问控制                     | ✅                                 | 45.9s |
| 13    | `dsh-pet.spec.ts:521` 原生伙伴设置保存并在重启后恢复                                     | ✅                                 | 35.1s |
| 14    | `dsh-pet.spec.ts:601` 旧桌宠偏好在真实数据目录中迁移并保留备份                           | ✅                                 | 19.3s |
| 15    | `local-edition.spec.ts:61` 本地版首次免登录、旧入口收敛、插件存储与主题快捷键可用        | ✅                                 | 24.2s |
| 16    | `plugin-esc-hide.spec.ts:100` 插件内 ESC 直接隐藏主窗口并返回搜索                        | ✅                                 | 24.5s |
| 17–19 | `private-sync.spec.ts:18/231/333` 私有部署与账号流程                                     | ⏭ 跳过（本地版不适用，既有 skip） | —     |
| 20    | `string-tools.spec.ts:204` 单步工作台简化操作，多步展开并保护未保存规则                  | ✅                                 | 18.1s |
| 21    | `string-tools.spec.ts:254` 统一工作台支持现有转换和新增编解码，错误不发布旧结果          | ✅                                 | 24.4s |
| 22    | `string-tools.spec.ts:386` 常用流支持跨步骤、复制编辑、动态指令和实例重启恢复            | ✅                                 | 46.7s |
| 23    | `string-tools.spec.ts:453` 字符串上下文推荐保留原文并明确切回 Unicode 解码               | ✅                                 | 17.9s |
| 24    | `string-tools.spec.ts:538` 手动复制和快捷键使用真实宿主剪贴板                            | ⏭ 跳过（既有 skip）               | —     |
| 25    | `windows-context-menu.spec.ts:143` 右键菜单：真实只读入口、草稿、部分失败及批次撤销      | ✅                                 | 32.1s |
| 26    | `ztools.spec.ts:8` 启动主窗口、打开内置设置插件并截图                                    | ✅                                 | 19.3s |

## 契约逐条最终状态

### C1–C8

| 项                                            | 最终状态           | 实现位置                                                                                             | 测试依据                                                                                             |
| --------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| C1 显示：`display` vs `floatingBallEnabled`   | ✅                 | `floatingBallManager.prepareService/deriveCompanionDisplay`（L412–439、L618+）                       | `desktopCompanionHost.test.ts`（含空库顺序用例）、`desktopPetStorageIntegration.test.ts`、E2E #7/#13 |
| C2 尺寸：`size` vs `desktopPet.size`          | ✅                 | `companionMigration.applyCompanionBaseline`                                                          | `desktopCompanionMigration.test.ts`、`desktopCompanionHost.test.ts`                                  |
| C3 位置：`floatingBallPosition` vs `position` | ✅（多屏实机待验） | `floatingBallManager.migrateGeometry`（L452–601）                                                    | `desktopCompanionMigration.test.ts`、`desktopCompanionHost.test.ts`                                  |
| C4 宠物身份：旧 `petId` vs `pets[].id`        | ✅                 | `companionMigration.resolveCompanionTarget`（L55–76）；`resolveCompanionTarget` 唯一命中或单实例才写 | `desktopCompanionHost.test.ts:477` 多实例跳过、E2E #12 多宠物                                        |
| C5 `aiReactions` vs 碎碎念                    | ✅                 | `src/shared/desktopPetTypes.ts` 退役；`resources/dsh-pet-cai.cjs` 门禁                               | `desktopCompanionDrafts.test.ts`、`dshPetAutomaticGeneration.test.ts`                                |
| C6 模型/凭据：CAI 与 standalone-ai            | ✅                 | `dshPetModelService.ts`、`standaloneAiArchive.ts`、`dshPetRuntime.ts`（启动前归档）                  | `dshPetModelService.test.ts`、`standaloneAiArchive.test.ts`、`dshPetRuntime.test.ts`                 |
| C7 `eventsRefreshSec.whisper` vs 说话间隔     | ✅                 | `resources/dsh-pet-cai.cjs` 门禁 + 刷新配置                                                          | `dshPetAutomaticGeneration.test.ts`                                                                  |
| C8 可编辑白名单                               | ✅                 | `src/shared/desktopCompanionEditable.ts` 单一来源，经 `dshPetRuntime` 注入 cjs（L229–232）           | `desktopCompanionDrafts.test.ts`、`dshPetConfig.test.ts`                                             |

### R1–R13

| 风险                    | 最终状态                     | 实现/测试依据                                                                                                                                                                                                          |
| ----------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1 可见性双轨           | ✅                           | `floatingBallManager` 开关唯一真相 + `deriveCompanionDisplay`；`desktopCompanionHost.test.ts`                                                                                                                          |
| R2 尺寸双轨             | ✅（多屏 DPI 实机待验）      | `applyCompanionBaseline` 显式 228/341/455 并删 `sizePercent`；`desktopCompanionMigration.test.ts`                                                                                                                      |
| R3 坐标双轨             | ✅（负坐标/多屏实机待验）    | `migrateGeometry` 按 workArea 夹取；`desktopCompanionMigration.test.ts`                                                                                                                                                |
| R4 身份常量与多宠物     | ✅（按 §6.1 口径）           | 无唯一目标时 `skipped-ambiguous`，不再回退 `pets[0]`；`desktopCompanionHost.test.ts:477`、E2E #12。注：契约 §3 写“回落第一个实例”，与 §6.1-5 的“禁止默认改 pets[0]”存在口径冲突，实现取更安全的 §6.1，建议后续统一文案 |
| R5 `aiReactions` 假门禁 | ✅                           | 字段退役并接受忽略；`desktopCompanionDrafts.test.ts`                                                                                                                                                                   |
| R6 模型/凭据双轨        | ✅                           | CAI provider store 唯一、standalone 只读回退、reactions ref 归档；`dshPetModelService.test.ts`、`standaloneAiArchive.test.ts`                                                                                          |
| R7 碎碎念旧键           | ✅                           | 只认 `whisperEnabled` + `eventsRefreshSec.whisper`；`dshPetAutomaticGeneration.test.ts`                                                                                                                                |
| R8 前后端白名单漂移     | ✅                           | 单一来源注入；`desktopCompanionDrafts.test.ts`、`dshPetConfig.test.ts`                                                                                                                                                 |
| R9 静默迁移跳过         | ✅                           | 记录驱动 + `reason` + 结构化日志；`desktopCompanionMigration.test.ts`                                                                                                                                                  |
| R10 空库/首次启动默认   | ✅（本轮由 ❌ 转正）         | `prepareService` 先 `openOfflineConfiguration → migrateGeometry` 写基线，再 `startService`（L421–439）；断言“写入调用顺序 < 启动顺序”见 `desktopCompanionHost.test.ts:448–476`                                         |
| R11 默认值跳变          | ✅（341 基线观感待产品确认） | §6.2 显式覆盖表；`desktopCompanionMigration.test.ts`                                                                                                                                                                   |
| R12 无回滚记录          | ✅                           | 无条件 `previous*`、迁移前 `.bak`、失败保持 `pending`；单测 + E2E #14                                                                                                                                                  |
| R13 明文凭据复制/泄露   | ✅（残余风险：静态明文存储） | 原地复用、不读写值、只暴露 `hasKey`；`standaloneAiArchive.test.ts`、`dshPetModelService.test.ts`                                                                                                                       |

## 与上一轮（B7 验收）的差异

| 项                       | 上一轮                                           | 本轮                             | 消除方式                                                                                                                                                                                                       |
| ------------------------ | ------------------------------------------------ | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 全量 E2E                 | 18 passed / 7 failed / 4 skipped                 | 22 passed / 0 failed / 4 skipped | B9 删除指向已下线 `desktop-pet.html` 的 `desktop-pet.spec.ts`、`desktop-pet-natural.spec.ts`；`desktop-pet-companion.spec.ts` 改断当前完整桌宠 surface；多宠物用例迁移到原生设置保存路径；文案统一为“桌面伙伴” |
| 启动顺序（P1-1）         | 基线在 `startService()` 之后写                   | 基线先落盘、再启动引擎           | B10 重排 `prepareService`；新增顺序断言与“基线失败不启动”用例                                                                                                                                                  |
| 可见性多宠物回退（P2-2） | 缺 `targetPetId` 回退 `pets[0]`                  | 唯一目标才写，否则告警跳过       | B10 改用 `resolveCompanionTarget`；新增多实例跳过用例                                                                                                                                                          |
| `fullPetBuild`           | 全量 `EPERM rename staging -> resources/dsh-pet` | 全量通过                         | 串行复跑不再复现；判定为并行/占用敏感                                                                                                                                                                          |
| 其余 4 个 vitest 文件    | 11 例失败                                        | 11 例失败（文件数 5→4）          | 未消除；失败断言与上一轮同类（`/tmp` 硬编码、junction/硬链接、清理竞态），聚焦复跑 91 例全过                                                                                                                   |
| 15177 端口               | 被占导致 B10 的 E2E 未跑                         | 空闲，全量 E2E 正常执行          | 运行前确认 15177/15178 均空闲                                                                                                                                                                                  |

## 遗留项

1. **P2-1 测试基础设施（阻塞“全量单测全绿”）**：`pluginInstaller`、`desktopPetStorage`、`gitMirrorFormat`、`desktopPetUpstream` 4 文件 11 例。建议 B11：临时目录统一 `os.tmpdir()+mkdtemp`（去掉 POSIX `/tmp` 硬编码）；junction/硬链接/重命名与清理类用例串行化或加互斥；构建类测试避免共享 `resources/dsh-pet`。
2. **P3-1**：pnpm `verifyDepsBeforeRun` 每次都因 `internal-plugins/setting/node_modules`（junction）报 `workspace hoist directory is not a real directory`，随后继续执行；不影响结果。
3. **P3-2**：companion 控制器 `node:test` 仍未纳入 vitest 统一入口（本轮手动执行 9/9 通过）。
4. **实机验收**：真实模型/TTS/麦克风、空库首启真实副作用、多屏 DPI 与负坐标、109 段 WebM 逐段视觉/音频、macOS/Linux、安装包、Windows 右键菜单真实注册表回归。
5. **契约口径**：R4 在 §3 与 §6.1-5 的表述相互冲突，实现已按更安全的“歧义即跳过”执行，建议更新契约文字。
6. **残余风险**：provider 凭据仍为设备库静态明文（R13），加密方案未实施；dsh-pet 素材非商用许可（U2）仍需发布前拍板。
