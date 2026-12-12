/**
 * 用独立副本整理队列。智能合并输出单独一项，不覆盖历史。
 * @param original 历史中的初始正文。
 * @param launch 把编辑结果交给悬浮窗的回调。
 * @returns 编辑对话框，供宿主跟踪关闭和焦点状态。
 */
function editPasteBoard(original, launch) {
  const d = document.createElement('dialog')
  d.className = 'queue-edit'
  d.innerHTML = `<header><h2>整理粘贴板</h2><button aria-label="取消">×</button></header>
 <p>拖动编号排序，直接修改文本。打开后将显示内容摘要。</p>
 <div class="edit-list"></div>
 <div class="bar"><button>＋ 添加</button><button>反转</button><button>撤销</button></div>
 <details><summary>智能合并</summary><div class="bar"><select aria-label="合并格式">
 <option>换行</option><option>逗号</option><option>空格</option><option>制表符</option><option>直接拼接</option><option>SQL IN</option><option>JSON 数组</option><option>自定义</option></select>
 <input type="text" aria-label="分隔符" value=" | " hidden><label><input type="checkbox">去首尾空格</label><label><input type="checkbox">去重</label></div>
 <pre></pre><button>将合并结果加入队尾</button></details>
 <footer><span role="status"></span><button class="primary">打开悬浮板</button></footer>`
  document.body.append(d)
  const [close, add, flip, undo, append, open] = d.querySelectorAll('button')
  const [sep, trim, unique] = d.querySelectorAll('input')
  const format = d.querySelector('select'),
    list = d.querySelector('.edit-list'),
    msg = d.querySelector('[role=status]')
  const history = []
  let rows = original.slice(),
    drag = null,
    merged = ''
  /**
   * 更新转换预览和容量约束；不把输入内容拼进 HTML。
   * @returns 无返回值。
   */
  function refresh() {
    let values = rows.map((x) => (trim.checked ? x.trim() : x))
    if (unique.checked) values = [...new Set(values)]
    const f = format.selectedIndex
    sep.hidden = f !== 7
    merged =
      f === 5
        ? 'IN (' + values.map((x) => "'" + x.replaceAll("'", "''") + "'").join(', ') + ')'
        : f === 6
          ? JSON.stringify(values)
          : values.join(['\n', ',', ' ', '\t', '', '', '', sep.value][f])
    d.querySelector('pre').textContent =
      merged.slice(0, 4096) + (merged.length > 4096 ? '…（仅预览前 4096 个字符）' : '')
    const total = rows.reduce((n, x) => n + x.length, 0)
    const problem =
      total > 1048576
        ? '总长度超过限制'
        : rows.some((x) => !x)
          ? '请补全或删除空项'
          : !rows.length
            ? '请添加文本'
            : ''
    msg.textContent = problem
    open.disabled = !!problem
    undo.disabled = !history.length
    add.disabled = rows.length >= 100
    append.disabled = add.disabled || !!problem || !merged || total + merged.length > 1048576
    open.textContent = '打开悬浮板 · ' + rows.length
  }
  /**
   * 保留最近十步修改，关闭时随会话释放。
   * @returns 无返回值。
   */
  function snapshot() {
    history.push(rows.slice())
    if (history.length > 10) history.shift()
  }
  /**
   * 重新生成可拖动和可通过按钮排序的行。
   * @returns 无返回值。
   */
  function draw() {
    list.replaceChildren()
    rows.forEach((text, i) => {
      const r = document.createElement('div')
      r.className = 'edit-row'
      r.innerHTML =
        '<em draggable="true"></em><textarea rows="1"></textarea><button aria-label="上移">↑</button><button aria-label="下移">↓</button><button aria-label="删除">×</button>'
      const [grip, input, up, down, del] = r.children
      grip.textContent = i + 1
      input.value = text
      input.setAttribute('aria-label', '第 ' + (i + 1) + ' 项')
      let dirty = false
      input.oninput = () => {
        if (!dirty) snapshot()
        dirty = true
        rows[i] = input.value
        refresh()
      }
      input.onblur = () => (dirty = false)
      const move = (to) => {
        snapshot()
        rows.splice(to, 0, ...rows.splice(i, 1))
        draw()
      }
      up.disabled = i === 0
      down.disabled = i === rows.length - 1
      up.onclick = () => move(i - 1)
      down.onclick = () => move(i + 1)
      del.onclick = () => {
        snapshot()
        rows.splice(i, 1)
        draw()
      }
      grip.ondragstart = (e) => {
        drag = i
        e.dataTransfer.setData('text/plain', String(i))
      }
      grip.ondragend = () => (drag = null)
      r.ondragover = (e) => e.preventDefault()
      r.ondrop = (e) => {
        e.preventDefault()
        if (drag !== null && drag !== i) {
          snapshot()
          rows.splice(i, 0, ...rows.splice(drag, 1))
          draw()
        }
        drag = null
      }
      list.append(r)
    })
    refresh()
  }
  d.onkeydown = (e) => e.stopPropagation()
  d.onclick = (e) => e.stopPropagation()
  d.onclose = () => d.remove()
  close.onclick = () => d.close()
  flip.onclick = () => {
    snapshot()
    rows.reverse()
    draw()
  }
  undo.onclick = () => {
    rows = history.pop()
    draw()
  }
  add.onclick = () => {
    snapshot()
    rows.push('')
    draw()
    list.lastChild.querySelector('textarea').focus()
  }
  append.onclick = () => {
    snapshot()
    rows.push(merged)
    draw()
    list.scrollTop = list.scrollHeight
  }
  for (const el of [sep, trim, unique, format]) el.oninput = refresh
  open.onclick = async () => {
    open.disabled = true
    try {
      const result = await launch(rows.slice())
      if (result?.success) d.close()
      else msg.textContent = result?.reason || '请重新选择目标窗口'
    } catch {
      msg.textContent = '无法打开，请重试'
    } finally {
      open.disabled = false
    }
  }
  draw()
  d.showModal()
  return d
}
