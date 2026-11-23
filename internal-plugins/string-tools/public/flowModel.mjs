/**
 * 深拷贝可序列化的处理规则，隔离草稿和已保存内容。
 * @param {unknown} value 待复制的数据。
 * @returns {unknown} 独立副本。
 */
export function cloneFlow(value) {
  return JSON.parse(JSON.stringify(value))
}

export const FLOW_FEATURE_PREFIX = 'string-flow-'
export const FLOW_CONFIG_ID = 'string-flows-v1'

export const QUICK_ACTIONS = {
  'comma-to-lines': { name: '逗号转多行', options: {} },
  'lines-to-comma': { name: '多行转逗号', options: {} },
  'remove-newlines': { name: '删除换行', options: {} },
  'unique-lines': { name: '逐行去重', options: {} }
}

export const DEVELOPMENT_ACTIONS = {
  'url-query': {
    name: 'URL 参数转 JSON',
    hint: '接受 HTTP(S) 网址或查询串。重复参数保留为数组。',
    options: {}
  },
  'timestamp-utc': {
    name: 'Unix 时间戳转 UTC',
    hint: '自动识别 10 位秒和 13 位毫秒，其他整数可手动选择单位。',
    options: { unit: 'auto' }
  }
}

export const FLOW_TOOLS = {
  ...QUICK_ACTIONS,
  sql: {
    name: 'SQL IN 拼接',
    hint: '按换行 / Tab 拆项，忽略空项。文本单引号按 SQL 标准转义。',
    options: { mode: 'auto', trim: true, unique: true, wrap: false }
  },
  lines: {
    name: '行整理',
    hint: '依次去空行、去首尾空格、去重、筛选、排序，最后可倒序。',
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
    hint: '忽略空项；分隔符支持 \\n、\\t，前后缀按原文添加。',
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
    hint: '支持 \\uXXXX、\\u{…} 和 U+…；编码仅转义非 ASCII 字符。',
    options: { mode: 'decode' }
  },
  replace: {
    name: '查找替换',
    hint: '普通模式按字面处理；正则模式支持捕获组，单步超时后停止。',
    options: {
      search: '',
      replacement: '',
      regex: false,
      all: true,
      ignoreCase: false,
      multiline: false,
      interpretNewlines: false
    }
  },
  extract: {
    name: '提取匹配',
    hint: '按出现顺序提取非空值，每条用换行分隔。捕获组用括号标记，例如 order_id=(\\d+)。',
    options: { pattern: '', capture: false }
  },
  url: {
    name: 'URL 编解码',
    hint: '按 URI 组件编码；每步仅解码一次。默认保留 +，可选作为空格处理。',
    options: { mode: 'decode', plusAsSpace: false }
  },
  base64: {
    name: 'Base64 编解码',
    hint: '处理 UTF-8 文本；解码允许排版空白，无效编码或非 UTF-8 内容会报错。',
    options: { mode: 'decode' }
  },
  json: {
    name: 'JSON 字符串',
    hint: '转义生成含外层双引号的 JSON 字符串；反转义只接受完整 JSON 字符串。',
    options: { mode: 'decode' }
  },
  'json-format': {
    name: 'JSON 格式化与校验',
    hint: '校验完整 JSON。格式化使用两空格缩进，压缩仅移除排版空白。',
    options: { mode: 'format' }
  },
  ...DEVELOPMENT_ACTIONS
}

const enumOptions = {
  sql: { mode: ['auto', 'text', 'number'] },
  lines: { sort: ['original', 'text', 'number', 'natural'], filter: ['include', 'exclude'] },
  join: { input: ['newline', 'comma', 'semicolon', 'tab', 'custom'] },
  case: { mode: ['lower', 'upper', 'pascal', 'camel', 'snake', 'kebab'] },
  unicode: { mode: ['encode', 'decode'] },
  url: { mode: ['encode', 'decode'] },
  base64: { mode: ['encode', 'decode'] },
  json: { mode: ['encode', 'decode'] },
  'json-format': { mode: ['format', 'compact'] },
  'timestamp-utc': { unit: ['auto', 'seconds', 'milliseconds'] }
}

/**
 * 创建可跨会话保存的规则身份。
 * @param {string} prefix 规则类型前缀。
 * @returns {string} 新身份。
 */
export function flowIdentity(prefix) {
  return `${prefix}-${crypto.randomUUID()}`
}

/**
 * 创建具有独立默认选项的步骤。
 * @param {string} tool 工具标识。
 * @returns {object} 新步骤。
 * @throws {Error} 工具不存在。
 */
export function createFlowStep(tool) {
  if (!Object.hasOwn(FLOW_TOOLS, tool)) throw new Error('未知的字符串工具')
  return { id: flowIdentity('step'), tool, options: cloneFlow(FLOW_TOOLS[tool].options) }
}

