# master 与 preview 发布分支实施计划

> **For agentic workers:** 按下列独立步骤执行并核验；本次由主 agent 直接完成。

**Goal:** master 发布正式版，preview 发布预览版。

**Architecture:** 以当前已提交的 CAI logo 版本创建两个分支，保留工作区未提交改动。手动发布流程按分支校验版本并派生发布属性及元数据通道。

**Tech Stack:** Git、GitHub Actions、Node.js、Vitest。

- [x] 添加 scripts/release-policy.mjs 及 tests/scripts/releasePolicy.test.ts，覆盖分支、版本和 Latest 属性。
- [x] 调整 .github/workflows/build.yml，使用派生属性构建、上传元数据和发布。
- [x] 扩展 scripts/verify-windows-update.mjs 并验证正式、预览及历史 local 制品。
- [x] 添加 docs/releasing.md，运行定向 Vitest 与 YAML 校验。
- [x] 创建并推送 master、preview，设置 master 为默认分支，回读远端状态。保留旧分支，不发布安装包。

验证结果：19 项定向 Vitest 通过，workflow YAML 解析通过；远端 master、preview 均为 f1d770bd，GitHub 默认分支为 master，仓库 private=true。发布配置保留在工作区，未提交或发布安装包。
