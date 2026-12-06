# CAI.Tools 原生模块源码追溯

## 当前二进制

以下三个文件由上游 ZTools 主仓库的同一提交引入，CAI.Tools 当前仍使用这三个 Git blob。该提交的变更说明涉及 macOS 原生截图、截图翻译和原生日志。 [ZTools 二进制更新提交](https://github.com/ZToolsCenter/ZTools/commit/0c54d1aba5ba6ccb5efd889741504b49573da540)

| 文件                                      | Git blob                                   | 工作区文件 SHA-256                                                 |
| ----------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------ |
| `resources/lib/win/ztools_native.node`    | `793b84ce02384556ca70f83aa91c1049a4ac0694` | `758894ccf5f0c02c554b19d23ab814d690b804a9ae75dbb67ce7b419b5de80da` |
| `resources/lib/mac/ztools_native.node`    | `866419cfc69952173255ad235665d33dc6dcef54` | `52421ad8101534f3cf98508a4ecba65c6d34d4304bc4e39e556ad6e7ab6f144c` |
| `resources/lib/mac/libZToolsNative.dylib` | `873c05abbfb8cdb77cfd2dea8f60098bf8bc6e13` | `3d1fcc2bcda5594384fc236f4db1e8b031a08984eaf607eea6dcd2adb34dc510` |

宿主适配层位于 `src/main/core/native/index.ts`，按操作系统加载各自的 Node-API 模块。macOS 的 Swift 动态库与绑定文件配套部署。

当前 CAI 的 `preview` 已将候选源码纳入 `native/ztools-native-api`。原生工作流从同一仓库检出源码并单独上传制品，应用发布仍打包上表三个固定文件。普通构建由本仓库提供原生二进制，原生变更的发布验收仍需完成源码和新制品的验证。[导入记录](../native/ztools-native-api/PROVENANCE.md) · [原生构建工作流](../.github/workflows/native-build.yml) · [宿主加载入口](../src/main/core/native/index.ts)

## 候选源码与待补证据

原生仓库的提交 `8b221e72c4b5462ba2c9b490370cc10df72108cc` 于 2026 年 10 月 2 日 21:33（UTC+8）合入截图翻译和 Provider 桥接。同日 23:58，ZTools 主仓库更新了三个二进制。功能变更和时间吻合，二进制提交中未记录原生源码 SHA 或制品摘要，源码对应关系仍待确认。 [原生仓库候选提交](https://github.com/ZToolsCenter/ZTools-native-api/commit/8b221e72c4b5462ba2c9b490370cc10df72108cc)

README 和 `package.json` 均声明 MIT。候选提交的文件树未见许可证或 NOTICE，已获取的仓库历史也未出现根目录的 `LICENSE`、`LICENSE.md`、`LICENSE.txt` 或 `COPYING`。引入源码前需核对所选提交的版权归属、完整许可文本和第三方素材说明，并用原始构建记录或制品摘要确认源码映射。 [候选源码清单](https://github.com/ZToolsCenter/ZTools-native-api/blob/8b221e72c4b5462ba2c9b490370cc10df72108cc/package.json)

## 构建和接入验收

1. 将核实后的源码和授权材料固定在 CAI 可维护的位置，记录完整 SHA、依赖锁和构建工具版本。
2. 在隔离环境用 Node 22 和 `npm ci --ignore-scripts` 安装原生构建依赖，再执行 `npm run build`。Windows 使用 MSVC 编译 x64 绑定。macOS 使用 Xcode 工具链生成 C++ 绑定及 Swift 动态库，并检查 x64 和 arm64 切片。 [上游构建脚本](https://github.com/ZToolsCenter/ZTools-native-api/blob/8b221e72c4b5462ba2c9b490370cc10df72108cc/scripts/build.js) [上游双平台工作流](https://github.com/ZToolsCenter/ZTools-native-api/blob/8b221e72c4b5462ba2c9b490370cc10df72108cc/.github/workflows/build.yml)
3. 对照宿主当前调用验证新制品的导出和行为。Windows 核验快捷方式与 UWP、剪贴板、键鼠、截图和取色。macOS 核验动态库相邻加载、系统权限、截图和 Provider 回调。通过后再把新制品接入原有资源路径。

本次在隔离目录检出候选提交，按锁文件安装了编译依赖。使用 Node 22.19.0 和 Python 3.12.10 成功生成图标头文件。随后 `node-gyp` 检测到本机的 Visual Studio 实例，但未识别到注册的 C++ 工具集，编译停在配置阶段。Windows 新制品和 macOS 双架构构建均待验证。
