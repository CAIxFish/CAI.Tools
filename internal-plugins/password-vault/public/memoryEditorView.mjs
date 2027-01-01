import {
  bracketMatching,
  closeSearchPanel,
  Compartment,
  crosshairCursor,
  css,
  defaultKeymap,
  drawSelection,
  dropCursor,
  EditorSelection,
  EditorState,
  EditorView,
  foldGutter,
  foldKeymap,
  getSearchQuery,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSelectionMatches,
  highlightSpecialChars,
  HighlightStyle,
  history,
  historyKeymap,
  html,
  indentOnInput,
  indentWithTab,
  javascript,
  json,
  keymap,
  lineNumbers,
  markdown,
  openSearchPanel,
  Prec,
  properties,
  rectangularSelection,
  search,
  searchKeymap,
  searchPanelOpen,
  shell,
  sql,
  StreamLanguage,
  syntaxHighlighting,
  tags,
  xml,
  yaml
} from './vendor/memory-editor-cm6.mjs'

const MAX_MATCH_COUNT_SCAN = 10_000

/**
 * 内存编辑器支持的语法高亮语言选项列表。
 */
export const MEMORY_EDITOR_LANGUAGES = [
  { id: 'plain', label: '纯文本' },
  { id: 'json', label: 'JSON' },
  { id: 'yaml', label: 'YAML' },
  { id: 'properties', label: '配置 / .env / INI' },
  { id: 'markdown', label: 'Markdown' },
  { id: 'sql', label: 'SQL' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'xml', label: 'XML' },
  { id: 'html', label: 'HTML' },
  { id: 'css', label: 'CSS' },
  { id: 'shell', label: 'Shell' }
]

const CHINESE_EDITOR_PHRASES = {
  Find: '查找',
  Replace: '替换',
  next: '下一个',
  previous: '上一个',
  all: '全部',
  'match case': '区分大小写',
  'by word': '全词匹配',
  regexp: '正则',
  replace: '替换',
  'replace all': '全部替换',
  close: '关闭',
  'current match': '当前匹配',
  'replaced $ matches': '已替换 $ 处',
  'replaced match on line $': '已替换第 $ 行匹配',
  'on line': '第',
  'Go to line': '跳转到行',
  go: '跳转',
  'Control character': '控制字符',
  'Selection deleted': '已删除选中内容',
  'Folded lines': '已折叠行',
  'Unfolded lines': '已展开行',
  to: '至',
  'folded code': '已折叠代码',
  unfold: '展开',
  'Fold line': '折叠行',
  'Unfold line': '展开行'
}

