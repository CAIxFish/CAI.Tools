import { parseAllDocuments } from 'yaml'
import {
  categoryForEngine,
  inferEnvironment,
  mapKindToEngine,
  parseUrlToConnectionParts,
  SERVICE_ENGINE_META
} from './connectionFormat'
import {
  formatCredentialAddress,
  parseDatabaseCredential,
  type CredentialDraft
} from './parseDatabaseCredential'

export type { CredentialDraft } from './parseDatabaseCredential'

type Field = 'address' | 'host' | 'port' | 'target' | 'username' | 'password' | 'token' | 'env'
type Fields = Map<Field, Set<string>>
type RecordValue = Record<string, unknown>

interface CredentialGroup {
  kind: string
  fields: Fields
  initial?: CredentialDraft
  warnings?: string[]
  context?: string
  configuration?: boolean
  tls?: boolean
}

interface ParsedGroups {
  groups: CredentialGroup[]
  reason?: string
}

const TEXT_LIMIT = 64 * 1024
const VALUE_LIMIT = 16 * 1024
const DRAFT_LIMIT = 32
const NO_MATCH = '没有识别到可填充的连接信息，请检查剪贴板内容。'
const OSS_STS = '检测到 OSS STS 临时凭据，需要同时使用安全令牌和有效期。'
const VALUE_LIMIT_NOTICE = '单条连接信息超过 16 KiB，请缩小粘贴范围。'
const MULTIPLE_PROPERTIES = /(?:;|[\t ])[\t ]{0,8}[a-z][\w .-]{0,39}=/i
const UNSPECIFIED_KINDS = new Set(['密码条目', '数据库连接', '待确认凭据'])
const CONFIG_VARIABLE = /\$\{[\w.-]+\}/

const COMMON_KEYS = new Map<string, Field>([
  ['url', 'address'],
  ['uri', 'address'],
  ['uris', 'address'],
  ['address', 'address'],
  ['addresses', 'address'],
  ['endpoint', 'address'],
  ['connectionstring', 'address'],
  ['jdbcurl', 'address'],
  ['registry', 'address'],
  ['bootstrapservers', 'address'],
  ['serveraddr', 'address'],
  ['nameserver', 'address'],
  ['connectstring', 'address'],
  ['host', 'host'],
  ['hostname', 'host'],
  ['ip', 'host'],
  ['server', 'host'],
  ['port', 'port'],
  ['database', 'target'],
  ['dbname', 'target'],
  ['databasename', 'target'],
  ['initialcatalog', 'target'],
  ['db', 'target'],
  ['defaultdatabase', 'target'],
  ['vhost', 'target'],
  ['virtualhost', 'target'],
  ['namespace', 'target'],
  ['servicename', 'target'],
  ['bucket', 'target'],
  ['bucketname', 'target'],
  ['username', 'username'],
  ['user', 'username'],
  ['uid', 'username'],
  ['accesskey', 'username'],
  ['accesskeyid', 'username'],
  ['ak', 'username'],
  ['password', 'password'],
  ['pwd', 'password'],
  ['pass', 'password'],
  ['secretkey', 'password'],
  ['accesskeysecret', 'password'],
  ['secretaccesskey', 'password'],
  ['sk', 'password'],
  ['secret', 'password'],
  ['securitytoken', 'token'],
  ['ststoken', 'token'],
  ['env', 'env'],
  ['environment', 'env'],
  ['环境', 'env'],
  ['地址', 'address'],
  ['连接地址', 'address'],
  ['内网地址', 'address'],
  ['外网地址', 'address'],
  ['网址', 'address'],
  ['链接', 'address'],
  ['连接串', 'address'],
  ['仓库地址', 'address'],
  ['服务器', 'host'],
  ['主机', 'host'],
  ['主机名', 'host'],
  ['端口', 'port'],
  ['数据库', 'target'],
  ['数据库名', 'target'],
  ['库名', 'target'],
  ['虚拟主机', 'target'],
  ['命名空间', 'target'],
  ['服务名', 'target'],
  ['实例', 'target'],
  ['桶', 'target'],
  ['存储桶', 'target'],
  ['账号', 'username'],
  ['账户', 'username'],
  ['用户', 'username'],
  ['用户名', 'username'],
  ['机器人账号', 'username'],
  ['密码', 'password'],
  ['口令', 'password']
])

/**
 * 将配置字段名规范成便于匹配的形式。
 * @param key 来源字段名。
 * @returns 与大小写和常见分隔符无关的字段名。
 */
function fieldKey(key: string): string {
  return key.toLowerCase().replace(/[ ._-]/g, '')
}

/**
 * 收集同一来源的字段值，同时保留冲突以便提示。
 * @param fields 当前候选的字段集合。
 * @param field 可识别字段。
 * @param value 来源文本。
 * @returns 无返回值。
 */
function addField(fields: Fields, field: Field, value: string): void {
  const values = fields.get(field) ?? new Set<string>()
  values.add(value)
  fields.set(field, values)
}

/**
 * 读取配置中的单个标量值，不执行变量替换。
 * @param text 配置赋值符之后的文本。
 * @returns 标量文本，未闭合引号视为无效。
 */
