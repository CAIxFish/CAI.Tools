const AUTO_PASSWORD_OPTIONS = {
  length: 24,
  uppercase: true,
  lowercase: true,
  numbers: true,
  symbols: true,
  excludeAmbiguous: false
}

/**
 * 装配密码箱内的离线文件加密 / 解密对话框。
 * @param {(operation: string, payload?: object) => Promise<object>} invoke 密码箱 IPC 调用。
 * @param {() => boolean} isUnlocked 当前是否为已解锁会话。
 * @param {(item: object) => Promise<void> | void} [onItemCreated] 加密后自动新增密码项时的刷新回调。
 * @returns {() => void} 清除文件授权和密码输入的回调。
 */
export function setupFileEncryption(invoke, isUnlocked, onItemCreated) {
  const dialog = document.getElementById('file-encryption-dialog')
  const form = document.getElementById('file-encryption-form')
  const open = document.getElementById('file-encryption-btn')
  const choose = document.getElementById('file-encryption-choose')
  const name = document.getElementById('file-encryption-name')
  const mode = document.getElementById('file-encryption-mode')
  const passwordModeField = document.getElementById('file-encryption-password-mode')
  const manualRadio = document.getElementById('file-encryption-password-manual')
  const autoRadio = document.getElementById('file-encryption-password-auto')
  const regenerate = document.getElementById('file-encryption-regenerate')
  const password = document.getElementById('file-encryption-password')
  const passwordToggle = document.getElementById('file-encryption-password-toggle')
  const copyBtn = document.getElementById('file-encryption-copy')
  const passwordHint = document.getElementById('file-encryption-password-hint')
  const confirmField = document.getElementById('file-encryption-confirm-field')
  const confirm = document.getElementById('file-encryption-confirm')
  const saveItemField = document.getElementById('file-encryption-save-item-field')
  const saveItem = document.getElementById('file-encryption-save-item')
  const submit = document.getElementById('file-encryption-submit')
  const message = document.getElementById('file-encryption-message')
  let revision = 0
  let passwordRevision = 0
  let busy = false
  let generating = false
  let selected = false

  /**
   * 判断当前是否处于加密模式下的自动生成密码方式。
   * @returns {boolean} 处于自动生成密码模式时返回 true。
   */
  function isAutoPasswordMode() {
    return mode.value === 'encrypt' && autoRadio.checked
  }

  /**
   * 同步文件密码输入框的明文/密文显示状态与切换按钮语义。
   * @param {boolean} shown 是否以明文显示密码。
   * @returns {void} 无返回值。
   */
  function setPasswordShown(shown) {
    const action = shown ? '隐藏' : '显示'
    password.type = shown ? 'text' : 'password'
    passwordToggle.setAttribute('aria-pressed', String(shown))
    const label = passwordToggle.getAttribute('aria-label')
    if (label) passwordToggle.setAttribute('aria-label', label.replace(/^(显示|隐藏)/, action))
    passwordToggle.textContent = action
  }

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
   * 在用户修正输入或切换方式后清除既有错误提示与无效标记。
   * @returns {void} 无返回值。
   */
  function clearError() {
    if (message.classList.contains('form-error')) setMessage('')
    password.removeAttribute('aria-invalid')
    confirm.removeAttribute('aria-invalid')
  }

  /**
   * 同步当前模式下的字段可用性、提示文案与按钮状态。
   * @returns {void} 无返回值。
   */
  function render() {
    const encrypt = mode.value === 'encrypt'
    const auto = isAutoPasswordMode()
    mode.disabled = busy
    choose.disabled = busy
    passwordModeField.hidden = !encrypt
    manualRadio.disabled = busy || !encrypt
    autoRadio.disabled = busy || !encrypt
    regenerate.hidden = !auto
    regenerate.disabled = busy || generating
    copyBtn.hidden = !auto
    copyBtn.disabled = busy || generating || !password.value
    password.disabled = busy || generating
    password.readOnly = auto
    password.autocomplete = encrypt ? 'new-password' : 'current-password'
    passwordToggle.disabled = busy || generating
    confirm.disabled = busy || !encrypt || auto
    confirm.required = encrypt && !auto
    confirmField.hidden = !encrypt || auto
    saveItemField.hidden = !encrypt
    saveItem.disabled = busy || !encrypt

    // 根据加解密模式、密码生成方式和自动入库选项动态切换指引提示。
    if (!encrypt) {
      passwordHint.textContent = '请输入加密该文件时设置的独立文件密码。'
    } else if (auto && saveItem.checked) {
      passwordHint.textContent = '已自动生成高强度随机密码，加密成功后将自动保存到密码箱。'
    } else if (auto) {
      passwordHint.textContent =
        '已自动生成高强度随机密码；未勾选自动添加密码项，请先复制保存以免丢失。'
    } else {
      passwordHint.textContent = '至少 12 个字符；文件密码单独设置，换设备后也可以用它解密。'
    }

    submit.disabled = busy || generating || !selected || (auto && !password.value)
    submit.textContent = encrypt ? '加密并保存' : '解密并保存'
  }

  /**
   * 向主进程请求生成新的随机文件密码并填入当前表单。
   * @returns {Promise<void>} 密码生成处理完成后的 Promise。
   */
  async function generateFilePassword() {
    if (busy || !isUnlocked() || !isAutoPasswordMode()) return
    const request = ++passwordRevision
    generating = true
    clearError()
    render()
    try {
      const result = await invoke('generatePassword', AUTO_PASSWORD_OPTIONS)
      // 若期间切换了密码方式、重置或关闭对话框，丢弃过期响应。
      if (request !== passwordRevision || !dialog.open || !isAutoPasswordMode()) return
      if (result.success && typeof result.password === 'string') {
        password.value = result.password
        confirm.value = ''
        setPasswordShown(true)
      } else {
        setMessage(result.reason || '无法生成文件密码，请重试或手动设置。', true)
      }
    } catch {
      if (request === passwordRevision && dialog.open) {
        setMessage('无法生成文件密码，请重试或手动设置。', true)
      }
    } finally {
      if (request === passwordRevision) {
        generating = false
        render()
      }
    }
  }

  /**
   * 通过受保护剪贴板复制指定文本，并提示自动清理时长。
   * @param {string} text 需要复制的密码明文。
   * @returns {Promise<void>} 复制结果提示更新后的 Promise。
   */
  async function copyProtectedText(text) {
    if (busy || generating || !text || !isUnlocked()) return
    try {
      const result = await invoke('copySelection', { text })
      if (!dialog.open) return
      if (result.success) {
        setMessage(
          result.autoClearSeconds > 0
            ? `已复制文件密码（${result.autoClearSeconds} 秒后自动清空剪贴板）`
            : '已复制文件密码。'
        )
      } else {
        setMessage(result.reason || '复制文件密码失败。', true)
      }
    } catch {
      if (dialog.open) setMessage('复制文件密码失败。', true)
    }
  }

  /**
   * 点击复制按钮时复制当前自动生成的文件密码。
   * @returns {Promise<void>} 复制结束后的 Promise。
   */
  async function copyFilePassword() {
    await copyProtectedText(password.value)
  }

  /**
   * 撤销会话中的文件选择、密码输入及异步操作。
   * @returns {void} 无返回值。
   */
  function reset() {
    revision++
    passwordRevision++
    if (selected || busy) void invoke('cancelFileEncryption').catch(() => {})
    busy = false
    generating = false
    selected = false
    manualRadio.checked = true
    autoRadio.checked = false
    saveItem.checked = false
    name.textContent = '尚未选择文件'
    password.value = ''
    confirm.value = ''
    password.readOnly = false
    setPasswordShown(false)
    password.removeAttribute('aria-invalid')
    confirm.removeAttribute('aria-invalid')
    setMessage('')
    render()
  }

  /**
   * 在手动设置密码与自动生成密码之间切换时重置输入并按需生成密码。
   * @returns {void} 无返回值。
   */
  function handlePasswordModeChange() {
    clearError()
    passwordRevision++
    generating = false
    password.value = ''
    confirm.value = ''
    if (isAutoPasswordMode()) {
      void generateFilePassword()
    } else {
      setPasswordShown(false)
      render()
      password.focus()
    }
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
        if (selected) {
          if (isAutoPasswordMode()) {
            if (!password.value) void generateFilePassword()
          } else {
            password.focus()
          }
        }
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
    if (busy || generating || !selected || !isUnlocked()) return
    const encrypt = mode.value === 'encrypt'
    const auto = isAutoPasswordMode()
    const currentPassword = password.value
    const currentConfirm = auto ? currentPassword : confirm.value

    // 提交前先校验密码长度和确认密码一致，再将焦点路由到首个错误字段。
    if (encrypt && Array.from(currentPassword).length < 12) {
      password.setAttribute('aria-invalid', 'true')
      setMessage(
        auto ? '请先生成至少 12 个字符的文件密码。' : '请设置至少 12 个字符的文件密码。',
        true
      )
      ;(auto ? regenerate : password).focus()
      return
    }
    if (encrypt && !auto && currentPassword !== currentConfirm) {
      confirm.setAttribute('aria-invalid', 'true')
      setMessage('两次输入的文件密码不一致。', true)
      confirm.focus()
      return
    }

    const request = ++revision
    passwordRevision++
    generating = false
    busy = true
    setMessage(encrypt ? '正在处理加密…' : '正在验证并解密…')
    render()
    try {
      // 交给主进程处理后及时清空页面字段并恢复密文遮罩，减少敏感信息停留时间。
      const resultPromise = invoke('runFileEncryption', {
        password: currentPassword,
        confirmation: currentConfirm,
        saveToVault: encrypt && saveItem.checked
      })
      password.value = ''
      confirm.value = ''
      setPasswordShown(false)
      password.removeAttribute('aria-invalid')
      confirm.removeAttribute('aria-invalid')
      const result = await resultPromise
      // 即使结果返回前对话框已关闭，只要新建了密码箱条目仍通知工作台刷新列表。
      if (result.success && !result.cancelled && result.item && isUnlocked()) {
        void onItemCreated?.(result.item)
      }
      if (request !== revision || !dialog.open) return
      if (!result.success) {
        setMessage(result.reason || '文件处理失败。', true)
      } else if (result.cancelled) {
        setMessage('已取消保存。')
      } else if (encrypt && result.item) {
        setMessage(`已保存加密副本 ${result.name}，并已自动添加密码项「${result.item.title}」`)
      } else if (encrypt && result.itemWarning) {
        setMessage(result.itemWarning, true)
      } else {
        setMessage(encrypt ? `已保存加密副本 ${result.name}` : `已保存解密文件 ${result.name}`)
      }
    } catch {
      if (request === revision) setMessage('文件处理失败。', true)
    } finally {
      if (request === revision) {
        busy = false
        render()
        if (!isAutoPasswordMode()) password.focus()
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
  manualRadio.addEventListener('change', handlePasswordModeChange)
  autoRadio.addEventListener('change', handlePasswordModeChange)
  regenerate.addEventListener('click', generateFilePassword)
  copyBtn.addEventListener('click', copyFilePassword)
  saveItem.addEventListener('change', render)
  password.addEventListener('input', clearError)
  confirm.addEventListener('input', clearError)
  password.addEventListener(
    'copy',
    /**
     * 当明文显示文件密码时拦截原生复制并路由至受保护剪贴板。
     * @param {ClipboardEvent} event 剪贴板复制事件。
     * @returns {void} 无返回值。
     */
    (event) => {
      if (password.type !== 'text') return
      const start = password.selectionStart ?? 0
      const end = password.selectionEnd ?? 0
      const selectedText = password.value.slice(start, end)
      if (!selectedText) return
      event.preventDefault()
      void copyProtectedText(selectedText)
    }
  )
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
