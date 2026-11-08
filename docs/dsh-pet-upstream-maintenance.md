# DSH-Pet 本地维护与手动更新

CAI.Tools 维护随仓库提交的 DSH-Pet 源码、素材和本地补丁。开发、CI 和运行只用这份基线，日常构建和启动不查询上游版本。上游变更由维护者主动取回、审查并按需合入，随 CAI.Tools 版本交付。

固定来源为 PC2005-cloud/dsh-pet 的 `86d9a9341c874c8155e7b90687374783fb37f910`（0.4.0）。`vendor/dsh-pet.lock.json` 记录当前 555 个快照文件及原仓库路径，仓库根 README 作为 supplemental 来源单列。vendor 保留已提交的项目格式化结果；每项 `originalBytes`、`originalSha256` 保留原始来源证据，`bytes`、`sha256` 校验当前快照。`source.snapshotTransformation` 记录 Prettier 版本、配置与原始证据提交，CAI 管理元数据位于 `patches/dsh-pet/`。vendor 内上游自带的 provenance 仍描述原始来源，不用本地摘要冒充原始摘要。

`pnpm build:pet` 先核验完整快照、来源记录和锁定补丁，再在干净目录执行标准 unified diff 检查、重放与最终摘要检查，完整构建 staging 后才替换 `resources/dsh-pet`。构建失败时保留旧资源。CAI 主进程创建和重建桌宠窗口，构建产物排除上游独立 Electron 入口，并拒绝残留的 Electron 下载器依赖。普通 Node 依赖由 CAI 锁文件管理，离线重建要求这些依赖已就绪。

顺序补丁及格式化基线重制证据见 `patches/dsh-pet/PATCHES.md`。vendor、锁和补丁目录均排除自动格式化。

重制流程：先按原始锁核验上游字节及原补丁终态；逐阶段使用记录的格式化器/配置转换，重制各阶段之间的补丁，再校验完整新补丁链和最终摘要。不得仅重算快照摘要后跳过补丁效果核验。候选研究对原始上游使用 `originalSha256` 和 `originalBytes` 比较，候选新 revision 不继承旧快照的转换声明。

有需要时，将指定上游提交对应的包目录准备到本地，手动执行候选审查。第一条命令只生成报告，第二条额外留存待审文件。

```powershell
node scripts/update-dsh-pet.mjs --source <本地上游包目录> --revision <完整40位SHA>
node scripts/update-dsh-pet.mjs --source <本地上游包目录> --revision <完整40位SHA> --import
```

导入只暂存到 `patches/dsh-pet/candidates/`，不会激活或执行候选。报告明确 SHA 为调用者声明，字节比较本身不证明官方 Git 来源。升级时另行核对官方 SHA、全部差异/许可/依赖，更新原始来源锁，逐补丁检查并停止于冲突，运行完整构建、契约测试和源码 Electron E2E 后才评估 preview 交付。candidate 必须同时由 Git 和应用打包配置排除。

配置快照返回裸 SHA256 revision，HTTP 响应 ETag 加引号。新旧设置页面都在保存时提交读取时的 If-Match；412 保留旧草稿与版本，用户明确重新读取后再编辑。无 If-Match 的旧脚本继续兼容，仅保证串行写入，不宣称防止陈旧覆盖。原子写失败保留旧文件；未知 pet 字段只从同 ID 旧实例保留，不允许请求借透传新增任意字段。

当前验证必须以本次命令结果为准，不把历史报告视为本次通过。源码/夹具不代表真实新上游版本、安装产物、模型/音频硬件或跨平台表现已验证。
