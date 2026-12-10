import { isIP } from 'node:net'
import { categoryForEngine, inferEnvironment, mapKindToEngine } from './connectionFormat'
import type { VaultCategory, VaultConnectionInfo } from './types'

export interface CredentialDraft {
  name: string
  kind: string
  url: string
  username: string
  password: string
  warnings: string[]
  suggestedCategory?: VaultCategory
  connectionHint?: VaultConnectionInfo
  explicitEnvironment?: VaultConnectionInfo['environment']
}

type Properties = Map<string, string | null>

const MALFORMED = '连接串中有无法确认的字段，请核对后补填。'
const CONFLICT = '连接串内有冲突的字段，请核对后补填。'
const INVALID_ADDRESS = '地址或端口格式无法确认，请核对。'

/**
 * 规范化合法端口，保留省略状态。
 * @param raw 单个端口文本。
 * @returns 已确认的端口，或空字符串。
 */
function parsePort(raw: string): string {
  const value = raw.trim()
  return /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535 ? value : ''
}

/**
 * 限制入库地址中的库名、实例名或别名，避免将复杂原始片段写入普通字段。
 * @param raw 解析后得到的定位字段。
 * @returns 可单独展示的定位字段，或空字符串。
 */
function safeTarget(raw: string): string {
  return /^[\p{L}\p{N}_.$ -]+$/u.test(raw) && raw.trim() ? raw : ''
}

/**
 * 判断单行表单不能按原样承载的控制字符。
 * @param value 准备回填的文本。
 * @returns 包含 C0 或 DEL 字符时为 true。
 */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (code < 32 || code === 127) return true
  }
  return false
}

/**
 * 解析主机或 Unix socket，可包含自带端口。
 * @param raw 独立主机文本。
 * @returns 规范主机和显式端口，格式不明时为 null。
 */
function parseNode(raw: string): { host: string; port: string } | null {
  const value = raw.trim()
  if (/^\/[\p{L}\p{N}._:$%+ /-]+$/u.test(value)) {
    return { host: value, port: '' }
  }
  const bracketed = /^\[([\da-f:.]+)\](?::(\d*))?$/i.exec(value)
  if (bracketed && isIP(bracketed[1]) === 6) {
    return { host: `[${bracketed[1]}]`, port: bracketed[2] ?? '' }
  }
  if (isIP(value) === 6) return { host: `[${value}]`, port: '' }

  // 只承认独立地址字段。凡含问号、用户信息或原始选项的输入均无法通过。
  const host = /^(\.?[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9_])?\.?)(?::(\d*))?$/i.exec(value)
  if (!host || host[1].length > 253 || host[1].includes('..') || host[1].startsWith('.'))
    return null
  if (/^[\d.]+$/.test(host[1]) && host[1].includes('.') && isIP(host[1]) !== 4) return null
  return { host: host[1], port: host[2] ?? '' }
}

/**
 * 将已分离的主机、端口、目标组装成不含用户信息或查询参数的地址。
 * @param hosts 一个或多个逗号分隔的主机。
 * @param ports 可选独立端口列表，顺序与主机一致，单值适用于所有节点。
 * @param target 可选库名或其他定位字段。
 * @returns 纯地址文本；存在无法确认的主机时不组装地址。
 */
export function formatCredentialAddress(hosts: string, ports = '', target = ''): string {
  const nodes = hosts.split(',').map(parseNode)
  if (nodes.some((node) => !node)) return ''
  const portList = ports.split(',')
  const targetName = safeTarget(target)
  const address = nodes
    .map((node, index) => {
      if (!node) return ''
      // 主机内端口与独立端口冲突时只保留可以确认的主机。
      const explicitPort = (portList.length === 1 ? portList[0] : (portList[index] ?? '')).trim()
      const ambiguous = portList.length > 1 && portList.length !== nodes.length
      const port =
        ambiguous || (node.port && explicitPort && node.port !== explicitPort)
          ? ''
          : parsePort(node.port || explicitPort)
      return port ? `${node.host}:${port}` : node.host
    })
    .join(',')
  return targetName ? `${address}/${targetName}` : address
}

/**
 * 检查地址值，记录保留主机但未确定端口等部分识别提示。
 * @param hosts 主机列表。
 * @param ports 单独指定的端口。
 * @param target 数据库目标。
 * @param warnings 当前草稿提示。
 * @returns 已校验的地址。
 */
function formatCheckedAddress(
  hosts: string,
  ports: string,
  target: string,
  warnings: string[]
): string {
  const address = hosts ? formatCredentialAddress(hosts, ports, target) : ''
  const nodes = hosts.split(',').map(parseNode)
  const portList = ports.split(',')
  const hasInvalidPort = portList.some((port) => Boolean(port.trim()) && !parsePort(port))
  const hasInvalidHostPort = nodes.some((node) => node?.port && !parsePort(node.port))
  const hasConflict = nodes.some((node, index) => {
    const separate = (portList.length === 1 ? portList[0] : (portList[index] ?? '')).trim()
    return node?.port && separate && node.port !== separate
  })
  if (
    (hosts && !address) ||
    hasInvalidPort ||
    hasInvalidHostPort ||
    hasConflict ||
    (portList.length > 1 && portList.length !== nodes.length) ||
    (target && !safeTarget(target))
  ) {
    warnings.push(INVALID_ADDRESS)
  }
  return address
}

