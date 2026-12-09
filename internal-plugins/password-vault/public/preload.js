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
  },

  /**
   * 监听视图离开前台的通知，以撤销在途的粘贴识别与候选选择。
   * @param {() => void} listener 视图隐藏回调。
   * @returns {() => void} 取消监听的函数。
   */
  onPasteHidden(listener) {
    if (typeof listener !== 'function') return () => {}
    /**
     * 将主进程通知转换为无参数的页面事件。
     * @returns {void} 无返回值。
     */
    const handler = () => listener()
    ipcRenderer.on('password-vault:paste-hidden', handler)
    return () => ipcRenderer.removeListener('password-vault:paste-hidden', handler)
  },

  /**
   * 监听宿主窗口恢复显示后的通知。
   * @param {() => void} listener 视图恢复回调。
   * @returns {() => void} 取消监听的函数。
   */
  onViewShown(listener) {
    // 只将宿主的事件信号传给页面，避免暴露 IPC 事件对象。
    const handler = () => listener()
    ipcRenderer.on('password-vault:shown', handler)
    return () => ipcRenderer.removeListener('password-vault:shown', handler)
  }
})
