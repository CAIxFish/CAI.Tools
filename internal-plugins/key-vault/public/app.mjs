const SCOPE_LABELS = {
  'root-hkdf': 'HKDF 根密钥',
  middleware: '中间件',
  api: 'API',
  auth: '鉴权'
}

const AUDIT_ACTION_LABELS = {
  vault_created: '创建保险箱',
  vault_unlocked: '解锁保险箱',
  secrets_revealed: '查看明文',
  share_copied: '复制分片',
  record_generated: '生成密钥',
  record_created: '手动录入',
  record_updated: '更新记录',
  record_deleted: '删除记录',
  record_upgraded: '升级 Shamir',
  ciphertext_verified: '密文验真',
  batch_imported: '批量导入',
  ado_exported: '导出 ADO',
  backup_exported: '导出备份',
  vault_rekeyed: '重封装',
  settings_updated: '更新策略'
}

const REVEAL_TIMEOUT_MS = 30_000
const SENSITIVE_COPY_SELECTOR =
  '.share-value, #ado-export-preview, #custodian-shares-list, #tb-xor2shamir-output, #tb-genshamir-output'
const SENSITIVE_TEXTAREA_IDS = new Set([
  'ado-export-preview',
  'tb-xor2shamir-output',
  'tb-genshamir-output'
])

const state = {
  status: null,
  records: [],
  envs: [],
  counts: { all: 0, shamir: 0, xor: 0 },
  filter: {
    query: '',
    env: 'all',
    mode: 'all',
    scope: 'all'
  },
  selectedId: null,
  selectedSecret: null,
  sharesRevealed: false,
  revealTimer: null,
  revealCountdownTimer: null,
  revealDeadline: 0,
  editingRecordId: null,
  pendingDeleteId: null,
  custodianConfirmed: false,
  toastTimer: null
}

/**
 * 按 ID 获取 DOM 元素。
 * @param {string} id 元素 ID。
 * @returns {HTMLElement} DOM 元素。
 */
function $(id) {
  return document.getElementById(id)
}

/**
 * 调用主进程密钥保险箱安全接口。
 * @param {string} operation 操作名称。
 * @param {object} payload 参数对象。
 * @returns {Promise<object>} 响应对象。
 */
async function callVault(operation, payload = {}) {
  return window.keyVault.invoke(operation, payload)
}

/**
 * 显示顶部非侵入状态提示并在短时间后自动隐藏。
 * @param {string} message 提示文本。
 * @returns {void} 无返回值。
 */
function showToast(message) {
  const banner = $('toast-banner')
  banner.textContent = message
  banner.hidden = false
  if (state.toastTimer) clearTimeout(state.toastTimer)
  state.toastTimer = setTimeout(() => {
    banner.hidden = true
  }, 3200)
}

/**
 * 在指定错误容器显示或清空错误提示。
 * @param {string} elementId 错误容器 ID。
 * @param {string} message 错误信息，空字符串表示隐藏。
 * @returns {void} 无返回值。
 */
function setError(elementId, message = '') {
  const el = $(elementId)
  if (!el) return
  el.textContent = message
  el.hidden = !message
}

/**
 * 将长分片字符串生成默认脱敏文本。
 * @param {string} share 分片原文。
 * @returns {string} 掩码字符串。
 */
function maskShare(share) {
  if (!share) return ''
  if (share.startsWith('SHAMIR1:')) {
    const lastColon = share.lastIndexOf(':')
    const prefix = lastColon > 0 ? share.slice(0, lastColon + 1) : 'SHAMIR1:'
    const tail = share.slice(-6)
    return `${prefix}••••••••••••${tail}`
  }
  return `${share.slice(0, 4)}••••••••••••••••••••${share.slice(-4)}`
}

/**
 * 格式化时间戳为本地可读字符串。
 * @param {number} ts 毫秒时间戳。
 * @returns {string} 格式化时间文本。
 */
