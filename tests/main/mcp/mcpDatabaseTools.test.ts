import { afterEach, expect, it, vi } from 'vitest'
import { registerDatabaseBuiltinTools } from '../../../src/main/core/mcp/builtinTools'
import { DbCredentialStore } from '../../../src/main/core/mcp/db/dbCredentialStore'
import { computeTableFingerprint } from '../../../src/main/core/mcp/db/dbDdlParser'
import { DbQueryExecutor } from '../../../src/main/core/mcp/db/dbQueryExecutor'
import { DbSourceStore } from '../../../src/main/core/mcp/db/dbSourceStore'
import type { DbEnginePool } from '../../../src/main/core/mcp/db/engines/types'
import { McpHttpServer, type McpApprovalHandler } from '../../../src/main/core/mcp/mcpHttpServer'
import type { DbTableConfig } from '../../../src/shared/mcp/mcpDbTypes'

const servers: McpHttpServer[] = []
const queryTool = 'cai_db_query'
const sql = 'SELECT phone FROM customers WHERE name = ?'
const param = 'synthetic-argument-1947'
const samplePhone = '13912345678'

afterEach(() => {
  for (const server of servers.splice(0)) server.stop()
  vi.restoreAllMocks()
})

/**
 * 启动真实回环 MCP HTTP 宿主，使用模拟凭据和数据库驱动。
 * @returns 已启动的服务、测试客户端与两个数据源。
 */
async function startFixture() {
  const values = new Map<string, unknown>()
  const store = {
    get: <T>(key: string) => (values.get(key) as T) ?? null,
    put: (key: string, value: unknown) => {
      values.set(key, structuredClone(value))
    }
  }
  const credentials = new DbCredentialStore(store, {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text),
    decryptString: (data) => data.toString(),
    platform: 'win32'
  })
  const sources = new DbSourceStore(store, credentials)
  const columns = [
    { columnName: 'phone', dataType: 'varchar(20)' },
    { columnName: 'name', dataType: 'varchar(32)' }
  ]
  const table: DbTableConfig = {
    tableName: 'customers',
    objectType: 'table',
    enabled: true,
    fingerprint: computeTableFingerprint(columns),
    lastVerifiedAt: 0,
    fields: [
      {
        ...columns[0],
        typeFamily: 'string',
        action: 'mask_full',
        reviewStatus: 'confirmed',
        mandatoryCredential: false
      },
      {
        ...columns[1],
        typeFamily: 'string',
        action: 'allow',
        reviewStatus: 'confirmed',
        mandatoryCredential: false
      }
    ]
  }
  const pool = {
    inspect: vi
      .fn<DbEnginePool['inspect']>()
      .mockResolvedValue({ tableName: 'customers', objectType: 'table', columns }),
    execute: vi
      .fn<DbEnginePool['execute']>()
      .mockResolvedValue({ columns: [{ name: 'phone', family: 'string' }], rows: [[samplePhone]] }),
    close: vi.fn<DbEnginePool['close']>().mockResolvedValue(undefined)
  }
  const open = vi.fn().mockResolvedValue(pool)
  const executor = new DbQueryExecutor(sources, credentials, { mysql: open, mssql: open })
  const approval = vi
    .fn<McpApprovalHandler>()
    .mockResolvedValue({ outcome: 'approved_session', allowRawSecretOnce: true })
  const server = new McpHttpServer({
    store,
    approvalHandler: approval,
    pluginTools: {
      getAllDeclaredToolEntries: () => [],
      ensurePluginToolReady: async () => null,
      executeRegisteredTool: async () => null
    },
    onStopProtectedTools: () => {
      void executor.close()
    },
    onClientRevoked: (id) => sources.revokeClientAcrossAllSources(id)
  })
  registerDatabaseBuiltinTools(server, sources, executor)
  servers.push(server)
  const { client, plainToken } = server.createClient({
    displayName: '测试客户端',
    preset: 'developer'
  })
  for (const datasourceId of ['a', 'b']) {
    sources.saveSource({
      datasourceId,
      displayName: `测试库 ${datasourceId}`,
      engine: 'mysql',
      host: '127.0.0.1',
      username: 'reader',
      database: 'fixture',
      authorizedClientIds: [client.clientId],
      tables: [table]
    })
    credentials.setPassword(datasourceId, 'demo-password')
  }
  const port = await server.startAndWait(0)

  /**
   * 通过 HTTP 发送 MCP 请求。
   * @param method JSON-RPC 方法。
   * @param params 方法参数。
   * @param token 测试访问凭据。
   * @returns JSON-RPC 响应。
   */
  async function rpc(method: string, params?: unknown, token = plainToken) {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    })
    return response.json()
  }
  /**
   * 使用默认查询参数，允许覆盖字段验证预检行为。
   * @param args 覆盖参数。
   * @returns JSON-RPC 响应。
   */
  function query(args: Record<string, unknown> = {}) {
    return rpc('tools/call', {
      name: queryTool,
      arguments: { datasourceId: 'a', sql, params: [param], ...args }
    })
  }
  return { server, client, approval, pool, sources, rpc, query }
}

