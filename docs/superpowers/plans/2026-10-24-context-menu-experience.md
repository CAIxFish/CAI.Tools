# 右键菜单整理体验实施计划

> 执行方式：agy 未交付可用代码并已停止。用户随后明确要求 Codex 接手，本次由 Codex 在当前工作树直接实施与验收，不再委派。

目标：落地已确认的 `docs/windows-context-menu-product-design.md`，完成三页签、先调整再应用、批次恢复、冲突检测和持久化待刷新状态。

架构：保留现有受鉴权的 IPC、固定 PowerShell 注册表脚本及逐项备份/回滚。共享类型增加兼容的可选字段；前端草稿不写系统，确认应用时发送预期原状态，脚本在生成修改计划后且备份/写入前检查。历史沿用 v1/v2 记录并补充可选批次标识，通过已有记录和成功刷新时间推导待刷新状态。

技术栈：Electron、Vue 3、TypeScript、PowerShell、Vitest、源码 Electron Playwright E2E。

## 基线与隔离

- [x] 读取项目规则、现有实现、设计稿与 agy 协议。
- [x] 记录工作区既有修改，不触碰 AGENTS.md、appMain.ts、windowManager.ts、vibe_images。
- [x] 将 `.agy-runs` 排除出 Git 和应用打包。
- 不适用：agy 没有交付代码，独立副本未用于应用任何代理修改。
- [x] 基线插件和主进程类型检查通过，28 个右键菜单单元/IPC/还原测试通过。沙箱临时目录 rename 失败已改用项目内临时目录解决。

## 任务 A：后端契约与记录

交付文件：`src/shared/windowsContextMenu.ts`、`src/main/utils/windowsContextMenu.ts`、`tests/main/windowsContextMenuExperience.test.ts`。

- [x] 共享类型增加 `ContextMenuChange.expectedState?: ContextMenuState`、`ContextMenuBackup.batchId?: string`、`ContextMenuResult.needsRestart?: boolean`。保持已有消费者兼容。
- [x] `apply` 整批校验可选 expectedState；每批服务器生成 UUID batchId，不接受调用方指定记录路径/批次。PowerShell 每项得到 plan 后先比较 `expectedState` 与 `plan.fromState`，不一致则逐项失败，不备份也不写入，不影响其他项。
- [x] 同批次 v2 JSON 记录保存同一 batchId；经典菜单操作生成自己的批次。normalizeRecord 校验可选 UUID 字段并向前端返回；旧记录无 batchId 时保持可读取和恢复。
- [x] `listBackups` 结合 block/classic 记录的 createdAt/restoredAt 和最近成功重启时间计算 needsRestart。使用固定 `explorer-refresh.state` 文件，避免被 `.json` 历史扫描误读。缺失时间按尚未刷新，损坏状态返回明确警告，不伪造已刷新。
- [x] `restartExplorer` 只有脚本成功后原子保存刷新时间；保存失败报告“已重启但记录失败”，保留待刷新判断。不能自动重启，也不改变本次用户的真实 Explorer 状态。
- [x] 新测试使用模拟执行器和临时目录覆盖字段校验、同批次标识、历史兼容和待刷新状态跨实例保留；现有单元/IPC/还原测试继续通过。

验证：`pnpm typecheck:node`；`pnpm exec vitest run tests/main/windowsContextMenu.test.ts tests/main/windowsContextMenuRestore.test.ts tests/main/windowsContextMenuIPC.test.ts tests/main/windowsContextMenuExperience.test.ts --maxWorkers=1`。真实 expectedState 拒绝由专用 HKCU 注册表测试覆盖。

## 任务 B：前端完整操作闭环

交付文件：`internal-plugins/windows-context-menu/src/App.vue`、`src/menuModel.ts`、`src/style.css`（后两者路径相对插件目录）、`tests/main/windowsContextMenuModel.test.ts`。

