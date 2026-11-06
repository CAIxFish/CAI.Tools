# 字符串处理流与编解码实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 将已确认的常用处理流工作台接入内置插件，补齐 URL、Base64、JSON 字符串编解码，并更新矢量 logo。

**Architecture:** 复用现有转换与正则 Worker；把新增编解码、步骤模型和预设持久化分别封装为独立模块。界面基于已评审原型，删除演示入口，使用插件数据库与动态 feature API 接入真实宿主。处理流以稳定身份关联指令，工作草稿与已保存规则隔离。

**Tech Stack:** 原生 ES Modules、HTML/CSS、Electron 插件 preload、LMDB 插件 API、Vitest、Playwright Electron、SVG。

---

## 范围与隔离

开发使用独立工作树。主目录已有右键菜单修改，不纳入此次改动。将本次讨论产生的 CONTEXT.md、设计文档、原型和本计划复制进工作树作为开发输入；不复制其他未提交文件。用户已授权开发，不另停在执行方式选择。不会提交、发布或安装应用。

产品规则：默认仅 SQL IN、整理行、多行转逗号三项；单步骤也是处理流。常用项支持修改、改名、排序、删除、复制后编辑和恢复缺少的默认项。指令打开工作台预览，复制最终结果由用户主动触发。不持久保存输入或运行结果。

### Task 1: 补足编解码转换

**Files:**

- Create: `internal-plugins/string-tools/public/codecs.mjs`
- Create: `tests/main/stringToolsCodecs.test.ts`

- [x] 增加 `convertUrl(text, { mode, plusAsSpace })`：编码使用 URI 组件语义；解码一次；默认保留加号，可选转空格；无效百分号、UTF-8 或孤立代理项明确报错。
- [x] 增加 `convertBase64(text, { mode })`：UTF-8 文本双向转换，标准 Base64；允许编码内容中的 ASCII 排版空白，严格拒绝无效字符、padding 和非规范尾位；解码为无效 UTF-8 时失败，不静默替换字符。
- [x] 增加 `convertJsonString(text, { mode })`：编码为包含外层双引号的完整 JSON 字符串字面量，解码仅接受 JSON 字符串。对象、数组和数值不当作字符串解码；空输入返回空文本。
- [x] 所有函数支持空输入并写完整 JSDoc；转换保持纯函数，无宿主依赖。
- [x] 测试中文、Emoji、换行、反斜杠、加号、单次 URL 解码、坏编码、二进制 Base64 拒绝、JSON 非字符串与空输入。
- [x] 运行 `pnpm exec vitest run tests/main/stringToolsCodecs.test.ts`，确认通过后再交付。

### Task 2: 处理流模型与宿主存储

**Files:**

- Create: `internal-plugins/string-tools/public/flowModel.mjs`
- Create: `internal-plugins/string-tools/public/flowStorage.mjs`
- Create: `tests/main/stringToolsFlows.test.ts`

- [x] 定义工具默认选项、步骤工厂、三项默认预设和配置格式版本；保存稳定身份、顺序及完整选项。不同步骤的选项深拷贝。
- [x] 校验数据结构、工具与选项类型；读取损坏/未知配置时保留原记录并显示错误，不以默认值覆盖。
- [x] 创建带初始化标记的配置文档，通过 `window.ztools.db.get/put` 读写；空列表不重新初始化。保存失败不推进已保存状态。
- [x] 用稳定 feature code（以 `string-flow-` 开头，后接预设身份）注册 `字符串流 {名称}`，同时提供名称搜索词；改名更新，删除撤销；只管理本模块拥有的 features。
- [x] 预设是数据事实来源，指令是可重建投影；预设保存成功但指令注册失败时区分报告并提供重试，不能谎报指令已就绪。下次进入重新同步，已删除指令残留点击时报告不存在，不误运行默认工具。
- [x] 测试默认项、删空重载、复制独立性、完整选项恢复、损坏数据拒绝、宿主写失败、动态指令投影和失败重试。

### Task 3: 接入统一工作台

**Files:**

- Modify: `internal-plugins/string-tools/public/index.html`
- Modify: `internal-plugins/string-tools/public/style.css`
- Modify: `internal-plugins/string-tools/public/app.mjs`
- Modify: `internal-plugins/string-tools/public/plugin.json`

