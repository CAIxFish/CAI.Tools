# dsh-pet 动画来源

这些 WebM 原件来自 [PC2005-cloud/dsh-pet](https://github.com/PC2005-cloud/dsh-pet)，固定版本 `8ad3d957f83052d332f0d0f09e90993e9756d2ec`，Copyright (c) 2026 PC2005-cloud，采用 [MIT 许可](LICENSE)。CAI.Tools 保留原作者署名与完整许可；随应用分发的许可副本位于 `resources/licenses/dsh-pet.txt`。

`provenance.json` 保存每份本地文件对应的原始文件名、固定下载链接、字节大小和 SHA256。在仓库根目录运行 `node scripts/import-dsh-pet-assets.mjs` 可以重新导入同一固定版本；脚本不会执行上游代码或安装上游运行时。

当前接入复用上游原始视频，使用 CAI.Tools 自己的透明浮窗、输入门控、自然事件和 AI 提供方。没有引入 DSH/Cordis 服务或读取 DSH 配置、凭据、聊天记忆。视频按原始 640×360 完整画幅等比例呈现，保留沙漏、睡眠文字等装饰，并按当前 alpha 生成鼠标命中掩码。接近透明的 alpha 量化噪声使用与命中一致的阈值清零，避免出现矩形底色。
