const icons = {
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  text: '<path d="M5 5h14M12 5v14M8 19h8"/>',
  image:
    '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8" cy="9" r="1.5"/><path d="m4 17 5-5 4 4 3-3 5 5"/>',
  file: '<path d="M5 3h9l5 5v13H5zM14 3v6h5M8 13h8M8 16h6"/>',
  folder: '<path d="M3 7h7l2 2h9v11H3zM3 7V5h7l2 2h9v2"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/>',
  box: '<rect x="4" y="6" width="16" height="15" rx="2"/><path d="M3 3h18v4H3zM9 11h6"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/>',
  eye: '<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  settings:
    '<path d="M4 7h2m6 0h8M4 17h8m6 0h2"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>'
}
const labels = { text: '文本', image: '图片', file: '文件' }
const pageSize = 50
const maxSelection = 100
const textPreviewLimit = 8192
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23'
})

/**
 * 查找页面中固定的控件。
 * @param {string} selector 控件选择器。
 * @returns {Element|null} 匹配的第一个控件。
 */
function $(selector) {
  return document.querySelector(selector)
}

const list = $('#list')
const detail = $('#detail')
const dock = $('#dock')
const search = $('#search')
const settingsDialog = $('#dialog')
const confirmDialog = $('#confirm')
const menu = $('#context-menu')
const selection = new Set()
const selectedRecords = new Map()
const rows = new Map()
const itemById = new Map()
const dockButtons = {
  favorite: dock.querySelector('[data-action="favorite"]'),
  delete: dock.querySelector('[data-action="delete"]'),
  copy: dock.querySelector('[data-action="copy"]'),
  paste: dock.querySelector('[data-action="paste"]'),
  pasteLabel: dock.querySelector('[data-action="paste"] span'),
  queue: dock.querySelector('[data-action="queue"]'),
  board: dock.querySelector('[data-action="board"]'),
  editBoard: dock.querySelector('[data-action="edit-board"]')
}
const previewRequests = new Map()
const thumbnailRequests = new Map()
const thumbnailCache = new Map()
const maxThumbnailCache = 60
const visibleThumbnails = new Set()
const loadingThumbnails = new Set()
let items = []
let activeId = null
let renderedActiveId = null
let renderedExpandedId = null
let renderedMultiMode = false
let expandedId = null
let anchorId = null
let multiMode = false
let keepVisible = false
let visibilityRequest = 0
let view = 'history'
let type = 'all'
let query = ''
let total = 0
let counts = {}
let listVersion = 0
let pendingPage = null
let readingList = false
let listState = 'loading'
let listError = ''
let searchTimer
let liveRefreshTimer
let toastTimer
let settings = null
let imageUsageRequest = 0
let session = 0
let sessionActive = false
let writing = false
let confirmAction = null
let inlinePreviewId = null
let quickPasteId = null
let rowClickOrigin = null
let nextOffset = 0

/**
 * 生成固定图标，所有图形定义均来自本地常量。
 * @param {string} name 图标名称。
 * @returns {string} SVG 标记。
 */
