# 剪贴板历史实现计划

> 按子代理开发流程分别实现宿主和界面，由主代理复核并运行源码 Electron 验收。

**目标**：通过 CAI.Tools 主搜索进入单栏剪贴板历史，快速取用文本、图片和文件。

**架构**：静态内置插件负责界面。主进程复用 ClipboardManager 和本地历史存储。插件通过单独的 IPC 契约访问，只允许指定内置插件入口调用。

**边界**：覆盖已评审的历史、收藏、图片预览、快速粘贴、按需多选、暂停和清理。中转站已取消，独立悬浮窗与原生拖拽留在后续阶段。

## 宿主契约

主进程通道 `clipboard-history:invoke`，参数为操作名和一个可选对象。页面调用 `window.clipboardHistory.invoke(operation, payload)`。参数校验失败或操作失败时返回 `{ success: false, reason }`，reason 为可直接显示的中文短句。所有操作成功时返回 `{ success: true, ... }`。

| 操作           | 参数                                                                                                 | 成功返回                                                     |
| -------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| list           | { view: 'history' or 'favorites', type: 'all' or 'text' or 'image' or 'file', query, offset, limit } | { items, total }                                             |
| preview        | { id }                                                                                               | { dataUrl }（图片）                                          |
| use            | { ids: string[], paste: boolean }                                                                    | { pasted: boolean }（是否发送粘贴动作）                      |
| favorite       | { ids: string[], favorite: boolean }                                                                 | 无附加字段                                                   |
| delete         | { ids: string[] }                                                                                    | { count }                                                    |
| clear          | {}                                                                                                   | { count }（只清理非收藏）                                    |
| settings       | {}                                                                                                   | { paused, retentionDays }（普通历史固定 7 天）               |
| imageUsage     | {}                                                                                                   | { historyBytes, favoriteBytes, historyLimitBytes, complete } |
| updateSettings | { paused?: boolean }                                                                                 | { paused, retentionDays }                                    |

列表条目含 id、type、timestamp、favorite、available，以及已有 preview、content（文本原文）、appName、files（name、path、isDirectory、exists）和 resolution（图片）。图片数据按需读取，列表不返回磁盘图片绝对路径。输入和输出沿用现有历史格式与存储路由。

普通历史自复制起满 7×24 小时失效。列表与取用都校验期限，收藏不受此规则影响。旧的可编辑保留天数不覆盖此规则。

普通历史和收藏图片按记录归属分别统计，共用原图片文件。普通历史图片超过 500 MiB 后按从旧到新清理，目标为 400 MiB。收藏用量单独显示，收藏图片保留至用户主动管理。取消收藏时整批转回普通历史后重新校验普通图片配额。设置显示的是记录引用的图片用量。

## 分工

- [x] 宿主：范围为剪贴板 manager、共享 IPC 及剪贴板单测。旧记录无收藏字段时按未收藏处理。收藏受保留天数、条数和图片清理保护。暂停只停止历史收集，不影响当前剪贴板供搜索或插件使用。写回失败保留历史，复制不切换窗口，只有写入成功并恢复有效目标后发送粘贴。多项合并按传入顺序，文本用换行，文件路径完整校验。拒绝非指定插件入口的 IPC 调用。
- [x] 界面：范围为内置插件 public 下的 HTML、CSS、JS。两行顶部、单栏列表、前五项 Alt+1 至 Alt+5、单击展开和双击粘贴、方向键和 Enter、图片缩略图及大图、收藏、按需多选和合并预览、空状态、错误、设置与清理。复用原型布局与 CAI 主题，不带演示数据。
- [x] 集成：主代理负责内置插件注册、manifest、预加载桥、包装配置与集成测试。用合成数据走入口，验证快捷动作、错误、收藏与清理。运行类型检查、针对性单测及源码 Electron E2E，截取实际插件视图。
