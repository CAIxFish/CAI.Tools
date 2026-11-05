import { createTodoController } from './controller.mjs'

const text = document.querySelector('#todo-text')
const due = document.querySelector('#todo-due')
const filter = document.querySelector('#filter')
const list = document.querySelector('#todos')
const status = document.querySelector('#status')
const error = document.querySelector('#error')
const summary = document.querySelector('#summary')
const reload = document.querySelector('#reload')
const createButton = document.querySelector('#create')
let state
let focusPending = false
let editDraft = null

/**
 * 将到期时间转为用户本地可读格式。
 * @param {number|null} timestamp 毫秒时间戳或空值。
 * @returns {string} 可显示的时间说明。
 */
function formatDue(timestamp) {
  if (timestamp === null || !Number.isFinite(timestamp)) return '无到期时间'
  return `到期 ${new Date(timestamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
}

/**
 * 将已有时间转换为本地日期输入框的值。
 * @param {number|null} timestamp 原始毫秒时间戳。
 * @returns {string} 本地日期时间或空字符串。
 */
function inputDue(timestamp) {
  if (timestamp === null || !Number.isFinite(timestamp)) return ''
  const date = new Date(timestamp)
  const local = new Date(timestamp - date.getTimezoneOffset() * 60_000)
  return Number.isFinite(local.getTime()) ? local.toISOString().slice(0, 16) : ''
}

/**
 * 创建行内编辑表单，读取失败时保留用户输入。
 * @param {object} item 当前待办。
 * @returns {HTMLFormElement} 可键盘操作的编辑表单。
 */
function createEditForm(item) {
  const form = document.createElement('form')
  form.className = 'edit-form'
  const title = document.createElement('input')
  title.type = 'text'
  title.value = editDraft.text
  title.required = true
  title.setAttribute('aria-label', '编辑待办内容')
  title.disabled = state.busy
  title.addEventListener('input', () => {
    editDraft.text = title.value
  })
  const time = document.createElement('input')
  time.type = 'datetime-local'
  time.value = editDraft.due
  time.setAttribute('aria-label', '编辑到期时间')
  time.disabled = state.busy
  time.addEventListener('input', () => {
    editDraft.due = time.value
    editDraft.dueChanged = time.value !== editDraft.originalDue
  })
  const save = document.createElement('button')
  save.type = 'submit'
  save.textContent = '保存'
  save.disabled = state.busy
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.textContent = '取消'
  cancel.disabled = state.busy
  cancel.addEventListener('click', () => {
    editDraft = null
    render(controller.state)
  })
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (await controller.edit(item.id, editDraft.text, editDraft.due, editDraft.dueChanged, editDraft.baseline)) {
      editDraft = null
      render(controller.state)
    }
  })
  form.append(title, time, save, cancel)
  return form
}

/**
 * 创建待办行，使用文本节点显示用户数据。
 * @param {object} item 待办记录。
 * @returns {HTMLLIElement} 可交互的记录节点。
 */
function createRow(item) {
  const row = document.createElement('li')
  row.className = `todo-row${item.done ? ' completed' : ''}`
  const checkbox = document.createElement('input')
  checkbox.type = 'checkbox'
  checkbox.checked = item.done
  checkbox.disabled = state.busy || item.detached === true
  checkbox.setAttribute('aria-label', `${item.done ? '重新打开' : '完成'} ${item.text}`)
  checkbox.addEventListener('change', () => {
    void controller.update(item.id, checkbox.checked)
  })
  const content = document.createElement('div')
  content.className = 'todo-content'
  if (editDraft?.id === item.id) {
    content.append(createEditForm(item))
    row.append(checkbox, content)
    return row
  }
  const title = document.createElement('span')
  title.className = 'todo-title'
  title.textContent = item.text
  const meta = document.createElement('span')
  meta.className = 'todo-meta'
  meta.textContent = formatDue(item.dueAt)
  content.append(title, meta)
  const edit = document.createElement('button')
  edit.type = 'button'
  edit.className = 'edit-button'
  edit.textContent = '编辑'
  edit.disabled = state.busy
  edit.setAttribute('aria-label', `编辑 ${item.text}`)
  edit.addEventListener('click', () => {
    const due = inputDue(item.dueAt)
    editDraft = {
      id: item.id,
      text: item.text,
      due,
      originalDue: due,
      dueChanged: false,
      baseline: { text: item.text, dueAt: item.dueAt }
    }
    render(controller.state)
    list.querySelector('.edit-form input[type=text]')?.focus()
  })
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'delete-button'
  remove.textContent = '删除'
  remove.disabled = state.busy
  remove.setAttribute('aria-label', `删除 ${item.text}`)
  remove.addEventListener('click', () => {
    if (window.confirm('确定删除这条待办吗？')) void controller.remove(item.id)
  })
  row.append(checkbox, content, edit, remove)
  return row
}

/**
 * 按页面状态更新列表和操作提示，不改动用户正在编辑的草稿。
 * @param {object} next 最新页面状态。
 * @returns {void} 无返回值。
 */
function render(next) {
  // 保存编辑焦点与文本光标，广播重建列表后恢复用户正在输入的位置。
  const active = document.activeElement
  const focusedField = list.contains(active) && active?.matches('.edit-form input') ? active.type : null
  const selection = focusedField === 'text' ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null
  state = next
  const remaining = state.items.filter((item) => !item.done).length
  summary.textContent = state.loaded ? `${remaining} 项待完成 · 共 ${state.items.length} 项` : ''
  reload.disabled = state.busy
  createButton.disabled = state.busy
  text.disabled = state.busy
  due.disabled = state.busy
  error.hidden = !state.error
  error.textContent = state.error
  status.textContent = state.busy ? '正在处理…' : state.notice
  const visible = state.items.filter(
    (item) => filter.value === 'all' || (filter.value === 'done' ? item.done : !item.done)
  )
  // 编辑中的待办被其他入口删除时仍保留编辑行：草稿不能随广播快照静默消失。
  if (editDraft && state.loaded && !state.items.some((item) => item.id === editDraft.id))
    visible.unshift({
      id: editDraft.id,
      text: editDraft.text,
      done: false,
      dueAt: null,
      detached: true
    })
  // 筛选条件变化或其他入口切换完成状态时，编辑中的草稿仍需可见。
  if (editDraft && !visible.some((item) => item.id === editDraft.id)) {
    const editing = state.items.find((item) => item.id === editDraft.id)
    if (editing) visible.unshift(editing)
  }
  list.replaceChildren(...visible.map(createRow))
  if (focusedField && !state.busy) {
    const target = list.querySelector(`.edit-form input[type="${focusedField}"]`)
    if (target) {
      target.focus()
      if (selection && selection[0] !== null && selection[1] !== null)
        target.setSelectionRange(selection[0], selection[1], selection[2])
    }
  }
  if (state.loaded && !state.error && visible.length === 0 && !state.busy)
    status.textContent =
      state.items.length === 0 ? '还没有待办，先记下一件事吧。' : '这个筛选下没有待办。'
  if (focusPending && !state.busy) {
    focusPending = false
    text.focus()
  }
}

const controller = createTodoController(window.ztools?.companionTodos, render)

// 页面打开期间接收存储落盘广播；只更新清单，编辑草稿由 editDraft 独立保管。
const stopTodoBroadcast = window.ztools?.companionTodos?.onChange?.((change) => {
  if (!change || !Array.isArray(change.todos)) return
  controller.applySnapshot(change.todos)
})
if (typeof stopTodoBroadcast === 'function')
  window.addEventListener('unload', stopTodoBroadcast, { once: true })

/**
 * 保存新增草稿；只有持久化成功才清空输入。
 * @param {SubmitEvent} event 表单提交事件。
 * @returns {Promise<void>} 保存完成后的 Promise。
 */
async function submit(event) {
  event.preventDefault()
  if (await controller.create(text.value, due.value)) {
    text.value = ''
    due.value = ''
    text.focus()
  }
}

/**
 * 按宿主进入入口读取清单，并在新增入口聚焦正文。
 * @param {{code?: string}} action 宿主启动动作。
 * @returns {void} 无返回值。
 */
function enter(action = {}) {
  focusPending = action.code === 'todo-add'
  void controller.load()
}

document.querySelector('#create-form').addEventListener('submit', submit)
reload.addEventListener('click', () => {
  void controller.load()
})
filter.addEventListener('change', () => render(controller.state))
render(controller.state)
window.ztools?.onPluginEnter(enter)
// 即使直接打开页面，也能看到加载失败或本地清单。
void controller.load()
