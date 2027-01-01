/**
 * CodeMirror 6 离线打包入口：仅导出密码箱内存编辑器所需的最小核心与语言模块。
 */
export { Compartment, EditorSelection, EditorState, Prec } from '@codemirror/state'
export {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection
} from '@codemirror/view'
export { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
export {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
  searchPanelOpen,
  SearchQuery,
  setSearchQuery
} from '@codemirror/search'
export {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  StreamLanguage,
  syntaxHighlighting
} from '@codemirror/language'
export { tags } from '@lezer/highlight'
export { json } from '@codemirror/lang-json'
export { yaml } from '@codemirror/lang-yaml'
export { markdown } from '@codemirror/lang-markdown'
export { sql } from '@codemirror/lang-sql'
export { javascript } from '@codemirror/lang-javascript'
export { xml } from '@codemirror/lang-xml'
export { html } from '@codemirror/lang-html'
export { css } from '@codemirror/lang-css'
export { properties } from '@codemirror/legacy-modes/mode/properties'
export { shell } from '@codemirror/legacy-modes/mode/shell'
