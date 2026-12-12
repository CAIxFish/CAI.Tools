import {
  buildSqlList,
  convertCase,
  decodeUnicode,
  encodeUnicode,
  organizeLines,
  joinText,
  replaceWithCount,
  applyLineAction
} from './transforms.mjs'

import {
  FLOW_TOOLS,
  QUICK_ACTIONS,
  DEVELOPMENT_ACTIONS,
  FLOW_FEATURE_PREFIX,
  cloneFlow as clone,
  flowIdentity as identity,
  createFlowStep as newStep,
  defaultFlows as defaults,
  duplicateFlowName
} from './flowModel.mjs'
import { createFlowStorage } from './flowStorage.mjs'
import {
  QUICK_ACTION_LIMIT,
  rankQuickActions,
  readQuickActions,
  updateQuickActions
} from './quickActions.mjs'
import {
  convertUrl,
  convertBase64,
  convertJsonString,
  convertUrlQuery,
  timestampToUtc
} from './codecs.mjs'
import { formatJsonDocument } from './jsonDocument.mjs'

import { findTools, suggestTools } from './discovery.mjs'

const toolSearch = document.querySelector('#tool-search')
const suggestions = document.querySelector('#suggestions')
const source = document.querySelector('#source')
const output = document.querySelector('#output')
const modal = document.querySelector('#modal')
const workspaceMenu = document.querySelector('#workspace-menu')
const toolMenu = document.querySelector('#tool-menu')
const toolChoices = document.querySelector('#tool-choices')
const quickActions = document.querySelector('#quick-actions')
const tools = FLOW_TOOLS
const storage = createFlowStorage(window.ztools)
const lastOptions = {}
const extractExamples = {
  ticket: { pattern: String.raw`\b[A-Z][A-Z0-9]*-\d+\b`, capture: false },
  email: { pattern: String.raw`[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}`, capture: false },
  order: { pattern: String.raw`\border_id=(\d+)\b`, capture: true }
}
let persistenceError = ''
let syncError = ''
let initialized = false
let sourceSnapshot = null
let sourceFromClipboard = false
let resultText = ''
let sourceError = ''
let draftName = ''
let generation = 0
let cancelWorker = null
let toastTimer = null
let favorites = []
let quickPreferences = { pinned: [], counts: {} }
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
  if (step.tool === 'json-format')
    return step.options.mode === 'compact' ? 'JSON 压缩' : 'JSON 格式化'
  if (['url', 'base64', 'json'].includes(step.tool))
    return `${tools[step.tool].name} · ${step.options.mode === 'encode' ? '编码' : '解码'}`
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
  // 单步临时转换只需要动作与选项；规则名称、步骤和保存状态按需出现。
  const multipleSteps = chain.length > 1
  const currentTool = chain[selected].tool
  document.querySelector('.chain-heading').hidden = !multipleSteps && !preset && !draftName
  document.querySelector('.step-rail').hidden = !multipleSteps
  document.querySelector('.step-actions').hidden = !multipleSteps
  document.querySelector('.options-panel').hidden =
    !multipleSteps &&
    Object.hasOwn(QUICK_ACTIONS, currentTool) &&
    !!quickActions.querySelector(`[data-tool="${currentTool}"]`)
  document.querySelector('#step-count').hidden = !multipleSteps
  document
    .querySelector('#quick-actions')
    .setAttribute('aria-label', multipleSteps ? '当前步骤动作' : '处理动作')
  for (const button of document.querySelectorAll('[data-action="select-tool"]'))
    button.setAttribute('aria-pressed', String(button.dataset.tool === currentTool))
  document.querySelector('#intermediate').hidden = !multipleSteps
  let html = ''
  for (const item of favorites)
    html += `<button class="favorite" data-action="preset" data-id="${item.id}" aria-pressed="${item.id === activeId}"><span class="mini-symbol" aria-hidden="true">${item.steps.length > 1 ? '↳' : item.origin === 'sql' ? 'IN' : item.origin === 'lines' ? '≡' : '‚'}</span>${escapeHtml(item.name)}${item.steps.length > 1 ? `<span class="muted">${item.steps.length}</span>` : ''}</button>`
  document.querySelector('#favorites').innerHTML = html
  document.querySelector('#favorites').hidden = !html
  document.querySelector('#chain-name').textContent =
    preset?.name || draftName || (multipleSteps ? '新处理流' : tools[chain[0].tool].name)
  const dirtyLabel = document.querySelector('#dirty-label')
  dirtyLabel.textContent = !preset && !isDirty() ? '临时使用' : isDirty() ? '未保存修改' : '已保存'
  dirtyLabel.className = isDirty() || !preset ? 'dirty-label' : 'saved-label'
  document.querySelector('#step-count').textContent = `${chain.length} 个步骤`
  document.querySelector('#save').textContent = preset ? '保存修改' : '存为常用'
  document.querySelector('#save').hidden = !!preset && !isDirty()
  document.querySelector('#save').disabled = !!persistenceError || (!!preset && !isDirty())
  document.querySelector('#save-as').hidden = !preset
  document.querySelector('#save-as').disabled = !!persistenceError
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
  document.querySelector('#current-tool').textContent = tools[step.tool].name
  document.querySelector('#current-tool').dataset.tool = step.tool
  document.querySelector('#tool-hint').textContent = tools[step.tool].hint ?? ''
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
      `<details class="advanced"><summary>高级设置</summary><div class="advanced-fields">${checkbox('regex', '正则表达式', options)}${checkbox('all', '替换全部', options)}${checkbox('ignoreCase', '忽略大小写', options)}${checkbox('multiline', '多行锚点', options)}${checkbox('interpretNewlines', '解释换行符（\\n、\\r）', options)}</div></details>`
  if (step.tool === 'extract')
    html =
      textField('pattern', '正则表达式', options) +
      checkbox('capture', '只输出第一个捕获组', options) +
      selectField(
        'extract-example',
        '填入示例',
        { '': '选择示例…', ticket: '工单号', email: '邮箱', order: 'order_id 的值' },
        {}
      )
  if (['url', 'base64', 'json'].includes(step.tool))
    html =
      segments(
        'mode',
        step.tool === 'json'
          ? { decode: 'JSON 反转义', encode: 'JSON 转义' }
          : { decode: '解码 → 文本', encode: '文本 → 编码' },
        options
      ) + (step.tool === 'url' ? checkbox('plusAsSpace', '解码时将 + 作为空格', options) : '')
  if (step.tool === 'json-format')
    html = segments('mode', { format: '格式化', compact: '压缩' }, options)
  if (step.tool === 'timestamp-utc')
    html = segments('unit', { auto: '自动', seconds: '秒', milliseconds: '毫秒' }, options)
  document.querySelector('#options').innerHTML = html
}

