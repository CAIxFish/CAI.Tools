# CAI.tools 独立化与 ZTools 生态兼容性审计报告

## 2026-12-06 复审

范围为云端 `preview` 工作区，基于 `09d594dd` 及当前改动。应用日常开发、源码构建、发布与用户手动更新都走 CAI 的仓库。ZTools 市场是保留的第三方插件来源。远端 `master` 的 `eb5ad261` 仍含两个指向 ZTools 的 Git 子模块，本次结论适用于工作区中的 `preview`。

| 环节       | 源码和配置所示行为                                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 克隆与构建 | `preview` 直接追踪 API 类型、插件 CLI 和原生源码。设置插件从 `file:../../ztools-api-types` 读取类型。离线利用缓存安装两套锁文件成功，源码构建通过。                 |
| 主程序更新 | 构建配置、开发更新配置、发布脚本与应用内更新入口都指向 `CAIxFish/CAI.Tools`。当前采用私有分发，用户登录 GitHub 后手动下载安装包。本次已移除旧的 ZTools 发布查询。   |
| 本地功能   | 启动、设置、内置工具和本地插件开发可以在市场不可用时使用。内置注册名和来源信息受到保护，市场响应及同名插件包无法替换内置工具。                                      |
| 第三方插件 | 兼容接口 `window.ztools` 和本地 `.zpx`／ZIP 导入保留。市场目录、按需下载、第三方插件更新或从市场补装仍依赖市场及其下载源。插件 CLI 的 ZTools 投稿命令属于可选工具。 |
| 原生模块   | Windows 和 macOS 发布仍使用仓库中的三个固定二进制。本仓库已收录候选源码及原生构建工作流，还需验证构建结果、版本映射及版权材料，再接入正式发布流程。                 |

本轮通过 1,042 项单元测试及 12 项源码 Electron 端到端测试。端到端测试在 Electron 请求层拦截 ZTools 市场访问，并验证 CAI 首次启动、设置、字符串处理、本地插件和安装冲突保护。普通模式的网络冒烟检查覆盖启动、打开通用设置和约 15 秒静置，观测到零外部请求，随后主动访问市场成功。Linux 结果的范围限于源码运行，Windows 安装和 Windows／macOS 原生制品尚待对应平台验收。

相关入口见 [发布说明](./docs/releasing.md)、[市场配置](./src/main/api/renderer/pluginMarketConfig.ts)、[原生源码追溯](./docs/native-source-provenance.md) 和 [端到端验证](./tests/e2e/local-edition.spec.ts)。

## 历史审计快照

> **审计基准版本**：CAI v3.2.0-preview.4 (Commit: c86e5000)  
> **审计日期**：2026-11-22  
> **审计范围**：产品身份与品牌、更新与发布体系、许可证与第三方版权、插件生态兼容性、技术继承与代码演进、兼容性测试体系  
> **审计性质**：只读审计与技术/合规排查（未修改任何项目源代码及配置文件）

---

## 1. 执行摘要

CAI.tools（以下简称 CAI）是以开源项目 ZTools（基线版本 3.2.0，MIT 许可证）为基础进行二次开发的本地工具箱。本次审计旨在系统性评估 CAI 作为独立产品的现状，以及对 ZTools 插件生态的长期兼容能力。

### 核心结论

1. **产品身份与品牌独立性**：**基本确立独立产品形态，但仍存遗留硬编码**。应用标识（`tools.cai.local`）、产品名（`CAI`）、安装包（`CAI.Tools`）、主窗口、关于页面均已完成独立品牌化；数据目录完全独立（`~/.cai-tools`），排除了上游数据探测与导入。然而，`scripts/version-utils.mjs` 中仍硬编码指向 ZTools 官方 GitHub 下载地址，`scripts/sync-release-server.mjs` 仍残留上游发布同步脚本，`.gitmodules` 仍指向 `ZToolsCenter` 官方仓库。
2. **发布与更新体系**：**已独立切换至自有私有分发模型**。通过 `.github/workflows/build.yml` 构建并发布至 `Caicy/CAI.Tools` 的 GitHub Release；应用内默认启用私有分发保护（`GITHUB_RELEASES_PRIVATE = true`），彻底阻断了匿名自动检查和向上游拉取更新的可能。
3. **许可证与版权合规**：**存在重大版权与许可证冲突隐患（需紧急处置）**：
   - **GPL-3.0 传染风险（P0）**：项目依赖了 `@andresaya/edge-tts`（GPL-3.0-only，`resources/licenses/edge-tts-GPL-3.0.txt`），并在运行时中打包。CAI 主项目采用 MIT 许可证，直接静态/动态依赖 GPL-3.0 模块存在严重的许可证传染与合规风险。
   - **ztools-api-types 授权链断裂（P0）**：子模块 `ztools-api-types/package.json` 明确自述“直接 Copy uTools 的”；`scripts/sync-api-types.js` 脚本直接拉取 `uTools-Labs/utools-api-types` 仓库并正则替换为 `ztools`，但在其 `LICENSE` 中直接声明为 `Copyright (c) 2021 ZTools-Labs`（MIT）。uTools 类型定义的原始著作权及商业授权链条不清晰。
   - **原生 C++ 模块源码缺失（P0）**：`resources/lib/win/ztools_native.node` 与 `mac/ztools_native.node` 均为直接提交的预编译二进制文件，代码库内完全没有 C++ 源码及构建脚本。该模块来源于上游 `ZTools-native-api`，一旦遇到 Electron/Node ABI 变动或缺陷修复，CAI 无法独立维护与编译。
   - **桌宠资产非商业性限制（P1）**：`vendor/dsh-pet` 动画与角色素材采用 CC BY-NC-SA 4.0 许可，明确禁止商业化使用，若 CAI 未来有商业运营规划将构成法律障碍。
