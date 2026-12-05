# CAI

<div align="center">

<img src="./.github/assets/icon.png" alt="CAI Logo" width="120">

**本地免登录的应用启动器与插件平台**

CAI 把键盘启动器、剪贴板历史、加密密码箱和桌面工具集成到一个本地应用中。项目基于 [ZTools](https://github.com/ZToolsCenter/ZTools)。

[English](./README.md) · 简体中文 · [预览版源码](https://github.com/CAIxFish/CAI.Tools/tree/preview) · [下载安装](https://github.com/CAIxFish/CAI.Tools/releases) · [更新记录](https://github.com/CAIxFish/CAI.Tools/blob/preview/changelog.md)

</div>

下文的功能和开发说明以当前预览版为准。

## 🚀 快速开始

### 安装 Windows 预览版

先登录有此私有仓库访问权限的 GitHub 账号，再到 [Releases](https://github.com/CAIxFish/CAI.Tools/releases) 打开所需版本对应的 **Pre-release**，选择 Windows x64 安装文件。

- `CAI-x.y.z-preview.N-win-x64-setup.exe` 是安装包。
- `CAI-x.y.z-preview.N-win-x64.zip` 是免安装压缩包。
- `SHA256SUMS.txt` 包含上述文件的校验值。

预览版更新也从发布页手动下载安装。`preview` 是当前开发和预览发布分支，`master` 用于正式发布。版本号规则见[发布说明](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/releasing.md)。

可直接下载的构建适用于 Windows x64。macOS 和 Linux 可按[开发](#-开发)一节从源码构建。原生功能因平台而异。

### 唤起启动器

启动 CAI 后，在 Windows 按 `Alt+Z`，在 macOS 按 `Option+Z`。快捷键可在设置中修改。输入应用名或指令，用方向键选择结果，按 `Enter` 打开，按 `Esc` 关闭启动器。

## ✨ 特性

- **启动器与插件。** 用拼音搜索应用与指令，固定常用项，配置网页快开，也可把插件分离成独立窗口。主题、快捷键和悬浮球都可在设置中调整。
- **剪贴板与超级面板。** 搜索、预览和粘贴历史中的文本、图片与文件。超级面板根据当前选区或剪贴板内容提供相应操作。
- **字符串工具与离线翻译。** 处理 JSON、编解码和 SQL `IN` 列表，保存可复用的文本转换流程。下载语言模型后可在本机离线翻译。
- **密码箱。** 在本地加密保存凭据和 TOTP 密钥。「粘贴并填充」可从支持的连接信息中识别字段，核对后再保存。Windows 上可选用系统身份验证解锁。
- **桌面伙伴。** 用已配置的模型进行文字对话，管理待办，并在桌面查看提醒。
- **AI 应用与混合处理流。** 查看受支持应用的额度与客户端更新，运行结合本地文本处理和自配 AI 供应商的已保存流程。
- **桌面 MCP 与 HTTP API。** 在设置中开启本地集成。MCP 提供按客户端分配工具权限、操作确认和只读数据库工具。HTTP API 支持调用启动器和启动插件。

## 📸 预览

<div align="center">
  <img src="./.github/assets/demo.gif" alt="CAI 演示" width="600">
  <p><i>快速启动应用和搜索功能演示</i></p>
</div>

### 界面展示

<div align="center">
  <table>
    <tr>
      <td width="50%">
        <img src="./.github/assets/main-light.png" alt="主界面 - 亮色主题">
        <p align="center"><i>主界面 - 亮色主题</i></p>
      </td>
      <td width="50%">
        <img src="./.github/assets/main-dark.png" alt="主界面 - 暗色主题">
        <p align="center"><i>主界面 - 暗色主题</i></p>
      </td>
    </tr>
    <tr>
      <td width="50%">
        <img src="./.github/assets/settings.png" alt="设置界面">
        <p align="center"><i>设置界面 - 主题定制和通用设置</i></p>
      </td>
      <td width="50%">
        <img src="./.github/assets/plugin-market.png" alt="插件市场">
        <p align="center"><i>插件市场 - 匿名浏览与安装插件</i></p>
      </td>
    </tr>
  </table>
</div>

## 🔒 本地版边界

使用 CAI 无需 ZTools 官方账号，插件市场支持匿名浏览和安装。AI 功能使用自行配置的供应商，部分 AI 应用的额度查询需要通过对应应用授权。

兼容入口中，`getUser` 返回 `null`，依赖官方账号、支付和云同步的操作会返回 `OFFICIAL_CAPABILITY_UNAVAILABLE`。插件 API 使用上游兼容版本 `3.2.0`，应用版本以 [package.json](https://github.com/CAIxFish/CAI.Tools/blob/preview/package.json) 为准。

MCP 服务（`127.0.0.1:36579`）和 HTTP API（`127.0.0.1:36578`）默认关闭，可在设置中分别开启并管理访问凭据。

### AI 应用额度

在启动器搜索「查额度」，或在设置中打开 **AI 应用**，可在各应用卡片内查看额度和客户端版本。客户端版本检查支持 Windows。

- TRAE CN 通过社区兼容方案读取个人账户的可用积分和到期时间。「清除授权」会清除此功能的本机授权。
- Qoder 国际版使用官方 CLI 完成浏览器授权，并通过官方 SDK 查询额度。缺少 CLI 时，授权按钮会打开官方安装说明。「选择 CLI」支持本机的 `qoder` 或 `qodercli`。
- DeepSeek Harness 桌面版通过只读插件读取充值和赠金余额。首次连接前先从托盘完全退出 Harness。连接后从 Harness 的账号设置在浏览器登录，再回到 CAI.Tools 查询额度。查询时需保持 Harness 运行。
- Codex 通过本机 CLI 读取额度窗口与重置时间。查询前请在 Codex CLI 中使用 ChatGPT 账号登录。
- Antigravity 在 Windows 上通过官方 `agy` CLI 的状态栏读取额度窗口与重置时间。

### 数据目录

默认数据根为 `~/.cai-tools`，可用环境变量 `ZTOOLS_DATA_ROOT` 显式覆盖；不会探测或导入原版 `.ztools` 用户数据。

- 设备库位于 `<root>/lmdb/device`。
- 默认账户库位于 `<root>/lmdb/accounts/default`。
- 主程序使用 `ZTOOLS/` 命名空间，各插件分别使用 `PLUGIN/{name}/`。

### Git 镜像

Git 镜像已提供用于导出插件数据的显式投影适配器。AI 凭据保留在本机。自动同步和多机迁移仍在开发中。

## 🧰 内置插件

内置插件随应用打包，源码位于 `internal-plugins/`。具有额外权限的插件由[内部 API 授权名单](https://github.com/CAIxFish/CAI.Tools/blob/preview/src/main/core/internalPlugins.ts)管理。

| 插件                   | 说明                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `setting`              | 应用设置界面，独立 Vue 项目（Vite + UnoCSS）                                                                                                           |
| `system`               | 系统工具                                                                                                                                               |
| `string-tools`         | 离线文本和 JSON 工具、编解码及可复用的转换流程。[使用说明](https://github.com/CAIxFish/CAI.Tools/blob/preview/internal-plugins/string-tools/README.md) |
| `clipboard-history`    | 搜索、预览、收藏和粘贴剪贴板条目。在启动器中搜索「剪贴板」。                                                                                           |
| `password-vault`       | 本地加密凭据库，支持主密码和可选的 Windows 身份验证。搜索「密码箱」。                                                                                  |
| `companion`            | 桌面伙伴文字对话与待办管理。搜索「对话」或「待办」。                                                                                                   |
| `windows-context-menu` | 在 Windows 上检查、应用和撤销资源管理器右键菜单的修改。[使用说明](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/windows-context-menu.md)     |

## 🧩 插件开发

CAI 沿用 ZTools 的插件体系，通过简单的配置、丰富的 API 以及跨平台支持开发插件。

**插件系统特点**：

- 📝 **简单配置** - 通过标准的 `plugin.json` 文件定义插件，无需复杂设置
- 🔌 **丰富的 API** - 通过 `window.ztools` 使用通知、模拟输入、持久化存储、剪贴板、截图、ZBrowser 自动化与 AI 对话。
- 🎯 **灵活的指令** - 支持字符串、`regex`、`over`、`img`、`files`、`window` 六种匹配类型
- 📦 **两种分发形态** - 生产使用 ZPX（gzip asar），开发使用本地目录或 HTTP URL
- 🔐 **权限分离** - `window.ztools.internal` 仅对授权插件开放，内置插件不自动获得该特权
- 🌍 **跨平台** - 插件可面向 Windows、macOS 和 Linux 开发。使用模拟输入、截图等原生能力时需确认平台支持。

插件 API 类型定义直接在仓库的 [ztools-api-types](https://github.com/CAIxFish/CAI.Tools/tree/preview/ztools-api-types) 目录中维护。

> 📖 **上游文档**：[ZTools 开发者文档](https://ztoolscenter.github.io/ZTools-doc/)。本地版差异以 [AGENTS.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/AGENTS.md) 为准。

## 🛠️ 技术栈

- **框架**: Electron 41 + Vue 3 + TypeScript
- **构建**: Vite + electron-vite + electron-builder
- **数据库**: LMDB（高性能键值存储，按设备/账户路由）
- **状态管理**: Pinia
- **搜索引擎**: Fuse.js + pinyin-pro（拼音支持）
- **翻译**: Bergamot WASM + Firefox 翻译模型
- **原生模块**: C++ (Node-API)
  - 剪贴板监听、窗口管理、区域截图、取色、鼠标监听
- **输入监听**: uiohook-napi（双击修饰键检测）
- **测试**: Vitest（单元）+ Playwright Electron（E2E）

## 📁 项目结构

```
CAI/
├── src/
│   ├── main/                    # 主进程
│   │   ├── index.ts             # 应用入口、单例锁、运行时兼容性检查
│   │   ├── appMain.ts           # 本地版启动、窗口与 API 初始化
│   │   ├── managers/            # 窗口、插件、剪贴板、代理、装配协调
│   │   ├── api/                 # IPC API（shared / renderer / plugin）
│   │   ├── core/                # 核心能力
│   │   │   ├── appData/         # 本地版数据布局与隔离路径
│   │   │   ├── lmdb/            # 数据持久化与存储路由
│   │   │   ├── gitMirror/       # Git 镜像协议与插件投影
│   │   │   ├── zbrowser/        # 浏览器自动化
│   │   │   ├── mcpServer.ts     # MCP JSON-RPC 服务
│   │   │   └── httpServer.ts    # HTTP API 服务
│   │   └── utils/
│   ├── preload/                 # 主程序 preload（contextBridge）
│   ├── renderer/                # 渲染进程（Vue）
│   └── shared/                  # 主进程与渲染进程共享类型
├── resources/
│   ├── lib/                     # 原生模块（.node）
│   └── preload.js               # 插件 preload（不经过 Vite 构建）
├── internal-plugins/            # 内置插件
├── native/ztools-native-api/    # 原生模块源码
├── ztools-api-types/            # 插件 API 类型定义
├── ztools-plugin-cli/           # 插件开发 CLI
├── docs/                        # HTTP API、Provider 开发、同步实现等文档
├── tests/                       # Vitest 单元测试与 Playwright E2E
├── scripts/                     # 构建与发布脚本
└── AGENTS.md                    # 开发规范与技术文档
```

## 📚 文档

- [AGENTS.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/AGENTS.md) - 开发规范、架构说明、IPC 体系与 API 指南
- [CONTRIBUTING.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/CONTRIBUTING.md) - 贡献流程与提交规范
- [changelog.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/changelog.md) - 版本变更记录
- [docs/releasing.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/releasing.md) - 正式与预览发布通道
- [docs/desktop-mcp-hub-design.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/desktop-mcp-hub-design.md) - 桌面 MCP 设计说明
- [docs/http-api.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/http-api.md) - HTTP API 接口说明
- [docs/provider-development-guide.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/provider-development-guide.md) - AI Provider 开发指南
- [internal-plugins/string-tools/README.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/internal-plugins/string-tools/README.md) - 字符串处理插件说明

## 💻 开发

### 环境要求

- Node.js >= 22（CI 使用 22）
- pnpm 11（CI 使用 11.18.0）
- macOS、Windows 或 Linux 开发环境

### 代码拉取

```bash
git clone --branch preview https://github.com/CAIxFish/CAI.Tools.git
cd CAI.Tools
pnpm install --frozen-lockfile
pnpm dev
```

插件 API 类型、开发 CLI 和原生模块源码都随 `preview` 分支一同克隆。

### 开发命令

```bash
# 开发服务器
pnpm dev:main         # 仅主进程
pnpm dev:setting      # 仅 setting 插件开发服务器
pnpm dev:context-menu # 仅右键菜单插件开发服务器

# 类型检查
pnpm typecheck        # 全部
pnpm typecheck:node   # 主进程 + preload
pnpm typecheck:web    # 渲染进程

# 代码质量
pnpm format           # Prettier 格式化
pnpm lint             # ESLint 检查

# 测试
pnpm test             # Vitest 单元测试
pnpm test:watch       # 观察模式
pnpm test:e2e         # 源码 Electron E2E（不打包）

# 构建
pnpm build            # 检查类型并编译主程序和内置插件界面
pnpm build:win        # 打包 Windows 应用
pnpm build:mac        # 打包 macOS 应用
pnpm build:linux      # 打包 Linux 应用（当前主机架构）
pnpm build:unpack     # 打包但不生成安装包（调试用）

# 按需维护
pnpm sync-api-types   # 从上游同步 ztools-api-types 类型
```

### 测试约定

- E2E 使用源码 Electron 启动，不需要为测试打包应用，也不要执行 `electron-builder` 或 `pnpm build:unpack`
- Playwright 会自动启动 setting 插件开发服务器（`127.0.0.1:15177`）和隔离的 Electron 实例
- 测试使用临时数据目录，不得读写真实的 `~/.cai-tools` 或 `~/.ztools`
- Electron E2E 使用自带 Chromium，不需要执行 `playwright install chromium`
- 截图与 trace 输出到 `test-results/playwright`，该目录不提交版本库

### 调试

- 主进程：在 VS Code 中按 F5，或使用 `pnpm dev` 查看终端日志
- 渲染进程：在应用中按 `Ctrl+Shift+I`（Windows）或 `Cmd+Option+I`（macOS）打开开发者工具
- 插件：在插件页面点击"打开开发者工具"按钮；正式闭源插件禁止打开

## 🐛 问题反馈

遇到问题？请在 [Issues](https://github.com/CAIxFish/CAI.Tools/issues) 中反馈。

提交 Issue 时请包含：

- 操作系统版本
- CAI 版本（设置页或 `package.json`）
- 复现步骤
- 错误日志（如有）

上游 ZTools 的通用问题请提交到 [ZToolsCenter/ZTools](https://github.com/ZToolsCenter/ZTools/issues)。

## 📄 许可证

本项目采用 [MIT License](./LICENSE) 许可证。

随应用提供的桌宠素材适用单独条款，见 [DSH-Pet 许可说明](https://github.com/CAIxFish/CAI.Tools/blob/preview/vendor/dsh-pet/NOTICE.md)。

## 💝 致谢

- [ZTools](https://github.com/ZToolsCenter/ZTools) - 上游项目，CAI 基于其代码
- [uTools](https://u.tools/) - 灵感来源
- [Electron](https://www.electronjs.org/) - 跨平台桌面应用框架
- [Vue.js](https://vuejs.org/) - 渐进式 JavaScript 框架
- [LMDB](http://www.lmdb.tech/) - 高性能嵌入式数据库
- [Bergamot](https://github.com/browsermt/bergamot-translator) - 离线翻译引擎
