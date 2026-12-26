/**
 * 在悬浮窗内只发送条目序号，保留重复内容各自的使用状态。
 * @param root 面板根节点。
 * @param values 用于显示的文本摘要。
 * @param send 向宿主请求粘贴或退出的操作。
 * @returns 无返回值。
 */
function mountPasteBoard(root, values, send) {
  root.innerHTML = `<header><strong>悬浮粘贴板</strong><small></small><button aria-label="关闭" title="关闭悬浮板">×</button></header>
 <div class="switch"><button>自由点选</button><button>按顺序</button></div>
 <p>先定位输入框，再点选内容。可跨窗口重复使用。</p>
 <div class="entries"></div>
 <div class="bar"><button>重置进度</button><span role="status">切窗口保持显示 · 手动关闭</span></div>`
  const [exit, free, seq, reset] = root.querySelectorAll('button')
  const used = new Set()
  let busy = false,
    ordered = false
  const list = root.querySelector('.entries')
  const tip = root.querySelector('p'),
    status = root.querySelector('[role=status]')
  // 阻止鼠标把输入焦点从目标字段转移到按钮。
  root.onmousedown = (e) => {
    if (e.target.closest('button')) e.preventDefault()
  }
  exit.onclick = () => send('exit')
  free.onclick = () => {
    ordered = false
    paint()
  }
  seq.onclick = () => {
    ordered = true
    paint()
  }
  reset.onclick = () => {
    used.clear()
    status.textContent = '进度已重置'
    paint()
  }
  /**
   * 顺序模式只开放下一条未使用的记录。
   * @returns 无返回值。
   */
  function paint() {
    const next = values.findIndex((_, i) => !used.has(i))
    free.setAttribute('aria-pressed', String(!ordered))
    seq.setAttribute('aria-pressed', String(ordered))
    free.disabled = seq.disabled = reset.disabled = busy
    root.querySelector('small').textContent = `已用 ${used.size} / ${values.length}`
    tip.textContent = ordered
      ? next < 0
        ? '已用完。可重置或切换到自由点选。'
        : '定位输入框后点击高亮项，不自动跳转。'
      : '先定位输入框，再点选内容。可跨窗口重复使用。'
    ;[...list.children].forEach((b, i) => {
      b.disabled = busy || (ordered && next !== i)
      b.classList.toggle('current', ordered && next === i)
      b.lastChild.textContent = used.has(i) ? '✓' : ordered && next === i ? '下一项' : ''
    })
    if (ordered && next >= 0) list.children[next].scrollIntoView({ block: 'nearest' })
  }
  values.forEach((text, i) => {
    const b = document.createElement('button')
    b.innerHTML = '<em></em><span></span><b></b>'
    b.firstChild.textContent = i + 1
    b.children[1].textContent = text.trim() ? text : '空白文本'
    b.title = text
    b.onclick = async (e) => {
      if (busy || e.detail > 1) return
      busy = true
      paint()
      try {
        // 宿主确认按键已发送后才标记，失败时保留悬浮板允许重新点击目标输入框。
        if (await send(i)) {
          used.add(i)
          status.textContent = '已发送第 ' + (i + 1) + ' 项'
        } else status.textContent = '请先点击目标窗口输入框，再点选内容'
      } catch {
        status.textContent = '发送失败，请重新打开'
      } finally {
        busy = false
        paint()
      }
    }
    list.append(b)
  })
  paint()
}
if (window.boardBridge)
  window.boardBridge.init((values) =>
    mountPasteBoard(document.querySelector('.paste-board'), values, window.boardBridge.send)
  )
