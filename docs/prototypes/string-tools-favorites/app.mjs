import {
  buildSqlList,
  convertCase,
  decodeUnicode,
  encodeUnicode,
  organizeLines,
  joinText,
  replaceText
} from '../../../internal-plugins/string-tools/public/transforms.mjs'

const source = document.querySelector('#source')
const output = document.querySelector('#output')
const modal = document.querySelector('#modal')
const tools = {
  sql: {
    name: 'SQL IN 拼接',
    hint: '按换行 / Tab 拆项，忽略空项。编号保留原值，文本中的单引号自动转义。',
    options: { mode: 'auto', trim: true, unique: true, wrap: false }
  },
  lines: {
    name: '行整理',
    hint: '依次去空行、去首尾空格、去重、筛选和排序；默认保持原顺序。',
    options: {
      trim: true,
      unique: true,
      sort: 'original',
      reverse: false,
      keyword: '',
      filter: 'include',
      ignoreCase: false
    }
  },
  join: {
    name: '自定义拼接',
    hint: '忽略空项；输出分隔符支持 \\n、\\t，前后缀按原文添加。',
    options: {
      input: 'newline',
      delimiter: '',
      separator: ',',
      prefix: '',
      suffix: '',
      trim: true,
      unique: false
    }
  },
  case: {
    name: '大小写与命名',
    hint: '每行独立转换，支持已有驼峰、英文缩写与常见分隔符。',
    options: { mode: 'lower' }
  },
  unicode: {
    name: 'Unicode 编解码',
    hint: '识别 \\uXXXX、\\u{…} 和 U+…；编码仅转义非 ASCII 字符。',
    options: { mode: 'decode' }
  },
  replace: {
    name: '查找替换',
    hint: '普通模式按字面查找；正则模式支持捕获组，超时会停止当前步骤。',
    options: {
      search: '',
      replacement: '',
      regex: false,
      all: true,
      ignoreCase: false,
      multiline: false
    }
  }
}
let sequence = 0
let generation = 0
let cancelWorker = null
let toastTimer = null
let favorites = []
let chain = []
let selected = 0
let activeId = null
let baseSnapshot = ''
let stages = []
let failedIndex = -1
let pendingTransition = null
let modalMode = null
let renameId = null

/**
 * 创建原型会话内的唯一身份。
 * @param {string} prefix 身份前缀。
 * @returns {string} 本次会话唯一的身份。
 */
function identity(prefix) {
  sequence += 1
  return `${prefix}-${sequence}`
}

/**
 * 深拷贝可序列化的配置，隔离预设与工作草稿。
 * @param {unknown} value 待拷贝的配置。
 * @returns {unknown} 独立配置。
 */
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * 转义插入模板的文本，避免用户文本被当作标记。
 * @param {unknown} value 原始文本。
 * @returns {string} 安全的 HTML 文本。
 */
function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/**
 * 创建具有独立选项的处理步骤。
 * @param {string} tool 工具标识。
 * @returns {object} 新处理步骤。
 */
function newStep(tool) {
  return { id: identity('step'), tool, options: clone(tools[tool].options) }
}

/**
 * 创建三项已确认的默认预设。
 * @returns {object[]} 默认预设集合。
 */
function defaults() {
  const result = []
  for (const [tool, name] of [
    ['sql', 'SQL IN'],
    ['lines', '整理行'],
    ['join', '多行转逗号']
  ])
    result.push({ id: identity('preset'), origin: tool, name, steps: [newStep(tool)] })
  return result
}

/**
 * 获取当前关联的已保存预设。
 * @returns {object|undefined} 当前预设。
 */
function activePreset() {
  for (const preset of favorites) if (preset.id === activeId) return preset
  return undefined
}

/**
 * 判断当前处理规则是否有未保存修改。
 * @returns {boolean} 是否已偏离保存时的规则。
 */
function isDirty() {
  return JSON.stringify(chain) !== baseSnapshot
}

/**
 * 获取步骤的紧凑摘要。
 * @param {object} step 处理步骤。
 * @returns {string} 用于步骤栏的名称。
 */
