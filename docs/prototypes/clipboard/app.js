const icons = {
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
  text: '<path d="M5 5h14M12 5v14M8 19h8"/>',
  image:
    '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8" cy="9" r="1.5"/><path d="m4 17 5-5 4 4 3-3 5 5"/>',
  file: '<path d="M5 3h9l5 5v13H5zM14 3v6h5M8 13h8M8 16h6"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/>',
  box: '<rect x="4" y="6" width="16" height="15" rx="2"/><path d="M3 3h18v4H3zM9 11h6"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/>',
  settings:
    '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3" fill="white"/><circle cx="15" cy="17" r="3" fill="white"/>'
}
const seed = [
  {
    id: 'a',
    type: 'text',
    title: '周五产品评审 · 待确认事项',
    content:
      '周五产品评审 · 待确认事项\n\n1. 首页搜索支持按文件名查找\n2. 收藏内容需要长期保留\n3. 粘贴后回到原来的输入位置\n\n先把最常用的操作做顺手，再补充进阶功能。',
    app: '飞书',
    time: '刚刚',
    favorite: false
  },
  {
    id: 'b',
    type: 'text',
    title: '评审时间：周五下午 3:00',
    content: '评审时间：周五下午 3:00\n会议室：松林',
    app: '微信',
    time: '2 分钟前',
    favorite: false
  },
  {
    id: 'c',
    type: 'image',
    src: 'sample-image.svg',
    title: '搜索界面草图.svg',
    content: '搜索界面草图.svg',
    app: '截图工具',
    time: '8 分钟前',
    favorite: false
  },
  {
    id: 'd',
    type: 'text',
    title: 'https://example.com/design/clipboard',
    content: 'https://example.com/design/clipboard',
    app: 'Edge',
    time: '12 分钟前',
    favorite: true
  },
  {
    id: 'e',
    type: 'file',
    title: '产品需求说明.pdf、评审记录.docx',
    content: '产品需求说明.pdf\n评审记录.docx',
    app: '文件资源管理器',
    time: '25 分钟前',
    favorite: false
  },
  {
    id: 'f',
    type: 'text',
    title: '常用收件信息',
    content: '林小舟\n138 0000 0000\n示例市 松林路 12 号 创意园 A 座',
    app: '记事本',
    time: '昨天 16:20',
    favorite: true
  },
  {
    id: 'g',
    type: 'file',
    title: '旧版页面说明.pdf',
    content: '旧版页面说明.pdf',
    app: '文件资源管理器',
    time: '昨天 11:42',
    favorite: false,
    missing: true
  }
]
let items,
  selected,
  active,
  tab,
  filter,
  query,
  paused,
  anchor,
  undoAction,
  toastTimer,
  confirmAction
let retention = '180'
const $ = (selector) => document.querySelector(selector)
const detail = $('#detail')
let expanded = null
let multiMode = false

/** 构建本地矢量图标。
 * @param {string} name 图标名称。
 * @returns {string} SVG 标记。
 */
