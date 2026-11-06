# 桌面伙伴融合：剩余工作清单

更新日期：2026-11-04。工作分支：`codex/desktop-companion-fusion`，基线 `67674750`。

2026-11-06 状态说明：融合分支 `ca841f76` 已包含在主工作区 `preview` 中；后续提交 `339c8640` 实现了旧常驻桌宠退役和原生聊天，`484cfc76` 修复了聊天持久化及取消隔离。下面的工作包和未勾选状态保留为历史验收清单，部分实现描述已过时，仍需按当前代码和验收证据逐项复核，不能据此认定所有事项已完成。

2026-11-05 接力修复：快照恢复固定备份前版本并在冲突时中止，备份使用独占创建；原生待办编辑使用存储队列内条件更新，广播与请求竞态受控；旧独立模型未显式迁入前保留，临时暂停不切换 CAI。相应单测和源码 Electron 待办、快照及旧配置保留专项已通过。待办提醒、自然休眠、旧模型显式恢复/迁入等仍须完成，工作包不因此勾选完成。

同日新增自然休眠：宿主以系统空闲驱动 30 秒阈值，引擎通过 token 确认自动睡眠归属；控制器、引擎补丁和宿主门控定向测试通过。当前尚未以真实 Electron 用户空闲输入验证，且固定阈值不同于旧版等待第三次咖啡动画结束的时序，相关工作包保持未完成。

本清单按可交付工作包统计，共 **9 项**。一项可能包含多个功能编号；未完成不等于该功能完全不可用。完整范围及验收口径以 [融合方案](desktop-companion-integration-design.md) 为准，历史实施与测试证据见 [执行记录](superpowers/plans/2026-11-03-desktop-companion-execution.md)。手机端 F36、DSH 账号及协议 F38 和 Cordis 绑定不纳入本轮。

## P0：完成现有融合闭环

- [ ] **1. 待办跨入口同步和提醒（F20、F21）**
      原生页面与兼容视图已共用存储，但页面打开期间不会主动同步另一入口的修改；隐藏时提醒投递尚未完成验证。为同一存储增加提交后通知，接通经过授权的页面订阅，处理写入期间刷新、页面退出及失败；核验只有一个提醒调度器。验收：两入口增删改、完成和重开后即时一致，编辑草稿不被静默丢弃，失败不发成功通知，隐藏及重启后的提醒行为可复现。
      主要位置：`vendor/dsh-pet/` 的待办存储通过 `patches/dsh-pet/` 补丁维护；`resources/dsh-pet-cai.cjs`、`src/main/core/desktopPet/dshPetRuntime.ts`、`src/main/api/plugin/companionTodos.ts`、`internal-plugins/companion/`。

- [ ] **2. 自然休眠、唤醒与状态归属（F22）**
      实现用户空闲驱动的睡眠及活动唤醒，并与暂停、隐藏、锁屏和挂起区分。自动睡眠必须有可验证的归属或条件唤醒机制，防止异步回调唤醒用户后来手动设置的睡眠。验收：覆盖多伙伴、状态切换和延迟结果；真实 Electron 验证自然交互，不增加“摸头”等互动按钮。
      主要位置：`src/main/core/desktopPet/`、`src/main/core/floatingBallManager.ts`、`resources/dsh-pet-cai.cjs`、`patches/dsh-pet/`。

- [ ] **3. 旧常驻桌宠退役与游戏保留（F01–F09、F25–F29）**
      对照功能映射逐项检查旧常驻链与现运行时；替换仍依赖旧构建入口的 E2E，确认可保留共享素材与独立快跑后再删除无调用的旧实现。核对产品可见名称和旧偏好迁移，不改变兼容所需的内部 ID。验收：常驻桌宠、拖放、自然行为、旧数据迁移、独立快跑与成绩/短评均有对应证据；未迁移的测试不直接删除。
      主要位置：`src/renderer/src/desktopPet/`、`src/renderer/src/dshPet/`、`src/preload/`、`src/main/core/desktopPet/`、`tests/e2e/desktop-pet*.spec.ts`。