function stepName(step) {
  if (step.tool === 'case')
    return {
      lower: '转小写',
      upper: '转大写',
      pascal: '大驼峰',
      camel: '小驼峰',
      snake: '下划线',
      kebab: '短横线'
    }[step.options.mode]
  if (step.tool === 'unicode')
    return step.options.mode === 'decode' ? 'Unicode 解码' : 'Unicode 编码'
  if (step.tool === 'join') return step.options.separator === ',' ? '拼接 · 逗号' : '自定义拼接'
  if (step.tool === 'lines') return step.options.unique ? '行整理 · 去重' : '行整理'
  return tools[step.tool].name
}

/**
 * 发布短暂的非阻断反馈。
 * @param {string} message 反馈文本。
 * @returns {void} 无返回值。
 */
function toast(message) {
  const element = document.querySelector('#toast')
  element.textContent = message
  element.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(hideToast, 2400)
}

/**
 * 结束短暂反馈。
 * @returns {void} 无返回值。
 */
function hideToast() {
  document.querySelector('#toast').hidden = true
}

/**
 * 刷新常用栏与步骤状态，不替换正在输入的选项字段。
 * @returns {void} 无返回值。
 */
function renderChrome() {
  const preset = activePreset()
  let html = ''
  for (const item of favorites)
    html += `<button class="favorite" data-action="preset" data-id="${item.id}" aria-pressed="${item.id === activeId}"><span class="mini-symbol" aria-hidden="true">${item.steps.length > 1 ? '↳' : item.origin === 'sql' ? 'IN' : item.origin === 'lines' ? '≡' : '‚'}</span>${escapeHtml(item.name)}${item.steps.length > 1 ? `<span class="muted">${item.steps.length}</span>` : ''}</button>`
  document.querySelector('#favorites').innerHTML =
    html || '<span class="muted">还没有常用项，配置步骤后保存到这里</span>'
  document.querySelector('#chain-name').textContent = preset?.name || '新处理链'
  const dirtyLabel = document.querySelector('#dirty-label')
  dirtyLabel.textContent = isDirty() || !preset ? '未保存修改' : '已保存'
  dirtyLabel.className = isDirty() || !preset ? 'dirty-label' : 'saved-label'
  document.querySelector('#step-count').textContent = `${chain.length} 个步骤`
  document.querySelector('#save').textContent = preset ? '保存修改' : '保存到常用'
  document.querySelector('#save').disabled = !!preset && !isDirty()
  document.querySelector('#save-as').hidden = !preset
  html = ''
  for (let index = 0; index < chain.length; index += 1)
    html += `<div class="step-item">${index ? '<span class="step-arrow" aria-hidden="true">→</span>' : ''}<button class="step ${index === failedIndex ? 'failed' : ''}" role="tab" aria-selected="${index === selected}" data-action="select-step" data-index="${index}"><span class="step-number">${index === failedIndex ? '!' : index + 1}</span>${escapeHtml(stepName(chain[index]))}</button></div>`
  document.querySelector('#steps').innerHTML = html
  document.querySelector('#move-up').disabled = selected === 0
  document.querySelector('#move-down').disabled = selected === chain.length - 1
  document.querySelector('#delete-step').disabled = chain.length === 1
}

/**
 * 构建带绑定键的复选框。
 * @param {string} key 选项名。
 * @param {string} label 选项文字。
 * @param {object} options 当前选项。
 * @returns {string} 复选框模板。
 */
function checkbox(key, label, options) {
  return `<label><input type="checkbox" data-option="${key}" ${options[key] ? 'checked' : ''}>${label}</label>`
}

/**
 * 构建带绑定键的文本字段。
 * @param {string} key 选项名。
 * @param {string} label 字段名称。
 * @param {object} options 当前选项。
 * @returns {string} 文本字段模板。
 */
function textField(key, label, options) {
  return `<label>${label}<input type="text" data-option="${key}" value="${escapeHtml(options[key] ?? '')}"></label>`
}

/**
 * 构建下拉选项字段。
 * @param {string} key 选项名。
 * @param {string} label 字段名称。
 * @param {object} values 可选值和展示名称。
 * @param {object} options 当前选项。
 * @returns {string} 下拉字段模板。
 */
function selectField(key, label, values, options) {
  let html = `<label>${label}<select data-option="${key}">`
  for (const [value, text] of Object.entries(values))
    html += `<option value="${value}" ${options[key] === value ? 'selected' : ''}>${text}</option>`
  return `${html}</select></label>`
}