const SHADOW_EDITOR_CSS = `
:host {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  color-scheme: light dark;
  --cm-kw: #7c3aed;
  --cm-str: #15803d;
  --cm-num: #b45309;
  --cm-comment: #6b7280;
  --cm-prop: #1d4ed8;
  --cm-type: #0f766e;
  --cm-op: #475569;
  --cm-atom: #be123c;
  --cm-match-bg: rgba(250, 204, 21, 0.34);
  --cm-match-selected-bg: rgba(249, 115, 22, 0.45);
  --cm-sel-match-bg: rgba(36, 87, 197, 0.14);
}

@media (prefers-color-scheme: dark) {
  :host {
    --cm-kw: #c084fc;
    --cm-str: #86efac;
    --cm-num: #fbbf24;
    --cm-comment: #7f8ca3;
    --cm-prop: #93c5fd;
    --cm-type: #5eead4;
    --cm-op: #cbd5e1;
    --cm-atom: #fda4af;
    --cm-match-bg: rgba(234, 179, 8, 0.28);
    --cm-match-selected-bg: rgba(251, 146, 60, 0.5);
    --cm-sel-match-bg: rgba(125, 166, 255, 0.18);
  }
}

.cm-mount {
  flex: 1 1 auto;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
}

.cm-editor {
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  background: var(--code-bg, #f4f6fa);
  color: var(--text, #161d29);
  font-family: ui-monospace, 'Cascadia Mono', 'JetBrains Mono', Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.58;
  border-radius: 7px;
  overflow: hidden;
}

.cm-editor.cm-focused {
  outline: none;
}

.cm-scroller {
  overflow: auto;
  font-family: inherit;
  line-height: inherit;
  scrollbar-width: thin;
  scrollbar-color: var(--scrollbar-thumb, #c2cad7) var(--scrollbar-track, #f0f2f6);
}

.cm-content {
  padding: 8px 0;
  caret-color: var(--primary, #2457c5);
}

.cm-line {
  padding: 0 10px 0 8px;
}

.cm-gutters {
  background: var(--panel, #f6f7fa);
  color: var(--muted, #5c677a);
  border-right: 1px solid var(--border, #e5e9f0);
  user-select: none;
}

.cm-lineNumbers .cm-gutterElement {
  padding: 0 8px 0 10px;
  min-width: 36px;
}

.cm-foldGutter .cm-gutterElement {
  padding: 0 4px 0 2px;
}

.cm-activeLine {
  background: color-mix(in srgb, var(--selected, #eef3fe) 62%, transparent);
}

.cm-activeLineGutter {
  background: var(--selected, #eef3fe);
  color: var(--text, #161d29);
}

.cm-selectionBackground,
.cm-editor.cm-focused .cm-selectionBackground {
  background: color-mix(in srgb, var(--primary, #2457c5) 24%, transparent);
}

.cm-cursor,
.cm-dropCursor {
  border-left: 1.6px solid var(--primary, #2457c5);
}

.cm-searchMatch {
  background: var(--cm-match-bg);
  border-radius: 2px;
}

.cm-searchMatch.cm-searchMatch-selected {
  background: var(--cm-match-selected-bg);
  outline: 1px solid var(--primary, #2457c5);
}

.cm-selectionMatch {
  background: var(--cm-sel-match-bg);
  border-radius: 2px;
}

.cm-matchingBracket,
.cm-nonmatchingBracket {
  background: color-mix(in srgb, var(--primary, #2457c5) 18%, transparent);
  outline: 1px solid color-mix(in srgb, var(--primary, #2457c5) 45%, transparent);
  border-radius: 2px;
}

.cm-panels {
  background: var(--panel, #f6f7fa);
  color: var(--text, #161d29);
  border-bottom: 1px solid var(--border, #e5e9f0);
}

.cm-panels.cm-panels-top {
  border-bottom: 1px solid var(--border, #e5e9f0);
}

.cm-panel.cm-search {
  padding: 8px 10px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  font-size: 12px;
}

.cm-panel.cm-search br {
  flex-basis: 100%;
  height: 0;
}

.cm-panel.cm-search .cm-textfield {
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--control, #d0d7e3);
  background: var(--surface, #ffffff);
  color: var(--text, #161d29);
  font-size: 12px;
  min-width: 170px;
  outline: none;
}

.cm-panel.cm-search .cm-textfield:focus {
  border-color: var(--primary, #2457c5);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--primary, #2457c5) 18%, transparent);
}

.cm-panel.cm-search .cm-button {
  height: 28px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--control, #d0d7e3);
  background: var(--surface, #ffffff);
  background-image: none;
  color: var(--text, #161d29);
  font-size: 12px;
  cursor: pointer;
}

.cm-panel.cm-search .cm-button:hover {
  background: var(--selected, #eef3fe);
  border-color: var(--selected-border, #c8d8fb);
}

.cm-panel.cm-search label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--muted, #5c677a);
  cursor: pointer;
  user-select: none;
}

.cm-panel.cm-search input[type='checkbox'] {
  margin: 0;
  accent-color: var(--primary, #2457c5);
}

.cm-panel.cm-search button[name='close'] {
  position: static;
  margin-left: auto;
  width: 24px;
  height: 24px;
  padding: 0;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted, #5c677a);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
}

.cm-panel.cm-search button[name='close']:hover {
  background: var(--selected, #eef3fe);
  color: var(--text, #161d29);
}
`

const VAULT_HIGHLIGHT_STYLE = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword], color: 'var(--cm-kw)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--cm-str)' },
  { tag: [tags.number, tags.integer, tags.float], color: 'var(--cm-num)' },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: 'var(--cm-comment)',
    fontStyle: 'italic'
  },
  { tag: [tags.propertyName, tags.attributeName, tags.variableName], color: 'var(--cm-prop)' },
  {
    tag: [tags.typeName, tags.className, tags.tagName, tags.heading],
    color: 'var(--cm-type)',
    fontWeight: '600'
  },
  { tag: [tags.operator, tags.punctuation], color: 'var(--cm-op)' },
  {
    tag: [tags.bool, tags.null, tags.atom, tags.constant(tags.variableName)],
    color: 'var(--cm-atom)'
  }
])

