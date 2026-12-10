import type {
  ConnectionCopyFormat,
  ConnectionSnippetPreview,
  VaultCategory,
  VaultConnectionInfo,
  VaultEnvironment,
  VaultItemSummary,
  VaultServiceEngine
} from './types'

/**
 * 引擎展示元信息与默认连接约束。
 */
export interface ServiceEngineMeta {
  engine: VaultServiceEngine
  label: string
  shortCode: string
  category: 'database' | 'middleware' | 'other'
  defaultPort: string
  targetLabel: string
  targetPlaceholder: string
}

export const SERVICE_ENGINE_META: Record<VaultServiceEngine, ServiceEngineMeta> = {
  postgresql: {
    engine: 'postgresql',
    label: 'PostgreSQL',
    shortCode: 'PG',
    category: 'database',
    defaultPort: '5432',
    targetLabel: '数据库名',
    targetPlaceholder: '例如：orders'
  },
  mysql: {
    engine: 'mysql',
    label: 'MySQL',
    shortCode: 'MY',
    category: 'database',
    defaultPort: '3306',
    targetLabel: '数据库名',
    targetPlaceholder: '例如：app_db'
  },
  mariadb: {
    engine: 'mariadb',
    label: 'MariaDB',
    shortCode: 'MA',
    category: 'database',
    defaultPort: '3306',
    targetLabel: '数据库名',
    targetPlaceholder: '例如：app_db'
  },
  sqlserver: {
    engine: 'sqlserver',
    label: 'SQL Server',
    shortCode: 'MS',
    category: 'database',
    defaultPort: '1433',
    targetLabel: '数据库名',
    targetPlaceholder: '例如：OrdersDb'
  },
  oracle: {
    engine: 'oracle',
    label: 'Oracle',
    shortCode: 'OR',
    category: 'database',
    defaultPort: '1521',
    targetLabel: '服务名 / SID',
    targetPlaceholder: '例如：ORCLPDB1'
  },
  mongodb: {
    engine: 'mongodb',
    label: 'MongoDB',
    shortCode: 'MG',
    category: 'database',
    defaultPort: '27017',
    targetLabel: '数据库名',
    targetPlaceholder: '例如：admin'
  },
  clickhouse: {
    engine: 'clickhouse',
    label: 'ClickHouse',
    shortCode: 'CH',
    category: 'database',
    defaultPort: '8123',
    targetLabel: '数据库名',
    targetPlaceholder: '例如：analytics'
  },
  dm: {
    engine: 'dm',
    label: '达梦 DM',
    shortCode: 'DM',
    category: 'database',
    defaultPort: '5236',
    targetLabel: '模式 / 库名',
    targetPlaceholder: '例如：SYSDBA'
  },
  kingbase: {
    engine: 'kingbase',
    label: '人大金仓',
    shortCode: 'KB',
    category: 'database',
    defaultPort: '54321',
    targetLabel: '数据库名',
    targetPlaceholder: '例如：kingbase'
  },
  redis: {
    engine: 'redis',
    label: 'Redis',
    shortCode: 'RD',
    category: 'middleware',
    defaultPort: '6379',
    targetLabel: 'DB 编号',
    targetPlaceholder: '例如：0'
  },
  rabbitmq: {
    engine: 'rabbitmq',
    label: 'RabbitMQ',
    shortCode: 'MQ',
    category: 'middleware',
    defaultPort: '5672',
    targetLabel: 'Virtual Host',
    targetPlaceholder: '例如：/'
  },
  kafka: {
    engine: 'kafka',
    label: 'Kafka',
    shortCode: 'KF',
    category: 'middleware',
    defaultPort: '9092',
    targetLabel: 'Topic / 集群名',
    targetPlaceholder: '例如：orders-events'
  },
  elasticsearch: {
    engine: 'elasticsearch',
    label: 'Elasticsearch',
    shortCode: 'ES',
    category: 'middleware',
    defaultPort: '9200',
    targetLabel: '索引 / 集群名',
    targetPlaceholder: '例如：logs-prod'
  },
  nacos: {
    engine: 'nacos',
    label: 'Nacos',
    shortCode: 'NC',
    category: 'middleware',
    defaultPort: '8848',
    targetLabel: 'Namespace ID',
    targetPlaceholder: '例如：public 或 prod-ns'
  },
  minio: {
    engine: 'minio',
    label: 'MinIO',
    shortCode: 'S3',
    category: 'middleware',
    defaultPort: '9000',
    targetLabel: 'Bucket 桶名',
    targetPlaceholder: '例如：attachments'
  },
  oss: {
    engine: 'oss',
    label: '阿里云 OSS',
    shortCode: 'OS',
    category: 'middleware',
    defaultPort: '',
    targetLabel: 'Bucket 桶名',
    targetPlaceholder: '例如：backups'
  },
  rocketmq: {
    engine: 'rocketmq',
    label: 'RocketMQ',
    shortCode: 'RQ',
    category: 'middleware',
    defaultPort: '9876',
    targetLabel: 'Namespace / Group',
    targetPlaceholder: '例如：DEFAULT_GROUP'
  },
  zookeeper: {
    engine: 'zookeeper',
    label: 'ZooKeeper',
    shortCode: 'ZK',
    category: 'middleware',
    defaultPort: '2181',
    targetLabel: '根路径',
    targetPlaceholder: '例如：/services'
  },
  harbor: {
    engine: 'harbor',
    label: 'Harbor',
    shortCode: 'HB',
    category: 'middleware',
    defaultPort: '',
    targetLabel: '项目空间',
    targetPlaceholder: '例如：library'
  },
  ssh: {
    engine: 'ssh',
    label: 'SSH',
    shortCode: 'SH',
    category: 'middleware',
    defaultPort: '22',
    targetLabel: '备注目标',
    targetPlaceholder: '可选'
  },
  other: {
    engine: 'other',
    label: '通用连接',
    shortCode: 'DB',
    category: 'other',
    defaultPort: '',
    targetLabel: '数据库 / 目标',
    targetPlaceholder: '例如：app_db'
  }
}

export const ENVIRONMENT_LABELS: Record<VaultEnvironment, string> = {
  '': '未指定',
  prod: '生产',
  staging: '预发',
  test: '测试',
  dev: '开发',
  local: '本地'
}

