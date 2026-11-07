const { ipcRenderer } = require('electron')

window.clipboardHistory = Object.freeze({
  /**
   * 调用宿主的剪贴板历史操作。发送者权限由主进程校验。
   * @param {string} operation 操作名称。
   * @param {object} payload 操作参数。
   * @returns {Promise<object>} 操作结果。
   */
  invoke(operation, payload = {}) {
    return ipcRenderer.invoke('clipboard-history:invoke', operation, payload)
  }
})