/**
 * 构建适合直接点击的模式选择器。
 * @param {string} key 选项名。
 * @param {object} values 可选值和展示名称。
 * @param {object} options 当前选项。
 * @returns {string} 分段选择模板。
 */
function segments(key, values, options) {
  let html = '<div class="option-segments">'
  for (const [value, label] of Object.entries(values))
    html += `<button data-action="option-mode" data-key="${key}" data-value="${value}" aria-pressed="${options[key] === value}">${label}</button>`
  return `${html}</div>`
}

/**
 * 显示当前步骤的全部可配置选项。
 * @returns {void} 无返回值。
 */
function renderOptions() {
  const step = chain[selected]
  const options = step.options
  document.querySelector('#tool-select').value = step.tool
  document.querySelector('#tool-hint').textContent = tools[step.tool].hint
  let html = ''
  if (step.tool === 'sql')
    html =
      segments('mode', { auto: '自动识别', text: '全部文本', number: '全部数字' }, options) +
      checkbox('trim', '去首尾空格', options) +
      checkbox('unique', '去重', options) +
      checkbox('wrap', '带括号 ( )', options)
  if (step.tool === 'lines')
    html =
      checkbox('trim', '去首尾空格', options) +
      checkbox('unique', '去重', options) +
      selectField(
        'sort',
        '排序',
        { original: '保持原顺序', text: '文本排序', number: '数字排序', natural: '自然排序' },
        options
      ) +
      checkbox('reverse', '倒序', options) +
      `<details class="advanced"><summary>筛选选项</summary><div class="advanced-fields">${textField('keyword', '关键词', options)}${selectField('filter', '筛选', { include: '保留包含关键词', exclude: '排除包含关键词' }, options)}${checkbox('ignoreCase', '忽略大小写', options)}</div></details>`
  if (step.tool === 'join')
    html =
      selectField(
        'input',
        '输入',
        { newline: '换行', comma: '逗号', semicolon: '分号', tab: 'Tab', custom: '自定义' },
        options
      ) +
      (options.input === 'custom' ? textField('delimiter', '分隔符', options) : '') +
      textField('separator', '输出分隔', options) +
      textField('prefix', '前缀', options) +
      textField('suffix', '后缀', options) +
      checkbox('trim', '去首尾空格', options) +
      checkbox('unique', '去重', options)
  if (step.tool === 'case')
    html = selectField(
      'mode',
      '转换为',
      {
        lower: '小写 lowercase',
        upper: '大写 UPPERCASE',
        pascal: '大驼峰 PascalCase',
        camel: '小驼峰 camelCase',
        snake: '下划线 snake_case',
        kebab: '短横线 kebab-case'
      },
      options
    )
  if (step.tool === 'unicode')
    html = segments('mode', { decode: 'Unicode → 文本', encode: '文本 → Unicode' }, options)
  if (step.tool === 'replace')
    html =
      textField('search', '查找', options) +
      textField('replacement', '替换为', options) +
      `<details class="advanced"><summary>高级设置</summary><div class="advanced-fields">${checkbox('regex', '正则表达式', options)}${checkbox('all', '替换全部', options)}${checkbox('ignoreCase', '忽略大小写', options)}${checkbox('multiline', '多行锚点', options)}</div></details>`
  document.querySelector('#options').innerHTML = html
}

/**
 * 刷新工作配置，并从原文重新执行。
 * @param {boolean} optionsChanged 是否需要重建选项面板。
 * @returns {void} 无返回值。
 */
function refresh(optionsChanged = true) {
  renderChrome()
  if (optionsChanged) renderOptions()
  void preview()
}

/**
 * 执行可终止的正则替换，避免原型界面被表达式阻塞。
 * @param {string} text 当前步骤输入。
 * @param {object} options 当前替换配置。
 * @returns {Promise<string>} 替换结果。
 */
