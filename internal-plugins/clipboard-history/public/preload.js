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
  },
  /**
   * 订阅宿主剪贴板历史变化事件，供固定展示的界面自动刷新。
   * @param {Function} callback 历史变化时触发的回调。
   * @returns {Function} 取消订阅函数。
   */
  onChanged(callback) {
    if (typeof callback !== 'function') return () => {}
    const listener = () => callback()
    ipcRenderer.on('clipboard-history:changed', listener)
    return () => {
      ipcRenderer.removeListener('clipboard-history:changed', listener)
    }
  }
})
