import { describe, expect, it } from 'vitest'
import { parseCredentialText } from '../../src/main/core/passwordVault/parseCredentialText'

describe('password vault clipboard candidates', () => {
  it('retains a multi-node database and decodes the actual password without copying raw parameters', () => {
    const source =
      'postgresql://app:p%40ss%3Aword@db-a.example:5432,db-b.example:5432/orders?sslmode=require&token=only-in-source'
    const { drafts } = parseCredentialText(source)
    expect(drafts).toMatchObject([
      {
        kind: 'PostgreSQL',
        url: 'db-a.example:5432,db-b.example:5432/orders',
        username: 'app',
        password: 'p@ss:word'
      }
    ])
    expect(JSON.stringify(drafts)).not.toMatch(/sslmode=require|only-in-source|p%40ss/)
  })

  it('keeps .NET names as source labels even when multiple connections share an address', () => {
    const { drafts } = parseCredentialText(
      JSON.stringify({
        ConnectionStrings: {
          Development: 'Server=tcp:db.example,1433;Database=orders;User Id=dev;Password="p;a"',
          Testing: 'Server=tcp:db.example,1433;Database=orders;User Id=test;Password="p;b"'
        }
      })
    )
    expect(drafts).toMatchObject([
      {
        name: expect.stringContaining('Development'),
        url: 'db.example:1433/orders',
        username: 'dev',
        password: 'p;a'
      },
      {
        name: expect.stringContaining('Testing'),
        url: 'db.example:1433/orders',
        username: 'test',
        password: 'p;b'
      }
    ])
  })

  it('keeps environment groups and unscoped connection strings separate', () => {
    const { drafts } = parseCredentialText(
      [
        'DEV_DB_HOST=db.example',
        'TEST_DB_HOST=db.example',
        'DEV_DB_USER=dev',
        'TEST_DB_USER=test',
        'DEV_DB_PASSWORD="dev# pass"',
        'postgresql://some:distinct@pg.example/postgres',
        'TEST_DB_PASSWORD=test# comment',
        'DEV_DB_PORT=5432',
        'TEST_DB_PORT=5432'
      ].join('\n')
    )
    expect(drafts).toMatchObject([
      {
        name: expect.stringContaining('DEV'),
        url: 'db.example:5432',
        username: 'dev',
        password: 'dev# pass'
      },
      {
        name: expect.stringContaining('TEST'),
        url: 'db.example:5432',
        username: 'test',
        password: 'test'
      },
      { url: 'pg.example/postgres', username: 'some', password: 'distinct' }
    ])
  })

  it('does not treat text embedded in a multiline env variable as credentials', () => {
    const { drafts } = parseCredentialText(
      [
        'EXAMPLE="First line',
        'DEV_DB_PASSWORD=not-a-real-password',
        'DEV_DB_HOST=wrong.example',
        'Last line"',
        'DB_HOST=right.example',
        'DB_PASSWORD=actual'
      ].join('\n')
    )
    expect(drafts).toMatchObject([{ url: 'right.example', password: 'actual' }])
  })

  it('leaves config URI variables pending without changing equivalent literal passwords', () => {
    expect(
      parseCredentialText('DATABASE_URL=postgresql://app:${SECRET}@db.example:5432/test').drafts
    ).toMatchObject([
      {
        url: 'db.example:5432/test',
        username: 'app',
        password: '',
        warnings: [expect.stringContaining('变量')]
      }
    ])
    expect(
      parseCredentialText('DATABASE_URL=postgresql://app:pwd@db.example:${DB_PORT}/test').drafts
    ).toMatchObject([
      {
        url: 'db.example/test',
        username: 'app',
        password: 'pwd',
        warnings: expect.arrayContaining([expect.stringContaining('变量')])
      }
    ])
    expect(
      parseCredentialText('postgresql://app:%24%7Bseed%7D@db.example:5432/test').drafts
    ).toMatchObject([{ url: 'db.example:5432/test', username: 'app', password: '${seed}' }])
    expect(parseCredentialText('账号: demo\n密码: Demo${x}').drafts).toMatchObject([
      { username: 'demo', password: 'Demo${x}' }
    ])
  })

  it('scopes Spring YAML documents and properties and leaves variables for manual completion', () => {
    const yaml = parseCredentialText(
      [
        'spring:',
        '  config:',
        '    activate:',
        '      on-profile: localdev',
        '  datasource:',
        '    url: jdbc:mysql://db.example:3306/app',
        '    username: dev',
        '    password: "${DEV_PASSWORD}"',
        '---',
        'spring:',
        '  datasource:',
        '    url: jdbc:mysql://test.example/app',
        '    username: test',
        '    password: "#!test"'
      ].join('\n')
    )
    expect(yaml.drafts).toMatchObject([
      {
        name: 'localdev · MySQL',
        url: 'db.example:3306/app',
        username: 'dev',
        password: '',
        warnings: [expect.stringContaining('变量')]
      },
      { url: 'test.example/app', username: 'test', password: '#!test' }
    ])
    const properties = parseCredentialText(
      [
        'spring.datasource.url=jdbc\\:mysql\\://dev.example/app',
        'spring.datasource.username=dev',
        'spring.datasource.password=p#s\\:x'
      ].join('\n')
    )
    expect(properties.drafts).toMatchObject([
      { url: 'dev.example/app', username: 'dev', password: 'p#s:x' }
    ])
  })

  it('routes bare SQL Server and libpq key/value inputs through the dedicated database parser', () => {
    expect(
      parseCredentialText('Server=db.example;Database=orders;User Id=app;Password="p;s"').drafts
    ).toMatchObject([{ url: 'db.example/orders', username: 'app', password: 'p;s' }])
    expect(
      parseCredentialText("host=db.example port=5432 dbname=orders user=app password='p s'").drafts
    ).toMatchObject([{ url: 'db.example:5432/orders', username: 'app', password: 'p s' }])
  })

  it('fills OSS Bucket and key pairs from an endpoint, and rejects STS as an incomplete pair', () => {
    const input = [
      '[default]',
      'endpoint=https://oss.example.test',
      'bucket=backups',
      'accessKeyID=example-ak',
      'accessKeySecret=example-sk'
    ].join('\n')
    expect(parseCredentialText(input).drafts).toMatchObject([
      {
        kind: '阿里云 OSS',
        url: 'https://oss.example.test/backups',
        username: 'example-ak',
        password: 'example-sk'
      }
    ])
    expect(parseCredentialText(`${input}\nstsToken=example-sts`)).toMatchObject({
      drafts: [],
      reason: expect.stringContaining('STS')
    })
    expect(
      parseCredentialText(`${input}\nstsToken=example-sts\n\nssh dev@ssh.example.test`).drafts
    ).toMatchObject([
      { kind: 'SSH', url: 'ssh.example.test', warnings: [expect.stringContaining('STS')] }
    ])
    expect(
      parseCredentialText(
        'OSS_ENDPOINT=oss.example.test\nOSS_ACCESS_KEY_ID=example-ak\nOSS_ACCESS_KEY_SECRET=example-sk'
      ).drafts
    ).toMatchObject([
      {
        kind: '阿里云 OSS',
        url: 'oss.example.test',
        username: 'example-ak',
        password: 'example-sk'
      }
    ])
  })

  it('recognizes SSH and Harbor and leaves an absent registry address blank', () => {
    const { drafts } = parseCredentialText(
      [
        'ssh -p 2222 dev@ssh.example.test',
        '密码：pass:with#symbols;',
        '',
        'ssh -p 65536 badport@ssh.example.test',
        '',
        "docker login harbor.example.test -u 'robot$team+ci'",
        'Secret: example-registry-secret'
      ].join('\n')
    )
    expect(drafts).toMatchObject([
      {
        kind: 'SSH',
        url: 'ssh.example.test:2222',
        username: 'dev',
        password: 'pass:with#symbols;'
      },
      {
        kind: 'SSH',
        url: 'ssh.example.test',
        username: 'badport',
        warnings: [expect.stringContaining('端口')]
      },
      {
        kind: 'Harbor',
        url: 'harbor.example.test',
        username: 'robot$team+ci',
        password: 'example-registry-secret'
      }
    ])
    expect(
      parseCredentialText('{"name":"robot$team+ci","secret":"example","expires_at":0}').drafts
    ).toMatchObject([{ kind: 'Harbor', url: '', username: 'robot$team+ci', password: 'example' }])
    expect(
      parseCredentialText(
        `docker login --password='  p@ss;word  ' -u 'robot$team+ci' harbor.example.test:5000`
      ).drafts
    ).toMatchObject([
      {
        kind: 'Harbor',
        url: 'harbor.example.test:5000',
        username: 'robot$team+ci',
        password: '  p@ss;word  '
      }
    ])
    expect(
      parseCredentialText(`docker login -u 'robot$team+ci' harbor.example.test; unexpected`).drafts
    ).toEqual([])
  })

  it('supports generic labels and positional blocks without mixing multiple addresses', () => {
    expect(
      parseCredentialText('IP：192.0.2.10\n端口: 2222\n账号: test\n密码:  leading#;: trailing  ')
        .drafts
    ).toMatchObject([
      { url: '192.0.2.10:2222', username: 'test', password: ' leading#;: trailing  ' }
    ])
    expect(
      parseCredentialText('IP: 192.0.2.10\n账号: a\n密码: x\nIP: 192.0.2.11\n账号: b\n密码: y')
        .drafts
    ).toMatchObject([
      { url: '192.0.2.10', username: 'a', password: 'x' },
      { url: '192.0.2.11', username: 'b', password: 'y' }
    ])
    expect(parseCredentialText('192.0.2.10:2222 test testpassword').drafts).toMatchObject([
      { url: '192.0.2.10:2222', username: 'test', password: 'testpassword' }
    ])
  })

  it('does not merge explicit service kinds simply because they are adjacent', () => {
    expect(
      parseCredentialText(
        'SSH Host: 192.0.2.10\nHarbor Username: robot$deploy\nHarbor Secret: fixture'
      ).drafts
    ).toMatchObject([
      { kind: 'SSH', url: '192.0.2.10', username: '', password: '' },
      { kind: 'Harbor', url: '', username: 'robot$deploy', password: 'fixture' }
    ])
    expect(
      parseCredentialText(
        'Address: postgresql://dbuser:pwd@db.example/test\nOSS AK: access\nOSS SK: example'
      ).drafts
    ).toMatchObject([
      { kind: 'PostgreSQL', url: 'db.example/test', username: 'dbuser', password: 'pwd' },
      { kind: '阿里云 OSS', url: '', username: 'access', password: 'example' }
    ])
  })

  it('clears conflicts and overlong fields, and does not forward unsupported or secret-bearing addresses', () => {
    const { drafts } = parseCredentialText(
      [
        '地址: https://not-user:not-password@host.example/signed?secret=not-in-output',
        '账号: test',
        '密码: one',
        '密码: two'
      ].join('\n')
    )
    expect(drafts).toMatchObject([
      { url: '', username: 'test', password: '', warnings: expect.any(Array) }
    ])
    expect(JSON.stringify(drafts)).not.toMatch(/not-user|not-password|not-in-output/)
    expect(parseCredentialText('ldap://user:password@excluded.example').drafts).toEqual([])
    expect(parseCredentialText(`账号: demo\n密码: ${'X'.repeat(2049)}`).drafts).toMatchObject([
      { username: 'demo', password: '', warnings: [expect.stringContaining('过长')] }
    ])
    expect(parseCredentialText(' '.repeat(20))).toMatchObject({
      drafts: [],
      reason: expect.any(String)
    })
    expect(parseCredentialText('x'.repeat(65537))).toMatchObject({
      drafts: [],
      reason: expect.stringContaining('64 KiB')
    })
  })

  it('parses Spring YAML middleware, MyBatis-Plus dynamic datasources, .NET JSON sections, .env, and Chinese ops blocks', () => {
    const springYaml = parseCredentialText(
      [
        'spring:',
        '  config:',
        '    activate:',
        '      on-profile: prod',
        '  datasource:',
        '    dynamic:',
        '      datasource:',
        '        master:',
        '          url: jdbc:mysql://10.0.1.10:3306/orders?useSSL=true',
        '          username: order_rw',
        '          password: "123456"',
        '  data:',
        '    redis:',
        '      host: 10.0.1.20',
        '      port: 6379',
        '      database: 2',
        '      password: redis#pass',
        '      ssl:',
        '        enabled: true',
        '  rabbitmq:',
        '    host: 10.0.1.30',
        '    port: 5672',
        '    username: mq_app',
        '    password: mq:secret',
        '    virtual-host: /orders',
        '  kafka:',
        '    bootstrap-servers: 10.0.1.40:9092,10.0.1.41:9092',
        '    properties:',
        '      security.protocol: SASL_SSL',
        '      sasl.jaas.config: org.apache.kafka.common.security.plain.PlainLoginModule required username="kuser" password="kpass";',
        '  cloud:',
        '    nacos:',
        '      server-addr: 10.0.1.50:8848',
        '      username: nacos',
        '      password: nacos-secret',
        '      config:',
        '        namespace: prod-ns'
      ].join('\n')
    )
    expect(springYaml.drafts).toMatchObject([
      {
        kind: 'MySQL',
        suggestedCategory: 'database',
        url: '10.0.1.10:3306/orders',
        username: 'order_rw',
        password: '123456',
        connectionHint: { engine: 'mysql', environment: 'prod', tls: true }
      },
      {
        kind: 'Redis',
        suggestedCategory: 'middleware',
        url: '10.0.1.20:6379/2',
        password: 'redis#pass',
        connectionHint: { engine: 'redis', environment: 'prod', tls: true, database: '2' }
      },
      {
        kind: 'RabbitMQ',
        suggestedCategory: 'middleware',
        url: '10.0.1.30:5672',
        username: 'mq_app',
        password: 'mq:secret',
        connectionHint: { engine: 'rabbitmq', environment: 'prod', database: '/orders' }
      },
      {
        kind: 'Kafka',
        suggestedCategory: 'middleware',
        url: '10.0.1.40:9092,10.0.1.41:9092',
        username: 'kuser',
        password: 'kpass',
        connectionHint: { engine: 'kafka', environment: 'prod', tls: true }
      },
      {
        kind: 'Nacos',
        suggestedCategory: 'middleware',
        url: '10.0.1.50:8848/prod-ns',
        username: 'nacos',
        password: 'nacos-secret',
        connectionHint: { engine: 'nacos', environment: 'prod', database: 'prod-ns' }
      }
    ])

    const dotnetJson = parseCredentialText(
      JSON.stringify({
        ConnectionStrings: {
          RedisCache: '10.0.2.20:6379,password=rpass,defaultDatabase=1'
        },
        MinIO: {
          Endpoint: 'https://minio.internal:9000',
          AccessKey: 'minioadmin',
          SecretKey: 'miniosecret',
          Bucket: 'docs',
          UseSSL: true
        }
      })
    )
    expect(dotnetJson.drafts).toMatchObject([
      { kind: 'Redis', url: '10.0.2.20:6379/1', password: 'rpass' },
      {
        kind: 'MinIO',
        url: 'https://minio.internal:9000',
        username: 'minioadmin',
        password: 'miniosecret',
        connectionHint: { database: 'docs', tls: true }
      }
    ])

    const envRes = parseCredentialText(
      [
        'PROD_RABBITMQ_HOST=mq.prod.internal',
        'PROD_RABBITMQ_PORT=5672',
        'PROD_RABBITMQ_USER=prod_mq',
        'PROD_RABBITMQ_PASS=prod_secret',
        'TEST_NACOS_SERVER_ADDR=nacos.test.internal:8848',
        'TEST_NACOS_USERNAME=nacos_test',
        'TEST_NACOS_PASSWORD=nacos_pwd'
      ].join('\n')
    )
    expect(envRes.drafts).toMatchObject([
      {
        kind: 'RabbitMQ',
        username: 'prod_mq',
        password: 'prod_secret',
        connectionHint: { environment: 'prod' }
      },
      {
        kind: 'Nacos',
        username: 'nacos_test',
        password: 'nacos_pwd',
        connectionHint: { environment: 'test' }
      }
    ])

    const opsChat = parseCredentialText(
      [
        '生产 MySQL',
        '主机: 10.0.8.10',
        '端口: 3306',
        '库名: billing',
        '账号: billing_app',
        '密码: Bill#2026',
        '',
        '测试环境 Redis',
        '连接地址: 10.0.8.20:6379',
        '密码: TestRedis!99'
      ].join('\n')
    )
    expect(opsChat.drafts).toMatchObject([
      {
        kind: 'MySQL',
        url: '10.0.8.10:3306/billing',
        username: 'billing_app',
        password: 'Bill#2026',
        connectionHint: { engine: 'mysql', environment: 'prod', database: 'billing' }
      },
      {
        kind: 'Redis',
        url: '10.0.8.20:6379',
        password: 'TestRedis!99',
        connectionHint: { engine: 'redis', environment: 'test' }
      }
    ])
  })
})
