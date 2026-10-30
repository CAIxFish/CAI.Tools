# CAI 品牌图标

当前采用用户于 2026-10-31 确认的 02 号几何设计：灰色 C、橙色 AI，已按反馈去除白底，使用透明背景。

- `cai-tools-approved.png`：确认的原始定稿，1254 × 1254 像素，1:1 比例。
- `cai-tools-transparent.png`：去底后的 RGBA PNG，1254 × 1254 像素，应用图标使用此版本。
- `cai-tools.svg`：内嵌透明 PNG 的自包含 SVG 容器，沿用现有生成入口并保留 alpha；不是矢量重绘稿。
- `cai-tools-tray.svg`：从同一定稿提取的透明单色轮廓，供 macOS 模板托盘使用。

运行 `node scripts/generate-brand-icons.cjs` 同步应用 PNG、设置入口、默认头像、README 图标、Windows ICO、macOS ICNS 及托盘图标。需要可解析的 `sharp` 模块，也可通过 `CAI_SHARP_MODULE` 指定现有模块路径。

安装图标最高生成到 1024 × 1024；原始定稿未被放大或重新生成。替换品牌源后应重新生成全部派生图标，再执行源码 Electron 品牌 E2E。