it('开发者预设默认隐藏数据库工具，未授权与不存在一律返回同一错误', async () => {
  const { server, client, sources, rpc, query, approval } = await startFixture()
  expect((await rpc('tools/list')).result.tools).toEqual([])
  expect((await query()).result.isError).toBe(true)
  server.updateClient(client.clientId, { toolPolicies: { [queryTool]: 'ask_once' } })
  sources.setClientAuthorization('b', client.clientId, false)
  expect((await rpc('tools/list')).result.tools).toMatchObject([
    { name: queryTool, annotations: { readOnlyHint: true } }
  ])
  expect((await query({ datasourceId: 'b' })).result).toEqual(
    (await query({ datasourceId: 'unknown' })).result
  )
  expect(approval).not.toHaveBeenCalled()

  await server.saveConfig({ enabled: true, allowLegacyApiKey: true })
  const legacy = server.getConfig().apiKey
  expect(legacy).toBeTruthy()
  const denied = await rpc(
    'tools/call',
    { name: queryTool, arguments: { datasourceId: 'a', sql, params: [param] } },
    legacy
  )
  expect(denied.result.isError).toBe(true)
})

it('先审查 SQL 再审批，按库隔离免审并强制脱敏', async () => {
  const { server, client, query, approval, pool, sources } = await startFixture()
  server.updateClient(client.clientId, { toolPolicies: { [queryTool]: 'ask_once' } })
  const invalid = await query({ sql: 'SELECT * FROM customers' })
  expect(JSON.stringify(invalid)).toContain('QUERY_REJECTED')
  expect(approval).not.toHaveBeenCalled()
  expect(pool.execute).not.toHaveBeenCalled()

  const first = await query()
  expect(first.result.structuredContent).toMatchObject({
    rows: [['******']],
    rowCount: 1,
    maskedColumnIndexes: [0]
  })
  expect(JSON.stringify(first)).not.toContain(samplePhone)
  expect(approval.mock.calls[0][0]).toMatchObject({
    args: {},
    safePreview: '{"datasource":"测试库 a","tables":["customers"]}',
    tool: { disallowRawSecretOnce: true }
  })
  await query()
  expect(approval).toHaveBeenCalledTimes(1)
  await query({ datasourceId: 'b' })
  expect(approval).toHaveBeenCalledTimes(2)
  sources.setClientAuthorization('a', client.clientId, false)
  sources.setClientAuthorization('a', client.clientId, true)
  await query()
  expect(approval).toHaveBeenCalledTimes(3)
  expect(server.listAuditLogs()[0]).toMatchObject({ rowCount: 1, redacted: true })
  expect(JSON.stringify(server.listAuditLogs())).not.toContain(param)
})

it('列出数据源与结构工具只返回当前客户端的授权信息', async () => {
  const { server, client, rpc, sources, pool } = await startFixture()
  const list = 'cai_db_list_sources'
  const describe = 'cai_db_describe_schema'
  server.updateClient(client.clientId, { toolPolicies: { [list]: 'allow', [describe]: 'allow' } })
  sources.setClientAuthorization('b', client.clientId, false)
  const visible = await rpc('tools/call', { name: list })
  expect(visible.result.structuredContent).toEqual({
    sources: [{ datasourceId: 'a', displayName: '测试库 a', engine: 'mysql' }]
  })
  const metadata = await rpc('tools/call', {
    name: describe,
    arguments: { datasourceId: 'a', tables: ['customers'] }
  })
  expect(metadata.result.structuredContent).toMatchObject({
    datasourceId: 'a',
    tables: [
      {
        tableName: 'customers',
        fields: [
          { columnName: 'phone', action: 'mask_full' },
          { columnName: 'name', action: 'allow' }
        ]
      }
    ]
  })
  const filtered = await rpc('tools/call', {
    name: describe,
    arguments: { datasourceId: 'a', tables: ['unknown'] }
  })
  expect(filtered.result.structuredContent.tables).toEqual([])
  expect(pool.execute).not.toHaveBeenCalled()
})

it('审批期间撤权后重授权须重新请求，执行期间收紧规则则丢弃已返回的驱动数据', async () => {
  const { server, client, query, approval, sources, pool } = await startFixture()
  server.updateClient(client.clientId, { toolPolicies: { [queryTool]: 'ask' } })
  approval.mockImplementationOnce(async () => {
    sources.setClientAuthorization('a', client.clientId, false)
    sources.setClientAuthorization('a', client.clientId, true)
    return { outcome: 'approved_once' }
  })
  expect(JSON.stringify(await query())).toContain('DB_SOURCE_UNAVAILABLE')
  expect(pool.execute).not.toHaveBeenCalled()
  pool.execute.mockImplementationOnce(async () => {
    sources.updateTablesAndRules('a', [])
    return { columns: [{ name: 'phone', family: 'string' }], rows: [[samplePhone]] }
  })
  const revoked = JSON.stringify(await query())
  expect(revoked).toContain('DB_SCHEMA_STALE')
  expect(revoked).not.toContain(samplePhone)
})

it('驱动异常落审计且不泄漏参数、SQL、原异常或日志', async () => {
  const { server, client, query, pool } = await startFixture()
  server.updateClient(client.clientId, { toolPolicies: { [queryTool]: 'allow' } })
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  pool.execute.mockRejectedValueOnce(new Error(`driver-private: ${param} ${sql}`))
  const result = await query()
  expect(JSON.stringify(result)).toContain('DB_EXECUTION_FAILED')
  expect(server.listAuditLogs()[0]).toMatchObject({ decision: 'failed' })
  const observed = JSON.stringify({
    result,
    logs: server.listAuditLogs(),
    errors: errors.mock.calls
  })
  expect(observed).not.toContain(param)
  expect(observed).not.toContain(sql)
  expect(observed).not.toContain('driver-private')
  server.setKillSwitch(true)
  await vi.waitFor(() => expect(pool.close).toHaveBeenCalledTimes(1))
})
