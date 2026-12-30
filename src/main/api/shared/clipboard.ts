import { ipcMain } from 'electron'
import { WindowManager } from '../../core/native'
import clipboardManager, { type ClipboardWriteContentData } from '../../managers/clipboardManager'
import windowManager from '../../managers/windowManager'

/**
 * 剪贴板历史管理API - 主程序和插件共享
 */
export class ClipboardAPI {
  public init(): void {
    this.setupIPC()
  }

  /**
   * 注册剪贴板历史、内容写入和配置管理相关的 IPC 处理器。
   *
   * @returns 无返回值
   */
  private setupIPC(): void {
    // 获取剪贴板历史
    ipcMain.handle(
      'clipboard:get-history',
      async (_event, page: number, pageSize: number, filter?: string) => {
        try {
          return await clipboardManager.getHistory(page, pageSize, filter)
        } catch (error) {
          console.error('[Clipboard] 获取剪贴板历史失败:', error)
          return { items: [], total: 0, page, pageSize }
        }
      }
    )

    // 搜索剪贴板
    ipcMain.handle('clipboard:search', async (_event, keyword: string) => {
      try {
        return await clipboardManager.search(keyword)
      } catch (error) {
        console.error('[Clipboard] 搜索剪贴板失败:', error)
        return []
      }
    })

    // 删除剪贴板记录
    ipcMain.handle('clipboard:delete', async (_event, id: string) => {
      try {
        const result = await clipboardManager.deleteItem(id)
        return { success: result }
      } catch (error) {
        console.error('[Clipboard] 删除剪贴板记录失败:', error)
        return { success: false }
      }
    })

    // 清空剪贴板历史
    ipcMain.handle('clipboard:clear', async (_event, type?: string) => {
      try {
        const count = await clipboardManager.clear(type as any)
        return { success: true, count }
      } catch (error) {
        console.error('[Clipboard] 清空剪贴板历史失败:', error)
        return { success: false, count: 0 }
      }
    })

    // 获取剪贴板状态
    ipcMain.handle('clipboard:get-status', async () => {
      try {
        return await clipboardManager.getStatus()
      } catch (error) {
        console.error('[Clipboard] 获取剪贴板状态失败:', error)
        return {
          isRunning: false,
          itemCount: 0,
          imageCount: 0,
          imageStorageSize: 0
        }
      }
    })

    // 写回剪贴板
    ipcMain.handle(
      'clipboard:write',
      /**
       * 兼容旧剪贴板写回接口，仅在内容写入成功后隐藏窗口、恢复目标并尝试粘贴。
       * @param _event 剪贴板调用的 IPC 事件。
       * @param id 待写回的历史记录 ID。
       * @param shouldPaste 是否请求发送粘贴按键。
       * @returns 剪贴板写回的结果。
       */
      async (_event, id: string, shouldPaste: boolean = true) => {
        try {
          const result = await clipboardManager.writeToClipboard(id)
          if (result && shouldPaste) {
            // 写回失败时保留窗口，避免将剪贴板旧内容粘到前台应用。
            windowManager.hideWindow()
            const previousActiveWindow = windowManager.getPreviousActiveWindow()
            if (previousActiveWindow) {
              clipboardManager.activateApp(previousActiveWindow)
              // 留出短暂窗口切换缓冲，提高跨应用模拟粘贴成功率。
              await new Promise((resolve) => setTimeout(resolve, 25))
            }
            WindowManager.simulatePaste()
          }
          return { success: result }
        } catch (error) {
          console.error('[Clipboard] 写回剪贴板失败:', error)
          return { success: false }
        }
      }
    )

    // 直接写入内容并粘贴
    ipcMain.handle(
      'clipboard:write-content',
      /**
       * 直接写入指定内容到系统剪贴板，并在写入成功且请求自动粘贴时切换回原窗口粘贴。
       * @param _event 剪贴板调用的 IPC 事件。
       * @param data 待写入的文本、图片或文件数据。
       * @param shouldPaste 是否在写入后自动粘贴。
       * @returns 写入操作结果。
       */
      async (_event, data: ClipboardWriteContentData, shouldPaste: boolean = true) => {
        try {
          // 先完成剪贴板写入，避免写入失败时宿主窗口被无故隐藏。
          const result = clipboardManager.writeContent(data)
          if (result && shouldPaste) {
            windowManager.hideWindow()
            const previousActiveWindow = windowManager.getPreviousActiveWindow()
            if (previousActiveWindow) {
              clipboardManager.activateApp(previousActiveWindow)
              await new Promise((resolve) => setTimeout(resolve, 25))
            }
            WindowManager.simulatePaste()
          }
          return { success: result }
        } catch (error) {
          console.error('[Clipboard] 写入剪贴板内容失败:', error)
          return { success: false }
        }
      }
    )

    // 更新剪贴板配置
    ipcMain.handle('clipboard:update-config', (_event, config: any) => {
      try {
        clipboardManager.updateConfig(config)
        return { success: true }
      } catch (error) {
        console.error('[Clipboard] 更新剪贴板配置失败:', error)
        return { success: false }
      }
    })
  }
}

export default new ClipboardAPI()