function configValue(text: string): string | undefined {
  const value = text.trim()
  const quoted = /^(['"`])([\s\S]*)\1(?:[\t ]*#.*)?$/.exec(value)
  if (quoted) return quoted[2]
  if (/^['"`]/.test(value)) return undefined
  return value.split('#', 1)[0].trimEnd()
}

/**
 * 将普通对象限制为可读取的配置节点。
 * @param value 任意解析结果。
 * @returns 对象节点或 null。
 */
function configRecord(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : null
}

/**
 * 从结构化配置节点读取支持的标量与字符串列表字段。
 * @param node 单个配置节点。
 * @returns 候选字段集合。
 */
function recordFields(node: RecordValue): Fields {
  const fields: Fields = new Map()
  for (const [key, value] of Object.entries(node)) {
    const field = COMMON_KEYS.get(fieldKey(key))
    if (!field) continue
    if (typeof value === 'string') {
      addField(fields, field, value)
    } else if (typeof value === 'number' && (field === 'port' || field === 'target')) {
      addField(fields, field, String(value))
    } else if (
      field === 'address' &&
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((entry) => typeof entry === 'string')
    ) {
      addField(fields, field, value.join(','))
    }
  }
  return fields
}

/**
 * 检查结构化配置节点是否显式启用了 SSL/TLS。
 * @param node 配置对象节点。
 * @returns 显式启用 TLS 时返回 true。
 */
function hasTlsFlag(node: RecordValue): boolean {
  const ssl = configRecord(node.ssl)
  if (ssl?.enabled === true) return true
  return node.useSSL === true || node.UseSSL === true || node.withSSL === true || node.tls === true
}

const JSON_MIDDLEWARE_SECTIONS: Record<string, string> = {
  redis: 'Redis',
  rabbitmq: 'RabbitMQ',
  amqp: 'RabbitMQ',
  mongodb: 'MongoDB',
  mongo: 'MongoDB',
  kafka: 'Kafka',
  elasticsearch: 'Elasticsearch',
  es: 'Elasticsearch',
  minio: 'MinIO',
  nacos: 'Nacos',
  aliyunoss: '阿里云 OSS',
  oss: '阿里云 OSS',
  rocketmq: 'RocketMQ',
  zookeeper: 'ZooKeeper',
  database: '数据库连接'
}

/**
 * 从 JSON 对象读取 .NET、中间件、Harbor 与 OSS 的独立候选。
 * @param node JSON 顶层对象。
 * @returns 候选分组。
 */
function jsonGroups(node: RecordValue): CredentialGroup[] {
  const results: CredentialGroup[] = []

  const connections = Object.entries(node).find(([key]) => /^connectionstrings$/i.test(key))?.[1]
  const connectionMap = configRecord(connections)
  if (connectionMap) {
    for (const [label, connection] of Object.entries(connectionMap)) {
      if (typeof connection !== 'string') continue
      const fields: Fields = new Map()
      addField(fields, 'address', connection)
      results.push({
        kind: '数据库连接',
        fields,
        context: /^[\w.-]{1,40}$/.test(label) ? label : '',
        configuration: true
      })
    }
  }

  // 识别 .NET appsettings.json 中常见的强类型中间件配置节（Redis / RabbitMQ / MinIO / Kafka 等）。
  for (const [key, value] of Object.entries(node)) {
    const kind = JSON_MIDDLEWARE_SECTIONS[fieldKey(key)]
    const section = configRecord(value)
    if (!kind || !section) continue
    const sectionFields = recordFields(section)
    if (sectionFields.size > 0) {
      results.push({
        kind,
        fields: sectionFields,
        configuration: true,
        tls: hasTlsFlag(section)
      })
    }
  }

  if (results.length > 0) return results

  const fields = recordFields(node)
  const keys = Object.keys(node).map(fieldKey)
  if (keys.includes('accesskeyid') && keys.includes('accesskeysecret')) {
    return [{ kind: '阿里云 OSS', fields }]
  }

  // 检查机器人名称特征，避免把通用 name/secret 文本误报为 Harbor。
  const name = node.name
  const secret = node.secret
  if (typeof name === 'string' && typeof secret === 'string') {
    addField(fields, 'username', name)
    return [
      /^robot\$/i.test(name)
        ? { kind: 'Harbor', fields }
        : { kind: '待确认凭据', fields, warnings: ['请核对凭据所属服务。'] }
    ]
  }
  return []
}

/**
 * 判断文本是否符合结构化 YAML 配置文件特征（避免将普通中文键值对误按 YAML 处理）。
 * @param text 原始输入文本。
 * @returns 具备 YAML 区块特征时返回 true。
 */
function isYamlCandidate(text: string): boolean {
  return /(?:^|\n)[ \t]*(?:spring|redis|rabbitmq|minio|aliyun|oss|nacos|kafka|elasticsearch|rocketmq|zookeeper|mysql|postgresql|postgres|mongodb|sqlserver|oracle|datasource)\s*:[ \t]*(?:#[^\r\n]*)?\r?\n/i.test(
    text
  )
}

/**
 * 从 Spring Kafka 的 sasl.jaas.config 字面配置中提取账号密码。
 * @param jaas JAAS 配置文本。
 * @param fields 目标字段集合。
 * @returns 无返回值。
 */
function extractKafkaJaas(jaas: string, fields: Fields): void {
  const user = /username\s*=\s*"([^"]*)"|username\s*=\s*'([^']*)'/i.exec(jaas)
  const pass = /password\s*=\s*"([^"]*)"|password\s*=\s*'([^']*)'/i.exec(jaas)
  const usernameVal = user?.[1] ?? user?.[2]
  const passwordVal = pass?.[1] ?? pass?.[2]
  if (usernameVal !== undefined) addField(fields, 'username', usernameVal)
  if (passwordVal !== undefined) addField(fields, 'password', passwordVal)
}

/**
 * 从单个 YAML 文档提取 Spring Boot 数据源及常见中间件配置组。
 * @param node YAML 文档根节点。
 * @returns 隔离后的候选分组列表。
 */
