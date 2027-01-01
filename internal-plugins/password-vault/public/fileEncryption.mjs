import { createMemoryEditorController, MEMORY_EDITOR_LANGUAGES } from './memoryEditorView.mjs'

const AUTO_PASSWORD_OPTIONS = {
  length: 24,
  uppercase: true,
  lowercase: true,
  numbers: true,
  symbols: true,
  excludeAmbiguous: false
}
const MAX_PROTECTED_COPY_CHARS = 16_384

/**
 * 将时间戳格式化为紧凑的中文相对或日期时间文本。
 * @param {number} timestampMs 毫秒时间戳。
 * @returns {string} 适合列表展示的时间文案。
 */
function formatRecentTime(timestampMs) {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return ''
  const diffMs = Date.now() - timestampMs
  if (diffMs >= 0 && diffMs < 60_000) return '刚刚'
  if (diffMs >= 0 && diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`
  const date = new Date(timestampMs)
  const now = new Date()
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return `今天 ${hh}:${mm}`
  }
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${month}-${day} ${hh}:${mm}`
}

/**
 * 格式化当前本地时分秒，用于原位保存后的状态反馈。
 * @returns {string} HH:mm:ss 格式的时间文本。
 */
function formatNowClock() {
  const now = new Date()
  return [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((num) => String(num).padStart(2, '0'))
    .join(':')
}

/**
 * 装配密码箱内的离线文件加密 / 解密对话框、最近文件列表与 CodeMirror 6 内存编辑窗口。
 * @param {(operation: string, payload?: object) => Promise<object>} invoke 密码箱 IPC 调用。
 * @param {() => boolean} isUnlocked 当前是否为已解锁会话。
 * @param {(item: object) => Promise<void> | void} [onItemCreated] 加密后自动新增密码项时的刷新回调。
 * @param {(text: string) => void} [onNotify] 操作完成后向工作台显示提示的回调。
 * @returns {() => void} 清除文件授权、内存会话与密码输入的回调。
 */
export function setupFileEncryption(invoke, isUnlocked, onItemCreated, onNotify) {
  const dialog = document.getElementById('file-encryption-dialog')
  const form = document.getElementById('file-encryption-form')
  const open = document.getElementById('file-encryption-btn')
  const mode = document.getElementById('file-encryption-mode')
  const tabEncrypt = document.getElementById('file-encryption-tab-encrypt')
  const tabDecrypt = document.getElementById('file-encryption-tab-decrypt')
  const recentBadge = document.getElementById('file-encryption-recent-badge')
  const recentSection = document.getElementById('file-encryption-recent-section')
  const recentList = document.getElementById('file-encryption-recent-list')
  const recentClearBtn = document.getElementById('file-encryption-recent-clear')
  const choose = document.getElementById('file-encryption-choose')
  const name = document.getElementById('file-encryption-name')
  const dirHint = document.getElementById('file-encryption-dir')
  const vaultSuggest = document.getElementById('file-encryption-vault-suggest')
  const vaultSuggestText = document.getElementById('file-encryption-vault-suggest-text')
  const vaultSuggestBtn = document.getElementById('file-encryption-vault-suggest-btn')
  const decryptModeField = document.getElementById('file-encryption-decrypt-mode')
  const decryptDiskRadio = document.getElementById('file-encryption-decrypt-disk')
  const decryptMemoryRadio = document.getElementById('file-encryption-decrypt-memory')
  const decryptSourceField = document.getElementById('file-encryption-decrypt-source')
  const decryptManualRadio = document.getElementById('file-encryption-decrypt-manual')
  const decryptVaultRadio = document.getElementById('file-encryption-decrypt-vault')
  const passwordModeField = document.getElementById('file-encryption-password-mode')
  const manualRadio = document.getElementById('file-encryption-password-manual')
  const autoRadio = document.getElementById('file-encryption-password-auto')
  const passwordField = document.getElementById('file-encryption-password-field')
  const regenerate = document.getElementById('file-encryption-regenerate')
  const password = document.getElementById('file-encryption-password')
  const passwordToggle = document.getElementById('file-encryption-password-toggle')
  const copyBtn = document.getElementById('file-encryption-copy')
  const passwordHint = document.getElementById('file-encryption-password-hint')
  const vaultField = document.getElementById('file-encryption-vault-field')
  const vaultFilter = document.getElementById('file-encryption-vault-filter')
  const vaultItemSelect = document.getElementById('file-encryption-vault-item')
  const confirmField = document.getElementById('file-encryption-confirm-field')
  const confirm = document.getElementById('file-encryption-confirm')
  const saveItemField = document.getElementById('file-encryption-save-item-field')
  const saveItem = document.getElementById('file-encryption-save-item')
  const submit = document.getElementById('file-encryption-submit')
  const message = document.getElementById('file-encryption-message')

  const memoryDialog = document.getElementById('memory-editor-dialog')
  const memoryForm = document.getElementById('memory-editor-form')
  const memoryTitle = document.getElementById('memory-editor-title')
  const memoryDirtyBadge = document.getElementById('memory-editor-dirty')
  const memoryReadOnlyBadge = document.getElementById('memory-editor-readonly-badge')
  const memoryFindBtn = document.getElementById('memory-editor-find-btn')
  const memoryReadOnlyBtn = document.getElementById('memory-editor-readonly-btn')
  const memoryWrapBtn = document.getElementById('memory-editor-wrap-btn')
  const memoryLangSelect = document.getElementById('memory-editor-lang-select')
  const memorySearchCount = document.getElementById('memory-editor-search-count')
  const memoryStats = document.getElementById('memory-editor-stats')
  const memoryHost = document.getElementById('memory-editor-host')
  const memoryMessage = document.getElementById('memory-editor-message')
  const memoryDiscardNote = document.getElementById('memory-editor-discard-note')
  const memorySaveAsBtn = document.getElementById('memory-editor-save-as-btn')
  const memoryDiscardBtn = document.getElementById('memory-editor-discard-btn')
  const memoryCancelBtn = document.getElementById('memory-editor-cancel-btn')
  const memoryCloseXBtn = document.getElementById('memory-editor-close-x')
  const memorySaveKeepBtn = document.getElementById('memory-editor-save-keep-btn')
  const memorySaveBtn = document.getElementById('memory-editor-save-btn')

  // 初始化内存编辑器语言下拉选项。
  for (const lang of MEMORY_EDITOR_LANGUAGES) {
    const opt = document.createElement('option')
    opt.value = lang.id
    opt.textContent = lang.label
    memoryLangSelect.appendChild(opt)
  }

  let revision = 0
  let passwordRevision = 0
  let vaultListRevision = 0
  let recentListRevision = 0
  let busy = false
  let generating = false
  let selected = false
  let selectedFileName = ''
  let selectedDirHint = ''
  let selectedRecentId = ''
  let pendingRecentVaultItemId = ''
  let vaultItems = []
  let vaultItemsLoaded = false
  let recentFiles = []

  let memorySessionId = ''
  let memoryFileName = ''
  let memoryOriginalContent = ''
  let memorySaving = false
  let memorySaveMode = 'close'
  let memoryDiscardPrompted = false
  let memoryReadOnly = false
  let memoryLineWrap = true
  let memoryConflict = false
  let memoryCursorLine = 1
  let memoryCursorCol = 1
  let memoryLineCount = 0
  let memoryCharCount = 0

  /**
   * 拦截内存编辑器复制与剪切，统一走密码箱受保护剪贴板。
   * @param {{ type: 'copy' | 'cut', text: string, applyCut: () => void }} payload 选区与剪切提交回调。
   * @returns {Promise<void>} 剪贴板处理完成后的 Promise。
   */
  async function handleMemoryClipboardAction(payload) {
    if (!payload?.text || !memorySessionId || !isUnlocked()) return
    if (payload.text.length > MAX_PROTECTED_COPY_CHARS) {
      setMemoryMessage('单次复制内容超过 16 KB 上限，请分段复制。', true)
      return
    }
    const targetSessionId = memorySessionId
    try {
      const res = await invoke('copySelection', { text: payload.text })
      if (!memoryDialog.open || memorySessionId !== targetSessionId) return
      if (!res.success) {
        setMemoryMessage(res.reason || '剪贴板写入失败。', true)
        return
      }
      if (payload.type === 'cut' && !memoryReadOnly && !memorySaving) {
        payload.applyCut()
      }
      setMemoryMessage(
        res.autoClearSeconds > 0
          ? `已复制选中内容（${res.autoClearSeconds} 秒后自动清空剪贴板）`
          : '已复制选中内容。'
      )
    } catch {
      if (memoryDialog.open && memorySessionId === targetSessionId) {
        setMemoryMessage('剪贴板写入失败。', true)
      }
    }
  }

  const memoryEditor = createMemoryEditorController(memoryHost, {
    onChange(snapshot) {
      memoryLineCount = snapshot.lines
      memoryCharCount = snapshot.chars
      memoryCursorLine = snapshot.line
      memoryCursorCol = snapshot.column
      updateSearchCountBadge(snapshot.search)
      if (snapshot.docChanged) {
        if (memoryMessage.classList.contains('form-error')) setMemoryMessage('')
        if (memoryDiscardPrompted && !isMemoryDirty()) resetMemoryDiscardPrompt()
      }
      updateMemoryEditorState()
    },
    onClipboard(payload) {
      void handleMemoryClipboardAction(payload)
    },
    onSaveKeepOpen() {
      void saveMemoryEditor(undefined, { keepOpen: true })
    },
    onSaveAndClose() {
      void saveMemoryEditor(undefined, { keepOpen: false })
    }
  })

  /**
   * 判断当前是否处于加密模式下的自动生成密码方式。
   * @returns {boolean} 处于自动生成密码模式时返回 true。
   */
  function isAutoPasswordMode() {
    return mode.value === 'encrypt' && autoRadio.checked
  }

  /**
   * 判断当前是否处于解密模式且选择从密码箱导入密码。
   * @returns {boolean} 从密码箱导入解密密码时返回 true。
   */
  function isDecryptVaultMode() {
    return mode.value === 'decrypt' && decryptVaultRadio.checked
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
   * 同步顶部加密/解密分段标签与隐藏 select 桥接状态。
   * @returns {void} 无返回值。
   */
  function syncModeTabs() {
    const encrypt = mode.value === 'encrypt'
    tabEncrypt.setAttribute('aria-selected', String(encrypt))
    tabDecrypt.setAttribute('aria-selected', String(!encrypt))
    tabEncrypt.disabled = busy
    tabDecrypt.disabled = busy
    const count = recentFiles.length
    recentBadge.textContent = String(count)
    recentBadge.hidden = count === 0
  }

  /**
   * 渲染解密模式下的最近加密/解密文件列表。
   * @returns {void} 无返回值。
   */
  function renderRecentFiles() {
    const decrypt = mode.value === 'decrypt'
    recentList.replaceChildren()
    recentSection.hidden = !decrypt || recentFiles.length === 0
    recentClearBtn.hidden = recentFiles.length === 0
    recentClearBtn.disabled = busy
    syncModeTabs()
    if (recentSection.hidden) return

    for (const file of recentFiles) {
      const row = document.createElement('li')
      row.className = 'recent-file-row'

      const pickBtn = document.createElement('button')
      pickBtn.type = 'button'
      pickBtn.className = `recent-file-item${file.exists ? '' : ' is-missing'}`
      pickBtn.dataset.recentId = file.id
      pickBtn.disabled = busy
      if (selected && selectedRecentId === file.id) {
        pickBtn.setAttribute('aria-current', 'true')
      }

      const top = document.createElement('div')
      top.className = 'recent-file-top'

      const nameSpan = document.createElement('span')
      nameSpan.className = 'recent-file-name'
      nameSpan.textContent = file.name
      nameSpan.title = file.name

      const tagSpan = document.createElement('span')
      tagSpan.className = 'recent-file-tag'
      if (!file.exists) {
        tagSpan.dataset.kind = 'missing'
        tagSpan.textContent = '文件缺失'
      } else if (file.lastAction === 'encrypt') {
        tagSpan.dataset.kind = 'memory'
        tagSpan.textContent = '新加密'
      } else if (file.lastMode === 'memory') {
        tagSpan.dataset.kind = 'memory'
        tagSpan.textContent = '内存'
      } else {
        tagSpan.dataset.kind = 'disk'
        tagSpan.textContent = '另存'
      }

      top.append(nameSpan, tagSpan)

      const meta = document.createElement('div')
      meta.className = 'recent-file-meta'

      const dirSpan = document.createElement('span')
      dirSpan.className = 'recent-file-dir'
      dirSpan.textContent = file.dirHint
      dirSpan.title = file.dirHint

      const timeSpan = document.createElement('span')
      timeSpan.className = 'recent-file-time'
      timeSpan.textContent = formatRecentTime(file.lastOpenedAt)

      meta.append(dirSpan, timeSpan)
      pickBtn.append(top, meta)

      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'recent-file-remove'
      removeBtn.dataset.removeRecentId = file.id
      removeBtn.disabled = busy
      removeBtn.setAttribute('aria-label', `从最近记录移除 ${file.name}`)
      removeBtn.title = '移除记录'
      removeBtn.textContent = '×'

      row.append(pickBtn, removeBtn)
      recentList.appendChild(row)
    }
  }

  /**
   * 从主进程拉取已加密保存的最近加密/解密文件列表。
   * @returns {Promise<void>} 列表刷新完成后的 Promise。
   */
  async function loadRecentFiles() {
    if (!isUnlocked()) return
    const request = ++recentListRevision
    try {
      const result = await invoke('listRecentEncryptedFiles')
      if (request !== recentListRevision || !isUnlocked()) return
      if (result.success && Array.isArray(result.files)) {
        recentFiles = result.files
        if (selectedRecentId && !recentFiles.some((item) => item.id === selectedRecentId)) {
          selectedRecentId = ''
        }
        renderRecentFiles()
      }
    } catch {
      // 拉取最近文件失败时不影响手动选择文件。
    }
  }

  /**
   * 计算密码箱条目与当前待解密文件名的匹配权重。
   * @param {object} item 密码箱条目摘要。
   * @param {string} fileName 当前选中的文件名。
   * @returns {number} 匹配分值（3 精确标题，2 标题包含文件名，1 文件加密标签，0 无关）。
   */
  function getMatchScore(item, fileName) {
    const targetName = fileName.trim().toLowerCase()
    const title = typeof item.title === 'string' ? item.title.trim().toLowerCase() : ''
    if (targetName) {
      if (title === `文件加密：${targetName}`) return 3
      if (title.includes(targetName)) return 2
    }
    if (Array.isArray(item.tags) && item.tags.includes('文件加密')) return 1
    return 0
  }

  /**
   * 判断密码箱条目是否匹配当前筛选词（仅匹配非敏感元数据）。
   * @param {object} item 密码箱条目摘要。
   * @param {string} query 小写筛选关键字。
   * @returns {boolean} 匹配时返回 true。
   */
  function matchesVaultFilter(item, query) {
    if (!query) return true
    const haystack = [
      item.title || '',
      item.username || '',
      ...(Array.isArray(item.tags) ? item.tags : [])
    ]
      .join('\n')
      .toLowerCase()
    return query.split(/\s+/).every((part) => haystack.includes(part))
  }

  /**
   * 渲染解密密码来源的密码箱下拉列表，并优先推荐与当前文件匹配的条目。
   * @param {string} [preferredId] 需要优先选中的条目 ID。
   * @returns {void} 无返回值。
   */
  function renderVaultItemOptions(preferredId) {
    const previousId = preferredId ?? vaultItemSelect.value
    const query = vaultFilter.value.trim().toLowerCase()
    const fileName = selected ? selectedFileName : ''
    const ranked = vaultItems
      .filter((item) => matchesVaultFilter(item, query))
      .map((item, index) => ({ item, index, score: getMatchScore(item, fileName) }))
      .sort((a, b) => b.score - a.score || a.index - b.index)

    vaultItemSelect.replaceChildren()
    if (!ranked.length) {
      const emptyOpt = document.createElement('option')
      emptyOpt.value = ''
      emptyOpt.disabled = true
      emptyOpt.selected = true
      emptyOpt.textContent = vaultItems.length ? '未匹配到密码条目' : '密码箱暂无可用密码条目'
      vaultItemSelect.appendChild(emptyOpt)
      return
    }

    for (const { item, score } of ranked) {
      const opt = document.createElement('option')
      opt.value = item.id
      const suffix = item.username ? `（${item.username}）` : ''
      opt.textContent = score >= 2 ? `★ ${item.title}（匹配当前文件）` : `${item.title}${suffix}`
      vaultItemSelect.appendChild(opt)
    }

    const hasPrevious = previousId && ranked.some(({ item }) => item.id === previousId)
    if (hasPrevious && !preferredId && ranked[0].score < 2) {
      vaultItemSelect.value = previousId
    } else if (preferredId && ranked.some(({ item }) => item.id === preferredId)) {
      vaultItemSelect.value = preferredId
    } else {
      vaultItemSelect.value = ranked[0].item.id
    }
  }

  /**
   * 应用最近文件记忆的关联密码箱条目（仅当该条目仍存在于密码箱时生效）。
   * @param {string} vaultItemId 最近记录关联的条目 ID。
   * @returns {boolean} 成功选中密码箱条目时返回 true。
   */
  function applyRememberedVaultItem(vaultItemId) {
    if (!vaultItemId || mode.value !== 'decrypt') return false
    const matched = vaultItems.some((item) => item.id === vaultItemId)
    if (!matched) return false
    decryptManualRadio.checked = false
    decryptVaultRadio.checked = true
    password.value = ''
    setPasswordShown(false)
    renderVaultItemOptions(vaultItemId)
    return true
  }

  /**
   * 根据已选待解密文件更新「从密码箱直接导入」快捷推荐条。
   * @returns {void} 无返回值。
   */
  function updateVaultSuggestion() {
    if (mode.value !== 'decrypt' || !selected || decryptVaultRadio.checked) {
      vaultSuggest.hidden = true
      vaultSuggestBtn.dataset.itemId = ''
      return
    }
    const best = vaultItems
      .map((item) => ({ item, score: getMatchScore(item, selectedFileName) }))
      .filter((entry) => entry.score >= 2)
      .sort((a, b) => b.score - a.score)[0]
    if (!best) {
      vaultSuggest.hidden = true
      vaultSuggestBtn.dataset.itemId = ''
      return
    }
    vaultSuggestText.textContent = `检测到匹配密码项「${best.item.title}」`
    vaultSuggestBtn.dataset.itemId = best.item.id
    vaultSuggest.hidden = false
  }

  /**
   * 从主进程拉取含密码的条目摘要列表，用于解密时导入密码。
   * @returns {Promise<void>} 列表同步完成后的 Promise。
   */
  async function loadVaultPasswordItems() {
    if (!isUnlocked()) return
    const request = ++vaultListRevision
    try {
      const result = await invoke('list', { query: '', category: 'all', environment: 'all' })
      if (request !== vaultListRevision || !dialog.open || !isUnlocked()) return
      if (result.success && Array.isArray(result.items)) {
        vaultItems = result.items.filter((item) => item && item.hasPassword === true)
        vaultItemsLoaded = true
        if (pendingRecentVaultItemId) {
          const rememberedId = pendingRecentVaultItemId
          pendingRecentVaultItemId = ''
          if (!applyRememberedVaultItem(rememberedId)) renderVaultItemOptions()
        } else {
          renderVaultItemOptions()
        }
        updateVaultSuggestion()
        render()
      }
    } catch {
      // 拉取摘要失败时允许用户继续使用手动输入密码解密。
    }
  }

  /**
   * 同步当前模式下的字段可用性、提示文案与按钮状态。
   * @returns {void} 无返回值。
   */
  function render() {
    const encrypt = mode.value === 'encrypt'
    const auto = isAutoPasswordMode()
    const useVault = isDecryptVaultMode()
    mode.disabled = busy
    choose.disabled = busy

    syncModeTabs()
    renderRecentFiles()

    dirHint.textContent = selected ? selectedDirHint : ''
    dirHint.title = selected ? selectedDirHint : ''
    dirHint.hidden = !selected || !selectedDirHint

    decryptModeField.hidden = encrypt
    decryptDiskRadio.disabled = busy || encrypt
    decryptMemoryRadio.disabled = busy || encrypt
    decryptSourceField.hidden = encrypt
    decryptManualRadio.disabled = busy || encrypt
    decryptVaultRadio.disabled = busy || encrypt

    passwordModeField.hidden = !encrypt
    manualRadio.disabled = busy || !encrypt
    autoRadio.disabled = busy || !encrypt
    regenerate.hidden = !auto
    regenerate.disabled = busy || generating
    copyBtn.hidden = !auto
    copyBtn.disabled = busy || generating || !password.value

    passwordField.hidden = useVault
    password.disabled = busy || generating || useVault
    password.required = !useVault
    password.readOnly = auto
    password.autocomplete = encrypt ? 'new-password' : 'current-password'
    passwordToggle.disabled = busy || generating || useVault

    const hasVaultSelection = Boolean(vaultItemSelect.value)
    vaultField.hidden = !useVault
    vaultFilter.disabled = busy || !useVault
    vaultItemSelect.disabled = busy || !useVault || !hasVaultSelection

    confirm.disabled = busy || !encrypt || auto
    confirm.required = encrypt && !auto
    confirmField.hidden = !encrypt || auto
    saveItemField.hidden = !encrypt
    saveItem.disabled = busy || !encrypt

    // 根据加解密模式、密码生成方式和自动入库选项动态切换指引提示。
    if (!encrypt) {
      passwordHint.textContent = decryptMemoryRadio.checked
        ? '解密后的文本仅在内存中编辑，支持查找替换与语法高亮，保存时自动加密回写原文件。'
        : '请输入加密该文件时设置的独立文件密码。'
    } else if (auto && saveItem.checked) {
      passwordHint.textContent = '已自动生成高强度随机密码，加密成功后将自动保存到密码箱。'
    } else if (auto) {
      passwordHint.textContent =
        '已自动生成高强度随机密码；未勾选自动添加密码项，请先复制保存以免丢失。'
    } else {
      passwordHint.textContent = '至少 12 个字符；文件密码单独设置，换设备后也可以用它解密。'
    }

    updateVaultSuggestion()

    submit.disabled =
      busy ||
      generating ||
      !selected ||
      (auto && !password.value) ||
      (useVault && !hasVaultSelection)
    if (encrypt) submit.textContent = '加密并保存'
    else submit.textContent = decryptMemoryRadio.checked ? '解密并编辑' : '解密并保存'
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
    vaultListRevision++
    if (selected || busy) void invoke('cancelFileEncryption').catch(() => {})
    busy = false
    generating = false
    selected = false
    selectedFileName = ''
    selectedDirHint = ''
    selectedRecentId = ''
    pendingRecentVaultItemId = ''
    manualRadio.checked = true
    autoRadio.checked = false
    decryptDiskRadio.checked = true
    decryptMemoryRadio.checked = false
    decryptManualRadio.checked = true
    decryptVaultRadio.checked = false
    saveItem.checked = false
    vaultFilter.value = ''
    vaultSuggest.hidden = true
    vaultSuggestBtn.dataset.itemId = ''
    name.textContent = '尚未选择文件'
    dirHint.textContent = ''
    dirHint.hidden = true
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
   * 切换文件加解密模式并同步预加载最近文件与密码箱条目摘要。
   * @param {'encrypt' | 'decrypt'} nextMode 目标模式。
   * @returns {void} 无返回值。
   */
  function switchMode(nextMode) {
    if (busy || mode.value === nextMode) return
    mode.value = nextMode
    reset()
    if (nextMode === 'decrypt') {
      void loadVaultPasswordItems()
      void loadRecentFiles()
    }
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
   * 在解密时切换密码来源（手动输入或从密码箱导入）。
   * @returns {void} 无返回值。
   */
  function handleDecryptSourceChange() {
    clearError()
    password.value = ''
    setPasswordShown(false)
    if (decryptVaultRadio.checked) {
      if (!vaultItemsLoaded) void loadVaultPasswordItems()
      else renderVaultItemOptions()
      render()
      vaultItemSelect.focus()
    } else {
      render()
      password.focus()
    }
  }

  /**
   * 设置内存编辑器提示文案与错误样式。
   * @param {string} text 提示内容。
   * @param {boolean} [failed=false] 是否标红展示错误。
   * @returns {void} 无返回值。
   */
  function setMemoryMessage(text, failed = false) {
    memoryMessage.textContent = text
    memoryMessage.classList.toggle('form-error', failed)
  }

  /**
   * 更新内存编辑器工具栏中的搜索命中计数徽章。
   * @param {{ open: boolean, query: string, valid: boolean, total: number, activeIndex: number, capped: boolean }} searchState 当前搜索状态。
   * @returns {void} 无返回值。
   */
  function updateSearchCountBadge(searchState) {
    if (!searchState || !searchState.open || !searchState.query) {
      memorySearchCount.hidden = true
      memorySearchCount.textContent = ''
      delete memorySearchCount.dataset.empty
      return
    }
    memorySearchCount.hidden = false
    if (!searchState.valid) {
      memorySearchCount.dataset.empty = 'true'
      memorySearchCount.textContent = '正则无效'
      return
    }
    if (searchState.total === 0) {
      memorySearchCount.dataset.empty = 'true'
      memorySearchCount.textContent = '无匹配'
      return
    }
    memorySearchCount.dataset.empty = 'false'
    const totalLabel = searchState.capped ? '10000+' : String(searchState.total)
    memorySearchCount.textContent = `匹配 ${searchState.activeIndex || 1} / ${totalLabel}`
  }

  /**
   * 判断内存编辑区内容是否相对最近一次保存基准发生变化。
   * @returns {boolean} 存在未保存修改时返回 true。
   */
  function isMemoryDirty() {
    return Boolean(memorySessionId) && memoryEditor.getValue() !== memoryOriginalContent
  }

  /**
   * 重置内存编辑器的“未保存放弃修改”二次确认状态。
   * @returns {void} 无返回值。
   */
  function resetMemoryDiscardPrompt() {
    memoryDiscardPrompted = false
    memoryDiscardNote.dataset.visible = 'false'
    memoryDiscardBtn.hidden = true
  }

  /**
   * 同步内存编辑器的脏状态标记、统计信息、工具栏按钮状态与 Esc 拦截策略。
   * @returns {void} 无返回值。
   */
  function updateMemoryEditorState() {
    const dirty = isMemoryDirty()
    memoryDirtyBadge.hidden = !dirty
    memoryReadOnlyBadge.hidden = !memoryReadOnly
    memoryReadOnlyBtn.setAttribute('aria-pressed', String(memoryReadOnly))
    memoryWrapBtn.setAttribute('aria-pressed', String(memoryLineWrap))
    memoryStats.textContent = `行 ${memoryCursorLine}, 列 ${memoryCursorCol} · ${memoryLineCount} 行 · ${memoryCharCount} 字符`
    memoryDialog.setAttribute('closedby', dirty || memorySaving ? 'none' : 'closerequest')

    memoryFindBtn.disabled = memorySaving
    memoryReadOnlyBtn.disabled = memorySaving
    memoryWrapBtn.disabled = memorySaving
    memoryLangSelect.disabled = memorySaving
    memorySaveAsBtn.disabled = memorySaving || !memorySessionId
    memorySaveAsBtn.classList.toggle('is-highlighted', memoryConflict)
    memorySaveKeepBtn.disabled = memorySaving || !memorySessionId
    memorySaveBtn.disabled = memorySaving || !memorySessionId
    memoryCancelBtn.disabled = memorySaving
    memoryCloseXBtn.disabled = memorySaving
    memoryDiscardBtn.disabled = memorySaving

    memorySaveKeepBtn.textContent = memorySaving && memorySaveMode === 'keep' ? '正在保存…' : '保存'
    memorySaveBtn.textContent =
      memorySaving && memorySaveMode === 'close' ? '正在加密回写…' : '保存并退出'
    memorySaveAsBtn.textContent =
      memorySaving && memorySaveMode === 'save-as' ? '正在另存…' : '另存为副本'
  }

  /**
   * 打开仅驻留内存的 CodeMirror 6 文件编辑弹窗。
   * @param {{ sessionId: string, name: string, content: string }} sessionData 主进程返回的文件内容。
   * @returns {void} 无返回值。
   */
  function openMemoryEditor(sessionData) {
    memorySessionId = sessionData.sessionId
    memoryFileName = sessionData.name
    memoryOriginalContent = sessionData.content
    memorySaving = false
    memorySaveMode = 'close'
    memoryReadOnly = false
    memoryLineWrap = true
    memoryConflict = false
    memoryTitle.textContent = `内存编辑：${sessionData.name}`
    setMemoryMessage('')
    resetMemoryDiscardPrompt()
    updateSearchCountBadge({
      open: false,
      query: '',
      valid: true,
      total: 0,
      activeIndex: 0,
      capped: false
    })

    const detectedLang = memoryEditor.open({
      content: sessionData.content,
      fileName: sessionData.name,
      readOnly: memoryReadOnly,
      lineWrap: memoryLineWrap
    })
    memoryLangSelect.value = detectedLang
    updateMemoryEditorState()
    memoryDialog.showModal()
    memoryEditor.focus()
  }

  /**
   * 请求关闭内存编辑器；若有未保存改动则先提示并展示「放弃修改」按钮。
   * @returns {void} 无返回值。
   */
  function requestCloseMemoryEditor() {
    if (memorySaving) return
    if (isMemoryDirty() && !memoryDiscardPrompted) {
      memoryDiscardPrompted = true
      memoryDiscardNote.dataset.visible = 'true'
      memoryDiscardBtn.hidden = false
      memoryDiscardBtn.focus()
      return
    }
    if (memoryDialog.open) {
      // 原生 dialog.close() 会先同步置 open = false 再异步派发 close 事件，需先销毁编辑器避免明文残留。
      memoryEditor.destroy()
      memoryDialog.close('cancel')
    }
  }

  /**
   * 将内存编辑后的内容提交主进程重新加密并原子回写原文件。
   * @param {SubmitEvent} [event] 表单提交事件。
   * @param {{ keepOpen?: boolean }} [options] keepOpen 为 true 时保存后保持编辑器打开。
   * @returns {Promise<void>} 回写完成后的 Promise。
   */
  async function saveMemoryEditor(event, { keepOpen = false } = {}) {
    event?.preventDefault()
    if (memorySaving || !memorySessionId || !isUnlocked()) return
    const targetSessionId = memorySessionId
    const contentSnapshot = memoryEditor.getValue()
    memorySaving = true
    memorySaveMode = keepOpen ? 'keep' : 'close'
    setMemoryMessage('正在重新加密并回写文件…')
    updateMemoryEditorState()
    try {
      const result = await invoke('saveMemoryEncryptedFile', {
        sessionId: targetSessionId,
        content: contentSnapshot,
        keepOpen
      })
      if (!memoryDialog.open || memorySessionId !== targetSessionId) return
      if (!result.success) {
        if (result.code === 'FILE_CHANGED') {
          memoryConflict = true
          setMemoryMessage(
            '原加密文件已被外部修改，已中止覆盖。可点击左下角「另存为副本」保存当前内容。',
            true
          )
        } else {
          setMemoryMessage(result.reason || '保存回写失败，请重试。', true)
        }
        return
      }

      memoryConflict = false
      const savedName = result.name || memoryFileName
      if (keepOpen) {
        memoryOriginalContent = contentSnapshot
        resetMemoryDiscardPrompt()
        setMemoryMessage(`已重新加密回写原文件（${formatNowClock()}），可继续编辑。`)
        return
      }

      // 成功回写并退出后立即清空明文和会话标识，关闭对话框时不再重复取消。
      memorySessionId = ''
      memoryOriginalContent = ''
      memoryEditor.destroy()
      resetMemoryDiscardPrompt()
      memoryDialog.close('saved')
      onNotify?.(`已重新加密并回写：${savedName}`)
    } catch {
      if (memoryDialog.open && memorySessionId === targetSessionId) {
        setMemoryMessage('保存回写失败，请重试。', true)
      }
    } finally {
      memorySaving = false
      if (memoryDialog.open) updateMemoryEditorState()
    }
  }

  /**
   * 将内存编辑中的内容另存为全新的加密副本（用于外部修改冲突兜底或主动另存）。
   * @returns {Promise<void>} 另存完成后的 Promise。
   */
  async function saveAsMemoryEditor() {
    if (memorySaving || !memorySessionId || !isUnlocked()) return
    const targetSessionId = memorySessionId
    const contentSnapshot = memoryEditor.getValue()
    memorySaving = true
    memorySaveMode = 'save-as'
    setMemoryMessage('请选择新加密文件的保存位置…')
    updateMemoryEditorState()
    try {
      const result = await invoke('saveAsMemoryEncryptedFile', {
        sessionId: targetSessionId,
        content: contentSnapshot,
        keepOpen: true
      })
      if (!memoryDialog.open || memorySessionId !== targetSessionId) return
      if (!result.success) {
        setMemoryMessage(result.reason || '另存为新加密文件失败，请重试。', true)
        return
      }
      if (result.cancelled) {
        setMemoryMessage('已取消另存。')
        return
      }
      memoryConflict = false
      memoryFileName = result.name || memoryFileName
      memoryOriginalContent = contentSnapshot
      memoryTitle.textContent = `内存编辑：${memoryFileName}`
      resetMemoryDiscardPrompt()
      setMemoryMessage(`已另存为新加密文件：${memoryFileName}（后续保存将回写该文件）。`)
      void loadRecentFiles()
    } catch {
      if (memoryDialog.open && memorySessionId === targetSessionId) {
        setMemoryMessage('另存为新加密文件失败，请重试。', true)
      }
    } finally {
      memorySaving = false
      if (memoryDialog.open) updateMemoryEditorState()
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
    selectedFileName = ''
    selectedDirHint = ''
    selectedRecentId = ''
    pendingRecentVaultItemId = ''
    name.textContent = '尚未选择文件'
    setMessage('')
    render()
    try {
      const result = await invoke('selectEncryptionFile', { mode: mode.value })
      if (request !== revision || !dialog.open) return
      if (!result.success) setMessage(result.reason || '无法选择文件。', true)
      else if (!result.cancelled) {
        selected = true
        selectedFileName = result.name
        selectedDirHint = typeof result.dirHint === 'string' ? result.dirHint : ''
        name.textContent = result.name
        if (mode.value === 'decrypt') {
          if (vaultItemsLoaded) renderVaultItemOptions()
          else void loadVaultPasswordItems()
        }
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
          } else if (isDecryptVaultMode()) {
            vaultItemSelect.focus()
          } else {
            password.focus()
          }
        }
      }
    }
  }

  /**
   * 点击最近文件列表项时，由主进程按记录 ID 校验并装载待解密文件，并恢复上次模式与密码项。
   * @param {string} id 最近文件记录 ID。
   * @returns {Promise<void>} 选中结束后的 Promise。
   */
  async function chooseRecentFile(id) {
    if (busy || !id || !isUnlocked()) return
    if (mode.value !== 'decrypt') {
      mode.value = 'decrypt'
      reset()
    }
    const request = ++revision
    busy = true
    clearError()
    render()
    try {
      const result = await invoke('selectRecentEncryptedFile', { id })
      if (request !== revision || !dialog.open) return
      if (!result.success) {
        setMessage(result.reason || '无法打开该最近文件。', true)
        if (result.code === 'RECENT_FILE_MISSING' || result.code === 'RECENT_FILE_NOT_FOUND') {
          void loadRecentFiles()
        }
        return
      }
      selected = true
      selectedRecentId = result.id
      selectedFileName = result.name
      selectedDirHint = typeof result.dirHint === 'string' ? result.dirHint : ''
      name.textContent = result.name

      // 自动恢复该文件上次使用的解密模式（内存 / 另存为）与关联密码箱条目。
      const preferMemory = result.lastMode === 'memory'
      decryptMemoryRadio.checked = preferMemory
      decryptDiskRadio.checked = !preferMemory

      const rememberedItemId =
        typeof result.lastVaultItemId === 'string' ? result.lastVaultItemId : ''
      pendingRecentVaultItemId = ''
      if (rememberedItemId) {
        if (vaultItemsLoaded) {
          if (!applyRememberedVaultItem(rememberedItemId)) {
            renderVaultItemOptions()
          }
        } else {
          pendingRecentVaultItemId = rememberedItemId
          void loadVaultPasswordItems()
        }
      } else if (vaultItemsLoaded) {
        renderVaultItemOptions()
      } else {
        void loadVaultPasswordItems()
      }
    } catch {
      if (request === revision) setMessage('无法打开该最近文件。', true)
    } finally {
      if (request === revision) {
        busy = false
        render()
        if (selected) {
          if (isDecryptVaultMode()) submit.focus()
          else password.focus()
        }
      }
    }
  }

  /**
   * 移除单条最近文件记录；若正好为当前选中项则同步撤销选择。
   * @param {string} id 待移除记录 ID。
   * @returns {Promise<void>} 移除完成后的 Promise。
   */
  async function removeRecentFile(id) {
    if (busy || !id || !isUnlocked()) return
    try {
      const result = await invoke('removeRecentEncryptedFile', { id })
      if (!result.success) return
      recentFiles = recentFiles.filter((item) => item.id !== id)
      if (selectedRecentId === id) {
        selected = false
        selectedFileName = ''
        selectedDirHint = ''
        selectedRecentId = ''
        name.textContent = '尚未选择文件'
        void invoke('cancelFileEncryption').catch(() => {})
      }
      render()
    } catch {
      // 忽略单条删除异常。
    }
  }

  /**
   * 清空全部最近加密/解密文件记录。
   * @returns {Promise<void>} 清空完成后的 Promise。
   */
  async function clearAllRecentFiles() {
    if (busy || !isUnlocked() || !recentFiles.length) return
    try {
      const result = await invoke('clearRecentEncryptedFiles')
      if (!result.success) return
      recentFiles = []
      if (selectedRecentId) {
        selected = false
        selectedFileName = ''
        selectedDirHint = ''
        selectedRecentId = ''
        name.textContent = '尚未选择文件'
        void invoke('cancelFileEncryption').catch(() => {})
      }
      render()
    } catch {
      // 忽略清空异常。
    }
  }

  /**
   * 提交文件操作并等待主进程处理或进入内存编辑窗口。
   * @param {SubmitEvent} event 对话框提交事件。
   * @returns {Promise<void>} 操作结束后的 Promise。
   */
  async function run(event) {
    event.preventDefault()
    if (busy || generating || !selected || !isUnlocked()) return
    const encrypt = mode.value === 'encrypt'
    const auto = isAutoPasswordMode()
    const useVault = isDecryptVaultMode()
    const memoryMode = !encrypt && decryptMemoryRadio.checked
    const currentPassword = password.value
    const currentConfirm = auto ? currentPassword : confirm.value
    const selectedVaultItemId = vaultItemSelect.value

    // 提交前先校验密码长度、确认一致性或密码箱条目选择。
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
    if (!encrypt && useVault && !selectedVaultItemId) {
      setMessage('请选择要用于解密的密码箱条目。', true)
      vaultItemSelect.focus()
      return
    }

    const request = ++revision
    passwordRevision++
    generating = false
    busy = true
    if (memoryMode) setMessage('正在解密到内存…')
    else setMessage(encrypt ? '正在处理加密…' : '正在验证并解密…')
    render()
    try {
      const payload = encrypt
        ? {
            password: currentPassword,
            confirmation: currentConfirm,
            saveToVault: saveItem.checked
          }
        : useVault
          ? { vaultItemId: selectedVaultItemId }
          : { password: currentPassword }

      // 交给主进程处理后及时清空页面字段并恢复密文遮罩，减少敏感信息停留时间。
      const resultPromise = invoke(
        memoryMode ? 'openMemoryEncryptedFile' : 'runFileEncryption',
        payload
      )
      password.value = ''
      confirm.value = ''
      setPasswordShown(false)
      password.removeAttribute('aria-invalid')
      confirm.removeAttribute('aria-invalid')
      const result = await resultPromise
      // 即使结果返回前对话框已关闭，只要新建了密码箱条目仍通知工作台刷新列表。
      if (result.success && !result.cancelled && result.item && isUnlocked()) {
        vaultItemsLoaded = false
        void onItemCreated?.(result.item)
      }
      if (result.success && !result.cancelled && isUnlocked()) {
        void loadRecentFiles()
      }
      if (request !== revision || !dialog.open) {
        if (memoryMode && result.success && result.sessionId) {
          void invoke('cancelMemoryEncryptedFile', { sessionId: result.sessionId }).catch(() => {})
        }
        return
      }
      if (!result.success) {
        setMessage(result.reason || '文件处理失败。', true)
        return
      }
      if (memoryMode) {
        dialog.close('memory-editor')
        openMemoryEditor(result)
        return
      }
      if (result.cancelled) {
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
        if (!isAutoPasswordMode() && !isDecryptVaultMode() && dialog.open) password.focus()
      }
    }
  }

  open.addEventListener(
    'click',
    /**
     * 从已解锁的密码箱工作台打开文件加密功能并刷新最近文件列表。
     * @returns {void} 无返回值。
     */
    () => {
      if (!isUnlocked() || dialog.open || memoryDialog.open) return
      mode.value = 'encrypt'
      reset()
      dialog.showModal()
      void loadRecentFiles()
    }
  )
  tabEncrypt.addEventListener('click', () => switchMode('encrypt'))
  tabDecrypt.addEventListener('click', () => switchMode('decrypt'))
  mode.addEventListener(
    'change',
    /**
     * 在加密与解密模式切换时重置表单并在解密模式下预加载密码箱条目和最近文件列表。
     * @returns {void} 无返回值。
     */
    () => {
      reset()
      if (mode.value === 'decrypt') {
        void loadVaultPasswordItems()
        void loadRecentFiles()
      }
    }
  )
  recentList.addEventListener(
    'click',
    /**
     * 委托处理最近文件项的点击选择与单条删除按钮。
     * @param {MouseEvent} event 点击事件。
     * @returns {void} 无返回值。
     */
    (event) => {
      const target = event.target instanceof Element ? event.target : null
      if (!target) return
      const removeBtn = target.closest('[data-remove-recent-id]')
      if (removeBtn instanceof HTMLElement && removeBtn.dataset.removeRecentId) {
        void removeRecentFile(removeBtn.dataset.removeRecentId)
        return
      }
      const pickBtn = target.closest('[data-recent-id]')
      if (pickBtn instanceof HTMLElement && pickBtn.dataset.recentId) {
        void chooseRecentFile(pickBtn.dataset.recentId)
      }
    }
  )
  recentClearBtn.addEventListener('click', () => {
    void clearAllRecentFiles()
  })

  decryptDiskRadio.addEventListener('change', render)
  decryptMemoryRadio.addEventListener('change', render)
  decryptManualRadio.addEventListener('change', handleDecryptSourceChange)
  decryptVaultRadio.addEventListener('change', handleDecryptSourceChange)
  vaultSuggestBtn.addEventListener(
    'click',
    /**
     * 一键切换到从密码箱导入并选中推荐的匹配条目。
     * @returns {void} 无返回值。
     */
    () => {
      const targetId = vaultSuggestBtn.dataset.itemId || ''
      decryptManualRadio.checked = false
      decryptVaultRadio.checked = true
      clearError()
      password.value = ''
      setPasswordShown(false)
      renderVaultItemOptions(targetId)
      render()
      vaultItemSelect.focus()
    }
  )
  vaultFilter.addEventListener(
    'input',
    /**
     * 根据关键字即时筛选密码箱条目列表。
     * @returns {void} 无返回值。
     */
    () => {
      renderVaultItemOptions()
      render()
    }
  )
  vaultItemSelect.addEventListener('change', render)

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
      dialog.returnValue = ''
      if (!dialog.open) reset()
    }
  )

  memoryFindBtn.addEventListener('click', () => {
    memoryEditor.openFind(false)
  })
  memoryReadOnlyBtn.addEventListener('click', () => {
    if (memorySaving) return
    memoryReadOnly = !memoryReadOnly
    memoryEditor.setReadOnly(memoryReadOnly)
    updateMemoryEditorState()
  })
  memoryWrapBtn.addEventListener('click', () => {
    if (memorySaving) return
    memoryLineWrap = !memoryLineWrap
    memoryEditor.setLineWrap(memoryLineWrap)
    updateMemoryEditorState()
  })
  memoryLangSelect.addEventListener('change', () => {
    if (memorySaving) return
    memoryEditor.setLanguage(memoryLangSelect.value)
  })
  memorySaveKeepBtn.addEventListener('click', () => {
    void saveMemoryEditor(undefined, { keepOpen: true })
  })
  memorySaveAsBtn.addEventListener('click', () => {
    void saveAsMemoryEditor()
  })
  memoryForm.addEventListener('submit', (event) => {
    void saveMemoryEditor(event, { keepOpen: false })
  })
  memoryCancelBtn.addEventListener('click', requestCloseMemoryEditor)
  memoryCloseXBtn.addEventListener('click', requestCloseMemoryEditor)
  memoryDiscardBtn.addEventListener(
    'click',
    /**
     * 确认放弃未保存修改后立即关闭内存编辑器并触发内存清理。
     * @returns {void} 无返回值。
     */
    () => {
      if (memorySaving) return
      // 原生 dialog.close() 会先同步置 open = false 再异步派发 close 事件，需先销毁编辑器避免明文残留。
      memoryEditor.destroy()
      if (memoryDialog.open) memoryDialog.close('discard')
    }
  )
  memoryDialog.addEventListener(
    'keydown',
    /**
     * 在内存编辑器弹窗内支持 Ctrl/Cmd+S 原位保存、Ctrl/Cmd+Shift+S 保存并退出以及 Ctrl/Cmd+F/H 查找替换。
     * @param {KeyboardEvent} event 键盘事件。
     * @returns {void} 无返回值。
     */
    (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      const key = event.key.toLowerCase()
      if (key === 's') {
        event.preventDefault()
        void saveMemoryEditor(undefined, { keepOpen: !event.shiftKey })
      } else if (key === 'f') {
        event.preventDefault()
        memoryEditor.openFind(false)
      } else if (key === 'h') {
        event.preventDefault()
        memoryEditor.openFind(true)
      }
    }
  )
  memoryDialog.addEventListener(
    'cancel',
    /**
     * 搜索面板打开时优先关闭搜索面板；存在未保存修改或正在加密回写时阻止 Esc 直接关闭。
     * @param {Event} event 原生 dialog cancel 事件。
     * @returns {void} 无返回值。
     */
    (event) => {
      if (memoryEditor.isSearchOpen()) {
        event.preventDefault()
        memoryEditor.closeFind()
        return
      }
      if (memorySaving || (isMemoryDirty() && !memoryDiscardPrompted)) {
        event.preventDefault()
        requestCloseMemoryEditor()
      }
    }
  )
  memoryDialog.addEventListener(
    'close',
    /**
     * 关闭内存编辑器时销毁 CodeMirror 实例、擦除页面文本并通知主进程销毁内存会话。
     * @returns {void} 无返回值。
     */
    () => {
      memoryDialog.returnValue = ''
      memoryEditor.destroy()
      memoryOriginalContent = ''
      memoryFileName = ''
      memorySaving = false
      memoryConflict = false
      resetMemoryDiscardPrompt()
      setMemoryMessage('')
      updateSearchCountBadge({
        open: false,
        query: '',
        valid: true,
        total: 0,
        activeIndex: 0,
        capped: false
      })
      if (memorySessionId) {
        const sid = memorySessionId
        memorySessionId = ''
        void invoke('cancelMemoryEncryptedFile', { sessionId: sid }).catch(() => {})
      }
    }
  )

  /**
   * 锁定或隐藏密码箱时清理敏感表单、最近文件缓存与内存编辑会话。
   * @returns {void} 无返回值。
   */
  return function clearFileEncryption() {
    reset()
    vaultItems = []
    vaultItemsLoaded = false
    recentFiles = []
    recentListRevision++
    renderRecentFiles()
    memoryEditor.destroy()
    memoryOriginalContent = ''
    memoryFileName = ''
    memorySaving = false
    memoryConflict = false
    resetMemoryDiscardPrompt()
    setMemoryMessage('')
    updateSearchCountBadge({
      open: false,
      query: '',
      valid: true,
      total: 0,
      activeIndex: 0,
      capped: false
    })
    if (memorySessionId) {
      const sid = memorySessionId
      memorySessionId = ''
      void invoke('cancelMemoryEncryptedFile', { sessionId: sid }).catch(() => {})
    }
    if (memoryDialog.open) memoryDialog.close('locked')
    if (dialog.open) dialog.close('locked')
  }
}
