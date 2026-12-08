const CATEGORY_LABELS = {
  login: '网站登录',
  'api-key': '密钥 / Token',
  card: '银行卡',
  note: '安全笔记',
  other: '其他'
}
const AUDIT_ACTION_LABELS = {
  vault_initialized: '初始化',
  vault_unlocked: '解锁',
  item_created: '新建条目',
  item_updated: '更新条目',
  item_deleted: '删除条目',
  secret_revealed: '查看明文',
  field_copied: '安全复制',
  password_changed: '更换主密码',
  settings_updated: '更新策略'
}
const REVEAL_TIMEOUT_MS = 30_000
const WINDOWS_UNLOCK_NOTICE =
  'Windows 快捷解锁会保存与当前账户绑定的备用密钥。同一 Windows 账户下运行的程序也可能解封这把密钥。'

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
})

/**
 * 查询固定页面元素。
 * @param {string} selector CSS 选择器。
 * @returns {HTMLElement} 匹配的 DOM 元素。
 */
function $(selector) {
  return document.querySelector(selector)
}

const setupScreen = $('#setup-screen')
const lockScreen = $('#lock-screen')
const vaultScreen = $('#vault-screen')

const setupForm = $('#setup-form')
const setupPassword = $('#setup-password')
const setupConfirm = $('#setup-confirm')
const setupStrengthBar = $('#setup-strength-bar')
const setupStrengthText = $('#setup-strength-text')
const setupWindowsOption = $('#setup-windows-option')
const setupEnableWindows = $('#setup-enable-windows')
const setupWindowsNote = $('#setup-windows-note')
const setupError = $('#setup-error')
const setupSubmit = $('#setup-submit')

const windowsUnlockBox = $('#windows-unlock-box')
const unlockWindowsBtn = $('#unlock-windows-btn')
const unlockWindowsLabel = $('#unlock-windows-label')
const windowsUnlockHint = $('#windows-unlock-hint')
const unlockForm = $('#unlock-form')
const unlockPassword = $('#unlock-password')
const unlockError = $('#unlock-error')
const unlockSubmit = $('#unlock-submit')
const forgotResetBtn = $('#forgot-reset-btn')

const vaultCountBadge = $('#vault-count-badge')
const vaultSearch = $('#vault-search')
const clearSearchBtn = $('#clear-search-btn')
const newItemBtn = $('#new-item-btn')
const pasteFillBtn = $('#paste-fill-btn')
const pasteFillFeedback = $('#paste-fill-feedback')
const openSettingsBtn = $('#open-settings-btn')
const lockNowBtn = $('#lock-now-btn')
const itemList = $('#item-list')
const listEmpty = $('#list-empty')
const detailEmpty = $('#detail-empty')
const detailContent = $('#detail-content')
const detailCategoryBadge = $('#detail-category-badge')
const detailTitle = $('#detail-title')
const detailFavoriteBtn = $('#detail-favorite-btn')
const detailEditBtn = $('#detail-edit-btn')
const detailDeleteBtn = $('#detail-delete-btn')
const detailUsernameRow = $('#detail-username-row')
const detailUsername = $('#detail-username')
const detailPasswordRow = $('#detail-password-row')
const detailPassword = $('#detail-password')
const detailRevealBtn = $('#detail-reveal-btn')
const detailRevealHint = $('#detail-reveal-hint')
const detailTotpRow = $('#detail-totp-row')
const detailTotpCode = $('#detail-totp-code')
const detailTotpTimer = $('#detail-totp-timer')
const detailUrlRow = $('#detail-url-row')
const detailUrl = $('#detail-url')
const detailTagsRow = $('#detail-tags-row')
const detailTags = $('#detail-tags')
const detailNotesRow = $('#detail-notes-row')
const detailNotes = $('#detail-notes')
const detailTimestamps = $('#detail-timestamps')
const footerWindowsStatus = $('#footer-windows-status')
const toastStatus = $('#toast-status')

const pasteFillDialog = $('#paste-fill-dialog')
const pasteFillCandidateList = $('#paste-fill-candidate-list')
const pasteFillCandidateError = $('#paste-fill-candidate-error')

const itemDialog = $('#item-dialog')
const itemDialogTitle = $('#item-dialog-title')
const itemForm = $('#item-form')
const itemTitle = $('#item-title')
const itemCategory = $('#item-category')
const itemUsername = $('#item-username')
const itemPassword = $('#item-password')
const itemPasswordToggle = $('[data-toggle-password="item-password"]')
const itemUrl = $('#item-url')
const itemTotp = $('#item-totp')
const itemTags = $('#item-tags')
const itemNotes = $('#item-notes')
const itemFavorite = $('#item-favorite')
const itemFormError = $('#item-form-error')
const itemImportNotice = $('#item-import-notice')
const itemImportKindField = $('#item-import-kind-field')
const itemImportKind = $('#item-import-kind')
const itemSubmitBtn = $('#item-submit-btn')
const toggleGeneratorBtn = $('#toggle-generator-btn')
const generatorPanel = $('#generator-panel')
const genLength = $('#gen-length')
const genLengthVal = $('#gen-length-val')
const genUpper = $('#gen-upper')
const genLower = $('#gen-lower')
const genNum = $('#gen-num')
const genSym = $('#gen-sym')
const genAmbig = $('#gen-ambig')
const genApplyBtn = $('#gen-apply-btn')

const settingsDialog = $('#settings-dialog')
const settingsForm = $('#settings-form')
const settingWindowsEnabled = $('#setting-windows-enabled')
const settingWindowsReason = $('#setting-windows-reason')
const settingWindowsAutoprompt = $('#setting-windows-autoprompt')
const settingLockOnHide = $('#setting-lock-on-hide')
const settingAutolock = $('#setting-autolock')
const settingClipboardClear = $('#setting-clipboard-clear')
const settingsError = $('#settings-error')
const changePasswordForm = $('#change-password-form')
const cpCurrent = $('#cp-current')
const cpNew = $('#cp-new')
const cpConfirm = $('#cp-confirm')
const cpError = $('#cp-error')
const cpSuccess = $('#cp-success')
const auditLogList = $('#audit-log-list')
const settingsResetBtn = $('#settings-reset-btn')

const confirmDialog = $('#confirm-dialog')
const confirmDialogTitle = $('#confirm-dialog-title')
const confirmForm = $('#confirm-form')
const confirmMessage = $('#confirm-message')
const confirmInputWrap = $('#confirm-input-wrap')
const confirmTextInput = $('#confirm-text-input')
const confirmError = $('#confirm-error')
const confirmOkBtn = $('#confirm-ok-btn')

let currentStatus = null
let items = []
let activeId = null
let activeSecret = null
let passwordRevealed = false
let activeCategory = 'all'
let searchQuery = ''
let editingItemId = null
let confirmMode = null
let toastTimer = null
let totpTimer = null
let revealTimer = null
let revealDeadline = 0
let searchTimer = null
let windowsUnlockInFlight = false
let statusRequest = 0
let viewRevision = 0
let itemDialogRevision = 0
let pasteFillRevision = 0
let pasteFillRequestId = null
let importTitle = null