function extractYamlDocumentGroups(node: RecordValue): CredentialGroup[] {
  const groups: CredentialGroup[] = []
  const spring = configRecord(node.spring)
  const activation = configRecord(configRecord(spring?.config)?.activate)
  const profileRaw = activation?.['on-profile'] ?? configRecord(spring?.profiles)?.active
  const profile =
    typeof profileRaw === 'string' && /^[\w.-]{1,40}$/.test(profileRaw) ? profileRaw : ''

  if (spring) {
    const source = configRecord(spring.datasource)
    if (source) {
      const dynamic = configRecord(configRecord(source.dynamic)?.datasource)
      if (dynamic) {
        for (const [dsName, dsNode] of Object.entries(dynamic)) {
          const rec = configRecord(dsNode)
          if (!rec) continue
          const dsFields = recordFields(rec)
          if (dsFields.size === 0) continue
          const ctx = [profile, /^[\w.-]{1,40}$/.test(dsName) ? dsName : '']
            .filter(Boolean)
            .join(' · ')
          groups.push({
            kind: '数据库连接',
            fields: dsFields,
            configuration: true,
            context: ctx,
            tls: hasTlsFlag(rec)
          })
        }
      } else {
        const directFields = recordFields(source)
        if (directFields.size > 0) {
          groups.push({
            kind: '数据库连接',
            fields: directFields,
            configuration: true,
            context: profile,
            tls: hasTlsFlag(source)
          })
        } else {
          // 兼容 spring.datasource.master / slave 等多数据源子对象。
          for (const [dsName, dsNode] of Object.entries(source)) {
            const rec = configRecord(dsNode)
            if (!rec) continue
            const dsFields = recordFields(rec)
            if (dsFields.size === 0) continue
            const ctx = [profile, /^[\w.-]{1,40}$/.test(dsName) ? dsName : '']
              .filter(Boolean)
              .join(' · ')
            groups.push({
              kind: '数据库连接',
              fields: dsFields,
              configuration: true,
              context: ctx,
              tls: hasTlsFlag(rec)
            })
          }
        }
      }
    }

    const redisNode = configRecord(configRecord(spring.data)?.redis) ?? configRecord(spring.redis)
    if (redisNode) {
      const fields = recordFields(redisNode)
      if (fields.size > 0) {
        groups.push({
          kind: 'Redis',
          fields,
          configuration: true,
          context: profile,
          tls: hasTlsFlag(redisNode)
        })
      }
    }

    const rabbitNode = configRecord(spring.rabbitmq)
    if (rabbitNode) {
      const fields = recordFields(rabbitNode)
      if (fields.size > 0) {
        groups.push({
          kind: 'RabbitMQ',
          fields,
          configuration: true,
          context: profile,
          tls: hasTlsFlag(rabbitNode)
        })
      }
    }

    const mongoNode = configRecord(configRecord(spring.data)?.mongodb)
    if (mongoNode) {
      const fields = recordFields(mongoNode)
      if (fields.size > 0) {
        groups.push({
          kind: 'MongoDB',
          fields,
          configuration: true,
          context: profile,
          tls: hasTlsFlag(mongoNode)
        })
      }
    }

    const esNode = configRecord(spring.elasticsearch)
    if (esNode) {
      const fields = recordFields(esNode)
      if (fields.size > 0) {
        groups.push({
          kind: 'Elasticsearch',
          fields,
          configuration: true,
          context: profile,
          tls: hasTlsFlag(esNode)
        })
      }
    }

    const kafkaNode = configRecord(spring.kafka)
    if (kafkaNode) {
      const fields = recordFields(kafkaNode)
      const props = configRecord(kafkaNode.properties)
      const jaas = props?.['sasl.jaas.config']
      if (typeof jaas === 'string') extractKafkaJaas(jaas, fields)
      const protocol = props?.['security.protocol']
      const tls = typeof protocol === 'string' && /ssl/i.test(protocol)
      if (fields.size > 0) {
        groups.push({ kind: 'Kafka', fields, configuration: true, context: profile, tls })
      }
    }

    const nacosNode = configRecord(configRecord(spring.cloud)?.nacos)
    if (nacosNode) {
      const fields = recordFields(nacosNode)
      for (const subKey of ['config', 'discovery']) {
        const sub = configRecord(nacosNode[subKey])
        if (!sub) continue
        for (const [k, vals] of recordFields(sub)) {
          for (const v of vals) addField(fields, k, v)
        }
      }
      if (fields.size > 0) {
        groups.push({ kind: 'Nacos', fields, configuration: true, context: profile })
      }
    }
  }

  // 支持独立顶层数据库或中间件 YAML 片段（如单独复制的 minio / nacos / redis / mysql 配置块）。
  const topLevelKinds: Array<[string, string]> = [
    ['redis', 'Redis'],
    ['rabbitmq', 'RabbitMQ'],
    ['minio', 'MinIO'],
    ['nacos', 'Nacos'],
    ['kafka', 'Kafka'],
    ['elasticsearch', 'Elasticsearch'],
    ['rocketmq', 'RocketMQ'],
    ['zookeeper', 'ZooKeeper'],
    ['mysql', 'MySQL'],
    ['postgresql', 'PostgreSQL'],
    ['postgres', 'PostgreSQL'],
    ['mongodb', 'MongoDB'],
    ['sqlserver', 'SQL Server'],
    ['oracle', 'Oracle'],
    ['datasource', '数据库连接']
  ]
  for (const [key, kind] of topLevelKinds) {
    const rec = configRecord(node[key])
    if (!rec) continue
    const fields = recordFields(rec)
    if (fields.size > 0) {
      groups.push({
        kind,
        fields,
        configuration: true,
        context: profile,
        tls: hasTlsFlag(rec)
      })
    }
  }

  const ossNode = configRecord(configRecord(node.aliyun)?.oss) ?? configRecord(node.oss)
  if (ossNode) {
    const fields = recordFields(ossNode)
    if (fields.size > 0) {
      groups.push({ kind: '阿里云 OSS', fields, configuration: true, context: profile })
    }
  }

  return groups
}

/**
 * 从 JSON 或 Spring / 中间件 YAML 文档读取独立的候选，限制 YAML 别名展开。
 * @param text 剪贴板文本。
 * @returns 已匹配结构化输入时返回分组，否则返回 null。
 */