function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[name] || icons.text}</svg>`
}

/** 转义演示内容以安全地显示为文本。
 * @param {string} value 待显示文本。
 * @returns {string} 转义后的标记。
 */
function escape(value) {
  return String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  )
}

/** 取得当前视图中的内容。
 * @returns {Array<object>} 筛选后的列表。
 */
function visibleItems() {
  return items.filter(
    (item) =>
      (tab !== 'favorites' || item.favorite) &&
      (filter === 'all' || item.type === filter) &&
      `${item.title}\n${item.content}`.toLowerCase().includes(query.toLowerCase())
  )
}

/** 恢复指定的演示场景，不访问真实剪贴板。
 * @param {string} scenario 场景标识。
 * @returns {void} 无返回值。
 */
function reset(scenario = 'normal') {
  expanded = scenario === 'missing' ? 'g' : null
  multiMode = scenario === 'merge'
  items = structuredClone(seed)
  selected = new Set()
  active = 'a'
  tab = 'history'
  filter = 'all'
  query = ''
  paused = false
  anchor = 'a'
  $('#search').value = ''
  $('#scenario').value = scenario
  $('#destination').hidden = true
  $('.window').classList.remove('hidden-app')
  $('#toast').hidden = true
  if (scenario === 'merge') {
    selected = new Set(['a', 'b'])
    active = 'b'
  }
  if (scenario === 'missing') active = 'g'
  if (scenario === 'empty') {
    items = []
    active = null
  }
  render()
  $('#list').scrollTop = 0
  if (expanded) detail.scrollIntoView({ block: 'nearest' })
}

/** 渲染列表和预览并保持明确的选择范围。
 * @param {boolean} keepRows 是否保留现有条目节点以支持连续点击。
 * @returns {void} 无返回值。
 */
function render(keepRows = false) {
  const visible = visibleItems()
  // 筛选改变后仅保留可见选择，避免误操作隐藏内容。
  selected = new Set([...selected].filter((id) => visible.some((item) => item.id === id)))
  if (!visible.some((item) => item.id === active)) active = visible[0]?.id || null
  document
    .querySelectorAll('[data-tab]')
    .forEach((el) => el.setAttribute('aria-pressed', el.dataset.tab === tab))
  $('#multi-mode').setAttribute('aria-pressed', String(multiMode))
  $('#multi-mode').textContent = multiMode ? '退出多选' : '多选'
  $('#list').setAttribute('aria-multiselectable', String(multiMode))
  $('#type-filter').value = filter
  $('#library-note').hidden = tab === 'history' && !multiMode
  $('#history-count').textContent = items.length
  $('#favorite-count').textContent = items.filter((item) => item.favorite).length
  $('#clear-search').hidden = !query
  $('#pause-banner').hidden = !paused
  $('#pause').innerHTML = `<i></i>${paused ? '已暂停记录' : '正在记录'}`
  $('#pause').classList.toggle('paused', paused)
  $('#library-note').textContent = multiMode
    ? '单击或按空格勾选，按 Esc 退出多选'
    : tab === 'favorites'
      ? '收藏长期保留，不随历史自动清理'
      : ''
  if (!keepRows) {
    $('#list').innerHTML = visible.length
      ? visible.map((item, index) => renderRow(item, index)).join('')
      : emptyList()
  } else {
    for (const row of $('#list').querySelectorAll('[data-id]')) {
      const focused = row.dataset.id === active
      const checked = selected.has(row.dataset.id)
      row.classList.toggle('active', focused)
      row.classList.toggle('selected', checked)
      row.setAttribute('aria-selected', String(multiMode ? checked : focused))
      const check = row.querySelector('.check')
      if (check) check.textContent = checked ? '✓' : ''
    }
  }
  renderDetail()
}

/**
 * 渲染条目、图片缩略图及当前模式的操作提示。
 * @param {object} item 当前记录。
 * @param {number} index 记录在筛选结果中的位置。
 * @returns {string} 列表条目标记。
 */
function renderRow(item, index) {
  const focused = active === item.id
  const checked = selected.has(item.id)
  const thumbnail = item.src
    ? `<img src="${escape(item.src)}" alt="" width="36" height="32">`
    : icon(item.type)
  const affordance = multiMode
    ? `<span class="check" aria-hidden="true">${checked ? '✓' : ''}</span>`
    : index < 5
      ? `<kbd class="quick-key">Alt+${index + 1}</kbd>`
      : ''
  return `
    <div role="option" aria-selected="${multiMode ? checked : focused}" data-id="${item.id}"
      class="item${focused ? ' active' : ''}${checked ? ' selected' : ''}">
      <div class="item-symbol ${item.type}">${thumbnail}</div>
      <div class="item-copy">
        <div class="item-title">${escape(item.title)}</div>
        <div class="item-meta"><span>${escape(item.app)}</span><span>${item.time}</span>
          ${item.missing ? '<span class="invalid">文件已失效</span>' : ''}
        </div>
      </div>
      <div class="item-tail">${item.favorite ? '☆' : ''}${affordance}</div>
    </div>`
}

/** 提供对应场景的空状态引导。
 * @returns {string} 空状态标记。
 */
function emptyList() {
  const title = query
    ? '没有找到相关内容'
    : tab === 'favorites'
      ? '把常用内容留在这里'
      : '下一次复制，从这里找回'
  const help = query
    ? '试试更短的关键词，或切换内容类型。'
    : tab === 'favorites'
      ? '选中一条记录，点击星标即可收藏。'
      : '复制文本、图片或文件后，它们会出现在这里。'
  return `<div class="empty">${icon(query ? 'search' : 'box')}<strong>${title}</strong><p>${help}</p>${query ? '<button data-action="clear-search">清除搜索</button>' : '<button data-action="show-history">查看历史记录</button>'}</div>`
}

/** 取得本次操作对象，批量选择优先于浏览焦点。
 * @returns {Array<object>} 操作对象。
 */
function chosen() {
  return visibleItems().filter((item) => (multiMode ? selected.has(item.id) : item.id === active))
}

/** 渲染单项全文、批量预览及不可执行原因。
 * @returns {void} 无返回值。
 */
function renderDetail() {
  const group = chosen(),
    item = group[0],
    multi = group.length > 1
  const dock = $('#dock')
  dock.hidden = !item
  detail.hidden = true
  if (!item) return
  const incompatible =
    multi && (new Set(group.map((i) => i.type)).size > 1 || item.type === 'image')
  const unavailable = group.some((i) => i.missing)
  const disabled = incompatible || unavailable
  const warning = incompatible
    ? '这些内容无法合并。请只选择文本，或只选择文件。'
    : unavailable
      ? '原文件已移动或删除，无法复制和粘贴。可以保留这条记录，也可以移除它。'
      : ''
  const content = multi
    ? group
        .map(
          (i, index) =>
            `<div class="merge-index">${index + 1} · ${escape(i.title)}</div><div class="merge-stack">${escape(i.content)}</div>`
        )
        .join('')
    : item.type === 'image'
      ? `<img class="image-preview" src="${escape(item.src)}" alt="${escape(item.title)}" width="640" height="400">`
      : item.type === 'file'
        ? item.content
            .split('\n')
            .map(
              (name) =>
                `<div class="file-card">${icon('file')}<div>${escape(name)}<small>C:\\演示资料\\${escape(name)}</small></div></div>`
            )
            .join('')
        : escape(item.content)
  const favorite = group.every((entry) => entry.favorite)
  const management = `<div class="detail-tools"><button data-action="favorite" class="icon-button" title="${favorite ? '取消收藏' : '收藏，长期保留'}" aria-label="${favorite ? '取消收藏' : '收藏'}" style="color:${favorite ? '#cf9b3d' : '#91a0b7'}">${icon('star')}</button><button data-action="delete" class="icon-button" title="删除记录" aria-label="删除记录">${icon('trash')}</button></div>`
  dock.innerHTML = `<div class="actions">${management}<div class="action-buttons"><button data-action="copy" ${disabled ? 'disabled' : ''}>${multi ? '合并复制' : '复制'}</button><button data-action="paste" class="primary" ${disabled ? 'disabled' : ''}>${multi ? '合并粘贴' : '粘贴'}<kbd>Enter</kbd></button></div></div>`
  detail.hidden = !(multi || expanded === item.id || unavailable)
  if (detail.hidden) return

  // 单条预览跟随对应条目。合并内容固定在操作区上方。
  detail.classList.toggle('batch-preview', multi)
  detail.innerHTML = `
    ${multi ? '<div class="merge-header"><h2>合并预览</h2><button data-action="deselect" class="text-button">取消多选</button></div>' : ''}
    ${warning ? `<div class="warning" role="alert">${warning}</div>` : ''}
    <div class="content">${content}</div>
    ${multi && !disabled ? `<div class="detail-info">已选 ${group.length} 条，按列表顺序合并${item.type === 'text' ? '，段落间换行' : ''}</div>` : ''}
  `
  if (multi) {
    dock.prepend(detail)
  } else {
    $('#list').querySelector(`[data-id="${item.id}"]`).after(detail)
  }
}

/** 显示可撤销的操作反馈。
 * @param {string} message 提示文案。
 * @param {Function|null} undo 撤销操作。
 * @returns {void} 无返回值。
 */
function notify(message, undo = null) {
  clearTimeout(toastTimer)
  undoAction = undo
  $('#toast span').textContent = message
  $('#undo').hidden = !undo
  $('#toast').hidden = false
  toastTimer = setTimeout(
    () => {
      $('#toast').hidden = true
    },
    undo ? 9000 : 4500
  )
}

/** 执行原型内操作，复制和粘贴仅模拟效果。
 * @param {string} action 操作名称。
 * @param {Array<object>} group 要操作的记录，默认使用当前选择。
 * @returns {void} 无返回值。
 */
function perform(action, group = chosen()) {
  if (action === 'clear-search') {
    query = ''
    $('#search').value = ''
    render()
    return
  }
  if (action === 'show-history') {
    tab = 'history'
    filter = 'all'
    query = ''
    $('#search').value = ''
    render()
    return
  }
  if (action === 'deselect') {
    setMultiMode(false)
    return
  }
  if (!group.length) return
  if (action === 'favorite') {
    const value = !group.every((item) => item.favorite)
    group.forEach((item) => {
      item.favorite = value
    })
    render()
    notify(value ? '已收藏，历史自动清理时仍会保留' : '已取消收藏')
    return
  }
  if (action === 'delete') {
    if (group.some((item) => item.favorite))
      ask(
        '删除收藏内容？',
        '这会同时移除历史和收藏中的记录，不会删除电脑上的源文件。',
        deleteChosen
      )
    else deleteChosen()
    return
  }
  // 不可用内容不会触发任何模拟复制或粘贴结果。
  if (
    group.some((item) => item.missing) ||
    (group.length > 1 && (new Set(group.map((i) => i.type)).size > 1 || group[0].type === 'image'))
  )
    return
  if (action === 'copy') {
    notify('已模拟复制；实际剪贴板未改变')
    return
  }
  if (action === 'paste') {
    if ($('#scenario').value === 'failure') {
      notify('原窗口已关闭。请回到目标位置，再使用复制。')
      return
    }
    $('#pasted').textContent = group.map((item) => item.content).join('\n')
    $('#destination').hidden = false
    $('.window').classList.add('hidden-app')
    notify('已展示模拟粘贴结果')
  }
}

/** 删除已选记录并保存本轮撤销快照。
 * @returns {void} 无返回值。
 */
function deleteChosen() {
  const snapshot = structuredClone(items),
    ids = new Set(chosen().map((item) => item.id))
  items = items.filter((item) => !ids.has(item.id))
  selected.clear()
  render()
  notify(`已移除 ${ids.size} 条记录`, () => {
    items = snapshot
    render()
  })
}

/** 打开需要确认的破坏性操作。
 * @param {string} title 标题。
 * @param {string} message 影响说明。
 * @param {Function} accept 确认后执行的操作。
 * @returns {void} 无返回值。
 */
function ask(title, message, accept) {
  $('#confirm-title').textContent = title
  $('#confirm-message').textContent = message
  confirmAction = accept
  $('#confirm').showModal()
}

/** 响应列表选择，区分普通选择与范围选择。
 * @param {MouseEvent} event 当前鼠标事件。
 * @returns {void} 无返回值。
 */
function selectItem(event) {
  const row = event.target.closest('[data-id]')
  if (!row) return
  if (
    !multiMode &&
    event.detail === 2 &&
    row.dataset.id === active &&
    !event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey
  ) {
    perform('paste')
    return
  }
  active = row.dataset.id
  if (multiMode && event.shiftKey) {
    const visible = visibleItems(),
      start = visible.findIndex((i) => i.id === anchor),
      end = visible.findIndex((i) => i.id === active)
    visible
      .slice(Math.min(start < 0 ? end : start, end), Math.max(start, end) + 1)
      .forEach((i) => selected.add(i.id))
  } else if (multiMode) {
    selected.has(active) ? selected.delete(active) : selected.add(active)
    anchor = active
  } else {
    selected.clear()
    anchor = active
    expanded = expanded === active ? null : active
  }
  // 保留条目节点，让第二次点击仍落在同一行。
  render(true)
  $('#list').focus({ preventScroll: true })
}

/**
 * 切换选择模式并清理上一模式的选择。
 * @param {boolean} enabled 是否开启多选。
 * @returns {void} 无返回值。
 */
function setMultiMode(enabled) {
  multiMode = enabled
  expanded = null
  selected.clear()
  anchor = active
  render()
}

/** 处理工作区键盘导航；输入与文本选区优先。
 * @param {KeyboardEvent} event 当前键盘事件。
 * @returns {void} 无返回值。
 */
function onKey(event) {
  if ($('dialog[open]')) return
  if (
    !multiMode &&
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    /^[1-5]$/.test(event.key)
  ) {
    const item = visibleItems()[Number(event.key) - 1]
    if (!item || event.repeat) return
    event.preventDefault()
    if (item.missing) {
      notify('原文件已失效，无法粘贴')
      return
    }
    perform('paste', [item])
    return
  }
  const typing = ['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName)
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    $('#search').focus()
    return
  }
  if (event.key === 'Escape') {
    if (query) {
      query = ''
      $('#search').value = ''
    } else if (multiMode) {
      setMultiMode(false)
      return
    } else if (expanded) expanded = null
    else {
      $('#destination').hidden = true
      $('.window').classList.remove('hidden-app')
      $('#search').blur()
    }
    render()
    return
  }
  if (typing || window.getSelection().toString()) return
  if (event.target.closest('button') && (event.key === 'Enter' || event.key === ' ')) return
  const visible = visibleItems(),
    index = visible.findIndex((i) => i.id === active)
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    expanded = null
    active =
      visible[
        Math.max(0, Math.min(visible.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))
      ]?.id
    render()
    document.querySelector(`[data-id="${active}"]`)?.scrollIntoView({ block: 'nearest' })
    return
  }
  if (multiMode && event.key === ' ' && active) {
    event.preventDefault()
    selected.has(active) ? selected.delete(active) : selected.add(active)
    render()
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    perform('paste')
  }
  if (event.key === 'Delete') {
    event.preventDefault()
    perform('delete')
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
    event.preventDefault()
    perform('copy')
  }
  if (event.key === '/') {
    event.preventDefault()
    $('#search').focus()
  }
}

// 事件仅操作本页合成数据，不调用宿主 API 或剪贴板 API。
$('#search-icon').innerHTML = icon('search')
$('#settings').innerHTML = icon('settings')
$('#scenario').addEventListener('change', (event) => reset(event.target.value))
$('#reset').addEventListener('click', () => reset())
$('#search').addEventListener('input', (event) => {
  query = event.target.value
  render()
})
$('#clear-search').addEventListener('click', () => perform('clear-search'))
document.querySelectorAll('[data-tab]').forEach((button) =>
  button.addEventListener('click', () => {
    tab = button.dataset.tab
    selected.clear()
    render()
  })
)
$('#type-filter').addEventListener('change', (event) => {
  filter = event.target.value
  selected.clear()
  expanded = null
  $('#list').scrollTop = 0
  render()
})
$('#multi-mode').addEventListener('click', () => setMultiMode(!multiMode))
document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-action]')
  if (button && !button.disabled) perform(button.dataset.action)
  if (!event.target.closest('#context-menu')) $('#context-menu').hidden = true
})
$('#list').addEventListener('click', selectItem)
$('#list').addEventListener('contextmenu', (event) => {
  const row = event.target.closest('[data-id]')
  if (!row) return
  event.preventDefault()
  active = row.dataset.id
  selected.clear()
  if (multiMode) selected.add(active)
  render()
  const menu = $('#context-menu')
  menu.innerHTML =
    '<button data-action="copy">复制</button><button data-action="paste">粘贴</button><button data-action="favorite">收藏 / 取消收藏</button><button data-action="delete">删除记录</button>'
  menu.hidden = false
  menu.style.left = `${Math.min(event.clientX, innerWidth - 170)}px`
  menu.style.top = `${Math.min(event.clientY, innerHeight - 220)}px`
})
$('#context-menu').addEventListener('click', () => {
  $('#context-menu').hidden = true
})
$('#pause').addEventListener('click', () => {
  paused = !paused
  render()
})
$('#resume').addEventListener('click', () => {
  paused = false
  render()
})
$('#add-demo').addEventListener('click', () => {
  if (paused) {
    notify('记录已暂停，恢复后再试')
    return
  }
  const id = `demo-${Date.now()}`
  items.unshift({
    id,
    type: 'text',
    title: '刚刚复制的示例内容',
    content: '这是一条新复制的演示内容。\n可以试着收藏，或者粘贴到模拟窗口。',
    app: '记事本',
    time: '刚刚',
    favorite: false
  })
  tab = 'history'
  filter = 'all'
  query = ''
  $('#search').value = ''
  active = id
  selected.clear()
  render()
})
$('#back').addEventListener('click', () => {
  $('#destination').hidden = true
  $('.window').classList.remove('hidden-app')
})
$('#settings').addEventListener('click', () => {
  $('#retention').value = retention
  $('#record-toggle').checked = !paused
  $('#dialog').showModal()
})
document
  .querySelectorAll('[data-close]')
  .forEach((button) => button.addEventListener('click', () => $('#dialog').close()))
$('#settings-form').addEventListener('submit', (event) => {
  event.preventDefault()
  retention = $('#retention').value
  paused = !$('#record-toggle').checked
  $('#dialog').close()
  render()
  notify('设置已应用于本次演示')
})
$('#clear-history').addEventListener('click', () =>
  ask('清空历史记录？', '历史中的非收藏内容会被移除；收藏保留，不会删除电脑上的源文件。', () => {
    items = items.filter((item) => item.favorite)
    selected.clear()
    render()
    notify('历史记录已清空，收藏已保留')
  })
)
$('#cancel-confirm').addEventListener('click', () => $('#confirm').close())
$('#accept-confirm').addEventListener('click', () => {
  $('#confirm').close()
  confirmAction?.()
})
$('#undo').addEventListener('click', () => {
  undoAction?.()
  $('#toast').hidden = true
})
document.addEventListener('keydown', onKey)
reset()
