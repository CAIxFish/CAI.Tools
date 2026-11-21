import { createScanner, format, ScanError, SyntaxKind } from './vendor/jsonc-parser.mjs'

const MAX_INDENTATION = 16 * 1024 * 1024

/**
 * 校验完整 JSON 文档，仅改变词法单元之间的空白。
 * @param {string} text 待处理的 JSON 原文。
 * @param {{mode?: 'format' | 'compact'}} options 格式化或压缩模式。
 * @returns {string} 保留键顺序、重复键、数字和转义拼写的 JSON 文本。
 * @throws {Error} 模式无效、JSON 语法错误或展开后的缩进过大。
 */
export function formatJsonDocument(text, { mode = 'format' } = {}) {
  if (mode !== 'format' && mode !== 'compact') throw new Error('JSON 处理模式无效')
  if (text === '') return ''

  const scanner = createScanner(text)
  const tokens = []
  const frames = [{ close: null, next: 'value' }]
  let indentation = 0

  // 只忽略 JSON 空白。容器栈校验严格语法，也支持深层嵌套压缩。
  for (let kind = scanner.scan(); ; kind = scanner.scan()) {
    if (kind === SyntaxKind.Trivia || kind === SyntaxKind.LineBreakTrivia) continue

    const offset = scanner.getTokenOffset()
    const frame = frames.at(-1)
    const depth = frames.length - 1

    // 从原文取词法单元，避免数字、转义和重复键经过对象转换。
    if (kind !== SyntaxKind.EOF) {
      tokens.push(text.slice(offset, offset + scanner.getTokenLength()))
    }

    // 逗号之后必须有成员，不能直接结束容器。
    if ((frame.next === 'start' || frame.next === 'after') && kind === frame.close) {
      if (frame.next === 'after') countIndentation(depth - 1)
      frames.pop()
      continue
    }
    if (frame.next === 'start') {
      countIndentation(depth)
      frame.next = frame.close === SyntaxKind.CloseBraceToken ? 'key' : 'value'
    }

    switch (frame.next) {
      case 'key':
        if (kind !== SyntaxKind.StringLiteral) fail(offset, '此处需要双引号包裹的属性名')
        checkLiteral(kind, offset)
        frame.next = 'colon'
        break
      case 'colon':
        if (kind !== SyntaxKind.ColonToken) fail(offset, '属性名后缺少冒号')
        frame.next = 'value'
        break
      case 'value':
        frame.next = 'after'
        switch (kind) {
          case SyntaxKind.OpenBraceToken:
            frames.push({ close: SyntaxKind.CloseBraceToken, next: 'start' })
            break
          case SyntaxKind.OpenBracketToken:
            frames.push({ close: SyntaxKind.CloseBracketToken, next: 'start' })
            break
          case SyntaxKind.StringLiteral:
          case SyntaxKind.NumericLiteral:
            checkLiteral(kind, offset)
            break
          case SyntaxKind.TrueKeyword:
          case SyntaxKind.FalseKeyword:
          case SyntaxKind.NullKeyword:
            break
          default:
            fail(offset, '此处需要有效的 JSON 值')
        }
        break
      case 'after':
        if (depth === 0) {
          if (kind !== SyntaxKind.EOF) fail(offset, '根值之后有多余内容')
          const compact = tokens.join('')
          return mode === 'compact' ? compact : applyFormatting(compact)
        }
        if (kind !== SyntaxKind.CommaToken) {
          const close = frame.close === SyntaxKind.CloseBraceToken ? '}' : ']'
          fail(offset, `逗号或 ${close} 缺失或不匹配`)
        }
        countIndentation(depth)
        frame.next = frame.close === SyntaxKind.CloseBraceToken ? 'key' : 'value'
        break
    }
  }

  /**
   * 定位库标记为无效的字符串或数字内部的首个问题。
   * @param {number} kind 当前词法单元类型。
   * @param {number} offset 当前词法单元在原文中的起点。
   * @returns {void} 校验通过时无返回值。
   * @throws {Error} 词法单元包含无效内容。
   */
  function checkLiteral(kind, offset) {
    if (scanner.getTokenError() === ScanError.None) return

    // 库的错误定位到词法单元，向内定位可保留原有的报错列。
    const token = text.slice(offset, offset + scanner.getTokenLength())
    if (kind === SyntaxKind.StringLiteral) {
      // eslint-disable-next-line no-control-regex -- JSON 禁止字符串中的未转义控制字符。
      const prefix = /^"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*/.exec(token)
      const errorOffset = offset + prefix[0].length
      const reason =
        errorOffset === text.length ? '字符串缺少结束引号' : '字符串包含非法转义或未转义的控制字符'
      fail(errorOffset, reason)
    }

    const prefix = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(token)
    fail(offset + prefix[0].length, '数字包含不完整的小数或指数')
  }

  /**
   * 计算即将生成的两空格缩进量。
   * @param {number} depth 当前行所在容器的深度。
   * @returns {void} 无返回值。
   * @throws {Error} 展开后的缩进超过内存保护上限。
   */
  function countIndentation(depth) {
    if (mode === 'compact') return

    // 在调用格式化器分配缩进之前检查总量。
    indentation += depth * 2
    if (indentation > MAX_INDENTATION) {
      throw new Error('JSON 展开后的缩进过大，请使用压缩模式。')
    }
  }

  /**
   * 按原文中的偏移报告语法错误，CRLF 视为一个换行。
   * @param {number} offset 错误在原文中的偏移。
   * @param {string} reason 当前位置的语法问题。
   * @returns {never} 此函数总是抛出错误。
   * @throws {Error} 包含从 1 开始的行号和列号。
   */
  function fail(offset, reason) {
    const lines = text.slice(0, offset).split(/\r\n|[\r\n]/)
    throw new Error(
      `JSON 无效（第 ${lines.length} 行，第 ${lines.at(-1).length + 1} 列）：${reason}。`
    )
  }
}

/**
 * 用两空格和 LF 展开已校验的 JSON。
 * @param {string} compact 压缩后的 JSON 文本。
 * @returns {string} 只应用排版变更的 JSON 文本。
 */
function applyFormatting(compact) {
  const edits = format(compact, undefined, { tabSize: 2, insertSpaces: true, eol: '\n' })
  const chunks = []
  let offset = 0

  // 按库返回的偏移顺序拼接，避免为每条编辑重新复制整份文档。
  for (const edit of edits) {
    chunks.push(compact.slice(offset, edit.offset), edit.content)
    offset = edit.offset + edit.length
  }
  chunks.push(compact.slice(offset))
  return chunks.join('')
}