function formatTime(ts) {
  if (!ts) return '-'
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

/**
 * 刷新详情页明文显隐按钮及自动遮罩倒计时提示。
 * @returns {void} 无返回值。
 */
function updateRevealCountdownUi() {
  const toggleBtn = $('detail-toggle-shares-btn')
  const hintEl = $('detail-reveal-hint')
  if (!state.sharesRevealed) {
    toggleBtn.textContent = '显示明文'
    hintEl.textContent = ''
    hintEl.hidden = true
    return
  }
  const remainingSeconds = Math.max(1, Math.ceil((state.revealDeadline - Date.now()) / 1000))
  toggleBtn.textContent = `隐藏明文 (${remainingSeconds}s)`
  hintEl.textContent = `${remainingSeconds}s 后或失焦自动遮罩`
  hintEl.hidden = false
}

/**
 * 取消明文自动遮罩计时器并清零内存中的敏感分片与备注。
 * @param {boolean} [rerender=false] 是否在详情页打开时立即重绘为遮罩视图。
 * @returns {void} 无返回值。
 */
function clearRevealedSecrets(rerender = false) {
  // 先终止所有自动遮罩计时器，避免旧定时器误触发后续记录。
  if (state.revealTimer) {
    clearTimeout(state.revealTimer)
    state.revealTimer = null
  }
  if (state.revealCountdownTimer) {
    clearInterval(state.revealCountdownTimer)
    state.revealCountdownTimer = null
  }
  state.selectedSecret = null
  state.sharesRevealed = false
  state.revealDeadline = 0
  updateRevealCountdownUi()

  if (rerender && !$('detail-view').hidden && state.selectedId) {
    const summary = state.records.find((r) => r.id === state.selectedId)
    if (summary) {
      renderDetailPane(summary, null)
    }
  }
}

/**
 * 启动 30 秒明文自动遮罩计时器与每秒倒计时刷新。
 * @returns {void} 无返回值。
 */
function startRevealAutoHideTimer() {
  // 重启计时器前先清理残留定时器，保证始终以最新揭示时刻起算 30 秒。
  if (state.revealTimer) {
    clearTimeout(state.revealTimer)
    state.revealTimer = null
  }
  if (state.revealCountdownTimer) {
    clearInterval(state.revealCountdownTimer)
    state.revealCountdownTimer = null
  }

  state.revealDeadline = Date.now() + REVEAL_TIMEOUT_MS
  updateRevealCountdownUi()
  state.revealCountdownTimer = setInterval(updateRevealCountdownUi, 1000)
  state.revealTimer = setTimeout(() => {
    clearRevealedSecrets(true)
    showToast('明文分片已超时，已自动恢复遮罩')
  }, REVEAL_TIMEOUT_MS)
}

/**
 * 清空界面中的明文分片与敏感表单输入（锁定或切换文件时调用）。
 * @returns {void} 无返回值。
 */
function wipeSensitiveUiState() {
  clearRevealedSecrets(false)
  if (state.toastTimer) {
    clearTimeout(state.toastTimer)
    state.toastTimer = null
  }
  $('toast-banner').hidden = true
  $('toast-banner').textContent = ''
  state.records = []
  state.selectedId = null
  state.editingRecordId = null
  state.pendingDeleteId = null
  $('unlock-password').value = ''
  $('unlock-keyfile-path').value = ''
  $('unlock-share-1').value = ''
  $('unlock-share-2').value = ''
  $('create-master-password').value = ''
  $('create-confirm-password').value = ''
  $('create-keyfile-path').value = ''
  $('edit-shares').value = ''
  $('edit-notes').value = ''
  $('rekey-current-password').value = ''
  $('rekey-current-keyfile-path').value = ''
  $('rekey-current-shares').value = ''
  $('rekey-new-password').value = ''
  $('rekey-confirm-password').value = ''
  $('rekey-next-keyfile-path').value = ''
  $('backup-master-password').value = ''
  $('backup-confirm-password').value = ''
  $('backup-keyfile-path').value = ''
  $('detail-shares-list').replaceChildren()
  $('detail-notes-text').textContent = ''
  $('audit-log-list').replaceChildren()
  $('audit-log-count').textContent = ''

  const closeIfUnlockedOnly = [
    'generate-record-dialog',
    'record-editor-dialog',
    'batch-import-dialog',
    'ado-export-dialog',
    'verify-dialog',
    'vault-manage-dialog',
    'confirm-delete-dialog',
    'backup-password-dialog'
  ]
  for (const id of closeIfUnlockedOnly) {
    const dlg = $(id)
    if (dlg?.open) dlg.close()
  }
}

/**
 * 根据当前状态切换并渲染起始页、解锁页或工作台。
 * @param {object} status 最新保险箱状态快照。
 * @returns {Promise<void>} 渲染完成的 Promise。
 */
async function applyStatus(status) {
  state.status = status
  const landing = $('landing-screen')
  const unlock = $('unlock-screen')
  const vault = $('vault-screen')

  if (!status.hasActiveFile) {
    landing.hidden = false
    unlock.hidden = true
    vault.hidden = true
    renderRecentFiles(status.recentFiles || [])
    return
  }

  if (!status.unlocked) {
    landing.hidden = true
    unlock.hidden = false
    vault.hidden = true
    renderUnlockGate(status)
    return
  }

  landing.hidden = true
  unlock.hidden = true
  vault.hidden = false
  renderWorkbenchHeader(status)
  await refreshRecords()
}

/**
 * 渲染最近打开的 .kvault 文件列表。
 * @param {Array<object>} recentFiles 最近文件数组。
 * @returns {void} 无返回值。
 */
function renderRecentFiles(recentFiles) {
  const list = $('recent-files-list')
  const empty = $('recent-empty')
  list.replaceChildren()

  if (!recentFiles.length) {
    empty.hidden = false
    return
  }
  empty.hidden = true

  for (const item of recentFiles) {
    const row = document.createElement('div')
    row.className = 'recent-item'

    const meta = document.createElement('div')
    meta.className = 'recent-meta'

    const titleRow = document.createElement('div')
    titleRow.className = 'recent-title-row'

    const nameEl = document.createElement('span')
    nameEl.className = 'recent-name'
    nameEl.textContent = item.vaultName

    const badge = document.createElement('span')
    badge.className = 'mode-pill'
    badge.textContent = item.unlockMode === 'shamir-2of3' ? '2-of-3 共管' : '主密码'

    titleRow.append(nameEl, badge)

    const pathEl = document.createElement('div')
    pathEl.className = 'recent-path'
    pathEl.textContent = item.filePath
    pathEl.title = item.filePath

    meta.append(titleRow, pathEl)

    const actions = document.createElement('div')
    actions.className = 'recent-actions'

    const openBtn = document.createElement('button')
    openBtn.type = 'button'
    openBtn.className = 'primary-btn compact'
    openBtn.textContent = '打开'
    openBtn.addEventListener('click', () => handleOpenVaultPath(item.filePath))

    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'subtle-btn compact'
    removeBtn.textContent = '移除'
    removeBtn.addEventListener('click', async () => {
      const res = await callVault('removeRecent', { filePath: item.filePath })
      if (res.success) await applyStatus(res.status)
    })

    actions.append(openBtn, removeBtn)
    row.append(meta, actions)
    list.append(row)
  }
}

/**
 * 渲染解锁门禁页面。
 * @param {object} status 当前保险箱状态。
 * @returns {void} 无返回值。
 */
function renderUnlockGate(status) {
  const isShamir = status.unlockMode === 'shamir-2of3'
  const hasKeyfile = !isShamir && status.hasKeyfile === true
  $('unlock-mode-pill').textContent = isShamir
    ? '2-of-3 多人共管'
    : hasKeyfile
      ? '主密码 + Keyfile 2FA'
      : '主密码模式'
  $('unlock-vault-name').textContent = status.vaultName || '未命名保险箱'
  $('unlock-vault-path').textContent = status.activeFilePath || ''
  $('unlock-password-form').hidden = isShamir
  $('unlock-shares-form').hidden = !isShamir
  $('unlock-keyfile-group').hidden = !hasKeyfile
  if (!hasKeyfile) {
    $('unlock-keyfile-path').value = ''
  }
  setError('unlock-error', '')

  if (isShamir) {
    $('unlock-share-1').focus()
  } else {
    $('unlock-password').focus()
  }
}

/**
 * 渲染已解锁工作台顶部信息。
 * @param {object} status 当前保险箱状态。
 * @returns {void} 无返回值。
 */
function renderWorkbenchHeader(status) {
  $('workbench-vault-name').textContent = status.vaultName || '密钥保险箱'
  $('workbench-mode-badge').textContent =
    status.unlockMode === 'shamir-2of3'
      ? '2-of-3 共管'
      : status.hasKeyfile
        ? '主密码 + Keyfile'
        : '主密码'
  const shortEl = $('active-file-short')
  shortEl.textContent = status.activeFilePath || ''
  shortEl.title = status.activeFilePath || ''
}

/**
 * 从主进程拉取记录列表并更新左侧列表与右侧详情。
 * @returns {Promise<void>} 刷新完成的 Promise。
 */
async function refreshRecords() {
  const res = await callVault('list', state.filter)
  if (!res.success) {
    showToast(res.reason || '加载记录失败')
    return
  }

  state.records = res.records || []
  state.envs = res.envs || []
  state.counts = res.counts || { all: 0, shamir: 0, xor: 0 }

  $('vault-count-badge').textContent = String(res.total ?? state.records.length)
  document.querySelector('[data-count="all"]').textContent = String(state.counts.all)
  document.querySelector('[data-count="shamir"]').textContent = String(state.counts.shamir)
  document.querySelector('[data-count="xor"]').textContent = String(state.counts.xor)

  renderEnvSelect($('filter-env'), state.envs, state.filter.env)
  renderRecordList()

  if (state.selectedId && state.records.some((r) => r.id === state.selectedId)) {
    await selectRecord(state.selectedId)
  } else if (state.records.length > 0) {
    await selectRecord(state.records[0].id)
  } else {
    clearRevealedSecrets(false)
    state.selectedId = null
    $('detail-view').hidden = true
    $('detail-empty').hidden = false
  }
}

/**
 * 更新环境筛选下拉框选项并保持当前选择。
 * @param {HTMLSelectElement} selectEl 下拉框元素。
 * @param {string[]} envs 环境名数组。
 * @param {string} selectedValue 当前选中值。
 * @returns {void} 无返回值。
 */
function renderEnvSelect(selectEl, envs, selectedValue) {
  const current = selectedValue || 'all'
  selectEl.replaceChildren()
  const allOpt = document.createElement('option')
  allOpt.value = 'all'
  allOpt.textContent = '全部环境'
  selectEl.append(allOpt)

  for (const env of envs) {
    const opt = document.createElement('option')
    opt.value = env
    opt.textContent = env
    selectEl.append(opt)
  }
  selectEl.value = envs.includes(current) ? current : 'all'
}

/**
 * 渲染左侧系统密钥记录列表。
 * @returns {void} 无返回值。
 */
function renderRecordList() {
  const container = $('record-list')
  const empty = $('list-empty')
  container.replaceChildren()

  if (!state.records.length) {
    empty.hidden = false
    empty.textContent =
      state.counts.all === 0 ? '暂无系统记录，请生成或导入分片。' : '没有匹配当前筛选条件的记录。'
    return
  }
  empty.hidden = true

  for (const rec of state.records) {
    const item = document.createElement('div')
    item.className = 'record-item'
    item.setAttribute('role', 'option')
    item.setAttribute('aria-selected', String(rec.id === state.selectedId))
    item.dataset.id = rec.id

    const top = document.createElement('div')
    top.className = 'record-item-top'

    const nameEl = document.createElement('span')
    nameEl.className = 'record-item-name'
    nameEl.textContent = rec.systemName

    const envEl = document.createElement('span')
    envEl.className = 'env-badge'
    envEl.textContent = rec.env

    top.append(nameEl, envEl)

    const sub = document.createElement('div')
    sub.className = 'record-item-sub'

    const modeBadge = document.createElement('span')
    modeBadge.className = `mode-pill ${rec.mode === 'shamir-3of5' ? 'shamir' : 'xor'}`
    modeBadge.textContent = rec.mode === 'shamir-3of5' ? 'Shamir 3-of-5' : 'XOR 3-of-3'

    const fpSpan = document.createElement('code')
    fpSpan.textContent = rec.fingerprint

    const verSpan = document.createElement('span')
    verSpan.textContent = `${SCOPE_LABELS[rec.scope] || rec.scope} · ${rec.keyVersion}`

    sub.append(modeBadge, fpSpan, verSpan)
    item.append(top, sub)
    item.addEventListener('click', () => selectRecord(rec.id))
    container.append(item)
  }
}

/**
 * 选中系统记录并仅基于摘要渲染遮罩详情（按需显式揭示时才请求明文）。
 * @param {string} id 记录 ID。
 * @returns {Promise<void>} 切换渲染完成的 Promise。
 */
async function selectRecord(id) {
  // 切换记录前必须立即清除上一条记录已揭示的明文与自动遮罩定时器。
  clearRevealedSecrets(false)
  state.selectedId = id
  renderRecordList()

  const summary = state.records.find((r) => r.id === id)
  if (!summary) return

  renderDetailPane(summary, null)
}

/**
 * 渲染右侧系统密钥详情面板。
 * @param {object} summary 记录摘要。
 * @param {object|null} [secret=null] 已显式揭示的明文分片与备注，未揭示时为 null。
 * @returns {void} 无返回值。
 */
function renderDetailPane(summary, secret = null) {
  $('detail-empty').hidden = true
  $('detail-view').hidden = false

  $('detail-system-name').textContent = summary.systemName
  $('detail-env-badge').textContent = summary.env

  const modeEl = $('detail-mode-badge')
  modeEl.textContent = summary.mode === 'shamir-3of5' ? 'Shamir 3-of-5' : 'XOR 3-of-3'
  modeEl.className = `mode-pill ${summary.mode === 'shamir-3of5' ? 'shamir' : 'xor'}`

  const verifiedText = summary.verifiedAt
    ? `已验真（${formatTime(summary.verifiedAt)}）`
    : '尚未试解密验真'
  $('detail-meta').textContent =
    `作用域：${SCOPE_LABELS[summary.scope] || summary.scope} · 版本：${summary.keyVersion} · ${verifiedText}`

  $('detail-upgrade-btn').hidden = summary.mode !== 'xor-3of3'
  $('detail-fingerprint').textContent = summary.fingerprint

  const derivedBox = $('detail-derived-fps')
  if (summary.derivedFingerprints) {
    derivedBox.hidden = false
    $('fp-middleware').textContent = summary.derivedFingerprints.middleware
    $('fp-api').textContent = summary.derivedFingerprints.api
    $('fp-auth').textContent = summary.derivedFingerprints.auth
  } else {
    derivedBox.hidden = true
  }

  renderSharesList(summary, secret)

  const notesBox = $('detail-notes-box')
  const notesText = $('detail-notes-text')
  if (state.sharesRevealed && secret) {
    if (secret.notes) {
      notesBox.hidden = false
      notesText.classList.remove('notes-hint')
      notesText.textContent = secret.notes
    } else {
      notesBox.hidden = true
      notesText.classList.remove('notes-hint')
      notesText.textContent = ''
    }
  } else if (summary.hasNotes) {
    // 未揭示明文时不拉取备注原文，仅提示存在备注需先揭示明文。
    notesBox.hidden = false
    notesText.classList.add('notes-hint')
    notesText.textContent = '点击上方「显示明文」查看备注'
  } else {
    notesBox.hidden = true
    notesText.classList.remove('notes-hint')
    notesText.textContent = ''
  }

  const tagsBox = $('detail-tags-box')
  tagsBox.replaceChildren()
  if (summary.tags?.length) {
    tagsBox.hidden = false
    for (const tag of summary.tags) {
      const chip = document.createElement('span')
      chip.className = 'tag-chip'
      chip.textContent = tag
      tagsBox.append(chip)
    }
  } else {
    tagsBox.hidden = true
  }
}

/**
 * 渲染当前选中记录的分片列表（未揭示时仅渲染摘要提供的掩码分片）。
 * @param {object} summary 记录摘要。
 * @param {object|null} [secret=null] 明文分片详情，未揭示时为 null。
 * @returns {void} 无返回值。
 */
function renderSharesList(summary, secret = null) {
  updateRevealCountdownUi()

  const list = $('detail-shares-list')
  list.replaceChildren()

  const isRevealed = Boolean(state.sharesRevealed && secret && Array.isArray(secret.shares))
  const shareValues = isRevealed ? secret.shares : summary.maskedShares || []
  const shareLabels =
    (isRevealed ? secret?.shareLabels : summary.shareLabels) || summary.shareLabels || []

  shareValues.forEach((shareValue, idx) => {
    const row = document.createElement('div')
    const isOfflineSpare = summary.mode === 'shamir-3of5' && idx >= 3
    row.className = `share-row${isOfflineSpare ? ' offline-spare' : ''}`

    const head = document.createElement('div')
    head.className = 'share-row-head'

    const label = document.createElement('span')
    label.className = 'share-label'
    label.textContent = shareLabels[idx] || `分片 #${idx + 1}`

    const copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'subtle-btn compact'
    copyBtn.textContent = '复制分片'
    copyBtn.addEventListener('click', async () => {
      const copyRes = await callVault('copyShare', { id: summary.id, shareIndex: idx })
      if (copyRes.success) {
        const msg =
          copyRes.autoClearSeconds > 0
            ? `已复制分片 #${idx + 1}，${copyRes.autoClearSeconds} 秒后自动清理剪贴板`
            : `已复制分片 #${idx + 1}`
        showToast(msg)
      } else {
        showToast(copyRes.reason || '复制失败')
      }
    })

    head.append(label, copyBtn)

    const val = document.createElement('div')
    val.className = 'share-value'
    val.dataset.shareIndex = String(idx)
    val.textContent = isRevealed
      ? shareValue
      : (summary.maskedShares?.[idx] ?? maskShare(shareValue))

    row.append(head, val)
    list.append(row)
  })
}

/**
 * 打开指定路径的 .kvault 文件到解锁界面。
 * @param {string} filePath 文件路径。
 * @returns {Promise<void>} 操作完成的 Promise。
 */
async function handleOpenVaultPath(filePath) {
  const res = await callVault('openVault', { filePath })
  if (!res.success) {
    showToast(res.reason || '打开保险箱文件失败')
    return
  }
  wipeSensitiveUiState()
  await applyStatus(res.status)
}

/**
 * 一次性弹窗展示 2-of-3 共管分片并强制用户勾选确认后再关闭。
 * @param {string[]} shares 3 份共管分片数组。
 * @returns {Promise<void>} 对话框确认关闭后结束的 Promise。
 */
function presentCustodianSharesModal(shares) {
  return new Promise((resolve) => {
    const dialog = $('custodian-shares-dialog')
    const list = $('custodian-shares-list')
    const checkbox = $('custodian-ack-checkbox')
    checkbox.checked = false
    setError('custodian-ack-error', '')
    state.custodianConfirmed = false
    list.replaceChildren()

    shares.forEach((share, idx) => {
      const row = document.createElement('div')
      row.className = 'share-row'

      const head = document.createElement('div')
      head.className = 'share-row-head'

      const label = document.createElement('span')
      label.className = 'share-label'
      label.textContent = `共管保管人分片 #${idx + 1}`

      const copyBtn = document.createElement('button')
      copyBtn.type = 'button'
      copyBtn.className = 'subtle-btn compact'
      copyBtn.textContent = '复制'
      copyBtn.addEventListener('click', async () => {
        const res = await callVault('copySensitive', { text: share })
        if (res.success) showToast(`已复制共管分片 #${idx + 1}`)
      })

      head.append(label, copyBtn)

      const val = document.createElement('div')
      val.className = 'share-value'
      val.dataset.custodianIndex = String(idx)
      val.textContent = share

      row.append(head, val)
      list.append(row)
    })

    const onClose = () => {
      dialog.returnValue = ''
      list.replaceChildren()
      dialog.removeEventListener('close', onClose)
      resolve()
    }
    dialog.addEventListener('close', onClose)
    dialog.showModal()
  })
}

/**
 * 刷新 Azure DevOps 导出预览。
 * @returns {Promise<void>} 刷新完成的 Promise。
 */
async function refreshAdoExportPreview() {
  const env = $('ado-export-env').value || 'all'
  const res = await callVault('previewAdoExport', { env })
  if (!res.success) {
    showToast(res.reason || '生成导出预览失败')
    return
  }
  $('ado-export-count').textContent = `共 ${res.count} 个变量组（已排除离线热备分片 #4/#5）`
  $('ado-export-preview').value = res.jsonText
}

/**
 * 切换标签页通用助手。
 * @param {string} attrName data 属性名。
 * @param {string} activeTab 激活 tab 值。
 * @param {string} panelPrefix 面板 ID 前缀。
 * @returns {void} 无返回值。
 */
function switchTabGroup(attrName, activeTab, panelPrefix) {
  document.querySelectorAll(`[${attrName}]`).forEach((btn) => {
    const tab = btn.getAttribute(attrName)
    const isActive = tab === activeTab
    btn.setAttribute('aria-selected', String(isActive))
    const panel = $(`${panelPrefix}-${tab}`)
    if (panel) panel.hidden = !isActive
  })
}

/**
 * 绑定全局对话框 close 重置、密码显隐开关和关闭按钮。
 * @returns {void} 无返回值。
 */
function bindDialogBaseHandlers() {
  document.querySelectorAll('dialog').forEach((dlg) => {
    dlg.addEventListener('close', () => {
      dlg.returnValue = ''
    })
  })

  // 2-of-3 共管分片对话框在未勾选确认前禁止通过 Escape 关闭。
  const custodianDialog = $('custodian-shares-dialog')
  custodianDialog.addEventListener('cancel', (event) => {
    if (!state.custodianConfirmed) {
      event.preventDefault()
      setError('custodian-ack-error', '请先记录并勾选确认已保存这 3 份共管分片')
    }
  })

  $('custodian-confirm-btn').addEventListener('click', () => {
    if (!$('custodian-ack-checkbox').checked) {
      setError('custodian-ack-error', '请先勾选确认已安全分发并离线记录这 3 份共管分片')
      return
    }
    state.custodianConfirmed = true
    custodianDialog.close('confirmed')
  })

  document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = $(btn.getAttribute('data-close-dialog'))
      if (target?.open) target.close()
    })
  })

  document.querySelectorAll('[data-toggle-password]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = $(btn.getAttribute('data-toggle-password'))
      if (!input) return
      const nextText = input.type === 'password'
      input.type = nextText ? 'text' : 'password'
      btn.textContent = nextText ? '隐藏' : '显示'
      btn.setAttribute('aria-pressed', String(nextText))
    })
  })
}