- [ ] **4. 退出稳定性与基础验收（F37）**
      定位组合 E2E 中旧偏好迁移用例首次关闭实例的偶发超时；已知数据库关闭日志不代表整个进程退出完成。补充诊断并验证修复，检查服务、队列、窗口与监听器退出次序。验收：相关重复及组合用例稳定通过，完成当前代码基线的类型检查、相关单测和源码 Electron E2E；明确未覆盖的平台与实机边界。
      主要位置：`src/main/appMain.ts`、`src/main/core/floatingBallManager.ts`、`resources/dsh-pet-cai.cjs`、`tests/e2e/`。

## P1：统一陪伴和表达

- [ ] **5. 原生对话、历史和模型迁移（F09、F12–F14、F17）**
      接入 CAI 提供商，完成轻量与完整页面共享会话、流式输出、取消、失败与重试；设计持久稳定的旧历史标识和无损迁移，保留图片与视觉能力检查。不能用时间戳、数组位置或普通内容哈希假定旧消息唯一，也不能把一次性响应包装成真正流式。验收：请求幂等、取消不写伪造正文、历史跨入口一致，旧配置不会被默认模型静默覆盖。
      主要位置：`src/main/core/desktopPet/dshPetModelService.ts`、`resources/desktop-pet-storage.cjs`、`resources/dsh-pet-cai.cjs`、`internal-plugins/companion/`、`patches/dsh-pet/`。

- [ ] **6. 表达、声音和个人数据管理（F10–F11、F15–F16、F18–F19、F27、F29）**
      逐项接通碎碎念、表情和配图策略、语音合成与录音转写、余额与提醒、气泡主题及数据管理；明确不支持的提供商能力。验收：自动生成默认关闭；语音失败保留文字，转写只进入草稿；余额失败不显示为零；数据路径真实，恢复或清理前备份。
      主要位置：`src/main/core/desktopPet/`、`internal-plugins/setting/`、`internal-plugins/companion/`、`patches/dsh-pet/`。

## P2：真实工作反馈与扩展能力

- [ ] **7. 工作事件和通知定位（F23、F24）**
      将对话和字符串处理接入真实开始、等待、成功、失败与取消事件，提供运行记录和通知定位。验收：展示只来自实际事件，通知去重、失焦策略和点击定位有效，不以模拟状态冒充执行结果。
      主要位置：`src/main/core/desktopPet/`、`src/main/api/`、`internal-plugins/companion/`、`internal-plugins/string-tools/`。

- [ ] **8. 受控插件接口、租约和兼容协议（F30–F34、F37）**
      落实主体授权、owner 隔离、动画播放回执、租约续期与回收、菜单卸载清理和旧协议兼容。验收：未授权调用被拒，插件不能覆盖其他主体，播放完成与请求受理分开报告，调用方退出后可回收；不存在第二份独立 Electron。
      主要位置：`src/main/api/plugin/`、`src/main/core/desktopPet/`、`resources/dsh-pet-cai.cjs`、`patches/dsh-pet/`。

- [ ] **9. 本机浏览器展示、素材范围与上游更新演练（F35、F40）**
      实现授权的本机浏览器展示端，复用唯一状态和生成/提醒源；记录现有 vendor 未包含的素材生产资料。基于现有锁、补丁和候选审查流程演练一次可回滚的上游更新，验证差异审查、补丁重放、许可证及行为回归。验收：多视图不重复生成和提醒；更新结果可审查、可回滚，不自动运行上游安装脚本。本项不包含手机连接或配对。
      主要位置：`scripts/lib/desktopPetUpstream.mjs`、`scripts/update-dsh-pet.mjs`、`scripts/build-full-pet.mjs`、`vendor/dsh-pet.lock.json`、`patches/dsh-pet/`。

## 交付约束

- 用户数据只有一份权威存储；旧配置和记忆迁移失败时保留原始数据与可恢复路径。
- 源码测试、安装包升级、真实模型、跨 DPI/多屏实机和发布分别报告证据，不能互相替代。
- 合并状态以本文件顶部的最新说明为准；安装和发布需要单独核验。
