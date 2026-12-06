# CAI 版本发布

- `master`：正式版本，使用 `x.y.z`，发布为 GitHub 正式 Release 并更新 Latest。
- `preview`：预览版本，使用 `x.y.z-preview.N`，发布为 GitHub Pre-release，不更新 Latest。
- 功能分支先合入 `preview` 验收，再将确认的改动合入 `master`；正式发布前移除版本号的预览后缀。

在 Actions 手动运行 Windows Build，选择对应分支，填写与该分支 package.json 一致的版本号。推送本身不触发发布；其他分支不能运行发布构建。发布流程不会自动修改版本号。

正式版携带 `latest.yml`，预览版携带 `preview.yml`。旧的 `local.N` 制品仍可离线核验，但新发布流程不再接受此版本格式。预览构建要求仓库为私有状态，通过登录 GitHub 后手动下载安装包分发。旧版固定匿名访问 `local` 通道，无法自动发现私有仓库的预览发布，首次切换需要手动下载安装。

两个分支初建时可以指向相同提交；创建分支不会将现有版本自动变成正式版，也不会发布安装包。

新构建的制品使用 `cai-tools-<version>-win-x64-setup.exe` 和 `cai-tools-<version>-win-x64.zip` 命名。应用标识仍为 `tools.cai.local`，Windows 可执行文件仍为 `CAI.Tools.exe`，方便覆盖升级现有 CAI 安装。CAI 插件包可从应用内导入，Windows 安装与卸载保留其他软件的 `.zpx` 默认关联与自启动设置。