function regexReplace(text, options) {
  return new Promise(executeReplacement)
  /**
   * 建立一次隔离工作线程及超时清理。
   * @param {Function} resolve 成功回调。
   * @param {Function} reject 失败回调。
   * @returns {void} 无返回值。
   */
  function executeReplacement(resolve, reject) {
    const worker = new Worker(
      new URL('../../../internal-plugins/string-tools/public/replace-worker.mjs', import.meta.url),
      { type: 'module' }
    )
    const timer = setTimeout(timeout, 1000)
    cancelWorker = cancel
    worker.onmessage = receive
    worker.onerror = workerFailed
    worker.postMessage({ text, options })
    /**
     * 清理本次线程与计时器。
     * @returns {void} 无返回值。
     */
    function cleanup() {
      clearTimeout(timer)
      worker.terminate()
      if (cancelWorker === cancel) cancelWorker = null
    }
    /**
     * 接收线程结果并终止资源。
     * @param {MessageEvent} event 线程消息。
     * @returns {void} 无返回值。
     */
    function receive(event) {
      cleanup()
      if (event.data.error) reject(new Error(event.data.error))
      else resolve(event.data.output)
    }
    /**
     * 报告超时并结束当前任务。
     * @returns {void} 无返回值。
     */
    function timeout() {
      cleanup()
      reject(new Error('正则处理超时，请简化表达式后重试'))
    }
    /**
     * 报告线程不可用。
     * @returns {void} 无返回值。
     */
    function workerFailed() {
      cleanup()
      reject(new Error('正则执行失败，请检查表达式'))
    }
    /**
     * 取消已被新预览替代的任务。
     * @returns {void} 无返回值。
     */
    function cancel() {
      cleanup()
      reject(new Error('预览已取消'))
    }
  }
}

/**
 * 统一执行工具，将文本与统计、警告分别返回。
 * @param {string} text 当前步骤输入。
 * @param {object} step 当前步骤配置。
 * @returns {Promise<object>} 当前步骤的文本结果与信息。
 */
async function executeStep(text, step) {
  const options = step.options
  if (step.tool === 'sql') {
    const result = buildSqlList(text, options)
    return {
      output: result.output,
      detail: `${result.count} 项 · 去重 ${result.duplicates} 项`,
      warning: result.warning
    }
  }
  if (step.tool === 'lines') {
    const result = organizeLines(text, options)
    return {
      output: result.values.join('\n'),
      detail: `${result.values.length} 行 · 去重 ${result.duplicates} 行 · 筛除 ${result.filtered} 行`
    }
  }
  if (step.tool === 'join') {
    const result = joinText(text, options)
    return { output: result.output, detail: `${result.count} 项 · 去重 ${result.duplicates} 项` }
  }
  if (step.tool === 'case') return { output: convertCase(text, options.mode) }
  if (step.tool === 'unicode')
    return { output: options.mode === 'decode' ? decodeUnicode(text) : encodeUnicode(text) }
  return {
    output:
      options.regex && options.search
        ? await regexReplace(text, options)
        : replaceText(text, options)
  }
}

/**
 * 执行本轮处理链；仅最新一轮允许发布最终结果。
 * @returns {Promise<void>} 本轮处理结束的 Promise。
 */
async function preview() {
  // 新预览立即撤回旧结果，防止异步任务结束前误复制。
  const current = ++generation
  cancelWorker?.()
  const snapshot = clone(chain)
  let text = source.value
  const nextStages = []
  const warnings = []
  failedIndex = -1
  output.value = ''
  document.querySelector('#copy').disabled = true
  document.querySelector('#use-output').disabled = true
  document.querySelector('#result-state').textContent = '处理中'
  document.querySelector('#result-state').className = 'result-state'
  document.querySelector('#source-count').textContent =
    `${Array.from(text).length} 字符 · ${text ? text.split(/\r\n|[\r\n]/).length : 0} 行`
  document.querySelector('#output-count').textContent = '正在从原文重新处理…'
  document.querySelector('#status').dataset.kind = ''
  for (let index = 0; index < snapshot.length; index += 1) {
    const input = text
    try {
      const result = await executeStep(text, snapshot[index])
      if (current !== generation) return
      text = result.output
      nextStages.push({
        name: stepName(snapshot[index]),
        input,
        output: text,
        detail: result.detail || `${Array.from(text).length} 字符`,
        warning: result.warning
      })
      if (result.warning) warnings.push(`第 ${index + 1} 步：${result.warning}`)
    } catch (error) {
      if (current !== generation) return
      // 某步失败后不继续发布后续结果，也不回退到上一次输出。
      failedIndex = index
      nextStages.push({ name: stepName(snapshot[index]), input, error: error.message })
      stages = nextStages
      document.querySelector('#result-state').textContent = `第 ${index + 1} 步出错`
      document.querySelector('#result-state').className = 'result-state error'
      document.querySelector('#output-count').textContent = '请修正步骤配置或原文'
      document.querySelector('#run-summary').textContent =
        `在第 ${index + 1} / ${snapshot.length} 步停止`
      document.querySelector('#status').textContent =
        `第 ${index + 1} 步 · ${tools[snapshot[index].tool].name}：${error.message}`
      document.querySelector('#status').dataset.kind = 'error'
      renderChrome()
      renderIntermediate()
      return
    }
  }
  if (current !== generation) return
  stages = nextStages
  output.value = text
  document.querySelector('#copy').disabled = !text
  document.querySelector('#use-output').disabled = !text
  document.querySelector('#result-state').textContent = text ? '已完成' : '结果为空'
  document.querySelector('#output-count').textContent =
    `${Array.from(text).length} 字符 · ${text ? text.split(/\r\n|[\r\n]/).length : 0} 行`
  document.querySelector('#run-summary').textContent =
    `${snapshot.length} / ${snapshot.length} 步完成`
  document.querySelector('#status').textContent =
    warnings.join('；') || '所有步骤已完成。原文保留，结果由你决定何时复制。'
  document.querySelector('#status').dataset.kind = warnings.length ? 'warning' : ''
  renderChrome()
  renderIntermediate()
}