- [x] 从已确认的静态原型迁移紧凑界面，删除原型标记、合成原文、演示控件、主题切换等非产品流程。
- [x] 工具类型统一为原有六类加 URL、Base64、JSON 字符串三类，编解码通过方向选项选择；URL 解码和编码都可独立搜索直达。
- [x] 常用栏、步骤选中/增删/排序、选项面板、未保存拦截、命名、保存、另存、管理和复制后编辑全部接入模型与存储。
- [x] 处理流复制得到新身份和独立选项，建议名为“原名 副本”，冲突自动编号；载入未保存工作配置，主动保存后生成常用项和指令。
- [x] 新预览取消旧异步工作；中间结果只在会话中保留；失败停止、清空最终结果并禁用复制，警告贯穿后续步骤。
- [x] 保留已有上下文传入原文与普通重入草稿语义；动态指令按 code 精确载入对应流，预览后等待用户复制。
- [x] 保留 Ctrl/Cmd+Enter；使用真实插件剪贴板 API，不依赖浏览器权限或读取输入日志。
- [x] 主界面适配 800×600；560×440 无整页横向溢出，文本区仍可编辑；跟随系统明暗主题。

### Task 4: 重设计图标与更新文档

**Files:**

- Modify: `internal-plugins/string-tools/public/logo.svg`
- Modify: `internal-plugins/string-tools/README.md`
- Modify: `docs/string-tools-favorites-design.md`
- Modify: `CONTEXT.md`

- [x] SVG 使用文字形态与转换方向，色调沿用蓝灰工具界面；不依赖字体、外链或位图。
- [x] 检查 24、32、64、128 像素尺寸的辨识度，输出可评审预览到测试结果目录。
- [x] 更新产品设计中“首版不注册用户指令”的旧限制，记录新增编解码、复制处理流和手动复制结果规则。
- [x] README 区分实际实现和运行验证范围，写明 JSON 外层引号、UTF-8 Base64、URL 组件编码及加号语义。

### Task 5: 源码验证与交付

**Files:**

- Modify: `tests/e2e/string-tools.spec.ts`
- Modify: `tests/main/stringTools.test.ts`（仅更新已过期的界面接入断言）

- [x] 转换/模型测试通过；对所有新增脚本运行 `node --check`，检查格式与差异。
- [x] 更新旧 E2E 的工具选择与选项定位，保留原 SQL、长 ID、正则超时、排序、上下文匹配和小窗口覆盖。
- [x] 增加编解码、跨步骤顺序、重复点击、保存/复制/编辑、动态指令搜索和重启恢复的隔离 Electron E2E。
- [x] 运行 `pnpm test:e2e tests/e2e/string-tools.spec.ts`：源码构建和隔离实例，不执行打包、不读写真实数据目录。
- [x] 等待正文稳定特征后捕获插件 WebContentsView 的当前区域，截图输出到 `test-results/playwright`；核对布局和图标。
- [x] 独立核对需求符合性，再检查错误、竞态、数据一致性和注释质量；修复后重跑对应验证。
- [x] 最终报告实际测试结果、工作树路径和未验证边界，不把原型运行当作宿主接入成功。

## 本轮验证记录

- 七个专项测试文件：174 项通过。
- 主进程与渲染进程类型检查：均通过。
- `pnpm --config.verifyDepsBeforeRun=false test:e2e tests/e2e/string-tools.spec.ts`：源码构建后 3 项通过、1 项跳过。
- 最后补充缓存退出、重入取消、主题和截图稳定性断言后，复用已构建主程序，以同一源码项目和隔离配置运行 `pnpm --config.verifyDepsBeforeRun=false exec playwright test --config=playwright.e2e.config.ts tests/e2e/string-tools.spec.ts`：3 项通过、1 项跳过（4.1 分钟）。
- 跳过项：当前桌面会话 Electron 真实系统剪贴板写入回读不可用。未以模拟数据宣称实际剪贴板验证通过。
- 脚本语法、代码格式和 Git 差异空白检查通过；SVG 已查看 24/32/64/128 像素渲染。
- 已完成独立规格审查与后续代码质量审查，发现的配置保护、指令回读和退出任务取消问题已修复并补验。
- 未打包、未安装、未提交或发布。实现保留在本任务的独立工作树。