/**
 * 调用主进程密码箱安全通道。
 * @param {string} operation 操作名称。
 * @param {object} payload 操作参数。
 * @returns {Promise<object>} 主进程响应对象。
 */
async function invokeVault(operation, payload = {}) {
  return window.passwordVault.invoke(operation, payload)
}

/**
 * 转义动态文本，防止注入 HTML 结构。
 * @param {unknown} value 原始字符串。
 * @returns {string} 转义后的安全文本。
 */
function escapeHtml(value) {
  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  return String(value ?? '').replace(/[&<>"']/g, (ch) => map[ch])
}

/**
 * 计算输入密码的本地视觉强度提示（仅用于创建主密码表单展示）。
 * @param {string} password 密码文本。
 * @returns {{score: number, label: string}} 强度等级与文本。
 */
function measurePasswordStrength(password) {
  if (!password) return { score: 0, label: '极弱' }
  let variety = 0
  if (/[a-z]/.test(password)) variety++
  if (/[A-Z]/.test(password)) variety++
  if (/\d/.test(password)) variety++
  if (/[^a-zA-Z0-9]/.test(password)) variety++
  let points = 0
  if (password.length >= 6) points++
  if (password.length >= 10) points++
  if (password.length >= 14) points++
  if (variety >= 2) points++
  if (variety >= 3) points++
  if (variety >= 4 && password.length >= 12) points++
  if (password.length < 6 || points <= 1) return { score: 0, label: '极弱' }
  if (points === 2) return { score: 1, label: '较弱' }
  if (points === 3) return { score: 2, label: '一般' }
  if (points <= 5) return { score: 3, label: '较强' }
  return { score: 4, label: '强' }
}

/**
 * 在底部状态栏显示短暂反馈消息。
 * @param {string} message 提示文字。
 * @returns {void} 无返回值。
 */
function showToast(message) {
  if (!toastStatus) return
  toastStatus.textContent = message
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastStatus.textContent = ''
  }, 3200)
}

/**
 * 统一隐藏或展示表单错误提示。
 * @param {HTMLElement} element 错误文本元素。
 * @param {string} message 错误内容；传空字符串时隐藏。
 * @returns {void} 无返回值。
 */
function setFormError(element, message) {
  if (!element) return
  if (!message) {
    element.textContent = ''
    element.hidden = true
    return
  }
  element.textContent = message
  element.hidden = false
}

/**
 * 同步密码输入类型、显隐按钮文本与无障碍名称。
 * @param {HTMLInputElement} input 密码输入框。
 * @param {HTMLButtonElement} button 显隐按钮。
 * @param {boolean} shown 是否显示明文。
 * @returns {void} 无返回值。
 */
function setPasswordVisibility(input, button, shown) {
  const action = shown ? '隐藏' : '显示'
  input.type = shown ? 'text' : 'password'
  button.setAttribute('aria-pressed', String(shown))
  const label = button.getAttribute('aria-label')
  if (label) button.setAttribute('aria-label', label.replace(/^(显示|隐藏)/, action))
  button.textContent = action
}

/**
 * 清空关闭或锁定后的编辑草稿，并作废尚未完成的表单请求。
 * @returns {void} 无返回值。
 */
function clearItemDraft() {
  itemDialogRevision++
  editingItemId = null
  for (const input of [
    itemTitle,
    itemUsername,
    itemPassword,
    itemUrl,
    itemTotp,
    itemTags,
    itemNotes
  ]) {
    input.value = ''
  }
  itemCategory.value = 'login'
  itemFavorite.checked = false
  setPasswordVisibility(itemPassword, itemPasswordToggle, false)
  setFormError(itemFormError, '')
  setFormError(itemImportNotice, '')
  itemImportKindField.hidden = true
  itemImportKind.value = ''
  importTitle = null
  itemSubmitBtn.disabled = false
}

/**
 * 作废当前粘贴请求并释放尚未选中的候选。
 * @returns {void} 无返回值。
 */
function resetPasteFill() {
  pasteFillRevision++
  const requestId = pasteFillRequestId
  pasteFillRequestId = null
  pasteFillBtn.disabled = false
  pasteFillCandidateList.inert = false
  pasteFillCandidateList.replaceChildren()
  setFormError(pasteFillFeedback, '')
  setFormError(pasteFillCandidateError, '')
  if (pasteFillDialog.open) pasteFillDialog.close()

  // 只取消当前请求，避免异步清理误撤销新一轮候选。
  if (requestId) void invokeVault('cancelClipboardCandidates', { requestId }).catch(() => {})
}

/**
 * 停止 TOTP 定时刷新。
 * @returns {void} 无返回值。
 */
function stopTotpTimer() {
  if (totpTimer) {
    clearInterval(totpTimer)
    totpTimer = null
  }
}

/**
 * 停止明文自动遮罩计时器并隐藏倒计时提示。
 * @returns {void} 无返回值。
 */
function stopRevealTimer() {
  if (revealTimer) {
    clearInterval(revealTimer)
    revealTimer = null
  }
  revealDeadline = 0
  detailRevealHint.hidden = true
  detailRevealHint.textContent = ''
}

/**
 * 立即清除内存与页面中已展示的敏感明文并恢复默认遮罩。
 * @param {boolean} rerender 是否重新按摘要刷新右侧详情区。
 * @returns {void} 无返回值。
 */
function hideRevealedSecrets(rerender = true) {
  stopRevealTimer()
  activeSecret = null
  passwordRevealed = false
  if (!rerender) return
  const summary = items.find((item) => item.id === activeId)
  if (summary) {
    renderDetail(summary, null)
  } else {
    updatePasswordMaskDisplay()
  }
}

/**
 * 清理页面持有的条目内容、敏感输入和待更新的详情。
 * @returns {void} 无返回值。
 */
function wipeClientSecrets() {
  // 作废已经发出的列表和详情请求，避免锁定后回填明文。
  viewRevision++
  resetPasteFill()
  clearItemDraft()
  stopTotpTimer()
  stopRevealTimer()
  items = []
  activeId = null
  activeSecret = null
  passwordRevealed = false
  auditLogList.replaceChildren()

  setupPassword.value = ''
  setupConfirm.value = ''
  unlockPassword.value = ''
  cpCurrent.value = ''
  cpNew.value = ''
  cpConfirm.value = ''
  searchQuery = ''
  vaultSearch.value = ''
  clearSearchBtn.hidden = true

  // 锁定时恢复输入遮罩，避免下次输入主密码时沿用上次显示状态。
  for (const button of document.querySelectorAll('[data-toggle-password]')) {
    const input = document.getElementById(button.dataset.togglePassword)
    if (input) setPasswordVisibility(input, button, false)
  }

  itemList.innerHTML = ''
  detailTitle.textContent = ''
  detailUsername.textContent = ''
  detailPassword.textContent = '••••••••••••'
  detailTotpCode.textContent = '------'
  detailNotes.textContent = ''
  detailUrl.textContent = ''
  detailTags.textContent = ''
  detailContent.hidden = true
  detailEmpty.hidden = false

  if (itemDialog.open) itemDialog.close()
  if (settingsDialog.open) settingsDialog.close()
  if (confirmDialog.open && confirmMode !== 'reset-vault') confirmDialog.close()
}

