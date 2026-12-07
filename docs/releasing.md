# CAI 版本发布

- `master`：正式版本，使用 `x.y.z`，发布为 GitHub 正式 Release 并更新 Latest。
- `preview`：预览版本，使用 `x.y.z-preview.N`，发布为 GitHub Pre-release，不更新 Latest。
- 功能分支先合入 `preview` 验收，再将确认的改动合入 `master`；正式发布前移除版本号的预览后缀。

在 Actions 手动运行 Windows Build，选择对应分支，填写与该分支 package.json 一致的版本号。推送本身不触发发布；其他分支不能运行发布构建。发布流程不会自动修改版本号。

正式版从公开 Release 的 `latest.yml` 检查更新，预览版使用 `preview.yml`。Windows 安装版默认在启动时和运行期间每 30 分钟检查一次，由用户确认下载和安装。便携 ZIP 手动替换。新发布使用正式或预览版本号，历史 `local.N` 制品仍可离线核验。

`3.2.0` 及旧私有发行版需要手动覆盖安装一次启用更新的完整安装包。正式版继续使用正式通道，有意选择预览版的用户可从对应预发布页下载安装。

两个分支初建时可以指向相同提交；创建分支不会将现有版本自动变成正式版，也不会发布安装包。

新构建的制品使用 `cai-tools-<version>-win-x64-setup.exe` 和 `cai-tools-<version>-win-x64.zip` 命名。应用标识仍为 `tools.cai.local`，Windows 可执行文件仍为 `CAI.Tools.exe`，方便覆盖升级现有 CAI 安装。CAI 插件包可从应用内导入，Windows 安装与卸载保留其他软件的 `.zpx` 默认关联与自启动设置。
