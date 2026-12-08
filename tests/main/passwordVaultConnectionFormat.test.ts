import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import {
  buildConnectionPreviews,
  formatConnectionConfig
} from '../../src/main/core/passwordVault/connectionFormat'
import type { VaultItemSummary, VaultServiceEngine } from '../../src/main/core/passwordVault/types'

/**
 * 构造用于格式化测试的摘要对象。
 * @param engine 服务引擎。
 * @param overrides 可选覆盖字段。
 * @returns 完整的条目摘要。
 */
function makeSummary(
  engine: VaultServiceEngine,
  overrides: Partial<VaultItemSummary> & {
    host?: string
    port?: string
    database?: string
    tls?: boolean
    environment?: 'prod' | 'staging' | 'test' | 'dev' | 'local' | ''
    extraParams?: string
  } = {}
): VaultItemSummary {
  const {
    host = '10.0.1.10',
    port = '',
    database = 'orders',
    tls = false,
    environment = 'prod',
    extraParams = '',
    ...rest
  } = overrides
  return {
    id: 'test-id',
    title: `${engine}-service`,
    username: 'app_user',
    url: `${host}${port ? `:${port}` : ''}${database ? `/${database}` : ''}`,
    category: 'database',
    tags: [],
    favorite: false,
    hasPassword: true,
    hasTotp: false,
    hasNotes: false,
    createdAt: 1000,
    updatedAt: 2000,
    connection: {
      engine,
      host,
      port,
      database,
      environment,
      tls,
      extraParams
    },
    ...rest
  }
}