/**
 * 判断 DOM 节点是否位于受剪贴板防泄漏保护的敏感元素内部。
 * @param {Node|null} node 选区边界节点。
 * @returns {boolean} 是否位于敏感区域内。
 */
function isNodeInsideSensitive(node) {
  if (!node) return false
  const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement
  return Boolean(el && typeof el.closest === 'function' && el.closest(SENSITIVE_COPY_SELECTOR))
}

/**
 * 提取位于敏感区域内的当前文本选区内容。
 * @returns {string} 选中的敏感文本，无匹配时返回空字符串。
 */
function getSelectedSensitiveText() {
  const active = document.activeElement
  if (
    active &&
    SENSITIVE_TEXTAREA_IDS.has(active.id) &&
    typeof active.selectionStart === 'number' &&
    typeof active.selectionEnd === 'number' &&
    active.selectionEnd > active.selectionStart
  ) {
    return active.value.slice(active.selectionStart, active.selectionEnd)
  }

  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return ''

  const text = selection.toString()
  if (!text) return ''

  const range = selection.getRangeAt(0)
  if (
    isNodeInsideSensitive(selection.anchorNode) ||
    isNodeInsideSensitive(selection.focusNode) ||
    isNodeInsideSensitive(range.commonAncestorContainer)
  ) {
    return text
  }
  return ''
}