/**
 * 根据加密文件名（去掉 .cai-enc 后缀）推断最匹配的语法高亮语言标识。
 * @param {string} fileName 原始加密文件名。
 * @returns {string} 对应 MEMORY_EDITOR_LANGUAGES 中的语言 ID。
 */
export function detectLanguageFromFileName(fileName) {
  const raw = typeof fileName === 'string' ? fileName.trim() : ''
  const stripped = raw.replace(/\.cai-enc$/i, '')
  const lower = stripped.toLowerCase()
  const base = lower.split(/[\\/]/).pop() || ''

  if (base === '.env' || base.startsWith('.env.')) return 'properties'
  const dot = base.lastIndexOf('.')
  const ext = dot >= 0 ? base.slice(dot + 1) : ''

  switch (ext) {
    case 'json':
    case 'jsonc':
    case 'json5':
      return 'json'
    case 'yml':
    case 'yaml':
      return 'yaml'
    case 'env':
    case 'ini':
    case 'properties':
    case 'conf':
    case 'cfg':
    case 'toml':
      return 'properties'
    case 'md':
    case 'markdown':
    case 'mdx':
      return 'markdown'
    case 'sql':
      return 'sql'
    case 'js':
    case 'mjs':
    case 'cjs':
    case 'jsx':
      return 'javascript'
    case 'ts':
    case 'mts':
    case 'cts':
    case 'tsx':
      return 'typescript'
    case 'xml':
    case 'svg':
    case 'plist':
    case 'csproj':
    case 'config':
      return 'xml'
    case 'html':
    case 'htm':
      return 'html'
    case 'css':
    case 'scss':
    case 'less':
      return 'css'
    case 'sh':
    case 'bash':
    case 'zsh':
      return 'shell'
    default:
      return 'plain'
  }
}

/**
 * 根据语言标识构造对应的 CodeMirror 6 语言扩展。
 * @param {string} languageId 语言标识。
 * @returns {import('@codemirror/state').Extension} CodeMirror 语言扩展。
 */
function createLanguageExtension(languageId) {
  switch (languageId) {
    case 'json':
      return json()
    case 'yaml':
      return yaml()
    case 'properties':
      return StreamLanguage.define(properties)
    case 'markdown':
      return markdown()
    case 'sql':
      return sql()
    case 'javascript':
      return javascript({ jsx: true })
    case 'typescript':
      return javascript({ typescript: true, jsx: true })
    case 'xml':
      return xml()
    case 'html':
      return html()
    case 'css':
      return css()
    case 'shell':
      return StreamLanguage.define(shell)
    default:
      return []
  }
}

/**
 * 统计当前搜索词在文档中的总命中数及当前选区所处序号（超多命中时做上限截断以防卡顿）。
 * @param {EditorState} state 当前 CodeMirror 文档状态。
 * @returns {{ open: boolean, query: string, valid: boolean, total: number, activeIndex: number, capped: boolean }} 搜索统计快照。
 */
function computeSearchStats(state) {
  const open = searchPanelOpen(state)
  const query = getSearchQuery(state)
  if (!open || !query.search) {
    return { open, query: '', valid: true, total: 0, activeIndex: 0, capped: false }
  }
  if (!query.valid) {
    return { open, query: query.search, valid: false, total: 0, activeIndex: 0, capped: false }
  }

  let total = 0
  let activeIndex = 0
  let capped = false
  const main = state.selection.main
  const cursor = query.getCursor(state.doc)
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    total++
    if (next.value.from === main.from && next.value.to === main.to) {
      activeIndex = total
    } else if (!activeIndex && next.value.from >= main.from) {
      activeIndex = total
    }
    if (total >= MAX_MATCH_COUNT_SCAN) {
      capped = true
      break
    }
  }
  return { open, query: query.search, valid: true, total, activeIndex, capped }
}