/**
 * 解码连接协议中的字段。无法识别的编码不会回显原值。
 * @param raw URI 字段。
 * @param warnings 当前草稿提示。
 * @returns 解码一次的值，或空字符串。
 */
function decodeField(raw: string, warnings: string[]): string {
  try {
    const value = decodeURIComponent(raw)
    // 表单使用单行输入，不能让浏览器静默去掉换行或控制字符。
    if (hasControlCharacter(value)) {
      warnings.push(MALFORMED)
      return ''
    }
    return value
  } catch {
    warnings.push(MALFORMED)
    return ''
  }
}

/**
 * 保存已经明确命名的参数，重复出现的不同值保持冲突状态。
 * @param properties 当前参数集合。
 * @param key 规范化参数名。
 * @param value 解码后的参数。
 */
function recordProperty(properties: Properties, key: string, value: string): void {
  if (!properties.has(key) || properties.get(key) === value) properties.set(key, value)
  else properties.set(key, null)
}

/**
 * 读取多个等义键；多个不同值视为冲突。
 * @param properties 解析后的参数。
 * @param keys 同一字段在不同驱动中的名称。
 * @param warnings 当前草稿提示。
 * @returns 能确认的唯一值，或空字符串。
 */
function readProperty(properties: Properties, keys: string[], warnings: string[]): string {
  const values = new Set(
    keys.filter((key) => properties.has(key)).map((key) => properties.get(key))
  )
  if (values.has(null) || values.size > 1) {
    warnings.push(CONFLICT)
    return ''
  }
  return values.values().next().value ?? ''
}

/**
 * 读取 URI 查询键值，限于明确命名的参数；原始查询片段不会进入草稿。
 * @param query 问号后面的参数文本。
 * @param warnings 当前草稿提示。
 * @param formEncoding 当前驱动是否按表单规则解码加号。
 * @returns 解码后的参数。
 */
function parseQuery(query: string, warnings: string[], formEncoding = false): Properties {
  const properties: Properties = new Map()
  for (const pair of query.split('&')) {
    const equals = pair.indexOf('=')
    if (equals <= 0) continue
    const content = formEncoding ? pair.replaceAll('+', ' ') : pair
    const key = decodeField(content.slice(0, equals), warnings).toLowerCase()
    const value = decodeField(content.slice(equals + 1), warnings)
    if (key) recordProperty(properties, key, value)
  }
  return properties
}

/**
 * 从已校验的主机/端口/目标字段组装结构化连接提示，不包含任何原始查询参数或密码。
 * @param kind 服务类型显示名。
 * @param hosts 已校验的主机或主机列表。
 * @param port 独立端口。
 * @param target 库名、DB 编号或 Virtual Host。
 * @param tls 是否启用 TLS/SSL。
 * @param environment 环境提示。
 * @returns 结构化连接信息。
 */
function buildConnectionHint(
  kind: string,
  hosts: string,
  port: string,
  target: string,
  tls = false,
  environment: VaultConnectionInfo['environment'] = ''
): VaultConnectionInfo {
  const engine = mapKindToEngine(kind)
  let cleanHost = hosts.trim()
  let cleanPort = parsePort(port)

  // 单节点且包含内联端口时拆分为独立的 host 和 port，便于表单回填与多格式生成。
  if (cleanHost && !cleanHost.includes(',') && !cleanHost.startsWith('/')) {
    const ipv6 = /^(\[[\da-fA-F:.]+\]):(\d+)$/.exec(cleanHost)
    const ipv4OrDomain = /^([^:]+):(\d+)$/.exec(cleanHost)
    if (ipv6) {
      cleanHost = ipv6[1]
      if (!cleanPort) cleanPort = parsePort(ipv6[2])
    } else if (ipv4OrDomain) {
      cleanHost = ipv4OrDomain[1]
      if (!cleanPort) cleanPort = parsePort(ipv4OrDomain[2])
    }
  }

  return {
    engine,
    host: cleanHost,
    port: cleanPort,
    database: target,
    environment,
    tls,
    extraParams: ''
  }
}

/**
 * 规范化草稿，只返回能够映射到单行表单的内容。
 * @param kind 识别出的服务名。
 * @param url 安全定位地址。
 * @param username 已解析账号。
 * @param password 已解析密码。
 * @param target 安全目标名称。
 * @param warnings 当前草稿提示。
 * @param meta 可选结构化连接线索（主机、端口、TLS）。
 * @returns 待用户核对的字段。
 */
function draft(
  kind: string,
  url: string,
  username: string,
  password: string,
  target: string,
  warnings: string[],
  meta?: { hosts?: string; port?: string; tls?: boolean }
): CredentialDraft {
  const label = safeTarget(target) || url
  const name = label ? `${kind} · ${label}` : kind
  if (hasControlCharacter(username)) {
    warnings.push(MALFORMED)
    username = ''
  }
  if (hasControlCharacter(password)) {
    warnings.push(MALFORMED)
    password = ''
  }
  const engine = mapKindToEngine(kind)
  const suggestedCategory = categoryForEngine(engine)
  const connectionHint =
    engine !== 'other'
      ? buildConnectionHint(
          kind,
          meta?.hosts ?? url.split('/')[0] ?? '',
          meta?.port ?? '',
          target,
          Boolean(meta?.tls),
          inferEnvironment(name)
        )
      : undefined
  return {
    name,
    kind,
    url,
    username,
    password,
    warnings: [...new Set(warnings)],
    suggestedCategory,
    ...(connectionHint ? { connectionHint } : {})
  }
}