/**
 * 绑定保护性 copy 事件拦截，防止敏感文本经由系统复制进入 Win+V 剪贴板历史。
 * @returns {void} 无返回值。
 */
function bindProtectedCopyHandler() {
  document.addEventListener('copy', (event) => {
    const selectedText = getSelectedSensitiveText()
    if (!selectedText) return

    // 阻断默认复制写入，改由主进程受保护剪贴板通道写入并启用自动清理定时器。
    event.preventDefault()
    void callVault('copySensitive', { text: selectedText }).then((res) => {
      if (res?.success) {
        const msg =
          res.autoClearSeconds > 0
            ? `已安全复制（不进入系统剪贴板历史，${res.autoClearSeconds} 秒后自动清理）`
            : '已安全复制（不进入系统剪贴板历史）'
        showToast(msg)
      } else {
        showToast(res?.reason || '安全复制失败')
      }
    })
  })
}

/**
 * 渲染安全审计日志列表（按时间倒序，仅使用 textContent）。
 * @param {Array<object>} entries 审计日志数组。
 * @returns {void} 无返回值。
 */
function renderAuditLog(entries) {
  const list = $('audit-log-list')
  const countEl = $('audit-log-count')
  list.replaceChildren()

  const sorted = [...(Array.isArray(entries) ? entries : [])].sort(
    (a, b) => (Number(b?.at) || 0) - (Number(a?.at) || 0)
  )
  countEl.textContent = sorted.length ? `共 ${sorted.length} 条` : ''

  if (!sorted.length) {
    const empty = document.createElement('p')
    empty.className = 'empty-inline'
    empty.textContent = '暂无安全审计记录'
    list.append(empty)
    return
  }

  for (const entry of sorted) {
    const row = document.createElement('div')
    row.className = 'audit-log-item'

    const timeEl = document.createElement('span')
    timeEl.className = 'audit-log-time'
    timeEl.textContent = formatTime(entry.at)

    const badge = document.createElement('span')
    badge.className = 'audit-log-badge'
    badge.textContent = AUDIT_ACTION_LABELS[entry.action] || entry.action || '操作'

    const summaryEl = document.createElement('span')
    summaryEl.className = 'audit-log-summary'
    summaryEl.textContent = entry.summary || ''

    row.append(timeEl, badge, summaryEl)
    list.append(row)
  }
}

