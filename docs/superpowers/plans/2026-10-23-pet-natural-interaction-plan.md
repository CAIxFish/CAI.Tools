# Pet Natural Interaction Implementation Plan

## 2026-10-25 integration recovery

The current local.18 branch included af929b2 but omitted its successor
0f80c9ad5bc7c27e6c4531ba5af3e9cd43a1a541 from feat/desktop-pet-companion.
Restore that commit's pet source, tests, and design records onto the current
branch. Preserve the current packaging exclusions and context-menu changes.
The results dated 2026-10-23 below are historical; rerun type checks, pet unit
tests, and source Electron E2E for this integration. No release or local
installation is part of this recovery.

Fresh verification on 2026-10-25:

- `pnpm typecheck`: passed, including the context-menu plugin.
- `pnpm exec vitest run desktopPet --maxWorkers=1`: 13 files, 104 tests passed.
- Natural-interaction Electron E2E passed using isolated data and controlled
  cursor/idle inputs. Inspected stroke, settle, and wake screenshots.
- `pnpm test:e2e tests/e2e/desktop-pet-natural.spec.ts tests/e2e/desktop-pet.spec.ts tests/e2e/desktop-pet-companion.spec.ts`:
  all 4 tests passed (5.7 minutes), including existing gaze, gestures, sleep,
  wake, pause, and removed-chat regressions.
- Real hardware mouse feel and multi-monitor/DPI behavior remain unverified.

Release preparation: local.19 restores this implementation to the active
release branch and adds natural-interaction E2E to the Windows workflow.
The full local unit run passed 1006 of 1007 tests; the existing startup graph
scan exceeded its 20-second timeout. Its isolated rerun passed all 5 tests,
including the graph scan in 8.7 seconds. Formatting checks passed.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 在不增加操作按钮、聊天面板或新素材的前提下，实现头部轻抚、拖动放下和唤醒回应。

**Architecture:** 主进程复用透明命中与光标采样，以独立纯识别器识别轻抚，通过受限事件交给渲染器。渲染器复用既有动作并绘制短暂装饰，统一处理暂停、隐藏、拖动和销毁时的取消。

**Tech Stack:** Electron 41、TypeScript、现有 Canvas 帧动画、Vitest、源码 Playwright Electron。

## 工作区与范围

复用本聊天已附加的独立工作树 `desktop-pet-companion/002-CAI.Tools`，基线 `af929b2`，保留原主工作区 AGENTS.md 与 vibe_images 的用户修改。基线 11 个桌宠测试文件/80 项全部通过。本次不提交或发布，不改变既有 AI 短评。

## Task 1：纯识别器及边界测试

Files: Create `src/main/core/desktopPet/naturalInteraction.ts`；Create `tests/main/desktopPetNaturalInteraction.test.ts`。

- [x] 用实际时间戳序列测试三段往返成功、一次路过/静止/抖动失败、短时与超时失败、离开/中断/非法数据清空、冷却结束必须重新累计。
- [x] 实现 `PetStrokeRecognizer.sample(x, y, now, eligible): boolean` 和 `reset(): void`，输入为 192×256 素材坐标，输出只代表本次是否触发。
- [x] 运行 `node node_modules/vitest/vitest.mjs run tests/main/desktopPetNaturalInteraction.test.ts`，先确认缺失实现失败，再完成实现通过。

## Task 2：宿主、桥与呈现集成

Files: Modify `src/main/core/floatingBallManager.ts`、`src/shared/desktopPetTypes.ts`、`src/preload/desktop-pet.ts`、`src/renderer/src/desktopPet/main.ts`；Create `src/renderer/src/desktopPet/naturalFeedback.ts`。

- [x] `PetNaturalEvent` 白名单仅为 `stroke | settle | wake`；专用 IPC 仅主进程向现有宠物页发送，不添加外部调用入口。
- [x] 光标 alpha 命中后采样轻抚；按压、拖动、右键、文件操作、暂停、隐藏、重建与屏幕变化清除未完成模式。
- [x] 真正存在的拖动结束才发送 settle；咖啡/睡眠被实际用户活动唤醒才发送 wake。
- [x] 反馈不变形或替换素材：轻抚/唤醒复用 waving，放下使用 idle 加短暂画布装饰；反馈结束回到当前 idle 状态，拖动接管立即取消。
- [x] `naturalFeedback.ts` 只计算归一化透明度和装饰位移；渲染器在 idle 反馈期间继续重绘，结束后擦除装饰；暂停冻结时钟，隐藏/销毁清理。

## Task 3：开发方式验收

Files: Create `tests/e2e/desktop-pet-natural.spec.ts`；Modify existing pet tests only when required for shared bridge integration.

- [x] 使用临时新旧数据目录启动源码 Electron，设置插件开发地址为 15177，等待宠物画布素材就绪。
- [x] 在隔离实例替换 `screen.getCursorScreenPoint`，让真实 sampleCursor/alpha 命中/识别器工作；验证一次路过不回应、头部往返回应、冷却、身体与透明区域不触发。
- [x] 验证拖动放下位置不跳动、醒来回应、暂停无新反馈、隐藏重开清理；再次检查无互动按钮/聊天入口。
- [x] `pnpm typecheck`、`node node_modules/vitest/vitest.mjs run desktopPet` 和 `pnpm test:e2e tests/e2e/desktop-pet-natural.spec.ts tests/e2e/desktop-pet.spec.ts tests/e2e/desktop-pet-companion.spec.ts`。
- [x] 查看 `test-results/playwright` 的实际可见区域截图，`git diff --check`；报告硬件鼠标、跨屏/DPI 与真实手感未验证。

## Task 4：独立审查与收尾

- [x] 检查范围、事件优先级、窗口重建订阅清理及取消边界，修复具体问题后做对应复验。
- [x] 将实际结果写回本计划；保留未提交改动，向用户交付可检查的代码与证据。

## 实际验收结果（2026-10-23）

- 独立识别器覆盖 23 项用例；全部桌宠单元测试为 13 文件、104 项，通过。
- `pnpm typecheck` 通过主进程、渲染进程及 context-menu 类型检查。
- 上述源码 Electron E2E 命令全部通过：4 项，耗时 2.8 分钟；自然互动专项耗时 36.1 秒。
- 已查看本轮 `natural-stroke.png`、`natural-settle.png`、`natural-wake.png`：分别显示爱心、脚下圆环和唤醒星光，沿用原有素材及动作。
- 独立规格与质量审查完成；修正暂停时的待处理点击，以及快速隐藏时的手势、输入锁和反馈清理，并通过完整桌宠 E2E 复验。
- 测试使用隔离数据及注入的光标/空闲时间；未验证真实硬件鼠标手感、跨屏及不同 DPI。依赖目录为已有 junction，pnpm 的依赖预检查提示目录非实体，但实际命令均正常执行并返回成功。
- 未运行应用打包、未提交、未发布；原主工作区的 AGENTS.md 与 vibe_images 用户修改保持不动。
