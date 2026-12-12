import { convertBase64, convertUrl } from './codecs.mjs'
import { FLOW_TOOLS } from './flowModel.mjs'

const groups = {
  文本整理: ['unique-lines', 'remove-newlines', 'lines', 'replace', 'extract'],
  拼接转换: ['comma-to-lines', 'lines-to-comma', 'sql', 'join', 'case'],
  编码解码: ['unicode', 'url', 'base64', 'json'],
  开发工具: ['json-format', 'url-query', 'timestamp-utc']
}

const aliases = {
  lines: '排序 筛选 去空行',
  replace: '正则 regex',
  extract: '正则 regex',
  case: '驼峰 下划线 camel snake',
  'json-format': '压缩 美化',
  json: '转义 反转义',
  'timestamp-utc': '时间转换'
}

/**
 * 按分类、动作名和常见操作词筛选工具。
 * @param {string} query 搜索文本。
 * @returns {Map<string, object>} 按展示顺序排列的非空分类。
 */
export function findTools(query) {
  const result = new Map()
  const keyword = query.toLowerCase().replace(/\s/g, '')
  // 只返回目录中的动作，搜索词不参与界面拼接。
  for (const [group, keys] of Object.entries(groups)) {
    const matches = {}
    for (const key of keys) {
      const tool = FLOW_TOOLS[key]
      const label = [group, tool.name, key, aliases[key]].join(' ').toLowerCase().replace(/\s/g, '')
      if (label.includes(keyword)) matches[key] = tool
    }
    if (Object.keys(matches).length) result.set(group, matches)
  }
  return result
}

/**
 * 只推荐可以完整解码的文本，排除短单词和二进制内容。
 * @param {string} value 已去除外层空白的原文。
 * @returns {boolean} 是否适合推荐 Base64 解码。
 */
function isBase64Text(value) {
  if (value.length < 8 || !/^[a-z\d+/]+={0,2}$/i.test(value)) return false
  try {
    // 与实际动作复用字母表、尾位和 UTF-8 校验。
    return !/\p{Cc}/u.test(convertBase64(value).replace(/[\r\n\t]/g, ''))
  } catch {
    return false
  }
}

/**
 * 汇总文本特征，按置信度和本地使用次数排序。
 * @param {string} text 当前原文。
 * @param {{tool:string, options:object}|null} current 当前单步动作。
 * @param {Record<string,number>} counts 主动选用各动作的次数。
 * @returns {Array<{tool:string,label:string,mode:string,score:number}>} 最多两个适用动作。
 */
export function suggestTools(text, current = null, counts = {}) {
  if (text.length > 65536) return []
  const value = text.trim()
  if (!value) return []
  const candidates = []

  /**
   * 排除当前动作，使用次数只影响置信度接近的候选。
   * @param {string} tool 目录键。
   * @param {number} confidence 特征基础分。
   * @param {string} label 操作名称。
   * @param {string} mode 需要显式指定的转换方向。
   * @returns {void} 无返回值。
   */
  function add(tool, confidence, label = FLOW_TOOLS[tool].name, mode = '') {
    if (current?.tool === tool && (!mode || current.options.mode === mode)) return
    // 对数加权，上限 8 分，避免常用动作长期占据首位。
    const bonus = Math.min(8, 2 * Math.log2(1 + (counts[tool] ?? 0)))
    candidates.push({ tool, label, mode, score: confidence + bonus })
  }

  // 结构化文本作为整体处理，避免把字段间逗号或缩进误判为列表。
  if (value.startsWith('{') || value.startsWith('[')) {
    let compact = false
    if (/[\r\n]/.test(value)) {
      try {
        JSON.parse(value)
        compact = true
      } catch {
        // 有语法问题的文档仍可通过格式化入口定位错误。
      }
    }
    if (compact) add('json-format', 98, 'JSON 压缩', 'compact')
    else add('json-format', 96, 'JSON 格式化', 'format')
  } else if (value.startsWith('"') && value.endsWith('"')) {
    try {
      if (typeof JSON.parse(value) === 'string') add('json', 98, 'JSON 反转义', 'decode')
    } catch {
      // 不完整的字符串暂不推荐反转义。
    }
  } else if (/^\d{10}(?:\d{3})?$/.test(value)) {
    // 降低订单号误报，手动转换仍接受范围外时间戳。
    const ms = Number(value) * (value.length === 10 ? 1000 : 1)
    if (ms >= Date.UTC(2000, 0) && ms < Date.UTC(2100, 0)) add('timestamp-utc', 85, '时间戳转 UTC')
  } else {
    const query = /^https?:\/\/[^?#\s]+\?[^#\s]*=/i.test(value)
    if (query) add('url-query', 98)
    if (/\\u[\da-f]{4}/i.test(value)) add('unicode', 91, 'Unicode 解码', 'decode')
    if (/%[\da-f]{2}/i.test(value)) {
      try {
        convertUrl(value)
        add('url', 86, 'URL 解码', 'decode')
      } catch {
        // 忽略不完整的百分号转义。
      }
    }
    if (isBase64Text(value)) add('base64', 95, 'Base64 解码', 'decode')
    else if (/^[a-z][a-z\d]*(?:[_-][a-z\d]+)+$/i.test(value)) add('case', 88, '转小驼峰', 'camel')
    else if (/^[a-z][a-z\d]*[A-Z][a-zA-Z\d]*$/.test(value)) add('case', 82, '转下划线', 'snake')

    // 逐行去重按原始行精确比较，SQL 额外支持 Tab 拆项。
    if (/[\r\n\t]/.test(value)) {
      const rows = text.split(/\r\n|[\r\n]/)
      const items = value
        .split(/[\r\n\t]+/)
        .map((item) => item.trim())
        .filter(Boolean)
      if (items.length > 1 && items.every((item) => /^[\w-]+$/.test(item))) add('sql', 94)
      if (new Set(rows).size < rows.length) add('unique-lines', 90)
      if (rows.length > 1) {
        add('lines', 74)
        add('lines-to-comma', 69)
      }
    } else if (!query && /[,，]/.test(value)) add('comma-to-lines', 84)
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 2)
}