/**
 * 根据密码箱当前状态切换到初始化、解锁门禁或工作台视图。
 * @param {object} status 从主进程读取的状态快照。
 * @param {boolean} allowAutoPrompt 是否由明确的插件进入动作触发。
 * @returns {Promise<void>} 视图切换及数据加载完成后的 Promise。
 */
async function renderByStatus(status, allowAutoPrompt = false) {
  // 后续状态结果应覆盖更早发出的查询。
  statusRequest++
  const previous = currentStatus
  currentStatus = status

  if (!status.initialized) {
    if (previous?.initialized !== false) {
      wipeClientSecrets()
      setFormError(setupError, '')
    }
    setupScreen.hidden = false
    lockScreen.hidden = true
    vaultScreen.hidden = true
    configureSetupWindowsOption(status.windowsAuth)
    if (previous?.initialized !== false) setupPassword.focus()
    return
  }

  if (!status.unlocked) {
    if (!previous?.initialized || previous.unlocked) wipeClientSecrets()
    setupScreen.hidden = true
    lockScreen.hidden = false
    vaultScreen.hidden = true
    configureLockScreen(status, allowAutoPrompt)
    return
  }

  setupScreen.hidden = true
  lockScreen.hidden = true
  vaultScreen.hidden = false
  updateFooterWindowsBadge(status.windowsAuth)
  await loadItems()
}

/**
 * 配置初始化页中的 Windows 认证复选框可用性。
 * @param {object} windowsAuth Windows 认证状态。
 * @returns {void} 无返回值。
 */
function configureSetupWindowsOption(windowsAuth) {
  if (windowsAuth?.available) {
    setupWindowsOption.hidden = false
    setupEnableWindows.disabled = false
    setupWindowsNote.hidden = false
    setupWindowsNote.textContent = [WINDOWS_UNLOCK_NOTICE, windowsAuth.reason]
      .filter(Boolean)
      .join(' ')
    return
  }

  setupEnableWindows.checked = false
  setupEnableWindows.disabled = true
  setupWindowsOption.hidden = true
  setupWindowsNote.hidden = false
  setupWindowsNote.textContent = windowsAuth?.reason || '当前设备暂不支持 Windows 认证解锁'
}

/**
 * 渲染锁定门禁界面的 Windows 认证按钮与提示文案，并在开启自动唤起时触发一次验证。
 * @param {object} status 当前状态快照。
 * @param {boolean} allowAutoPrompt 是否允许主动显示认证窗口。
 * @returns {void} 无返回值。
 */
function configureLockScreen(status, allowAutoPrompt) {
  setFormError(unlockError, '')
  const win = status.windowsAuth
  if (win?.enabled && win?.available) {
    windowsUnlockBox.hidden = false
    unlockWindowsLabel.textContent =
      win.method === 'windows-hello' ? '使用 Windows Hello 解锁' : '使用 Windows 账户认证解锁'
    windowsUnlockHint.textContent = win.reason || '验证系统身份后将自动解密密码箱'
  } else {
    windowsUnlockBox.hidden = true
    windowsUnlockHint.textContent = ''
  }

  if (status.lockout?.remainingSeconds) {
    setFormError(unlockError, `密码尝试次数过多，请 ${status.lockout.remainingSeconds} 秒后再试`)
  }

  // 只有用户进入插件才允许弹出认证，锁屏或隐藏通知只更新门禁。
  if (allowAutoPrompt && win?.enabled && win?.available && win?.autoPrompt) {
    void triggerWindowsUnlock()
  } else {
    unlockPassword.focus()
  }
}

/**
 * 更新工作台底部的 Windows 认证状态标签。
 * @param {object} windowsAuth Windows 认证状态。
 * @returns {void} 无返回值。
 */
function updateFooterWindowsBadge(windowsAuth) {
  if (!windowsAuth?.supported) {
    footerWindowsStatus.textContent = '仅支持主密码解锁'
    return
  }
  if (windowsAuth.enabled && windowsAuth.available) {
    footerWindowsStatus.textContent = 'Windows 认证解锁已启用'
    return
  }
  footerWindowsStatus.textContent = 'Windows 认证解锁未启用'
}

/**
 * 拉取最新条目列表并刷新列表与当前选中详情。
 * @returns {Promise<void>} 列表渲染完成后结束的 Promise。
 */
async function loadItems() {
  const revision = viewRevision
  const res = await invokeVault('list', { query: searchQuery, category: activeCategory })
  if (revision !== viewRevision) return
  if (!res.success) {
    if (res.code === 'VAULT_LOCKED') {
      await refreshStatus()
      return
    }
    showToast(res.reason || '读取条目失败')
    return
  }

  items = res.items || []
  vaultCountBadge.textContent = String(res.total ?? items.length)
  for (const [key, count] of Object.entries(res.counts || {})) {
    const badge = document.querySelector(`[data-count="${key}"]`)
    if (badge) badge.textContent = String(count)
  }

  renderItemList()

  if (items.length === 0) {
    activeId = null
    activeSecret = null
    stopTotpTimer()
    detailContent.hidden = true
    detailEmpty.hidden = false
    return
  }

  const stillExists = items.some((item) => item.id === activeId)
  const targetId = stillExists ? activeId : items[0].id
  await selectItem(targetId)
}

/**
 * 渲染左侧密码条目列表。
 * @returns {void} 无返回值。
 */
function renderItemList() {
  if (items.length === 0) {
    itemList.innerHTML = ''
    listEmpty.hidden = false
    listEmpty.textContent = searchQuery
      ? '没有匹配当前搜索条件的记录'
      : '当前分类下暂无记录，点击“+ 新建”添加'
    return
  }

  listEmpty.hidden = true
  itemList.innerHTML = items
    .map((item) => {
      const selected = item.id === activeId ? 'true' : 'false'
      const subtitle = item.username || item.url || CATEGORY_LABELS[item.category] || ''
      return `
        <button
          type="button"
          class="vault-row"
          role="option"
          data-item-id="${escapeHtml(item.id)}"
          aria-selected="${selected}"
        >
          <span class="vault-row-top">
            <span class="vault-row-title">${escapeHtml(item.title)}</span>
            ${item.favorite ? '<span class="star-mark" aria-label="已收藏">★</span>' : ''}
          </span>
          <span class="vault-row-sub">${escapeHtml(subtitle)}</span>
        </button>
      `
    })
    .join('')
}

/**
 * 选中条目后仅用摘要信息渲染详情（零明文预取），仅在用户显式点击“显示”或“编辑”时解密敏感字段。
 * @param {string} id 条目 ID。
 * @returns {Promise<void>} 详情渲染完成后结束的 Promise。
 */