/**
 * 从主进程读取当前保险箱的安全审计日志并渲染到管理弹窗。
 * @returns {Promise<void>} 加载完成的 Promise。
 */
async function loadAuditLog() {
  const list = $('audit-log-list')
  list.replaceChildren()
  const loading = document.createElement('p')
  loading.className = 'empty-inline'
  loading.textContent = '正在加载审计日志…'
  list.append(loading)

  const res = await callVault('getAuditLog')
  if (!res.success) {
    list.replaceChildren()
    const errEl = document.createElement('p')
    errEl.className = 'empty-inline'
    errEl.textContent = res.reason || '无法读取审计日志'
    list.append(errEl)
    return
  }

  renderAuditLog(res.entries || res.auditLog || [])
}

/**
 * 为指定输入框绑定选择已有 .kvkey 密钥文件按钮事件。
 * @param {string} buttonId 触发按钮 ID。
 * @param {string} inputId 目标路径输入框 ID。
 * @param {string} errorId 错误提示容器 ID。
 * @returns {void} 无返回值。
 */
function bindKeyfilePicker(buttonId, inputId, errorId) {
  $(buttonId).addEventListener('click', async () => {
    setError(errorId, '')
    const res = await callVault('pickKeyfilePath', { mode: 'open' })
    if (res.success && !res.canceled && res.filePath) {
      $(inputId).value = res.filePath
    } else if (!res.success) {
      setError(errorId, res.reason || '选择 .kvkey 文件失败')
    }
  })
}

/**
 * 为指定输入框绑定生成并绑定新 .kvkey 密钥文件按钮事件。
 * @param {string} buttonId 触发按钮 ID。
 * @param {string} inputId 目标路径输入框 ID。
 * @param {() => string} getDefaultName 获取默认文件名的回调。
 * @param {string} errorId 错误提示容器 ID。
 * @returns {void} 无返回值。
 */
function bindKeyfileGenerator(buttonId, inputId, getDefaultName, errorId) {
  $(buttonId).addEventListener('click', async () => {
    setError(errorId, '')
    const res = await callVault('generateKeyfile', { defaultName: getDefaultName() })
    if (res.success && !res.canceled && res.filePath) {
      $(inputId).value = res.filePath
      showToast(`已生成 256 位密钥文件：${res.filePath}`)
    } else if (!res.success) {
      setError(errorId, res.reason || '生成 .kvkey 文件失败')
    }
  })
}

/**
 * 绑定所有页面事件与主进程交互流程。
 * @returns {void} 无返回值。
 */