/**
 * 比较 URL 内嵌凭据与驱动参数，拒绝复制不确定的一侧。
 * @param embedded 内嵌凭据；undefined 表示没有内嵌该字段。
 * @param properties 查询参数。
 * @param keys 凭据字段别名。
 * @param warnings 当前草稿提示。
 * @returns 可信的凭据字段。
 */
function resolveUriField(
  embedded: string | undefined,
  properties: Properties,
  keys: string[],
  warnings: string[]
): string {
  const exists = keys.some((key) => properties.has(key))
  const explicit = readProperty(properties, keys, warnings)
  if (embedded !== undefined && exists && embedded !== explicit) {
    warnings.push(CONFLICT)
    return ''
  }
  return exists ? explicit : (embedded ?? '')
}

/**
 * 识别数据库与中间件 URI 的协议族和驱动包装。
 * @param scheme URI 的协议名称。
 * @returns 应展示的服务类型，未支持时为空字符串。
 */
function uriKind(scheme: string): string {
  const normalized = scheme
    .replace(/^jdbc:/, '')
    .split(/[+:]/)[0]
    .toLowerCase()
  switch (normalized) {
    case 'postgres':
    case 'postgresql':
      return 'PostgreSQL'
    case 'mysql':
      return 'MySQL'
    case 'mariadb':
      return 'MariaDB'
    case 'mssql':
    case 'sqlserver':
      return 'SQL Server'
    case 'mongodb':
      return 'MongoDB'
    case 'redis':
    case 'rediss':
      return 'Redis'
    case 'amqp':
    case 'amqps':
      return 'RabbitMQ'
    case 'oracle':
      return 'Oracle'
    case 'dm':
      return '达梦 DM'
    case 'kingbase':
    case 'kingbase8':
      return '人大金仓'
    case 'clickhouse':
      return 'ClickHouse'
    default:
      return ''
  }
}

/**
 * 列出是否存在不能由通用主机列表表达的 JDBC 节点属性。
 * @param hosts URI 中的地址部分。
 * @param warnings 当前草稿提示。
 * @returns 支持的节点地址，复杂表示则留空。
 */
function uriHosts(hosts: string, warnings: string[]): string {
  if (!/[()=]/.test(hosts)) return hosts
  warnings.push('连接串包含逐节点属性，请手工核对地址。')
  return ''
}

/**
 * 从 JDBC 或普通数据库 URI 中提取定位与已知凭据。
 * @param scheme 已识别的 URI 协议。
 * @param input 双斜杠后的连接值。
 * @returns 待确认草稿，协议不受支持时为 null。
 */
function parseDatabaseUri(scheme: string, input: string): CredentialDraft | null {
  const kind = uriKind(scheme)
  if (!kind) return null
  const warnings: string[] = []

  // URI 结构先分段，再解码对应组件。不会先解码密码使转义分隔符变成语法。
  const hash = input.indexOf('#')
  const uri = hash < 0 ? input : input.slice(0, hash)
  const question = uri.indexOf('?')
  const addressWithUser = question < 0 ? uri : uri.slice(0, question)
  const query = question < 0 ? '' : uri.slice(question + 1)
  const slash = addressWithUser.indexOf('/')
  const authority = slash < 0 ? addressWithUser : addressWithUser.slice(0, slash)
  const path = slash < 0 ? '' : addressWithUser.slice(slash + 1)
  const delimiter = authority.lastIndexOf('@')
  const userInfo = delimiter < 0 ? '' : authority.slice(0, delimiter)
  const rawHosts = delimiter < 0 ? authority : authority.slice(delimiter + 1)
  const colon = userInfo.indexOf(':')
  const properties = parseQuery(
    query,
    warnings,
    scheme.startsWith('jdbc:') || (scheme.includes('+') && !scheme.endsWith('+srv'))
  )

  // 禁止把格式错误的私密 URI 片段识别为公开地址。
  const misplacedUserInfo =
    path.includes('@') || query.includes('@') || (hash >= 0 && input.slice(hash + 1).includes('@'))
  const ambiguous = userInfo.includes('@') || misplacedUserInfo
  if (ambiguous) warnings.push(MALFORMED)
  if (misplacedUserInfo) return draft(kind, '', '', '', '', warnings)

  const rawUser =
    delimiter < 0 || ambiguous ? undefined : userInfo.slice(0, colon < 0 ? undefined : colon)
  const user = rawUser === undefined ? undefined : decodeField(rawUser, warnings)
  const password =
    colon < 0 || ambiguous ? undefined : decodeField(userInfo.slice(colon + 1), warnings)
  const targetKeys =
    kind === 'Oracle'
      ? ['service_name', 'servicename', 'sid']
      : ['dbname', 'database', 'databasename']
  const pathTarget = decodeField(path, warnings)
  const optionTarget = readProperty(properties, targetKeys, warnings)
  const targetConflict = pathTarget && optionTarget && pathTarget !== optionTarget
  if (targetConflict) warnings.push(CONFLICT)
  let target = targetConflict ? '' : pathTarget || optionTarget
  if (kind === 'Redis' && target && !/^\d+$/.test(target)) {
    warnings.push(MALFORMED)
    target = ''
  }

  const hostFromOption =
    kind === 'PostgreSQL' || kind === 'Oracle' || kind === 'SQL Server'
      ? readProperty(properties, ['host', 'hostaddr'], warnings)
      : ''
  const hosts = uriHosts(hostFromOption || decodeField(rawHosts, warnings), warnings)
  const port = readProperty(properties, ['port', 'portnumber'], warnings)
  const username = resolveUriField(user, properties, ['user', 'username', 'uid'], warnings)
  const secret = resolveUriField(password, properties, ['password', 'pwd'], warnings)
  if (kind === 'Redis' && scheme === 'rediss') warnings.push('识别到 Redis TLS 连接。')
  if (kind === 'MongoDB' && (properties.has('authsource') || properties.has('replicaset'))) {
    warnings.push('检测到 MongoDB 身份验证库或副本集参数。')
  }
  if (kind === 'PostgreSQL' && properties.has('sslmode'))
    warnings.push('检测到 PostgreSQL SSL 连接选项。')
  if (kind === 'SQL Server' && properties.has('odbc_connect')) {
    warnings.push('检测到嵌套 ODBC 参数，请核对未填字段。')
  }
  const tls =
    scheme === 'rediss' ||
    scheme === 'amqps' ||
    properties.get('sslmode') === 'require' ||
    properties.get('ssl') === 'true' ||
    properties.get('tls') === 'true' ||
    properties.get('encrypt') === 'true' ||
    properties.get('usessl') === 'true'
  // RabbitMQ 的默认虚拟主机 "/" 保留在结构化连接信息中，地址展示不重复校验 "/" 字符。
  const addressTarget = kind === 'RabbitMQ' && target === '/' ? '' : target
  return draft(
    kind,
    formatCheckedAddress(hosts, port, addressTarget, warnings),
    username,
    secret,
    target,
    warnings,
    { hosts, port, tls }
  )
}