async function selectItem(id) {
  const summary = items.find((item) => item.id === id)
  if (!summary) return

  activeId = id
  stopTotpTimer()
  hideRevealedSecrets(false)

  for (const row of itemList.querySelectorAll('.vault-row')) {
    row.setAttribute('aria-selected', row.dataset.itemId === id ? 'true' : 'false')
  }

  renderDetail(summary, null)

  if (!summary.hasTotp) {
    detailTotpRow.hidden = true
    return
  }

  const revision = viewRevision
  const totpRes = await invokeVault('getTotp', { id })
  if (revision !== viewRevision || activeId !== id) return
  if (totpRes.success && totpRes.totp) {
    detailTotpRow.hidden = false
    detailTotpCode.textContent = `${totpRes.totp.code.slice(0, 3)} ${totpRes.totp.code.slice(3)}`
    detailTotpTimer.textContent = `${totpRes.totp.remainingSeconds}s`
    startTotpRefresh(summary.id)
  } else {
    detailTotpRow.hidden = true
  }
}

/**
 * 将条目摘要（以及按需展开时的敏感信息）渲染到右侧详情区。
 * @param {object} summary 条目摘要。
 * @param {object|null} secret 按需解密得到的条目敏感字段（未展开时为 null）。
 * @returns {void} 无返回值。
 */
function renderDetail(summary, secret = null) {
  detailEmpty.hidden = true
  detailContent.hidden = false

  detailCategoryBadge.textContent = CATEGORY_LABELS[summary.category] || '其他'
  detailTitle.textContent = summary.title
  detailFavoriteBtn.setAttribute('aria-pressed', summary.favorite ? 'true' : 'false')
  detailFavoriteBtn.textContent = summary.favorite ? '已收藏 ★' : '收藏'

  if (summary.username) {
    detailUsernameRow.hidden = false
    detailUsername.textContent = summary.username
  } else {
    detailUsernameRow.hidden = true
  }

  if (summary.hasPassword) {
    detailPasswordRow.hidden = false
    updatePasswordMaskDisplay()
  } else {
    detailPasswordRow.hidden = true
  }

  if (secret?.totp) {
    detailTotpRow.hidden = false
    detailTotpCode.textContent = `${secret.totp.code.slice(0, 3)} ${secret.totp.code.slice(3)}`
    detailTotpTimer.textContent = `${secret.totp.remainingSeconds}s`
    startTotpRefresh(summary.id)
  } else if (!summary.hasTotp) {
    detailTotpRow.hidden = true
  }

  if (summary.url) {
    detailUrlRow.hidden = false
    detailUrl.textContent = summary.url
  } else {
    detailUrlRow.hidden = true
  }

  if (Array.isArray(summary.tags) && summary.tags.length > 0) {
    detailTagsRow.hidden = false
    detailTags.innerHTML = summary.tags
      .map((tag) => `<span class="tag-chip">${escapeHtml(tag)}</span>`)
      .join('')
  } else {
    detailTagsRow.hidden = true
    detailTags.innerHTML = ''
  }

  if (secret?.notes) {
    detailNotesRow.hidden = false
    detailNotes.classList.remove('secret-mask')
    detailNotes.textContent = secret.notes
  } else if (summary.hasNotes) {
    detailNotesRow.hidden = false
    detailNotes.classList.add('secret-mask')
    detailNotes.textContent = '备注已加密隐藏，点击上方「显示」查看'
  } else {
    detailNotesRow.hidden = true
    detailNotes.classList.remove('secret-mask')
    detailNotes.textContent = ''
  }

  detailTimestamps.textContent = `创建于 ${dateFormatter.format(summary.createdAt)} · 更新于 ${dateFormatter.format(summary.updatedAt)}`
}

/**
 * 根据显隐切换状态刷新详情区的密码文本显示。
 * @returns {void} 无返回值。
 */
function updatePasswordMaskDisplay() {
  if (passwordRevealed && activeSecret) {
    detailPassword.textContent = activeSecret.password
    detailPassword.classList.remove('secret-mask')
    detailRevealBtn.textContent = '隐藏'
    detailRevealBtn.setAttribute('aria-pressed', 'true')
    return
  }
  detailPassword.textContent = '••••••••••••'
  detailPassword.classList.add('secret-mask')
  detailRevealBtn.textContent = '显示'
  detailRevealBtn.setAttribute('aria-pressed', 'false')
}

/**
 * 启动 30 秒明文自动重遮罩倒计时，到期后立即清理内存与界面明文。
 * @returns {void} 无返回值。
 */
function startRevealAutoHide() {
  stopRevealTimer()
  revealDeadline = Date.now() + REVEAL_TIMEOUT_MS
  const renderCountdown = () => {
    const remaining = Math.max(0, Math.ceil((revealDeadline - Date.now()) / 1000))
    if (remaining <= 0 || !passwordRevealed) {
      hideRevealedSecrets(true)
      return
    }
    detailRevealHint.hidden = false
    detailRevealHint.textContent = `${remaining}s 后自动隐藏`
  }
  renderCountdown()
  revealTimer = setInterval(renderCountdown, 1000)
}

/**
 * 启动每秒刷新的 TOTP 倒计时与周期刷新。
 * @param {string} id 当前选中的条目 ID。
 * @returns {void} 无返回值。
 */
function startTotpRefresh(id) {
  stopTotpTimer()
  const revision = viewRevision
  let lastBucket = Math.floor(Date.now() / 30000)

  totpTimer = setInterval(async () => {
    if (activeId !== id || detailTotpRow.hidden) {
      stopTotpTimer()
      return
    }
    const nowMs = Date.now()
    const bucket = Math.floor(nowMs / 30000)
    const remaining = 30 - (Math.floor(nowMs / 1000) % 30)
    detailTotpTimer.textContent = `${remaining}s`

    if (bucket !== lastBucket) {
      lastBucket = bucket
      const res = await invokeVault('getTotp', { id })
      if (revision === viewRevision && res.success && res.totp && activeId === id) {
        detailTotpCode.textContent = `${res.totp.code.slice(0, 3)} ${res.totp.code.slice(3)}`
      }
    }
  }, 1000)
}

/**
 * 触发 Windows 认证解锁流程。
 * @returns {Promise<void>} 认证完成后结束的 Promise。
 */
async function triggerWindowsUnlock() {
  if (windowsUnlockInFlight) return
  windowsUnlockInFlight = true
  unlockWindowsBtn.disabled = true
  setFormError(unlockError, '')

  try {
    const res = await invokeVault('unlockWindows')
    if (!res.success) {
      setFormError(unlockError, res.reason || 'Windows 认证未通过')
      unlockPassword.focus()
      return
    }
    await renderByStatus(res.status)
    if (!res.status.unlocked) return
    showToast(
      res.method === 'windows-hello' ? '已通过 Windows Hello 解锁' : '已通过 Windows 账户验证解锁'
    )
  } finally {
    windowsUnlockInFlight = false
    unlockWindowsBtn.disabled = false
  }
}

/**
 * 重新向主进程查询密码箱状态并刷新界面。
 * @param {boolean} allowAutoPrompt 是否由插件进入事件请求自动认证。
 * @returns {Promise<void>} 状态同步完成后结束的 Promise。
 */