/**
 * 展示每个步骤的输入、输出或错误，保留用户的折叠状态。
 * @returns {void} 无返回值。
 */
function renderIntermediate() {
  let html = ''
  for (let index = 0; index < stages.length; index += 1) {
    const stage = stages[index]
    html += `<article class="intermediate-row"><header><h3>${index + 1} · ${escapeHtml(stage.name)}</h3><span>${escapeHtml(stage.detail || '未完成')}</span></header><div class="intermediate-texts"><pre><small>本步输入</small>${escapeHtml(stage.input || '（空文本）')}</pre><pre><small>本步输出</small>${escapeHtml(stage.output ?? (stage.error ? '执行失败' : '（空文本）'))}</pre></div>${stage.error || stage.warning ? `<p class="step-error">${escapeHtml(stage.error || stage.warning)}</p>` : ''}</article>`
  }
  document.querySelector('#intermediate-results').innerHTML = html
  document.querySelector('#intermediate-count').textContent = `· ${stages.length} 步`
}

/**
 * 按预设身份请求切换，有配置修改时先提供保留选择。
 * @param {object} transition 待执行的页面场景。
 * @returns {void} 无返回值。
 */
function requestTransition(transition) {
  pendingTransition = transition
  if (isDirty()) {
    openGuard()
    return
  }
  applyTransition()
}

/**
 * 应用已获用户选择的预设或演示场景。
 * @returns {void} 无返回值。
 */
function applyTransition() {
  const target = pendingTransition
  pendingTransition = null
  if (!target) return
  if (target.kind === 'preset') {
    for (const preset of favorites)
      if (preset.id === target.id) {
        activeId = preset.id
        chain = clone(preset.steps)
        break
      }
    baseSnapshot = JSON.stringify(chain)
  } else if (target.kind === 'reset') {
    favorites = defaults()
    activeId = favorites[0].id
    chain = clone(favorites[0].steps)
    baseSnapshot = JSON.stringify(chain)
    source.value = '  Apple\nBanana\napple\n\nBanana\nOrange'
  } else {
    activeId = null
    chain =
      target.kind === 'demo-error'
        ? [newStep('case'), newStep('lines'), newStep('join')]
        : [newStep('case'), newStep('lines'), newStep('join')]
    if (target.kind === 'demo-error') {
      chain[1].options.sort = 'number'
      source.value = '102\napple\n003'
    } else source.value = '  Apple\nBanana\napple\n\nBanana\nOrange'
    baseSnapshot = ''
  }
  selected = 0
  document.querySelector('#tool-menu').hidden = true
  document.querySelector('[data-action="toggle-add"]').setAttribute('aria-expanded', 'false')
  refresh()
}

/**
 * 打开统一原型对话框。
 * @param {string} title 标题。
 * @param {string} body 主体模板。
 * @param {string} actions 操作模板。
 * @returns {void} 无返回值。
 */
function showModal(title, body, actions) {
  document.querySelector('#modal-body').innerHTML =
    `<div class="modal-heading"><h2 id="modal-title">${title}</h2><button class="close-button" data-action="close-modal" aria-label="关闭">×</button></div><div class="modal-content">${body}${actions ? `<div class="modal-actions">${actions}</div>` : ''}</div>`
  if (!modal.open) modal.showModal()
}