4. **ZTools 插件生态兼容性**：**核心运行时与数据隔离完备，API 覆盖度达 88.8%，但存在异步化差异与官方能力断开**：
   - **格式与配置**：完整支持 `plugin.json` 规范、6 种命令匹配类型（字符串/正则/over/img/files/window）以及 `.zpx`（brotli/gzip ASAR）和 `.zip` 格式，原生模块自动 unpack 机制完备。
   - **API 兼容度**：`ztools-api-types` 声明的 89 项顶级 API 中，`resources/preload.js` 实现了 79 项（88.8%）。缺失的 10 项主要为云同步（`onDbPull`）、官方账号（`fetchUserServerTemporaryToken`）、支付系统（`openPayment`、`isPurchasedUser` 等）及未实现辅助函数。
   - **行为差异**：`setExpendHeight`、`hideMainWindow`、`showMainWindow`、`setSubInput` 等在 uTools 原型中为同步返回布尔值，在 CAI 中因跨进程 IPC 封装为异步返回 `Promise`；`getAppName()` 返回 `'CAI'` 而非 `'ZTools'`；插件视角下 `getAppVersion()` 固定返回 `'3.2.0'` 兼容基线。
   - **插件市场外部依赖**：插件市场后端地址硬编码指向 ZTools 官方服务器 `https://z-tools.top/api/market`。虽然采用匿名请求（剥离 Authorization），但若 ZTools 官方服务器停服，CAI 的在线市场将彻底失效。
5. **代码演进与架构健康度**：启动器内核、LMDB 存储、WebContentsView 视图调度设计成熟；但存在上游残留死代码（如 `src/main/core/sync/` 完整旧云同步客户端、`scripts/sync-release-server.mjs`），且自研的 Git Mirror 协议仍处于半成品阶段。

---

## 2. 独立化检查表