export const CONNECTION_COPY_FORMAT_LABELS: Record<ConnectionCopyFormat, string> = {
  dotnet: '.NET 连接串',
  'dotnet-json': '.NET JSON',
  'java-yaml': 'Java YAML',
  'jdbc-uri': 'JDBC / URI',
  cli: 'CLI 命令'
}

const DATABASE_ENGINES = new Set<VaultServiceEngine>([
  'postgresql',
  'mysql',
  'mariadb',
  'sqlserver',
  'oracle',
  'mongodb',
  'clickhouse',
  'dm',
  'kingbase'
])

const MIDDLEWARE_ENGINES = new Set<VaultServiceEngine>([
  'redis',
  'rabbitmq',
  'kafka',
  'elasticsearch',
  'nacos',
  'minio',
  'oss',
  'rocketmq',
  'zookeeper',
  'harbor',
  'ssh'
])

const MASK_PLACEHOLDER = '••••••••'

/**
 * 判断引擎是否属于数据库类别。
 * @param engine 服务引擎标识。
 * @returns 属于数据库返回 true。
 */
export function isDatabaseEngine(engine: VaultServiceEngine): boolean {
  return DATABASE_ENGINES.has(engine)
}

/**
 * 判断引擎是否属于中间件或基础设施类别。
 * @param engine 服务引擎标识。
 * @returns 属于中间件返回 true。
 */
export function isMiddlewareEngine(engine: VaultServiceEngine): boolean {
  return MIDDLEWARE_ENGINES.has(engine)
}

/**
 * 根据服务引擎映射推荐的密码箱条目分类。
 * @param engine 服务引擎标识。
 * @returns 推荐分类。
 */
export function categoryForEngine(engine: VaultServiceEngine): VaultCategory {
  if (isDatabaseEngine(engine)) return 'database'
  if (isMiddlewareEngine(engine)) return 'middleware'
  return 'other'
}

/**
 * 将解析器或用户输入的服务名称映射到标准引擎标识。
 * @param kind 解析得到的服务名称。
 * @returns 标准 VaultServiceEngine 值。
 */
export function mapKindToEngine(kind: string): VaultServiceEngine {
  const normalized = kind.trim().toLowerCase()
  if (!normalized) return 'other'
  if (normalized.includes('postgres') || normalized === 'pg' || normalized === 'pgsql')
    return 'postgresql'
  if (normalized.includes('mariadb')) return 'mariadb'
  if (normalized.includes('mysql')) return 'mysql'
  if (
    normalized.includes('sql server') ||
    normalized.includes('sqlserver') ||
    normalized === 'mssql' ||
    normalized === 'sqlsrv'
  )
    return 'sqlserver'
  if (normalized.includes('oracle')) return 'oracle'
  if (normalized.includes('mongo')) return 'mongodb'
  if (normalized.includes('clickhouse')) return 'clickhouse'
  if (normalized.includes('达梦') || normalized === 'dm' || normalized === 'dm8') return 'dm'
  if (normalized.includes('金仓') || normalized.includes('kingbase')) return 'kingbase'
  if (normalized.includes('redis')) return 'redis'
  if (normalized.includes('rabbit') || normalized.includes('amqp')) return 'rabbitmq'
  if (normalized.includes('kafka')) return 'kafka'
  if (normalized.includes('elastic') || normalized === 'es') return 'elasticsearch'
  if (normalized.includes('nacos')) return 'nacos'
  if (normalized.includes('minio')) return 'minio'
  if (normalized.includes('oss') || normalized.includes('alibaba')) return 'oss'
  if (normalized.includes('rocketmq')) return 'rocketmq'
  if (normalized.includes('zookeeper') || normalized === 'zk') return 'zookeeper'
  if (normalized.includes('harbor')) return 'harbor'
  if (normalized === 'ssh') return 'ssh'
  return 'other'
}

/**
 * 从上下文名称、环境前缀或标题中推断所属环境标识。
 * @param text 候选标题、profile 或环境变量前缀。
 * @returns 规范化的环境标识；无法确定时返回空串。
 */
export function inferEnvironment(text: string): VaultEnvironment {
  const value = text.trim()
  if (!value) return ''
  if (/(?:^|[\s._/-])(prod|production|prd)(?:$|[\s._/-])|生产|线上|正式/i.test(value)) {
    return 'prod'
  }
  if (/(?:^|[\s._/-])(staging|stage|pre|preview|gray|uat)(?:$|[\s._/-])|预发|灰度/i.test(value)) {
    return 'staging'
  }
  if (/(?:^|[\s._/-])(test|testing|qa|sit)(?:$|[\s._/-])|测试/i.test(value)) {
    return 'test'
  }
  if (/(?:^|[\s._/-])(dev|development)(?:$|[\s._/-])|开发/i.test(value)) {
    return 'dev'
  }
  if (/(?:^|[\s._/-])(local|localhost)(?:$|[\s._/-])|本地/i.test(value)) {
    return 'local'
  }
  return ''
}

/**
 * 将结构化连接信息拼装为列表与详情展示用的定位地址。
 * @param connection 结构化连接元数据。
 * @returns 可展示的连接定位地址。
 */
export function formatConnectionDisplayUrl(connection: VaultConnectionInfo): string {
  const host = connection.host.trim()
  const port = connection.port.trim()
  const database = connection.database.trim()
  if (!host) return database

  // 若主机已自带协议，仅在单节点无端口时补齐端口和目标路径。
  const webMatch = /^(https?:\/\/)([^/]+?)(\/.*)?$/i.exec(host)
  if (webMatch) {
    const authority = webMatch[2]
    const hasPort = /:\d+$/.test(authority) || /\]:\d+$/.test(authority)
    const nextAuthority = !hasPort && port ? `${authority}:${port}` : authority
    const suffix = database ? `/${database.replace(/^\/+/, '')}` : webMatch[3] || ''
    return `${webMatch[1]}${nextAuthority}${suffix}`
  }

  // 多节点或已内置端口的地址不再重复追加单端口。
  const multiNode = host.includes(',')
  const hasInlinePort =
    /(?:\]:\d+|[^:]:\d+)$/.test(host) || /^DSN\s+|^TNS\s+/i.test(host) || host.startsWith('/')
  const endpoint = !multiNode && !hasInlinePort && port ? `${host}:${port}` : host

  if (!database) return endpoint
  if (connection.engine === 'rabbitmq' && database === '/') return `${endpoint}/`
  return `${endpoint}/${database.replace(/^\/+/, '')}`
}