/**
 * 提示未保存配置的处理方式。
 * @returns {void} 无返回值。
 */
function openGuard() {
  modalMode = 'guard'
  showModal(
    '保留当前修改吗？',
    '<p class="modal-description">你调整了处理步骤或选项。保存后可以继续使用这套规则，原文不会写入常用项。</p>',
    '<button class="subtle-button" data-action="guard-discard">放弃修改并切换</button><button class="outline-button" data-action="close-modal">取消</button><button class="primary-button" data-action="guard-save">保存后切换</button>'
  )
}

/**
 * 打开预设命名或改名表单。
 * @param {string} mode save、save-as 或 rename。
 * @param {string} initial 初始名称。
 * @returns {void} 无返回值。
 */
function openName(mode, initial = '') {
  modalMode = mode
  const title = mode === 'rename' ? '修改常用项名称' : '保存到常用'
  showModal(
    title,
    `<p class="modal-description">${mode === 'rename' ? '只修改显示名称，处理步骤保持原样。' : `保存 ${chain.length} 个步骤和完整选项，原文及结果不会保存。`}</p><form id="name-form"><label class="name-field">名称<input id="preset-name" type="text" maxlength="48" autocomplete="off" placeholder="例如：整理商品编号" value="${escapeHtml(initial)}"></label><p id="name-error" class="modal-error" role="alert"></p><div class="modal-actions"><button type="button" class="outline-button" data-action="close-modal">取消</button><button type="submit" class="primary-button">${mode === 'rename' ? '确认改名' : '保存常用项'}</button></div></form>`,
    ''
  )
  document.querySelector('#preset-name').focus()
}

/**
 * 关闭对话框并清理取消的场景切换。
 * @returns {void} 无返回值。
 */
function closeModal() {
  modal.close()
  modalMode = null
  pendingTransition = null
  renameId = null
}

/**
 * 主动更新当前预设，保存仅存在于此页面会话。
 * @returns {void} 无返回值。
 */
function saveCurrent() {
  const preset = activePreset()
  if (!preset) {
    openName('save')
    return
  }
  preset.steps = clone(chain)
  baseSnapshot = JSON.stringify(chain)
  renderChrome()
  toast('预设已更新 · 仅本次页面会话')
}

/**
 * 展示常用项管理及固定位置的恢复操作。
 * @returns {void} 无返回值。
 */
function openManage() {
  modalMode = 'manage'
  let html =
    '<p class="modal-description">调整顺序、改名或删除。原型修改仅保留到页面刷新前。</p><div class="manage-list">'
  for (let index = 0; index < favorites.length; index += 1) {
    const preset = favorites[index]
    html += `<div class="manage-row"><span class="muted">${String(index + 1).padStart(2, '0')}</span><div class="manage-info"><strong>${escapeHtml(preset.name)}</strong><small>${preset.steps.length} 个步骤 · ${escapeHtml(stepName(preset.steps[0]))}${preset.steps.length > 1 ? ' → …' : ''}</small></div><button class="icon-button" data-action="preset-up" data-id="${preset.id}" ${index === 0 ? 'disabled' : ''} aria-label="上移 ${escapeHtml(preset.name)}">↑</button><button class="icon-button" data-action="preset-down" data-id="${preset.id}" ${index === favorites.length - 1 ? 'disabled' : ''} aria-label="下移 ${escapeHtml(preset.name)}">↓</button><button class="text-button" data-action="rename" data-id="${preset.id}">改名</button><button class="text-button" data-action="delete-preset" data-id="${preset.id}">删除</button></div>`
  }
  if (!favorites.length) html += '<p class="empty-state">常用栏已清空，现有工作配置仍保留。</p>'
  html += '</div>'
  showModal(
    '管理常用',
    html,
    '<button class="text-button" data-action="restore">补回默认项</button><button class="primary-button" data-action="close-modal">完成</button>'
  )
}

/**
 * 通过浏览器权限读取或写入剪贴板，失败不改动原文。
 * @param {string} action paste 或 copy。
 * @returns {Promise<void>} 剪贴板操作完成的 Promise。
 */