async function refreshStatus(allowAutoPrompt = false) {
  const request = ++statusRequest
  const res = await invokeVault('status')
  if (request === statusRequest && res.success && res.status) {
    await renderByStatus(res.status, allowAutoPrompt)
  }
}

/**
 * 打开新建或编辑条目的原生模态对话框，并按需回填粘贴草稿。
 * @param {object|null} item 编辑模式下传入现有摘要，新建模式下传入 null。
 * @param {{name:string,kind:string,url:string,username:string,password:string,warnings:string[]}|null} draft 用户选中的粘贴草稿。
 * @returns {void} 无返回值。
 */
function openItemModal(item = null, draft = null) {
  if (!currentStatus?.unlocked || itemDialog.open || settingsDialog.open || confirmDialog.open)
    return

  // 新编辑会话独立于之前的保存或解析请求。
  resetPasteFill()
  clearItemDraft()
  editingItemId = item ? item.id : null
  itemDialogTitle.textContent = item ? '编辑密码条目' : '新建密码条目'
  itemSubmitBtn.textContent = item ? '保存修改' : '保存条目'

  itemTitle.value = item?.title ?? draft?.name ?? ''
  itemCategory.value = item?.category ?? 'login'
  itemUsername.value = item?.username ?? draft?.username ?? ''
  itemUrl.value = item?.url ?? draft?.url ?? ''
  itemTags.value = item?.tags?.join(', ') ?? ''
  itemFavorite.checked = !!item?.favorite

  if (item && activeSecret && activeSecret.id === item.id) {
    itemPassword.value = activeSecret.password || ''
    itemTotp.value = activeSecret.totpSecret || ''
    itemNotes.value = activeSecret.notes || ''
  } else if (draft) {
    // 导入草稿以明文供用户核对，直到用户隐藏或关闭表单。
    itemPassword.value = draft.password
    setPasswordVisibility(itemPassword, itemPasswordToggle, true)
    const notice = [draft.kind, ...draft.warnings].filter(Boolean).join(' · ')
    setFormError(itemImportNotice, notice)
    if (draft.kind === '数据库' || draft.kind === '数据库连接') {
      itemImportKindField.hidden = false
      importTitle = { original: draft.name, kind: draft.kind, suggested: draft.name }
    }
  }

  generatorPanel.hidden = true
  toggleGeneratorBtn.setAttribute('aria-expanded', 'false')

  itemDialog.showModal()
}

/**
 * 将手动选择的数据库类型带入建议名称，保留用户已经编辑的名称。
 * @returns {void} 无返回值。
 */
function applyImportKind() {
  if (!importTitle) return
  const { original, kind, suggested } = importTitle
  // 类型只用于命名，保存仍使用已有的条目字段。
  const chosen = itemImportKind.value
  const proposed = chosen
    ? original
        .split(' · ')
        .map((part) => (part === kind ? chosen : part))
        .join(' · ')
    : original
  const nextTitle = proposed.length <= itemTitle.maxLength ? proposed : chosen
  if (itemTitle.value === suggested) itemTitle.value = nextTitle
  importTitle.suggested = nextTitle
}

/**
 * 显示候选摘要，待用户明确选择后再向主进程索取该草稿。
 * @param {{name:string,kind:string,url:string}[]} candidates 主进程批准显示的候选摘要。
 * @param {string} requestId 候选所属的请求标识。
 * @returns {void} 无返回值。
 */
function openPasteFillCandidates(candidates, requestId) {
  pasteFillRequestId = requestId
  const list = document.createDocumentFragment()
  for (const [index, candidate] of candidates.entries()) {
    const option = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'subtle-btn paste-fill-candidate'
    button.dataset.pasteFillIndex = String(index)

    // 候选只显示可公开的名称和定位信息，并以纯文本插入页面。
    const title = document.createElement('strong')
    title.textContent = candidate.name || candidate.kind || '待填写名称的条目'
    button.append(title)
    const summary = [candidate.kind !== title.textContent ? candidate.kind : '', candidate.url]
      .filter(Boolean)
      .join(' · ')
    if (summary) {
      const detail = document.createElement('span')
      detail.className = 'hint'
      detail.textContent = summary
      button.append(detail)
    }
    option.append(button)
    list.append(option)
  }
  pasteFillCandidateList.replaceChildren(list)
  pasteFillDialog.showModal()
}

/**
 * 请求读取剪贴板，按识别结果打开草稿或选择对话框。
 * @returns {Promise<void>} 完成本次请求处理后结束的 Promise。
 */
async function readClipboardForFill() {
  if (
    !currentStatus?.unlocked ||
    pasteFillBtn.disabled ||
    pasteFillDialog.open ||
    itemDialog.open ||
    settingsDialog.open ||
    confirmDialog.open
  )
    return

  const revision = ++pasteFillRevision
  pasteFillBtn.disabled = true
  setFormError(pasteFillFeedback, '')
  try {
    const result = await invokeVault('parseClipboard')
    if (revision !== pasteFillRevision) {
      // 视图变化后不保留未显示的候选，取消操作按请求标识隔离。
      if (result.requestId) {
        void invokeVault('cancelClipboardCandidates', { requestId: result.requestId }).catch(
          () => {}
        )
      }
      return
    }
    if (!result.success) {
      setFormError(pasteFillFeedback, result.reason || '无法识别剪贴板中的凭据')
    } else if (result.draft) {
      openItemModal(null, result.draft)
    } else if (result.candidates?.length && result.requestId) {
      openPasteFillCandidates(result.candidates, result.requestId)
    }
  } catch {
    if (revision === pasteFillRevision) setFormError(pasteFillFeedback, '无法读取剪贴板，请重试')
  } finally {
    if (revision === pasteFillRevision) pasteFillBtn.disabled = false
  }
}

/**
 * 读取用户选中的候选，确认选择仍有效后打开条目草稿。
 * @param {MouseEvent} event 候选列表内的点击事件。
 * @returns {Promise<void>} 完成选择处理后结束的 Promise。
 */
async function selectPasteFillCandidate(event) {
  const button = event.target.closest('[data-paste-fill-index]')
  const requestId = pasteFillRequestId
  if (!requestId || !button || !pasteFillDialog.open || pasteFillCandidateList.inert) return

  const revision = pasteFillRevision
  pasteFillCandidateList.inert = true
  setFormError(pasteFillCandidateError, '')
  try {
    const result = await invokeVault('selectClipboardCandidate', {
      requestId,
      index: Number(button.dataset.pasteFillIndex)
    })
    if (revision !== pasteFillRevision || !pasteFillDialog.open) return
    if (!result.success || !result.draft) {
      setFormError(pasteFillCandidateError, result.reason || '无法打开条目，请重新粘贴')
      return
    }

    // 主进程已消费此选择，关闭对话框时无需再次取消。
    pasteFillRequestId = null
    openItemModal(null, result.draft)
  } catch {
    if (revision === pasteFillRevision && pasteFillDialog.open) {
      setFormError(pasteFillCandidateError, '无法打开条目，请重新粘贴')
    }
  } finally {
    if (revision === pasteFillRevision) pasteFillCandidateList.inert = false
  }
}

