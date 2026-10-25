# 小薄荷正圆造型与动作连续性 Implementation Plan

> Execute inline in the isolated pet-art-motion worktree. Review generated art before integration; passing tests does not constitute aesthetic acceptance.

**Goal:** 保留现有小薄荷身份，统一三个朝向的正圆主体与双向步态，改善挥手、咖啡、睡眠及自然反馈的连续性。

**Architecture:** 以原图为参考生成透明分层原画 parts.png，rig.ts 以固定正圆球壳与连续关节轨迹呈现，兼容图集由同一绘制函数装配。播放器保留现有宿主协议、暂停/隐藏及咖啡完成确认；纯动效计算位于 motion.ts。美术和源码分别验证，不发布或安装。

**Tech Stack:** Built-in imagegen, PNG RGBA, TypeScript Canvas, Vitest, Playwright Electron.

## Confirmed design constraints

- 用户明确：正面、左侧面、右侧面主体全部正圆，侧面椭圆属于需修正的问题。
- 保留薄荷绿色、奶油面板、黑椭圆眼、橙色天线、小手套手、椭圆短脚；不加分离头身、手指或额外肢体。
- 左右结构对称，光源保持画面左上，不能机械镜像高光。
- 不添加互动按钮、音频、文字聊天或付费接口。
- 不用强行固定每帧最低像素的方法消除正常重心运动；用支撑脚、体积及轮廓验收。

## Tasks

- [x] 保存原图与被拒候选到 test-results/playwright/pet-redraw，读取原有图集、状态机及 E2E。
- [x] 基线：5 文件、48 项桌宠相关单测通过。
- [x] 生成正面/双侧标准稿；检查主体正圆、脸部投影、耳盘和手脚一致性，拒绝明显形变候选。
- [x] 生成分层素材 parts.png，以统一球壳装配 atlas.png，更新 manifest.json 与 assets/README.md，art-direction.md 保存提示词和来源。
- [x] motion.ts 实现转向保持相位、步频与表情；desktopPetMotion.test.ts 覆盖圆度、相位、动作首尾和异常输入。
- [x] main.ts 接入动效与新眼睛坐标，轻抚/唤醒采用不同表情，暂停冻结睡眠过渡；生命周期交由 E2E 验证。
- [x] 更新 desktopPetAtlas.test.ts，检查透明背景、圆度、双侧体积与循环接缝，不用旧像素坐标误判新造型。
- [x] 类型检查和桌宠相关单测通过后，运行 pnpm test:e2e，使用源码 Electron 与临时新旧数据目录。全量 15 通过/4 跳过/2 失败；最终桌宠和快跑专项 5 项通过，AI 插件设置加载失败仍保留。
- [x] 在 test-results/playwright 保存实际截图，在 test-results/pet-redraw 保存逐帧对照和可播放预览；已完成视觉检查与证据记录，用户画风审阅、安装版和多屏 DPI 不在已验收范围。详见 2026-10-25-pet-art-review.md。

## Verification commands

```text
node_modules/.bin/vitest.cmd run tests/main/desktopPetAtlas.test.ts tests/main/desktopPetMotion.test.ts tests/main/desktopPetManifest.test.ts tests/main/desktopPetIdleCycle.test.ts tests/main/desktopPetNaturalInteraction.test.ts --maxWorkers=1
pnpm --config.verifyDepsBeforeRun=false typecheck
pnpm --config.verifyDepsBeforeRun=false test:e2e
```

源码 E2E 不打包，不调用 electron-builder，不使用真实用户数据。检查结果以实际命令输出为准。
