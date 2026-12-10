import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:net'
import { createServer as createMysqlServer } from 'mysql2'
import { expect, it, vi } from 'vitest'
import { testVaultConnection } from '../../src/main/core/passwordVault/testConnection'

const sql = vi.hoisted(() => ({ config: vi.fn(), connect: vi.fn(), close: vi.fn() }))

vi.mock('tedious', () => ({
  Connection: class {
    /**
     * Capture the normalized SQL Server configuration sent to the driver.
     * @param config Temporary server and account fields.
     * @returns Driver substitute.
     */
    constructor(config: unknown) {
      sql.config(config)
    }
    on = vi.fn()
    connect = sql.connect
    close = sql.close
  }
}))

const target = {
  host: '127.0.0.1',
  username: 'fixture',
  password: 'sample-only',
  port: '',
  database: '',
  tls: false
}

/**
 * Start a protocol fixture on a private loopback socket.
 * @param server Local test server.
 * @returns The ephemeral port as a form field.
 */
async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return String((server.address() as { port: number }).port)
}

it('Redis uses AUTH with the supplied account and reports login and database rejection' /**
 * Drive real Redis client traffic against a loopback RESP fixture.
 * @returns Completion of the fixture checks.
 */, async () => {
  const actions: string[] = []
  const server = createServer((socket) => {
    socket.on('data', (data) => {
      const wire = data.toString()
      const operation = wire.split('\r\n')[2]
      actions.push(operation)
      if (operation === 'AUTH') {
        socket.write(
          wire.includes('sample-only') ? '+OK\r\n' : '-WRONGPASS invalid credentials\r\n'
        )
      } else if (operation === 'SELECT') {
        socket.write(wire.includes('\r\n2\r\n') ? '+OK\r\n' : '-ERR DB index is out of range\r\n')
      }
    })
  })
  const port = await listen(server)
  const signal = new AbortController().signal
  try {
    const input = { ...target, engine: 'redis', port, database: '2' }
    await expect(testVaultConnection(input, signal)).resolves.toMatchObject({
      success: true,
      authenticated: true,
      databaseChecked: true
    })
    await expect(
      testVaultConnection({ ...input, password: 'incorrect' }, signal)
    ).resolves.toMatchObject({
      success: false,
      code: 'auth'
    })
    await expect(testVaultConnection({ ...input, database: '43' }, signal)).resolves.toMatchObject({
      success: false,
      code: 'database'
    })
    expect(actions).toEqual(['AUTH', 'SELECT', 'AUTH', 'AUTH', 'SELECT'])
  } finally {
    server.close()
  }
})

it('MySQL authenticates at the protocol handshake, selecting the configured database' /**
 * Use the real MySQL driver with a local handshake fixture.
 * @returns Completion of the handshake checks.
 */, async () => {
  const fixture = createMysqlServer()
  const network = (fixture as unknown as { _server: Server })._server
  fixture.on('connection', (connection) => {
    connection.on('error', () => {})
    connection.serverHandshake({
      protocolVersion: 10,
      serverVersion: '8.0.0-cai-test',
      connectionId: 1,
      statusFlags: 2,
      characterSet: 45,
      capabilityFlags: 0x88208,
      /**
       * Verify the client challenge response against the test password.
       * @param login The client's handshake packet fields.
       * @param finish Accept or reject the connection.
       * @returns No value.
       */
      authCallback(
        login: {
          user: string
          database: string
          authToken: Buffer
          authPluginData1: Buffer
          authPluginData2: Buffer
        },
        finish: (error: null, serverError?: { code: number; message: string }) => void
      ) {
        const first = createHash('sha1').update('sample-only').digest()
        const second = createHash('sha1').update(first).digest()
        const challenge = createHash('sha1')
          .update(login.authPluginData1)
          .update(login.authPluginData2)
          .update(second)
          .digest()
        const expected = Buffer.from(first.map((value, index) => value ^ challenge[index]))
        if (login.user !== 'fixture' || !login.authToken.equals(expected)) {
          finish(null, { code: 1045, message: 'Access denied for fixture' })
        } else if (login.database !== 'orders') {
          finish(null, { code: 1049, message: 'Unknown database' })
        } else {
          finish(null)
        }
      }
    })
  })
  const port = await listen(network)
  const signal = new AbortController().signal
  try {
    const input = { ...target, engine: 'mysql', port, database: 'orders' }
    await expect(testVaultConnection(input, signal)).resolves.toMatchObject({
      success: true,
      authenticated: true,
      databaseChecked: true
    })
    await expect(
      testVaultConnection({ ...input, password: 'incorrect' }, signal)
    ).resolves.toMatchObject({
      success: false,
      code: 'auth'
    })
    await expect(
      testVaultConnection({ ...input, database: 'unknown' }, signal)
    ).resolves.toMatchObject({
      success: false,
      code: 'database'
    })
  } finally {
    network.close()
  }
})

it('SQL Server passes the login and named instance to the driver and sanitizes failures' /**
 * Cover successful driver login, rejected credentials, and unavailable database.
 * @returns Completion of the login check.
 */, async () => {
  const input = {
    ...target,
    engine: 'sqlserver',
    host: 'server.test\\REPORTS',
    database: 'Orders',
    tls: true
  }
  const signal = new AbortController().signal
  sql.connect.mockImplementationOnce((finish) => finish())
  await expect(testVaultConnection(input, signal)).resolves.toMatchObject({
    success: true,
    authenticated: true,
    databaseChecked: true
  })
  expect(sql.config).toHaveBeenCalledWith(
    expect.objectContaining({
      server: 'server.test',
      authentication: {
        type: 'default',
        options: { userName: 'fixture', password: 'sample-only' }
      },
      options: expect.objectContaining({
        instanceName: 'REPORTS',
        database: 'Orders',
        encrypt: true,
        trustServerCertificate: false
      })
    })
  )
  sql.connect.mockImplementationOnce((finish) =>
    finish({ code: 'ELOGIN', message: 'unsafe: sample-only' })
  )
  const denied = await testVaultConnection(input, signal)
  expect(denied).toMatchObject({ success: false, code: 'auth' })
  expect(JSON.stringify(denied)).not.toContain('sample-only')
  sql.connect.mockImplementationOnce((finish) => finish({ code: 'ELOGIN', number: 4060 }))
  await expect(testVaultConnection(input, signal)).resolves.toMatchObject({
    success: false,
    code: 'database'
  })
  expect(sql.close).toHaveBeenCalledTimes(3)
})