type PropertySyntax = 'libpq' | 'ado' | 'odbc' | 'jdbc' | 'mixed'

/**
 * 用驱动对应的转义规则读取键值对，避免把密码内的分隔符当成参数。
 * @param text 已确认属于同一连接的参数文本。
 * @param syntax 驱动使用的键值语法。
 * @param warnings 当前草稿提示。
 * @returns 前缀中所有完整参数，遇到歧义则停止并记录提示。
 */
function parseProperties(text: string, syntax: PropertySyntax, warnings: string[]): Properties {
  const libpq = syntax === 'libpq'
  const properties: Properties = new Map()
  let index = 0
  while (index < text.length) {
    // 键按驱动语法限定；识别失败后不跨越后续字段猜测边界。
    if (/\s/.test(text[index]) || (!libpq && text[index] === ';')) {
      index++
      continue
    }
    const keyMatch = (libpq ? /^([a-z_][a-z\d_]*)\s*=\s*/i : /^([a-z_][a-z\d_ .-]*)=\s*/i).exec(
      text.slice(index)
    )
    if (!keyMatch) {
      warnings.push(MALFORMED)
      break
    }
    const key = keyMatch[1].trim().toLowerCase()
    index += keyMatch[0].length
    const opening = text[index]
    const quoted = libpq
      ? opening === "'"
      : (syntax === 'ado' || syntax === 'mixed') && (opening === '"' || opening === "'")
    const braced = (syntax === 'jdbc' || syntax === 'odbc' || syntax === 'mixed') && opening === '{'
    const closing = braced ? '}' : quoted ? opening : ''
    if (closing) index++
    let value = ''
    let closed = !closing
    while (index < text.length) {
      const char = text[index]
      if (libpq && char === '\\' && index + 1 < text.length) {
        value += text[index + 1]
        index += 2
      } else if (closing && char === closing) {
        if (!libpq && (syntax !== 'odbc' || !braced) && text[index + 1] === closing) {
          value += closing
          index += 2
        } else {
          index++
          closed = true
          break
        }
      } else if (!closing && (libpq ? /\s/.test(char) : char === ';')) {
        break
      } else {
        value += char
        index++
      }
    }

    // 引号闭合后须直接到达该值的终点，避免将引号后的文本并入另一个字段。
    const remainder = text.slice(index)
    if (!closed || (libpq ? !/^\s|^$/.test(remainder) : !/^\s*(?:;|$)/.test(remainder))) {
      warnings.push(MALFORMED)
      break
    }
    if (!libpq && !closing) value = value.trimEnd()
    recordProperty(properties, key, value)
  }
  return properties
}

/**
 * 解析 SQL Server 的主机、命名实例和 TCP 端口。
 * @param address 独立定位字段；可能带 tcp 前缀。
 * @param instance 驱动单独配置的实例。
 * @param port 驱动单独配置的端口。
 * @param target 已解析库名。
 * @param warnings 当前草稿提示。
 * @returns 可显示的 SQL Server 定位地址。
 */