describe('passwordVault connection formatter (.NET / Java YAML / URI / CLI)', () => {
  it('generates valid .NET connection strings and appsettings.json snippets with ADO.NET escaping', () => {
    const sqlServer = makeSummary('sqlserver', {
      title: 'Orders Db',
      host: 'db.internal\\SQLEXPRESS',
      port: '1433',
      database: 'OrdersDb',
      tls: true
    })
    const specialPass = 'p;w"d #1'
    const dotnetStr = formatConnectionConfig(sqlServer, specialPass, 'dotnet')
    expect(dotnetStr).toBe(
      'Server=db.internal\\SQLEXPRESS,1433;Database=OrdersDb;User Id=app_user;Password="p;w""d #1";Encrypt=True;TrustServerCertificate=True;'
    )

    const jsonSnippet = formatConnectionConfig(sqlServer, specialPass, 'dotnet-json')
    const parsedJson = JSON.parse(`{${jsonSnippet}}`) as {
      ConnectionStrings: Record<string, string>
    }
    expect(parsedJson.ConnectionStrings.OrdersDb).toBe(dotnetStr)

    const pg = makeSummary('postgresql', { port: '5432', tls: true })
    expect(formatConnectionConfig(pg, 'pg123', 'dotnet')).toBe(
      'Host=10.0.1.10;Port=5432;Database=orders;Username=app_user;Password=pg123;SSL Mode=Require;Trust Server Certificate=true;'
    )

    const mysql = makeSummary('mysql', { port: '3306' })
    expect(formatConnectionConfig(mysql, 'my123', 'dotnet')).toBe(
      'Server=10.0.1.10;Port=3306;Database=orders;Uid=app_user;Pwd=my123;CharSet=utf8mb4;'
    )

    const redis = makeSummary('redis', {
      category: 'middleware',
      host: '10.0.1.20',
      port: '6379',
      database: '2',
      tls: true
    })
    expect(formatConnectionConfig(redis, 'red123', 'dotnet')).toBe(
      '10.0.1.20:6379,user=app_user,password=red123,defaultDatabase=2,ssl=true,abortConnect=false'
    )
  })

  it('generates valid, SnakeYAML-safe Java Spring YAML configs for databases and middleware', () => {
    const engines: Array<{
      engine: VaultServiceEngine
      password: string
      port?: string
      database?: string
      tls?: boolean
      assertYaml: (parsed: Record<string, any>) => void
    }> = [
      {
        engine: 'mysql',
        password: '123456',
        port: '3306',
        database: 'orders',
        assertYaml: (doc) => {
          expect(doc.spring.datasource.url).toContain('jdbc:mysql://10.0.1.10:3306/orders')
          expect(doc.spring.datasource.password).toBe('123456')
          expect(typeof doc.spring.datasource.password).toBe('string')
          expect(doc.spring.datasource['driver-class-name']).toBe('com.mysql.cj.jdbc.Driver')
        }
      },
      {
        engine: 'postgresql',
        password: "p#s:w'd true",
        port: '5432',
        tls: true,
        assertYaml: (doc) => {
          expect(doc.spring.datasource.url).toBe(
            'jdbc:postgresql://10.0.1.10:5432/orders?sslmode=require'
          )
          expect(doc.spring.datasource.password).toBe("p#s:w'd true")
        }
      },
      {
        engine: 'oracle',
        password: 'true',
        port: '1521',
        database: 'ORCLPDB1',
        assertYaml: (doc) => {
          expect(doc.spring.datasource.url).toBe('jdbc:oracle:thin:@//10.0.1.10:1521/ORCLPDB1')
          expect(doc.spring.datasource.password).toBe('true')
          expect(typeof doc.spring.datasource.password).toBe('string')
        }
      },
      {
        engine: 'dm',
        password: 'dm#123',
        port: '5236',
        database: 'SYSDBA',
        assertYaml: (doc) => {
          expect(doc.spring.datasource.url).toBe('jdbc:dm://10.0.1.10:5236/SYSDBA')
          expect(doc.spring.datasource['driver-class-name']).toBe('dm.jdbc.driver.DmDriver')
        }
      },
      {
        engine: 'redis',
        password: '007',
        port: '6379',
        database: '3',
        tls: true,
        assertYaml: (doc) => {
          expect(doc.spring.data.redis).toEqual({
            host: '10.0.1.10',
            port: 6379,
            database: 3,
            username: 'app_user',
            password: '007',
            ssl: { enabled: true }
          })
        }
      },
      {
        engine: 'rabbitmq',
        password: 'mq@123',
        port: '5672',
        database: '/orders',
        tls: true,
        assertYaml: (doc) => {
          expect(doc.spring.rabbitmq).toEqual({
            host: '10.0.1.10',
            port: 5672,
            username: 'app_user',
            password: 'mq@123',
            'virtual-host': '/orders',
            ssl: { enabled: true }
          })
        }
      },
      {
        engine: 'kafka',
        password: 'k"pass',
        port: '9092',
        tls: true,
        assertYaml: (doc) => {
          expect(doc.spring.kafka['bootstrap-servers']).toBe('10.0.1.10:9092')
          expect(doc.spring.kafka.properties['security.protocol']).toBe('SASL_SSL')
          expect(doc.spring.kafka.properties['sasl.jaas.config']).toContain('password="k\\"pass"')
        }
      },
      {
        engine: 'elasticsearch',
        password: 'es:pass',
        port: '9200',
        tls: true,
        assertYaml: (doc) => {
          expect(doc.spring.elasticsearch.uris).toEqual(['https://10.0.1.10:9200'])
          expect(doc.spring.elasticsearch.password).toBe('es:pass')
        }
      },
      {
        engine: 'nacos',
        password: 'nc:123',
        port: '8848',
        database: 'prod-ns',
        assertYaml: (doc) => {
          expect(doc.spring.cloud.nacos['server-addr']).toBe('10.0.1.10:8848')
          expect(doc.spring.cloud.nacos.config.namespace).toBe('prod-ns')
        }
      },
      {
        engine: 'minio',
        password: 'minio:key',
        port: '9000',
        database: 'assets',
        tls: true,
        assertYaml: (doc) => {
          expect(doc.minio).toEqual({
            endpoint: 'https://10.0.1.10:9000',
            'access-key': 'app_user',
            'secret-key': 'minio:key',
            bucket: 'assets'
          })
        }
      }
    ]

    for (const tc of engines) {
      const summary = makeSummary(tc.engine, {
        port: tc.port,
        database: tc.database,
        tls: tc.tls
      })
      const yamlText = formatConnectionConfig(summary, tc.password, 'java-yaml')
      const parsed = parseYaml(yamlText) as Record<string, any>
      tc.assertYaml(parsed)
    }
  })

  it('masks password in preview mode and generates valid CLI and URI snippets', () => {
    const mongo = makeSummary('mongodb', {
      host: 'mongo.internal',
      port: '27017',
      database: 'appdb',
      tls: true
    })
    const secret = 'SuperSecret!99'

    const maskedPreviews = buildConnectionPreviews(mongo, '', { maskSecret: true })
    expect(maskedPreviews).toHaveLength(5)
    for (const preview of maskedPreviews) {
      expect(preview.code).toContain('••••••••')
      expect(preview.code).not.toContain(secret)
    }

    const fullPreviews = buildConnectionPreviews(mongo, secret, { maskSecret: false })
    const yamlPreview = fullPreviews.find((p) => p.format === 'java-yaml')!
    expect(yamlPreview.code).toContain('SuperSecret!99')
    const cliPreview = fullPreviews.find((p) => p.format === 'cli')!
    expect(cliPreview.code).toContain('mongosh')
    expect(cliPreview.code).toContain('SuperSecret!99')
  })
})