| 检查项                             | 当前状态             | 证据文件与代码位置                                                                                                                                                                                                                                                                        | 风险等级 | 结论与建议                                                                |
| ---------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------- |
| **应用包名 (package.json)**        | 独立                 | [package.json:2-15](file:///C:/Workspace/ai-100/002-CAI.Tools/package.json#L2-L15): `name: "CAI"`, `author: "Caicy"`, `homepage/repository/bugs` 均指向 `Caicy/CAI.Tools`                                                                                                                 | 无       | 已具备独立身份                                                            |
| **应用标识 (appId / productName)** | 独立                 | [electron-builder.yml:1-2](file:///C:/Workspace/ai-100/002-CAI.Tools/electron-builder.yml#L1-L2): `appId: tools.cai.local`, `productName: CAI`, `executableName: CAI.Tools`                                                                                                               | 无       | 已完成标识独立，与上游 `link.eiot.ztools` 隔离                            |
| **桌面安装与文件关联**             | 独立兼顾兼容         | [electron-builder.yml:47-51](file:///C:/Workspace/ai-100/002-CAI.Tools/electron-builder.yml#L47-L51): `ext: zpx`, `name: CAI Plugin`. [installer.nsh:2-18](file:///C:/Workspace/ai-100/002-CAI.Tools/build/installer.nsh#L2-L18): 清理旧版 `ztools-agent.exe` 及注册表 `link.eiot.ztools` | 低       | 成功接管 `.zpx` 关联并提供升级自愈                                        |
| **软件关于页与展示**               | 独立规范             | [AboutSetting.vue:148-280](file:///C:/Workspace/ai-100/002-CAI.Tools/internal-plugins/setting/src/views/AboutSetting/AboutSetting.vue#L148-L280): 标题显示 `CAI`，独立外链至 `Caicy/CAI.Tools`，在致谢区保留 Zing 与 ZTools 原项目链接及 MIT 许可                                         | 无       | 既确立独立品牌，又合规保留了原作者致谢                                    |
| **数据目录与存储隔离**             | 独立且安全           | [appDataPaths.ts:35-41](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/core/appData/appDataPaths.ts#L35-L41): 根目录 `~/.cai-tools`，环境变量 `ZTOOLS_DATA_ROOT`；拒绝探测或导入 `~/.ztools`                                                                                          | 无       | 彻底防止与上游数据目录污染或意外覆盖                                      |
| **更新发布脚本**                   | **存在上游残留**     | [scripts/version-utils.mjs:81-87](file:///C:/Workspace/ai-100/002-CAI.Tools/scripts/version-utils.mjs#L81-L87): `getDownloadUrl` 硬编码 `https://github.com/ZToolsCenter/ZTools/releases/download/...` 及 `ZTools-${version}-...` 文件名                                                  | **P0**   | **必须修复**：若执行 `pnpm updater` 会向更新说明注入上游下载地址          |
| **更新服务同步脚本**               | **存在废弃代码**     | [scripts/sync-release-server.mjs:101-130](file:///C:/Workspace/ai-100/002-CAI.Tools/scripts/sync-release-server.mjs#L101-L130): 向 `ZTOOLS_RELEASE_SYNC_URL/api/third-party/app-releases` 发送同步请求                                                                                    | **P2**   | CI 中已不调用，属于无用残留，建议删除                                     |
| **子模块 Git 引用**                | **依赖上游仓库**     | [.gitmodules:1-6](file:///C:/Workspace/ai-100/002-CAI.Tools/.gitmodules#L1-L6): 依然指向 `ZToolsCenter/ztools-plugin-cli.git` 与 `ZToolsCenter/ztools-api-types.git`                                                                                                                      | **P1**   | 若上游仓库删除或改私有，会导致递归 clone 失败，应迁移到自有 fork 或子目录 |
| **官方云服务依赖**                 | 已物理切断           | [localCapabilities.ts:55-61](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/renderer/localCapabilities.ts#L55-L61): 账号、支付、云同步等 38 个 IPC 通道统一返回 `OFFICIAL_CAPABILITY_UNAVAILABLE`                                                                                 | 无       | 架构层面已阻断所有官方中心化网络请求                                      |
| **插件市场服务端**                 | **依赖上游基础设施** | [syncServerUrl.ts:6-8](file:///C:/Workspace/ai-100/002-CAI.Tools/src/shared/syncServerUrl.ts#L6-L8) 与 [pluginMarketConfig.ts:6](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/renderer/pluginMarketConfig.ts#L6): 市场地址固定为 `https://z-tools.top/api/market`               | **P1**   | 严重依赖上游服务器可用性；缺乏自定义市场或镜像源配置机制                  |
| **内部残留标识**                   | 兼容性保留           | `resources/ztools-install-info.json`、`.ztools-nsis-installed`、`ztools_native.node`、`window.ztools`                                                                                                                                                                                     | 低       | 属于运行时兼容与安装状态机标记，不影响品牌独立，建议保留                  |

---

## 3. 插件兼容性矩阵

本矩阵对照 ZTools 官方 API 定义（`ztools-api-types/ztools.api.d.ts`）与 CAI 当前实现（`resources/preload.js`、`src/main/api/plugin/`）：

| 兼容项目                              | ZTools 原有能力                                                                                         | CAI.tools 当前实现                                                                                          | 兼容状态                   | 验证依据                                                                                                                                                                                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **插件格式 (plugin.json)**            | 支持 standard UI 与无界面插件，6 种 cmd 匹配                                                            | 完整解析 `plugin.json`，支持 `main` / `preload` / `features` / `cmds`（字符串/regex/over/img/files/window） | **完整支持**               | [pluginManager.ts:149-160](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/managers/pluginManager.ts#L149-L160)；单元测试覆盖 [commandMatchers.test.ts](file:///C:/Workspace/ai-100/002-CAI.Tools/tests/main/commandMatchers.test.ts)   |
| **插件包格式 (.zpx/.zip)**            | gzip ASAR 归档                                                                                          | 支持 gzip 与 brotli 双解压，支持 `.node` 自动 unpack 与显式 `unpack` 配置                                   | **完整支持**               | [zpxArchive.ts:73-82](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/utils/zpxArchive.ts#L73-L82)；测试 [zpxArchive.test.ts](file:///C:/Workspace/ai-100/002-CAI.Tools/tests/main/zpxArchive.test.ts)                                  |
| **生命周期：Enter / Ready**           | `onPluginEnter`, `onPluginReady`                                                                        | 支持事件挂载，具备粘性重放缓存；`onPluginReady` 内部映射到 `onPluginEnter`                                  | **完整支持**               | [preload.js:563-600](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L563-L600)；会话状态机 [pluginAssemblyCoordinator.ts](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/managers/pluginAssemblyCoordinator.ts)        |
| **生命周期：Out / Detach**            | `onPluginOut`, `onPluginDetach`                                                                         | 采用 `lazyListen` 机制挂载 IPC，支持串行排队派发                                                            | **完整支持**               | [preload.js:570-584](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L570-L584)；[pluginAssemblyCoordinator.ts:263-280](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/managers/pluginAssemblyCoordinator.ts#L263-L280) |
| **UI 控制：高度调整**                 | `setExpendHeight(height)`（同步返回 boolean）                                                           | 异步 IPC 调用主进程，返回 `Promise<boolean>`                                                                | **部分支持（行为差异）**   | [preload.js:614-616](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L614-L616)。若插件强依赖同步执行逻辑可能产生时序竞争                                                                                                   |
| **UI 控制：子输入框**                 | `setSubInput`, `removeSubInput`, `setSubInputValue`, `subInputFocus/Blur/Select`                        | 完整实现，提供 input 回调与聚焦控制；`setSubInput` 同样为异步返回 Promise                                   | **完整支持**               | [preload.js:618-652](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L618-L652)；[ui.ts:74-120](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/plugin/ui.ts#L74-L120)                                               |
| **主窗口显隐控制**                    | `hideMainWindow`, `showMainWindow`                                                                      | 完整实现；异步返回 `Promise<boolean>`                                                                       | **完整支持**               | [preload.js:752-760](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L752-L760)；[window.ts](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/plugin/window.ts)                                                       |
| **主搜索推送 (mainPush)**             | `onMainPush(callback, selectCallback)`                                                                  | 完整实现，支持插件在主搜索栏实时反馈候选列表                                                                | **完整支持**               | [preload.js:586-593](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L586-L593)；`useMainPushResults.ts` 渲染消费                                                                                                           |
| **独立浏览器窗口**                    | `createBrowserWindow(url, options, callback)`                                                           | 动态代理 BrowserWindow 与 WebContents 同步/异步方法                                                         | **完整支持**               | [preload.js:778-828](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L778-L828)；[window.ts:160-230](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/plugin/window.ts#L160-L230)                                     |
| **数据库 API (db.\*)**                | PouchDB 风格文档存储 (`put`, `get`, `remove`, `bulkDocs`, `allDocs`, `postAttachment`, `getAttachment`) | 基于 LMDB 实现，支持同步与 `db.promises` 异步接口；自动前缀隔离 `PLUGIN/{name}/`                            | **完整支持**               | [preload.js:655-679](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L655-L679)；[database.ts:74-150](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/shared/database.ts#L74-L150)                                   |
| **键值存储 (dbStorage)**              | `setItem`, `getItem`, `removeItem`                                                                      | 同步写入 LMDB 对应 `PLUGIN/{name}/` 空间                                                                    | **完整支持**               | [preload.js:682-686](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L682-L686)；[database.ts](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/shared/database.ts)                                                   |
| **专属数据目录**                      | `getPath('pluginData')`                                                                                 | 返回 `~/.cai-tools/plugins-data/{pluginName}`，卸载时可选级联删除                                           | **完整支持**               | [appDataPaths.ts:82-85](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/core/appData/appDataPaths.ts#L82-L85)；[plugins.ts](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/renderer/plugins.ts)                                 |
| **动态 Feature API**                  | `setFeature`, `removeFeature`, `getFeatures`                                                            | 动态增删插件 feature 并实时刷新主进程搜索索引                                                               | **完整支持**               | [preload.js:689-694](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L689-L694)；[feature.ts](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/plugin/feature.ts)                                                     |
| **系统剪贴板**                        | `copyText`, `copyImage`, `copyFile`, `getCopyedFiles`                                                   | 完整支持文本、图片、文件路径读写                                                                            | **完整支持**               | [preload.js:720-726](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L720-L726)；原生模块 C++ 实现                                                                                                                          |
| **高级剪贴板 (clipboard.\*)**         | 剪贴板历史查询、监听与变更                                                                              | 扩展实现 `clipboard.getHistory/search/delete/writeContent/onChange`                                         | **超集支持**               | [preload.js:698-718](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L698-L718)；`clipboardManager.ts`                                                                                                                      |
| **屏幕截图与取色**                    | `screenCapture`, `screenColorPick`                                                                      | 原生模块调用截图与放大镜取色                                                                                | **完整支持**               | [preload.js:738-750](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L738-L750)；`ztools_native.node`                                                                                                                       |
| **系统交互模拟**                      | `simulateKeyboardTap`, `simulateMouseMove/Click`, `hideMainWindowTypeString/Paste`                      | 原生键鼠模拟及窗口切换后粘贴/键入                                                                           | **完整支持**               | [preload.js:539-562, 762-775](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L539-L562)；`ztools_native.node`                                                                                                              |
| **环境与硬件查询**                    | `isMacOs`, `isWindows`, `isLinux`, `isDarkColors`, `getNativeId`, `getAppVersion`, `getAppName`         | 平台检测正常；`getAppVersion()` 返回 `'3.2.0'`；`getAppName()` 返回 `'CAI'`                                 | **部分支持（品牌差异）**   | [preload.js:489-504](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L489-L504)。若插件有 `getAppName() === 'ZTools'` 判定可能失效                                                                                          |
| **浏览器自动化 (zbrowser/ubrowser)**  | `zbrowser.*`, `ubrowser.*`, `getIdleUBrowsers`                                                          | 完整链式调用 Builder（goto, click, wait, value 等）；插件隔离 Session                                       | **完整支持**               | [preload.js:284-307, 1888-1907](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L284-L307)；`zbrowserExecutor.ts`                                                                                                           |
| **自动化代理与缓存控制**              | `setUBrowserProxy`, `clearUBrowserCache`                                                                | 功能实现，但由 uTools 同步 API 改为了异步 `Promise<boolean>`                                                | **部分支持（破坏性变更）** | [preload.js:1899-1907](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L1899-L1907)（代码注释明确标明为破坏性变更）                                                                                                         |
| **多媒体处理 (runFFmpeg)**            | 执行 FFmpeg 转码并接收进度                                                                              | 在插件端直接 spawn 子进程，捕获 stderr 进度                                                                 | **完整支持**               | [preload.js:1920-1960](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L1920-L1960)；`ffmpeg.ts`                                                                                                                            |
| **AI 对话集成 (ai.\*)**               | OpenAI 兼容模型调用                                                                                     | 扩展支持标准流式 `ai` 与协议化 `aiChat`，模型列表 `allAiModels`                                             | **超集支持**               | [preload.js:991-1113](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L991-L1113)；`aiProviderService.ts`                                                                                                                   |
| **官方账号能力 (getUser 等)**         | `getUser()`, `getUserTempToken()`                                                                       | `getUser()` 同步返回 `null`；`getUserTempToken()` 抛出 `OFFICIAL_CAPABILITY_UNAVAILABLE`                    | **部分支持（边界受限）**   | [preload.js:506-508](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L506-L508)；[localUserCapabilities.ts:8-21](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/plugin/localUserCapabilities.ts#L8-L21)             |
| **支付与购买 (openPayment 等)**       | `openPurchase`, `openPayment`, `isPurchasedUser`, `fetchUserPayments`                                   | 未挂载上述原函数名；仅提供 `requestPayment` 与 `getPaymentRecords`，且均直接抛出错误                        | **不支持**                 | [localUserCapabilities.ts:28-33](file:///C:/Workspace/ai-100/002-CAI.Tools/src/main/api/plugin/localUserCapabilities.ts#L28-L33)。调用原生 API 名会报 TypeError                                                                            |
| **云端拉取监听 (onDbPull)**           | 接收多端同步推送数据                                                                                    | 未实现（本地免登录版已移除中心化云同步）                                                                    | **不支持**                 | `preload.js` 中无此方法声明与监听挂载                                                                                                                                                                                                      |
| **加密存储 (dbCryptoStorage)**        | 跨端加密存储                                                                                            | 未实现                                                                                                      | **不支持**                 | `preload.js` 中无此方法                                                                                                                                                                                                                    |
| **团队协作能力 (team.\*)**            | 团队插件与共享空间                                                                                      | 未实现                                                                                                      | **不支持**                 | `preload.js` 中无此方法                                                                                                                                                                                                                    |
| **屏幕坐标映射 (screenToDipRect)**    | 物理像素转 DIP 矩形                                                                                     | `dipToScreenRect` 已实现，`screenToDipRect` 缺失                                                            | **部分支持**               | [preload.js:855](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L855) 缺少反向 Rect 换算                                                                                                                                   |
| **多显示器匹配 (getDisplayMatching)** | 按矩形匹配显示器                                                                                        | 仅实现了 `getPrimaryDisplay`, `getAllDisplays`, `getDisplayNearestPoint`                                    | **部分支持**               | [preload.js:839-846](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/preload.js#L839-L846)                                                                                                                                             |

---

## 4. 许可证及第三方依赖清单

根据排查，CAI.tools 代码库中存在复杂的开源许可证组合，部分模块存在严重的合规或授权链隐患：

```
┌────────────────────────────────────────────────────────────────────────┐
│                        CAI.tools (主项目: MIT)                         │
└───────────────────┬───────────────────────────────┬────────────────────┘
                    │                               │
       ┌────────────┴────────────┐     ┌────────────┴────────────┐
       │   GPL-3.0 传染风险 (P0)  │     │   CC BY-NC-SA 4.0 (P1)  │
       │   @andresaya/edge-tts   │     │      dsh-pet 动画与形象  │
       └─────────────────────────┘     └─────────────────────────┘
                    │                               │
       ┌────────────┴────────────┐     ┌────────────┴────────────┐
       │   类型授权链不清晰 (P0)  │     │   源码缺失二进制 (P0)    │
       │     ztools-api-types    │     │   ztools_native.node    │
       └─────────────────────────┘     └─────────────────────────┘
```

### 第三方许可证详细清单

| 组件/模块名称           | 来源/路径                                                                                                                                                                                                     | 声明许可证                                 | 实际代码/资产性质                                                                      | 风险描述与分析                                                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ZTools 主项目**       | [LICENSE:1-4](file:///C:/Workspace/ai-100/002-CAI.Tools/LICENSE#L1-L4)                                                                                                                                        | MIT License                                | lzx8589561 (2025) / Caicy (2026)                                                       | **合法合规**。保留了原作者版权头与 MIT 文本，增加了二次开发版权声明。                                                                                                                                 |
| **@andresaya/edge-tts** | [package.json:56](file:///C:/Workspace/ai-100/002-CAI.Tools/package.json#L56)<br>[resources/licenses/edge-tts-GPL-3.0.txt](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/licenses/edge-tts-GPL-3.0.txt) | **GPL-3.0-only**                           | 运行时依赖包，由 `vendor/dsh-pet/src/host/voice/edge.ts` 动态/静态引入                 | **高危合规风险 (P0)**：GPL-3.0 具有强互惠性（强 Copyleft）。将 GPL 库作为主程序依赖打包分发，要求整个衍生作品遵循 GPL-3.0 开源。与主项目 MIT 声明产生直接冲突。                                       |
| **ztools-api-types**    | `ztools-api-types/` (子模块)<br>[scripts/sync-api-types.js](file:///C:/Workspace/ai-100/002-CAI.Tools/scripts/sync-api-types.js)                                                                              | 声明为 MIT (`Copyright 2021 ZTools-Labs`)  | 实际由脚本直接拉取 `uTools-Labs/utools-api-types`（uTools 官方类型定义）后字符替换得到 | **高危版权风险 (P0)**：uTools 官方类型文件并未明确采用宽容开源授权；`package.json` 自述“直接 Copy uTools”，并在未经原权利人授权的情况下将其著作权变更为“ZTools-Labs”并以 MIT 许可发布，授权链条断裂。 |
| **ztools_native.node**  | `resources/lib/win/ztools_native.node`<br>`resources/lib/mac/ztools_native.node`<br>`mac/libZToolsNative.dylib`                                                                                               | 未声明（无 LICENSE）                       | 预编译 C++ 原生动态链接库，提供剪贴板、键鼠模拟、截图、取色等核心功能                  | **供应链与自主维护风险 (P0)**：仓库内完全没有 C++ 源码、`binding.gyp` 或 CMake 脚本；源码位于上游 `ZTools-native-api`。CAI 无法自行修复 Native 崩溃，也无法跟进 Electron 主版本升级。                 |
| **dsh-pet 动画与形象**  | `vendor/dsh-pet/`<br>`resources/dsh-pet/`<br>[resources/licenses/dsh-pet.txt](file:///C:/Workspace/ai-100/002-CAI.Tools/resources/licenses/dsh-pet.txt)                                                       | 代码为 MIT；**美术资产为 CC BY-NC-SA 4.0** | 包含“大肥鱼”Live2D/帧动画、立绘素材，基于 DeepSeek 社区衍生二创                        | **商业化限制与传染性 (P1)**：CC BY-NC-SA 明确禁止商业使用，并要求相同方式共享。CAI 必须终身保持非商业定位，否则涉及侵权。                                                                             |
| **Bergamot WASM**       | `resources/lib/` / 离线翻译模型                                                                                                                                                                               | MPL 2.0 / 各种开源许可                     | 浏览器端离线翻译 WASM 引擎及语言模型                                                   | **合规**。Mozilla 官方项目，遵循 MPL 2.0 隔离文件要求。                                                                                                                                               |
| **uiohook-napi**        | `package.json:79`                                                                                                                                                                                             | Apache-2.0 / LGPL-3.0 (libuiohook)         | 全局底层快捷键与按键修饰符监听                                                         | **合规**。作为独立 npm 模块使用，满足 LGPL/Apache 许可条件。                                                                                                                                          |
| **LMDB (node-lmdb)**    | `package.json:67`                                                                                                                                                                                             | OpenLDAP Public License                    | 嵌入式高性能键值数据库                                                                 | **合规**。宽容性开源协议，允许商用和二次分发。                                                                                                                                                        |
| **Electron & Vue 生态** | Electron 41, Vue 3, Pinia, Vite                                                                                                                                                                               | MIT / BSD                                  | 基础运行框架与渲染层技术栈                                                             | **合规**。主流宽容开源协议。                                                                                                                                                                          |

---

## 5. 技术继承与代码演进分析

对代码库内核心模块按照 **保留、修改、替换、重写、删除** 五类进行归类：

```
┌────────────────────────────────────────────────────────────────────────┐
│                        CAI.tools 模块演进全景图                         │
└────────────────────────────────────────────────────────────────────────┘
  【保留】Keep         ── Launcher 内核、LMDB 底层、WebContentsView 架构、命令匹配器
  【修改】Modify       ── 插件装配状态机、窗口管理、Preload API、通用设置
  【替换】Replace      ── ~/.cai-tools 数据根、StorageRouter 路由、私有更新链路
  【重写】Rewrite      ── string-tools 文本工作台、Windows 右键菜单、桌宠 Companion
  【删除】Delete       ── sync-release-server.mjs、旧云同步模块 (src/main/core/sync/)
```

### 1. 保留 (Keep)

- **启动器核心引擎**：`src/main/core/commandLauncher/`、`commandScanner/`、`Fuse.js` 拼音搜索算法。性能优秀，逻辑稳定，继续沿用。
- **WebContentsView 插件承载架构**：`src/main/managers/pluginManager.ts` 中基于 Electron WebContentsView 的多插件会话管理。
- **自定义图标协议**：`src/main/core/iconProtocol.ts`（`ztools-icon://` 协议），高效加载插件和系统图标。
- **离线翻译模块**：`src/main/core/translationManager.ts`（Bergamot WASM），无需外部网络的本地化翻译能力。

### 2. 修改 (Modify)

- **插件装配状态机**：`src/main/managers/pluginAssemblyCoordinator.ts`。在原版基础上增加了装配会话 ID、渲染端 Token 握手回执、生命周期串行排队队列，大幅消除了异步加载时的视图闪烁和状态串线。
- **窗口管理与材质**：`src/main/managers/windowManager.ts`、`src/main/core/detachedWindowManager.ts`。增加了紧凑顶部栏、Windows 11 Mica/Acrylic 材质适配、分离窗口尺寸升级快照。
- **设置插件 (setting)**：`internal-plugins/setting/`。由原版设置改造为独立的本地版控制台，重构了关于页、自配 AI 模型管理，移除了账号与同步菜单。
- **Preload 通信层**：`resources/preload.js`。在标准 API 上增加了流式 `aiChat`、`clipboard` 扩展接口、`companion` 桌面伙伴通道。

### 3. 替换 (Replace)

- **数据根目录与隔离层**：完全放弃 Electron 默认 `userData` 或 `~/.ztools`，替换为 `~/.cai-tools`（`appDataPaths.ts`），杜绝向后兼容探测导致的数据污染。
- **数据库存储路由 (StorageRouter)**：`src/main/core/storage/storageRouting.ts`。原版 ZTools 单一数据库被替换为物理分库（`device` 库与 `account` 库），并实现 `PLUGIN/{name}/` 的自动隔离。
- **发布更新系统**：原版公开发布与同步更新服务被完全替换为基于 GitHub Release 的手动下载与校验链路（`src/main/api/updater.ts`）。
- **云同步实现**：正在以本地 Git 镜像协议（`src/main/core/gitMirror/`）替代原版中心化 WebSocket 同步服务。

### 4. 重写 (Rewrite)

- **离线字符串工作台**：`internal-plugins/string-tools/`。全新自主实现的离线文本处理工具（SQL 转换、编码转换、去重等），内存不落盘。
- **Windows 上下文菜单集成**：`internal-plugins/windows-context-menu/`。深度适配 Windows 11/10 右键菜单的独立 Vue3 插件。
- **桌面伙伴系统 (Companion / Desktop Pet)**：`internal-plugins/companion/` 与 `src/main/core/` 相关逻辑，自主实现了待办、自然对话、状态持久化。
- **发布与安装包验证流水线**：`scripts/verify-windows-update.mjs`、`scripts/release-policy.mjs`。全套自动化校验版本规范、安装包摘要、资源完整性。

### 5. 删除 (Delete)

- **上游发布同步脚本**：`scripts/sync-release-server.mjs`。向官方同步服务器推送 Release 的废弃脚本，当前 CI 完全不用，应直接清理。
- **上游版本工具中的硬编码 URL**：`scripts/version-utils.mjs` 中的 `getDownloadUrl` 与 `generateDownloadLinksMarkdown`，依然硬编码指向 ZTools 官方仓库，应清除或重构。
- **失效的历史云同步源码**：`src/main/core/sync/`（8 个文件，约 120KB）与 `src/main/api/renderer/sync.ts`（41KB）。本地版已通过 `localCapabilities.ts` 彻底拦截，这些模块在启动链中已不加载，保留只会形成技术负债。

---

## 6. 问题清单 (P0 - P3)

```
┌────────────────────────────────────────────────────────────────────────┐
│                          CAI.tools 问题矩阵                            │
├────────┬───────────────────────────────────────────────────────────────┤
│ **P0** │ • @andresaya/edge-tts GPL-3.0 许可证冲突                      │
│        │ • ztools-api-types 来自 uTools 授权链不清晰                    │
│        │ • ztools_native.node 缺少 C++ 源码及构建脚本                  │
│        │ • scripts/version-utils.mjs 遗留 ZToolsCenter 官方下载链接     │
├────────┼───────────────────────────────────────────────────────────────┤
│ **P1** │ • 插件市场硬编码依赖 z-tools.top 官方后端                      │
│        │ • .gitmodules 仍引用上游子模块仓库                            │
│        │ • dsh-pet 动画资产含有 CC BY-NC-SA 4.0 非商用限制             │
│        │ • 关键 API 存在同步变异步的行为差异                           │
│        │ • 缺少真实第三方 ZTools 插件的自动化回归测试                  │
├────────┼───────────────────────────────────────────────────────────────┤
│ **P2** │ • 代码库存在大量的已废弃云同步死代码 (sync.ts 等)              │
│        │ • 遗留文件名标记 (ztools-install-info.json 等)                │
│        │ • 10 个未实现 API 在插件调用时直接报 TypeError                │
├────────┼───────────────────────────────────────────────────────────────┤
│ **P3** │ • 尚未支持 macOS 与 Linux 的自动化跨平台构建发布              │
│        │ • Git Mirror 仍处于半成品阶段                                 │
└────────┴───────────────────────────────────────────────────────────────┘
```

### P0：阻塞独立发布、合规与供应链风险（必须解决）

1. **GPL-3.0 依赖传染风险**
   - **位置**：`package.json:56`（`@andresaya/edge-tts`）、`resources/licenses/edge-tts-GPL-3.0.txt`
   - **原因**：Edge TTS 库采用 GPL-3.0-only 协议，CAI 项目声明为 MIT 许可证，打包后向用户分发二进制存在违反 GPL 条款的风险。
   - **建议**：替换为基于 MIT/Apache 的替代方案（例如自主实现 Edge TTS 的 WebSocket 通信，或改用系统原生 TTS API / 插件式调用）。
2. **ztools-api-types 授权链合规问题**
   - **位置**：`ztools-api-types/package.json`、`scripts/sync-api-types.js`
   - **原因**：源码由脚本从 uTools 官方类型仓库自动同步后全局替换字符串生成，版权信息被替换为 `ZTools-Labs`，缺少原始版权的完整合法授权证明。
   - **建议**：自主编写一份针对 CAI/ZTools 实际实现行为的纯净 API 类型定义文件，不再依赖对 uTools 官方类型的机械同步。
3. **原生 C++ 模块源码缺失（二进制黑盒）**
   - **位置**：`resources/lib/win/ztools_native.node`、`resources/lib/mac/ztools_native.node`
   - **原因**：缺少 Node-API 模块的 C++ 源码及构建配置，无法独立维护、修复 Bug 或跟进 Electron 升级。
   - **建议**：从上游 `ZToolsCenter/ZTools-native-api` 将源代码合规 fork 并引入本项目（或独立维护为可编译的子项目），建立基于 node-gyp / cmake-js 的自主构建流程。
4. **version-utils.mjs 残留上游官方下载地址**
   - **位置**：`scripts/version-utils.mjs:81-105`
   - **原因**：`getDownloadUrl` 与下载链接 Markdown 模板仍指向 `https://github.com/ZToolsCenter/ZTools/releases/...`。
   - **建议**：全面更新为 `https://github.com/Caicy/CAI.Tools/releases/...`，产品文件名更新为 `CAI-${version}...`。

### P1：重要问题（影响长期维护与生态稳定性）

1. **插件市场完全依赖 ZTools 官方服务器**
   - **位置**：`src/shared/syncServerUrl.ts:6`、`src/main/api/renderer/pluginMarketConfig.ts:6`
   - **原因**：市场 API 基址硬编码为 `https://z-tools.top/api/market`，若官方服务器停机，CAI 插件市场无法浏览与安装。
   - **建议**：支持市场源自定义配置（支持切换官方源、第三方镜像源或本地离线插件源）。
2. **Git 子模块与上游仓库强绑定**
   - **位置**：`.gitmodules`
   - **原因**：引用的 `ztools-plugin-cli` 与 `ztools-api-types` 依然指向 `github.com/ZToolsCenter`。
   - **建议**：将子模块指向 `Caicy` 旗下的 fork 仓库，或直接吸收为 monorepo 内置包。
3. **桌宠素材非商用传染风险**
   - **位置**：`resources/licenses/dsh-pet.txt`、`vendor/dsh-pet/`
   - **原因**：大肥鱼动画素材为 CC BY-NC-SA 4.0，明确限制商业使用。
   - **建议**：明确在文档中注明桌宠功能的非商业衍生品性质；后续考虑提供用户自定义宠物模型或自研 MIT 形象。
4. **部分常用 API 同步改异步导致的兼容隐患**
   - **位置**：`resources/preload.js:614`（`setExpendHeight` 等）
   - **原因**：uTools 插件中部分开发者习惯直接同步判断返回值，异步 Promise 虽为 truthy，但窗口实际尺寸调整存在时序延迟。
   - **建议**：核验主流 ZTools/uTools 插件的使用习惯，对高度设置等关键 UI API 评估是否需提供内部状态同步回执。
5. **缺少代表性真实 ZTools 插件的持续集成 (CI) 验收**
   - **位置**：`tests/e2e/`
   - **原因**：目前自动化 E2E 测试主要验证内置插件，缺乏自动下载、安装并执行真实 ZTools 第三方插件（如 code-snippets）的 CI 用例。
   - **建议**：将 `scripts/local-runtime-audit.mjs` 中的 `--market-install` 流程沉淀为 CI 自动化回归测试。

### P2：一般维护与技术债务

1. **废弃云同步死代码残留**
   - **位置**：`src/main/core/sync/`、`src/main/api/renderer/sync.ts`、`scripts/sync-release-server.mjs`
   - **原因**：本地版已停用该功能，残留的大量文件增加编译负担和理解成本。
   - **建议**：安全移除未引用的源码与脚本。
2. **未实现 API 缺少优雅降级桩**
   - **位置**：`resources/preload.js`
   - **原因**：`openPayment`、`fetchUserPayments`、`onDbPull` 等未挂载，插件调用会直接触发 `is not a function` 异常。
   - **建议**：挂载空实现或返回标准拒绝 Promise，输出友好的控制台警告信息。
3. **遗留文件名标记**
   - **位置**：`build/afterPack.js:65`（`ztools-install-info.json`）、`installer.nsh:4`（`.ztools-nsis-installed`）
   - **建议**：逐步平滑过渡到 `cai-install-info.json`，保留向后兼容读取逻辑。

### P3：可选演进

1. **跨平台全自动构建**：扩展 `.github/workflows/build.yml`，增加 macOS（x64/arm64）与 Linux 构建任务。
2. **完善 Git Mirror 多机同步**：推动 `src/main/core/gitMirror/` 落地为无需官方服务器的自主多端数据迁移协议。

---

## 7. 更新链路图

```mermaid
flowchart TD
    subgraph BuildPipeline ["1. 构建与打包 (GitHub Actions)"]
        A[Git Tag / Push / Dispatch] --> B[node scripts/release-policy.mjs]
        B --> C[pnpm build & pnpm test]
        C --> D[electron-builder --win]
        D --> E[node scripts/verify-windows-update.mjs]
        E --> F[生成 SHA256SUMS.txt & blockmap]
    end

    subgraph GitHubRelease ["2. 私有制品分发 (GitHub Release)"]
        F --> G[发布到 Caicy/CAI.Tools Release]
        G --> H["包含 CAI-x.x.x-setup.exe<br>CAI-x.x.x.zip<br>preview.yml / latest.yml"]
    end

    subgraph ClientUpdate ["3. 客户端检查与更新"]
        I[客户端启动] --> J{GITHUB_RELEASES_PRIVATE}
        J -- true (当前私有状态) --> K[禁用应用内自动更新检查]
        K --> L[用户在设置页点击更新]
        L --> M[通过系统浏览器打开 GitHub Release 网页]
        M --> N[用户使用授权 GitHub 账号手动下载并安装]

        J -- false (未来公开状态) --> O[平台更新器读取 app-update.yml]
        O --> P[查询 Caicy/CAI.Tools 的 release feed]
        P --> Q[校验 SHA512 与 Blockmap 增量下载]
        Q --> R[NSIS 原位覆盖更新]
    end

    subgraph UpstreamCheck ["4. 独立上游研究提醒"]
        S[用户手动点击检查上游] --> T[只读请求 api.github.com/repos/ZToolsCenter/ZTools/releases/latest]
        T --> U[版本比较 UPSTREAM_BASE_VERSION (3.2.0)]
        U --> V[仅在浏览器打开上游 Release 页面供技术研究]
    end
```

---

## 8. 后续实施路线

```mermaid
timeline
    title CAI.tools 独立化推进阶段
    section 第一阶段 (解决合规与发布)
        替换 GPL-3.0 edge-tts 依赖 : P0
        重构 version-utils 官方链接 : P0
        清除 sync-release-server 残留 : P2
        自研纯净 API 类型定义 : P0
    section 第二阶段 (供应链与生态兜底)
        Native C++ 源码回归与自建构建 : P0
        子模块 fork 迁移 : P1
        插件市场自定义与镜像机制 : P1
        未实现 API 优雅降级桩 : P2
    section 第三阶段 (减负与健壮性)
        清理废弃云同步代码 : P2
        真实第三方插件自动化测试 : P1
        平滑过渡内部安装标记文件名 : P2
    section 第四阶段 (自主演进)
        完善本地 Git Mirror 同步 : P3
        跨平台 macOS/Linux 发布 : P3
        自研 MIT 风格桌面宠物形象 : P1
```

### 第一阶段：解决独立运营与法律合规风险（紧急）

1. **替换 `@andresaya/edge-tts`（解决 GPL 传染）**
   - **涉及模块**：`package.json`、`vendor/dsh-pet/src/host/voice/edge.ts`
   - **影响**：桌宠语音生成功能
   - **预估复杂度**：低到中。可采用轻量 MIT 兼容实现或仅在调用时外置进程。
2. **修复 `scripts/version-utils.mjs` 残留上游链接**
   - **涉及模块**：`scripts/version-utils.mjs`、`scripts/updater.mjs`
   - **影响**：Changelog 与更新下载链接生成
   - **预估复杂度**：低。修正 URL 为 `Caicy/CAI.Tools`。
3. **独立化 API 类型声明**
   - **涉及模块**：`ztools-api-types/`
   - **影响**：IDE 类型提示与开发者文档
   - **预估复杂度**：中。以 CAI 实际暴露的 API 为准编写独立的 `@cai-tools/api-types`，彻底解绑 uTools 授权隐患。

### 第二阶段：完善插件兼容性与供应链自主保障

1. **源码化 Native 原生模块**
   - **涉及模块**：`resources/lib/`、C++ 源码仓库
   - **影响**：剪贴板、键鼠模拟、截图、取色等底层能力
   - **预估复杂度**：高。需要建立跨平台 C++ 编译管线，确保对新 Electron 版本的自主升级能力。
2. **插件市场解耦与镜像机制**
   - **涉及模块**：`src/main/api/renderer/pluginMarketConfig.ts`、设置页
   - **影响**：插件浏览、搜索与一键下载
   - **预估复杂度**：中。支持配置备用市场 API 地址或本地离线插件仓库。
3. **子模块仓库迁移**
   - **涉及模块**：`.gitmodules`
   - **影响**：源码克隆与版本同步
   - **预估复杂度**：低。Fork 至 `Caicy` 组织并修改引用路径。

### 第三阶段：代码减负与兼容性验证固化

1. **清理废弃云同步死代码**
   - **涉及模块**：`src/main/core/sync/`、`src/main/api/renderer/sync.ts`、`scripts/sync-release-server.mjs`
   - **影响**：减少包体体积与混淆，不影响运行时功能
   - **预估复杂度**：低。
2. **引入真实插件的持续集成测试**
   - **涉及模块**：`tests/e2e/`、`.github/workflows/build.yml`
   - **影响**：提升长期版本迭代的稳定性
   - **预估复杂度**：中。使用开源 ZTools 插件样本（如 code-snippets）作为 CI 的自动化端到端测试用例。

### 第四阶段：自主演进与多平台拓展

1. **完备 Git Mirror 本地私有同步**：为免登录用户提供无缝的私有多机数据迁移体验。
2. **多平台 CI/CD 支持**：恢复 macOS 与 Linux 的自动化构建与发布。
3. **自研商业合规的美术资产**：逐步替换 CC BY-NC-SA 协议素材。

---

## 9. 最终结论

针对任务设定的 6 个核心问题，给出确切结论：

### 1. CAI.tools 是否已经可以独立运营？

**答：在功能和品牌上已经可以独立运营，但在合规和供应链上存在阻碍。**  
产品身份、安装包命名、UI 视觉、数据目录（`~/.cai-tools`）、发布管线（`Caicy/CAI.Tools`）均已完全独立；但必须优先解决 `@andresaya/edge-tts` 的 GPL-3.0 传染风险和 `scripts/version-utils.mjs` 中的硬编码上游链接。

### 2. 是否可以在不依赖 ZTools 官方更新的情况下持续维护？

**答：短期可以，长期存在重大隐患（受制于原生模块源码缺失）。**  
应用逻辑已完全闭环，不受 ZTools 官方停止维护的影响；但由于核心底层 `ztools_native.node` 缺失 C++ 源代码，一旦 Electron 升级破坏了 Node-API ABI，或者出现操作系统级 Native 崩溃，CAI 将陷入无法编译和修复的被动境地。必须尽快完成原生模块源码的自主可控。

### 3. 是否能够稳定运行 ZTools 插件？

**答：对于绝大多数常见插件（UI/无界面/自动化），能够稳定兼容运行。**  
插件格式、WebContentsView 生命周期、LMDB 隔离存储、6 种搜索指令匹配及常用系统 API（剪贴板、截图、键鼠等）均保持高度兼容；但对于依赖官方账号登录、付费接口、云端拉取监听（`onDbPull`）的插件无法运行；对于依赖插件市场在线安装的流程，若官方 `z-tools.top` 关停，需改用本地 `.zpx` 离线安装。

### 4. 当前是否存在必须解决的许可证问题？

**答：存在，且有两个必须立即处置的合规问题。**  
一是 `@andresaya/edge-tts` 采用 GPL-3.0-only，与主项目 MIT 冲突，存在代码开源传染风险；二是 `ztools-api-types` 历史生成脚本直接复制 uTools 官方类型定义并擅自更改版权声明，授权来源链条不清晰。

### 5. 是否存在应该保留而不应重写的成熟模块？

**答：存在且十分核心。**

- **万物皆指令调度与拼音搜索引擎**（`Fuse.js` + `pinyin-pro` + `commandLauncher`）：逻辑成熟稳定，无需重写。
- **WebContentsView 插件承载架构**（`pluginManager` + `pluginAssemblyCoordinator`）：深度打磨的状态机，解决了白屏与时序竞争，应继续作为核心保留。
- **LMDB 存储基础设施**：性能极佳，当前的物理分库和隔离设计非常合理，应完全保留。

### 6. 下一阶段最值得优先处理的三个任务是什么？

1. **【P0】排除 GPL-3.0 风险与上游硬编码修复**：移除/替换 `@andresaya/edge-tts`，修正 `scripts/version-utils.mjs` 中的官方下载链接。
2. **【P0】Native 原生模块源代码回归**：引入 `ztools_native.node` 的 C++ 源码，建立本地构建流水线，彻底消除底层技术卡脖子风险。
3. **【P1】解绑插件市场对 `z-tools.top` 的唯一依赖**：重构 `pluginMarketConfig.ts`，增加自定义市场源/离线源配置能力。

---

_报告生成完毕，保持只读审计原则，项目源码及配置均未发生改变。等待项目负责人审核。_