/**
 * 刷新工作配置，并从原文重新执行。
 * @param {boolean} optionsChanged 是否需要重建选项面板。
 * @returns {void} 无返回值。
 */
function refresh(optionsChanged = true) {
  for (const step of chain) lastOptions[step.tool] = clone(step.options)
  renderChrome()
  if (optionsChanged) renderOptions()
  void preview()
}

/**
 * 执行可终止的正则操作，避免处理界面被表达式阻塞。
 * @param {string} tool 正则工具标识。
 * @param {string} text 当前步骤输入。
 * @param {object} options 当前步骤配置。
 * @returns {Promise<{output: string, count?: number}>} 正则处理结果。
 */
function runRegex(tool, text, options) {
  // 将正则工作隔离到可终止线程，并为每一步单独计时。
  return new Promise(executeRegex)
  /**
   * 建立一次隔离工作线程及超时清理。
   * @param {Function} resolve 成功回调。
   * @param {Function} reject 失败回调。
   * @returns {void} 无返回值。
   */
  function executeRegex(resolve, reject) {
    const worker = new Worker(new URL('./replace-worker.mjs', import.meta.url), { type: 'module' })
    const timer = setTimeout(timeout, 1000)
    cancelWorker = cancel
    worker.onmessage = receive
    worker.onerror = workerFailed
    worker.postMessage({ tool, text, options })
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
      else resolve(event.data.result)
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
  // 只传递文本结果；统计与警告由预览层单独发布。
  const options = step.options
  if (Object.hasOwn(QUICK_ACTIONS, step.tool)) {
    const output = applyLineAction(text, step.tool)
    if (step.tool !== 'unique-lines') return { output }
    const removed = text.split(/\r\n|[\r\n]/).length - output.split('\n').length
    return { output, detail: `去重 ${removed} 行` }
  }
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
  if (step.tool === 'url') return { output: convertUrl(text, options) }
  if (step.tool === 'base64') return { output: convertBase64(text, options) }
  if (step.tool === 'json') return { output: convertJsonString(text, options) }
  if (step.tool === 'json-format') return { output: formatJsonDocument(text, options) }
  if (step.tool === 'url-query') return { output: convertUrlQuery(text) }
  if (step.tool === 'timestamp-utc') return { output: timestampToUtc(text, options) }
  if (step.tool === 'extract') {
    if (!options.pattern) return { output: '', detail: '请填写正则表达式' }
    const result = await runRegex('extract', text, options)
    return {
      output: result.output,
      detail: result.count ? `提取 ${result.count} 条` : '提取 0 条 · 未找到匹配'
    }
  }
  if (!options.search) return { output: text }
  const result = options.regex
    ? await runRegex('replace', text, options)
    : replaceWithCount(text, options)
  return { output: result.output, detail: `替换 ${result.count} 次` }
}

/**
 * 设置编辑区和原文来源，保留会被 textarea 规范化的换行。
 * @param {string} text 当前原文。
 * @param {{fromClipboard?: boolean, sourceError?: string}} origin 原文来源和读取错误。
 * @returns {void} 无返回值。
 */
function setSource(text, origin = {}) {
  const { fromClipboard = false, sourceError: error = '' } = origin
  sourceSnapshot = text
  sourceFromClipboard = fromClipboard
  sourceError = error
  source.value = text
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
  let text = sourceSnapshot ?? source.value
  // 推荐仅作用于单步，避免意外替换处理流的某一步。
  const choices =
    snapshot.length === 1 && !sourceError
      ? suggestTools(text, snapshot[0], quickPreferences.counts)
      : []
  suggestions.hidden = !choices.length
  for (const [index, button] of suggestions.querySelectorAll('button').entries()) {
    const choice = choices[index]
    button.hidden = !choice
    button.dataset.tool = choice?.tool ?? ''
    button.dataset.mode = choice?.mode ?? ''
    button.textContent = choice?.label ?? ''
  }
  const inputLength = Array.from(text).length
  document.querySelector('#run-summary').textContent = ''
  const nextStages = []
  const warnings = []
  const extractions = []
  let summary = ''
  failedIndex = -1
  resultText = ''
  output.value = ''
  document.querySelector('#copy').disabled = true
  document.querySelector('#use-output').disabled = true
  document.querySelector('#result-state').textContent = '处理中'
  document.querySelector('#result-state').className = 'result-state'
  document.querySelector('#source-note').textContent = sourceFromClipboard ? '来自剪贴板' : ''
  document.querySelector('#source-count').textContent =
    `${inputLength} 字符 · ${text ? text.split(/\r\n|[\r\n]/).length : 0} 行`
  document.querySelector('#output-count').textContent = '正在从原文重新处理…'
  document.querySelector('#status').dataset.kind = ''
  document.querySelector('#status').textContent = '正在从原文执行处理流…'
  // 剪贴板没有可用原文时停止执行，旧结果和中间值也必须撤回。
  if (sourceError) {
    stages = []
    document.querySelector('#result-state').textContent = '原文不可用'
    document.querySelector('#result-state').className = 'result-state error'
    document.querySelector('#output-count').textContent = ''
    document.querySelector('#run-summary').textContent = ''
    document.querySelector('#status').textContent = sourceError
    document.querySelector('#status').dataset.kind = 'error'
    renderChrome()
    renderIntermediate()
    return
  }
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
      if (snapshot.length === 1 && snapshot[index].tool !== 'extract') summary = result.detail || ''
      if (result.warning) warnings.push(`第 ${index + 1} 步：${result.warning}`)
      if (snapshot[index].tool === 'extract')
        extractions.push(
          snapshot.length === 1 ? result.detail : `第 ${index + 1} 步：${result.detail}`
        )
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
  // textarea 会把 CRLF 规范化成 LF；复制使用这轮实际计算的文本。
  resultText = text
  output.value = text
  document.querySelector('#copy').disabled = !text
  document.querySelector('#use-output').disabled = !text
  document.querySelector('#result-state').textContent = text ? '' : '结果为空'
  const length = Array.from(text).length
  const delta = length - inputLength
  document.querySelector('#output-count').textContent =
    `${length} 字符 · ${text ? text.split(/\r\n|[\r\n]/).length : 0} 行` +
    (delta ? `（${delta > 0 ? '+' : ''}${delta} 字符）` : '')
  // 多步详情留在各步结果中，单步直接显示操作统计。
  document.querySelector('#run-summary').textContent =
    snapshot.length > 1 ? `${snapshot.length} / ${snapshot.length} 步完成` : summary
  document.querySelector('#status').textContent = [...extractions, ...warnings].join('；')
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
  // 切换请求不提前改原文，取消时仍保留完整的当前草稿。
  pendingTransition = transition
  const temporarySwitch = transition.local && !activePreset() && !draftName && chain.length === 1
  if (isDirty() && !temporarySwitch) {
    openGuard()
    return
  }
  applyTransition()
}

/**
 * 应用已确认的切换，同时更新原文，取消切换不会提前修改草稿。
 * @returns {void} 无返回值。
 */
function applyTransition() {
  const target = pendingTransition
  pendingTransition = null
  if (!target) return
  if (target.kind === 'preset' || target.kind === 'duplicate') {
    let preset
    for (const item of favorites) if (item.id === target.id) preset = item
    if (!preset) {
      reportNotice('处理流已删除或不可用，请重新选择常用项')
      return
    }
    chain = clone(preset.steps)
    if (target.kind === 'duplicate') {
      // 副本拥有独立身份，保存之前不出现在常用栏或指令中。
      activeId = null
      draftName = duplicateFlowName(preset.name, favorites)
      for (const step of chain) step.id = identity('step')
      baseSnapshot = ''
    } else {
      activeId = preset.id
      draftName = ''
      baseSnapshot = JSON.stringify(chain)
    }
  } else if (target.kind === 'static') {
    const step = newStep(target.tool)
    if (lastOptions[target.tool]) step.options = clone(lastOptions[target.tool])
    if (target.direction) step.options.mode = target.direction
    if (target.recommended && target.tool === 'timestamp-utc') step.options.unit = 'auto'
    chain = [step]
    activeId = null
    draftName = ''
    baseSnapshot = JSON.stringify(chain)
    if (target.trackUsage) recordQuickAction(target.tool)
  }
  // 进入参数只在切换获确认后发布，取消时原文保持原样。
  if (typeof target.text === 'string') setSource(target.text, target)
  selected = 0
  setToolPicker()
  workspaceMenu.open = false
  if (modal.open) modal.close()
  modalMode = null
  refresh()
  source.focus()
}

/**
 * 打开统一工作台对话框。
 * @param {string} title 标题。
 * @param {string} body 主体模板。
 * @param {string} actions 操作模板。
 * @returns {void} 无返回值。
 */
function showModal(title, body, actions) {
  document.querySelector('#modal-body').innerHTML =
    `<div class="modal-heading"><h2 id="modal-title">${title}</h2><button class="close-button" data-action="close-modal" aria-label="关闭">×</button></div><div class="modal-content">${body}<p id="modal-notice" class="modal-error" role="alert" hidden></p>${actions ? `<div class="modal-actions">${actions}</div>` : ''}</div>`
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
 * 取消场景切换并恢复当前处理流，覆盖缓存退出后重入的暂停状态。
 * @returns {void} 无返回值。
 */
function closeModal() {
  const resume = pendingTransition !== null
  modal.close()
  modalMode = null
  pendingTransition = null
  renameId = null
  // 取消意味着继续原工作配置，不能让退出时已撤销的任务永久停在“处理中”。
  if (resume) void preview()
}

/**
 * 保存当前关联流；新草稿先要求命名，失败保留全部可编辑规则。
 * @returns {boolean} 是否已完成保存。
 */
function saveCurrent() {
  const preset = activePreset()
  if (!preset) {
    openName('save', draftName)
    return false
  }
  const next = clone(favorites)
  for (const item of next) if (item.id === preset.id) item.steps = clone(chain)
  if (!persistFavorites(next)) return false
  baseSnapshot = JSON.stringify(chain)
  renderChrome()
  toast('处理流已保存')
  return true
}

/**
 * 展示已保存规则的管理及明确区分的复制操作。
 * @returns {void} 无返回值。
 */
function openManage() {
  modalMode = 'manage'
  let html =
    '<p class="modal-description">在主搜索执行下方指令，直接预览当前剪贴板文本。原文及结果不会保存。</p><div class="manage-list">'
  for (let index = 0; index < favorites.length; index += 1) {
    const preset = favorites[index]
    const id = escapeHtml(preset.id)
    html += `<div class="manage-row"><span class="muted">${index + 1}</span><div class="manage-info"><strong>${escapeHtml(preset.name)}</strong><small>${preset.steps.length} 个步骤 · ${escapeHtml(stepName(preset.steps[0]))}</small><small class="flow-command">字符串流 ${escapeHtml(preset.name)}</small></div><div class="manage-controls"><button class="text-button" data-action="copy-command" data-id="${id}">复制指令</button><button class="text-button" data-action="duplicate-flow" data-id="${id}">复制并编辑</button><button class="icon-button" data-action="preset-up" data-id="${id}" ${index === 0 || persistenceError ? 'disabled' : ''} aria-label="上移 ${escapeHtml(preset.name)}">↑</button><button class="icon-button" data-action="preset-down" data-id="${id}" ${index === favorites.length - 1 || persistenceError ? 'disabled' : ''} aria-label="下移 ${escapeHtml(preset.name)}">↓</button><button class="text-button" data-action="rename" data-id="${id}" ${persistenceError ? 'disabled' : ''}>改名</button><button class="text-button" data-action="delete-preset" data-id="${id}" ${persistenceError ? 'disabled' : ''}>删除</button></div></div>`
  }
  if (!favorites.length) html += '<p class="empty-state">常用栏为空，配置步骤后可主动保存。</p>'
  html += '</div>'
  showModal(
    '管理常用',
    html,
    `<button class="text-button" data-action="restore" ${persistenceError ? 'disabled' : ''}>补回默认项</button><button class="primary-button" data-action="close-modal">完成</button>`
  )
}

/**
 * 读取宿主剪贴板纯文本。
 * @returns {string} 当前剪贴板文本。
 * @throws {Error} 剪贴板服务未就绪或读取失败。
 */
function readClipboardText() {
  if (!window.stringTools?.readClipboard) throw new Error('剪贴板服务未就绪')
  return window.stringTools.readClipboard()
}

/**
 * 取得显式处理指令的原文快照，并把无文本或读取失败作为可恢复状态。
 * @returns {{text: string, fromClipboard?: boolean, sourceError?: string}} 本次原文或读取提示。
 */
function snapshotClipboardInput() {
  // 在未保存规则确认前读取，避免等待期间剪贴板变化影响本次输入。
  try {
    const text = readClipboardText()
    if (text) return { text, fromClipboard: true }
    return { text: '', sourceError: '剪贴板没有可用文本，请复制文本后重试，或直接输入原文。' }
  } catch (cause) {
    return { text: '', sourceError: `读取剪贴板失败：${cause.message}。请重试或直接输入原文。` }
  }
}

/**
 * 使用宿主剪贴板读写，手动读取失败时保留当前原文。
 * @param {string} action paste 或 copy。
 * @returns {Promise<void>} 操作完成的 Promise。
 */
async function clipboardAction(action) {
  try {
    if (action === 'paste') {
      setSource(readClipboardText(), { fromClipboard: true })
      void preview()
    } else {
      if (document.querySelector('#copy').disabled) return
      if (!window.ztools?.copyText(resultText)) throw new Error('剪贴板暂不可用')
      toast('已复制最终结果')
    }
  } catch (error) {
    reportNotice(`剪贴板操作失败：${error.message}`)
  }
}

/**
 * 处理配置字段输入；文本输入不重建字段，避免光标跳动。
 * @param {Event} event 输入事件。
 * @returns {void} 无返回值。
 */
function handleInput(event) {
  const target = event.target
  if (target === toolSearch) {
    renderChoices()
    return
  }
  if (target === source) {
    // 用户开始编辑后，以编辑器中的内容作为原文。
    sourceSnapshot = null
    sourceFromClipboard = false
    sourceError = ''
    void preview()
    return
  }
  if (!target.matches('#options input[type="text"]')) return
  chain[selected].options[target.dataset.option] = target.value
  refresh(false)
}

/**
 * 处理离散配置的变更。
 * @param {Event} event 字段变化事件。
 * @returns {void} 无返回值。
 */
function handleChange(event) {
  const target = event.target
  if (target.dataset.option === 'extract-example') {
    const example = extractExamples[target.value]
    if (!example) return
    // 只应用示例的规则，保留用户当前原文并聚焦到可继续编辑的表达式。
    Object.assign(chain[selected].options, example)
    refresh()
    document.querySelector('[data-option="pattern"]').focus()
    return
  }
  if (!target.matches('#options select, #options input[type="checkbox"]')) return
  chain[selected].options[target.dataset.option] =
    target.type === 'checkbox' ? target.checked : target.value
  // 只有自定义分隔符的显隐需要重建面板，其余保持高级选项展开状态。
  refresh(target.dataset.option === 'input')
}

/**
 * 校验命名并原子保存新流或改名，失败不发布虚假的已保存状态。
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
      : '已有同名常用项，请换一个名称。'
    return
  }
  const next = clone(favorites)
  if (modalMode === 'rename') {
    for (const preset of next) if (preset.id === renameId) preset.name = name
    if (!persistFavorites(next)) return
    renameId = null
    renderChrome()
    openManage()
    return
  }
  // 新流及每一步都使用独立身份，另存不会关联来源默认项。
  const steps = clone(chain)
  for (const step of steps) step.id = identity('step')
  const preset = { id: identity('flow'), name, steps }
  next.push(preset)
  if (!persistFavorites(next)) return
  activeId = preset.id
  draftName = ''
  chain = clone(steps)
  baseSnapshot = JSON.stringify(chain)
  modal.close()
  modalMode = null
  renderChrome()
  toast('已保存到常用')
  if (pendingTransition) applyTransition()
}

/**
 * 生成可直接点选的工具按钮，快捷区和完整列表共用同一工具目录。
 * @param {object} catalog 要显示的工具。
 * @param {string} action 选择工具或追加步骤的操作。
 * @returns {string} 工具按钮模板。
 */
function toolButtons(catalog, action) {
  let html = ''
  for (const [key, tool] of Object.entries(catalog))
    html += `<button type="button" class="action-choice" data-action="${action}" data-tool="${key}">${escapeHtml(tool.name)}</button>`
  return html
}

/**
 * 按已保存的顺序发布顶部快捷动作，重排时保留按钮焦点。
 * @returns {void} 无返回值。
 */
function renderQuickActions() {
  const ids = rankQuickActions(quickPreferences)
  const shown = [...quickActions.children].map((button) => button.dataset.tool)
  if (ids.join() !== shown.join()) {
    // 仅在顺序变化时重建，避免重复点击或录入原文时丢失焦点。
    const focused =
      quickActions.contains(document.activeElement) && document.activeElement.dataset.tool
    quickActions.innerHTML = toolButtons(
      Object.fromEntries(ids.map((tool) => [tool, tools[tool]])),
      'select-tool'
    )
    if (focused) quickActions.querySelector(`[data-tool="${focused}"]`)?.focus()
  }
  for (const button of quickActions.children) {
    const tool = button.dataset.tool
    button.setAttribute('aria-pressed', String(tool === chain[selected].tool))
    button.title = quickPreferences.pinned.includes(tool) ? '已固定' : ''
  }
}

/**
 * 记录一次主动使用，只在存储确认后更新排序。
 * @param {string} tool 用户选中的动作标识。
 * @returns {void} 无返回值。
 */
function recordQuickAction(tool) {
  try {
    quickPreferences = updateQuickActions(window.ztools.db, tool, 'use')
    renderQuickActions()
  } catch (error) {
    // 统计失败不能阻止文本转换。
    toast(`未保存快捷动作使用次数：${error.message}`)
  }
}

/**
 * 显示快捷动作固定入口和剩余名额。
 * @returns {void} 无返回值。
 */
function openQuickActionManager() {
  let notice = ''
  try {
    quickPreferences = readQuickActions(window.ztools.db).preferences
    renderQuickActions()
    renderChrome()
  } catch (error) {
    notice = `读取快捷动作失败：${error.message}`
  }
  let rows = ''
  for (const [tool, item] of Object.entries(tools)) {
    rows += `<div class="manage-row"><div class="manage-info"><strong>${escapeHtml(item.name)}</strong><small>使用 ${quickPreferences.counts[tool] ?? 0} 次</small></div><button class="outline-button" type="button" data-action="toggle-pin" data-tool="${tool}"></button></div>`
  }
  showModal(
    '管理快捷动作',
    `<p id="quick-pin-count" class="modal-description" role="status"></p><div class="manage-list">${rows}</div>`,
    '<button class="primary-button" data-action="close-modal">完成</button>'
  )
  renderQuickActionPins()
  if (notice) reportNotice(notice)
}

/**
 * 原位更新管理对话框的固定按钮和名额提示，保留滚动位置与焦点。
 * @returns {void} 无返回值。
 */
function renderQuickActionPins() {
  const { pinned } = quickPreferences
  const full = pinned.length === QUICK_ACTION_LIMIT
  document.querySelector('#quick-pin-count').textContent = full
    ? '已固定 4 个。要固定其他动作，请先取消一个。'
    : `已固定 ${pinned.length} / ${QUICK_ACTION_LIMIT} 个，其余名额按使用次数排列。`
  for (const button of modal.querySelectorAll('[data-action="toggle-pin"]')) {
    const tool = button.dataset.tool
    const isPinned = pinned.includes(tool)
    button.textContent = isPinned ? '取消固定' : '固定'
    button.setAttribute('aria-label', `${button.textContent}${tools[tool].name}`)
    button.disabled = full && !isPinned
  }
}

/**
 * 按用户选择固定或取消固定一个动作，并回显已保存状态。
 * @param {string} tool 用户选择的动作。
 * @returns {void} 无返回值。
 */
function toggleQuickActionPin(tool) {
  const change = quickPreferences.pinned.includes(tool) ? 'unpin' : 'pin'
  try {
    quickPreferences = updateQuickActions(window.ztools.db, tool, change)
    renderQuickActions()
    renderChrome()
    renderQuickActionPins()
    reportNotice('')
  } catch (error) {
    reportNotice(`修改快捷动作失败：${error.message}`)
  }
}

/**
 * 按搜索词刷新目录，保持输入焦点和追加模式。
 * @returns {void} 无返回值。
 */
function renderChoices() {
  const adding = toolMenu.dataset.mode === 'add'
  let html = ''
  for (const [group, catalog] of findTools(toolSearch.value)) {
    html += `<section><h3>${group}</h3><div class="action-choices">${toolButtons(catalog, adding ? 'add-tool' : 'select-tool')}</div></section>`
  }
  toolChoices.innerHTML = html || '<p role="status">没有匹配的动作，请换个关键词</p>'
  // 追加时没有选中项，允许重复添加同一工具。
  if (!adding) {
    for (const button of toolChoices.querySelectorAll('button'))
      button.setAttribute('aria-pressed', String(button.dataset.tool === chain[selected].tool))
  }
  toolChoices.scrollTop = 0
}

/**
 * 展开工具列表，只有点选动作时才切换或追加步骤。
 * @param {string} mode select、add，空值时收起列表。
 * @returns {void} 无返回值。
 */
function setToolPicker(mode = '') {
  const pickerTrigger = document.querySelector(
    toolMenu.dataset.mode === 'add' ? '[data-action="toggle-add"]' : '[data-action="toggle-tools"]'
  )
  toolMenu.hidden = !mode
  toolMenu.dataset.mode = mode
  document
    .querySelector('[data-action="toggle-tools"]')
    .setAttribute('aria-expanded', String(mode === 'select'))
  document
    .querySelector('[data-action="toggle-add"]')
    .setAttribute('aria-expanded', String(mode === 'add'))
  if (!mode) {
    if (toolMenu.contains(document.activeElement)) pickerTrigger.focus()
    return
  }

  // 选择和追加共用入口，避免列表常驻占用编辑区。
  document.querySelector('#tool-menu-title').textContent = mode === 'add' ? '下一步' : '全部动作'
  toolSearch.value = ''
  renderChoices()
  toolSearch.focus()
}

/**
 * 路由工作台操作；规则显式保存成功后才发布到常用栏。
 * @param {MouseEvent} event 点击事件。
 * @returns {void} 无返回值。
 */
function handleClick(event) {
  // 点击目录之外时收起，两个开关各自处理展开状态。
  if (
    !toolMenu.hidden &&
    !toolMenu.contains(event.target) &&
    !event.target.closest('[aria-controls="tool-menu"]')
  )
    setToolPicker()
  if (workspaceMenu.open && !workspaceMenu.contains(event.target)) workspaceMenu.open = false
  const button = event.target.closest('button[data-action]')
  if (!button || button.disabled) return
  const action = button.dataset.action
  const id = button.dataset.id
  if (workspaceMenu.contains(button)) workspaceMenu.open = false
  if (action === 'preset') {
    requestTransition({ kind: 'preset', id })
    return
  }
  if (action === 'select-step') {
    selected = Number(button.dataset.index)
    setToolPicker()
    renderChrome()
    renderOptions()
    return
  }
  if (action === 'toggle-add' || action === 'toggle-tools') {
    const mode = action === 'toggle-add' ? 'add' : 'select'
    setToolPicker(toolMenu.dataset.mode === mode ? '' : mode)
    return
  }
  if (action === 'close-tools') {
    setToolPicker()
    return
  }
  if (action === 'recommend') {
    // 沿用草稿保护，明确应用按钮承诺的方向，不沿用上次相反的模式。
    if (chain.length !== 1 || button.hidden) return
    requestTransition({
      kind: 'static',
      tool: button.dataset.tool,
      local: true,
      trackUsage: true,
      recommended: true,
      direction: button.dataset.mode
    })
    return
  }
  if (action === 'select-tool') {
    const tool = button.dataset.tool
    if (toolMenu.contains(button)) {
      setToolPicker()
    }
    if (tool === chain[selected].tool) {
      recordQuickAction(tool)
      renderChrome()
      return
    }
    // 单步切到临时工具，多步只替换选中的步骤。
    if (chain.length === 1)
      requestTransition({
        kind: 'static',
        tool,
        local: true,
        trackUsage: true
      })
    else {
      chain[selected] = newStep(tool)
      recordQuickAction(tool)
      refresh()
    }
    return
  }
  if (action === 'add-tool') {
    chain.push(newStep(button.dataset.tool))
    selected = chain.length - 1
    recordQuickAction(button.dataset.tool)
    setToolPicker()
    refresh()
    source.focus()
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
    openName('save-as', duplicateFlowName(activePreset()?.name || '处理链', favorites))
    return
  }
  if (action === 'manage') {
    openManage()
    return
  }
  if (action === 'manage-quick-actions') {
    openQuickActionManager()
    return
  }
  if (action === 'toggle-pin') {
    toggleQuickActionPin(button.dataset.tool)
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
      if (!saveCurrent()) return
      modal.close()
      modalMode = null
      applyTransition()
    } else openName('save', draftName)
    return
  }
  if (action === 'clear') {
    setSource('')
    void preview()
    return
  }
  if (action === 'paste' || action === 'copy') {
    void clipboardAction(action)
    return
  }
  if (action === 'use-output') {
    setSource(resultText)
    void preview()
    toast('已将结果放入原文，并按当前处理链重新预览')
    return
  }
  if (action === 'retry-sync') {
    retryFeatureSync()
    return
  }
  if (action === 'duplicate-flow') {
    requestTransition({ kind: 'duplicate', id })
    return
  }
  if (action === 'copy-command') {
    for (const preset of favorites)
      if (preset.id === id) {
        try {
          if (!window.ztools?.copyText(`字符串流 ${preset.name}`)) throw new Error('剪贴板暂不可用')
          toast('已复制搜索指令')
        } catch (error) {
          reportNotice(`复制指令失败：${error.message}`)
        }
      }
    return
  }
  if (action === 'rename') {
    renameId = id
    for (const preset of favorites) if (preset.id === id) openName('rename', preset.name)
    return
  }
  if (action === 'delete-preset') {
    const next = []
    for (const preset of favorites) if (preset.id !== id) next.push(clone(preset))
    if (!persistFavorites(next)) return
    if (activeId === id) {
      activeId = null
      baseSnapshot = ''
      draftName = ''
    }
    renderChrome()
    openManage()
    return
  }
  if (action === 'preset-up' || action === 'preset-down') {
    const nextFavorites = clone(favorites)
    for (let index = 0; index < nextFavorites.length; index += 1)
      if (nextFavorites[index].id === id) {
        const next = index + (action === 'preset-up' ? -1 : 1)
        if (next < 0 || next >= nextFavorites.length) return
        ;[nextFavorites[index], nextFavorites[next]] = [nextFavorites[next], nextFavorites[index]]
        break
      }
    if (!persistFavorites(nextFavorites)) return
    renderChrome()
    openManage()
    return
  }
  if (action === 'restore') {
    const next = clone(favorites)
    const existing = new Set()
    for (const preset of next) if (preset.origin) existing.add(preset.origin)
    for (const preset of defaults())
      if (!existing.has(preset.origin)) {
        // 名称碰撞只调整新补回项，不覆盖用户的同名规则。
        let collision = false
        for (const item of next) if (item.name === preset.name) collision = true
        if (collision) preset.name = duplicateFlowName(preset.name, next)
        next.push(preset)
      }
    if (!persistFavorites(next)) return
    renderChrome()
    openManage()
    toast('缺少的默认项已补回')
  }
}

/**
 * 复制快捷键只作用于可用的完整结果，Escape 关闭工具菜单。
 * @param {KeyboardEvent} event 键盘事件。
 * @returns {void} 无返回值。
 */
function handleKeydown(event) {
  // 中文输入法确认候选词时不触发动作。
  if (event.isComposing) return
  if (event.target === toolSearch && event.key === 'Enter' && !event.ctrlKey && !event.metaKey) {
    event.preventDefault()
    toolChoices.querySelector('button')?.click()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !modal.open) {
    event.preventDefault()
    if (!document.querySelector('#copy').disabled) void clipboardAction('copy')
  }
  if (event.key === 'Escape') {
    if (workspaceMenu.open) {
      workspaceMenu.open = false
      workspaceMenu.querySelector('summary').focus()
    } else if (!toolMenu.hidden) {
      setToolPicker()
    }
  }
}

/**
 * 取消对话框时同时取消未执行的页面切换。
 * @returns {void} 无返回值。
 */
function handleModalCancel() {
  closeModal()
}

/**
 * 暂停缓存页面的预览与反馈，不移除重入后仍需要的主题监听。
 * @returns {void} 无返回值。
 */
function suspendPreview() {
  generation += 1
  cancelWorker?.()
  clearTimeout(toastTimer)
  hideToast()
}

/**
 * 页面永久销毁时取消任务并释放外部监听。
 * @returns {void} 无返回值。
 */
function cleanup() {
  suspendPreview()
  themeQuery.removeEventListener('change', updateTheme)
}

/**
 * 显示不会被预览状态覆盖的重要操作反馈。
 * @param {string} message 反馈文字。
 * @returns {void} 无返回值。
 */
function reportNotice(message) {
  document.querySelector('#operation-notice').textContent = message
  document.querySelector('#operation-notice').hidden = !message
  const modalNotice = document.querySelector('#modal-notice')
  if (modalNotice) {
    modalNotice.textContent = message
    modalNotice.hidden = !message
  }
}

/**
 * 刷新配置错误与指令同步的独立状态。
 * @returns {void} 无返回值。
 */
function renderPersistenceStatus() {
  const element = document.querySelector('#persistence-status')
  element.hidden = !persistenceError && !syncError
  document.querySelector('#persistence-message').textContent = persistenceError
    ? `常用流不可保存：${persistenceError}。原记录已保留，可继续使用临时工具。`
    : syncError
      ? `规则已保存，搜索指令待同步：${syncError}`
      : ''
  document.querySelector('#retry-sync').hidden = !!persistenceError || !syncError
}

/**
 * 重试指令投影，不重复写入已确认的规则。
 * @returns {void} 无返回值。
 */
function retryFeatureSync() {
  if (persistenceError) return
  try {
    storage.syncFeatures(favorites)
    syncError = ''
  } catch (error) {
    syncError = error.message
  }
  renderPersistenceStatus()
}

/**
 * 先保存候选规则，成功才替换已保存集合；指令失败单独显示待同步。
 * @param {object[]} next 待保存的完整规则副本。
 * @returns {boolean} 数据库是否确认保存。
 */
function persistFavorites(next) {
  if (persistenceError) {
    reportNotice(`无法保存：${persistenceError}`)
    return false
  }
  try {
    storage.write(next)
  } catch (error) {
    reportNotice(`保存失败：${error.message}。当前编辑已保留，请主动重试。`)
    const nameError = document.querySelector('#name-error')
    if (nameError) nameError.textContent = `保存失败：${error.message}`
    return false
  }
  // 写入和搜索投影是两个独立结果，投影失败不回滚已保存规则。
  favorites = clone(next)
  reportNotice('')
  retryFeatureSync()
  return true
}

/**
 * 解析宿主入口，将本次原文和规则一起交给未保存保护。
 * @param {{code?: string, type?: string, payload?: unknown}} action 宿主进入动作。
 * @returns {void} 无返回值。
 */
function handlePluginEnter(action = {}) {
  retryFeatureSync()
  const firstEntry = !initialized
  initialized = true
  const code = action.code || ''
  if (code.startsWith(FLOW_FEATURE_PREFIX)) {
    const id = code.slice(FLOW_FEATURE_PREFIX.length)
    let available = false
    for (const preset of favorites) if (preset.id === id) available = true
    if (!available) {
      reportNotice('处理流已删除或不可用，请重新选择常用项')
      return
    }
    requestTransition({ kind: 'preset', id, ...snapshotClipboardInput() })
    return
  }
  if (code === 'json-format' || code === 'json-compact') {
    requestTransition({
      kind: 'static',
      tool: 'json-format',
      trackUsage: true,
      direction: code === 'json-compact' ? 'compact' : 'format',
      ...snapshotClipboardInput()
    })
    return
  }
  const directAction =
    Object.hasOwn(QUICK_ACTIONS, code) || Object.hasOwn(DEVELOPMENT_ACTIONS, code)
  if (directAction && !['over', 'regex'].includes(action.type)) {
    requestTransition({ kind: 'static', tool: code, trackUsage: true, ...snapshotClipboardInput() })
    return
  }
  let text
  let fromClipboard = false
  const context = ['over', 'regex'].includes(action.type) && typeof action.payload === 'string'
  if (context) text = action.payload
  else if (firstEntry) {
    try {
      text = readClipboardText()
      fromClipboard = Boolean(text)
    } catch (error) {
      reportNotice(`读取剪贴板失败：${error.message}`)
    }
  }
  const tool =
    code === 'workspace' ? 'comma-to-lines' : code.endsWith('-encode') ? code.slice(0, -7) : code
  if (Object.hasOwn(tools, tool)) {
    const direction = ['unicode', 'url', 'base64', 'json'].includes(tool)
      ? code.endsWith('-encode')
        ? 'encode'
        : 'decode'
      : undefined
    requestTransition({
      kind: 'static',
      tool,
      direction,
      text,
      fromClipboard,
      trackUsage: code !== 'workspace'
    })
  } else if (!code) {
    if (typeof text === 'string') setSource(text, { fromClipboard })
    void preview()
  } else if (code) reportNotice('此字符串工具入口不可用，请重新选择')
}

/**
 * 跟随系统明暗设置，不维护独立外观状态。
 * @param {MediaQueryList|MediaQueryListEvent} event 系统颜色偏好。
 * @returns {void} 无返回值。
 */
function updateTheme(event) {
  document.documentElement.dataset.theme = event.matches ? 'dark' : 'light'
}

// 完成默认界面与存储读取，再注册可能立即回放的宿主回调。
try {
  favorites = storage.read()
} catch (error) {
  persistenceError = error.message
  favorites = error.usableFavorites || []
}
chain = [newStep('comma-to-lines')]
baseSnapshot = JSON.stringify(chain)
try {
  quickPreferences = readQuickActions(window.ztools.db).preferences
} catch (error) {
  reportNotice(`读取快捷动作失败：${error.message}`)
}
renderQuickActions()
const themeQuery = window.matchMedia('(prefers-color-scheme: dark)')
updateTheme(themeQuery)
themeQuery.addEventListener('change', updateTheme)
document.addEventListener('click', handleClick)
document.addEventListener('input', handleInput)
document.addEventListener('change', handleChange)
document.addEventListener('submit', handleSubmit)
document.addEventListener('keydown', handleKeydown)
modal.addEventListener('cancel', handleModalCancel)
window.addEventListener('pagehide', cleanup)
renderPersistenceStatus()
refresh()
// 普通退出只缓存页面，不触发 pagehide；必须订阅宿主退出通知取消在途预览。
window.ztools?.onPluginOut(suspendPreview)
window.ztools?.onPluginEnter(handlePluginEnter)