/**
 * 在指定宿主元素上创建隔离 Shadow DOM 的 CodeMirror 6 内存编辑器控制器。
 * @param {HTMLElement} host 宿主容器元素。
 * @param {object} callbacks 与外层对话框联动的回调集合。
 * @param {(snapshot: object) => void} [callbacks.onChange] 文档、选区或搜索状态更新时触发。
 * @param {(payload: { type: 'copy' | 'cut', text: string, applyCut: () => void }) => void} [callbacks.onClipboard] 复制/剪切拦截回调。
 * @param {() => void} [callbacks.onSaveKeepOpen] Ctrl/Cmd+S 快捷保存回调。
 * @param {() => void} [callbacks.onSaveAndClose] Ctrl/Cmd+Shift+S 保存并退出回调。
 * @returns {object} 内存编辑器控制器。
 */
export function createMemoryEditorController(host, callbacks = {}) {
  // 挂载在 ShadowRoot 下使 style-mod 走 adoptedStyleSheets，完整满足 style-src 'self' 严格 CSP。
  const shadowRoot = host.shadowRoot || host.attachShadow({ mode: 'open' })
  const baseSheet = new CSSStyleSheet()
  baseSheet.replaceSync(SHADOW_EDITOR_CSS)
  if (!shadowRoot.adoptedStyleSheets.includes(baseSheet)) {
    shadowRoot.adoptedStyleSheets = [baseSheet, ...shadowRoot.adoptedStyleSheets]
  }

  let mountEl = shadowRoot.querySelector('.cm-mount')
  if (!mountEl) {
    mountEl = document.createElement('div')
    mountEl.className = 'cm-mount'
    shadowRoot.appendChild(mountEl)
  }

  // 在搜索面板展开时拦截 Esc，仅关闭搜索条而不冒泡关闭外层内存编辑器弹窗。
  shadowRoot.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && view && searchPanelOpen(view.state)) {
        event.preventDefault()
        event.stopPropagation()
        closeFind()
      }
    },
    true
  )

  const languageCompartment = new Compartment()
  const readOnlyCompartment = new Compartment()
  const lineWrapCompartment = new Compartment()

  let view = null
  let currentLanguage = 'plain'
  let currentReadOnly = false
  let currentLineWrap = true

  /**
   * 汇总当前文档行数、字符数、光标位置与搜索命中统计并回传给宿主对话框。
   * @param {boolean} [docChanged=false] 本次更新是否修改了文档正文。
   * @returns {void} 无返回值。
   */
  function emitSnapshot(docChanged = false) {
    if (!view) return
    const state = view.state
    const doc = state.doc
    const mainHead = state.selection.main.head
    const lineInfo = doc.lineAt(mainHead)
    const searchStats = computeSearchStats(state)

    host.dataset.language = currentLanguage
    host.dataset.readonly = String(currentReadOnly)
    host.dataset.wrap = String(currentLineWrap)
    host.dataset.searchOpen = String(searchStats.open)
    host.dataset.matchCount = String(searchStats.total)

    callbacks.onChange?.({
      docChanged,
      lines: doc.lines,
      chars: doc.length,
      line: lineInfo.number,
      column: mainHead - lineInfo.from + 1,
      language: currentLanguage,
      readOnly: currentReadOnly,
      lineWrap: currentLineWrap,
      search: searchStats
    })
  }

  /**
   * 打开并聚焦搜索面板；若请求替换模式且当前可编辑，则聚焦替换输入框。
   * @param {boolean} [focusReplace=false] 是否将焦点移到替换框。
   * @returns {boolean} 命令已处理时返回 true。
   */
  function openFind(focusReplace = false) {
    if (!view) return false
    openSearchPanel(view)
    emitSnapshot(false)
    if (focusReplace && !currentReadOnly) {
      queueMicrotask(() => {
        const replaceInput = shadowRoot.querySelector('.cm-search input[name="replace"]')
        if (replaceInput instanceof HTMLInputElement) {
          replaceInput.focus()
          replaceInput.select()
        }
      })
    }
    return true
  }

  /**
   * 关闭当前打开的 CodeMirror 搜索面板并将焦点归还编辑区。
   * @returns {boolean} 面板原本打开且已关闭时返回 true。
   */
  function closeFind() {
    if (!view || !searchPanelOpen(view.state)) return false
    closeSearchPanel(view)
    emitSnapshot(false)
    return true
  }

  /**
   * 拦截编辑器内部的 copy / cut 事件，统一路由到密码箱受保护剪贴板。
   * @param {'copy' | 'cut'} type 剪贴板事件类型。
   * @param {ClipboardEvent} event 浏览器剪贴板事件。
   * @param {EditorView} currentView 当前编辑器视图。
   * @returns {boolean} 拦截事件时返回 true。
   */
  function handleClipboardEvent(type, event, currentView) {
    const state = currentView.state
    const nonEmpty = state.selection.ranges.filter((range) => !range.empty)
    if (!nonEmpty.length) return false
    if (type === 'cut' && currentReadOnly) {
      event.preventDefault()
      return true
    }

    const text = nonEmpty.map((range) => state.sliceDoc(range.from, range.to)).join('\n')
    if (!text) return false
    event.preventDefault()

    const expectedDoc = state.doc
    const expectedRanges = nonEmpty.map((range) => ({ from: range.from, to: range.to }))
    callbacks.onClipboard?.({
      type,
      text,
      /**
       * 在主进程确认剪贴板写入后，仅当文档未发生变化时删除被剪切选区。
       * @returns {void} 无返回值。
       */
      applyCut() {
        if (!view || view !== currentView || currentReadOnly) return
        if (!view.state.doc.eq(expectedDoc)) return
        view.dispatch({
          changes: expectedRanges.map((range) => ({ from: range.from, to: range.to, insert: '' })),
          selection: EditorSelection.cursor(expectedRanges[0].from)
        })
      }
    })
    return true
  }

  /**
   * 使用新的解密文本与配置初始化编辑器实例。
   * @param {object} options 打开参数。
   * @param {string} options.content 解密后的明文正文。
   * @param {string} options.fileName 加密文件名（用于自动识别语言）。
   * @param {boolean} [options.readOnly=false] 是否以只读模式打开。
   * @param {boolean} [options.lineWrap=true] 是否开启自动换行。
   * @returns {string} 自动识别出的语言 ID。
   */
  function open({ content, fileName, readOnly = false, lineWrap = true }) {
    destroy()
    currentLanguage = detectLanguageFromFileName(fileName)
    currentReadOnly = Boolean(readOnly)
    currentLineWrap = Boolean(lineWrap)

    const customKeymap = Prec.highest(
      keymap.of([
        {
          key: 'Mod-s',
          /**
           * 触发原位保存而不关闭内存编辑器。
           * @returns {boolean} 始终返回 true 阻止浏览器默认保存。
           */
          run() {
            callbacks.onSaveKeepOpen?.()
            return true
          }
        },
        {
          key: 'Mod-Shift-s',
          /**
           * 触发保存并退出内存编辑器。
           * @returns {boolean} 始终返回 true 阻止浏览器默认行为。
           */
          run() {
            callbacks.onSaveAndClose?.()
            return true
          }
        },
        {
          key: 'Mod-f',
          /**
           * 打开内嵌查找面板。
           * @returns {boolean} 命令已处理返回 true。
           */
          run() {
            return openFind(false)
          }
        },
        {
          key: 'Mod-h',
          /**
           * 打开查找并替换面板。
           * @returns {boolean} 命令已处理返回 true。
           */
          run() {
            return openFind(true)
          }
        }
      ])
    )

    const state = EditorState.create({
      doc: typeof content === 'string' ? content : '',
      extensions: [
        EditorState.phrases.of(CHINESE_EDITOR_PHRASES),
        EditorState.allowMultipleSelections.of(true),
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        foldGutter(),
        drawSelection(),
        dropCursor(),
        indentOnInput(),
        syntaxHighlighting(VAULT_HIGHLIGHT_STYLE),
        bracketMatching(),
        rectangularSelection(),
        crosshairCursor(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        search({ top: true }),
        customKeymap,
        keymap.of([
          ...searchKeymap,
          ...defaultKeymap,
          ...historyKeymap,
          ...foldKeymap,
          indentWithTab
        ]),
        languageCompartment.of(createLanguageExtension(currentLanguage)),
        readOnlyCompartment.of(EditorState.readOnly.of(currentReadOnly)),
        lineWrapCompartment.of(currentLineWrap ? EditorView.lineWrapping : []),
        EditorView.contentAttributes.of({
          'aria-label': '内存编辑文件内容',
          spellcheck: 'false',
          autocorrect: 'off',
          autocapitalize: 'none'
        }),
        EditorView.domEventHandlers({
          /**
           * 拦截复制事件走受保护剪贴板。
           * @param {ClipboardEvent} event 复制事件。
           * @param {EditorView} currentView 当前视图。
           * @returns {boolean} 是否已拦截。
           */
          copy(event, currentView) {
            return handleClipboardEvent('copy', event, currentView)
          },
          /**
           * 拦截剪切事件走受保护剪贴板。
           * @param {ClipboardEvent} event 剪切事件。
           * @param {EditorView} currentView 当前视图。
           * @returns {boolean} 是否已拦截。
           */
          cut(event, currentView) {
            return handleClipboardEvent('cut', event, currentView)
          }
        }),
        EditorView.updateListener.of((update) => {
          if (
            update.docChanged ||
            update.selectionSet ||
            update.transactions.some((tr) => tr.effects.length > 0)
          ) {
            emitSnapshot(update.docChanged)
          }
        })
      ]
    })

    view = new EditorView({
      state,
      parent: mountEl,
      root: shadowRoot
    })
    emitSnapshot(false)
    return currentLanguage
  }

  /**
   * 获取当前编辑器内的完整文本内容。
   * @returns {string} 当前正文；未挂载时返回空字符串。
   */
  function getValue() {
    return view ? view.state.doc.toString() : ''
  }

  /**
   * 用指定文本替换编辑器全部内容（保留编辑器实例与配置）。
   * @param {string} nextContent 新的完整正文。
   * @returns {void} 无返回值。
   */
  function setValue(nextContent) {
    if (!view) return
    const text = typeof nextContent === 'string' ? nextContent : ''
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text }
    })
  }

  /**
   * 动态切换编辑器只读保护状态，不丢失当前光标与撤销历史。
   * @param {boolean} readOnly 为 true 时禁止编辑，仅允许浏览、搜索与复制。
   * @returns {void} 无返回值。
   */
  function setReadOnly(readOnly) {
    currentReadOnly = Boolean(readOnly)
    if (!view) return
    view.dispatch({
      effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(currentReadOnly))
    })
    emitSnapshot(false)
  }

  /**
   * 动态切换编辑器自动换行状态。
   * @param {boolean} lineWrap 为 true 时启用自动换行。
   * @returns {void} 无返回值。
   */
  function setLineWrap(lineWrap) {
    currentLineWrap = Boolean(lineWrap)
    if (!view) return
    view.dispatch({
      effects: lineWrapCompartment.reconfigure(currentLineWrap ? EditorView.lineWrapping : [])
    })
    emitSnapshot(false)
  }

  /**
   * 动态切换编辑器语法高亮语言。
   * @param {string} languageId 目标语言 ID。
   * @returns {void} 无返回值。
   */
  function setLanguage(languageId) {
    const valid = MEMORY_EDITOR_LANGUAGES.some((item) => item.id === languageId)
      ? languageId
      : 'plain'
    currentLanguage = valid
    if (!view) return
    view.dispatch({
      effects: languageCompartment.reconfigure(createLanguageExtension(currentLanguage))
    })
    emitSnapshot(false)
  }

  /**
   * 判断当前编辑器搜索面板是否处于打开状态。
   * @returns {boolean} 搜索面板打开时返回 true。
   */
  function isSearchOpen() {
    return Boolean(view && searchPanelOpen(view.state))
  }

  /**
   * 聚焦到 CodeMirror 编辑正文区域。
   * @returns {void} 无返回值。
   */
  function focus() {
    view?.focus()
  }

  /**
   * 销毁编辑器实例并清空挂载容器，确保明文与撤销历史不在页面残留。
   * @returns {void} 无返回值。
   */
  function destroy() {
    if (view) {
      view.destroy()
      view = null
    }
    mountEl.replaceChildren()
    delete host.dataset.searchOpen
    delete host.dataset.matchCount
  }

  return {
    open,
    getValue,
    setValue,
    setReadOnly,
    setLineWrap,
    setLanguage,
    openFind,
    closeFind,
    isSearchOpen,
    focus,
    destroy
  }
}