function structuredGroups(text: string): ParsedGroups | null {
  if (/^\s*\{/.test(text)) {
    try {
      const [document, ...extra] = parseAllDocuments(text)
      if (!document || extra.length || document.errors.length) return { groups: [] }
      const node = configRecord(document.toJS({ maxAliasCount: 0 }))
      return { groups: node ? jsonGroups(node) : [] }
    } catch {
      return { groups: [] }
    }
  }
  if (!isYamlCandidate(text)) return null
  try {
    const groups = parseAllDocuments(text).flatMap((document) => {
      if (document.errors.length) return []
      const node = configRecord(document.toJS({ maxAliasCount: 0 }))
      return node ? extractYamlDocumentGroups(node) : []
    })
    return groups.length > 0 ? { groups } : null
  } catch {
    return null
  }
}

/**
 * 确定 .env 或 Spring 属性属于哪个连接，环境前后缀参与分组。
 * @param key 赋值左侧的字段名。
 * @returns 字段、服务类型及分组键，未识别时返回 null。
 */
function scopedKey(key: string): { group: string; kind: string; field: Field } | null {
  const dynamicDs = /^spring\.datasource\.dynamic\.datasource\.([^.]+)\.(.+)$/i.exec(key)
  if (dynamicDs) {
    const field = COMMON_KEYS.get(fieldKey(dynamicDs[2]))
    return field ? { group: `spring.datasource.${dynamicDs[1]}`, kind: '数据库连接', field } : null
  }
  const spring = /^spring\.datasource\.(.+)$/i.exec(key)
  if (spring) {
    const field = COMMON_KEYS.get(fieldKey(spring[1]))
    return field ? { group: 'spring.datasource', kind: '数据库连接', field } : null
  }
  const springRedis = /^spring\.(?:data\.)?redis\.(.+)$/i.exec(key)
  if (springRedis) {
    const field = COMMON_KEYS.get(fieldKey(springRedis[1]))
    return field ? { group: 'spring.redis', kind: 'Redis', field } : null
  }
  const springRabbit = /^spring\.rabbitmq\.(.+)$/i.exec(key)
  if (springRabbit) {
    const field = COMMON_KEYS.get(fieldKey(springRabbit[1]))
    return field ? { group: 'spring.rabbitmq', kind: 'RabbitMQ', field } : null
  }
  const springMongo = /^spring\.data\.mongodb\.(.+)$/i.exec(key)
  if (springMongo) {
    const field = COMMON_KEYS.get(fieldKey(springMongo[1]))
    return field ? { group: 'spring.mongodb', kind: 'MongoDB', field } : null
  }
  const springEs = /^spring\.elasticsearch\.(.+)$/i.exec(key)
  if (springEs) {
    const field = COMMON_KEYS.get(fieldKey(springEs[1]))
    return field ? { group: 'spring.elasticsearch', kind: 'Elasticsearch', field } : null
  }
  const springKafka = /^spring\.kafka\.(.+)$/i.exec(key)
  if (springKafka) {
    const field = COMMON_KEYS.get(fieldKey(springKafka[1]))
    return field ? { group: 'spring.kafka', kind: 'Kafka', field } : null
  }
  const springNacos = /^spring\.cloud\.nacos\.(?:(?:config|discovery)\.)?(.+)$/i.exec(key)
  if (springNacos) {
    const field = COMMON_KEYS.get(fieldKey(springNacos[1]))
    return field ? { group: 'spring.nacos', kind: 'Nacos', field } : null
  }
  const pg = /^PG(HOST|PORT|DATABASE|USER|PASSWORD)$/i.exec(key)
  if (pg) {
    const field = COMMON_KEYS.get(fieldKey(pg[1]))!
    return { group: 'PG', kind: 'PostgreSQL', field }
  }
  const prefix =
    /^(.+?)[_-](CONNECTION_STRING|BOOTSTRAP_SERVERS|SERVER_ADDR|NAME_SERVER|ACCESS_KEY_SECRET|SECRET_ACCESS_KEY|ACCESS_KEY_ID|SECURITY_TOKEN|STS_TOKEN|ACCESS_KEY|SECRET_KEY|VIRTUAL_HOST|DEFAULT_DATABASE|NAMESPACE|HOSTNAME|USERNAME|PASSWORD|DATABASE|ENDPOINT|REGISTRY|DBNAME|ADDRESS|SECRET|TOKEN|BUCKET|VHOST|PORT|HOST|USER|PASS|PWD|URI|URL|DB)$/i.exec(
      key
    )
  if (!prefix) return null
  const group = prefix[1].toUpperCase()
  const service =
    /(?:^|[_-])(ALIBABA_CLOUD|OSS|HARBOR|SSH|REDIS|POSTGRESQL|POSTGRES|PG|MYSQL|MARIADB|SQLSERVER|MSSQL|ORACLE|MONGODB|MONGO|RABBITMQ|AMQP|KAFKA|ELASTICSEARCH|ES|NACOS|MINIO|ROCKETMQ|ZOOKEEPER|ZK|CLICKHOUSE|KINGBASE|DM|DATABASE|DB)(?:[_-]|$)/.exec(
      group
    )?.[1]
  if (!service) return null

  const kind =
    {
      ALIBABA_CLOUD: '阿里云 OSS',
      OSS: '阿里云 OSS',
      HARBOR: 'Harbor',
      SSH: 'SSH',
      REDIS: 'Redis',
      POSTGRESQL: 'PostgreSQL',
      POSTGRES: 'PostgreSQL',
      PG: 'PostgreSQL',
      MYSQL: 'MySQL',
      MARIADB: 'MariaDB',
      SQLSERVER: 'SQL Server',
      MSSQL: 'SQL Server',
      ORACLE: 'Oracle',
      MONGODB: 'MongoDB',
      MONGO: 'MongoDB',
      RABBITMQ: 'RabbitMQ',
      AMQP: 'RabbitMQ',
      KAFKA: 'Kafka',
      ELASTICSEARCH: 'Elasticsearch',
      ES: 'Elasticsearch',
      NACOS: 'Nacos',
      MINIO: 'MinIO',
      ROCKETMQ: 'RocketMQ',
      ZOOKEEPER: 'ZooKeeper',
      ZK: 'ZooKeeper',
      CLICKHOUSE: 'ClickHouse',
      KINGBASE: '人大金仓',
      DM: '达梦 DM',
      DATABASE: '数据库连接',
      DB: '数据库连接'
    }[service] ?? '数据库连接'
  const attribute = fieldKey(prefix[2])
  const field =
    attribute === 'token' && kind === '阿里云 OSS' ? 'token' : COMMON_KEYS.get(attribute)
  return field ? { group, kind, field } : null
}

/**
 * 解码 Spring properties 的转义，按配置语法保留内联井号和尾随空格。
 * @param value 配置分隔符之后的文本。
 * @returns 解码后的属性值。
 */
function springValue(value: string): string {
  const escapes = new Map([
    ['t', '\t'],
    ['r', '\r'],
    ['n', '\n'],
    ['f', '\f']
  ])
  return value.replace(/\\(u[\da-fA-F]{4}|.)/g, (_match, token: string) =>
    token.length === 5
      ? String.fromCharCode(Number.parseInt(token.slice(1), 16))
      : (escapes.get(token) ?? token)
  )
}

/**
 * 提取 .env、Spring properties 和 ossutil 配置中的候选。
 * @param text 剪贴板文本。
 * @returns 匹配到明确配置标识时返回独立分组。
 */
function assignmentGroups(text: string): ParsedGroups | null {
  const groups = new Map<string, CredentialGroup>()
  const ossSections = new Map<string, { fields: Fields; accessPair: boolean }>()
  const standalone: string[] = []
  let section = ''

  const lines = text.split(/\r?\n/)
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const heading = /^\s*\[([^\]\r\n]+)\]\s*$/.exec(line)
    if (heading) {
      section = heading[1]
      continue
    }
    const assignment = /^\s*(?:export\s+)?([A-Za-z][\w. -]*?)\s*=\s*(.*)$/.exec(line)
    if (!assignment) {
      standalone.push(line)
      continue
    }
    const [, key] = assignment
    let raw = assignment[2]
    const scoped = scopedKey(key)
    let value: string | undefined
    if (scoped?.group === 'spring.datasource') {
      value = springValue(raw)
    } else {
      value = configValue(raw)
      // 引号内的下一行仍属于当前值，避免把其中的伪赋值拆成另一组凭据。
      if (value === undefined) {
        const start = index
        const quote = raw.trimStart()[0]
        const delimiter = new RegExp(`${quote}[\\t ]*(?:#.*)?$`)
        while (index + 1 < lines.length && !delimiter.test(lines[++index])) {
          // 只跟踪结束分隔符，避免重复扫描已读取的多行值。
        }
        raw = [raw, ...lines.slice(start + 1, index + 1)].join('\n')
        value = configValue(raw)
      }
    }
    if (scoped) {
      const id = `${section}\0${scoped.group}`
      const environment =
        /(?:^|[_-])(DEV|DEVELOPMENT|TEST|STAGING|PREVIEW|LOCAL|PROD|PRODUCTION)(?:[_-]|$)/.exec(
          scoped.group
        )?.[1]
      const group = groups.get(id) ?? {
        kind: scoped.kind,
        fields: new Map(),
        context: environment,
        configuration: true
      }
      if (value !== undefined) addField(group.fields, scoped.field, value)
      groups.set(id, group)
      continue
    }

    // 只有出现 OSS 专用凭据名时，才把无命名空间的 INI 字段解释为 OSS。
    const normalized = fieldKey(key)
    const attribute = COMMON_KEYS.get(normalized)
    if (MULTIPLE_PROPERTIES.test(assignment[2])) standalone.push(line)
    if (!attribute) continue
    const oss = ossSections.get(section) ?? { fields: new Map(), accessPair: false }
    if (value !== undefined) addField(oss.fields, attribute, value)
    oss.accessPair ||= /^(ak|sk|accesskeyid|accesskeysecret)$/.test(normalized)
    ossSections.set(section, oss)
  }

  const candidates = [
    ...groups.values(),
    ...Array.from(ossSections.values()).flatMap(({ accessPair, fields }) =>
      accessPair ? [{ kind: '阿里云 OSS', fields, configuration: true }] : []
    )
  ]
  if (!candidates.length) return null

  // 不把无作用域的连接串与环境变量组拼接，独立显示后由用户选择。
  const independent = standalone.flatMap((line): CredentialGroup[] => {
    const initial = directDraft(line.trim())
    return initial ? [{ kind: initial.kind, fields: new Map(), initial }] : []
  })
  return { groups: [...candidates, ...independent] }
}

