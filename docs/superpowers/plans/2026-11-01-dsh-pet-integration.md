# dsh-pet 接入 CAI.Tools 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** 在现有桌宠设置中选择 dsh-pet，原始 WebM 动画、拖拽、暂停及自然动作可用，AI 短反馈复用 CAI.Tools 的模型提供方。

**Architecture:** 复用受控 DesktopPetBridge 和 FloatingBallManager，以独立 HTML/canvas renderer 绘制双缓冲视频。保留原始 640×360 完整画幅，dsh 浮窗保持 16:9，生成 48×64 alpha 命中掩码，清除接近透明的编码噪声。新增主进程有界 AI adapter，只响应真实自然事件；用户可在设置中开关 AI 短反馈，默认关闭，无模型或错误时本地反馈仍可用。

**Tech Stack:** Electron 41、TypeScript、Canvas/WebM、Vue 3、Vitest、Playwright Electron。

基线：preview f1d770bd，加原工作区已跟踪的未提交改动；工作目录 `.agy-runs/dsh-pet-integration`。上游 PC2005-cloud/dsh-pet 固定到 8ad3d957f83052d332f0d0f09e90993e9756d2ec，MIT。只引入选定动画与许可，不执行上游脚本。

## Task 1: 基线与素材

- [x] 在隔离工作树复用本机依赖，运行既有桌宠单元测试。
- [x] 下载待机、拖拽、走路、思考、忙碌、整理、等待、成功、失败、睡眠、挥手十一份原始 WebM 到 `src/renderer/src/dshPet/assets/`，记录固定来源、文件大小和 SHA256；保留原作者 MIT LICENSE。

## Task 2: 主进程 AI adapter（独立子任务）

Files: `src/main/core/desktopPet/dshPetAiAdapter.ts`, `tests/main/dshPetAiAdapter.test.ts`。

实现公开契约：

```ts
class DshPetAiAdapter {
  react(kind: PetNaturalEvent): Promise<PetUtterance | null>
  cancel(): void
  cleanup(): void
}
```

- [x] 复用 `aiProviderService.resolveModel()`、`createAdapter()`、`streamSingleAiProtocolChat()`；仅收集 content，限制正文、单请求、超时和冷却，不向 renderer 暴露凭据。
- [x] 测试无模型、正文过滤、异常、冷却和取消后迟到结果；测试使用替代传输，不发付费模型请求。

## Task 3: dsh-pet renderer（独立子任务）

Files: `src/renderer/dsh-pet.html`, `src/renderer/src/dshPet/main.ts`, `src/renderer/src/dshPet/style.css`, `src/renderer/src/dshPet/player.ts`, `tests/renderer/dshPetPlayer.test.ts`。

- [x] 独立页面使用 `window.desktopPet`；等待 loadeddata 再切视频，超时或解码失败调用受控 failure，取消切换和卸载时释放视频、计时器和订阅。
- [x] 绘制完整原视频、生成 alpha mask；canvas `data-ready/action/paused/natural` 可观测实际状态。保留拖动、点击、文件投递、右键、暂停、三杯咖啡循环完成通知及自然动作，AI 台词用 textContent。
- [x] 消费现有 onReaction/onNatural/onIdle/onSnapshot/onInputReset，不增加摸头/喂食按钮、文本聊天面板、语音或长期记忆。
- [x] 播放器测试覆盖切换竞态、加载错误、暂停和清理。

## Task 4: 宿主与设置（主 agent）

Files: `src/shared/desktopPetTypes.ts`, `src/main/core/floatingBallManager.ts`, `electron.vite.config.ts`, `internal-plugins/setting/src/views/GeneralSetting/GeneralSetting.vue`, `src/main/core/desktopPet/naturalInteraction.ts`（仅必要时）。

```ts
type PetId = 'builtin-default' | 'dsh-pet'
// DesktopPetConfig 增加 aiReactions: boolean，归一化默认 false。
```

- [x] 添加 petId 与 AI 开关归一化和严格验证，原有配置继续使用 builtin-default。
- [x] petId 变化保存位置并重建窗口；dsh 加载 dsh-pet.html。头部检测使用完整画幅归一坐标，不借用旧图集头部；锁屏/暂停/关闭/隐藏/切换时取消 AI，迟到结果不发布。
- [x] 设置提供角色选择和 AI 反馈开关，说明使用 CAI.Tools 已启用的模型；保留上游来源链接。
- [x] 注册 Vite renderer 入口，既有 preload 不增加外部访问面。

## Task 5: 集成验收与独立审查

Files: `tests/e2e/dsh-pet.spec.ts`, 必要的既有配置测试。

- [x] 运行 `pnpm test -- tests/main/dshPetAiAdapter.test.ts tests/renderer/dshPetPlayer.test.ts tests/main/desktopPetNaturalInteraction.test.ts tests/main/desktopPetGeometry.test.ts --maxWorkers=1`。
- [x] 运行 `pnpm typecheck` 与设置项目类型检查；若基线失败，区分本次引入的问题。
- [x] 运行 `pnpm test:e2e tests/e2e/dsh-pet.spec.ts tests/e2e/desktop-pet.spec.ts`，只用源码 Electron 和临时数据目录；截取真实动画呈现，验证切换、暂停、重建、旧角色回归、无互动按钮。
- [x] 独立审查需求符合性，再审查代码正确性；修复有证据的缺陷并复验相关检查。
- [x] 交付隔离工作树、使用入口、实际证据与未验证范围；不自动安装、发布或声称真实付费模型/多屏硬件验收完成。
