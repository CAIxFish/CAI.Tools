const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('boardBridge', {
  /**
   * 只接收一次当前会话的摘要。
   * @param callback 创建悬浮列表的函数。
   * @returns 无返回值。
   */
  init(callback) {
    ipcRenderer.once('board:init', (_event, values) => {
      // 内容列表构建完成后才能通知宿主收起剪贴板主体。
      callback(values)
      ipcRenderer.send('board:ready')
    })
  },
  /**
   * 向当前窗口的专属通道发送索引。
   * @param index 条目下标或退出命令。
   * @returns 宿主发送结果。
   */
  send(index) {
    return ipcRenderer.invoke('board:pick', index)
  }
})