/**
 * 打开安全设置对话框并回填最新策略。
 * @returns {void} 无返回值。
 */
function openSettingsModal() {
  if (!currentStatus) return
  // 切换到设置时，后台解析不应再弹出新建表单。
  resetPasteFill()
  setFormError(settingsError, '')
  setFormError(cpError, '')
  cpSuccess.hidden = true
  cpCurrent.value = ''
  cpNew.value = ''
  cpConfirm.value = ''

  const win = currentStatus.windowsAuth
  settingWindowsEnabled.checked = !!win.enabled
  settingWindowsEnabled.disabled = !win.available && !win.enabled
  settingWindowsReason.textContent = [win.supported ? WINDOWS_UNLOCK_NOTICE : '', win.reason]
    .filter(Boolean)
    .join(' ')

  settingWindowsAutoprompt.checked = !!win.autoPrompt
  settingWindowsAutoprompt.disabled = !settingWindowsEnabled.checked

  settingLockOnHide.checked = currentStatus.settings.lockOnHide
  settingAutolock.value = String(currentStatus.settings.autoLockMinutes)
  settingClipboardClear.value = String(currentStatus.settings.clipboardClearSeconds)

  void loadAndRenderAuditLog()
  settingsDialog.showModal()
}

/**
 * 拉取并渲染当前密码箱的安全审计日志（纯 textContent 渲染，不含明文凭据）。
 * @returns {Promise<void>} 审计日志渲染完成后结束的 Promise。
 */
async function loadAndRenderAuditLog() {
  auditLogList.replaceChildren()
  const res = await invokeVault('getAuditLog')
  if (!res.success || !Array.isArray(res.entries) || res.entries.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'hint'
    empty.textContent = res.success ? '暂无审计记录' : res.reason || '无法读取审计日志'
    auditLogList.append(empty)
    return
  }

  for (const entry of res.entries) {
    const row = document.createElement('div')
    row.className = 'audit-log-item'

    const left = document.createElement('div')
    left.className = 'audit-log-left'

    const actionBadge = document.createElement('span')
    actionBadge.className = 'audit-log-action'
    actionBadge.textContent = AUDIT_ACTION_LABELS[entry.action] || entry.action

    const summaryEl = document.createElement('span')
    summaryEl.className = 'audit-log-summary'
    summaryEl.textContent = entry.summary
    summaryEl.title = entry.summary

    left.append(actionBadge, summaryEl)

    const timeEl = document.createElement('span')
    timeEl.className = 'audit-log-time'
    timeEl.textContent = dateFormatter.format(entry.at)

    row.append(left, timeEl)
    auditLogList.append(row)
  }
}

/**
 * 打开危险操作确认对话框（支持普通删除确认及“重置密码箱”文本二次确认）。
 * @param {'delete-item'|'reset-vault'} mode 确认类型。
 * @returns {void} 无返回值。
 */
function openConfirmModal(mode) {
  confirmMode = mode
  setFormError(confirmError, '')
  confirmTextInput.value = ''

  if (mode === 'delete-item') {
    const current = items.find((item) => item.id === activeId)
    if (!current) return
    confirmDialogTitle.textContent = '删除密码条目'
    confirmMessage.textContent = `确定删除“${current.title}”吗？删除后无法撤销。`
    confirmInputWrap.hidden = true
    confirmTextInput.required = false
    confirmOkBtn.textContent = '确认删除'
  } else {
    confirmDialogTitle.textContent = '重置密码箱'
    confirmMessage.textContent = '此操作将永久删除本机所有密码箱条目、主密码与 Windows 解锁绑定。'
    confirmInputWrap.hidden = false
    confirmTextInput.required = true
    confirmOkBtn.textContent = '确认清空重置'
  }

  resetPasteFill()
  confirmDialog.showModal()
}

// 注册所有密码显隐切换按钮。
for (const toggleBtn of document.querySelectorAll('[data-toggle-password]')) {
  toggleBtn.addEventListener(
    'click',
    /**
     * 切换当前密码字段的显示方式。
     * @returns {void} 无返回值。
     */
    () => {
      const input = document.getElementById(toggleBtn.dataset.togglePassword)
      if (input) setPasswordVisibility(input, toggleBtn, input.type === 'password')
    }
  )
}

// 注册原生对话框的关闭按钮与 returnValue 清理。
for (const closeBtn of document.querySelectorAll('[data-close-dialog]')) {
  closeBtn.addEventListener('click', () => {
    const dialog = document.getElementById(closeBtn.dataset.closeDialog)
    if (dialog?.open) dialog.close('cancel')
  })
}

for (const dialog of [itemDialog, settingsDialog, confirmDialog]) {
  dialog.addEventListener('close', () => {
    dialog.returnValue = ''
  })
}

itemDialog.addEventListener(
  'close',
  /**
   * 清除由取消按钮、关闭按钮或 Esc 结束的条目草稿，未显式展开时同步回收临时明文对象。
   * @returns {void} 无返回值。
   */
  () => {
    if (!itemDialog.open) {
      clearItemDraft()
      if (!passwordRevealed) {
        activeSecret = null
      }
    }
  }
)

pasteFillDialog.addEventListener(
  'close',
  /**
   * 候选窗口取消后释放主进程保存的待选结果。
   * @returns {void} 无返回值。
   */
  () => {
    if (!pasteFillDialog.open && pasteFillRequestId) resetPasteFill()
  }
)

setupPassword.addEventListener('input', () => {
  setFormError(setupError, '')
  const { score, label } = measurePasswordStrength(setupPassword.value)
  setupStrengthBar.dataset.score = String(score)
  setupStrengthText.textContent = `强度：${label}`
})

setupConfirm.addEventListener('input', () => setFormError(setupError, ''))

setupForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  setFormError(setupError, '')

  const masterPassword = setupPassword.value
  const confirmPassword = setupConfirm.value
  if (masterPassword.length < 6) {
    setFormError(setupError, '主密码至少需要 6 个字符')
    setupPassword.focus()
    return
  }
  if (masterPassword !== confirmPassword) {
    setFormError(setupError, '两次输入的主密码不一致')
    setupConfirm.focus()
    return
  }

  setupSubmit.disabled = true
  try {
    const res = await invokeVault('initialize', {
      masterPassword,
      confirmPassword,
      enableWindowsAuth: !setupEnableWindows.disabled && setupEnableWindows.checked
    })
    if (!res.success) {
      setFormError(setupError, res.reason || '初始化密码箱失败')
      return
    }
    await renderByStatus(res.status)
    showToast('密码箱已初始化并加密保存')
  } finally {
    setupSubmit.disabled = false
  }
})

unlockWindowsBtn.addEventListener('click', () => {
  void triggerWindowsUnlock()
})

unlockPassword.addEventListener('input', () => setFormError(unlockError, ''))

unlockForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  setFormError(unlockError, '')
  const masterPassword = unlockPassword.value
  if (!masterPassword) {
    setFormError(unlockError, '请输入主密码')
    unlockPassword.focus()
    return
  }

  unlockSubmit.disabled = true
  try {
    const res = await invokeVault('unlockPassword', { masterPassword })
    if (!res.success) {
      setFormError(unlockError, res.reason || '主密码错误')
      unlockPassword.select()
      unlockPassword.focus()
      return
    }
    unlockPassword.value = ''
    await renderByStatus(res.status)
  } finally {
    unlockSubmit.disabled = false
  }
})

forgotResetBtn.addEventListener('click', () => openConfirmModal('reset-vault'))
settingsResetBtn.addEventListener('click', () => {
  if (settingsDialog.open) settingsDialog.close()
  openConfirmModal('reset-vault')
})

lockNowBtn.addEventListener('click', async () => {
  const res = await invokeVault('lock')
  if (res.success && res.status) {
    await renderByStatus(res.status)
  }
})

newItemBtn.addEventListener('click', () => openItemModal(null))
pasteFillBtn.addEventListener('click', readClipboardForFill)
pasteFillCandidateList.addEventListener('click', selectPasteFillCandidate)
itemImportKind.addEventListener('change', applyImportKind)
openSettingsBtn.addEventListener('click', () => openSettingsModal())

vaultSearch.addEventListener('input', () => {
  searchQuery = vaultSearch.value
  clearSearchBtn.hidden = !searchQuery
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    void loadItems()
  }, 120)
})

clearSearchBtn.addEventListener('click', () => {
  searchQuery = ''
  vaultSearch.value = ''
  clearSearchBtn.hidden = true
  vaultSearch.focus()
  void loadItems()
})

for (const catBtn of document.querySelectorAll('.cat-btn')) {
  catBtn.addEventListener('click', () => {
    activeCategory = catBtn.dataset.category || 'all'
    for (const btn of document.querySelectorAll('.cat-btn')) {
      btn.setAttribute('aria-pressed', btn === catBtn ? 'true' : 'false')
    }
    void loadItems()
  })
}

itemList.addEventListener('click', (event) => {
  const row = event.target.closest('.vault-row')
  if (!row) return
  void selectItem(row.dataset.itemId)
})

itemList.addEventListener('keydown', (event) => {
  if (items.length === 0) return
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  event.preventDefault()
  const idx = items.findIndex((item) => item.id === activeId)
  const nextIdx =
    event.key === 'ArrowDown'
      ? Math.min(items.length - 1, idx + 1)
      : Math.max(0, idx <= 0 ? 0 : idx - 1)
  if (items[nextIdx]) {
    void selectItem(items[nextIdx].id)
  }
})

detailRevealBtn.addEventListener('click', async () => {
  if (!activeId) return
  if (passwordRevealed) {
    hideRevealedSecrets(true)
    return
  }

  const targetId = activeId
  const revision = viewRevision
  const secretRes = await invokeVault('getSecret', { id: targetId })
  if (revision !== viewRevision || activeId !== targetId) return
  if (!secretRes.success) {
    if (secretRes.code === 'VAULT_LOCKED') {
      await refreshStatus()
      return
    }
    showToast(secretRes.reason || '读取条目详情失败')
    return
  }

  const summary = items.find((item) => item.id === targetId)
  if (!summary) return
  activeSecret = secretRes.secret
  passwordRevealed = true
  renderDetail(summary, activeSecret)
  startRevealAutoHide()
})

detailFavoriteBtn.addEventListener('click', async () => {
  if (!activeId) return
  const res = await invokeVault('toggleFavorite', { id: activeId })
  if (!res.success) {
    showToast(res.reason || '操作失败')
    return
  }
  await loadItems()
})

detailEditBtn.addEventListener('click', async () => {
  const current = items.find((item) => item.id === activeId)
  if (!current) return
  if (!activeSecret || activeSecret.id !== current.id) {
    const revision = viewRevision
    const secretRes = await invokeVault('getSecret', { id: current.id })
    if (revision !== viewRevision || activeId !== current.id) return
    if (!secretRes.success) {
      showToast(secretRes.reason || '读取条目详情失败')
      return
    }
    activeSecret = secretRes.secret
  }
  openItemModal(current)
})

detailDeleteBtn.addEventListener('click', () => openConfirmModal('delete-item'))

/**
 * 展示保护复制的结果，必要时刷新锁定界面。
 * @param {object} res 主进程返回的复制结果。
 * @returns {Promise<void>} 提示完成后结束的 Promise。
 */
async function reportCopyResult(res) {
  if (!res.success) {
    if (res.code === 'VAULT_LOCKED') {
      await refreshStatus()
      return
    }
    showToast(res.reason || '复制失败')
    return
  }
  if (res.autoClearSeconds > 0) {
    showToast(`已安全复制，${res.autoClearSeconds} 秒后自动清空剪贴板`)
  } else {
    showToast('已复制到剪贴板')
  }
}

for (const copyBtn of document.querySelectorAll('[data-copy-field]')) {
  copyBtn.addEventListener('click', async () => {
    if (!activeId) return
    const res = await invokeVault('copyField', { id: activeId, field: copyBtn.dataset.copyField })
    await reportCopyResult(res)
  })
}

/**
 * 拦截浏览器对敏感字段的原生复制，并将工作台选中的文本交给保护适配器。
 * @param {ClipboardEvent} event 浏览器发出的复制或剪切事件。
 * @returns {void} 无返回值。
 */
function protectClipboardSelection(event) {
  const target = event.target
  if ([setupPassword, setupConfirm, unlockPassword, cpCurrent, cpNew, cpConfirm].includes(target)) {
    event.preventDefault()
    showToast('主密码输入框禁用复制和剪切')
    return
  }

  const selection = window.getSelection()
  const fromDetail = selection?.rangeCount && selection.getRangeAt(0).intersectsNode(detailContent)
  const fromEditor = target instanceof HTMLElement && itemForm.contains(target)
  if (!fromDetail && !fromEditor) return

  // 浏览器原生写入缺少系统排除标记，剪切也不能在写入成功前移除输入。
  event.preventDefault()
  if (event.type === 'cut') {
    showToast('请先复制选中的内容，再删除原文')
    return
  }
  if (target instanceof HTMLInputElement && target.type === 'password') return
  const text =
    fromEditor && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
      ? target.value.slice(target.selectionStart ?? 0, target.selectionEnd ?? 0)
      : selection?.toString()
  if (text) void invokeVault('copySelection', { text }).then(reportCopyResult)
}

document.addEventListener('copy', protectClipboardSelection)
document.addEventListener('cut', protectClipboardSelection)

toggleGeneratorBtn.addEventListener('click', () => {
  const nextOpen = generatorPanel.hidden
  generatorPanel.hidden = !nextOpen
  toggleGeneratorBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false')
})

genLength.addEventListener('input', () => {
  genLengthVal.textContent = genLength.value
})