function formatSqlServerAddress(
  address: string,
  instance: string,
  port: string,
  target: string,
  warnings: string[]
): string {
  if (!address) return ''
  const endpoint = address.replace(/^tcp:/i, '')
  const parts =
    /^(\[[\da-f:.]+\]|\(localdb\)|\(local\)|[a-z\d_.-]+)(?:\\([a-z\d_$-]+))?(?:[:,](\d+))?$/i.exec(
      endpoint
    )
  if (!parts) {
    warnings.push(INVALID_ADDRESS)
    return ''
  }
  const knownInstance =
    parts[2] && instance && parts[2].toLowerCase() !== instance.toLowerCase()
      ? ''
      : parts[2] || instance
  const knownPort = parts[3] && port && parts[3] !== port ? '' : parsePort(parts[3] || port)
  if (
    (instance && !knownInstance) ||
    (knownInstance && !/^[a-z\d_$-]+$/i.test(knownInstance)) ||
    ((parts[3] || port) && !knownPort) ||
    (target && !safeTarget(target))
  ) {
    warnings.push(INVALID_ADDRESS)
  }
  const host = parts[1].startsWith('(') ? parts[1] : formatCredentialAddress(parts[1])
  if (!host) {
    warnings.push(INVALID_ADDRESS)
    return ''
  }
  const named = knownInstance && /^[a-z\d_$-]+$/i.test(knownInstance) ? `\\${knownInstance}` : ''
  const explicitPort = knownPort ? `:${knownPort}` : ''
  return `${host}${named}${explicitPort}${safeTarget(target) ? `/${target}` : ''}`
}

/**
 * 从 SQL Server 驱动参数生成草稿，区分网络端点与本机 DSN 名称。
 * @param address JDBC 内嵌主机。
 * @param properties 驱动参数。
 * @param warnings 当前草稿提示。
 * @returns SQL Server 草稿。
 */
function sqlServerDraft(
  address: string,
  properties: Properties,
  warnings: string[]
): CredentialDraft {
  const server = readProperty(
    properties,
    ['server', 'server name', 'servername', 'address', 'addr', 'network address', 'data source'],
    warnings
  )
  const hostConflict = address && server && address.toLowerCase() !== server.toLowerCase()
  if (hostConflict) warnings.push(CONFLICT)
  const host = hostConflict ? '' : address || server
  const target = readProperty(properties, ['database', 'databasename', 'initial catalog'], warnings)
  const instance = readProperty(properties, ['instancename', 'instance name'], warnings)
  const port = readProperty(properties, ['port', 'portnumber'], warnings)
  const dsn = safeTarget(readProperty(properties, ['dsn'], warnings))
  const url = host
    ? formatSqlServerAddress(host, instance, port, target, warnings)
    : dsn
      ? `DSN ${dsn}`
      : ''
  const authentication = readProperty(
    properties,
    ['authentication', 'authenticationscheme'],
    warnings
  )
  const integrated =
    /^(?:true|yes|sspi)$/i.test(
      readProperty(
        properties,
        ['integratedsecurity', 'integrated security', 'trusted_connection'],
        warnings
      )
    ) || /^(?:activedirectoryintegrated|javakerberos|nativeauthentication)$/i.test(authentication)

  // 集成认证由系统凭据提供身份，不能误用连接串内可能被驱动忽略的密码。
  if (integrated) warnings.push('识别到 SQL Server 集成认证，请核对登录方式。')
  const username = integrated
    ? ''
    : readProperty(properties, ['user', 'userid', 'user id', 'uid', 'username'], warnings)
  const password = integrated ? '' : readProperty(properties, ['password', 'pwd'], warnings)
  // 结构化字段与已校验的定位地址共用同一来源，DSN 名称留在地址。
  return draft('SQL Server', url, username, password, target, warnings, {
    tls: /^(?:true|yes)$/i.test(readProperty(properties, ['encrypt'], []))
  })
}

/**
 * 识别通用或已知数据库的键值连接串。
 * @param text 已确认属于同一连接的键值文本。
 * @returns 解析结果；缺少连接串特征时为 null。
 */
function parseKeyValueDatabase(text: string): CredentialDraft | null {
  const explicit = /^(mysql|pgsql|sqlsrv):(?=[a-z_][\w .-]*\s*=)/i.exec(text)
  const input = explicit ? text.slice(explicit[0].length) : text
  if (!/^[a-z_][a-z\d_ .-]*\s*=/i.test(input)) return null

  const warnings: string[] = []
  // 预读驱动键时也遵循值边界，避免将密码内的分隔符误认为 ODBC 标记。
  const possibleDriver = /(?:^|;)\s*(?:driver|dsn)\s*=/i.test(input)
  const driverProbe = possibleDriver ? parseProperties(input, 'mixed', []) : null
  const driverProperty = Boolean(driverProbe?.has('driver') || driverProbe?.has('dsn'))
  const libpqPair =
    /^[a-z_][a-z\d_]*\s*=\s*(?:'(?:\\.|[^'\\])*'|(?:\\.|[^\s;'\\])+)\s+[a-z_][a-z\d_]*\s*=/i
  const syntax =
    !explicit && (libpqPair.test(input) || /^(?:service|dbname|hostaddr)\s*=[^;]*$/i.test(input))
      ? 'libpq'
      : driverProperty
        ? 'odbc'
        : 'ado'
  const properties = parseProperties(input, syntax, warnings)
  const hasAny = (keys: string[]): boolean => keys.some((key) => properties.has(key))
  const hostKeys = [
    'host',
    'hostaddr',
    'server',
    'data source',
    'address',
    'network address',
    'unix_socket'
  ]
  const targetKeys = ['dbname', 'database', 'databasename', 'initial catalog']
  const identityKeys = ['user', 'user id', 'username', 'uid', 'password', 'pwd']
  const sqlDriver = readProperty(properties, ['driver'], warnings)
  const server = readProperty(properties, ['server', 'data source'], warnings)
  const sqlServer =
    explicit?.[1].toLowerCase() === 'sqlsrv' ||
    /sql server|sql native client/i.test(sqlDriver) ||
    /^(?:tcp:|\(localdb\))/i.test(server) ||
    /^(?:\[[\da-f:.]+\]|[a-z\d_.-]+),\d{1,5}$/i.test(server) ||
    /\\/.test(server) ||
    hasAny([
      'initial catalog',
      'integrated security',
      'trusted_connection',
      'trustservercertificate'
    ])
  if (sqlServer) return sqlServerDraft('', properties, warnings)

  // 普通配置和值恰好含等号时，必须仍具有独立的地址及数据库/认证特征。
  const postgresql =
    explicit?.[1].toLowerCase() === 'pgsql' ||
    syntax === 'libpq' ||
    /postgresql/i.test(sqlDriver) ||
    hasAny(['ssl mode', 'search path', 'target session attributes'])
  const alias = readProperty(properties, ['service', 'dsn'], warnings)
  const validLocation =
    (hasAny(hostKeys) && (hasAny(targetKeys) || hasAny(identityKeys) || postgresql || explicit)) ||
    (alias && (postgresql || driverProperty)) ||
    (postgresql && hasAny(targetKeys))
  if (!validLocation) return null
  const kind =
    explicit?.[1].toLowerCase() === 'mysql' || /mysql/i.test(sqlDriver)
      ? 'MySQL'
      : /mariadb/i.test(sqlDriver)
        ? 'MariaDB'
        : postgresql
          ? 'PostgreSQL'
          : '数据库'
  const hosts = readProperty(properties, hostKeys, warnings)
  const ports = readProperty(properties, ['port', 'portnumber'], warnings)
  const target = readProperty(properties, targetKeys, warnings)
  const username = readProperty(properties, ['user', 'user id', 'username', 'uid'], warnings)
  const password = readProperty(properties, ['password', 'pwd'], warnings)
  const address = hosts
    ? formatCheckedAddress(hosts, ports, target, warnings)
    : safeTarget(alias)
      ? `DSN ${alias}`
      : ''
  return draft(kind, address, username, password, target || alias, warnings, {
    hosts,
    port: ports,
    tls: properties.has('ssl mode') || properties.get('sslmode') === 'require'
  })
}

