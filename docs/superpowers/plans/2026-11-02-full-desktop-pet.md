# 蓝色大肥鱼完整通用能力迁移计划

**Goal:** 将 dsh-pet 的非 DSH 专属功能接入 CAI.Tools，包括完整动画、物理、多宠物、聊天、记忆、配图、语音、待办、余额和自定义素材。

**Architecture:** 固定上游 86d9a9341c874c8155e7b90687374783fb37f910（0.4.0），保留源码与来源清单。复用独立宿主与桌面渲染模块；CAI 控制启动、停止、窗口授权和独立数据目录。上游应用级 main/CLI 不直接执行，避免修改宿主身份、启动额外 Electron 或退出 CAI。

**Tech Stack:** Electron 41、TypeScript、上游 React 聊天组件、WebM、esbuild、Vitest、Playwright Electron。

## 范围

- 纳入全部桌面通用能力；保留上游可单独配置的模型与余额能力，并增加 CAI 模型桥接。
- 不订阅 DSH 会话，不安装 Cordis/DSH，不启动 DSH，不调用 dsh://。
- 互动继续通过行为触发，不增加摸头/喂食按钮；聊天和待办是用户主动输入的功能。
- 模型、语音、录音和截图按用户设置或主动操作执行；不在验收期间调用真实付费模型。
- 数据根为 ZTOOLS_DATA_ROOT 下 desktop-pet，禁止读取 ~/.dsh；代码 MIT 与素材非商用/形象授权分别保留。

## 任务与验收

- [x] vendor/dsh-pet、scripts/build-full-pet.mjs：固定源码、完整运行素材、可复现 host/shared/chat bundle；构建测试核对必需产物及来源摘要。
- [x] src/main/core/desktopPet/dshPetRuntime.ts、resources/dsh-pet-cai.cjs：独立 session、真实窗口集合检查、服务令牌、起停串行、重建及失败清理；不执行上游全局应用入口。
- [x] src/main/core/desktopPet/dshPetSpeechService.ts：用户主动音频的 OpenAI 兼容转写；mock 覆盖取消、无供应商及错误。
- [x] CAI 模型桥接：主进程映射模型与消息，不在页面保存或回显 CAI 密钥；保留上游独立模型配置。
- [x] floatingBallManager、setting 内部 IPC/preload/GeneralSetting：选择大肥鱼启动完整 runtime、切换关闭互斥、提供完整设置入口和清晰错误反馈。
- [x] electron.vite.config.ts、electron-builder.yml：构建完整资源，打包排除 vendor 源文件，运行资源保留解包路径。
- [x] 运行相关单元测试、类型检查、源码构建、源码 Electron E2E（临时数据根）。逐项标明动画/物理/多宠物/聊天/记忆/待办/语音/余额/素材包的真实验收情况。

## 依赖与未验收边界

上游独立模式图片附件与语音识别依赖可选宿主服务，需要接入后验收，不能仅凭 UI 存在声称完整。跨平台、多屏和真实供应商/麦克风由后续实机证据确认。提交、安装和发布不包含在此次默认执行中。

## 验收记录（2026-11-03）

完整源码Electron流程已通过：真实视频播放、暂停、暂停时新增与重建、恢复播放、完整设置、多宠物、待办、未授权IPC拒绝、切回小屁豚、关闭重开、应用重启持久化。真实聊天路由至CAI模拟传输及记忆持久化、失败和无模型边界、语音路由至模拟转写也通过。相关单元回归与类型检查见当次交付；真实供应商/麦克风/全部动画逐段视觉/多屏/跨平台/安装包仍未验收。
