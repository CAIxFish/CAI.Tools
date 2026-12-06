const notice = document.querySelector('#notice')
const qoder = document.querySelector('[data-app="qoder"]')
const qoderInitial = qoder.querySelector('[data-quota-content]').cloneNode(true)
let noticeTimer

/**
 * 短暂显示模拟操作的结果。
 * @param {string} message 评审者看到的操作反馈。
 * @returns {void} 无返回值。
 */
function showNotice(message) {
  // 用同一个通知区域替换上次提示，连续操作也不会堆叠。
  clearTimeout(noticeTimer)
  notice.textContent = message
  notice.hidden = false
  noticeTimer = setTimeout(() => {
    notice.hidden = true
  }, 3200)
}

/**
 * 切换指定卡片的额度状态，同时保留右侧版本信息。
 * @param {HTMLElement} card 当前应用卡片。
 * @param {string} label 新状态文案。
 * @param {string} tone 对应状态的样式。
 * @param {DocumentFragment|HTMLElement} contents 新状态的示例内容。
 * @returns {void} 无返回值。
 */
function showQuotaState(card, label, tone, contents) {
  const status = card.querySelector('[data-quota-status]')
  const body = card.querySelector('[data-quota-content]')
  status.textContent = label
  status.className = `status ${tone}`

  // 内容切换会移除原按钮，将焦点移到当前可操作的控件。
  body.replaceChildren(...contents.cloneNode(true).childNodes)
  body.querySelector('button')?.focus({ preventScroll: true })
}

/**
 * 显示示例版本检查的操作反馈。
 * @param {HTMLButtonElement} button 触发检查的按钮。
 * @returns {void} 无返回值。
 */
function checkVersions(button) {
  const time = document.querySelector('#check-time')
  const original = button.innerHTML
  button.disabled = true
  button.textContent = '正在检查…'
  setTimeout(() => {
    time.textContent = '上次检查 刚刚'
    button.innerHTML = original
    button.disabled = false
    showNotice('版本检查示例完成。')
  }, 350)
}

/**
 * 处理原型内的按钮，演示反馈和状态变化。
 * @param {MouseEvent} event 点击事件。
 * @returns {void} 无返回值。
 */
function handleAction(event) {
  const button = event.target.closest('button[data-action]')
  if (!button) return
  const card = button.closest('article')

  // 所有连接、授权和打开页面动作均留在当前原型的示例场景内。
  switch (button.dataset.action) {
    case 'connect-harness':
      showQuotaState(
        card,
        '已获取额度',
        'current',
        document.querySelector('#harness-ready').content
      )
      showNotice('已显示 DeepSeek Harness 示例余额。')
      break
    case 'authorize':
      showQuotaState(
        qoder,
        '待完成授权',
        'attention',
        document.querySelector('#qoder-waiting').content
      )
      break
    case 'cancel-authorization':
      showQuotaState(qoder, '待授权', 'muted', qoderInitial)
      break
    case 'finish-authorization':
      showQuotaState(qoder, '已获取额度', 'current', document.querySelector('#qoder-ready').content)
      break
    case 'refresh-quota':
      card.querySelector('[data-quota-time]').textContent = '上次查询 刚刚'
      showNotice('额度查询示例完成。')
      break
    case 'check-versions':
      checkVersions(button)
      break
    case 'open-version':
      showNotice(`原型演示：打开 ${card.querySelector('h2').textContent} 官方更新页。`)
      break
    case 'open-store':
      showNotice('原型演示：在 Microsoft Store 查看 Codex 桌面版。')
      break
  }
}

/**
 * 显示后台检查开关的示例状态。
 * @param {Event} event 开关状态变化事件。
 * @returns {void} 无返回值。
 */
function changeBackgroundCheck(event) {
  showNotice(event.target.checked ? '模拟开启后台检查。' : '模拟关闭后台检查。')
}

document.querySelector('main').addEventListener('click', handleAction)
document.querySelector('#background-check').addEventListener('change', changeBackgroundCheck)