/**
 * 提取 Go MySQL 驱动的 TCP 或 Unix DSN；网络标记前的密码无需 URL 解码。
 * @param text 一条独立连接串。
 * @returns Go MySQL 草稿，格式不匹配时为 null。
 */
function parseGoMysql(text: string): CredentialDraft | null {
  const match = /^(?:(.*)@)?(tcp|unix)\(([^()]*)\)\/([^?]*)(?:\?(.*))?$/s.exec(text)
  if (!match) return null
  const [, userInfo = '', , host, database] = match
  const separator = userInfo.indexOf(':')
  const warnings: string[] = []
  const username = separator < 0 ? userInfo : userInfo.slice(0, separator)
  const password = separator < 0 ? '' : userInfo.slice(separator + 1)
  const target = decodeField(database, warnings)
  return draft(
    'MySQL',
    formatCheckedAddress(host, '', target, warnings),
    username,
    password,
    target,
    warnings
  )
}

/**
 * 在 Oracle TNS 描述中提取完整且可校验的 ADDRESS 节点。
 * @param descriptor TNS DESCRIPTION 文本。
 * @param warnings 当前草稿提示。
 * @returns 主机列表和能确认的服务名或 SID。
 */
function parseOracleDescriptor(
  descriptor: string,
  warnings: string[]
): { hosts: string; target: string } {
  const nodes: string[] = []
  for (const match of descriptor.matchAll(/\(ADDRESS\s*=((?:\s*\([^()]*\))+)\s*\)/gi)) {
    const host = /\(HOST\s*=\s*([^()]*)\)/i.exec(match[1])?.[1].trim() ?? ''
    const port = /\(PORT\s*=\s*([^()]*)\)/i.exec(match[1])?.[1].trim() ?? ''
    const endpoint = formatCheckedAddress(host, port, '', warnings)
    if (endpoint) nodes.push(endpoint)
  }
  const targets = new Set(
    Array.from(descriptor.matchAll(/\((?:SERVICE_NAME|SID)\s*=\s*([^()]*)\)/gi), (match) =>
      match[1].trim()
    )
  )
  if (targets.size > 1) warnings.push(CONFLICT)
  if (!nodes.length) warnings.push(MALFORMED)
  return {
    hosts: nodes.join(','),
    target: targets.size === 1 ? (targets.values().next().value ?? '') : ''
  }
}

/**
 * 读取 Oracle JDBC 的 Easy Connect、SID、TNS 或 DESCRIPTION。
 * @param input JDBC Oracle 驱动标识后的内容。
 * @returns Oracle 草稿。
 */