/**
 * 创建已确认的三项默认常用流，稳定来源用于显式恢复。
 * @returns {object[]} 三项默认流。
 */
export function defaultFlows() {
  return [
    ['sql', 'SQL IN'],
    ['lines', '整理行'],
    ['join', '多行转逗号']
  ].map(
    /**
     * 将默认工具转换为有独立身份的预设。
     * @param {string[]} entry 工具标识与名称。
     * @returns {object} 新预设。
     */
    ([tool, name]) => ({
      id: flowIdentity('flow'),
      origin: tool,
      name,
      steps: [createFlowStep(tool)]
    })
  )
}

/**
 * 校验持久化处理流，未知数据不能覆盖为默认配置。
 * @param {unknown} config 数据库中的配置。
 * @returns {object} 经过校验的独立配置副本。
 * @throws {Error} 配置、身份、工具或选项不受支持。
 */
export function validateFlowConfig(config) {
  if (
    !config ||
    config.version !== 1 ||
    config.initialized !== true ||
    !Array.isArray(config.favorites)
  )
    throw new Error('常用处理流配置不可识别，原记录已保留')
  if (
    Object.keys(config).some(
      /**
       * 检查当前版本不能无损维护的配置字段。
       * @param {string} key 顶层字段名。
       * @returns {boolean} 是否属于未知字段。
       */
      (key) => !['version', 'initialized', 'favorites'].includes(key)
    )
  )
    throw new Error('常用处理流包含未知配置字段，原记录已保留')
  const ids = new Set()
  const names = new Set()
  // 完整验证后才允许保存，不能默默丢失不认识的处理步骤。
  for (const flow of config.favorites) {
    if (
      !flow ||
      typeof flow.id !== 'string' ||
      !/^[a-zA-Z0-9-]+$/.test(flow.id) ||
      ids.has(flow.id)
    )
      throw new Error('处理流身份无效或重复')
    if (typeof flow.name !== 'string' || !flow.name.trim() || names.has(flow.name.trim()))
      throw new Error('处理流名称为空或重复')
    if (flow.origin !== undefined && !['sql', 'lines', 'join'].includes(flow.origin))
      throw new Error('默认处理流来源不可识别')
    ids.add(flow.id)
    names.add(flow.name.trim())
    if (!Array.isArray(flow.steps) || flow.steps.length === 0)
      throw new Error(`“${flow.name}”至少需要一个步骤`)
    const stepIds = new Set()
    for (const step of flow.steps) {
      if (
        !step ||
        typeof step.id !== 'string' ||
        !step.id ||
        stepIds.has(step.id) ||
        !Object.hasOwn(FLOW_TOOLS, step.tool)
      )
        throw new Error(`“${flow.name}”含无效或未知步骤`)
      stepIds.add(step.id)
      const template = FLOW_TOOLS[step.tool].options
      if (!step.options || typeof step.options !== 'object' || Array.isArray(step.options))
        throw new Error('步骤选项不可识别')
      for (const [key, value] of Object.entries(template)) {
        // 旧版替换规则没有此开关，继续按默认的字面方式处理。
        if (
          step.tool === 'replace' &&
          key === 'interpretNewlines' &&
          !Object.hasOwn(step.options, key)
        )
          continue
        if (
          typeof step.options[key] !== typeof value ||
          (enumOptions[step.tool]?.[key] &&
            !enumOptions[step.tool][key].includes(step.options[key]))
        )
          throw new Error(`“${flow.name}”的 ${key} 选项无效`)
      }
      if (Object.keys(step.options).some((key) => !Object.hasOwn(template, key)))
        throw new Error('步骤包含当前版本无法识别的选项')
    }
  }
  return cloneFlow(config)
}

/**
 * 将已保存流投影为可搜索的插件动态指令。
 * @param {object[]} favorites 已校验的常用流。
 * @returns {object[]} 不包含原文或结果的指令声明。
 */
export function flowFeatures(favorites) {
  return favorites.map(
    /**
     * 用稳定身份生成指令，改名只更新搜索词。
     * @param {object} flow 已保存处理流。
     * @returns {object} 动态功能声明。
     */
    (flow) => ({
      code: `${FLOW_FEATURE_PREFIX}${flow.id}`,
      explain: `字符串流 · ${flow.name}`,
      cmds: [`字符串流 ${flow.name}`, flow.name]
    })
  )
}

/**
 * 建议不与现有流同名的副本名称。
 * @param {string} name 来源流名称。
 * @param {object[]} favorites 已保存的流。
 * @returns {string} 可编辑的副本名称。
 */
export function duplicateFlowName(name, favorites) {
  const base = `${name} 副本`
  let candidate = base
  let suffix = 2
  while (favorites.some((flow) => flow.name === candidate)) candidate = `${base} ${suffix++}`
  return candidate
}
