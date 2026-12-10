/**
 * 装配密码箱内的离线文件加密 / 解密对话框。
 * @param {(operation: string, payload?: object) => Promise<object>} invoke 密码箱 IPC 调用。
 * @param {() => boolean} isUnlocked 当前是否为已解锁会话。
 * @returns {() => void} 清除文件授权和密码输入的回调。
 */
export function setupFileEncryption(invoke, isUnlocked) {
  const dialog = document.getElementById('file-encryption-dialog')
  const form = document.getElementById('file-encryption-form')
  const open = document.getElementById('file-encryption-btn')
  const choose = document.getElementById('file-encryption-choose')
  const name = document.getElementById('file-encryption-name')
  const mode = document.getElementById('file-encryption-mode')
  const password = document.getElementById('file-encryption-password')
  const confirmField = document.getElementById('file-encryption-confirm-field')
  const confirm = document.getElementById('file-encryption-confirm')
  const submit = document.getElementById('file-encryption-submit')
  const message = document.getElementById('file-encryption-message')
  let revision = 0
  let busy = false
  let selected = false

  /**
   * 更新表单状态和当前任务提示。
   * @param {string} text 当前状态。
   * @param {boolean} failed 是否需要提示失败。
   * @returns {void} 无返回值。
   */
  function setMessage(text, failed = false) {
    message.textContent = text
    message.classList.toggle('form-error', failed)
  }

  /**
   * 同步当前模式下的字段可用性和按钮名称。
   * @returns {void} 无返回值。
   */
  function render() {
    const encrypt = mode.value === 'encrypt'
    mode.disabled = busy
    choose.disabled = busy
    password.disabled = busy
    confirm.disabled = busy || !encrypt
    confirm.required = encrypt
    confirmField.hidden = !encrypt
    password.autocomplete = encrypt ? 'new-password' : 'current-password'
    submit.disabled = busy || !selected
    submit.textContent = encrypt ? '加密并保存' : '解密并保存'
  }

  /**
   * 撤销会话中的文件选择、密码输入及异步操作。
   * @returns {void} 无返回值。
   */
  function reset() {
    revision++
    if (selected || busy) void invoke('cancelFileEncryption').catch(() => {})
    busy = false
    selected = false
    name.textContent = '尚未选择文件'
    password.value = ''
    confirm.value = ''
    setMessage('')
    render()
  }

  /**
   * 通过系统文件选择器请求一次输入文件授权。
   * @returns {Promise<void>} 选择结束后的 Promise。
   */
  async function chooseFile() {
    if (busy || !isUnlocked()) return
    const request = ++revision
    busy = true
    selected = false
    name.textContent = '尚未选择文件'
    setMessage('')
    render()
    try {
      const result = await invoke('selectEncryptionFile', { mode: mode.value })
      if (request !== revision || !dialog.open) return
      if (!result.success) setMessage(result.reason || '无法选择文件。', true)
      else if (!result.cancelled) {
        selected = true
        name.textContent = result.name
      }
    } catch {
      if (request === revision) setMessage('无法选择文件。', true)
    } finally {
      if (request === revision) {
        busy = false
        render()
        if (selected) password.focus()
      }
    }
  }

  /**
   * 提交文件操作并等待保存对话框和主进程处理。
   * @param {SubmitEvent} event 对话框提交事件。
   * @returns {Promise<void>} 操作结束后的 Promise。
   */
  async function run(event) {
    event.preventDefault()
    if (busy || !selected || !isUnlocked()) return
    const encrypt = mode.value === 'encrypt'
    if (encrypt && (Array.from(password.value).length < 12 || password.value !== confirm.value)) {
      setMessage(
        Array.from(password.value).length < 12
          ? '请设置至少 12 个字符的文件密码。'
          : '两次输入的文件密码不一致。',
        true
      )
      return
    }
    const request = ++revision
    busy = true
    setMessage(encrypt ? '正在处理加密…' : '正在验证并解密…')
    render()
    try {
      // 交给主进程处理后及时清空页面字段，减少敏感信息停留时间。
      const resultPromise = invoke('runFileEncryption', {
        password: password.value,
        confirmation: confirm.value
      })
      password.value = ''
      confirm.value = ''
      const result = await resultPromise
      if (request !== revision || !dialog.open) return
      if (!result.success) setMessage(result.reason || '文件处理失败。', true)
      else if (result.cancelled) setMessage('已取消保存。')
      else setMessage(encrypt ? `已保存加密副本 ${result.name}` : `已保存解密文件 ${result.name}`)
    } catch {
      if (request === revision) setMessage('文件处理失败。', true)
    } finally {
      if (request === revision) {
        busy = false
        render()
        password.focus()
      }
    }
  }

  open.addEventListener(
    'click',
    /**
     * 从已解锁的密码箱工作台打开文件加密功能。
     * @returns {void} 无返回值。
     */
    () => {
      if (!isUnlocked() || dialog.open) return
      mode.value = 'encrypt'
      reset()
      dialog.showModal()
    }
  )
  mode.addEventListener('change', reset)
  choose.addEventListener('click', chooseFile)
  form.addEventListener('submit', run)
  dialog.addEventListener(
    'close',
    /**
     * 仅清理由本轮关闭的编辑状态。
     * @returns {void} 无返回值。
     */
    () => {
      if (!dialog.open) reset()
    }
  )

  /**
   * 锁定或隐藏密码箱时清理敏感表单。
   * @returns {void} 无返回值。
   */
  return function clearFileEncryption() {
    reset()
    if (dialog.open) dialog.close()
  }
}