/**
 * 为当前编辑会话生成密码。
 * @returns {Promise<void>} 处理生成结果后结束的 Promise。
 */
async function generateItemPassword() {
  const revision = itemDialogRevision
  setFormError(itemFormError, '')
  const res = await invokeVault('generatePassword', {
    length: Number(genLength.value),
    uppercase: genUpper.checked,
    lowercase: genLower.checked,
    numbers: genNum.checked,
    symbols: genSym.checked,
    excludeAmbiguous: genAmbig.checked
  })
  // 避免迟到的生成密码回填进已关闭或重新打开的表单。
  if (revision !== itemDialogRevision || !itemDialog.open) return
  if (!res.success) {
    setFormError(itemFormError, res.reason || '生成密码失败')
    return
  }
  itemPassword.value = res.password
  setPasswordVisibility(itemPassword, itemPasswordToggle, true)
}

/**
 * 保存当前已核对的表单数据，成功后销毁草稿。
 * @param {SubmitEvent} event 条目表单提交事件。
 * @returns {Promise<void>} 保存结果已处理时结束的 Promise。
 */
async function submitItem(event) {
  event.preventDefault()
  if (!itemDialog.open || !currentStatus?.unlocked || itemSubmitBtn.disabled) return
  setFormError(itemFormError, '')
  const title = itemTitle.value.trim()
  if (!title) {
    setFormError(itemFormError, '请输入条目名称')
    itemTitle.focus()
    return
  }

  const tags = itemTags.value
    .split(/[,，]/)
    .map((tag) => tag.trim())
    .filter(Boolean)

  // 仅提交表单中的可保存字段，不发送导入识别结果或候选标识。
  const payload = {
    title,
    category: itemCategory.value,
    username: itemUsername.value.trim(),
    password: itemPassword.value,
    url: itemUrl.value.trim(),
    totpSecret: itemTotp.value.trim(),
    tags,
    notes: itemNotes.value,
    favorite: itemFavorite.checked
  }

  const revision = itemDialogRevision
  const currentView = viewRevision
  const itemId = editingItemId
  itemSubmitBtn.disabled = true
  try {
    const res = itemId
      ? await invokeVault('update', { id: itemId, ...payload })
      : await invokeVault('create', payload)
    if (revision !== itemDialogRevision || !itemDialog.open) {
      // 已发出的保存仍可能成功，刷新同一解锁会话的列表但不触碰新草稿。
      if (res.success && currentView === viewRevision) await loadItems()
      return
    }
    if (!res.success) {
      setFormError(itemFormError, res.reason || '保存条目失败')
      return
    }
    const savedId = res.item?.id
    clearItemDraft()
    itemDialog.close('saved')
    if (savedId) activeId = savedId
    await loadItems()
    if (currentView === viewRevision) showToast(itemId ? '条目已更新' : '条目已加密保存')
  } catch {
    if (revision === itemDialogRevision && itemDialog.open) {
      setFormError(itemFormError, '保存条目失败，请重试')
    }
  } finally {
    if (revision === itemDialogRevision) itemSubmitBtn.disabled = false
  }
}

genApplyBtn.addEventListener('click', generateItemPassword)
itemForm.addEventListener('submit', submitItem)

settingWindowsEnabled.addEventListener('change', () => {
  settingWindowsAutoprompt.disabled = !settingWindowsEnabled.checked
  if (!settingWindowsEnabled.checked) {
    settingWindowsAutoprompt.checked = false
  }
})

settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  setFormError(settingsError, '')
  const res = await invokeVault('updateSettings', {
    windowsUnlockEnabled: settingWindowsEnabled.checked,
    autoPromptWindowsUnlock: settingWindowsAutoprompt.checked,
    lockOnHide: settingLockOnHide.checked,
    autoLockMinutes: Number(settingAutolock.value),
    clipboardClearSeconds: Number(settingClipboardClear.value)
  })
  if (!res.success) {
    setFormError(settingsError, res.reason || '保存设置失败')
    return
  }
  currentStatus = res.status
  updateFooterWindowsBadge(res.status.windowsAuth)
  settingsDialog.close('saved')
  showToast('安全策略已更新')
})

changePasswordForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  setFormError(cpError, '')
  cpSuccess.hidden = true

  const res = await invokeVault('changeMasterPassword', {
    currentPassword: cpCurrent.value,
    newPassword: cpNew.value,
    confirmPassword: cpConfirm.value
  })
  if (!res.success) {
    setFormError(cpError, res.reason || '修改主密码失败')
    return
  }
  cpCurrent.value = ''
  cpNew.value = ''
  cpConfirm.value = ''
  cpSuccess.textContent = '主密码已更新'
  cpSuccess.hidden = false
})

confirmForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  setFormError(confirmError, '')

  if (confirmMode === 'delete-item') {
    if (!activeId) return
    const res = await invokeVault('delete', { id: activeId })
    if (!res.success) {
      setFormError(confirmError, res.reason || '删除失败')
      return
    }
    confirmDialog.close('confirmed')
    activeId = null
    activeSecret = null
    await loadItems()
    showToast('条目已删除')
    return
  }

  if (confirmMode === 'reset-vault') {
    const res = await invokeVault('resetVault', { confirmText: confirmTextInput.value.trim() })
    if (!res.success) {
      setFormError(confirmError, res.reason || '重置密码箱失败')
      confirmTextInput.focus()
      return
    }
    confirmDialog.close('confirmed')
    await renderByStatus(res.status)
  }
})

// 快捷键支持，且遵循 IME 组合输入保护规则。
document.addEventListener('keydown', (event) => {
  if (event.isComposing) return
  const mod = event.ctrlKey || event.metaKey
  if (!mod) return

  if (!vaultScreen.hidden) {
    if (event.key.toLowerCase() === 'k') {
      event.preventDefault()
      vaultSearch.focus()
      vaultSearch.select()
    } else if (event.key.toLowerCase() === 'n') {
      event.preventDefault()
      openItemModal(null)
    } else if (event.key.toLowerCase() === 'l') {
      event.preventDefault()
      lockNowBtn.click()
    }
  } else if (!lockScreen.hidden && event.key.toLowerCase() === 'w' && !windowsUnlockBox.hidden) {
    event.preventDefault()
    void triggerWindowsUnlock()
  }
})

window.addEventListener('blur', () => {
  if (passwordRevealed || activeSecret) {
    hideRevealedSecrets(true)
  }
})

// 监听宿主广播的锁定事件（空闲超时、隐藏自动锁、系统锁屏）并同步清理前端内存。
window.passwordVault.onLocked(() => {
  // 先移除明文视图，系统认证可用性探测可在后台完成。
  if (!currentStatus?.unlocked) wipeClientSecrets()
  if (currentStatus?.initialized) {
    void renderByStatus({ ...currentStatus, unlocked: false })
  }
  void refreshStatus()
})

window.passwordVault.onPasteHidden(resetPasteFill)

if (window.ztools?.onPluginEnter) {
  window.ztools.onPluginEnter(() => {
    void refreshStatus(true)
  })
}

void refreshStatus()
