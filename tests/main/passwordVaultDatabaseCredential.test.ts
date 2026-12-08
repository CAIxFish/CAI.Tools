import { describe, expect, it } from 'vitest'
import {
  formatCredentialAddress,
  parseDatabaseCredential
} from '../../src/main/core/passwordVault/parseDatabaseCredential'

describe('password vault database connection text', () => {
  it('decodes PostgreSQL URI credentials once and preserves ordered endpoints', () => {
    const result = parseDatabaseCredential(
      'postgresql://app:p%2540ss%3Aword%20@db-a.example:5432,[2001:db8::2]:5433/orders?sslmode=require'
    )
    expect(result).toMatchObject({
      kind: 'PostgreSQL',
      name: 'PostgreSQL · orders',
      url: 'db-a.example:5432,[2001:db8::2]:5433/orders',
      username: 'app',
      password: 'p%40ss:word '
    })
    expect(result?.warnings).toHaveLength(1)
  })

  it('reads PostgreSQL JDBC options, Npgsql quoted values, and libpq escape syntax', () => {
    expect(
      parseDatabaseCredential('jdbc:postgresql://db.example:5555/app?user=demo&password=p%3B%3D')
    ).toMatchObject({ url: 'db.example:5555/app', username: 'demo', password: 'p;=' })
    expect(
      parseDatabaseCredential(
        'Host=db.example;Port=5555;Database=app;Username=demo;Password="p;= x";SSL Mode=Require'
      )
    ).toMatchObject({ kind: 'PostgreSQL', url: 'db.example:5555/app', password: 'p;= x' })
    expect(
      parseDatabaseCredential(
        "host=db-a,db-b port=5432,5433 dbname=app user=demo password='p;x=1\\' x'"
      )
    ).toMatchObject({ url: 'db-a:5432,db-b:5433/app', username: 'demo', password: "p;x=1' x" })
    expect(
      parseDatabaseCredential(String.raw`host=/var/run/postgresql dbname=app password=p\ `)
    ).toMatchObject({ url: '/var/run/postgresql/app', password: 'p ' })
    expect(
      parseDatabaseCredential('postgresql:///orders?host=%2Ftmp%2Fpg&port=5434')
    ).toMatchObject({ url: '/tmp/pg:5434/orders' })
    expect(
      parseDatabaseCredential("service=analytics dbname=orders user=demo password='server only'")
    ).toMatchObject({ url: 'DSN analytics', username: 'demo', password: 'server only' })
  })

  it('extracts MySQL JDBC, MariaDB, PHP PDO and SQLAlchemy values', () => {
    expect(
      parseDatabaseCredential(
        'jdbc:mysql:loadbalance://db-a:3306,db-b:3307/app?user=developer&password=one%2Btwo'
      )
    ).toMatchObject({
      kind: 'MySQL',
      url: 'db-a:3306,db-b:3307/app',
      username: 'developer',
      password: 'one+two'
    })
    expect(parseDatabaseCredential('mariadb://dev:abc@localhost:3306/app')).toMatchObject({
      kind: 'MariaDB',
      url: 'localhost:3306/app',
      password: 'abc'
    })
    expect(
      parseDatabaseCredential('mysql:host=localhost;dbname=test;charset=utf8mb4')
    ).toMatchObject({
      kind: 'MySQL',
      url: 'localhost/test'
    })
    expect(
      parseDatabaseCredential('postgresql+psycopg://dev:my%2Bpassword@db.example/app')
    ).toMatchObject({ kind: 'PostgreSQL', url: 'db.example/app', password: 'my+password' })
    expect(
      parseDatabaseCredential(
        'mssql+pyodbc://db.example/orders?odbc_connect=UID%3Dhidden%3BPWD%3Dhidden'
      )
    ).toMatchObject({ url: 'db.example/orders', username: '', password: '' })
  })

  it('retains raw password delimiters in Go MySQL DSNs', () => {
    expect(
      parseDatabaseCredential('dev:raw?/:+@tcp(db.example:3306)/orders?charset=utf8')
    ).toMatchObject({
      url: 'db.example:3306/orders',
      username: 'dev',
      password: 'raw?/:+'
    })
    expect(parseDatabaseCredential('dev:example@unix(/var/run/mysql.sock)/orders')).toMatchObject({
      url: '/var/run/mysql.sock/orders',
      username: 'dev',
      password: 'example'
    })
  })

  it('handles SQL Server JDBC braces, ADO quotes, and ODBC DSNs', () => {
    expect(
      parseDatabaseCredential(
        String.raw`jdbc:sqlserver://db.example\SQLEXPRESS:1433;databaseName=sales;user=app;password={pass;with}}brace}`
      )
    ).toMatchObject({
      url: String.raw`db.example\SQLEXPRESS:1433/sales`,
      username: 'app',
      password: 'pass;with}brace'
    })
    expect(
      parseDatabaseCredential(
        'Server=tcp:db.example,1433;Initial Catalog=sales;User ID=app;Password="p;w""d";'
      )
    ).toMatchObject({
      kind: 'SQL Server',
      url: 'db.example:1433/sales',
      username: 'app',
      password: 'p;w"d'
    })
    expect(
      parseDatabaseCredential(
        'Driver={ODBC Driver 18 for SQL Server};Server=tcp:db.example,1433;Database=sales;UID=app;PWD={p;w};'
      )
    ).toMatchObject({
      kind: 'SQL Server',
      url: 'db.example:1433/sales',
      username: 'app',
      password: 'p;w'
    })
    expect(parseDatabaseCredential('DSN=analytics;UID=app;PWD=demo')).toMatchObject({
      url: 'DSN analytics',
      username: 'app',
      password: 'demo'
    })
    expect(
      parseDatabaseCredential(
        'Server=db.example;Initial Catalog=sales;Integrated Security=SSPI;User ID=ignored;Password=ignored'
      )
    ).toMatchObject({ url: 'db.example/sales', username: '', password: '' })
  })

  it('does not assume an engine for shared connection string syntax', () => {
    expect(
      parseDatabaseCredential('Host=db;Database=app;Username=demo;Password=example')
    ).toMatchObject({
      kind: '数据库',
      url: 'db/app',
      username: 'demo',
      password: 'example'
    })
    expect(
      parseDatabaseCredential('Server=db;Password="secret;driver=literal";Initial Catalog=app')
    ).toMatchObject({ kind: 'SQL Server', url: 'db/app', password: 'secret;driver=literal' })
  })

  it('imports MongoDB SRV and Redis TLS without putting credentials or query options into addresses', () => {
    expect(
      parseDatabaseCredential(
        'mongodb+srv://reader:p%40ss@cluster.example/sales?authSource=admin&replicaSet=rs0'
      )
    ).toMatchObject({
      kind: 'MongoDB',
      url: 'cluster.example/sales',
      username: 'reader',
      password: 'p@ss'
    })
    expect(parseDatabaseCredential('rediss://:p%3A%40@cache.example:6380/2')).toMatchObject({
      kind: 'Redis',
      url: 'cache.example:6380/2',
      username: '',
      password: 'p:@'
    })
  })

  it('supports Oracle Easy Connect, SID, TNS alias and validated DESCRIPTION nodes', () => {
    expect(parseDatabaseCredential('jdbc:oracle:thin:@//db.example:1521/orders')).toMatchObject({
      kind: 'Oracle',
      url: 'db.example:1521/orders'
    })
    expect(
      parseDatabaseCredential('jdbc:oracle:thin:user/secret@db.example:1521:ORCL')
    ).toMatchObject({
      url: 'db.example:1521/ORCL',
      username: 'user',
      password: 'secret'
    })
    expect(parseDatabaseCredential('jdbc:oracle:thin:@my_tns')).toMatchObject({ url: 'TNS my_tns' })
    expect(
      parseDatabaseCredential(
        'jdbc:oracle:thin:@(DESCRIPTION=(ADDRESS_LIST=(ADDRESS=(HOST=db-a)(PORT=1521))(ADDRESS=(HOST=db-b)(PORT=1522)))(CONNECT_DATA=(SERVICE_NAME=orders)))'
      )
    ).toMatchObject({ url: 'db-a:1521,db-b:1522/orders' })
  })

  it('leaves conflicting and malformed values unresolved', () => {
    const conflicting = parseDatabaseCredential(
      'postgresql://app:one@db.example:77777/app?password=two'
    )
    expect(conflicting).toMatchObject({ url: 'db.example/app', username: 'app', password: '' })
    expect(conflicting?.warnings.length).toBeGreaterThan(1)
    expect(parseDatabaseCredential('postgresql://app:abc%GG@db.example/app')).toMatchObject({
      url: 'db.example/app',
      password: ''
    })
    expect(
      parseDatabaseCredential('postgresql://app:1234/not-a-host@db.example/app')
    ).toMatchObject({
      url: '',
      username: '',
      password: ''
    })
    expect(parseDatabaseCredential('postgresql://app:1234?rest@db.example/app')).toMatchObject({
      url: '',
      username: '',
      password: ''
    })
    expect(parseDatabaseCredential('postgresql://app:p@ss?rest@db.example/app')).toMatchObject({
      url: '',
      username: '',
      password: ''
    })
    expect(parseDatabaseCredential('postgresql://app:p@db.example/app?dbname=other')).toMatchObject(
      { url: 'db.example', username: 'app', password: 'p' }
    )
    expect(
      parseDatabaseCredential('jdbc:mysql://(host=db,port=3306,password=redacted)/app')
    ).toMatchObject({
      url: '',
      username: '',
      password: ''
    })
    expect(
      parseDatabaseCredential('jdbc:sqlserver://db;user=app;password={unterminated')
    ).toMatchObject({
      url: 'db',
      username: 'app',
      password: ''
    })
    expect(parseDatabaseCredential('ldap://user:pass@example')).toBeNull()
    expect(parseDatabaseCredential('What happened today?')).toBeNull()
  })

  it('parses RabbitMQ AMQP(S), domestic DB JDBC URIs, StackExchange.Redis, and CLI commands', () => {
    expect(
      parseDatabaseCredential('amqps://mq_user:p%40ss@mq.example:5671/%2Forders')
    ).toMatchObject({
      kind: 'RabbitMQ',
      suggestedCategory: 'middleware',
      url: 'mq.example:5671',
      username: 'mq_user',
      password: 'p@ss',
      connectionHint: {
        engine: 'rabbitmq',
        host: 'mq.example',
        port: '5671',
        database: '/orders',
        tls: true
      }
    })
    expect(
      parseDatabaseCredential('jdbc:dm://10.0.1.50:5236/SYSDBA?user=SYSDBA&password=Dm%23123')
    ).toMatchObject({
      kind: '达梦 DM',
      suggestedCategory: 'database',
      url: '10.0.1.50:5236/SYSDBA',
      username: 'SYSDBA',
      password: 'Dm#123'
    })
    expect(parseDatabaseCredential('jdbc:kingbase8://10.0.1.51:54321/appdb')).toMatchObject({
      kind: '人大金仓',
      suggestedCategory: 'database',
      url: '10.0.1.51:54321/appdb'
    })
    expect(parseDatabaseCredential('jdbc:clickhouse://10.0.1.52:8123/analytics')).toMatchObject({
      kind: 'ClickHouse',
      suggestedCategory: 'database',
      url: '10.0.1.52:8123/analytics'
    })
    expect(
      parseDatabaseCredential(
        '10.0.1.20:6379,10.0.1.21:6379,user=default,password=R@dis123,defaultDatabase=2,ssl=true,abortConnect=false'
      )
    ).toMatchObject({
      kind: 'Redis',
      suggestedCategory: 'middleware',
      url: '10.0.1.20:6379,10.0.1.21:6379/2',
      username: 'default',
      password: 'R@dis123',
      connectionHint: { engine: 'redis', tls: true, database: '2' }
    })
    expect(
      parseDatabaseCredential("mysql -h 10.0.1.12 -P 3306 -u root -p'P@ss 123' orders")
    ).toMatchObject({
      kind: 'MySQL',
      url: '10.0.1.12:3306/orders',
      username: 'root',
      password: 'P@ss 123'
    })
    expect(
      parseDatabaseCredential('redis-cli -h 10.0.1.20 -p 6380 --user ops -a secret --tls -n 3')
    ).toMatchObject({
      kind: 'Redis',
      url: '10.0.1.20:6380/3',
      username: 'ops',
      password: 'secret',
      connectionHint: { tls: true }
    })
    expect(
      parseDatabaseCredential("PGPASSWORD='pg secret' psql -h pg.internal -p 5432 -U app -d orders")
    ).toMatchObject({
      kind: 'PostgreSQL',
      url: 'pg.internal:5432/orders',
      username: 'app',
      password: 'pg secret'
    })
    expect(
      parseDatabaseCredential('mongosh "mongodb://root:m%40ngo@mongo.internal:27017/admin"')
    ).toMatchObject({
      kind: 'MongoDB',
      url: 'mongo.internal:27017/admin',
      username: 'root',
      password: 'm@ngo'
    })
  })

  it('formats only validated addresses, never user info or a query', () => {
    expect(formatCredentialAddress('db.example', '3306', 'orders')).toBe('db.example:3306/orders')
    expect(formatCredentialAddress('db.example:4336', '3306', 'orders')).toBe('db.example/orders')
    expect(formatCredentialAddress('999.1.2.3', '3306', 'orders')).toBe('')
    expect(formatCredentialAddress('user:pass@db.example', '3306')).toBe('')
    expect(formatCredentialAddress('db.example?password=ignored', '3306')).toBe('')
  })
})
