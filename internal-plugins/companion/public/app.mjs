import { createTodoController } from './controller.mjs'
import { createChatController } from './chatController.mjs'

// 待办相关元素
const text = document.querySelector('#todo-text')
const due = document.querySelector('#todo-due')
const filter = document.querySelector('#filter')
const list = document.querySelector('#todos')
const status = document.querySelector('#status')
const error = document.querySelector('#error')
const summary = document.querySelector('#summary')
const reload = document.querySelector('#reload')
const createButton = document.querySelector('#create')
let todoState
let focusPending = false
let editDraft = null

// 标签与视图相关元素
const tabTodos = document.querySelector('#tab-todos')
const tabChat = document.querySelector('#tab-chat')
const viewTodos = document.querySelector('#view-todos')
const viewChat = document.querySelector('#view-chat')

// 对话相关元素
const chatMessages = document.querySelector('#chat-messages')
const chatStatus = document.querySelector('#chat-status')
const chatError = document.querySelector('#chat-error')
const chatInput = document.querySelector('#chat-input')
const chatSend = document.querySelector('#chat-send')
const chatStop = document.querySelector('#chat-stop')
const chatClear = document.querySelector('#chat-clear')
const chatReload = document.querySelector('#chat-reload')
const chatForm = document.querySelector('#chat-form')

/**
 * 切换顶部活动标签和对应的视图面板。
 * @param {'todos' | 'chat'} targetTab 目标标签名称。
 * @returns {void} 无返回值。
 */
function switchTab(targetTab) {
  const isChat = targetTab === 'chat'
  tabTodos.classList.toggle('active', !isChat)
  tabTodos.setAttribute('aria-selected', String(!isChat))
  tabChat.classList.toggle('active', isChat)
  tabChat.setAttribute('aria-selected', String(isChat))
  viewTodos.hidden = isChat
  viewChat.hidden = !isChat
}

tabTodos.addEventListener('click', () => switchTab('todos'))
tabChat.addEventListener('click', () => {
  switchTab('chat')
  if (!chatController.state.loaded) {
    void chatController.load()
  }
})

// === 待办渲染逻辑 ===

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
  title.disabled = todoState.busy
  title.addEventListener('input', () => {
    editDraft.text = title.value
  })
  const time = document.createElement('input')
  time.type = 'datetime-local'
  time.value = editDraft.due
  time.setAttribute('aria-label', '编辑到期时间')
  time.disabled = todoState.busy
  time.addEventListener('input', () => {
    editDraft.due = time.value
    editDraft.dueChanged = time.value !== editDraft.originalDue
  })
  const save = document.createElement('button')
  save.type = 'submit'
  save.textContent = '保存'
  save.disabled = todoState.busy
  const cancel = document.createElement('button')
  cancel.type = 'button'
  cancel.textContent = '取消'
  cancel.disabled = todoState.busy
  cancel.addEventListener('click', () => {
    editDraft = null
    renderTodos(todoController.state)
  })
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (
      await todoController.edit(
        item.id,
        editDraft.text,
        editDraft.due,
        editDraft.dueChanged,
        editDraft.baseline
      )
    ) {
      editDraft = null
      renderTodos(todoController.state)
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
  checkbox.disabled = todoState.busy || item.detached === true
  checkbox.setAttribute('aria-label', `${item.done ? '重新打开' : '完成'} ${item.text}`)
  checkbox.addEventListener('change', () => {
    void todoController.update(item.id, checkbox.checked)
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
  edit.disabled = todoState.busy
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
    renderTodos(todoController.state)
    list.querySelector('.edit-form input[type=text]')?.focus()
  })
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'delete-button'
  remove.textContent = '删除'
  remove.disabled = todoState.busy
  remove.setAttribute('aria-label', `删除 ${item.text}`)
  remove.addEventListener('click', () => {
    if (window.confirm('确定删除这条待办吗？')) void todoController.remove(item.id)
  })
  row.append(checkbox, content, edit, remove)
  return row
}

/**
 * 按页面状态更新列表和操作提示，不改动用户正在编辑的草稿。
 * @param {object} next 最新页面状态。
 * @returns {void} 无返回值。
 */
function renderTodos(next) {
  const active = document.activeElement
  const focusedField =
    list.contains(active) && active?.matches('.edit-form input') ? active.type : null
  const selection =
    focusedField === 'text'
      ? [active.selectionStart, active.selectionEnd, active.selectionDirection]
      : null
  todoState = next
  const remaining = todoState.items.filter((item) => !item.done).length
  summary.textContent = todoState.loaded
    ? `${remaining} 项待完成 · 共 ${todoState.items.length} 项`
    : ''
  reload.disabled = todoState.busy
  createButton.disabled = todoState.busy
  text.disabled = todoState.busy
  due.disabled = todoState.busy
  error.hidden = !todoState.error
  error.textContent = todoState.error
  status.textContent = todoState.busy ? '正在处理…' : todoState.notice
  const visible = todoState.items.filter(
    (item) => filter.value === 'all' || (filter.value === 'done' ? item.done : !item.done)
  )
  if (editDraft && todoState.loaded && !todoState.items.some((item) => item.id === editDraft.id))
    visible.unshift({
      id: editDraft.id,
      text: editDraft.text,
      done: false,
      dueAt: null,
      detached: true
    })
  if (editDraft && !visible.some((item) => item.id === editDraft.id)) {
    const editing = todoState.items.find((item) => item.id === editDraft.id)
    if (editing) visible.unshift(editing)
  }
  list.replaceChildren(...visible.map(createRow))
  if (focusedField && !todoState.busy) {
    const target = list.querySelector(`.edit-form input[type="${focusedField}"]`)
    if (target) {
      target.focus()
      if (selection && selection[0] !== null && selection[1] !== null)
        target.setSelectionRange(selection[0], selection[1], selection[2])
    }
  }
  if (todoState.loaded && !todoState.error && visible.length === 0 && !todoState.busy)
    status.textContent =
      todoState.items.length === 0 ? '还没有待办，先记下一件事吧。' : '这个筛选下没有待办。'
  if (focusPending && !todoState.busy) {
    focusPending = false
    text.focus()
  }
}