/**
 * 从显式 Web 地址提取可展示的主机，并附加独立提供的定位字段。
 * @param value 用户粘贴的地址。
 * @param port 独立声明的端口。
 * @param target 独立声明的目标。
 * @returns 稳定的 Web 地址或空字符串。
 */
function webAddress(value: string, port: string, target: string): string {
  const match = /^(https?):\/\/([^/\s,?#]+)(?:\/[^\s?#]*)?$/i.exec(value)
  if (!match) return ''
  const host = formatCredentialAddress(match[2], port, target)
  return host ? `${match[1].toLowerCase()}://${host}` : ''
}

/**
 * 将普通服务的定位符加工成安全的可搜索地址。
 * @param host 主机、校验前的地址或宿主列表。
 * @param port 显式端口。
 * @param target 数据库、实例或桶名。
 * @param kind 当前服务类型。
 * @returns 不含凭据、变量引用和查询值的地址。
 */
function serviceAddress(host: string, port: string, target: string, kind: string): string {
  const bucket =
    kind === '阿里云 OSS' && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(target) ? target : ''
  const web = webAddress(host, port, bucket)
  if (web) return web
  if (!host || host.includes('://') || /[\r\n]/.test(host)) return ''
  return formatCredentialAddress(host, port || undefined, target || undefined)
}

/**
 * 拆分登录示例中的字面参数，不展开变量、不处理命令组合。
 * @param value 已确认以 docker login 开头的文本行。
 * @returns 字面参数列表；语法不明确时返回 null。
 */
function literalLoginArguments(value: string): string[] | null {
  const tokens: string[] = []
  let word = ''
  let quoted = ''
  let started = false
  for (const character of value) {
    if (quoted) {
      if (character === quoted) quoted = ''
      else word += character
    } else if (character === '"' || character === "'") {
      quoted = character
      started = true
    } else if (/\s/.test(character)) {
      if (started) tokens.push(word)
      word = ''
      started = false
    } else {
      if (/[;|&<>`\\]/.test(character) || (character === '#' && !started)) return null
      word += character
      started = true
    }
  }
  if (quoted) return null
  if (started) tokens.push(word)
  return tokens
}

/**
 * 从携带机器人账号的 docker login 示例读取 Harbor 候选。
 * @param text docker login 之后的字面参数。
 * @returns 可确认的 Harbor 草稿；其他登录文本返回 null。
 */
function harborLogin(text: string): CredentialDraft | null {
  const tokens = literalLoginArguments(text)
  if (!tokens) return null
  let registry = ''
  let username: string | undefined
  let password: string | undefined
  let usesStdin = false
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    const option = /^(?:-([up])|--(username|password))(?:=(.*))?$/.exec(token)
    if (option) {
      const value = option[3] ?? tokens[++index]
      if (value === undefined) return null
      if (option[1] === 'u' || option[2] === 'username') {
        if (username !== undefined) return null
        username = value
      } else {
        if (password !== undefined) return null
        password = value
      }
    } else if (token === '--password-stdin') {
      usesStdin = true
    } else if (!token.startsWith('-') && !registry) {
      registry = token
    } else {
      return null
    }
  }

  if (!username || !/^robot\$[\w.+-]+$/.test(username) || (usesStdin && password !== undefined))
    return null
  const url = serviceAddress(registry, '', '', 'Harbor')
  if (!url) return null
  return {
    name: `Harbor · ${url}`,
    kind: 'Harbor',
    url,
    username,
    password: password ?? '',
    warnings: []
  }
}

/**
 * 从明确的 SSH 或 Harbor 登录片段提取单组连接定位和账号。
 * @param value 单行剪贴板文本。
 * @returns 已识别的草稿或 null。
 */
function loginCommand(value: string): CredentialDraft | null {
  const ssh =
    /^(?:ssh:\/\/|ssh\s+(?:-p\s*(?<port>\d+)\s+|\s*))(?:(?<user>[\w.-]+)@)?(?<host>[^\s]+)$/.exec(
      value
    )
  if (ssh?.groups) {
    const { host, port, user } = ssh.groups
    const url = formatCredentialAddress(host, port)
    if (!url) return null
    const inlinePort = /^(?:\[[^\]]+\]|[^:]+):(\d+)$/.exec(host)?.[1]
    const validInlinePort = !inlinePort || (Number(inlinePort) >= 1 && Number(inlinePort) <= 65535)
    const validPort = !port || (Number(port) >= 1 && Number(port) <= 65535)
    const conflict = port && inlinePort && Number(port) !== Number(inlinePort)
    return {
      name: `SSH · ${url}`,
      kind: 'SSH',
      url,
      username: user ?? '',
      password: '',
      warnings:
        !validPort || !validInlinePort || conflict ? ['SSH 端口无效或存在冲突，请核对。'] : []
    }
  }

  const harbor = /^docker\s+login\s+(.+)$/.exec(value)
  return harbor ? harborLogin(harbor[1]) : null
}

/**
 * 识别独立段落标题中的服务类型与环境标签（仅当整行由环境词与服务名组成时匹配）。
 * @param line 单行文本。
 * @returns 识别出的服务显示名与可选环境上下文，否则返回 null。
 */
function parseSectionHeading(line: string): { kind: string; context?: string } | null {
  const match = /^\s*(?:#{1,6}\s*)?\[?([^\]\r\n:=]{1,48})\]?\s*[:：]?\s*$/u.exec(line)
  if (!match) return null
  const text = match[1].trim()
  if (!text) return null

  const serviceRules: Array<[RegExp, string]> = [
    [/postgresql|postgres|\bpg\b/i, 'PostgreSQL'],
    [/mariadb/i, 'MariaDB'],
    [/mysql/i, 'MySQL'],
    [/sql\s*server|mssql/i, 'SQL Server'],
    [/oracle/i, 'Oracle'],
    [/mongodb|mongo/i, 'MongoDB'],
    [/clickhouse/i, 'ClickHouse'],
    [/达梦|\bdm\b/i, '达梦 DM'],
    [/人大金仓|kingbase/i, '人大金仓'],
    [/redis/i, 'Redis'],
    [/rabbitmq|amqp/i, 'RabbitMQ'],
    [/kafka/i, 'Kafka'],
    [/elasticsearch|\bes\b/i, 'Elasticsearch'],
    [/nacos/i, 'Nacos'],
    [/minio/i, 'MinIO'],
    [/阿里云\s*oss|\boss\b/i, '阿里云 OSS'],
    [/rocketmq/i, 'RocketMQ'],
    [/zookeeper/i, 'ZooKeeper'],
    [/harbor/i, 'Harbor'],
    [/\bssh\b/i, 'SSH']
  ]

  let matchedKind = ''
  let remainder = text
  for (const [pattern, kind] of serviceRules) {
    if (pattern.test(remainder)) {
      matchedKind = kind
      remainder = remainder.replace(pattern, ' ')
      break
    }
  }
  if (!matchedKind) return null

  const envMatches = text.match(
    /生产环境|生产|线上|正式|预发环境|预发|灰度|测试环境|测试|开发环境|开发|本地环境|本地|production|prod|staging|stage|preview|pre|testing|test|development|dev|local|uat|sit|qa/gi
  )
  remainder = remainder
    .replace(
      /生产环境|生产|线上|正式|预发环境|预发|灰度|测试环境|测试|开发环境|开发|本地环境|本地|production|prod|staging|stage|preview|pre|testing|test|development|dev|local|uat|sit|qa|环境|配置|账号密码|账号|密码|数据库|中间件/gi,
      ' '
    )
    .replace(/[\s·\-_/()（）]+/g, '')

  if (remainder) return null
  return { kind: matchedKind, context: envMatches?.join(' ') }
}

/**
 * 识别裸连接串、登录命令或明确的三列账号文本。
 * @param line 独立的非空文本行或已限定边界的连接串。
 * @returns 已解析草稿或 null。
 */
function directDraft(line: string): CredentialDraft | null {
  if (Buffer.byteLength(line) > VALUE_LIMIT) return null
  const parsed = parseDatabaseCredential(line) ?? loginCommand(line)
  if (parsed) return parsed

  const prefixed =
    /^(?:(PostgreSQL|Postgres|PG|MySQL|MariaDB|Redis|RabbitMQ|Kafka|MongoDB|Oracle|ClickHouse|Nacos|MinIO|SSH)[\t ]+)?(\[[\da-fA-F:.]+\]:\d+|[\w.-]+:\d+)[\t ]+(\S+)[\t ]+(\S+)$/i.exec(
      line
    )
  if (!prefixed) return null
  const url = formatCredentialAddress(prefixed[2])
  if (!url || !/:\d+$/.test(url)) return null
  const kind = prefixed[1] ? SERVICE_ENGINE_META[mapKindToEngine(prefixed[1])].label : '密码条目'
  const engine = mapKindToEngine(kind)
  const parsedParts = parseUrlToConnectionParts(url, engine)
  return {
    name: kind === '密码条目' ? url : `${kind} · ${url}`,
    kind,
    url,
    username: prefixed[3],
    password: prefixed[4],
    warnings: [],
    suggestedCategory: categoryForEngine(engine),
    ...(engine !== 'other'
      ? {
          connectionHint: {
            engine,
            host: parsedParts.host ?? '',
            port: parsedParts.port ?? '',
            database: '',
            environment: '',
            tls: false,
            extraParams: ''
          }
        }
      : {})
  }
}

/**
 * 将带服务前缀的标签或显式属性名映射为标准服务显示名称。
 * @param prefix 标签中的服务前缀。
 * @param attribute 规范化后的属性名。
 * @returns 识别到的服务显示名，未匹配时返回 undefined。
 */
function detectLabelServiceKind(prefix: string | undefined, attribute: string): string | undefined {
  if (prefix) {
    const engine = mapKindToEngine(prefix)
    if (engine !== 'other') return SERVICE_ENGINE_META[engine].label
  }
  if (
    /^(ak|sk|accesskeyid|accesskeysecret|secretaccesskey|securitytoken|ststoken)$/.test(attribute)
  ) {
    return '阿里云 OSS'
  }
  return undefined
}

/**
 * 解析一行带标签的凭据，保留显式密码中的空格和符号。
 * @param line 剪贴板文本行。
 * @returns 识别出的字段及服务类型。
 */
function labelField(line: string): { field: Field; value: string; kind?: string } | null {
  const match = /^\s*([\w\p{L} ._-]{1,80})\s*[:：=][\t ]?(.*)$/u.exec(line)
  if (!match) return null
  const key = match[1].trim()
  const service =
    /^(SSH|Harbor|OSS|PostgreSQL|Postgres|PG|MySQL|MariaDB|SQL\s*Server|MSSQL|Oracle|MongoDB|Mongo|ClickHouse|Redis|RabbitMQ|AMQP|Kafka|Elasticsearch|ES|Nacos|MinIO|RocketMQ|ZooKeeper)[\s_.-]+(.+)$/iu.exec(
      key
    )
  const attribute = fieldKey(service?.[2] ?? key)
  const field = COMMON_KEYS.get(attribute)
  if (!field) return null
  const kind = detectLabelServiceKind(service?.[1], attribute)
  return { field, kind, value: field === 'password' ? match[2] : match[2].trim() }
}

/**
 * 按来源段落及显式连接边界拆分普通剪贴板文本。
 * @param text 剪贴板文本。
 * @returns 相互隔离的候选分组。
 */
function plainGroups(text: string): ParsedGroups {
  const groups: CredentialGroup[] = []
  for (const paragraph of text.split(/\r?\n(?:[\t ]*\r?\n)+/)) {
    // Oracle 的 DESCRIPTION 本身可以换行，结束括号标定了连接串边界。
    if (/^\s*jdbc:oracle:thin:@\(DESCRIPTION\b/i.test(paragraph) && /\)\s*$/.test(paragraph)) {
      const initial = directDraft(paragraph.trim())
      if (initial) {
        groups.push({ kind: initial.kind, fields: new Map(), initial })
        continue
      }
    }
    let group: CredentialGroup = { kind: '密码条目', fields: new Map() }
    for (const line of paragraph.split(/\r?\n/)) {
      const heading = parseSectionHeading(line)
      if (heading) {
        if (group.initial || group.fields.size) groups.push(group)
        group = {
          kind: heading.kind,
          fields: new Map(),
          ...(heading.context ? { context: heading.context } : {})
        }
        continue
      }
      const field = labelField(line)
      const mayBeDatabase =
        (field?.field === 'address' || field?.field === 'host') && MULTIPLE_PROPERTIES.test(line)
      const direct = !field || mayBeDatabase ? directDraft(line.trim()) : null
      const fieldKind =
        field?.kind ?? (field?.field === 'address' ? directDraft(field.value)?.kind : undefined)
      const startsAddress = direct || field?.field === 'address' || field?.field === 'host'
      const hasAddress = group.initial || group.fields.has('address') || group.fields.has('host')
      const hasLogin =
        group.initial?.username ||
        group.initial?.password ||
        group.fields.has('username') ||
        group.fields.has('password')

      // 同一段中的第二个明确地址、新环境声明或新服务类型开启新连接，避免将两个环境的字段拼成一组。
      const changesService =
        fieldKind && !UNSPECIFIED_KINDS.has(group.kind) && group.kind !== fieldKind
      const startsNewEnv = field?.field === 'env' && Boolean(hasAddress || hasLogin)
      if (
        (startsAddress && hasAddress && (direct || hasLogin)) ||
        startsNewEnv ||
        (changesService && (group.initial || group.fields.size))
      ) {
        groups.push(group)
        group = { kind: '密码条目', fields: new Map() }
      }
      if (direct) {
        group.kind = direct.kind
        group.initial = direct
      } else if (field) {
        if (fieldKind) group.kind = fieldKind
        addField(group.fields, field.field, field.value)
      }
    }
    if (group.initial || group.fields.size) groups.push(group)
  }
  return { groups }
}

/**
 * 读取候选字段并提示冲突，不将候选值带入提示。
 * @param fields 同一候选下按字段去重的值。
 * @param field 需要读取的字段。
 * @param label 可用于提示的字段名称。
 * @param warnings 本候选的提示列表。
 * @returns 无冲突的字段值或空字符串。
 */
function singleField(fields: Fields, field: Field, label: string, warnings: string[]): string {
  const values = fields.get(field)
  if (!values?.size) return ''
  if (values.size > 1) {
    warnings.push(`${label}有多个不同的值，请核对后填写。`)
    return ''
  }
  return Array.from(values)[0]
}

/**
 * 检查表单可接收的单行值，避免超限截断。
 * @param value 待回填的字段。
 * @param maxLength 表单允许的最大长度。
 * @param label 可阅读的字段名。
 * @param warnings 本候选的提示列表。
 * @returns 可回填的值或空字符串。
 */
function formValue(value: string, maxLength: number, label: string, warnings: string[]): string {
  if (value.length > maxLength || /[\0\r\n]/.test(value)) {
    warnings.push(`${label}过长或包含换行，请核对后填写。`)
    return ''
  }
  return value
}

/**
 * 读取配置单值，保留显式密码文本，并提示完整的未解析变量占位符。
 * @param group 单个已隔离候选。
 * @param field 需要读取的字段。
 * @param label 提示使用的字段名。
 * @param warnings 本候选的提示列表。
 * @returns 已确认的字面字段值。
 */
function configuredField(
  group: CredentialGroup,
  field: Field,
  label: string,
  warnings: string[]
): string {
  const value = singleField(group.fields, field, label, warnings)
  const isWholeVariable = /^(?:\$\{[\w.-]+\}|%[A-Z_][A-Z0-9_]*%)$/.test(value)
  const hasAddressVariable =
    field !== 'password' && field !== 'username' && CONFIG_VARIABLE.test(value)
  if (group.configuration && (isWholeVariable || hasAddressVariable)) {
    warnings.push(`${label}包含未解析的变量，请手动填写。`)
    return ''
  }
  return value
}

/**
 * 标记配置连接串中的原文变量，借助既有解析边界定位受影响的字段。
 * @param value 配置中未经 URI 解码的连接串值。
 * @returns 可解析文本及仅用于本次解析的内部标记。
 */
function connectionVariables(value: string): { value: string; marker: string } {
  if (!CONFIG_VARIABLE.test(value)) return { value, marker: '' }
  let marker = '__cai_vault_variable__'
  while (value.includes(marker)) marker += '_'
  // 端口使用无效数字占位，让格式解析器保留同节点已经确定的主机。
  const prepared = value.replace(/:\$\{[\w.-]+\}(?=[/?;,\s]|$)/g, ':0')
  return { value: prepared.replace(/\$\{[\w.-]+\}/g, marker), marker }
}

/**
 * 合并同一候选的显式字段与连接串结果，冲突的值留给用户填写。
 * @param extracted 从连接描述解析出的字段。
 * @param explicit 同一配置段显式列出的字段。
 * @param conflicted 显式来源本身是否冲突。
 * @param label 提示使用的字段名。
 * @param warnings 本候选的提示列表。
 * @returns 可确定的字段值。
 */
function mergeField(
  extracted: string,
  explicit: string,
  conflicted: boolean,
  label: string,
  warnings: string[]
): string {
  if (conflicted) return ''
  if (extracted && explicit && extracted !== explicit) {
    warnings.push(`${label}与同组连接串中的值不同，请核对后填写。`)
    return ''
  }
  return explicit || extracted
}

/**
 * 将候选转换为可编辑草稿，不转发原始文本、配置片段或其他凭据。
 * @param group 单个已隔离候选。
 * @returns 可填充的草稿，或 OSS 临时凭据提示。
 */
function toDraft(group: CredentialGroup): { draft?: CredentialDraft; reason?: string } {
  const { fields } = group
  if (group.kind === '阿里云 OSS' && Array.from(fields.get('token') ?? []).some(Boolean)) {
    return { reason: OSS_STS }
  }
  const warnings = [...(group.warnings ?? [])]
  const addressInput = singleField(fields, 'address', '地址', warnings)
  const addressTooLong = Buffer.byteLength(addressInput) > VALUE_LIMIT
  if (addressTooLong) warnings.push(VALUE_LIMIT_NOTICE)
  const rawAddress = addressTooLong ? '' : formValue(addressInput, VALUE_LIMIT, '地址', warnings)
  const prepared = group.configuration
    ? connectionVariables(rawAddress)
    : { value: rawAddress, marker: '' }
  if (prepared.marker) warnings.push('连接串包含未解析的变量，请手动填写。')
  const addressSource = prepared.value
  const extracted = group.initial ?? (addressSource ? directDraft(addressSource) : null)
  const wrongService =
    extracted && !UNSPECIFIED_KINDS.has(group.kind) && group.kind !== extracted.kind
  if (wrongService) warnings.push('地址格式与凭据类型不一致，请核对。')
  const initial = wrongService ? null : extracted
  if (initial) warnings.push(...initial.warnings)

  const host = formValue(configuredField(group, 'host', '主机', warnings), 1024, '主机', warnings)
  const target = formValue(
    configuredField(group, 'target', '库名或路径', warnings),
    1024,
    '库名或路径',
    warnings
  )
  const port = configuredField(group, 'port', '端口', warnings)
  const validPort = /^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535
  if (port && !validPort) warnings.push('端口必须在 1–65535，请核对后填写。')
  const inlinePort = /^(?:\[[^\]]+\]|[^:]+):(\d+)$/.exec(host || addressSource)?.[1]
  if (
    inlinePort &&
    (Number(inlinePort) < 1 ||
      Number(inlinePort) > 65535 ||
      (validPort && Number(inlinePort) !== Number(port)))
  ) {
    warnings.push('地址中的端口无效或存在冲突，请核对。')
  }

  const conflictAddress =
    (fields.get('address')?.size ?? 0) > 1 || (fields.get('host')?.size ?? 0) > 1
  const explicitUrl = serviceAddress(
    host || (initial || prepared.marker ? '' : addressSource),
    validPort ? port : '',
    target,
    group.kind
  )
  const extractedUrl =
    prepared.marker && initial?.url.includes(prepared.marker) ? '' : (initial?.url ?? '')
  if ((host || addressSource) && !explicitUrl && !extractedUrl)
    warnings.push('未能提取可用地址，请核对后填写。')
  const url = formValue(
    mergeField(extractedUrl, explicitUrl, conflictAddress, '地址', warnings),
    1024,
    '地址',
    warnings
  )
  const explicitUsername = configuredField(group, 'username', '账号', warnings)
  const explicitPassword = configuredField(group, 'password', '密码', warnings)
  const extractedUsername =
    prepared.marker && initial?.username.includes(prepared.marker) ? '' : (initial?.username ?? '')
  const extractedPassword =
    prepared.marker && initial?.password.includes(prepared.marker) ? '' : (initial?.password ?? '')
  const username = formValue(
    mergeField(
      extractedUsername,
      explicitUsername,
      (fields.get('username')?.size ?? 0) > 1,
      '账号',
      warnings
    ),
    320,
    '账号',
    warnings
  )
  const password = formValue(
    mergeField(
      extractedPassword,
      explicitPassword,
      (fields.get('password')?.size ?? 0) > 1,
      '密码',
      warnings
    ),
    2048,
    '密码',
    warnings
  )
  const kind = initial?.kind ?? group.kind
  if (!url && !username && !password) return { reason: warnings[0] }
  const name =
    group.context && group.context !== username && group.context !== password
      ? `${group.context} · ${kind}`
      : initial?.name && extractedUrl && url === extractedUrl
        ? initial.name
        : url
          ? `${kind} · ${url}`
          : kind
  const engine = mapKindToEngine(kind)
  const suggestedCategory = initial?.suggestedCategory ?? categoryForEngine(engine)
  const envRaw = singleField(fields, 'env', '环境', warnings)
  // 明示的环境字段优先于连接名或分组中的推断；只有明确值可用于推荐更新目标。
  const explicitEnvironment =
    /^(?:prod|production|prd|staging|stage|pre|preview|gray|uat|test|testing|qa|sit|dev|development|local|localhost|生产|线上|正式|预发|灰度|测试|开发|本地)$/i.test(
      envRaw
    )
      ? inferEnvironment(envRaw)
      : ''
  const environment =
    explicitEnvironment ||
    inferEnvironment([envRaw, group.context ?? '', name].filter(Boolean).join(' '))
  const baseHint = initial?.connectionHint
  const urlParts = url ? parseUrlToConnectionParts(url, engine) : {}
  const resolvedHost = baseHint?.host || urlParts.host || ''
  const resolvedPort = baseHint?.port || (validPort ? port : '') || urlParts.port || ''
  const resolvedDb = baseHint?.database || target || urlParts.database || ''
  const connectionHint =
    engine !== 'other' || suggestedCategory === 'database' || suggestedCategory === 'middleware'
      ? {
          engine,
          host: resolvedHost,
          port: resolvedPort,
          database: resolvedDb,
          environment,
          tls: Boolean(group.tls || baseHint?.tls || urlParts.tls),
          extraParams: ''
        }
      : undefined
  return {
    draft: {
      name: name.length <= 120 ? name : kind,
      kind,
      url,
      username,
      password,
      warnings: [...new Set(warnings)],
      suggestedCategory,
      ...(explicitEnvironment ? { explicitEnvironment } : {}),
      ...(connectionHint ? { connectionHint } : {})
    }
  }
}

/**
 * 识别密码箱支持的剪贴板来源并返回独立、可核对的条目草稿。
 * @param text 剪贴板原始文本。
 * @returns 解析后的草稿及空结果说明。
 */
export function parseCredentialText(text: string): { drafts: CredentialDraft[]; reason?: string } {
  if (!text.trim()) return { drafts: [], reason: '剪贴板中没有文本。' }
  if (Buffer.byteLength(text) > TEXT_LIMIT)
    return { drafts: [], reason: '剪贴板内容超过 64 KiB，请缩小粘贴范围。' }

  const { groups, reason } = structuredGroups(text) ?? assignmentGroups(text) ?? plainGroups(text)
  if (groups.length > DRAFT_LIMIT) return { drafts: [], reason: '识别到过多连接，请缩小粘贴范围。' }
  const results = groups.map(toDraft)
  const drafts = results.flatMap(({ draft }) => (draft ? [draft] : []))
  if (drafts.length) {
    if (results.some((result) => result.reason === OSS_STS)) {
      for (const draft of drafts) draft.warnings.push(OSS_STS)
    }
    return { drafts }
  }
  const longLine = text.split(/\r?\n/).some((line) => Buffer.byteLength(line) > VALUE_LIMIT)
  return {
    drafts,
    reason:
      results.find((result) => result.reason)?.reason ??
      reason ??
      (longLine ? VALUE_LIMIT_NOTICE : NO_MATCH)
  }
}
