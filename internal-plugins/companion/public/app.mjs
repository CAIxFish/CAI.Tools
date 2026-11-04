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
  checkbox.disabled = state.busy
  checkbox.setAttribute('aria-label', `${item.done ? '重新打开' : '完成'} ${item.text}`)
  checkbox.addEventListener('change', () => {
    void controller.update(item.id, checkbox.checked)
  })
  const content = document.createElement('div')
  content.className = 'todo-content'
  const title = document.createElement('span')
  title.className = 'todo-title'
  title.textContent = item.text
  const meta = document.createElement('span')
  meta.className = 'todo-meta'
  meta.textContent = formatDue(item.dueAt)
  content.append(title, meta)
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'delete-button'
  remove.textContent = '删除'
  remove.disabled = state.busy
  remove.setAttribute('aria-label', `删除 ${item.text}`)
  remove.addEventListener('click', () => {
    if (window.confirm('确定删除这条待办吗？')) void controller.remove(item.id)
  })
  row.append(checkbox, content, remove)
  return row
}

/**
 * 按页面状态更新列表和操作提示，不改动用户正在编辑的草稿。
 * @param {object} next 最新页面状态。
 * @returns {void} 无返回值。
 */
function render(next) {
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
  list.replaceChildren(...visible.map(createRow))
  if (state.loaded && !state.error && visible.length === 0 && !state.busy)
    status.textContent =
      state.items.length === 0 ? '还没有待办，先记下一件事吧。' : '这个筛选下没有待办。'
  if (focusPending && !state.busy) {
    focusPending = false
    text.focus()
  }
}

const controller = createTodoController(window.ztools?.companionTodos, render)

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
