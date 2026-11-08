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

  const chunks = []
  const whitespace = /[ \t\r\n]*/y
  const primitive = /true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y
  // eslint-disable-next-line no-control-regex -- JSON 字符串必须拒绝未转义的 U+0000 至 U+001F。
  const stringPart = /[^"\\\u0000-\u001f]+|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})/y
  const frames = [{ close: null, next: 'value' }]
  let index = 0
  let indentation = 0

  // 用显式容器栈校验分隔符和成员顺序，深层嵌套无需递归。
  for (;;) {
    whitespace.lastIndex = index
    whitespace.exec(text)
    index = whitespace.lastIndex
    const token = text[index]
    const frame = frames.at(-1)
    const depth = frames.length - 1

    // 空容器保持紧凑；逗号之后必须有成员，不能走结束容器的路径。
    if ((frame.next === 'start' || frame.next === 'after') && token === frame.close) {
      if (frame.next === 'after') line(depth - 1)
      chunks.push(token)
      frames.pop()
      index += 1
      continue
    }
    if (frame.next === 'start') {
      line(depth)
      frame.next = frame.close === '}' ? 'key' : 'value'
    }

    switch (frame.next) {
      case 'key':
        if (token !== '"') fail('此处需要双引号包裹的属性名')
        chunks.push(readString())
        frame.next = 'colon'
        break
      case 'colon':
        if (token !== ':') fail('属性名后缺少冒号')
        chunks.push(mode === 'format' ? ': ' : ':')
        index += 1
        frame.next = 'value'
        break
      case 'value':
        frame.next = 'after'
        if (token === '{' || token === '[') {
          chunks.push(token)
          index += 1
          frames.push({ close: token === '{' ? '}' : ']', next: 'start' })
        } else if (token === '"') {
          chunks.push(readString())
        } else {
          primitive.lastIndex = index
          const match = primitive.exec(text)
          if (!match) fail('此处需要有效的 JSON 值')
          chunks.push(match[0])
          index = primitive.lastIndex
        }
        break
      case 'after':
        if (depth === 0) {
          if (index !== text.length) fail('根值之后有多余内容')
          return chunks.join('')
        }
        if (token !== ',') fail(`逗号或 ${frame.close} 缺失或不匹配`)
        chunks.push(',')
        index += 1
        line(depth)
        frame.next = frame.close === '}' ? 'key' : 'value'
        break
    }
  }

  /**
   * 读取完整的字符串词法单元并保留其原始拼写。
   * @returns {string} 含两端引号的字符串文本。
   * @throws {Error} 字符串未闭合，或出现非法转义、控制字符。
   */
  function readString() {
    const start = index
    index += 1
    while (text[index] !== '"') {
      if (index === text.length) fail('字符串缺少结束引号')
      stringPart.lastIndex = index
      if (!stringPart.exec(text)) fail('字符串包含非法转义或未转义的控制字符')
      index = stringPart.lastIndex
    }
    index += 1
    return text.slice(start, index)
  }

  /**
   * 追加格式化模式下的换行和两空格缩进。
   * @param {number} depth 当前容器层数。
   * @returns {void} 无返回值。
   * @throws {Error} 展开后的缩进超过内存保护上限。
   */
  function line(depth) {
    if (mode === 'compact') return
    const spaces = depth * 2
    indentation += spaces
    // 极深输入的缩进体积按深度平方增长，停止展开以保护工作台。
    if (indentation > MAX_INDENTATION) {
      throw new Error('JSON 展开后的缩进过大，请使用压缩模式。')
    }
    chunks.push('\n', ' '.repeat(spaces))
  }

  /**
   * 按原文中的游标报告语法错误，CRLF 视为一个换行。
   * @param {string} reason 当前位置的语法问题。
   * @returns {never} 此函数总是抛出错误。
   * @throws {Error} 包含从 1 开始的行号和列号。
   */
  function fail(reason) {
    const lines = text.slice(0, index).split(/\r\n|[\r\n]/)
    throw new Error(
      `JSON 无效（第 ${lines.length} 行，第 ${lines.at(-1).length + 1} 列）：${reason}。`
    )
  }
}
