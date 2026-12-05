# CAI

<div align="center">

<img src="./.github/assets/icon.png" alt="CAI Logo" width="120">

**A Local, Login-Free Application Launcher and Plugin Platform**

CAI brings a keyboard launcher, clipboard history, an encrypted password vault, and desktop tools into one local app. The project is based on [ZTools](https://github.com/ZToolsCenter/ZTools).

English · [简体中文](./README_CN.md) · [Preview source](https://github.com/CAIxFish/CAI.Tools/tree/preview) · [Downloads](https://github.com/CAIxFish/CAI.Tools/releases) · [Changelog](https://github.com/CAIxFish/CAI.Tools/blob/preview/changelog.md)

</div>

The features and development instructions below describe the current preview.

## 🚀 Quick Start

### Install the Windows preview

Sign in with a GitHub account that has access to this private repository. On [Releases](https://github.com/CAIxFish/CAI.Tools/releases), open the release marked **Pre-release** for the version you want and choose a Windows x64 asset.

- `CAI-x.y.z-preview.N-win-x64-setup.exe` is the installer.
- `CAI-x.y.z-preview.N-win-x64.zip` is the portable archive.
- `SHA256SUMS.txt` contains checksums for both files.

Install preview updates manually from the same page. `preview` is the active development and pre-release branch. `master` is the stable release branch. See [release instructions](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/releasing.md) for the versioning rules.

Windows x64 is the platform with downloadable builds. For macOS and Linux, see [Development](#-development) to build from source. Native features vary by platform.

### Open the launcher

Start CAI and press `Alt+Z` on Windows or `Option+Z` on macOS. You can change the shortcut in Settings. Type an app name or command, use the arrow keys to select a result, and press `Enter` to open it or `Esc` to close the launcher.

## ✨ Features

- **Launcher and plugins.** Find apps and commands with pinyin search, pin frequent items, configure web searches, and open plugins in separate windows. Customize the theme, shortcuts, and floating ball in Settings.
- **Clipboard and Super Panel.** Search, preview, and paste text, images, and files from clipboard history. Use the Super Panel for actions suited to the current selection or clipboard content.
- **Text tools and offline translation.** Work with JSON, encoding, SQL `IN` lists, and reusable text transformations. Translate locally once the language models are downloaded.
- **Password Vault.** Store credentials and TOTP secrets in a local encrypted vault. **Paste and fill** extracts fields from supported connection text for you to review before saving. Windows authentication is optional.
- **Desktop Companion.** Chat in text with a configured model, manage to-dos, and see reminders on the desktop.
- **AI Apps and workflows.** Check quotas and client updates for supported apps. Run saved workflows that combine local text processing with your own AI provider.
- **Desktop MCP and HTTP API.** Enable local integrations in Settings. MCP supports per-client tool permissions, confirmation prompts, and read-only database tools. The HTTP API can launch plugins and control the launcher.

## 📸 Preview

<div align="center">
  <img src="./.github/assets/demo.gif" alt="CAI Demo" width="600">
  <p><i>Quick launch and search functionality demo</i></p>
</div>

### Interface Showcase

<div align="center">
  <table>
    <tr>
      <td width="50%">
        <img src="./.github/assets/main-light.png" alt="Main Interface - Light Theme">
        <p align="center"><i>Main Interface - Light Theme</i></p>
      </td>
      <td width="50%">
        <img src="./.github/assets/main-dark.png" alt="Main Interface - Dark Theme">
        <p align="center"><i>Main Interface - Dark Theme</i></p>
      </td>
    </tr>
    <tr>
      <td width="50%">
        <img src="./.github/assets/settings.png" alt="Settings">
        <p align="center"><i>Settings - Theme Customization and General Settings</i></p>
      </td>
      <td width="50%">
        <img src="./.github/assets/plugin-market.png" alt="Plugin Market">
        <p align="center"><i>Plugin Market - Anonymous Browsing and Installation</i></p>
      </td>
    </tr>
  </table>
</div>

## 🔒 Local Edition Boundaries

CAI runs without an official ZTools account. The plugin market supports anonymous browsing and installation. AI features use providers you configure, and some AI app quota checks use those apps' own sign-in flows.

For plugin compatibility, `getUser` returns `null`, and official account-only, payment, and cloud-sync calls return `OFFICIAL_CAPABILITY_UNAVAILABLE`. Plugin APIs report the upstream compatibility version `3.2.0`. The app version is recorded in [package.json](https://github.com/CAIxFish/CAI.Tools/blob/preview/package.json).

The MCP server (`127.0.0.1:36579`) and HTTP API (`127.0.0.1:36578`) are off by default. Enable each service and manage its credentials in Settings.

### AI app quotas

Search for `查额度` or open **AI Apps** in Settings to view each app's quota and client version together. Client version checks are available on Windows.

- TRAE CN uses a community-compatible sign-in flow for personal account credits and expiration dates. **Clear authorization** removes the local grant for this feature.
- Qoder International uses its official CLI for browser sign-in and its SDK for quotas. If the CLI is missing, the sign-in action opens the installation guide. **Choose CLI** accepts either `qoder` or `qodercli`.
- The DeepSeek Harness desktop app uses a read-only plugin for top-up and bonus balances. Quit Harness completely before connecting for the first time. Sign in through Harness account settings in your browser, then check your balance in CAI.Tools while Harness is running.
- Codex reads rate limits and reset times through the local Codex CLI. Sign in with ChatGPT in the CLI before checking your quota.
- Antigravity reads quota windows and reset times through the official `agy` CLI status line on Windows.

### Data Directory

The default data root is `~/.cai-tools` and can be overridden with the `ZTOOLS_DATA_ROOT` environment variable. The app never probes or imports upstream `.ztools` user data.

- The device store is at `<root>/lmdb/device`.
- The default account store is at `<root>/lmdb/accounts/default`.
- The main app uses the `ZTOOLS/` namespace and each plugin has its own `PLUGIN/{name}/` namespace.

### Git Mirror

Git mirror support includes explicit adapters for exporting plugin data. AI credentials stay on the local device. Automatic synchronization and migration between computers are still in development.

## 🧰 Bundled Plugins

Bundled plugins live in `internal-plugins/`. The [internal API allowlist](https://github.com/CAIxFish/CAI.Tools/blob/preview/src/main/core/internalPlugins.ts) controls which plugins receive additional privileges.

| Plugin                 | Description                                                                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `setting`              | App settings UI, a standalone Vue project (Vite + UnoCSS)                                                                                                                            |
| `system`               | System tools                                                                                                                                                                         |
| `string-tools`         | Offline text and JSON tools, encoding conversions, and reusable transformations. [Guide](https://github.com/CAIxFish/CAI.Tools/blob/preview/internal-plugins/string-tools/README.md) |
| `clipboard-history`    | Search, preview, favorite, and paste clipboard items. Search `Clipboard` in the launcher.                                                                                            |
| `password-vault`       | Encrypted local vault with a master password and optional Windows authentication. Search `Password Vault`.                                                                           |
| `companion`            | Desktop Companion text chat and to-dos. Search `对话` or `待办`.                                                                                                                     |
| `windows-context-menu` | Review, apply, and undo Explorer context menu changes on Windows. [Guide](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/windows-context-menu.md)                           |

## 🧩 Plugin Development

CAI keeps the ZTools plugin model: simple configuration, rich APIs, and cross-platform support.

**Plugin System Features**:

- 📝 **Simple Configuration** - Define plugins through standard `plugin.json` files, no complex setup required
- 🔌 **Rich APIs** - Access notifications, simulated input, persistent storage, the clipboard, screenshots, ZBrowser automation, and AI chat through `window.ztools`.
- 🎯 **Flexible Commands** - Six matcher types: plain string, `regex`, `over`, `img`, `files`, and `window`
- 📦 **Two Distribution Forms** - ZPX (gzip asar) for production, local directory or HTTP URL for development
- 🔐 **Privilege Separation** - `window.ztools.internal` is only exposed to authorized plugins; bundled plugins do not get it automatically
- 🌍 **Cross-Platform** - Plugins can target Windows, macOS, and Linux. Check platform support for native APIs such as simulated input and screenshots.

Plugin API type definitions are maintained in the repository's [ztools-api-types](https://github.com/CAIxFish/CAI.Tools/tree/preview/ztools-api-types) directory.

> 📖 **Upstream Documentation**: [ZTools Developer Documentation](https://ztoolscenter.github.io/ZTools-doc/). For local-edition differences, [AGENTS.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/AGENTS.md) is authoritative.

## 🛠️ Tech Stack

- **Framework**: Electron 41 + Vue 3 + TypeScript
- **Build**: Vite + electron-vite + electron-builder
- **Database**: LMDB (high-performance key-value storage, routed per device/account)
- **State Management**: Pinia
- **Search Engine**: Fuse.js + pinyin-pro (pinyin support)
- **Translation**: Bergamot WASM + Firefox translation models
- **Native Modules**: C++ (Node-API)
  - Clipboard monitoring, window management, region screenshot, color picker, mouse monitoring
- **Input Hooking**: uiohook-napi (double-tap modifier detection)
- **Testing**: Vitest (unit) + Playwright Electron (E2E)

## 📁 Project Structure

```
CAI.Tools/
├── src/
│   ├── main/                    # Main process
│   │   ├── index.ts             # App entry, single-instance lock, runtime compatibility check
│   │   ├── appMain.ts           # Local-edition startup, window and API initialization
│   │   ├── managers/            # Window, plugin, clipboard, proxy, assembly coordination
│   │   ├── api/                 # IPC APIs (shared / renderer / plugin)
│   │   ├── core/                # Core capabilities
│   │   │   ├── appData/         # Local-edition data layout and isolated paths
│   │   │   ├── lmdb/            # Persistence and storage routing
│   │   │   ├── gitMirror/       # Git mirror protocol and plugin projection
│   │   │   ├── zbrowser/        # Browser automation
│   │   │   ├── mcpServer.ts     # MCP JSON-RPC server
│   │   │   └── httpServer.ts    # HTTP API server
│   │   └── utils/
│   ├── preload/                 # Main app preload (contextBridge)
│   ├── renderer/                # Renderer process (Vue)
│   └── shared/                  # Types shared between main and renderer
├── resources/
│   ├── lib/                     # Native modules (.node)
│   └── preload.js               # Plugin preload (not built by Vite)
├── internal-plugins/            # Bundled plugins
├── native/ztools-native-api/    # Native addon source
├── ztools-api-types/            # Plugin API type definitions
├── ztools-plugin-cli/           # Plugin development CLI
├── docs/                        # HTTP API, provider development, sync implementation
├── tests/                       # Vitest unit tests and Playwright E2E
├── scripts/                     # Build and release scripts
└── AGENTS.md                    # Development rules and technical documentation
```

## 📚 Documentation

- [AGENTS.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/AGENTS.md) - Development rules, architecture, IPC model, and API guidelines
- [CONTRIBUTING.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/CONTRIBUTING.md) - Contribution workflow and commit conventions
- [changelog.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/changelog.md) - Version history
- [docs/releasing.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/releasing.md) - Stable and preview release channels
- [docs/desktop-mcp-hub-design.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/desktop-mcp-hub-design.md) - Desktop MCP design
- [docs/http-api.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/http-api.md) - HTTP API reference
- [docs/provider-development-guide.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/docs/provider-development-guide.md) - AI provider development guide
- [internal-plugins/string-tools/README.md](https://github.com/CAIxFish/CAI.Tools/blob/preview/internal-plugins/string-tools/README.md) - String tools plugin guide

## 💻 Development

### Requirements

- Node.js >= 22 (CI uses 22)
- pnpm 11 (CI uses 11.18.0)
- macOS, Windows, or Linux development environment

### Getting the Source

```bash
git clone --branch preview https://github.com/CAIxFish/CAI.Tools.git
cd CAI.Tools
pnpm install --frozen-lockfile
pnpm dev
```

The preview checkout includes the plugin API types, plugin CLI, and native addon source. A regular clone retrieves all three.

### Development Commands

```bash
# Development servers
pnpm dev:main         # Main process only
pnpm dev:setting      # Setting plugin dev server only
pnpm dev:context-menu # Context menu plugin dev server only

# Type checking
pnpm typecheck        # All
pnpm typecheck:node   # Main process + preload
pnpm typecheck:web    # Renderer process

# Code quality
pnpm format           # Prettier formatting
pnpm lint             # ESLint check

# Testing
pnpm test             # Vitest unit tests
pnpm test:watch       # Watch mode
pnpm test:e2e         # Source-based Electron E2E (no packaging)

# Build
pnpm build            # Type-check and compile the app and bundled plugin UIs
pnpm build:win        # Package Windows app
pnpm build:mac        # Package macOS app
pnpm build:linux      # Package Linux app (host arch)
pnpm build:unpack     # Package without installer (for debugging)

# Optional maintenance
pnpm sync-api-types   # Sync ztools-api-types definitions from upstream
```

### Testing Conventions

- E2E runs against source-built Electron; never package the app for tests, and do not run `electron-builder` or `pnpm build:unpack`
- Playwright starts the setting plugin dev server (`127.0.0.1:15177`) and an isolated Electron instance automatically
- Tests use temporary data directories and must never read or write the real `~/.cai-tools` or `~/.ztools`
- Electron E2E uses the bundled Chromium, so `playwright install chromium` is not required
- Screenshots and traces are written to `test-results/playwright`, which is not committed

### Debugging

- Main process: Press F5 in VS Code, or use `pnpm dev` to view terminal logs
- Renderer process: Press `Ctrl+Shift+I` (Windows) or `Cmd+Option+I` (macOS) to open developer tools
- Plugins: Click "Open DevTools" on the plugin page; production closed-source plugins cannot open it

## 🐛 Issue Reporting

Having issues? Please report them in [Issues](https://github.com/CAIxFish/CAI.Tools/issues).

When submitting an issue, please include:

- Operating system version
- CAI version (settings page or `package.json`)
- Steps to reproduce
- Error logs (if any)

Report upstream ZTools issues to [ZToolsCenter/ZTools](https://github.com/ZToolsCenter/ZTools/issues).

## 📄 License

This project is licensed under the [MIT License](./LICENSE).

Bundled desktop pet assets have separate terms. See [DSH-Pet notices](https://github.com/CAIxFish/CAI.Tools/blob/preview/vendor/dsh-pet/NOTICE.md).

## 💝 Acknowledgments

- [ZTools](https://github.com/ZToolsCenter/ZTools) - Upstream project by Zing (lzx8589561) / ZToolsCenter. Thank you for the original launcher and plugin platform; the original MIT copyright notice is preserved in [LICENSE](./LICENSE).
- [uTools](https://u.tools/) - Source of inspiration
- [Electron](https://www.electronjs.org/) - Cross-platform desktop app framework
- [Vue.js](https://vuejs.org/) - Progressive JavaScript framework
- [LMDB](http://www.lmdb.tech/) - High-performance embedded database
- [Bergamot](https://github.com/browsermt/bergamot-translator) - Offline translation engine