async function clipboardAction(action) {
  try {
    if (action === 'paste') {
      const text = await navigator.clipboard.readText()
      source.value = text
      void preview()
    } else {
      await navigator.clipboard.writeText(output.value)
      toast('已复制最终结果')
    }
  } catch {
    toast('浏览器未允许剪贴板访问，请使用键盘复制或粘贴')
  }
}

/**
 * 处理配置字段输入；文本输入不重建字段，避免光标跳动。
 * @param {Event} event 输入事件。
 * @returns {void} 无返回值。
 */
function handleInput(event) {
  const target = event.target
  if (target === source) {
    void preview()
    return
  }
  if (!target.matches('#options input[type="text"]')) return
  chain[selected].options[target.dataset.option] = target.value
  refresh(false)
}

/**
 * 处理离散配置与当前工具的变更。
 * @param {Event} event 字段变化事件。
 * @returns {void} 无返回值。
 */
function handleChange(event) {
  const target = event.target
  if (target.id === 'tool-select') {
    chain[selected] = newStep(target.value)
    refresh()
    return
  }
  if (!target.matches('#options select, #options input[type="checkbox"]')) return
  chain[selected].options[target.dataset.option] =
    target.type === 'checkbox' ? target.checked : target.value
  // 只有自定义分隔符的显隐需要重建面板，其余保持高级选项展开状态。
  refresh(target.dataset.option === 'input')
}

/**
 * 保存命名表单，并在必要时继续待切换的场景。
 * @param {SubmitEvent} event 表单提交事件。
 * @returns {void} 无返回值。
 */
function handleSubmit(event) {
  if (event.target.id !== 'name-form') return
  event.preventDefault()
  const name = document.querySelector('#preset-name').value.trim()
  let duplicate = false
  for (const preset of favorites)
    if (preset.name === name && preset.id !== (modalMode === 'rename' ? renameId : null))
      duplicate = true
  if (!name || duplicate) {
    document.querySelector('#name-error').textContent = !name
      ? '请输入名称。'
      : '已有同名常用项，请换一个便于区分的名称。'
    return
  }
  if (modalMode === 'rename') {
    for (const preset of favorites) if (preset.id === renameId) preset.name = name
    renameId = null
    renderChrome()
    openManage()
    return
  }
  const preset = { id: identity('preset'), name, steps: clone(chain) }
  favorites.push(preset)
  activeId = preset.id
  baseSnapshot = JSON.stringify(chain)
  modal.close()
  modalMode = null
  renderChrome()
  toast('已加入常用 · 仅本次页面会话')
  if (pendingTransition) applyTransition()
}

/**
 * 路由原型各操作，所有配置修改只影响当前页面内存。
 * @param {MouseEvent} event 点击事件。
 * @returns {void} 无返回值。
 */
