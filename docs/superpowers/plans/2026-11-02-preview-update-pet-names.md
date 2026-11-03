# preview 安装识别与桌面宠物名称修复计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 消除 preview 完整安装被误判为需要重装的问题，通用设置显示“桌面宠物”，dsh-pet 的显示名使用“蓝色大肥鱼”。

**Architecture:** 保留当前私有分发策略，修复 Windows 安装校验与更新器通道选择的旧 local 假设。宠物只改变显示文案，保留 petId、素材路径、上游署名与许可及已存配置。

**Tech Stack:** Electron、TypeScript、Vue、Vitest、Playwright Electron。

## 任务 1：安装与更新通道

- [x] 在 `tests/main/windowsInstallCompatibility.test.ts` 补充实际安装配置读取回归：preview/latest/local 有效，自有仓库以外或无效配置拒绝。旧实现复现 5 项失败。
- [x] 在 `src/main/api/windowsInstallCompatibility.ts` 取消只接受 local 的判断，保留 provider、owner、repo 与凭据边界。macOS 同类校验同步修复并补临时文件读取测试。
- [x] 在 `src/main/api/electronUpdater.ts` 根据版本选择通道，更新相关 `tests/main/githubLocalUpdate.test.ts`，防止稳定版使用预览通道。
- [x] 运行更新与发布测试：8 文件 79 项通过，包括 Windows/mac 安装校验、electronUpdater、githubLocalUpdate、privateUpdater、updaterWindow、releasePolicy、verifyWindowsUpdate。

## 任务 2：宠物文案

- [x] 在 `internal-plugins/setting/src/views/GeneralSetting/GeneralSetting.vue` 将分组标题设为“桌面宠物”，说明改用通用称呼，角色选项显示“蓝色大肥鱼”。
- [x] 在 `src/renderer/dsh-pet.html`、`src/renderer/src/dshPet/` 用户可见错误及 About 设置介绍中使用新显示名，来源与许可保持准确。
- [x] 更新五个宠物专项 E2E 的旧分组标题预期，在 dsh 专项中核对新显示名、选择后内部 petId 及重启保留。dshPetPlayer/dshPetConfig 共 9 项通过。

## 集成验收

- [x] 主 agent 核对任务差异；独立 reviewer 先核需求，再核正确性与兼容性，无确认缺陷。
- [x] 运行 `pnpm typecheck` 及 setting 项目类型检查，均通过。pnpm 11 exec 自动依赖检查触发无 TTY 安装阻断后，使用本次进程环境变量 `pnpm_config_verify_deps_before_run=false` 运行现有依赖，不重装、不改项目设置。
- [x] 运行 `pnpm test:e2e tests/e2e/auto-update.spec.ts tests/e2e/dsh-pet.spec.ts tests/e2e/desktop-pet.spec.ts`，使用源码与临时数据，不打包应用。首次受限环境中主窗口导航未完成且清理出现 EBUSY，停止后在正常桌面进程环境使用同一构建重跑：`node node_modules/@playwright/test/cli.js test --config=playwright.e2e.config.ts tests/e2e/auto-update.spec.ts tests/e2e/dsh-pet.spec.ts tests/e2e/desktop-pet.spec.ts`，4 项全部通过（4.2 分钟）。截图输出到 `test-results/playwright`。
- [x] 汇报已实现、测试结果和未验证边界；本次不提交、推送、发布或替换用户本机安装。

## 验证边界

88 项相关 Vitest 与 4 项源码 Electron E2E、主项目与设置插件类型检查通过。独立审查无确认缺陷。安装配置读取使用临时真实文件，macOS 平台为模拟，未做实际安装验收；远端已发布制品与用户安装未变更。现有 CI 显式传递发布通道，本地直接打包时也须按发布策略传入通道（electron-builder.yml 的历史默认值仍为 local）。