const todoController = createTodoController(window.ztools?.companionTodos, renderTodos)

const stopTodoBroadcast = window.ztools?.companionTodos?.onChange?.((change) => {
  if (!change || !Array.isArray(change.todos)) return
  todoController.applySnapshot(change.todos)
})
if (typeof stopTodoBroadcast === 'function')
  window.addEventListener('unload', stopTodoBroadcast, { once: true })

/**
 * 保存新增草稿；只有持久化成功才清空输入。
 * @param {SubmitEvent} event 表单提交事件。
 * @returns {Promise<void>} 保存完成后的 Promise。
 */
async function submitTodo(event) {
  event.preventDefault()
  if (await todoController.create(text.value, due.value)) {
    text.value = ''
    due.value = ''
    text.focus()
  }
}

document.querySelector('#create-form').addEventListener('submit', submitTodo)
reload.addEventListener('click', () => {
  void todoController.load()
})
filter.addEventListener('change', () => renderTodos(todoController.state))
renderTodos(todoController.state)

// === 对话渲染逻辑 ===

/**
 * 格式化对话消息时间戳。
 * @param {number} timestamp 毫秒时间戳。
 * @returns {string} 格式化后的时间。
 */
function formatChatTime(timestamp) {
  if (!timestamp || !Number.isFinite(timestamp)) return ''
  const date = new Date(timestamp)
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

/**
 * 创建对话气泡元素。
 * @param {object} message 消息记录。
 * @returns {HTMLDivElement} 消息气泡。
 */
function createChatBubble(message) {
  const bubble = document.createElement('div')
  const isUser = message.role === 'user'
  bubble.className = `chat-bubble ${isUser ? 'user' : 'assistant'}${message.status === 'streaming' ? ' streaming' : ''}`

  const textContent = document.createElement('div')
  textContent.className = 'chat-text'
  textContent.textContent = message.text || (message.status === 'pending' ? '…' : '')

  const timeSpan = document.createElement('span')
  timeSpan.className = 'chat-time'
  timeSpan.textContent = formatChatTime(message.ts)

  bubble.append(textContent, timeSpan)
  return bubble
}

/**
 * 依据对话控制器状态更新对话面板。
 * @param {object} chatState 最新对话状态。
 * @returns {void} 无返回值。
 */
function renderChat(chatState) {
  chatInput.disabled = chatState.busy
  chatSend.hidden = chatState.busy
  chatStop.hidden = !chatState.busy
  chatClear.disabled = chatState.busy
  chatReload.disabled = chatState.busy

  chatError.hidden = !chatState.error
  chatError.textContent = chatState.error
  chatStatus.textContent = chatState.busy ? '伙伴正在思考…' : chatState.notice

  if (!chatState.messages.length) {
    const empty = document.createElement('p')
    empty.className = 'chat-empty'
    empty.textContent = chatState.loaded ? '暂无对话记录，发一句话打个招呼吧。' : ''
    chatMessages.replaceChildren(empty)
  } else {
    chatMessages.replaceChildren(...chatState.messages.map(createChatBubble))
    chatMessages.scrollTop = chatMessages.scrollHeight
  }
}

const chatController = createChatController(window.ztools?.companionChat, renderChat)

chatForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  const content = chatInput.value
  if (await chatController.send(content)) {
    chatInput.value = ''
    chatInput.focus()
  }
})

chatStop.addEventListener('click', () => {
  void chatController.abort()
})

chatClear.addEventListener('click', () => {
  if (window.confirm('确定清空与伙伴的对话历史吗？')) {
    void chatController.clear()
  }
})

chatReload.addEventListener('click', () => {
  void chatController.load()
})

renderChat(chatController.state)

// === 宿主启动与路由入口 ===

/**
 * 按宿主进入入口切换视图，并适时聚焦对应输入框。
 * @param {{code?: string}} action 宿主启动动作。
 * @returns {void} 无返回值。
 */
function enter(action = {}) {
  if (action.code === 'chat') {
    switchTab('chat')
    chatInput.focus()
    void chatController.load()
  } else {
    switchTab('todos')
    focusPending = action.code === 'todo-add'
    void todoController.load()
  }
}

window.ztools?.onPluginEnter(enter)
// 页面首次打开时默认读取待办清单
void todoController.load()