function bindAppEvents() {
  bindDialogBaseHandlers()
  bindProtectedCopyHandler()

  // Keyfile 2FA 文件选择与生成控件绑定
  bindKeyfilePicker('pick-create-keyfile-btn', 'create-keyfile-path', 'create-vault-error')
  bindKeyfileGenerator(
    'gen-create-keyfile-btn',
    'create-keyfile-path',
    () => `${$('create-vault-name').value.trim() || 'vault-key'}.kvkey`,
    'create-vault-error'
  )
  bindKeyfilePicker('pick-unlock-keyfile-btn', 'unlock-keyfile-path', 'unlock-error')
  bindKeyfilePicker(
    'pick-rekey-current-keyfile-btn',
    'rekey-current-keyfile-path',
    'vault-manage-error'
  )
  bindKeyfilePicker('pick-rekey-next-keyfile-btn', 'rekey-next-keyfile-path', 'vault-manage-error')
  bindKeyfileGenerator(
    'gen-rekey-next-keyfile-btn',
    'rekey-next-keyfile-path',
    () => `${state.status?.vaultName || 'vault'}-rekey.kvkey`,
    'vault-manage-error'
  )
  bindKeyfilePicker('pick-backup-keyfile-btn', 'backup-keyfile-path', 'backup-password-error')
  bindKeyfileGenerator(
    'gen-backup-keyfile-btn',
    'backup-keyfile-path',
    () => `${state.status?.vaultName || 'vault'}-backup.kvkey`,
    'backup-password-error'
  )

  // 起始页按钮
  $('landing-create-btn').addEventListener('click', () => {
    setError('create-vault-error', '')
    $('create-vault-form').reset()
    $('create-unlock-mode').value = 'password'
    $('create-password-fields').hidden = false
    $('create-shamir-note').hidden = true
    $('create-vault-dialog').showModal()
  })

  $('landing-open-btn').addEventListener('click', async () => {
    const picked = await callVault('pickOpenVaultPath')
    if (picked.success && !picked.canceled && picked.filePath) {
      await handleOpenVaultPath(picked.filePath)
    }
  })

  $('landing-export-script-btn').addEventListener('click', async () => {
    const res = await callVault('exportRecoveryScript')
    if (res.success && !res.canceled) {
      showToast(`已导出零依赖应急解密脚本：${res.filePath}`)
    } else if (!res.success) {
      showToast(res.reason || '导出脚本失败')
    }
  })

  // 新建保险箱弹窗
  $('create-unlock-mode').addEventListener('change', (e) => {
    const isShamir = e.target.value === 'shamir-2of3'
    $('create-password-fields').hidden = isShamir
    $('create-shamir-note').hidden = !isShamir
  })

  $('pick-create-path-btn').addEventListener('click', async () => {
    const name = $('create-vault-name').value.trim() || 'team-keys'
    const res = await callVault('pickSaveVaultPath', { defaultName: `${name}.kvault` })
    if (res.success && !res.canceled && res.filePath) {
      $('create-vault-path').value = res.filePath
    }
  })

  $('create-vault-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    setError('create-vault-error', '')
    const unlockMode = $('create-unlock-mode').value
    const payload = {
      vaultName: $('create-vault-name').value,
      filePath: $('create-vault-path').value,
      unlockMode,
      masterPassword: $('create-master-password').value,
      confirmPassword: $('create-confirm-password').value,
      keyfilePath: $('create-keyfile-path').value.trim() || undefined
    }
    const res = await callVault('createVault', payload)
    if (!res.success) {
      setError('create-vault-error', res.reason || '创建保险箱失败')
      return
    }
    $('create-vault-dialog').close('created')
    $('create-master-password').value = ''
    $('create-confirm-password').value = ''
    $('create-keyfile-path').value = ''
    await applyStatus(res.status)
    if (Array.isArray(res.custodianShares) && res.custodianShares.length > 0) {
      await presentCustodianSharesModal(res.custodianShares)
    }
    showToast('离线密钥保险箱已创建并解锁')
  })

  // 解锁门禁表单
  $('unlock-password-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    setError('unlock-error', '')
    const res = await callVault('unlockPassword', {
      masterPassword: $('unlock-password').value,
      keyfilePath: $('unlock-keyfile-path').value.trim() || undefined
    })
    if (!res.success) {
      setError('unlock-error', res.reason || '解锁失败')
      return
    }
    $('unlock-password').value = ''
    $('unlock-keyfile-path').value = ''
    await applyStatus(res.status)
  })

  $('unlock-shares-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    setError('unlock-error', '')
    const res = await callVault('unlockShares', {
      shares: [$('unlock-share-1').value, $('unlock-share-2').value]
    })
    if (!res.success) {
      setError('unlock-error', res.reason || '共管分片校验失败')
      return
    }
    $('unlock-share-1').value = ''
    $('unlock-share-2').value = ''
    await applyStatus(res.status)
  })

  $('unlock-switch-file-btn').addEventListener('click', async () => {
    wipeSensitiveUiState()
    const res = await callVault('closeVault')
    if (res.success) await applyStatus(res.status)
  })

  // 工具箱入口
  const openToolbox = () => {
    setError('toolbox-error', '')
    $('toolbox-dialog').showModal()
  }
  $('landing-toolbox-btn').addEventListener('click', openToolbox)
  $('unlock-toolbox-btn').addEventListener('click', openToolbox)
  $('toolbox-btn').addEventListener('click', openToolbox)

  document.querySelectorAll('[data-toolbox-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setError('toolbox-error', '')
      switchTabGroup('data-toolbox-tab', btn.getAttribute('data-toolbox-tab'), 'toolbox-panel')
    })
  })

  $('tb-run-xor2shamir-btn').addEventListener('click', async () => {
    setError('toolbox-error', '')
    const shares = $('tb-xor-shares')
      .value.split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const res = await callVault('toolbox', { action: 'xorToShamir', shares })
    if (!res.success) {
      setError('toolbox-error', res.reason || '转换失败')
      return
    }
    $('tb-xor2shamir-output').value =
      `主密钥 8 位指纹: ${res.result.fingerprint}\n\n` +
      res.result.shares
        .map((s, i) => `${i < 3 ? '[线上部署]' : '[离线热备]'} #${i + 1}: ${s}`)
        .join('\n')
  })

  $('tb-run-genshamir-btn').addEventListener('click', async () => {
    setError('toolbox-error', '')
    const res = await callVault('toolbox', {
      action: 'generateShamir',
      systemName: $('tb-gen-system').value,
      env: $('tb-gen-env').value
    })
    if (!res.success) {
      setError('toolbox-error', res.reason || '生成失败')
      return
    }
    const lines = [`主密钥 8 位指纹: ${res.result.fingerprint}`]
    if (res.result.derivedFingerprints) {
      const fp = res.result.derivedFingerprints
      lines.push(`HKDF 指纹 -> 中间件:${fp.middleware} | API:${fp.api} | 鉴权:${fp.auth}`)
    }
    lines.push('')
    res.result.shares.forEach((s, i) => {
      lines.push(`${i < 3 ? '[线上部署]' : '[离线热备]'} #${i + 1}: ${s}`)
    })
    $('tb-genshamir-output').value = lines.join('\n')
  })

  $('tb-run-verify-btn').addEventListener('click', async () => {
    setError('toolbox-error', '')
    const out = $('tb-verify-result')
    out.hidden = true
    const shares = $('tb-v-shares')
      .value.split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const res = await callVault('toolbox', {
      action: 'verifyAndDecrypt',
      shares,
      systemName: $('tb-v-system').value,
      env: $('tb-v-env').value,
      category: $('tb-v-category').value,
      useHkdf: $('tb-v-hkdf').checked,
      ciphertext: $('tb-v-cipher').value
    })
    if (!res.success) {
      setError('toolbox-error', res.reason || '试解密失败')
      return
    }
    out.hidden = false
    out.textContent = `验真通过 [${res.result.format}] · 模式 ${res.result.mode} · 指纹 ${res.result.activeFingerprint}\n明文：${res.result.plaintext}`
  })

  // 工作台顶部搜索与筛选
  $('vault-search').addEventListener('input', (e) => {
    state.filter.query = e.target.value
    $('clear-search-btn').hidden = !e.target.value
    refreshRecords()
  })

  $('clear-search-btn').addEventListener('click', () => {
    $('vault-search').value = ''
    $('clear-search-btn').hidden = true
    state.filter.query = ''
    refreshRecords()
  })

  $('filter-env').addEventListener('change', (e) => {
    state.filter.env = e.target.value
    refreshRecords()
  })

  $('filter-scope').addEventListener('change', (e) => {
    state.filter.scope = e.target.value
    refreshRecords()
  })

  document.querySelectorAll('.cat-btn[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-mode') || 'all'
      state.filter.mode = mode
      document.querySelectorAll('.cat-btn[data-mode]').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn))
      })
      refreshRecords()
    })
  })

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !$('vault-screen').hidden) {
      e.preventDefault()
      $('vault-search').focus()
    }
  })

  // 窗口失去焦点时立即清零内存明文并恢复详情页遮罩状态。
  window.addEventListener('blur', () => {
    if (state.sharesRevealed || state.selectedSecret) {
      clearRevealedSecrets(true)
    }
  })

  $('lock-now-btn').addEventListener('click', async () => {
    clearRevealedSecrets(true)
    wipeSensitiveUiState()
    const res = await callVault('lock')
    if (res.success) await applyStatus(res.status)
  })

  // 一键生成系统记录
  $('generate-record-btn').addEventListener('click', () => {
    setError('generate-record-error', '')
    $('generate-record-form').reset()
    $('gen-version').value = 'v1'
    $('generate-record-dialog').showModal()
  })

  $('generate-record-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    setError('generate-record-error', '')
    const tags = $('gen-tags')
      .value.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const res = await callVault('generateSystem', {
      systemName: $('gen-system-name').value,
      env: $('gen-env').value,
      scope: $('gen-scope').value,
      keyVersion: $('gen-version').value,
      tags,
      notes: $('gen-notes').value
    })
    if (!res.success) {
      setError('generate-record-error', res.reason || '生成失败')
      return
    }
    $('generate-record-dialog').close('generated')
    state.selectedId = res.record.id
    await refreshRecords()
    showToast(`已生成 ${res.record.systemName} (${res.record.env}) Shamir 3-of-5 分片`)
  })

  // 手动录入 / 编辑记录
  $('create-record-btn').addEventListener('click', () => {
    state.editingRecordId = null
    $('record-editor-title').textContent = '手动录入系统密钥分片'
    setError('record-editor-error', '')
    $('record-editor-form').reset()
    $('edit-version').value = 'v1'
    $('record-editor-dialog').showModal()
  })

  $('detail-edit-btn').addEventListener('click', async () => {
    const rec = state.records.find((r) => r.id === state.selectedId)
    if (!rec) return

    // 仅在点击编辑时按需拉取当前记录明文，避免在浏览列表时常驻内存。
    const secretRes = await callVault('getSecrets', { id: rec.id })
    if (!secretRes.success || !secretRes.secret) {
      showToast(secretRes.reason || '读取分片详情失败')
      return
    }

    state.editingRecordId = rec.id
    $('record-editor-title').textContent = `编辑 ${rec.systemName} (${rec.env})`
    setError('record-editor-error', '')
    $('edit-system-name').value = rec.systemName
    $('edit-env').value = rec.env
    $('edit-scope').value = rec.scope
    $('edit-version').value = rec.keyVersion
    $('edit-shares').value = (secretRes.secret.shares || []).join('\n')
    $('edit-tags').value = (rec.tags || []).join(', ')
    $('edit-notes').value = secretRes.secret.notes || ''
    $('record-editor-dialog').showModal()
  })

  $('record-editor-dialog').addEventListener('close', () => {
    // 弹窗关闭后立即清空分片与备注输入框，防止明文残留在 DOM 节点中。
    $('edit-shares').value = ''
    $('edit-notes').value = ''
    state.editingRecordId = null
  })

  $('record-editor-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    setError('record-editor-error', '')
    const shares = $('edit-shares')
      .value.split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const tags = $('edit-tags')
      .value.split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const payload = {
      ...(state.editingRecordId ? { id: state.editingRecordId } : {}),
      systemName: $('edit-system-name').value,
      env: $('edit-env').value,
      scope: $('edit-scope').value,
      keyVersion: $('edit-version').value,
      shares,
      tags,
      notes: $('edit-notes').value
    }
    const op = state.editingRecordId ? 'updateRecord' : 'createRecord'
    const res = await callVault(op, payload)
    if (!res.success) {
      setError('record-editor-error', res.reason || '保存失败')
      return
    }
    $('record-editor-dialog').close('saved')
    state.selectedId = res.record.id
    await refreshRecords()
    showToast('系统分片记录已加密保存')
  })

  // 详情页交互
  $('detail-toggle-shares-btn').addEventListener('click', async () => {
    const summary = state.records.find((r) => r.id === state.selectedId)
    if (!summary) return

    if (state.sharesRevealed) {
      clearRevealedSecrets(true)
      return
    }

    // 仅在用户显式点击「显示明文」时按需请求明文并启动 30 秒自动遮罩。
    const secretRes = await callVault('getSecrets', { id: summary.id })
    if (!secretRes.success || !secretRes.secret) {
      showToast(secretRes.reason || '读取分片详情失败')
      return
    }
    if (state.selectedId !== summary.id || !state.status?.unlocked) {
      return
    }

    state.selectedSecret = secretRes.secret
    state.sharesRevealed = true
    startRevealAutoHideTimer()
    renderDetailPane(summary, state.selectedSecret)
  })

  $('detail-upgrade-btn').addEventListener('click', async () => {
    if (!state.selectedId) return
    const res = await callVault('upgradeToShamir', { id: state.selectedId })
    if (!res.success) {
      showToast(res.reason || '无损升级失败')
      return
    }
    await refreshRecords()
    showToast(`已无损升级为 Shamir 3-of-5（指纹 ${res.record.fingerprint} 保持不变）`)
  })

  $('detail-delete-btn').addEventListener('click', () => {
    const summary = state.records.find((r) => r.id === state.selectedId)
    if (!summary) return
    state.pendingDeleteId = summary.id
    $('confirm-delete-desc').textContent =
      `即将从当前 .kvault 保险箱删除「${summary.systemName} (${summary.env} · ${summary.keyVersion})」，此操作不可撤销。`
    $('confirm-delete-dialog').showModal()
  })

  $('confirm-delete-dialog').addEventListener('close', async () => {
    const result = $('confirm-delete-dialog').returnValue
    const targetId = state.pendingDeleteId
    state.pendingDeleteId = null
    if (result === 'confirm' && targetId) {
      const res = await callVault('deleteRecord', { id: targetId })
      if (res.success) {
        if (state.selectedId === targetId) state.selectedId = null
        await refreshRecords()
        showToast('系统密钥记录已删除')
      } else {
        showToast(res.reason || '删除失败')
      }
    }
  })

  // 密文加密 / 验真 / 预检弹窗
  $('detail-verify-btn').addEventListener('click', () => {
    const rec = state.records.find((r) => r.id === state.selectedId)
    if (!rec) return
    $('verify-record-context').textContent =
      `当前上下文：系统 ${rec.systemName} · 环境 ${rec.env} · 作用域 ${SCOPE_LABELS[rec.scope] || rec.scope}`
    if (rec.scope !== 'root-hkdf') {
      $('verify-category').value = rec.scope
    }
    setError('verify-error', '')
    $('verify-decrypt-result').hidden = true
    $('verify-preflight-result').hidden = true
    $('verify-ciphertext-output').value = ''
    switchTabGroup('data-verify-tab', 'encrypt', 'verify-panel')
    $('verify-dialog').showModal()
  })

  document.querySelectorAll('[data-verify-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setError('verify-error', '')
      switchTabGroup('data-verify-tab', btn.getAttribute('data-verify-tab'), 'verify-panel')
    })
  })

  $('verify-run-encrypt-btn').addEventListener('click', async () => {
    if (!state.selectedId) return
    setError('verify-error', '')
    const res = await callVault('encryptWithRecord', {
      id: state.selectedId,
      plaintext: $('verify-plaintext-input').value,
      category: $('verify-category').value
    })
    if (!res.success) {
      setError('verify-error', res.reason || '加密失败')
      return
    }
    $('verify-ciphertext-output').value = res.ciphertext
  })

  $('verify-run-decrypt-btn').addEventListener('click', async () => {
    if (!state.selectedId) return
    setError('verify-error', '')
    const out = $('verify-decrypt-result')
    out.hidden = true
    const res = await callVault('verifyWithRecord', {
      id: state.selectedId,
      ciphertext: $('verify-ciphertext-input').value,
      category: $('verify-category').value
    })
    if (!res.success) {
      setError('verify-error', res.reason || '试解密验真失败')
      return
    }
    out.hidden = false
    out.textContent = `验真通过 [${res.format}] · 指纹 ${res.fingerprint}\n明文：${res.plaintext}`
    await refreshRecords()
  })

  $('verify-run-preflight-btn').addEventListener('click', async () => {
    if (!state.selectedId) return
    setError('verify-error', '')
    const out = $('verify-preflight-result')
    out.hidden = true
    const lines = $('verify-preflight-input')
      .value.split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
    const entries = lines.map((line, index) => {
      const eqIdx = line.indexOf('=')
      if (eqIdx === -1) {
        return { keyName: `line_${index + 1}`, ciphertext: line }
      }
      return {
        keyName: line.slice(0, eqIdx).trim(),
        ciphertext: line.slice(eqIdx + 1).trim()
      }
    })
    const res = await callVault('preflightWithRecord', {
      id: state.selectedId,
      category: $('verify-category').value,
      entries
    })
    if (!res.success) {
      setError('verify-error', res.reason || '预检失败')
      return
    }
    const rpt = res.report
    out.hidden = false
    if (rpt.passed) {
      out.textContent = `预检通过：共 ${rpt.total} 项全部解密成功。`
    } else {
      const details = rpt.failures.map((f) => `- ${f.keyName}: ${f.reason}`).join('\n')
      out.textContent = `预检拦截（通过 ${rpt.okCount}/${rpt.total}）：\n${details}`
    }
  })

  // 批量导入 JSON
  $('batch-import-btn').addEventListener('click', () => {
    setError('batch-import-error', '')
    $('batch-import-result').hidden = true
    $('batch-import-dialog').showModal()
  })

  $('import-pick-json-btn').addEventListener('click', async () => {
    const res = await callVault('readImportJsonFile')
    if (res.success && !res.canceled) {
      $('batch-import-json').value = res.rawJson || ''
    } else if (!res.success) {
      setError('batch-import-error', res.reason || '读取文件失败')
    }
  })

  $('batch-import-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    setError('batch-import-error', '')
    const resultBox = $('batch-import-result')
    resultBox.hidden = true
    const res = await callVault('batchImport', {
      rawJson: $('batch-import-json').value,
      conflictStrategy: $('import-conflict-strategy').value
    })
    if (!res.success) {
      setError('batch-import-error', res.reason || '导入失败')
      return
    }
    const errText =
      res.errors?.length > 0
        ? `\n异常项（${res.errors.length}）：\n` +
          res.errors
            .map((err) => `#${err.index + 1} ${err.systemName || ''}: ${err.reason}`)
            .join('\n')
        : ''
    resultBox.hidden = false
    resultBox.textContent = `导入完成：新增 ${res.imported} 条，覆盖 ${res.updated} 条，跳过 ${res.skipped} 条。${errText}`
    await refreshRecords()
  })

  // Azure DevOps 导出
  $('ado-export-btn').addEventListener('click', async () => {
    renderEnvSelect($('ado-export-env'), state.envs, 'all')
    await refreshAdoExportPreview()
    $('ado-export-dialog').showModal()
  })

  $('ado-export-env').addEventListener('change', refreshAdoExportPreview)

  $('ado-copy-btn').addEventListener('click', async () => {
    const res = await callVault('copySensitive', { text: $('ado-export-preview').value })
    if (res.success) showToast('已复制 Azure DevOps 线上分片 JSON')
  })

  $('ado-save-btn').addEventListener('click', async () => {
    const res = await callVault('saveAdoExport', { env: $('ado-export-env').value })
    if (res.success && !res.canceled) {
      showToast(`已保存 ${res.count} 个变量组到 ${res.filePath}`)
    } else if (!res.success) {
      showToast(res.reason || '保存失败')
    }
  })

  // 保险箱设置、重封装与副本备份
  $('vault-manage-btn').addEventListener('click', () => {
    const s = state.status?.settings || {}
    $('setting-auto-lock').value = String(s.autoLockMinutes ?? 5)
    $('setting-clipboard-clear').value = String(s.clipboardClearSeconds ?? 30)
    $('setting-lock-on-hide').checked = s.lockOnHide !== false

    const isShamirVault = state.status?.unlockMode === 'shamir-2of3'
    const hasKeyfile = !isShamirVault && state.status?.hasKeyfile === true
    $('rekey-current-password-wrap').hidden = isShamirVault
    $('rekey-current-keyfile-wrap').hidden = !hasKeyfile
    $('rekey-current-shares-wrap').hidden = !isShamirVault
    $('rekey-current-password').value = ''
    $('rekey-current-keyfile-path').value = ''
    $('rekey-current-shares').value = ''
    $('rekey-new-password').value = ''
    $('rekey-confirm-password').value = ''
    $('rekey-next-keyfile-path').value = ''
    $('rekey-next-mode').value = state.status?.unlockMode || 'password'
    $('rekey-new-password-wrap').hidden = isShamirVault
    $('rekey-next-keyfile-wrap').hidden = $('rekey-next-mode').value !== 'password'
    setError('vault-manage-error', '')
    void loadAuditLog()
    $('vault-manage-dialog').showModal()
  })

  $('rekey-next-mode').addEventListener('change', (e) => {
    const isPasswordNext = e.target.value === 'password'
    $('rekey-new-password-wrap').hidden = !isPasswordNext
    $('rekey-next-keyfile-wrap').hidden = !isPasswordNext
  })

  $('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    setError('vault-manage-error', '')
    const res = await callVault('updateSettings', {
      autoLockMinutes: Number($('setting-auto-lock').value),
      clipboardClearSeconds: Number($('setting-clipboard-clear').value),
      lockOnHide: $('setting-lock-on-hide').checked
    })
    if (!res.success) {
      setError('vault-manage-error', res.reason || '保存设置失败')
      return
    }
    state.status = res.status
    showToast('安全策略已加密保存')
  })

  $('rekey-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    setError('vault-manage-error', '')
    const nextMode = $('rekey-next-mode').value
    const currentShares = $('rekey-current-shares')
      .value.split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const res = await callVault('rekeyVault', {
      currentPassword: $('rekey-current-password').value,
      currentKeyfilePath: $('rekey-current-keyfile-path').value.trim() || undefined,
      currentShares,
      nextUnlockMode: nextMode,
      newPassword: $('rekey-new-password').value,
      confirmPassword: $('rekey-confirm-password').value,
      nextKeyfilePath:
        nextMode === 'password' ? $('rekey-next-keyfile-path').value.trim() || undefined : undefined
    })
    if (!res.success) {
      setError('vault-manage-error', res.reason || '重封装失败')
      return
    }
    $('rekey-current-password').value = ''
    $('rekey-current-keyfile-path').value = ''
    $('rekey-current-shares').value = ''
    $('rekey-new-password').value = ''
    $('rekey-confirm-password').value = ''
    $('rekey-next-keyfile-path').value = ''
    $('vault-manage-dialog').close('rekeyed')
    await applyStatus(res.status)
    if (Array.isArray(res.custodianShares) && res.custodianShares.length > 0) {
      await presentCustodianSharesModal(res.custodianShares)
    }
    showToast('保险箱解锁方式已更新')
  })

  $('export-backup-password-btn').addEventListener('click', () => {
    setError('backup-password-error', '')
    $('backup-password-form').reset()
    $('backup-password-dialog').showModal()
  })

  $('backup-password-form').addEventListener('submit', async (e) => {
    e.preventDefault()
    setError('backup-password-error', '')
    const res = await callVault('exportBackupCopy', {
      unlockMode: 'password',
      masterPassword: $('backup-master-password').value,
      confirmPassword: $('backup-confirm-password').value,
      keyfilePath: $('backup-keyfile-path').value.trim() || undefined
    })
    if (!res.success) {
      setError('backup-password-error', res.reason || '导出副本失败')
      return
    }
    $('backup-master-password').value = ''
    $('backup-confirm-password').value = ''
    $('backup-keyfile-path').value = ''
    $('backup-password-dialog').close('exported')
    if (!res.canceled) {
      showToast(`已导出独立加密副本：${res.filePath}`)
    }
  })

  $('export-backup-shamir-btn').addEventListener('click', async () => {
    setError('vault-manage-error', '')
    const res = await callVault('exportBackupCopy', { unlockMode: 'shamir-2of3' })
    if (!res.success) {
      setError('vault-manage-error', res.reason || '导出副本失败')
      return
    }
    if (!res.canceled) {
      if (Array.isArray(res.custodianShares) && res.custodianShares.length > 0) {
        await presentCustodianSharesModal(res.custodianShares)
      }
      showToast(`已导出 2-of-3 共管副本：${res.filePath}`)
    }
  })

  $('export-recovery-script-btn').addEventListener('click', async () => {
    const res = await callVault('exportRecoveryScript')
    if (res.success && !res.canceled) {
      showToast(`已导出零依赖应急解密脚本：${res.filePath}`)
    } else if (!res.success) {
      setError('vault-manage-error', res.reason || '导出脚本失败')
    }
  })

  $('close-vault-file-btn').addEventListener('click', async () => {
    $('vault-manage-dialog').close('closed-file')
    wipeSensitiveUiState()
    const res = await callVault('closeVault')
    if (res.success) await applyStatus(res.status)
  })
}

/**
 * 初始化插件页面并订阅宿主锁定事件与文件进入事件。
 * @returns {Promise<void>} 初始化完成的 Promise。
 */
async function bootstrap() {
  bindAppEvents()

  window.keyVault.onLocked(async () => {
    clearRevealedSecrets(true)
    wipeSensitiveUiState()
    const res = await callVault('status')
    if (res.success) await applyStatus(res.status)
  })

  if (window.ztools?.onPluginEnter) {
    window.ztools.onPluginEnter(async (action = {}) => {
      if (action?.type === 'files' && Array.isArray(action?.payload) && action.payload[0]?.path) {
        await handleOpenVaultPath(action.payload[0].path)
        return
      }
      const res = await callVault('status')
      if (res.success) await applyStatus(res.status)
    })
  }

  const res = await callVault('status')
  if (res.success) {
    await applyStatus(res.status)
  }
}

bootstrap()