function parseOracle(input: string): CredentialDraft {
  const warnings: string[] = []
  const separator = input.indexOf('@')
  const login = separator < 0 ? '' : input.slice(0, separator)
  const slash = login.indexOf('/')
  const username = slash < 0 ? login : login.slice(0, slash)
  const password = slash < 0 ? '' : login.slice(slash + 1)
  const connect = separator < 0 ? input : input.slice(separator + 1)
  let hosts = ''
  let target = ''

  // DESCRIPTION 每个节点分别校验；Easy Connect 的查询选项仅作为识别输入。
  if (/^\(\s*DESCRIPTION(?:_LIST)?\s*=/i.test(connect)) {
    ;({ hosts, target } = parseOracleDescriptor(connect, warnings))
  } else {
    const endpoint = connect.split('?')[0].replace(/^(?:tcps?:)?\/\//i, '')
    const sid = /^(\[[\da-f:.]+\]|[a-z\d_.-]+):(\d+):([a-z\d_.$-]+)$/i.exec(endpoint)
    if (sid) {
      hosts = `${sid[1]}:${sid[2]}`
      target = sid[3]
    } else if (safeTarget(endpoint)) {
      return draft('Oracle', `TNS ${endpoint}`, username, password, endpoint, warnings)
    } else {
      const location = endpoint.indexOf('/')
      hosts = decodeField(location < 0 ? endpoint : endpoint.slice(0, location), warnings)
      target = location < 0 ? '' : decodeField(endpoint.slice(location + 1), warnings)
    }
  }
  return draft(
    'Oracle',
    formatCheckedAddress(hosts, '', target, warnings),
    username,
    password,
    target,
    warnings
  )
}

/**
 * 解析 .NET StackExchange.Redis 逗号分隔连接串（例如 host:6379,password=...,defaultDatabase=0,ssl=true）。
 * @param text 单行候选文本。
 * @returns Redis 草稿，格式不匹配时返回 null。
 */
function parseStackExchangeRedis(text: string): CredentialDraft | null {
  if (/[\r\n;]/.test(text) || !text.includes(',')) return null
  const segments = text.split(',')
  const endpoints: string[] = []
  const options: Properties = new Map()
  const warnings: string[] = []
  let inOptions = false

  for (const rawSeg of segments) {
    const seg = rawSeg.trim()
    if (!seg) continue
    const eqIdx = seg.indexOf('=')
    if (eqIdx > 0 && !inOptions && /^[a-z][a-z\d_]*$/i.test(seg.slice(0, eqIdx).trim())) {
      inOptions = true
    } else if (eqIdx > 0 && !inOptions) {
      return null
    }

    if (!inOptions) {
      if (!parseNode(seg)) return null
      endpoints.push(seg)
    } else {
      if (eqIdx <= 0) return null
      const key = seg.slice(0, eqIdx).trim().toLowerCase()
      const val = seg.slice(eqIdx + 1)
      recordProperty(options, key, val)
    }
  }

  // 必须至少包含一个节点及显式 Redis 特征选项，避免误识别普通逗号列表。
  const redisKeys = [
    'password',
    'defaultdatabase',
    'abortconnect',
    'ssl',
    'user',
    'connecttimeout',
    'synctimeout',
    'channelprefix'
  ]
  if (!endpoints.length || !redisKeys.some((key) => options.has(key))) return null

  const hosts = endpoints.join(',')
  const username = readProperty(options, ['user'], warnings)
  const password = readProperty(options, ['password'], warnings)
  const rawDb = readProperty(options, ['defaultdatabase'], warnings)
  const target = rawDb && /^\d+$/.test(rawDb) ? rawDb : ''
  if (rawDb && !target) warnings.push(MALFORMED)
  const tls = /^(?:true|1)$/i.test(readProperty(options, ['ssl'], []))
  if (tls) warnings.push('识别到 Redis TLS 连接。')

  return draft(
    'Redis',
    formatCheckedAddress(hosts, '', target, warnings),
    username,
    password,
    target,
    warnings,
    { hosts, port: '', tls }
  )
}

/**
 * 拆分单行数据库 CLI 命令中的字面参数，不展开环境变量或处理管道组合。
 * @param line 命令行文本。
 * @returns 字面参数数组，包含不安全 shell 元字符或未闭合引号时返回 null。
 */
function tokenizeCliArgs(line: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  let quote = ''
  let active = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (quote === "'" && ch === "'" && line.slice(i, i + 4) === "'\\''") {
        current += "'"
        i += 3
      } else if (ch === quote) {
        quote = ''
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      active = true
      continue
    }
    if (/\s/.test(ch)) {
      if (active) tokens.push(current)
      current = ''
      active = false
      continue
    }
    if (/[;|&<>`\\]/.test(ch)) return null
    current += ch
    active = true
  }
  if (quote) return null
  if (active) tokens.push(current)
  return tokens
}

/**
 * 解析常见数据库和中间件 CLI 连接命令（mysql / redis-cli / psql / mongosh）。
 * @param text 单行命令行文本。
 * @returns 已识别的连接草稿；非支持的 CLI 命令时返回 null。
 */
function parseDatabaseCli(text: string): CredentialDraft | null {
  if (/[\r\n]/.test(text)) return null
  const tokens = tokenizeCliArgs(text.trim())
  if (!tokens || tokens.length < 2) return null

  let envPassword = ''
  let idx = 0
  while (idx < tokens.length && /^[A-Z_][A-Z0-9_]*=/.test(tokens[idx])) {
    const eq = tokens[idx].indexOf('=')
    if (tokens[idx].slice(0, eq) === 'PGPASSWORD') {
      envPassword = tokens[idx].slice(eq + 1)
    }
    idx++
  }

  const cmd = tokens[idx]?.toLowerCase()
  if (!cmd) return null
  const args = tokens.slice(idx + 1)
  if (!args.length) return null

  if (cmd === 'mongosh' || cmd === 'mongo') {
    const uriArg = args.find((arg) => /^mongodb(?:\+srv)?:\/\//i.test(arg))
    return uriArg ? parseDatabaseCredential(uriArg) : null
  }

  if (cmd === 'psql') {
    const uriArg = args.find((arg) => /^postgres(?:ql)?:\/\//i.test(arg))
    if (uriArg) return parseDatabaseCredential(uriArg)
    let host = ''
    let port = ''
    let username = ''
    let target = ''
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '-h' || a === '--host') host = args[++i] ?? host
      else if (a.startsWith('--host=')) host = a.slice(7)
      else if (a === '-p' || a === '--port') port = args[++i] ?? port
      else if (a.startsWith('--port=')) port = a.slice(7)
      else if (a === '-U' || a === '--username') username = args[++i] ?? username
      else if (a.startsWith('--username=')) username = a.slice(11)
      else if (a === '-d' || a === '--dbname') target = args[++i] ?? target
      else if (a.startsWith('--dbname=')) target = a.slice(9)
      else if (!a.startsWith('-') && !target) target = a
    }
    if (!host && !username && !target) return null
    const warnings: string[] = []
    return draft(
      'PostgreSQL',
      formatCheckedAddress(host || 'localhost', port, target, warnings),
      username,
      envPassword,
      target,
      warnings,
      { hosts: host || 'localhost', port }
    )
  }

  if (cmd === 'mysql' || cmd === 'mariadb') {
    const kind = cmd === 'mariadb' ? 'MariaDB' : 'MySQL'
    let host = ''
    let port = ''
    let username = ''
    let password = ''
    let target = ''
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '-h' || a === '--host') host = args[++i] ?? host
      else if (a.startsWith('-h') && a.length > 2) host = a.slice(2)
      else if (a.startsWith('--host=')) host = a.slice(7)
      else if (a === '-P' || a === '--port') port = args[++i] ?? port
      else if (a.startsWith('-P') && a.length > 2) port = a.slice(2)
      else if (a.startsWith('--port=')) port = a.slice(7)
      else if (a === '-u' || a === '--user') username = args[++i] ?? username
      else if (a.startsWith('-u') && a.length > 2) username = a.slice(2)
      else if (a.startsWith('--user=')) username = a.slice(7)
      else if (a.startsWith('-p') && a.length > 2) password = a.slice(2)
      else if (a.startsWith('--password=')) password = a.slice(11)
      else if (a === '-D' || a === '--database') target = args[++i] ?? target
      else if (a.startsWith('--database=')) target = a.slice(11)
      else if (!a.startsWith('-') && !target) target = a
    }
    if (!host && !username && !target) return null
    const warnings: string[] = []
    return draft(
      kind,
      formatCheckedAddress(host || 'localhost', port, target, warnings),
      username,
      password,
      target,
      warnings,
      { hosts: host || 'localhost', port }
    )
  }

  if (cmd === 'redis-cli') {
    const uriIdx = args.findIndex((arg) => arg === '-u')
    if (uriIdx >= 0 && args[uriIdx + 1]) {
      return parseDatabaseCredential(args[uriIdx + 1])
    }
    let host = ''
    let port = ''
    let username = ''
    let password = ''
    let target = ''
    let tls = false
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (a === '-h') host = args[++i] ?? host
      else if (a === '-p') port = args[++i] ?? port
      else if (a === '-a' || a === '--pass') password = args[++i] ?? password
      else if (a === '--user') username = args[++i] ?? username
      else if (a === '-n') target = args[++i] ?? target
      else if (a === '--tls') tls = true
    }
    if (!host && !password && !target) return null
    const warnings: string[] = []
    if (tls) warnings.push('识别到 Redis TLS 连接。')
    return draft(
      'Redis',
      formatCheckedAddress(host || 'localhost', port, target, warnings),
      username,
      password,
      target,
      warnings,
      { hosts: host || 'localhost', port, tls }
    )
  }

  return null
}

/**
 * 解析独立数据库连接值，不读取文件、不连接服务、不返回原始连接串。
 * @param text 已从剪贴板提取的一条数据库连接值。
 * @returns 已识别字段、定位地址与提示；格式不属于数据库时为 null。
 */
export function parseDatabaseCredential(text: string): CredentialDraft | null {
  const raw = text.trimStart()
  if (!raw || Buffer.byteLength(raw, 'utf8') > 16 * 1024) return null
  const value = raw.trimEnd()

  // JDBC SQL Server 与 Oracle 具有自己的语法，优先于通用 URI。
  const jdbcSqlServer = /^jdbc:sqlserver:\/\/([^;]*)(?:;([\s\S]*))?$/i.exec(value)
  if (jdbcSqlServer) {
    const warnings: string[] = []
    const properties = parseProperties(jdbcSqlServer[2] ?? '', 'jdbc', warnings)
    return sqlServerDraft(jdbcSqlServer[1], properties, warnings)
  }
  const oracle = /^jdbc:oracle:(?:thin|oci):([\s\S]*)$/i.exec(value)
  if (oracle) return parseOracle(oracle[1])
  const uri = /^((?:jdbc:)?[a-z][a-z\d+:-]*):\/\/([\s\S]*)$/i.exec(value)
  if (uri) return parseDatabaseUri(uri[1].toLowerCase(), uri[2])
  const shortPgJdbc = /^jdbc:postgresql:([a-z\d_.-]+)(?:\?(.*))?$/i.exec(value)
  if (shortPgJdbc)
    return parseDatabaseUri('jdbc:postgresql', `/${shortPgJdbc[1]}?${shortPgJdbc[2] ?? ''}`)

  return (
    parseGoMysql(value) ??
    parseStackExchangeRedis(value) ??
    parseDatabaseCli(value) ??
    parseKeyValueDatabase(raw)
  )
}
