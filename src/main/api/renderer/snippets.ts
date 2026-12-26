import { ipcMain } from 'electron'
import snippetManager from '../../core/snippets/snippetManager'
import windowManager from '../../managers/windowManager'

/**
 * 主搜索框消费的快捷短语与提示词 IPC 模块。
 */
class SnippetsRendererAPI {
  /**
   * 注册主搜索框检索、执行以及跳转设置页填参的 IPC 通道。
   * @returns 无返回值。
   */
  public init(): void {
    ipcMain.handle(
      'snippets:search',
      /**
       * 在主搜索框实时检索匹配的快捷短语与提示词。
       * @param _event IPC 调用事件。
       * @param query 搜索关键词。
       * @param limit 最多返回条数。
       * @returns 匹配的短语条目列表。
       */
      (_event, query: string, limit?: number) => {
        if (typeof query !== 'string' || !query.trim()) return []
        const safeLimit = typeof limit === 'number' && limit > 0 ? Math.min(limit, 20) : 6
        return snippetManager.search(query, safeLimit)
      }
    )

    ipcMain.handle(
      'snippets:execute',
      /**
       * 在主搜索框直接复制或粘贴无填空短语。
       * @param _event IPC 调用事件。
       * @param id 短语 ID。
       * @param variableValues 变量映射表。
       * @param mode 执行模式（`'copy'` 或 `'paste'`）。
       * @returns 执行结果。
       */
      (
        _event,
        id: string,
        variableValues: Record<string, string> = {},
        mode: 'copy' | 'paste' = 'paste'
      ) => {
        return snippetManager.executeSnippet(id, variableValues, mode, {
          hideMainWindow: mode === 'paste'
        })
      }
    )

    ipcMain.handle(
      'snippets:open-in-settings',
      /**
       * 打开内置设置页的「快捷短语」工作区并自动选中指定条目（常用于含填空的提示词/命令）。
       * @param _event IPC 调用事件。
       * @param snippetId 可选短语 ID。
       * @returns 打开结果。
       */
      async (_event, snippetId?: string) => {
        await windowManager.showSettings('Snippets', snippetId)
        return { success: true }
      }
    )
  }
}

export default new SnippetsRendererAPI()
