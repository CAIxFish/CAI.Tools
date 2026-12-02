const { ipcRenderer } = require('electron')

window.passwordVault = Object.freeze({
  /**
   * 调用宿主的密码箱安全操作。所有加解密与 Windows 认证均在主进程完成。
   * @param {string} operation 操作名称。
   * @param {object} payload 操作参数。
   * @returns {Promise<object>} 操作结果。
   */
  invoke(operation, payload = {}) {
    return ipcRenderer.invoke('password-vault:invoke', operation, payload)
  },

  /**
   * 监听宿主广播的密码箱锁定事件，立即清空前端内存状态。
   * @param {() => void} listener 锁定回调。
   * @returns {() => void} 取消监听的函数。
   */
  onLocked(listener) {
    if (typeof listener !== 'function') {
      return () => {}
    }
    const handler = () => listener()
    ipcRenderer.on('password-vault:locked', handler)
    return () => {
      ipcRenderer.removeListener('password-vault:locked', handler)
    }
  }
})