function handleClick(event) {
  const button = event.target.closest('button[data-action]')
  if (!button || button.disabled) return
  const action = button.dataset.action
  const id = button.dataset.id
  if (action === 'preset') {
    requestTransition({ kind: 'preset', id })
    return
  }
  if (action === 'select-step') {
    selected = Number(button.dataset.index)
    renderChrome()
    renderOptions()
    return
  }
  if (action === 'toggle-add') {
    const menu = document.querySelector('#tool-menu')
    menu.hidden = !menu.hidden
    button.setAttribute('aria-expanded', String(!menu.hidden))
    return
  }
  if (action === 'add-tool') {
    chain.push(newStep(button.dataset.tool))
    selected = chain.length - 1
    document.querySelector('#tool-menu').hidden = true
    document.querySelector('[data-action="toggle-add"]').setAttribute('aria-expanded', 'false')
    refresh()
    return
  }
  if (action === 'move-up' || action === 'move-down') {
    const next = selected + (action === 'move-up' ? -1 : 1)
    ;[chain[selected], chain[next]] = [chain[next], chain[selected]]
    selected = next
    refresh()
    return
  }
  if (action === 'delete-step') {
    chain.splice(selected, 1)
    selected = Math.min(selected, chain.length - 1)
    refresh()
    return
  }
  if (action === 'option-mode') {
    chain[selected].options[button.dataset.key] = button.dataset.value
    refresh()
    return
  }
  if (action === 'save') {
    saveCurrent()
    return
  }
  if (action === 'save-as') {
    openName('save-as', `${activePreset()?.name || '处理链'} 副本`)
    return
  }
  if (action === 'manage') {
    openManage()
    return
  }
  if (action === 'close-modal') {
    closeModal()
    return
  }
  if (action === 'guard-discard') {
    modal.close()
    modalMode = null
    applyTransition()
    return
  }
  if (action === 'guard-save') {
    if (activePreset()) {
      saveCurrent()
      modal.close()
      modalMode = null
      applyTransition()
    } else openName('save')
    return
  }
  if (action === 'clear') {
    source.value = ''
    void preview()
    return
  }
  if (action === 'paste' || action === 'copy') {
    void clipboardAction(action)
    return
  }
  if (action === 'use-output') {
    source.value = output.value
    void preview()
    toast('已将结果放入原文，并按当前处理链重新预览')
    return
  }
  if (action === 'demo-chain' || action === 'demo-error' || action === 'reset') {
    requestTransition({ kind: action })
    return
  }
  if (action === 'theme') {
    const dark = document.documentElement.dataset.theme !== 'dark'
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    button.textContent = dark ? '浅色外观' : '深色外观'
    return
  }
  if (action === 'rename') {
    renameId = id
    for (const preset of favorites) if (preset.id === id) openName('rename', preset.name)
    return
  }
  if (action === 'delete-preset') {
    for (let index = 0; index < favorites.length; index += 1)
      if (favorites[index].id === id) {
        favorites.splice(index, 1)
        break
      }
    if (activeId === id) {
      activeId = null
      baseSnapshot = ''
    }
    renderChrome()
    openManage()
    return
  }
  if (action === 'preset-up' || action === 'preset-down') {
    for (let index = 0; index < favorites.length; index += 1)
      if (favorites[index].id === id) {
        const next = index + (action === 'preset-up' ? -1 : 1)
        ;[favorites[index], favorites[next]] = [favorites[next], favorites[index]]
        break
      }
    renderChrome()
    openManage()
    return
  }
  if (action === 'restore') {
    const existing = new Set()
    for (const preset of favorites) if (preset.origin) existing.add(preset.origin)
    for (const preset of defaults()) if (!existing.has(preset.origin)) favorites.push(preset)
    renderChrome()
    openManage()
    toast('缺少的默认项已补回，已有项保持原样')
  }
}

/**
 * 复制快捷键只作用于可用的完整结果，Escape 关闭工具菜单。
 * @param {KeyboardEvent} event 键盘事件。
 * @returns {void} 无返回值。
 */
function handleKeydown(event) {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !modal.open) {
    event.preventDefault()
    if (!document.querySelector('#copy').disabled) void clipboardAction('copy')
  }
  if (event.key === 'Escape') {
    document.querySelector('#tool-menu').hidden = true
    document.querySelector('[data-action="toggle-add"]').setAttribute('aria-expanded', 'false')
  }
}

/**
 * 取消对话框时同时取消未执行的页面切换。
 * @returns {void} 无返回值。
 */
function handleModalCancel() {
  pendingTransition = null
  modalMode = null
  renameId = null
}

/**
 * 页面离开时撤销预览任务和反馈计时器。
 * @returns {void} 无返回值。
 */
function cleanup() {
  generation += 1
  cancelWorker?.()
  clearTimeout(toastTimer)
}

// 仅初始化三项默认规则，不使用宿主 API 或浏览器持久化存储。
favorites = defaults()
activeId = favorites[0].id
chain = clone(favorites[0].steps)
baseSnapshot = JSON.stringify(chain)
let toolSelectHtml = ''
let toolMenuHtml = ''
for (const [key, tool] of Object.entries(tools)) {
  toolSelectHtml += `<option value="${key}">${tool.name}</option>`
  toolMenuHtml += `<button data-action="add-tool" data-tool="${key}">${tool.name}</button>`
}
document.querySelector('#tool-select').innerHTML = toolSelectHtml
document.querySelector('#tool-menu').innerHTML = toolMenuHtml
if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
  document.documentElement.dataset.theme = 'dark'
  document.querySelector('#theme').textContent = '浅色外观'
}
document.addEventListener('click', handleClick)
document.addEventListener('input', handleInput)
document.addEventListener('change', handleChange)
document.addEventListener('submit', handleSubmit)
document.addEventListener('keydown', handleKeydown)
modal.addEventListener('cancel', handleModalCancel)
window.addEventListener('pagehide', cleanup)
refresh()