function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name]}</svg>`
}

/**
 * 将剪贴板内容与记录元数据安全地嵌入文本或带引号的属性。
 * @param {unknown} value 原始文本值。
 * @returns {string} 转义后的值。
 */
function escape(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  return String(value ?? '').replace(/[&<>"']/g, (character) => entities[character])
}

/**
 * 调用当前插件的宿主接口，将连接异常统一成可显示的结果。
 * @param {string} operation 宿主操作名称。
 * @param {object} payload 操作参数。
 * @returns {Promise<object>} 宿主结果或本地连接失败提示。
 */
async function invoke(operation, payload = {}) {
  try {
    return await window.clipboardHistory.invoke(operation, payload)
  } catch {
    return { success: false, reason: '无法连接剪贴板，请重新打开后重试。' }
  }
}

/**
 * 显示操作结果，设置窗口打开时将提示放在窗口内部。
 * @param {string} message 面向用户的反馈。
 * @returns {void} 无返回值。
 */
function notify(message) {
  if (settingsDialog.open) {
    const feedback = $('#settings-feedback')
    feedback.textContent = message
    feedback.hidden = false
    return
  }
  const toast = $('#toast')
  clearTimeout(toastTimer)
  toast.textContent = message
  toast.hidden = false
  toastTimer = setTimeout(() => {
    toast.hidden = true
  }, 4500)
}

/**
 * 将当前选择提取为有序列表；多选模式严格按点选顺序排列，并保留被搜索或筛选隐藏的已选条目。
 * @returns {Array<object>} 单选条目或按点选顺序排列的勾选条目。
 */
function chosen() {
  if (!multiMode) {
    const active = itemById.get(activeId)
    return active ? [active] : []
  }
  // Set 遍历严格保持勾选插入顺序，使点选角标 ①②③ 与粘贴顺序完全一致。
  return [...selection].map((id) => itemById.get(id) ?? selectedRecords.get(id)).filter(Boolean)
}

/**
 * 构建连续粘贴/悬浮板有序文本编号：多选按点选顺序，单选从当前行向顶部按最早复制顺序排列。
 * @returns {string[]} 可以连续粘贴的文本编号，保留重复复制。
 */
function queueIds() {
  if (!/Win/.test(navigator.platform)) return []
  const group = multiMode
    ? chosen()
    : items.slice(0, items.findIndex((item) => item.id === activeId) + 1).reverse()
  // 避免跳过失效行或夹杂的图片导致表单字段错位。
  if (group.length > maxSelection || group.some((item) => item.type !== 'text' || !item.available))
    return []
  const ids = group.flatMap((item) => Array(item.repeatCount || 1).fill(item.id))
  return ids.length >= 2 && ids.length <= maxSelection ? ids : []
}

/**
 * 解释所选内容不能执行复制和粘贴的原因。
 * @param {Array<object>} group 当前操作对象。
 * @returns {string} 原因，内容可使用时为空。
 */
function unavailableReason(group) {
  if (group.length > 1 && group.some((item) => item.type !== group[0].type)) {
    return '不同类型的内容无法合并，请只选择文本或只选择文件。'
  }
  if (group.length > 1 && group[0].type === 'image') return '多张图片无法合并，请选择一张图片。'
  const unavailable = group.find((item) => !item.available)
  if (unavailable?.type === 'file') return '原文件已移动或删除，无法复制和粘贴。'
  if (unavailable?.type === 'image') return '图片未保存或已失效，无法复制和粘贴。'
  return unavailable ? '这条记录已失效，无法复制和粘贴。' : ''
}

/**
 * 生成列表标题，保留原内容供展开时查看。
 * @param {object} item 剪贴板记录。
 * @returns {string} 单行列表标题。
 */
function itemTitle(item) {
  if (item.type === 'file')
    return item.files?.map((file) => file.name).join('、') || item.preview || '文件'
  if (item.type === 'image') return item.resolution ? `图片 · ${item.resolution}` : '图片'
  return (item.preview ?? item.content ?? '').replace(/\s+/g, ' ').trim() || '空白文本'
}

/**
 * 创建带有真实记录信息和行尾详情按钮的列表行。
 * @param {object} item 当前记录。
 * @param {number} index 筛选后的位置。
 * @returns {string} 安全的条目标记。
 */
function rowMarkup(item, index) {
  const timestamp = new Date(item.timestamp)
  const validDate = Number.isFinite(timestamp.getTime())
  const time = validDate
    ? `<time datetime="${timestamp.toISOString()}">${dateFormat.format(timestamp)}</time>`
    : ''
  const missing =
    item.type === 'file' ? '文件已失效' : item.type === 'image' ? '图片不可用' : '内容已失效'
  const thumbnail =
    item.type === 'image' && item.available
      ? '<img class="thumbnail" alt="" width="31" height="31" hidden>'
      : ''
  return `<div role="option" aria-selected="false" data-id="${escape(item.id)}" id="record-${index}" class="item">
    <div class="item-symbol ${item.type}">${icon(item.type)}${thumbnail}</div>
    <div class="item-copy">
      <div class="item-title">${escape(itemTitle(item))}</div>
      <div class="item-meta"><span>${labels[item.type]}${item.repeatCount > 1 && /Win/.test(navigator.platform) ? ' ×' + item.repeatCount : ''}</span>${time}
        ${item.appName ? `<span title="${escape(item.appName)}">${escape(item.appName)}</span>` : ''}
        ${item.available ? '' : `<span class="invalid">${missing}</span>`}
      </div>
    </div>
    <div class="item-tail">
      ${item.favorite ? `<span class="star" title="已收藏" aria-label="已收藏">${icon('star')}</span>` : ''}
      <span class="affordance">${multiMode ? '<span class="check" aria-hidden="true"></span>' : index < 5 ? `<kbd class="quick-key">Alt+${index + 1}</kbd>` : ''}</span>
      <button
        type="button"
        class="icon-button detail-toggle"
        data-action="toggle-detail"
        aria-label="查看详情"
        aria-expanded="false"
        title="查看详情"
        tabindex="-1"
      >${icon('eye')}</button>
    </div>
  </div>`
}

/**
 * 读取图片原图数据地址，供展开详情高清晰度预览使用。
 * @param {string} id 图片记录 ID。
 * @returns {Promise<object>} 数据地址或可显示的失败原因。
 */
function requestPreview(id) {
  if (previewRequests.has(id)) return previewRequests.get(id)
  const request = invoke('preview', { id })
    .then((result) => {
      if (result.success && !/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(result.dataUrl)) {
        return { success: false, reason: '无法显示此图片。' }
      }
      return result
    })
    .finally(() => {
      previewRequests.delete(id)
    })
  previewRequests.set(id, request)
  return request
}

/**
 * 读取并缓存列表缩略图，避免滚动往返时重复走 IPC 读取原图。
 * @param {string} id 图片记录 ID。
 * @returns {Promise<object>} 缩略图数据地址或失败原因。
 */
function requestThumbnail(id) {
  const cached = thumbnailCache.get(id)
  if (cached) {
    thumbnailCache.delete(id)
    thumbnailCache.set(id, cached)
    return Promise.resolve({ success: true, dataUrl: cached })
  }
  if (thumbnailRequests.has(id)) return thumbnailRequests.get(id)
  const request = invoke('thumbnail', { id })
    .then((result) => {
      if (result.success && !/^data:image\/(?:png|jpeg|gif|webp);base64,/.test(result.dataUrl)) {
        return { success: false, reason: '无法显示此图片。' }
      }
      if (result.success) {
        thumbnailCache.set(id, result.dataUrl)
        if (thumbnailCache.size > maxThumbnailCache) {
          const oldestKey = thumbnailCache.keys().next().value
          if (oldestKey !== undefined) thumbnailCache.delete(oldestKey)
        }
      }
      return result
    })
    .finally(() => {
      thumbnailRequests.delete(id)
    })
  thumbnailRequests.set(id, request)
  return request
}

/**
 * 为可见缩略图启动有限的并行读取，离开可见区域后释放数据。
 * @returns {void} 无返回值。
 */
function loadThumbnails() {
  for (const image of visibleThumbnails) {
    if (loadingThumbnails.size >= 3) break
    if (image.dataset.loaded || loadingThumbnails.has(image)) continue
    loadingThumbnails.add(image)
    const id = image.closest('[data-id]').dataset.id
    // 请求返回时重新核对图片仍属于当前可见列表。
    void requestThumbnail(id)
      .then(async (result) => {
        if (!visibleThumbnails.has(image) || !image.isConnected) return
        image.dataset.loaded = 'true'
        if (!result.success) return
        image.src = result.dataUrl
        // 解码成功后才替换占位图标，失败时继续显示占位图标。
        const decoded = await image.decode().then(
          () => true,
          () => false
        )
        if (!decoded) {
          image.removeAttribute('src')
          return
        }
        if (visibleThumbnails.has(image) && image.isConnected) image.hidden = false
      })
      .finally(() => {
        loadingThumbnails.delete(image)
        loadThumbnails()
      })
  }
}

/**
 * 按滚动容器的可见范围调度或释放缩略图。
 * @param {Array<IntersectionObserverEntry>} entries 发生变化的图片。
 * @returns {void} 无返回值。
 */
function onThumbnailVisibility(entries) {
  for (const { target: container, isIntersecting } of entries) {
    const target = container.querySelector('.thumbnail')
    if (isIntersecting && target.isConnected) {
      visibleThumbnails.add(target)
    } else {
      visibleThumbnails.delete(target)
      target.hidden = true
      target.removeAttribute('src')
      delete target.dataset.loaded
    }
  }
  loadThumbnails()
}

// 观察固定尺寸的容器，隐藏的图片自身不参与可见范围测量。
const thumbnailObserver = new IntersectionObserver(onThumbnailVisibility, { root: list })

/**
 * 清空当前列表和图片节点，保持宿主已缓存页面的隐私边界。
 * @returns {void} 无返回值。
 */
function clearRows() {
  thumbnailObserver.disconnect()
  visibleThumbnails.clear()
  rows.clear()
  itemById.clear()
  renderedActiveId = null
  renderedExpandedId = null
  renderedMultiMode = multiMode
  list.replaceChildren()
  detail.replaceChildren()
  detail.hidden = true
  inlinePreviewId = null
}

/**
 * 在已加载列表尾部追加新记录，不替换现有选择或预览节点。
 * @param {Array<object>} page 新页面的记录。
 * @returns {void} 无返回值。
 */
function appendRows(page) {
  let index = rows.size
  for (const item of page) itemById.set(item.id, item)
  const markup = page.map((item) => rowMarkup(item, index++)).join('')
  const previous = list.lastElementChild
  list.insertAdjacentHTML('beforeend', markup)
  let row = previous ? previous.nextElementSibling : list.firstElementChild
  while (row) {
    rows.set(row.dataset.id, row)
    const thumbnail = row.querySelector('.thumbnail')
    if (thumbnail) thumbnailObserver.observe(thumbnail.parentElement)
    row = row.nextElementSibling
  }
}

/**
 * 判断列表是否已接近底部，避免条目较多时底部长期占着「加载更多」按钮。
 * @returns {boolean} 距离底部不足 110px 时返回 true。
 */
function isNearListBottom() {
  return list.scrollHeight - list.scrollTop - list.clientHeight < 110
}

/**
 * 根据列表读取结果提供加载、失败或空状态引导。
 * @returns {void} 无返回值。
 */
function paintListStatus() {
  const status = $('#list-message')
  const more = $('#load-more')
  const hasMore = items.length > 0 && nextOffset < total
  status.hidden = items.length > 0
  // 仅在加载下一页、请求失败或已滚至底部且仍有数据时显示底部按钮。
  more.hidden =
    items.length === 0 ||
    (listState !== 'error' && (!hasMore || (listState !== 'loading' && !isNearListBottom())))
  more.disabled = listState === 'loading'
  more.textContent =
    listState === 'error' ? '加载失败，重试' : listState === 'loading' ? '正在加载…' : '加载更多'
  list.setAttribute('aria-busy', String(listState === 'loading'))
  if (items.length) return
  if (listState === 'loading') {
    status.innerHTML = '<p role="status">正在读取剪贴板…</p>'
    return
  }
  if (listState === 'error') {
    status.innerHTML = `<strong>读取失败</strong><p>${escape(listError)}</p><button data-action="load-more">重试</button>`
    return
  }
  if (query.trim() || type !== 'all') {
    status.innerHTML = `${icon('search')}<strong>没有找到相关内容</strong><p>试试更短的关键词，或切换内容类型。</p><button data-action="clear-filters">清除筛选</button>`
    return
  }
  status.innerHTML =
    view === 'favorites'
      ? `${icon('star')}<strong>把常用内容留在这里</strong><p>选中一条记录，点击星标即可收藏。</p><button data-action="show-history">查看历史记录</button>`
      : `${icon('box')}<strong>下一次复制，从这里找回</strong><p>${settings?.paused ? '恢复记录后，新复制的内容会出现在这里。' : '复制文本、图片或文件后，它们会出现在这里。'}</p>`
}

/**
 * 更新两个顶部栏以及当前分组的提示。
 * @returns {void} 无返回值。
 */
function paintControls() {
  for (const tab of document.querySelectorAll('[data-tab]')) {
    tab.setAttribute('aria-pressed', String(view === tab.dataset.tab))
  }
  const paused = settings?.paused === true
  const pauseButton = $('#pause')
  pauseButton.disabled = !settings || writing
  pauseButton.classList.toggle('paused', paused)
  pauseButton.title = paused ? '恢复记录' : '暂停记录新的复制内容'
  pauseButton.querySelector('span').textContent = settings
    ? paused
      ? '已暂停记录'
      : '正在记录'
    : '记录状态未知'
  $('#resume').disabled = writing
  $('#pause-banner').hidden = !paused
  $('#clear-search').hidden = !query
  $('#type-filter').value = type
  $('#history-count').textContent = counts.history ?? ''
  $('#favorite-count').textContent = counts.favorites ?? ''
  $('#multi-mode').setAttribute('aria-pressed', String(multiMode))
  $('#multi-mode').textContent = multiMode ? '退出多选' : '多选'
  list.setAttribute('aria-multiselectable', String(multiMode))
  list.setAttribute('aria-label', view === 'favorites' ? '收藏内容' : '历史内容')
  const note = $('#library-note')
  note.hidden = view === 'history' && !multiMode
  note.textContent = multiMode
    ? `已选 ${selection.size} 条 · 搜索时保留已选 · 空格勾选 · Esc 退出多选`
    : '收藏长期保留'
}

/**
 * 串行读取分页，只允许当前筛选版本的结果更新界面。
 * @returns {Promise<void>} 队列读完后结束。
 */
async function readPages() {
  if (readingList) return
  readingList = true
  while (pendingPage) {
    const page = pendingPage
    pendingPage = null
    const result = await invoke('list', page.payload)
    if (page.version !== listVersion) continue

    if (result.success) {
      // 新历史可在分页期间插入。重复条目不渲染，偏移仍使用原始页长度。
      const records = result.items.filter((item) => !rows.has(item.id))
      for (const item of result.items) {
        if (selection.has(item.id)) selectedRecords.set(item.id, item)
      }
      items.push(...records)
      appendRows(records)
      total = result.total
      nextOffset = page.payload.offset + result.items.length
      if (!result.items.length) total = nextOffset
      if (!page.payload.query && page.payload.type === 'all') counts[view] = result.total
      if (!rows.has(activeId)) activeId = items[0]?.id ?? null
      listState = 'ready'
      paintSelection()
      paintControls()
      // 若整页均被去重跳过且仍有后续数据，自动继续拉取下一页避免卡在底部加载态。
      if (!records.length && result.items.length > 0 && nextOffset < total && !pendingPage) {
        pendingPage = {
          version: listVersion,
          payload: { ...page.payload, offset: nextOffset }
        }
        listState = 'loading'
      }
    } else {
      listState = 'error'
      listError = result.reason
    }
    paintListStatus()
  }
  readingList = false
}

/**
 * 提交读取当前筛选条件下一页的请求。
 * @returns {void} 无返回值。
 */
function queuePage() {
  if (!sessionActive) return
  pendingPage = {
    version: listVersion,
    payload: { view, type, query: query.trim(), offset: nextOffset, limit: pageSize }
  }
  listState = 'loading'
  paintListStatus()
  void readPages()
}

/**
 * 使旧筛选失效并从第一页重新读取；多选搜索/筛选时可保留已选记录。
 * @param {number} delay 查询发出前等待的毫秒数。
 * @param {boolean} preserveActive 是否在刷新同一分组时保留浏览焦点。
 * @param {boolean} preserveSelection 是否保留当前多选集合与快照（用于跨搜索连续点选）。
 * @returns {void} 无返回值。
 */
function refreshList(delay = 0, preserveActive = false, preserveSelection = false) {
  clearTimeout(searchTimer)
  listVersion++
  pendingPage = null
  quickPasteId = null
  rowClickOrigin = null
  if (!preserveActive) activeId = null
  expandedId = null
  anchorId = null
  if (!preserveSelection) {
    selection.clear()
    selectedRecords.clear()
  }
  items = []
  total = 0
  nextOffset = 0
  listState = 'loading'
  clearRows()
  paintSelection()
  paintControls()
  paintListStatus()
  if (delay) searchTimer = setTimeout(queuePage, delay)
  else queuePage()
}

/**
 * 展示真实文件名称、路径及失效状态。
 * @param {Array<object>} files 按使用顺序排列的文件。
 * @returns {string} 文件列表标记。
 */
function fileMarkup(files) {
  return `<ul class="file-list">${files
    .map(
      (file) => `<li class="file-card">
    ${icon(file.isDirectory ? 'folder' : 'file')}<div>${escape(file.name)}<small>${escape(file.path)}</small>
      ${file.exists === false ? '<small class="invalid">文件已失效</small>' : ''}
    </div>
  </li>`
    )
    .join('')}</ul>`
}

/**
 * 限制浏览器需要排版的预览文本量，复制和粘贴仍从宿主读取原文。
 * @param {Array<object>} group 按预览顺序排列的文本记录。
 * @param {HTMLElement} container 当前预览内容节点。
 * @returns {void} 无返回值。
 */
function paintText(group, container) {
  let preview = ''
  let truncated = group.some((item) => item.contentTruncated === true)
  for (const [index, item] of group.entries()) {
    const separator = index > 0 ? '\n' : ''
    const text = item.content ?? ''
    const remaining = textPreviewLimit - preview.length
    if (remaining >= separator.length + text.length) {
      preview += separator + text
      continue
    }

    // 截断时去掉残留的高代理项，避免把一个字符拆开显示。
    if (remaining > 0) {
      preview +=
        separator + text.slice(0, remaining - separator.length).replace(/[\uD800-\uDBFF]$/, '')
    }
    truncated = true
    break
  }
  container.textContent = preview
  if (truncated) {
    const note = document.createElement('p')
    note.className = 'detail-info'
    note.textContent = '仅显示开头部分，复制或粘贴可获取全文。'
    container.after(note)
  }
}

/**
 * 将一张真实历史原图放入原位预览，不复用低分辨率列表缩略图。
 * @param {object} item 图片记录。
 * @param {HTMLElement} container 当前预览内容节点。
 * @returns {Promise<void>} 图片显示或报告读取失败后结束。
 */
async function paintImage(item, container) {
  const result = await requestPreview(item.id)
  // 展开项在读盘期间可能被收起、筛掉或切换。
  if (!container.isConnected || detail.hidden || inlinePreviewId !== item.id) return
  if (!result.success) {
    container.textContent = result.reason
    return
  }
  const image = document.createElement('img')
  image.className = 'image-preview'
  image.alt = itemTitle(item)
  image.src = result.dataUrl
  // 由渲染进程异步解码，图片损坏时保留可读的错误提示。
  const decoded = await image.decode().then(
    () => true,
    () => false
  )
  if (!container.isConnected) return
  if (decoded) container.replaceChildren(image)
  else container.textContent = '图片已不可用'
}

/**
 * 仅在通过详情按钮展开时显示单条原位详情，或在多选多项时于操作区上方显示合并预览。
 * @param {Array<object>} group 当前选择，顺序与列表一致。
 * @param {string} warning 当前内容的可用性提示。
 * @returns {void} 无返回值。
 */
function paintDetail(group, warning) {
  let expandedItem = expandedId ? (itemById.get(expandedId) ?? null) : null
  if (expandedItem && !rows.has(expandedItem.id)) expandedItem = null
  if (expandedId && !expandedItem) expandedId = null
  const batch = !expandedItem && group.length > 1
  if (!expandedItem && !batch) {
    detail.hidden = true
    detail.replaceChildren()
    inlinePreviewId = null
    return
  }
  const targetGroup = batch ? group : [expandedItem]
  const [item] = targetGroup
  const detailWarning = batch ? warning : unavailableReason(targetGroup)
  if (!batch && inlinePreviewId === item.id && !detail.hidden) return
  inlinePreviewId = batch ? null : item.id
  detail.hidden = false
  detail.classList.toggle('batch-preview', batch)
  detail.innerHTML = `
    ${batch ? '<div class="merge-header"><h2>合并预览</h2><button data-action="deselect" class="text-button">退出多选</button></div>' : ''}
    ${detailWarning ? `<p class="warning">${escape(detailWarning)}</p>` : ''}
    <div class="content"></div>
    ${batch && !detailWarning ? `<p class="detail-info">已选 ${group.length} 条，按点选顺序合并${item.type === 'text' ? '，文本间换行' : ''}</p>` : ''}
  `
  const content = detail.querySelector('.content')

  if (batch) dock.prepend(detail)
  else rows.get(item.id).after(detail)

  // 禁止合并的内容只显示原因，避免预览暗示部分结果会被写入。
  if (batch && detailWarning) return
  if (item.type === 'text') {
    paintText(targetGroup, content)
  } else if (item.type === 'file') {
    content.innerHTML = fileMarkup(targetGroup.flatMap((entry) => entry.files ?? []))
  } else if (item.available) {
    content.textContent = '正在读取图片…'
    void paintImage(item, content)
  }
}

/**
 * 同步单行的焦点、勾选序号、详情按钮及无障碍选中状态。
 * @param {string|null} id 记录编号。
 * @param {Map<string, number>|null} orderMap 多选点选序号表。
 * @returns {void} 无返回值。
 */
function syncRowVisual(id, orderMap) {
  const row = id ? rows.get(id) : null
  if (!row) return
  const focused = id === activeId
  const checked = multiMode && selection.has(id)
  const expanded = id === expandedId
  row.classList.toggle('active', focused)
  row.classList.toggle('selected', checked)
  row.setAttribute('aria-selected', String(multiMode ? checked : focused))
  if (multiMode) {
    const check = row.querySelector('.affordance .check')
    if (check) check.textContent = checked ? String(orderMap.get(id)) : ''
  }
  const toggle = row.querySelector('[data-action="toggle-detail"]')
  if (toggle) {
    toggle.setAttribute('aria-expanded', String(expanded))
    toggle.title = expanded ? '收起详情' : '查看详情'
    // 仅让当前活动行的详情按钮参与 Tab 顺序，避免长列表产生大量停靠点。
    toggle.tabIndex = focused ? 0 : -1
    if (expanded) toggle.setAttribute('aria-controls', 'detail')
    else toggle.removeAttribute('aria-controls')
  }
}

/**
 * 更新键盘焦点、勾选序号、详情按钮状态、预览和操作可用性；单选态走 O(1) 差量更新。
 * @returns {void} 无返回值。
 */
function paintSelection() {
  const active = rows.get(activeId)
  if (active) list.setAttribute('aria-activedescendant', active.id)
  else list.removeAttribute('aria-activedescendant')
  if (expandedId && !rows.has(expandedId)) expandedId = null

  // 生成点选序号表（1 开始），让勾选角标直观对应后续连续粘贴与悬浮板顺序。
  const orderMap = multiMode ? new Map([...selection].map((id, idx) => [id, idx + 1])) : null

  if (multiMode !== renderedMultiMode) {
    renderedMultiMode = multiMode
    items.forEach((item, index) => {
      const row = rows.get(item.id)
      const affordance = row.querySelector('.affordance')
      affordance.innerHTML = multiMode
        ? '<span class="check" aria-hidden="true"></span>'
        : index < 5
          ? `<kbd class="quick-key">Alt+${index + 1}</kbd>`
          : ''
      syncRowVisual(item.id, orderMap)
    })
  } else if (multiMode) {
    // 多选态取消中间项会影响后续序号，逐行同步已加载行的序号与焦点。
    for (const item of items) syncRowVisual(item.id, orderMap)
  } else {
    // 单选高频上下移动/展开收起仅刷新变化的最多 4 行节点。
    const dirty = new Set([renderedActiveId, activeId, renderedExpandedId, expandedId])
    for (const id of dirty) syncRowVisual(id, null)
  }
  renderedActiveId = activeId
  renderedExpandedId = expandedId

  const group = chosen()
  const blocked = unavailableReason(group)
  const batch = group.length > 1
  const favorited = group.every((item) => item.favorite)
  const size = queueIds().length
  if (dockButtons.editBoard) {
    dockButtons.editBoard.hidden = !size
    dockButtons.editBoard.disabled = writing
  }
  dockButtons.board.hidden = !size
  dockButtons.board.disabled = writing
  dockButtons.queue.hidden = !size
  dockButtons.queue.disabled = writing
  dockButtons.queue.textContent = '连续粘贴 · ' + size
  dock.hidden = !group.length
  dockButtons.favorite.setAttribute('aria-label', favorited ? '取消收藏' : '收藏')
  dockButtons.favorite.title = favorited ? '取消收藏' : '收藏，长期保留'
  dockButtons.favorite.classList.toggle('favorite', favorited)
  dockButtons.favorite.disabled = writing
  dockButtons.delete.disabled = writing
  dockButtons.copy.textContent = batch ? '合并复制' : '复制'
  dockButtons.pasteLabel.textContent = batch ? '合并粘贴' : '粘贴'
  dockButtons.copy.disabled = dockButtons.paste.disabled = writing || Boolean(blocked)
  paintDetail(group, blocked)
}

/**
 * 执行一项宿主写操作，防止连续触发或旧会话回调污染重新打开的页面。
 * @param {string} operation 宿主操作名称。
 * @param {object} payload 操作参数。
 * @returns {Promise<object|null>} 当前会话的结果，过期或重复请求返回空。
 */
async function write(operation, payload) {
  if (writing || !sessionActive) return null
  const currentSession = session
  writing = true
  paintSelection()
  paintControls()
  const result = await invoke(operation, payload)
  writing = false
  if (sessionActive) {
    paintSelection()
    paintControls()
  }
  if (currentSession !== session) return null
  if (!result.success) {
    if (['favorite', 'delete', 'clear'].includes(operation)) {
      // 批量操作可能已完成一部分，以宿主当前记录刷新界面。
      counts = {}
      refreshList(0, true)
    }
    notify(result.reason)
    return null
  }
  return result
}

/**
 * 打开确认窗口并冻结待确认的操作范围。
 * @param {string} title 确认标题。
 * @param {string} message 影响说明。
 * @param {Function} accept 用户确认后执行的操作。
 * @returns {void} 无返回值。
 */
function ask(title, message, accept) {
  $('#confirm-title').textContent = title
  $('#confirm-message').textContent = message
  confirmAction = accept
  confirmDialog.showModal()
}

/**
 * 删除已确认的记录，刷新后保留其余历史。
 * @param {Array<string>} ids 用户确认删除的记录 ID。
 * @returns {Promise<void>} 删除与结果反馈后结束。
 */
async function deleteRecords(ids) {
  const result = await write('delete', { ids })
  if (!result) return
  counts = {}
  refreshList()
  notify(`已删除 ${result.count} 条记录`)
}

/**
 * 根据本次选择执行复制、粘贴或管理操作。
 * @param {string} action 操作名称。
 * @param {Array<object>} group 当前选择或快捷键指定的记录。
 * @returns {Promise<void>} 操作反馈后结束。
 */
async function perform(action, group = chosen()) {
  if (!group.length || writing) return
  if (action === 'board' || action === 'edit-board') {
    const ids = queueIds()
    if (!ids.length) return
    // 同时合并当前页与跨搜索已选快照，确保单选范围和跨搜索多选都能拿到完整正文。
    const records = new Map(ids.map((id) => [id, itemById.get(id) ?? selectedRecords.get(id)]))
    const texts = new Map(ids.map((id) => [id, records.get(id)?.content]))
    const truncatedIds = [...new Set(ids)].filter((id) => records.get(id)?.contentTruncated)
    if (truncatedIds.length > 0) {
      const currentSession = session
      const loaded = await Promise.all(
        truncatedIds.map(async (id) => ({ id, result: await invoke('text', { id }) }))
      )
      if (!sessionActive || currentSession !== session) return
      for (const { id, result } of loaded) {
        if (!result.success) {
          notify(result.reason)
          return
        }
        texts.set(id, result.content)
      }
    }
    const values = ids.map((id) => texts.get(id))
    if (action === 'board') {
      await write('board', { ids, values })
      return
    }
    const editor = editPasteBoard(values, (edited) => write('board', { ids, values: edited }))
    // 从单选打开编辑器同样需要保护；关闭后若仍多选则继续保留。
    editor.addEventListener('close', () => syncClipboardEditing(), { once: true })
    syncClipboardEditing()
    return
  }
  if (action === 'queue') {
    const ids = queueIds()
    if (!ids.length) return notify('请选择 2 到 100 条可用文本，或先筛选文本')
    await write('queue', { ids })
    return
  }
  const ids = group.map((item) => item.id)
  if (action === 'favorite') {
    const favorite = !group.every((item) => item.favorite)
    const result = await write('favorite', { ids, favorite })
    if (result) {
      delete counts.favorites
      if (!favorite) delete counts.history
      refreshList(0, true)
      notify(favorite ? '已收藏，历史自动清理时仍会保留' : '已取消收藏')
    }
    return
  }
  if (action === 'delete') {
    const favorite = group.some((item) => item.favorite)
    ask(
      favorite ? '删除收藏内容？' : `删除 ${ids.length} 条记录？`,
      favorite
        ? '所选记录会从历史和收藏中移除，电脑上的源文件会保留。'
        : '记录删除后无法恢复，电脑上的源文件会保留。',
      () => deleteRecords(ids)
    )
    return
  }
  const reason = unavailableReason(group)
  if (reason) {
    notify(reason)
    return
  }
  const result = await write('use', { ids, paste: action === 'paste' })
  if (result) notify(result.pasted ? '已发送粘贴操作' : '已复制到剪贴板')
}

/**
 * 同步本次手动固定和编辑状态，不让旧页面的回调覆盖新会话的按钮。
 * @returns 无返回值。
 */
function syncClipboardEditing() {
  const request = ++visibilityRequest
  const button = $('#keep-visible')
  const editing = multiMode || !!document.querySelector('dialog.queue-edit[open]')
  const active = sessionActive && (keepVisible || editing)
  button.disabled = editing
  button.textContent = active ? '已固定' : '固定'
  button.title = editing
    ? '整理结束后恢复原来的固定设置'
    : active
      ? '取消固定，失焦时收起'
      : '本次查看时，切换窗口不收起剪贴板'
  button.setAttribute('aria-pressed', String(active))
  void invoke('editing', { active }).then((result) => {
    if (request !== visibilityRequest || !active || result.success) return
    // 分离窗口不归主窗口管理，不能向用户承诺已固定。
    keepVisible = false
    button.textContent = '固定'
    button.setAttribute('aria-pressed', 'false')
    button.title = result.reason
    notify(result.reason)
  })
}

/**
 * 切换单选和多选，清除上一种模式的选择。
 * @param {boolean} enabled 是否启用多选。
 * @returns {void} 无返回值。
 */
function setMultiMode(enabled) {
  multiMode = enabled
  syncClipboardEditing()
  quickPasteId = null
  rowClickOrigin = null
  selection.clear()
  selectedRecords.clear()
  expandedId = null
  anchorId = activeId
  paintControls()
  paintSelection()
  list.focus({ preventScroll: true })
}

/**
 * 勾选当前记录或锚点到当前位置的范围。
 * @param {boolean} range 是否从多选锚点扩展。
 * @returns {void} 无返回值。
 */
function toggleSelection(range) {
  if (!activeId) return
  if (!range && selection.delete(activeId)) {
    selectedRecords.delete(activeId)
    anchorId = activeId
    return
  }
  const end = items.findIndex((item) => item.id === activeId)
  const start = range ? items.findIndex((item) => item.id === anchorId) : end
  const first = start < 0 ? end : Math.min(start, end)
  const last = Math.max(start, end)
  const additions = items.slice(first, last + 1).filter((item) => !selection.has(item.id))
  if (selection.size + additions.length > maxSelection) {
    notify(`一次最多选择 ${maxSelection} 条记录。`)
    return
  }
  for (const item of additions) {
    selection.add(item.id)
    selectedRecords.set(item.id, item)
  }
  if (!range) anchorId = activeId
}

/**
 * 展开或收起指定记录的详情面板，避免鼠标点击影响后续双击或键盘操作。
 * @param {HTMLElement} row 目标记录行元素。
 * @param {boolean} returnFocusToList 操作后是否将焦点交回列表以保留键盘浏览。
 * @returns {void} 无返回值。
 */
function toggleDetail(row, returnFocusToList) {
  const id = row.dataset.id
  if (!id) return
  rowClickOrigin = null
  activeId = id
  expandedId = expandedId === id ? null : id
  paintControls()
  paintSelection()
  if (returnFocusToList) list.focus({ preventScroll: true })
  if (expandedId === id) detail.scrollIntoView({ block: 'nearest' })
}

/**
 * 单击预览行时仅切换选中或在多选模式勾选记录，不自动展开详情。
 * @param {MouseEvent} event 当前点击事件。
 * @returns {void} 无返回值。
 */
function onRowClick(event) {
  const row = event.target.closest('[data-id]')
  if (event.detail <= 1) rowClickOrigin = null
  if (!row || (!multiMode && event.detail > 1)) return
  // 放在 rowClickOrigin 守卫之后，避免重排时第二击落到小眼睛按钮提前清空首击记录。
  if (event.target.closest('[data-action="toggle-detail"]')) return
  activeId = row.dataset.id
  if (multiMode) {
    expandedId = null
    toggleSelection(event.shiftKey)
  } else if (expandedId && expandedId !== activeId) {
    expandedId = null
  }
  paintControls()
  paintSelection()
  list.focus({ preventScroll: true })
  if (!multiMode && event.detail === 1) {
    // 记录首次点击的目标，等第二击时再检查指针是否因重排落到其他控件。
    const { clientX, clientY } = event
    rowClickOrigin = { id: activeId, clientX, clientY }
  }
}

/**
 * 检查第二击是否仍在因预览重排而失去原行的首次点击位置。
 * @param {MouseEvent} event 当前点击或双击事件。
 * @returns {boolean} 是否属于同一个物理点击位置。
 */
function isRetargetedClick(event) {
  const origin = rowClickOrigin
  if (
    event.detail !== 2 ||
    !origin ||
    Math.abs(event.clientX - origin.clientX) > 2 ||
    Math.abs(event.clientY - origin.clientY) > 2
  ) {
    return false
  }

  // 单击后让浏览器正常排版，只有同位置的第二击才需要重新命中测试。
  const row = rows.get(origin.id)
  return !!row && !row.contains(document.elementFromPoint(origin.clientX, origin.clientY))
}

/**
 * 用原生双击确认点击轨迹，粘贴首次点击指定的记录。
 * @param {MouseEvent} event 当前双击事件。
 * @returns {void} 无返回值。
 */
function onRowDoubleClick(event) {
  const id = rowClickOrigin?.id
  // 忽略直接落在详情按钮上的双击，同时保留重排导致的 isRetargetedClick 兜底粘贴。
  const row = event.target.closest('[data-action="toggle-detail"]')
    ? null
    : event.target.closest('#list [data-id]')
  const sameTarget = id === row?.dataset.id || isRetargetedClick(event)
  rowClickOrigin = null
  if (!id || !sameTarget || multiMode || event.shiftKey || event.ctrlKey || event.metaKey) return
  const item = itemById.get(id)
  if (item) void perform('paste', [item])
}

/**
 * 提供与底部操作一致的记录右键菜单。
 * @param {MouseEvent} event 当前菜单事件。
 * @returns {void} 无返回值。
 */
function onContextMenu(event) {
  const row = event.target.closest('[data-id]')
  if (!row) return
  event.preventDefault()
  if (writing) return
  activeId = row.dataset.id
  expandedId = null
  if (multiMode && !selection.has(activeId)) {
    selection.clear()
    selectedRecords.clear()
    toggleSelection(false)
  }
  paintControls()
  paintSelection()
  const group = chosen()
  const blocked = Boolean(unavailableReason(group))
  const favorite = group.every((item) => item.favorite)
  const size = queueIds().length
  menu.innerHTML = `
    <button data-action="copy" ${blocked ? 'disabled' : ''}>复制</button>
    <button data-action="paste" ${blocked ? 'disabled' : ''}>粘贴</button>
    ${size ? `<button data-action="board">打开悬浮板</button><button data-action="edit-board">整理悬浮板</button><button data-action="queue">${multiMode ? '连续粘贴所选' : '从此处连续粘贴'}（${size}）</button>` : ''}
    <button data-action="favorite">${favorite ? '取消收藏' : '收藏'}</button>
    <button data-action="delete">删除记录</button>
  `
  menu.hidden = false
  menu.style.left = `${Math.max(0, Math.min(event.clientX, innerWidth - menu.offsetWidth - 5))}px`
  menu.style.top = `${Math.max(0, Math.min(event.clientY, innerHeight - menu.offsetHeight - 5))}px`
}

/**
 * 移动键盘浏览焦点，在当前页末尾按下方向键时请求下一页。
 * @param {number} direction 方向，1 为向下，-1 为向上。
 * @returns {void} 无返回值。
 */
function moveActive(direction) {
  const index = items.findIndex((item) => item.id === activeId)
  if (index + direction >= items.length && nextOffset < total && listState === 'ready') queuePage()
  const item = items[Math.max(0, Math.min(items.length - 1, index + direction))]
  if (!item) return
  expandedId = null
  activeId = item.id
  paintSelection()
  rows.get(activeId)?.scrollIntoView({ block: 'nearest' })
}

/**
 * 处理工作区键盘操作，输入控件、输入法和文本选区优先。
 * @param {KeyboardEvent} event 当前按键。
 * @returns {void} 无返回值。
 */
function onKeyDown(event) {
  if (!sessionActive || event.defaultPrevented) return
  if (event.isComposing || event.keyCode === 229) {
    // 输入法处理 Esc 的默认行为，宿主无需收到该按键。
    if (event.key === 'Escape') event.stopPropagation()
    return
  }
  const modal = confirmDialog.open ? confirmDialog : settingsDialog.open ? settingsDialog : null
  if (event.key === 'Escape') {
    // 有页内状态时先处理，展开的详情优先于搜索词和多选模式收起。
    if (modal) modal.close()
    else if (!menu.hidden) menu.hidden = true
    else if (expandedId) {
      expandedId = null
      paintSelection()
    } else if (query) setSearch('')
    else if (multiMode) setMultiMode(false)
    else if (document.activeElement === search) list.focus({ preventScroll: true })
    else return
    quickPasteId = null
    event.preventDefault()
    return
  }
  if (modal) return
  const command = event.ctrlKey || event.metaKey
  const key = event.key.toLowerCase()
  const quickNumber = /^(?:Digit|Numpad)([1-5])$/.exec(event.code)?.[1]
  if (!multiMode && event.altKey && !command && !event.shiftKey && quickNumber) {
    event.preventDefault()
    if (!event.repeat) quickPasteId = items[Number(quickNumber) - 1]?.id ?? null
    return
  }
  if (command && key === 'k') {
    event.preventDefault()
    search.focus()
    return
  }
  if (
    event.target.closest('input, select, textarea, [contenteditable]') ||
    window.getSelection()?.toString()
  )
    return
  if (event.altKey || !menu.hidden) return
  if (event.target.closest('button') && (event.key === 'Enter' || event.key === ' ')) return
  if (command && key === 'c') {
    event.preventDefault()
    if (!event.repeat) void perform('copy')
    return
  }
  if (command) return
  switch (event.key) {
    case 'ArrowDown':
    case 'ArrowUp':
      event.preventDefault()
      list.focus({ preventScroll: true })
      moveActive(event.key === 'ArrowDown' ? 1 : -1)
      break
    case ' ':
      if (!multiMode) break
      event.preventDefault()
      if (event.repeat) break
      expandedId = null
      toggleSelection(event.shiftKey)
      paintControls()
      paintSelection()
      break
    case 'Enter':
      event.preventDefault()
      if (!event.repeat)
        void perform(event.shiftKey && /Win/.test(navigator.platform) ? 'queue' : 'paste')
      break
    case 'Delete':
      event.preventDefault()
      if (!event.repeat) void perform('delete')
      break
    case '/':
      event.preventDefault()
      search.focus()
      break
  }
}

/**
 * 等 Alt 释放后再交给宿主粘贴，避免按住 Alt 时改变系统粘贴组合键。
 * @param {KeyboardEvent} event 当前释放的按键。
 * @returns {void} 无返回值。
 */
function onKeyUp(event) {
  if (event.key !== 'Alt' || quickPasteId === null) return
  event.preventDefault()
  const item = itemById.get(quickPasteId)
  quickPasteId = null
  if (item && sessionActive && !multiMode && !confirmDialog.open && !settingsDialog.open) {
    void perform('paste', [item])
  }
}

/**
 * 更新搜索内容并重新查询；多选模式下默认保留已选记录以支持跨搜索连续点选。
 * @param {string} value 当前搜索词。
 * @param {number} delay 查询防抖时间。
 * @param {boolean} preserveSelection 是否保留当前多选记录。
 * @returns {void} 无返回值。
 */
function setSearch(value, delay = 0, preserveSelection = multiMode) {
  query = value
  if (search.value !== value) search.value = value
  refreshList(delay, false, preserveSelection)
}

/**
 * 更新监听状态和保留设置。
 * @param {object} changes 待持久化的设置。
 * @param {boolean} fromDialog 操作是否来自设置窗口。
 * @returns {Promise<void>} 设置写入及界面刷新后结束。
 */
async function updateSettings(changes, fromDialog = false) {
  const result = await write('updateSettings', changes)
  if (!result) return
  settings = result
  if (fromDialog) {
    settingsDialog.close()
    counts = {}
    refreshList(0, true)
    notify('设置已保存')
  } else {
    paintControls()
    paintListStatus()
  }
}

/**
 * 获取宿主设置，并忽略插件退出或重入前的旧结果。
 * @returns {Promise<boolean>} 是否读取到当前会话的设置。
 */
async function readSettings() {
  const currentSession = session
  const result = await invoke('settings')
  if (session !== currentSession) return false
  if (!result.success) {
    notify(result.reason)
    return false
  }
  settings = result
  paintControls()
  paintListStatus()
  return true
}

/**
 * 将图片用量转换为适合设置页阅读的单位。
 * @param {number} bytes 图片字节数。
 * @returns 带二进制容量单位的用量。
 */
function formatImageUsage(bytes) {
  const format = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
  if (bytes >= 1024 * 1024) return `${format.format(bytes / (1024 * 1024))} MiB`
  if (bytes >= 1024) return `${format.format(bytes / 1024)} KiB`
  return `${format.format(bytes)} B`
}

/**
 * 查询两组图片的用量，避免旧的查询覆盖本次清理后的结果。
 * @returns 用量查询结束后的 Promise。
 */
async function refreshImageUsage() {
  if (!settingsDialog.open) return
  const request = ++imageUsageRequest
  const currentSession = session
  const history = $('#history-image-usage')
  const favorites = $('#favorite-image-usage')
  const note = $('#image-usage-note')
  history.textContent = favorites.textContent = '统计中…'
  note.textContent = '收藏图片独立计量。'

  const result = await invoke('imageUsage')
  if (session !== currentSession || request !== imageUsageRequest || !settingsDialog.open) return
  if (!result.success) {
    history.textContent = favorites.textContent = '暂不可用'
    note.textContent = result.reason
    return
  }

  history.textContent = `${formatImageUsage(result.historyBytes)} / ${formatImageUsage(result.historyLimitBytes)}`
  favorites.textContent = formatImageUsage(result.favoriteBytes)
  note.textContent = result.complete
    ? '普通历史超出阈值时清理旧图片。收藏图片独立计量。'
    : '部分图片无法读取大小，当前显示已统计的用量。'
}

/**
 * 打开设置并显示已保存的实际值。
 * @returns {Promise<void>} 设置窗口打开或读取失败后结束。
 */
async function showSettings() {
  if (settingsDialog.open || writing) return
  if (!settings && !(await readSettings())) return
  if (settingsDialog.open) return
  $('#retention').textContent = `${settings.retentionDays} 天`
  $('#record-toggle').checked = !settings.paused
  $('#settings-feedback').hidden = true
  settingsDialog.showModal()
  void refreshImageUsage()
}

/**
 * 清空普通历史，并从宿主重新读取保留的收藏。
 * @returns {Promise<void>} 清理、刷新和结果反馈后结束。
 */
async function clearHistory() {
  const result = await write('clear', {})
  void refreshImageUsage()
  if (!result) return
  counts = {}
  refreshList()
  notify(`已清理 ${result.count} 条历史，收藏已保留`)
}

/**
 * 在插件退出时停止更新已隐藏的视图并释放正在显示的剪贴板数据。
 * @returns {void} 无返回值。
 */
function leave() {
  session++
  sessionActive = false
  keepVisible = false
  syncClipboardEditing()
  listVersion++
  pendingPage = null
  quickPasteId = null
  rowClickOrigin = null
  clearTimeout(searchTimer)
  clearTimeout(liveRefreshTimer)
  clearTimeout(toastTimer)
  document.querySelector('dialog.queue-edit[open]')?.close()
  if (confirmDialog.open) confirmDialog.close()
  if (settingsDialog.open) settingsDialog.close()
  menu.hidden = true
  $('#toast').hidden = true
  $('#toast').textContent = ''
  items = []
  selection.clear()
  selectedRecords.clear()
  thumbnailCache.clear()
  clearRows()
  dock.hidden = true
}

/**
 * 每次进入都恢复普通历史视图，读取当前宿主数据并聚焦快捷选择。
 * @returns {void} 无返回值。
 */
function enter() {
  leave()
  sessionActive = true
  multiMode = false
  syncClipboardEditing()
  view = 'history'
  type = 'all'
  counts = {}
  settings = null
  setSearch('', 0, false)
  list.focus({ preventScroll: true })
  void readSettings()
}

/**
 * 分派列表和底部操作，保持原生按钮与输入行为。
 * @param {MouseEvent} event 当前点击事件。
 * @returns {void} 无返回值。
 */
function onClick(event) {
  if (event.detail <= 1 && !list.contains(event.target)) rowClickOrigin = null
  if (isRetargetedClick(event)) return
  const button = event.target.closest('button')
  if (!menu.hidden) menu.hidden = true
  if (!button || button.disabled) return
  if (button.dataset.tab && view !== button.dataset.tab) {
    view = button.dataset.tab
    refreshList()
    list.focus({ preventScroll: true })
    return
  }
  switch (button.dataset.action) {
    case 'clear-search':
      setSearch('')
      search.focus()
      break
    case 'clear-filters':
      type = 'all'
      setSearch('')
      list.focus({ preventScroll: true })
      break
    case 'show-history':
      view = 'history'
      type = 'all'
      setSearch('', 0, false)
      list.focus({ preventScroll: true })
      break
    case 'load-more':
      queuePage()
      list.focus({ preventScroll: true })
      break
    case 'deselect':
      setMultiMode(false)
      break
    case 'toggle-detail': {
      const row = button.closest('[data-id]')
      if (row) toggleDetail(row, event.detail > 0)
      break
    }
    case 'favorite':
    case 'delete':
    case 'edit-board':
    case 'board':
    case 'queue':
    case 'copy':
    case 'paste':
      if (menu.contains(button)) list.focus({ preventScroll: true })
      void perform(button.dataset.action)
      break
  }
}

/**
 * 保存窗口中已通过 HTML 约束验证的设置。
 * @param {SubmitEvent} event 当前提交事件。
 * @returns {void} 无返回值。
 */
function onSettingsSubmit(event) {
  event.preventDefault()
  void updateSettings({ paused: !$('#record-toggle').checked }, true)
}

/**
 * 在接近列表底部时加载下一页，保留已有列表和勾选。
 * @returns {void} 无返回值。
 */
function onListScroll() {
  if (listState !== 'ready' || nextOffset >= total) return
  if (isNearListBottom()) queuePage()
}

// 静态控件与委托事件只绑定一次，宿主缓存插件时通过生命周期更新数据。
$('#search-icon').innerHTML = icon('search')
$('#settings').innerHTML = icon('settings')
dock.querySelector('[data-action="favorite"]').innerHTML = icon('star')
dock.querySelector('[data-action="delete"]').innerHTML = icon('trash')
if (/Mac/.test(navigator.platform)) $('#search-key').textContent = '⌘ K'
list.addEventListener('click', onRowClick)
document.addEventListener('dblclick', onRowDoubleClick)
list.addEventListener('contextmenu', onContextMenu)
list.addEventListener('scroll', onListScroll)
document.addEventListener('click', onClick)
document.addEventListener('keydown', onKeyDown)
document.addEventListener('keyup', onKeyUp)
window.addEventListener('focus', () => {
  if (sessionActive) syncClipboardEditing()
})
window.addEventListener('blur', () => {
  quickPasteId = null
})
search.addEventListener('input', (event) => {
  if (!event.isComposing) setSearch(search.value, 120)
})
search.addEventListener('compositionend', () => setSearch(search.value, 120))
$('#type-filter').addEventListener('change', (event) => {
  type = event.target.value
  refreshList(0, false, multiMode)
})
$('#keep-visible').addEventListener('click', () => {
  keepVisible = !keepVisible
  syncClipboardEditing()
})
$('#multi-mode').addEventListener('click', () => setMultiMode(!multiMode))
$('#pause').addEventListener('click', () => void updateSettings({ paused: !settings.paused }))
$('#resume').addEventListener('click', () => void updateSettings({ paused: false }))
$('#settings').addEventListener('click', () => void showSettings())
$('#settings-form').addEventListener('submit', onSettingsSubmit)
for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => settingsDialog.close())
}
$('#clear-history').addEventListener('click', () => {
  if (!writing)
    ask('清空历史记录？', '普通历史会被清空，收藏和电脑上的源文件会保留。', clearHistory)
})
$('#cancel-confirm').addEventListener('click', () => confirmDialog.close())
$('#accept-confirm').addEventListener('click', () => {
  const accept = confirmAction
  confirmDialog.close()
  void accept?.()
})
confirmDialog.addEventListener('close', () => {
  confirmAction = null
})
/**
 * 在剪贴板处于打开/固定浏览态且无模态/多选交互时，防抖刷新后台新增或合并的历史记录。
 * @returns {void} 无返回值。
 */
function scheduleLiveRefresh() {
  if (
    !sessionActive ||
    writing ||
    multiMode ||
    settingsDialog.open ||
    confirmDialog.open ||
    document.querySelector('dialog.queue-edit[open]')
  ) {
    return
  }
  clearTimeout(liveRefreshTimer)
  liveRefreshTimer = setTimeout(() => {
    if (
      !sessionActive ||
      writing ||
      multiMode ||
      settingsDialog.open ||
      confirmDialog.open ||
      document.querySelector('dialog.queue-edit[open]') ||
      list.scrollTop > 40
    ) {
      return
    }
    counts = {}
    refreshList(0, true)
  }, 150)
}

window.clipboardHistory?.onChanged?.(scheduleLiveRefresh)
window.addEventListener('pagehide', leave)
if (window.ztools?.onPluginEnter) {
  void window.ztools.onPluginOut(leave)
  void window.ztools.onPluginEnter(enter)
} else {
  enter()
}
