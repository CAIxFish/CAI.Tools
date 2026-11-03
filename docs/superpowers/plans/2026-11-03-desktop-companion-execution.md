# CAI.Tools 桌面伙伴融合执行记录

**Goal:** 将完整非 DSH 桌宠融入 CAI，退役小屁豚常驻实现，保留独立快跑、成绩和短评。手机端排除。

**Architecture:** 固定原始 vendor + 顺序 unified diff + CAI 宿主适配；后台服务、显示端及应用退出分别管理；配置与记忆各自使用唯一队列，原子保存；原生设置先接统一门面，日常对话/待办后续逐项替代。

**Tech Stack:** Electron 41、Vue 3、TypeScript、LMDB StorageRouter、Node、Vitest、源码 Playwright Electron。

基线：`62df12181f21c1d54e9411d939e7702600e91ade`，分支 `codex/desktop-companion-fusion`。该提交包含此前原工作树的既有改动，不等于本轮新增功能。2026-11-04 环境中原隔离目录缺失，已从基线重新检出；此前未提交实现及测试结果只作历史参考，恢复代码重新验收。主工作树未覆盖。

## 当前切片与责任

- [ ] M0：551 原始来源/路径/摘要，恢复三处 CAI 修改为标准补丁，干净构建及安全替换，候选只审查/暂存。
- [ ] M1：服务/显示分离、系统抑制与自主生成代次门控、私有相对端点、单一托盘、退出等待。
- [ ] M1：主/kind 配置与旧客户端共用 revision/If-Match，412 保留草稿；配置/记忆独立队列与原子替换、无覆盖迁移。
- [ ] M1：原生伙伴页、通用设置转向、授权 IPC；只编辑实际可保存字段，未替代能力保留兼容入口。
- [ ] M1：旧 host 配置备份/迁移，保留显示、暂停、位置/尺寸的有效语义；再清理常驻旧链与资源，保留独立玩法。
- [ ] 类型检查、针对性单测、源码 Electron 专项、真实 WebContentsView 截图、独立审查。

恢复后的 owner：upstream worker 独占 vendor/patches/lock/build/update/storage 与对应测试；runtime worker 独占 wrapper/runtime/surface 与对应测试；根 agent 独占宿主、授权 API、共享 DTO、设置插件及迁移接线；Terra tester 只读执行稳定基线测试。不同 owner 不覆盖彼此文件，根 agent 负责集成与 checkpoint 提交。

每次稳定交付后由根 agent 本地提交 checkpoint，避免仅依赖忽略目录内未提交文件。提交不等于推送、安装或发布。测试用隔离数据，不执行 electron-builder。

## 后续范围

- [ ] M2：统一对话/待办插件、requestId/幂等/取消、旧记忆稳定索引，显式模型迁入及声音/数据管理。
- [ ] M3：对话和字符串处理两个真实反馈闭环、运行记录与通知定位。
- [ ] M4：范围授权、owner 隔离、租约、回执、旧协议兼容。
- [ ] M5：仅本机浏览器展示和多视图；无手机连接、配对或移动增强。

完整需求以 `docs/desktop-companion-integration-design.md` 为准；逐项关闭，不以底座完成代替完整融合。