/**
 * 从普通 URL/显示地址中尽量拆出主机、端口和库名，供旧条目兼容与智能补全使用。
 * @param url 条目定位地址文本。
 * @param engine 当前或推断的服务引擎。
 * @returns 拆解后的主机、端口、库名与 TLS 提示。
 */
export function parseUrlToConnectionParts(
  url: string,
  engine: VaultServiceEngine
): Partial<VaultConnectionInfo> {
  const raw = url.trim()
  if (!raw) return {}

  const tls = /^(https|rediss|amqps):\/\//i.test(raw)
  const webMatch = /^(https?:\/\/)([^/?#]+)(?:\/([^?#]*))?/i.exec(raw)
  if (webMatch) {
    const authority = webMatch[2]
    const portMatch = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(authority)
    const host = portMatch
      ? `${webMatch[1]}${portMatch[1] ? `[${portMatch[1]}]` : portMatch[2]}`
      : `${webMatch[1]}${authority}`
    const port = portMatch ? portMatch[3] : ''
    const database = (webMatch[3] ?? '').replace(/^\/+/, '')
    return { host, port, database, tls }
  }

  const cleaned = raw.replace(/^[a-z][a-z\d+.-]*:\/\//i, '').split(/[?#]/)[0]
  const slashIndex = cleaned.indexOf('/')
  const authorityPart = slashIndex < 0 ? cleaned : cleaned.slice(0, slashIndex)
  const path = slashIndex < 0 ? '' : cleaned.slice(slashIndex + 1)
  // 旧版 SQL Server 显示地址可能以引擎标签结尾，该标签不是已填写的数据库名。
  const database = engine === 'sqlserver' && /^sql(?:[ +]|%20)*server$/i.test(path) ? '' : path

  if (authorityPart.includes(',')) {
    return { host: authorityPart, port: '', database, tls }
  }

  const ipv6Port = /^(\[[\da-fA-F:.]+\]):(\d+)$/.exec(authorityPart)
  if (ipv6Port) {
    return { host: ipv6Port[1], port: ipv6Port[2], database, tls }
  }

  const hostPort = /^([^:]+):(\d+)$/.exec(authorityPart)
  if (hostPort) {
    return { host: hostPort[1], port: hostPort[2], database, tls }
  }

  const defaultPort = SERVICE_ENGINE_META[engine]?.defaultPort ?? ''
  return { host: authorityPart, port: defaultPort, database, tls }
}

/**
 * 推导条目的有效连接元数据；支持兼容尚未写入 connection 字段的既有条目。
 * @param item 密码条目摘要或基础字段。
 * @returns 可用于生成连接配置的元数据，非连接型条目返回 null。
 */
export function resolveEffectiveConnection(
  item: Pick<VaultItemSummary, 'title' | 'url' | 'category' | 'connection'>
): VaultConnectionInfo | null {
  if (item.connection && item.connection.engine) {
    const engine = item.connection.engine
    const fallbackPort = item.connection.port || SERVICE_ENGINE_META[engine]?.defaultPort || ''
    return {
      engine,
      host: item.connection.host || '',
      port: item.connection.host?.includes(',') ? item.connection.port || '' : fallbackPort,
      database: item.connection.database || '',
      environment: item.connection.environment || inferEnvironment(item.title),
      tls: Boolean(item.connection.tls),
      extraParams: item.connection.extraParams || ''
    }
  }

  // 旧版条目或纯 URL 条目：按分类或标题/地址特征推断是否可生成连接配置。
  const titleHint = `${item.title} ${item.url}`
  let engine: VaultServiceEngine = 'other'
  if (/postgres|pg\b|5432/i.test(titleHint)) engine = 'postgresql'
  else if (/mariadb/i.test(titleHint)) engine = 'mariadb'
  else if (/mysql|3306/i.test(titleHint)) engine = 'mysql'
  else if (/sql\s*server|mssql|1433/i.test(titleHint)) engine = 'sqlserver'
  else if (/oracle|1521/i.test(titleHint)) engine = 'oracle'
  else if (/mongo|27017/i.test(titleHint)) engine = 'mongodb'
  else if (/redis|6379/i.test(titleHint)) engine = 'redis'
  else if (/rabbit|amqp|5672/i.test(titleHint)) engine = 'rabbitmq'
  else if (/kafka|9092/i.test(titleHint)) engine = 'kafka'
  else if (/elastic|9200/i.test(titleHint)) engine = 'elasticsearch'
  else if (/nacos|8848/i.test(titleHint)) engine = 'nacos'
  else if (/minio|9000/i.test(titleHint)) engine = 'minio'
  else if (/oss\b/i.test(titleHint)) engine = 'oss'
  else if (/clickhouse|8123/i.test(titleHint)) engine = 'clickhouse'
  else if (/达梦|\bdm\b|5236/i.test(titleHint)) engine = 'dm'
  else if (/金仓|kingbase|54321/i.test(titleHint)) engine = 'kingbase'
  else if (/rocketmq|9876/i.test(titleHint)) engine = 'rocketmq'
  else if (/zookeeper|2181/i.test(titleHint)) engine = 'zookeeper'
  else if (/harbor/i.test(titleHint)) engine = 'harbor'
  else if (/\bssh\b|:22(?:\/|$)/i.test(titleHint)) engine = 'ssh'

  if (engine === 'other' && item.category !== 'database' && item.category !== 'middleware') {
    return null
  }
  if (!item.url && engine === 'other') return null

  const parts = parseUrlToConnectionParts(item.url, engine)
  return {
    engine,
    host: parts.host ?? '',
    port: parts.port ?? SERVICE_ENGINE_META[engine].defaultPort,
    database: parts.database ?? '',
    environment: inferEnvironment(item.title),
    tls: Boolean(parts.tls),
    extraParams: ''
  }
}

/**
 * 为 ADO.NET 分号连接串安全转义字段值，防止密码中的分号或引号破坏结构。
 * @param value 原始字段值。
 * @returns 符合 ADO.NET 语法的字段值。
 */
export function escapeAdoNetValue(value: string): string {
  if (!value) return ''
  if (/[;"'\s]/.test(value) || value.startsWith('=') || value.endsWith('=')) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

/**
 * 判断文本中是否包含 C0 或 DEL 控制字符。
 * @param value 待检测字符串。
 * @returns 包含控制字符时返回 true。
 */
function hasControlCharacters(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    if (code < 32 || code === 127) return true
  }
  return false
}

/**
 * 为 YAML 1.2 / Spring Boot 安全编码标量值，避免特殊字符或纯数字密码被错误反序列化。
 * @param value 原始标量文本。
 * @returns 可直接写入 YAML 的安全标量文本。
 */
export function formatYamlScalar(value: string): string {
  if (value === '') return "''"
  if (hasControlCharacters(value)) {
    return JSON.stringify(value)
  }
  const needsQuote =
    value.trim() !== value ||
    /[:#@!&*?{}[\],|>%\\'"`-]/.test(value[0]) ||
    /[:#\t\r\n"'{}[\],&*!|>%@`]/.test(value) ||
    /^(?:true|false|yes|no|on|off|y|n|null|~|---|\.\.\.|[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|0x[\da-fA-F]+|0o[0-7]+)$/i.test(
      value
    )
  if (needsQuote) {
    return `'${value.replace(/'/g, "''")}'`
  }
  return value
}

/**
 * 对命令行参数进行安全单引号包裹（POSIX / 常用终端可安全复制）。
 * @param value 原始参数值。
 * @returns 转义后的参数文本。
 */
export function escapeShellArg(value: string): string {
  if (!value) return "''"
  if (/^[A-Za-z0-9_./:@-]+$/.test(value)) return value
  return `'${value.replace(/'/g, "'\\''")}'`
}

/**
 * 编码 URI 用户信息片段；脱敏占位符保持原样以便预览阅读。
 * @param value 原始账号或密码文本。
 * @param masked 是否处于脱敏预览态。
 * @returns 适合放入 URI 的凭据片段。
 */
function encodeUriCredential(value: string, masked: boolean): string {
  if (masked && value === MASK_PLACEHOLDER) return MASK_PLACEHOLDER
  return encodeURIComponent(value)
}

/**
 * 从连接信息提取主机端口文本（兼容多节点与无协议主机）。
 * @param conn 结构化连接信息。
 * @param defaultPort 当前引擎默认端口。
 * @returns 规范化的 host[:port] 文本。
 */
function buildAuthority(conn: VaultConnectionInfo, defaultPort: string): string {
  const rawHost = conn.host.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (!rawHost) return ''
  if (rawHost.includes(',') || /(?:\]:\d+|[^:]:\d+)$/.test(rawHost)) {
    return rawHost
  }
  const port = conn.port || defaultPort
  return port ? `${rawHost}:${port}` : rawHost
}

/**
 * 确保主机地址带有 http/https 协议前缀，供 Elasticsearch / MinIO / Nacos 使用。
 * @param conn 结构化连接信息。
 * @param defaultPort 默认端口。
 * @returns 完整 HTTP(S) URL。
 */
function buildHttpBaseUrl(conn: VaultConnectionInfo, defaultPort: string): string {
  const host = conn.host.trim()
  if (!host) return ''
  if (/^https?:\/\//i.test(host)) {
    const parsed = /^https?:\/\/([^/]+)/i.exec(host)
    if (parsed && !/:\d+$/.test(parsed[1]) && conn.port) {
      return host.replace(parsed[1], `${parsed[1]}:${conn.port}`)
    }
    return host.replace(/\/+$/, '')
  }
  const scheme = conn.tls ? 'https' : 'http'
  const authority = buildAuthority(conn, defaultPort)
  return authority ? `${scheme}://${authority}` : ''
}

/**
 * 合并用户指定的额外查询参数与默认参数，不重复拼接前导符号。
 * @param baseParams 默认查询参数列表。
 * @param extraParams 用户附加参数。
 * @param separator 键值连接分隔符（`&` 或 `;`）。
 * @returns 合并后的参数串（不含前导 `?` 或 `;`）。
 */
function mergeExtraQuery(baseParams: string[], extraParams: string, separator: '&' | ';'): string {
  const cleanedExtra = extraParams.trim().replace(/^[?&;]+/, '')
  const parts = [...baseParams.filter(Boolean)]
  if (cleanedExtra) parts.push(cleanedExtra)
  return parts.join(separator)
}

/**
 * 为 .NET appsettings.json 生成合法且语义清晰的 ConnectionStrings 键名。
 * @param item 条目摘要。
 * @param conn 结构化连接信息。
 * @returns PascalCase 键名（如 OrdersDbConnection）。
 */
function buildDotnetConnectionName(
  item: Pick<VaultItemSummary, 'title'>,
  conn: VaultConnectionInfo
): string {
  const candidate = conn.database || item.title || SERVICE_ENGINE_META[conn.engine].label
  const words = candidate
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return 'DefaultConnection'
  const pascal = words
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('')
    .slice(0, 48)
  return /^\d/.test(pascal) ? `Db${pascal}` : pascal
}

/**
 * 生成 .NET 扁平连接字符串（兼容 SqlClient / Npgsql / MySqlConnector / StackExchange.Redis 等）。
 * @param item 条目摘要。
 * @param conn 结构化连接信息。
 * @param password 明文或脱敏密码。
 * @param masked 是否为脱敏预览。
 * @returns 可直接使用的 .NET 连接串。
 */
function buildDotnetConnectionString(
  item: Pick<VaultItemSummary, 'username'>,
  conn: VaultConnectionInfo,
  password: string,
  masked: boolean
): string {
  const meta = SERVICE_ENGINE_META[conn.engine]
  const host = conn.host.replace(/^https?:\/\//i, '').replace(/\/+$/, '') || 'localhost'
  const port = conn.port || meta.defaultPort
  const user = item.username || ''
  const db = conn.database || ''
  const extra = conn.extraParams.trim().replace(/^[;?&]+/, '')
  const appendExtra = (base: string): string =>
    extra ? `${base}${extra.endsWith(';') ? extra : `${extra};`}` : base

  switch (conn.engine) {
    case 'sqlserver': {
      // SQL Server 端口使用逗号拼接在主机或实例后。
      const hasPort = /,\d+$/.test(host)
      const server = !hasPort && port ? `${host},${port}` : host
      const parts = [
        `Server=${escapeAdoNetValue(server)}`,
        db ? `Database=${escapeAdoNetValue(db)}` : '',
        user ? `User Id=${escapeAdoNetValue(user)}` : '',
        password ? `Password=${escapeAdoNetValue(password)}` : '',
        conn.tls ? 'Encrypt=True' : 'Encrypt=False',
        'TrustServerCertificate=True'
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
    case 'postgresql':
    case 'kingbase': {
      const parts = [
        `Host=${escapeAdoNetValue(host)}`,
        port ? `Port=${port}` : '',
        db ? `Database=${escapeAdoNetValue(db)}` : '',
        user ? `Username=${escapeAdoNetValue(user)}` : '',
        password ? `Password=${escapeAdoNetValue(password)}` : '',
        conn.tls ? 'SSL Mode=Require;Trust Server Certificate=true' : ''
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
    case 'mysql':
    case 'mariadb': {
      const parts = [
        `Server=${escapeAdoNetValue(host)}`,
        port ? `Port=${port}` : '',
        db ? `Database=${escapeAdoNetValue(db)}` : '',
        user ? `Uid=${escapeAdoNetValue(user)}` : '',
        password ? `Pwd=${escapeAdoNetValue(password)}` : '',
        'CharSet=utf8mb4',
        conn.tls ? 'SslMode=Required' : ''
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
    case 'oracle': {
      const authority = buildAuthority(conn, meta.defaultPort)
      const dataSource = db ? `${authority}/${db}` : authority
      const parts = [
        `Data Source=${escapeAdoNetValue(dataSource)}`,
        user ? `User Id=${escapeAdoNetValue(user)}` : '',
        password ? `Password=${escapeAdoNetValue(password)}` : ''
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
    case 'dm':
    case 'clickhouse': {
      const parts = [
        `Server=${escapeAdoNetValue(host)}`,
        port ? `Port=${port}` : '',
        db ? `Database=${escapeAdoNetValue(db)}` : '',
        user ? `User=${escapeAdoNetValue(user)}` : '',
        password ? `Password=${escapeAdoNetValue(password)}` : ''
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
    case 'mongodb':
      return buildUriString(item, conn, password, masked, false)
    case 'redis': {
      // StackExchange.Redis 标准逗号分隔连接串。
      const authority = buildAuthority(conn, meta.defaultPort)
      const parts = [
        authority,
        user ? `user=${user}` : '',
        password ? `password=${password}` : '',
        db && /^\d+$/.test(db) ? `defaultDatabase=${db}` : '',
        conn.tls ? 'ssl=true' : '',
        'abortConnect=false'
      ].filter(Boolean)
      if (extra) parts.push(extra.replace(/^,+/, ''))
      return parts.join(',')
    }
    case 'rabbitmq':
      return buildUriString(item, conn, password, masked, false)
    case 'kafka': {
      const authority = buildAuthority(conn, meta.defaultPort)
      const parts = [
        `BootstrapServers=${authority}`,
        conn.tls ? 'SecurityProtocol=SaslSsl' : user ? 'SecurityProtocol=SaslPlaintext' : '',
        user ? 'SaslMechanism=Plain' : '',
        user ? `SaslUsername=${escapeAdoNetValue(user)}` : '',
        password ? `SaslPassword=${escapeAdoNetValue(password)}` : ''
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
    case 'elasticsearch': {
      const uri = buildHttpBaseUrl(conn, meta.defaultPort)
      const parts = [
        `Node=${escapeAdoNetValue(uri)}`,
        user ? `Username=${escapeAdoNetValue(user)}` : '',
        password ? `Password=${escapeAdoNetValue(password)}` : ''
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
    case 'nacos': {
      const uri = buildHttpBaseUrl(conn, meta.defaultPort)
      const parts = [
        `ServerAddresses=${escapeAdoNetValue(uri)}`,
        db ? `Namespace=${escapeAdoNetValue(db)}` : '',
        user ? `UserName=${escapeAdoNetValue(user)}` : '',
        password ? `Password=${escapeAdoNetValue(password)}` : ''
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
    case 'minio':
    case 'oss': {
      const endpoint = conn.host || 'localhost:9000'
      const parts = [
        `Endpoint=${escapeAdoNetValue(endpoint)}`,
        db ? `Bucket=${escapeAdoNetValue(db)}` : '',
        user ? `AccessKey=${escapeAdoNetValue(user)}` : '',
        password ? `SecretKey=${escapeAdoNetValue(password)}` : '',
        `WithSSL=${conn.tls || /^https:\/\//i.test(endpoint) ? 'true' : 'false'}`
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
    case 'rocketmq': {
      const authority = buildAuthority(conn, meta.defaultPort)
      const parts = [
        `NameServer=${authority}`,
        user ? `AccessKey=${escapeAdoNetValue(user)}` : '',
        password ? `SecretKey=${escapeAdoNetValue(password)}` : ''
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
    case 'zookeeper':
      return buildAuthority(conn, meta.defaultPort)
    default: {
      const parts = [
        host ? `Host=${escapeAdoNetValue(host)}` : '',
        port ? `Port=${port}` : '',
        db ? `Database=${escapeAdoNetValue(db)}` : '',
        user ? `User=${escapeAdoNetValue(user)}` : '',
        password ? `Password=${escapeAdoNetValue(password)}` : ''
      ].filter(Boolean)
      return appendExtra(`${parts.join(';')};`)
    }
  }
}

/**
 * 生成 .NET appsettings.json 配置片段。
 * @param item 条目摘要。
 * @param conn 结构化连接信息。
 * @param password 明文或脱敏密码。
 * @param masked 是否为脱敏预览。
 * @returns 可直接粘贴到 appsettings.json 中的 JSON 片段。
 */
function buildDotnetJsonSnippet(
  item: Pick<VaultItemSummary, 'title' | 'username'>,
  conn: VaultConnectionInfo,
  password: string,
  masked: boolean
): string {
  const meta = SERVICE_ENGINE_META[conn.engine]
  const user = item.username || ''

  // 中间件（Kafka / Elasticsearch / MinIO / OSS / Nacos）同时输出常用强类型节点，便于 IOptions 绑定。
  if (conn.engine === 'minio' || conn.engine === 'oss') {
    const sectionName = conn.engine === 'minio' ? 'Minio' : 'AliyunOss'
    const payload = {
      [sectionName]: {
        Endpoint: conn.host || 'localhost:9000',
        AccessKey: user,
        SecretKey: password,
        Bucket: conn.database || '',
        UseSSL: conn.tls || /^https:\/\//i.test(conn.host)
      }
    }
    return JSON.stringify(payload, null, 2).slice(2, -2)
  }

  if (conn.engine === 'nacos') {
    const payload = {
      Nacos: {
        ServerAddresses: [buildHttpBaseUrl(conn, meta.defaultPort)],
        Namespace: conn.database || 'public',
        UserName: user,
        Password: password
      }
    }
    return JSON.stringify(payload, null, 2).slice(2, -2)
  }

  if (conn.engine === 'elasticsearch') {
    const payload = {
      Elasticsearch: {
        Uri: buildHttpBaseUrl(conn, meta.defaultPort),
        Username: user,
        Password: password
      }
    }
    return JSON.stringify(payload, null, 2).slice(2, -2)
  }

  if (conn.engine === 'kafka') {
    const payload = {
      Kafka: {
        BootstrapServers: buildAuthority(conn, meta.defaultPort),
        SecurityProtocol: conn.tls ? 'SaslSsl' : user ? 'SaslPlaintext' : 'Plaintext',
        SaslMechanism: user ? 'Plain' : '',
        SaslUsername: user,
        SaslPassword: password
      }
    }
    return JSON.stringify(payload, null, 2).slice(2, -2)
  }

  const keyName = buildDotnetConnectionName(item, conn)
  const connStr = buildDotnetConnectionString(item, conn, password, masked)
  const payload = {
    ConnectionStrings: {
      [keyName]: connStr
    }
  }
  return JSON.stringify(payload, null, 2).slice(2, -2)
}

/**
 * 生成 JDBC 或标准协议 URI 字符串。
 * @param item 条目摘要。
 * @param conn 结构化连接信息。
 * @param password 明文或脱敏密码。
 * @param masked 是否为脱敏预览。
 * @param preferJdbc 关系型数据库是否优先输出 JDBC URL。
 * @returns 完整的 JDBC URL 或标准 URI。
 */
function buildUriString(
  item: Pick<VaultItemSummary, 'username'>,
  conn: VaultConnectionInfo,
  password: string,
  masked: boolean,
  preferJdbc: boolean
): string {
  const meta = SERVICE_ENGINE_META[conn.engine]
  const authority = buildAuthority(conn, meta.defaultPort)
  const user = item.username || ''
  const db = conn.database || ''
  const encodedUser = user ? encodeUriCredential(user, masked) : ''
  const encodedPass = password ? encodeUriCredential(password, masked) : ''
  const authPrefix =
    encodedUser || encodedPass ? `${encodedUser}${encodedPass ? `:${encodedPass}` : ''}@` : ''

  if (preferJdbc) {
    switch (conn.engine) {
      case 'mysql': {
        const query = mergeExtraQuery(
          [
            'useUnicode=true',
            'characterEncoding=utf8',
            'serverTimezone=Asia/Shanghai',
            conn.tls ? 'useSSL=true' : 'useSSL=false'
          ],
          conn.extraParams,
          '&'
        )
        return `jdbc:mysql://${authority}/${db}${query ? `?${query}` : ''}`
      }
      case 'mariadb': {
        const query = mergeExtraQuery([conn.tls ? 'useSsl=true' : ''], conn.extraParams, '&')
        return `jdbc:mariadb://${authority}/${db}${query ? `?${query}` : ''}`
      }
      case 'postgresql': {
        const query = mergeExtraQuery([conn.tls ? 'sslmode=require' : ''], conn.extraParams, '&')
        return `jdbc:postgresql://${authority}/${db}${query ? `?${query}` : ''}`
      }
      case 'sqlserver': {
        const base = `jdbc:sqlserver://${authority}`
        const params = mergeExtraQuery(
          [
            db ? `databaseName=${db}` : '',
            conn.tls ? 'encrypt=true' : 'encrypt=false',
            'trustServerCertificate=true'
          ],
          conn.extraParams,
          ';'
        )
        return params ? `${base};${params}` : base
      }
      case 'oracle':
        return `jdbc:oracle:thin:@//${authority}/${db || 'ORCL'}`
      case 'dm':
        return `jdbc:dm://${authority}${db ? `/${db}` : ''}`
      case 'kingbase':
        return `jdbc:kingbase8://${authority}/${db}`
      case 'clickhouse':
        return `jdbc:clickhouse://${authority}/${db}`
      default:
        break
    }
  }

  switch (conn.engine) {
    case 'postgresql': {
      const query = mergeExtraQuery([conn.tls ? 'sslmode=require' : ''], conn.extraParams, '&')
      return `postgresql://${authPrefix}${authority}/${db}${query ? `?${query}` : ''}`
    }
    case 'mysql':
    case 'mariadb': {
      const scheme = conn.engine === 'mariadb' ? 'mariadb' : 'mysql'
      const query = mergeExtraQuery([], conn.extraParams, '&')
      return `${scheme}://${authPrefix}${authority}/${db}${query ? `?${query}` : ''}`
    }
    case 'mongodb': {
      const query = mergeExtraQuery(
        [db && db !== 'admin' && user ? 'authSource=admin' : '', conn.tls ? 'tls=true' : ''],
        conn.extraParams,
        '&'
      )
      return `mongodb://${authPrefix}${authority}/${db}${query ? `?${query}` : ''}`
    }
    case 'redis': {
      const scheme = conn.tls ? 'rediss' : 'redis'
      const dbPath = db && /^\d+$/.test(db) ? `/${db}` : ''
      return `${scheme}://${authPrefix}${authority}${dbPath}`
    }
    case 'rabbitmq': {
      const scheme = conn.tls ? 'amqps' : 'amqp'
      const vhost = db && db !== '/' ? `/${encodeURIComponent(db)}` : ''
      return `${scheme}://${authPrefix}${authority}${vhost}`
    }
    case 'ssh':
      return `ssh://${encodedUser ? `${encodedUser}@` : ''}${authority}`
    case 'elasticsearch':
    case 'nacos':
    case 'minio':
    case 'oss':
      return buildHttpBaseUrl(conn, meta.defaultPort)
    default:
      return buildUriString(item, conn, password, masked, true)
  }
}

/**
 * 生成可直接粘贴到 Java Spring Boot `application.yml` 中的 YAML 配置块。
 * @param item 条目摘要。
 * @param conn 结构化连接信息。
 * @param password 明文或脱敏密码。
 * @param masked 是否为脱敏预览。
 * @returns 格式规范、严格转义的 YAML 配置文本。
 */
function buildJavaYamlSnippet(
  item: Pick<VaultItemSummary, 'username'>,
  conn: VaultConnectionInfo,
  password: string,
  masked: boolean
): string {
  const meta = SERVICE_ENGINE_META[conn.engine]
  const user = item.username || ''
  const host = conn.host.replace(/^https?:\/\//i, '').replace(/\/+$/, '') || 'localhost'
  const port = conn.port || meta.defaultPort

  const driverMap: Partial<Record<VaultServiceEngine, string>> = {
    mysql: 'com.mysql.cj.jdbc.Driver',
    mariadb: 'org.mariadb.jdbc.Driver',
    postgresql: 'org.postgresql.Driver',
    sqlserver: 'com.microsoft.sqlserver.jdbc.SQLServerDriver',
    oracle: 'oracle.jdbc.OracleDriver',
    dm: 'dm.jdbc.driver.DmDriver',
    kingbase: 'com.kingbase8.Driver',
    clickhouse: 'com.clickhouse.jdbc.ClickHouseDriver'
  }

  const driver = driverMap[conn.engine]
  if (driver) {
    const jdbcUrl = buildUriString(item, conn, password, masked, true)
    const lines = [
      'spring:',
      '  datasource:',
      `    url: ${formatYamlScalar(jdbcUrl)}`,
      `    username: ${formatYamlScalar(user)}`,
      `    password: ${formatYamlScalar(password)}`,
      `    driver-class-name: ${driver}`
    ]
    return lines.join('\n')
  }

  if (conn.engine === 'mongodb') {
    const mongoUri = buildUriString(item, conn, password, masked, false)
    return ['spring:', '  data:', '    mongodb:', `      uri: ${formatYamlScalar(mongoUri)}`].join(
      '\n'
    )
  }

  if (conn.engine === 'redis') {
    const dbNum = /^\d+$/.test(conn.database) ? conn.database : '0'
    const lines = [
      'spring:',
      '  data:',
      '    redis:',
      `      host: ${formatYamlScalar(host)}`,
      `      port: ${port || '6379'}`,
      `      database: ${dbNum}`
    ]
    if (user) lines.push(`      username: ${formatYamlScalar(user)}`)
    if (password) lines.push(`      password: ${formatYamlScalar(password)}`)
    if (conn.tls) {
      lines.push('      ssl:', '        enabled: true')
    }
    return lines.join('\n')
  }

  if (conn.engine === 'rabbitmq') {
    const vhost = conn.database || '/'
    const lines = [
      'spring:',
      '  rabbitmq:',
      `    host: ${formatYamlScalar(host)}`,
      `    port: ${port || '5672'}`,
      `    username: ${formatYamlScalar(user)}`,
      `    password: ${formatYamlScalar(password)}`,
      `    virtual-host: ${formatYamlScalar(vhost)}`
    ]
    if (conn.tls) {
      lines.push('    ssl:', '      enabled: true')
    }
    return lines.join('\n')
  }

  if (conn.engine === 'kafka') {
    const authority = buildAuthority(conn, meta.defaultPort)
    const lines = ['spring:', '  kafka:', `    bootstrap-servers: ${formatYamlScalar(authority)}`]
    if (user || password || conn.tls) {
      const protocol = conn.tls ? 'SASL_SSL' : 'SASL_PLAINTEXT'
      const safeUser = user.replace(/"/g, '\\"')
      const safePass = password.replace(/"/g, '\\"')
      const jaas = `org.apache.kafka.common.security.plain.PlainLoginModule required username="${safeUser}" password="${safePass}";`
      lines.push(
        '    properties:',
        `      security.protocol: ${protocol}`,
        '      sasl.mechanism: PLAIN',
        `      sasl.jaas.config: ${formatYamlScalar(jaas)}`
      )
    }
    return lines.join('\n')
  }

  if (conn.engine === 'elasticsearch') {
    const uri = buildHttpBaseUrl(conn, meta.defaultPort)
    const lines = ['spring:', '  elasticsearch:', '    uris:', `      - ${formatYamlScalar(uri)}`]
    if (user) lines.push(`    username: ${formatYamlScalar(user)}`)
    if (password) lines.push(`    password: ${formatYamlScalar(password)}`)
    return lines.join('\n')
  }

  if (conn.engine === 'nacos') {
    const addr = buildAuthority(conn, meta.defaultPort)
    const lines = [
      'spring:',
      '  cloud:',
      '    nacos:',
      `      server-addr: ${formatYamlScalar(addr)}`
    ]
    if (user) lines.push(`      username: ${formatYamlScalar(user)}`)
    if (password) lines.push(`      password: ${formatYamlScalar(password)}`)
    if (conn.database) {
      lines.push('      config:', `        namespace: ${formatYamlScalar(conn.database)}`)
    }
    return lines.join('\n')
  }

  if (conn.engine === 'minio') {
    const lines = [
      'minio:',
      `  endpoint: ${formatYamlScalar(buildHttpBaseUrl(conn, meta.defaultPort))}`,
      `  access-key: ${formatYamlScalar(user)}`,
      `  secret-key: ${formatYamlScalar(password)}`
    ]
    if (conn.database) lines.push(`  bucket: ${formatYamlScalar(conn.database)}`)
    return lines.join('\n')
  }

  if (conn.engine === 'oss') {
    const lines = [
      'aliyun:',
      '  oss:',
      `    endpoint: ${formatYamlScalar(buildHttpBaseUrl(conn, meta.defaultPort))}`,
      `    access-key-id: ${formatYamlScalar(user)}`,
      `    access-key-secret: ${formatYamlScalar(password)}`
    ]
    if (conn.database) lines.push(`    bucket-name: ${formatYamlScalar(conn.database)}`)
    return lines.join('\n')
  }

  if (conn.engine === 'rocketmq') {
    const lines = [
      'rocketmq:',
      `  name-server: ${formatYamlScalar(buildAuthority(conn, meta.defaultPort))}`
    ]
    if (user) lines.push(`  access-key: ${formatYamlScalar(user)}`)
    if (password) lines.push(`  secret-key: ${formatYamlScalar(password)}`)
    return lines.join('\n')
  }

  if (conn.engine === 'zookeeper') {
    return [
      'zookeeper:',
      `  connect-string: ${formatYamlScalar(buildAuthority(conn, meta.defaultPort))}`
    ].join('\n')
  }

  return [
    'service:',
    `  url: ${formatYamlScalar(buildUriString(item, conn, password, masked, false))}`,
    `  username: ${formatYamlScalar(user)}`,
    `  password: ${formatYamlScalar(password)}`
  ].join('\n')
}

/**
 * 生成常用命令行客户端连接指令，方便在终端快速连接。
 * @param item 条目摘要。
 * @param conn 结构化连接信息。
 * @param password 明文或脱敏密码。
 * @param masked 是否为脱敏预览。
 * @returns 可直接运行的 CLI 命令字符串。
 */
function buildCliCommand(
  item: Pick<VaultItemSummary, 'username'>,
  conn: VaultConnectionInfo,
  password: string,
  masked: boolean
): string {
  const meta = SERVICE_ENGINE_META[conn.engine]
  const host =
    conn.host
      .split(',')[0]
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '') || 'localhost'
  const port = conn.port || meta.defaultPort
  const user = item.username || ''
  const db = conn.database || ''

  switch (conn.engine) {
    case 'mysql':
    case 'mariadb': {
      const parts = [
        'mysql',
        `-h ${escapeShellArg(host)}`,
        port ? `-P ${port}` : '',
        user ? `-u ${escapeShellArg(user)}` : '',
        password ? `-p${escapeShellArg(password)}` : '',
        db ? escapeShellArg(db) : ''
      ].filter(Boolean)
      return parts.join(' ')
    }
    case 'postgresql':
    case 'kingbase': {
      const prefix = password ? `PGPASSWORD=${escapeShellArg(password)} ` : ''
      const parts = [
        'psql',
        `-h ${escapeShellArg(host)}`,
        port ? `-p ${port}` : '',
        user ? `-U ${escapeShellArg(user)}` : '',
        db ? `-d ${escapeShellArg(db)}` : ''
      ].filter(Boolean)
      return `${prefix}${parts.join(' ')}`
    }
    case 'sqlserver': {
      const server = port ? `${host},${port}` : host
      const parts = [
        'sqlcmd',
        `-S ${escapeShellArg(server)}`,
        db ? `-d ${escapeShellArg(db)}` : '',
        user ? `-U ${escapeShellArg(user)}` : '',
        password ? `-P ${escapeShellArg(password)}` : '',
        '-C'
      ].filter(Boolean)
      return parts.join(' ')
    }
    case 'redis': {
      const parts = [
        'redis-cli',
        `-h ${escapeShellArg(host)}`,
        port ? `-p ${port}` : '',
        db && /^\d+$/.test(db) ? `-n ${db}` : '',
        user ? `--user ${escapeShellArg(user)}` : '',
        password ? `-a ${escapeShellArg(password)}` : '',
        conn.tls ? '--tls' : ''
      ].filter(Boolean)
      return parts.join(' ')
    }
    case 'mongodb':
      return `mongosh ${escapeShellArg(buildUriString(item, conn, password, masked, false))}`
    case 'ssh': {
      const target = user ? `${user}@${host}` : host
      return `ssh${port && port !== '22' ? ` -p ${port}` : ''} ${escapeShellArg(target)}`
    }
    case 'harbor': {
      const parts = [
        'docker login',
        escapeShellArg(conn.host || 'registry.example'),
        user ? `-u ${escapeShellArg(user)}` : '',
        password ? `-p ${escapeShellArg(password)}` : ''
      ].filter(Boolean)
      return parts.join(' ')
    }
    case 'elasticsearch':
    case 'nacos': {
      const url = buildHttpBaseUrl(conn, meta.defaultPort)
      const authFlag = user || password ? `-u ${escapeShellArg(`${user}:${password}`)} ` : ''
      return `curl -s ${authFlag}${escapeShellArg(url)}`
    }
    default:
      return buildUriString(item, conn, password, masked, true)
  }
}

/**
 * 按指定格式生成完整可用（或脱敏预览）的连接配置字符串。
 * @param item 密码条目摘要。
 * @param password 明文密码（脱敏模式下可为空）。
 * @param format 目标配置格式。
 * @param options 生成选项（maskSecret 为 true 时将非空密码替换为遮罩符）。
 * @returns 格式化后的连接配置文本；不支持该条目时返回空字符串。
 */
export function formatConnectionConfig(
  item: Pick<
    VaultItemSummary,
    'title' | 'username' | 'url' | 'category' | 'hasPassword' | 'connection'
  >,
  password: string,
  format: ConnectionCopyFormat,
  options: { maskSecret?: boolean } = {}
): string {
  const conn = resolveEffectiveConnection(item)
  if (!conn) return ''

  const masked = Boolean(options.maskSecret)
  const effectivePassword = masked
    ? item.hasPassword || password
      ? MASK_PLACEHOLDER
      : ''
    : password

  switch (format) {
    case 'dotnet':
      return buildDotnetConnectionString(item, conn, effectivePassword, masked)
    case 'dotnet-json':
      return buildDotnetJsonSnippet(item, conn, effectivePassword, masked)
    case 'java-yaml':
      return buildJavaYamlSnippet(item, conn, effectivePassword, masked)
    case 'jdbc-uri':
      return buildUriString(item, conn, effectivePassword, masked, isDatabaseEngine(conn.engine))
    case 'cli':
      return buildCliCommand(item, conn, effectivePassword, masked)
    default:
      return ''
  }
}

/**
 * 一次性生成条目支持的所有连接配置格式预览列表。
 * @param item 密码条目摘要。
 * @param password 明文密码（脱敏模式下可为空）。
 * @param options 生成选项。
 * @returns 各格式的预览数组；非连接条目返回空数组。
 */
export function buildConnectionPreviews(
  item: Pick<
    VaultItemSummary,
    'title' | 'username' | 'url' | 'category' | 'hasPassword' | 'connection'
  >,
  password: string,
  options: { maskSecret?: boolean } = {}
): ConnectionSnippetPreview[] {
  const conn = resolveEffectiveConnection(item)
  if (!conn) return []

  const formats: ConnectionCopyFormat[] = ['dotnet', 'dotnet-json', 'java-yaml', 'jdbc-uri', 'cli']
  return formats.map((format) => ({
    format,
    label: CONNECTION_COPY_FORMAT_LABELS[format],
    code: formatConnectionConfig(item, password, format, options)
  }))
}
