# CAI 品牌与私有仓库实施计划

**目标：** 将产品显示名改为 CAI，使用以 CAI 字母为主体的新 logo，并解除 GitHub 上游 fork 关系后转为私有仓库。

**实施范围：** 产品名称和相关现有测试由品牌文本任务处理；logo、图标生成与 GitHub 设置由主任务处理。保留当前工作区已有改动，不提交、推送或发布。

- [x] 更新 `package.json`、`electron-builder.yml`、`src/shared/localEdition.ts` 的产品名称和描述；保留内部 Windows 可执行文件名，防止破坏已有开机自启路径。
- [x] 更新主窗口、通知、托盘、设置插件及内置插件中的显示文案，保持仓库 URL 与 repo 标识 `Caicy/CAI.Tools`。
- [x] 同步现有品牌、窗口标题、本地版身份和运行时说明测试，运行对应 Vitest 与类型检查。
- [x] 主任务完成 CAI 字母 logo，生成应用、安装和托盘图标，执行源码 Electron 品牌 E2E。
- [x] 主任务在 GitHub 完成身份验证、解除 fork 关系、转为私有，并回读实际仓库状态。

**兼容边界：** 保留 `tools.cai.local`、`.cai-tools`、ZTOOLS 插件 API、LMDB 键名、Git 镜像 BEGIN/END 格式、原作者致谢与 MIT 许可。历史文档和既有路径不批量重写。内部 `CAI.Tools.exe` 名称保持稳定，避免旧开机自启注册失效；界面、快捷方式、安装包显示名称使用 CAI。私有仓库版本通过用户已登录的浏览器手动下载，应用内匿名检查与安装入口关闭。

**验证：** 文本差异审阅、`pnpm test -- tests/main/localEdition.test.ts tests/main/runtimeCompatibility.test.ts tests/main/upstreamUpdateNotice.test.ts tests/main/updateSource.test.ts tests/main/gitMirrorFormat.test.ts`、`pnpm typecheck:node`、`pnpm typecheck:web`。源码 E2E 使用临时数据目录，不读取真实用户数据，不为测试打包应用。

**品牌文本任务实际验证：** `pnpm test` 因现有依赖状态触发安装检查并报告 `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`，未执行重装。改为调用已安装的 `node node_modules/vitest/vitest.mjs run`，覆盖 localEdition、runtimeCompatibility、upstreamUpdateNotice、updateSource、gitMirrorFormat、githubLocalUpdate、storage3 共七文件。默认系统临时目录在 Git 镜像路径检查中遇到沙箱 `realpath` 权限错误；将 `TEMP`、`TMP` 显式设为仓库内 `test-results/branding-temp` 后，107 个测试全部通过。直接运行已安装的 `typescript/bin/tsc --noEmit -p tsconfig.node.json --composite false` 与 `vue-tsc/bin/vue-tsc.js --noEmit -p tsconfig.web.json --composite false` 均通过。改动测试的 Prettier 和 `git diff --check` 通过。安装升级与真实设备验收未执行。

**主任务最终实施与验证：**

- Logo 使用仓库原生 SVG 流程重绘为蓝底白色粗体 CAI；同步生成 11 个 PNG、7 尺寸 ICO 和 7 尺寸 ICNS 成员，回读实际图像尺寸、透明通道及容器结构全部通过。源文件为 `resources/branding/cai-tools.svg` 和 `cai-tools-tray.svg`。
- 私有策略由 `src/shared/updateSource.ts` 定义，启动不实例化平台更新器，旧自动检查偏好和旧更新 IPC 无法启用匿名请求、下载、安装。关于页改为系统浏览器发布页入口。保留原作者、MIT 许可、数据路径和内部 Windows exe 名称；根包加 `private: true`。现有公开 feed 自动升级验收工作流显式拒绝运行，发布流程保留。
- 在 GitHub 网页完成解除 `ZToolsCenter/ZTools` fork 关系；设置页明确显示仓库 private，主页无 fork 来源标记。仓库地址仍为 `https://github.com/Caicy/CAI.Tools`。截图：`test-results/branding/github-private.png`。
- 设置 `pnpm_config_verify_deps_before_run=false` 复用已有依赖，避免 pnpm 自动重装。`pnpm typecheck` 完整通过（node、web、context-menu）。10 个相关 Vitest 文件、122 项测试通过。全量 Vitest 结果为 1077 通过、9 失败：7 项插件安装测试硬编码 `C:/tmp` 被沙箱拒绝，2 项 Windows 注册表实机测试因权限被拒绝；本轮未修改这些实现。
- `pnpm test:e2e branding.spec.ts auto-update.spec.ts compact-header.spec.ts plugin-esc-hide.spec.ts` 使用源码构建、隔离数据执行。沙箱内 Electron 崩溃，沙箱外重跑品牌、紧凑顶部栏、插件 ESC 3 项通过。私有分发测试的浏览器交接和 IPC 断言已通过，第二次启动触及原 120 秒总时限；依据 trace 将双启动测试总时限增至 240 秒，再用已有源码构建单独复跑，通过（1 项，约 1.2 分钟）。共 4 项相关 E2E 通过。
- 相关文件 Prettier 和 `git diff --check` 通过。未打包、安装、提交、推送或发布；原有 `.gitignore`、打包排除项及未跟踪资料保留。真实安装升级、多屏和 DPI 未验收。
