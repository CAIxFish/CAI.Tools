const { ipcRenderer } = require('electron')

window.keyVault = Object.freeze({
  /**
   * 调用主进程离线密钥保险箱安全操作。所有加解密与文件读写均在主进程完成。
   * @param {string} operation 操作名称。
   * @param {object} payload 操作参数。
   * @returns {Promise<object>} 主进程响应结果。
   */
  invoke(operation, payload = {}) {
    return ipcRenderer.invoke('key-vault:invoke', operation, payload)
  },

  /**
   * 监听宿主广播的保险箱锁定事件，收到后立即清除界面中展示的明文分片与状态。
   * @param {() => void} listener 锁定回调。
   * @returns {() => void} 取消监听的函数。
   */
  onLocked(listener) {
    if (typeof listener !== 'function') {
      return () => {}
    }
    /**
     * 转发主进程锁定通知。
     * @returns {void} 无返回值。
     */
    const handler = () => listener()
    ipcRenderer.on('key-vault:locked', handler)
    return () => {
      ipcRenderer.removeListener('key-vault:locked', handler)
    }
  }
})
