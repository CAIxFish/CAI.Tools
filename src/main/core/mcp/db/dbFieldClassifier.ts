import type {
  DbColumnTypeFamily,
  DbFieldRule,
  DbFieldRuleAction,
  DbPartialMaskType
} from '../../../../shared/mcp/mcpDbTypes'

const METADATA_SUFFIX_TOKENS = new Set([
  'at',
  'time',
  'date',
  'timestamp',
  'count',
  'cnt',
  'num',
  'length',
  'len',
  'size',
  'status',
  'state',
  'type',
  'mode',
  'level',
  'version',
  'ver',
  'flag',
  'enabled',
  'disabled',
  'prefix',
  'masked',
  'hint',
  'policy',
  'ttl',
  'expire',
  'expired',
  'expires'
])

const METADATA_PREFIX_TOKENS = new Set(['is', 'has', 'can', 'should', 'allow', 'enable', 'disable'])

const SINGLE_CREDENTIAL_TOKENS = new Set([
  'password',
  'passwd',
  'pwd',
  'passhash',
  'passphrase',
  'secret',
  'secrets',
  'apikey',
  'appsecret',
  'clientsecret',
  'privatekey',
  'privkey',
  'jwt',
  'bearer',
  'mnemonic',
  'seedphrase',
  'keystore',
  'credential',
  'credentials',
  'salt',
  'token'
])

const CREDENTIAL_QUALIFIERS = new Set([
  'api',
  'app',
  'client',
  'access',
  'refresh',
  'secret',
  'private',
  'signing',
  'encrypt',
  'encryption',
  'master',
  'auth',
  'session',
  'oauth',
  'bearer',
  'webhook',
  'rsa',
  'ecdsa',
  'ed25519',
  'ssh',
  'pem'
])

const CREDENTIAL_TARGETS = new Set([
  'key',
  'token',
  'secret',
  'pwd',
  'password',
  'passwd',
  'hash',
  'digest',
  'signature',
  'cert',
  'cipher'
])

/**
 * 将数据库原生字段类型文本归一化为内部列类型家族。
 * @param rawDataType 数据库字段声明类型（如 `VARCHAR(64)`、`BIGINT`、`DATETIME2`）。
 * @returns 归一化列类型家族。
 */
