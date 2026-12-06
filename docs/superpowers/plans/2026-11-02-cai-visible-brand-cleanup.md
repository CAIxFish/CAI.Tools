# CAI visible brand cleanup implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 清理产品展示面的 ZTools 品牌残留，让 CAI 成为统一主品牌，并完整保留上游归属。

**Architecture:** 基于当前含未提交改动的工作树做定向文案和资源清理，不改变 IPC、插件协议、数据命名空间、账号能力开关或外链目标。此次范围是已有审计清单，原生子任务交接成本高于收益，由主 agent 就地实施。

**Tech Stack:** Electron、Vue、TypeScript、原生插件 preload、Playwright Electron。

## Task 1: 当前展示名称和反馈

- [x] `GeneralSetting.vue`：将壁纸保存路径说明改为“图片副本保存在本机数据目录的 avatar 文件夹，超宽图片会自动压缩”，同时适配自定义数据根目录。
- [x] `NpmInstallPanel.vue`：示例改成 `@scope/example-plugin 或 example-plugin`。
- [x] `pluginInstaller.ts`：无效插件包提示使用 CAI；导出前缀使用 `cai-plugins-`。
- [x] `accessibilityPermissionGate.ts`：权限重置失败提示中的宿主名改为 CAI。
- [x] `resources/preload.js`：`getAppName: () => 'CAI'`，补充职责与返回值 JSDoc。

## Task 2: 品牌与上游信息层级

- [x] `AboutSetting.vue`：标题区只保留当前本地版本；上游版本、原项目链接、原作者赞助入口集中放在原作者与致谢区。保留 ZTools、Zing、ZToolsCenter、MIT 和原版权行。
- [x] `marketAssets.ts`：删除未消费的 `marketBannerImage` 导入与导出。
- [x] 删除全仓无显示引用的 `assets/market/ztools-banner.png` 与 `src/renderer/src/assets/image/default-line.png`。

## Task 3: 隐藏历史页面和提示

- [x] `AccountSetting.vue`、`AccountLoginDialog.vue`、`SyncSetting.vue`：账号、同步文案改用中性名称，不暗示 CAI 提供官方账号服务。
- [x] `AfdianPaymentWindow.vue`、`afdian-payment.html`、`afdianPaymentWindow.ts`：收银台标题、默认商品和错误提示使用中性支付文案，不把上游赞助包装为 CAI 赞助。
- [x] `LegacyImportWindow.vue`：迁移提示使用“旧版本数据”“历史数据”；保留已禁用的启动状态。
- [x] `api/plugin/user.ts`、`api/plugin/payment.ts`：历史登录错误提示去除产品名。`officialAIService.ts` 保留真实供应商来源名称，避免改变公开模型 ID 兼容性。
- [x] 同步现有历史页面测试中的文字断言，不新增机械字符串单元测试。

## Task 4: 验证与验收

- [x] 更新现有 `tests/e2e/branding.spec.ts`，核对版本区无旧品牌、上游链接位于致谢区、真实插件 `getAppName()` 返回 CAI。
- [x] 检查定向 diff 与余留命中，确认没有覆盖已有改动。
- [x] 执行 `pnpm typecheck` 和 `pnpm build:setting`。
- [x] 执行源码构建后运行 `pnpm exec playwright test --config=playwright.e2e.config.ts tests/e2e/branding.spec.ts`，使用隔离数据和源码 Electron，不打包。检查生成的主界面、关于页和致谢截图。
- [x] 执行与历史登录提示有关的现有单元测试。报告未验证的 macOS 实机和真实安装包边界。

## 验证记录

- `pnpm typecheck`：通过。
- `pnpm build:setting`：通过；保留现有 Rollup 跨 chunk 循环依赖警告，本轮不改相关模块结构。
- 定向 Vitest：6 个文件、33 项测试通过（pluginUserToken、pluginUserPreload、pluginPreloadInternalApi、pluginInstaller、localCapabilities、localEdition）。
- 品牌专项源码 Electron E2E：1 项通过；核对主入口图标、关于页品牌层级、插件宿主名、壁纸说明，以及 4 个链接目标。已查看主窗口、关于页、致谢截图。
- 沙箱内 Electron GPU 子进程以 0xC0000135 退出，沙箱外同一用例通过。验证命令临时设置 `pnpm_config_verify_deps_before_run=false`，避免 pnpm 12 自动检查依赖；未修改项目依赖配置。
- 当前轮次定向差异保存在忽略目录 `test-results/brand-cleanup/current-turn.patch`，原始快照保存在同目录 `baseline.json`，便于与既有未提交工作区改动分开核对。
- 未验证：macOS 实机权限错误分支、真实 npm 安装失败/插件导出操作、真实安装包，以及远端市场和第三方插件自己携带的品牌内容。未打包、安装、提交、推送或发布。