- [x] 提炼无副作用的草稿/位置/分组函数，供前端和 Vitest 复用。前端保留真实 API 调用，不导入原型示例数据。
- [x] 三页签为菜单整理、修改记录、菜单设置；默认第三方项目，系统组件默认隐藏且保护。未知来源单独说明是推断，不提供安全认证。
- [x] 单栏按软件分组；常用位置和搜索优先，高级筛选按需展开；命令/CLSID/注册来源移入详情。扩展跨位置影响常驻可见。
- [x] 修改选择器只改变会话草稿；改回原状态移除草稿。筛选保留草稿并提示隐藏草稿数量。切页保留草稿；刷新后原状态变化使草稿变为冲突、必须重新确认。
- [x] 批量模式主动开启，全选仅当前可修改第三方项目；切换筛选清空选择；混合类型不能静默跳过不支持项。单项草稿和批量草稿走同一应用流程。
- [x] 检查清单完整展示修改前后、范围、权限和生效方式。发送 `expectedState`；成功项清草稿，失败项保留逐项原因，禁止把失败草稿自动重新基于新状态应用。
- [x] 修改记录按 batchId 分组，旧记录按 backupId 单独分组。单项与本批次可恢复修改均经确认后使用原有 restore 接口；展示不可恢复原因及备份路径。
- [x] `needsRestart` 由后端历史返回，不因关闭插件消失；只在需要时显示重启入口，确认说明中断边界。
- [x] 菜单设置区分经典开关注册状态和实际效果。没有已验证的构建清单时不启用经典菜单开关；历史仍可撤销旧设置。不猜测原生设置 URI，不用无效按钮占位。
- [x] Esc 优先取消确认框；有草稿时普通 Esc 退出先提示保留继续/放弃，系统强制关闭不承诺拦截。弹窗支持键盘焦点与取消。
- [x] 保持主题、可读对比、320px 至宿主窗口宽度可用；关键动作可见，空态、扫描降级、读取失败和历史损坏有明确反馈。

验证：`pnpm typecheck:context-menu`；纯函数测试；当前工作树实际 Vite 构建与源码 Electron 验收。用户已要求 Codex 接手，不再使用 agy 验收副本。

## 集成验收与文档

- [x] 更新 `tests/e2e/windows-context-menu.spec.ts`，保留真实只读扫描与鉴权验证，替换全部写接口后验证草稿不写入、检查取消、部分失败、范围提醒、权限、批次撤销、持久化提示和错误态。
- [x] E2E 使用 `pnpm test:e2e tests/e2e/windows-context-menu.spec.ts`；源码启动、隔离数据，截图只截插件 WebContentsView 可见区域，等待正文稳定。不得 electron-builder 或 build:unpack。
- [x] Windows 专用测试项验证 expectedState 冲突，绝不修改真实扩展、经典菜单开关或重启真实资源管理器。
- [x] 更新 `docs/windows-context-menu.md`，区分实现、自动化验证和真实菜单尚未验证的边界。
- 不适用：本轮无 agy 交付或代码应用，直接检查源码并运行验证。

## 本轮执行记录

- 后端任务 ID：`context-menu-backend-20261024`。第一次在 OS 沙箱下因读取不到现有登录失败，模型未初始化、零模型回合，Job 已确认停止。普通用户 `agy models` 查询成功后，同一任务恢复执行，保留原调用次数、started_at 和总预算，未创建重复任务。
- 新增独立 Windows 冲突回归用例，在旧实现上确认失败：预期原状态不一致时旧实现仍写入。测试仅使用专用 HKCU 键和随机 CLSID，finally 清理；未操作真实菜单或 Explorer。
- 代理自报、生成中的思考或测试代码不作为已实现/已通过证据。
- 现有源码 Electron E2E 基线通过：`pnpm test:e2e tests/e2e/windows-context-menu.spec.ts`，1 项测试通过，约 1.6 分钟。它验证的是旧界面及既有能力，不表示新设计已实现。
- 普通用户重试会话 `313fe5b2-c20e-4dc6-a183-2eea381cfd20` 两轮生成均进入 error_message，未返回结构化交付文件。2026-10-24 已通过专用 cancel 终止；最终 `state=canceled`、`stop_confirmed=true`，未应用代理代码。
- 待实现的 Windows 冲突验收用例暂存 `.agy-runs/acceptance/windowsContextMenuConflict.windows.test.ts`，新版 E2E 草稿在 `.agy-runs/e2e-experience.spec.ts`，不将针对尚未实现行为的失败测试留在正式测试目录。
- 接手前仅保留委派排除规则、设计/实施文档与本地任务材料。用户随后要求 Codex 直接接手；既有 AGENTS.md、appMain.ts、windowManager.ts 的内容哈希与开始时一致。

不在本轮：任意命令执行、菜单排序、新旧菜单迁移、专属文件类型完整扫描、32 位视图、智能清理、发布、打包安装。

## Codex 接手验收

- 完成后端兼容字段、预期状态检查、服务端批次、旧历史兼容和持久化待刷新状态。
- 完成三页签、共享 CLSID 聚合、草稿检查与部分失败保留、批次撤销、系统保护与权限反馈。
- 修复响应式代理无法跨 IPC 结构化克隆的问题；请求逐字段转换为普通对象。
- 39 项单元测试、两个 Windows 专用用例分别通过；主进程/插件类型检查与实际插件构建通过；源码 Electron E2E 通过。
- 真实第三方菜单效果、真实 Explorer 重启及 DPI/多显示器行为未验证。当前源码未发布、未打包安装。