export function normalizeColumnTypeFamily(rawDataType: string): DbColumnTypeFamily {
  const normalized = (rawDataType || '').trim().toLowerCase()
  if (!normalized) return 'other'

  // 先识别 tinyint(1) 布尔习惯写法，再提取基础类型关键字。
  if (/^tinyint\s*\(\s*1\s*\)/.test(normalized)) {
    return 'boolean'
  }

  const baseType = normalized.replace(/\(.*$/, '').trim().split(/\s+/)[0] || ''

  if (baseType === 'bigint') return 'bigint'
  if (
    baseType === 'decimal' ||
    baseType === 'numeric' ||
    baseType === 'money' ||
    baseType === 'smallmoney'
  ) {
    return 'decimal'
  }
  if (baseType === 'bit' || baseType === 'bool' || baseType === 'boolean') {
    return 'boolean'
  }
  if (
    baseType === 'int' ||
    baseType === 'integer' ||
    baseType === 'smallint' ||
    baseType === 'mediumint' ||
    baseType === 'tinyint' ||
    baseType === 'float' ||
    baseType === 'double' ||
    baseType === 'real'
  ) {
    return 'number'
  }
  if (
    baseType === 'date' ||
    baseType === 'datetime' ||
    baseType === 'datetime2' ||
    baseType === 'datetimeoffset' ||
    baseType === 'smalldatetime' ||
    baseType === 'timestamp' ||
    baseType === 'time' ||
    baseType === 'year'
  ) {
    return 'date'
  }
  if (baseType === 'json' || baseType === 'jsonb') {
    return 'json'
  }
  if (
    baseType === 'blob' ||
    baseType === 'tinyblob' ||
    baseType === 'mediumblob' ||
    baseType === 'longblob' ||
    baseType === 'binary' ||
    baseType === 'varbinary' ||
    baseType === 'image' ||
    baseType === 'bytea'
  ) {
    return 'binary'
  }
  if (
    baseType === 'char' ||
    baseType === 'varchar' ||
    baseType === 'nchar' ||
    baseType === 'nvarchar' ||
    baseType === 'text' ||
    baseType === 'tinytext' ||
    baseType === 'mediumtext' ||
    baseType === 'longtext' ||
    baseType === 'ntext' ||
    baseType === 'enum' ||
    baseType === 'set' ||
    baseType === 'uuid' ||
    baseType === 'uniqueidentifier' ||
    baseType === 'xml'
  ) {
    return 'string'
  }

  return 'other'
}

/**
 * 判断字段是否为潜在高风险自由文本大字段（未确认时默认禁用）。
 * @param rawDataType 原始数据类型声明。
 * @param typeFamily 已归一化的列类型家族。
 * @returns 属于 JSON、二进制或大文本字段返回 true。
 */
export function isFreeTextOrHighRiskType(
  rawDataType: string,
  typeFamily: DbColumnTypeFamily
): boolean {
  if (typeFamily === 'json' || typeFamily === 'binary') return true
  const normalized = (rawDataType || '').trim().toLowerCase()
  return (
    /(^|\b)(text|tinytext|mediumtext|longtext|ntext|xml)\b/.test(normalized) ||
    /\(\s*max\s*\)/.test(normalized)
  )
}

/**
 * 按下划线、连字符与驼峰边界拆分字段名词根。
 * @param columnName 字段列名。
 * @returns 小写词根数组。
 */
export function tokenizeColumnName(columnName: string): string[] {
  return columnName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/**
 * 结合词根边界与数据类型判定字段是否属于必须禁用的高危凭据字段（防误杀统计与时间列）。
 * @param columnName 字段列名。
 * @param dataType 字段声明类型。
 * @returns 命中强禁凭据规则时返回 true 与命中说明。
 */
export function detectMandatoryCredential(
  columnName: string,
  dataType: string
): { isCredential: boolean; reason?: string } {
  const typeFamily = normalizeColumnTypeFamily(dataType)
  // 日期时间与布尔状态字段不携带明文凭据，直接免予误杀。
  if (typeFamily === 'date' || typeFamily === 'boolean') {
    return { isCredential: false }
  }

  const tokens = tokenizeColumnName(columnName)
  if (!tokens.length) return { isCredential: false }

  const last = tokens[tokens.length - 1]
  const first = tokens[0]
  // 诸如 token_count、password_updated_at、auth_type、token_prefix、is_secret 等统计/元数据列不误杀。
  if (METADATA_SUFFIX_TOKENS.has(last)) {
    return { isCredential: false }
  }
  if (METADATA_PREFIX_TOKENS.has(first) && tokens.length >= 2) {
    return { isCredential: false }
  }
  if (typeFamily === 'number' || typeFamily === 'bigint' || typeFamily === 'decimal') {
    return { isCredential: false }
  }

  for (const token of tokens) {
    if (SINGLE_CREDENTIAL_TOKENS.has(token)) {
      return { isCredential: true, reason: `命中凭据词根 "${token}"，强制禁止查询` }
    }
  }

  for (let i = 0; i < tokens.length - 1; i++) {
    const left = tokens[i]
    const right = tokens[i + 1]
    if (CREDENTIAL_QUALIFIERS.has(left) && CREDENTIAL_TARGETS.has(right)) {
      return {
        isCredential: true,
        reason: `命中高危凭据组合 "${left}_${right}"，强制禁止查询`
      }
    }
    if (
      (left === 'password' || left === 'passwd' || left === 'pwd' || left === 'secret') &&
      CREDENTIAL_TARGETS.has(right)
    ) {
      return {
        isCredential: true,
        reason: `命中凭据衍生字段 "${left}_${right}"，强制禁止查询`
      }
    }
  }

  return { isCredential: false }
}

/**
 * 对非凭据字段给出常见 PII 部分掩码启发式建议。
 * @param tokens 字段词根数组。
 * @returns 推荐动作与掩码类型（无特殊命中时返回 allow）。
 */
function inferPiiSuggestion(tokens: string[]): {
  action: DbFieldRuleAction
  partialMaskType?: DbPartialMaskType
  reason?: string
} {
  const joined = tokens.join('_')
  if (
    tokens.some((t) => t === 'phone' || t === 'mobile' || t === 'tel' || t === 'telephone') ||
    joined.includes('cellphone')
  ) {
    return {
      action: 'mask_partial',
      partialMaskType: 'phone',
      reason: '疑似手机号字段，建议部分掩码'
    }
  }
  if (tokens.some((t) => t === 'email' || t === 'mail')) {
    return {
      action: 'mask_partial',
      partialMaskType: 'email',
      reason: '疑似邮箱字段，建议部分掩码'
    }
  }
  if (
    joined.includes('id_card') ||
    joined.includes('idcard') ||
    joined.includes('identity_no') ||
    tokens.some((t) => t === 'ssn' || t === 'passport')
  ) {
    return {
      action: 'mask_partial',
      partialMaskType: 'id_card',
      reason: '疑似证件号字段，建议部分掩码'
    }
  }
  if (joined.includes('bank_card') || joined.includes('card_no') || tokens.includes('iban')) {
    return {
      action: 'mask_partial',
      partialMaskType: 'bank_card',
      reason: '疑似银行卡号字段，建议部分掩码'
    }
  }
  if (joined === 'real_name' || joined === 'full_name' || joined === 'true_name') {
    return { action: 'mask_partial', partialMaskType: 'name', reason: '疑似实名字段，建议部分掩码' }
  }
  return { action: 'allow' }
}

/**
 * 为新发现的数据库列生成初始规则（强禁凭据锁定 confirmed+deny，其余保持 pending 待人工复核）。
 * @param columnName 列名。
 * @param dataType 数据库声明类型。
 * @param comment 可选列注释。
 * @returns 初始字段规则对象。
 */
export function buildInitialFieldRule(
  columnName: string,
  dataType: string,
  comment?: string
): DbFieldRule {
  const typeFamily = normalizeColumnTypeFamily(dataType)
  const credentialCheck = detectMandatoryCredential(columnName, dataType)

  if (credentialCheck.isCredential) {
    return {
      columnName,
      dataType,
      typeFamily,
      action: 'deny',
      reviewStatus: 'confirmed',
      mandatoryCredential: true,
      reason: credentialCheck.reason,
      comment
    }
  }

  if (isFreeTextOrHighRiskType(dataType, typeFamily)) {
    return {
      columnName,
      dataType,
      typeFamily,
      action: 'deny',
      reviewStatus: 'pending',
      mandatoryCredential: false,
      reason:
        typeFamily === 'binary'
          ? '二进制字段默认禁用'
          : '含凭据风险的 JSON 或大文本字段，未确认前默认禁用',
      comment
    }
  }

  const suggestion = inferPiiSuggestion(tokenizeColumnName(columnName))
  return {
    columnName,
    dataType,
    typeFamily,
    action: suggestion.action,
    partialMaskType: suggestion.partialMaskType,
    reviewStatus: 'pending',
    mandatoryCredential: false,
    reason: suggestion.reason,
    comment
  }
}

/**
 * 在保存或采纳规则时强制实施凭据不变量（禁止将强禁凭据或不支持列放开）。
 * @param rule 待校验的字段规则。
 * @returns 收敛后的安全字段规则。
 */
export function enforceFieldRuleInvariants(rule: DbFieldRule): DbFieldRule {
  const credentialCheck = detectMandatoryCredential(rule.columnName, rule.dataType)
  const mandatoryCredential = rule.mandatoryCredential || credentialCheck.isCredential

  if (mandatoryCredential) {
    return {
      ...rule,
      mandatoryCredential: true,
      action: 'deny',
      partialMaskType: undefined,
      reviewStatus: 'confirmed',
      reason: credentialCheck.reason || rule.reason || '命中系统强禁凭据规则'
    }
  }

  return {
    ...rule,
    mandatoryCredential: false,
    partialMaskType: rule.action === 'mask_partial' ? rule.partialMaskType || 'generic' : undefined
  }
}
