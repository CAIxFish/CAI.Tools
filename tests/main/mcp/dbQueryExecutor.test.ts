import { describe, expect, it, vi } from 'vitest'
import { DbCredentialStore } from '../../../src/main/core/mcp/db/dbCredentialStore'
import { computeTableFingerprint } from '../../../src/main/core/mcp/db/dbDdlParser'
import { DbQueryExecutor } from '../../../src/main/core/mcp/db/dbQueryExecutor'
import { DbSourceStore } from '../../../src/main/core/mcp/db/dbSourceStore'
import { reviewAndRebuildSql } from '../../../src/main/core/mcp/db/dbSqlGuard'
import type { DbEnginePool } from '../../../src/main/core/mcp/db/engines/types'
import type { DbTableConfig } from '../../../src/shared/mcp/mcpDbTypes'

/**
 * 建立带确认结构与模拟加密、驱动的执行器。
 * @param timeoutMs 可覆盖的执行超时。
 * @returns 数据源、驱动与查询执行入口。
 */
function fixture(timeoutMs = 1_000) {
  const memory = new Map<string, unknown>()
  const store = {
    get: <T>(key: string) => (memory.get(key) as T) ?? null,
    put: (key: string, value: unknown) => {
      memory.set(key, structuredClone(value))
    }
  }
  const credentials = new DbCredentialStore(store, {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text),
    decryptString: (buffer) => buffer.toString(),
    platform: 'win32'
  })
  const sources = new DbSourceStore(store, credentials)
  const columns = [{ columnName: 'phone', dataType: 'varchar(20)' }]
  const table: DbTableConfig = {
    tableName: 'users',
    enabled: true,
    objectType: 'table',
    fingerprint: computeTableFingerprint(columns),
    lastVerifiedAt: 0,
    fields: [
      {
        ...columns[0],
        typeFamily: 'string',
        action: 'mask_partial',
        partialMaskType: 'phone',
        reviewStatus: 'confirmed',
        mandatoryCredential: false
      }
    ]
  }
  const source = sources.saveSource({
    datasourceId: 'sample',
    displayName: '客户测试库',
    engine: 'mysql',
    host: '127.0.0.1',
    database: 'example',
    username: 'reader',
    authorizedClientIds: ['client'],
    tables: [table]
  })
  credentials.setPassword(source.datasourceId, 'original-password')
  const inspected = { tableName: 'users', objectType: 'table' as const, columns }
  const result = {
    columns: [{ name: 'phone', family: 'string' as const }],
    rows: [['13912345678']]
  }
  const pool = {
    execute: vi.fn<DbEnginePool['execute']>().mockResolvedValue(result),
    inspect: vi.fn<DbEnginePool['inspect']>().mockResolvedValue(inspected),
    close: vi.fn<DbEnginePool['close']>().mockResolvedValue(undefined)
  }
  const open = vi.fn().mockResolvedValue(pool)
  const executor = new DbQueryExecutor(
    sources,
    credentials,
    { mysql: open, mssql: open },
    timeoutMs
  )
  const plan = reviewAndRebuildSql({
    source,
    engine: 'mysql',
    sql: 'SELECT phone FROM users LIMIT 1'
  })
  return { credentials, sources, table, source, pool, open, executor, plan, result }
}

describe('数据库查询执行器', () => {
  it('按列结构核对结果并使用 N+1 确定实际交付行数', async () => {
    const { source, plan, pool, result, executor } = fixture()
    pool.execute.mockResolvedValueOnce({ ...result, rows: [...result.rows, ['13922222222']] })
    const value = await executor.execute(source, plan, 'client', new AbortController().signal)
    expect(pool.execute.mock.calls[0][0]).toContain('LIMIT 2')
    expect(value.payload).toMatchObject({
      rows: [['139****5678']],
      rowCount: 1,
      truncated: true,
      maskedColumnIndexes: [0]
    })
    expect(value.redacted).toBe(true)
    await expect(
      executor.execute(source, plan, 'client', new AbortController().signal)
    ).resolves.toMatchObject({ payload: { truncated: false } })
    expect(pool.inspect).toHaveBeenCalledTimes(1)
    await executor.close()
  })

  it.each(['timeout', 'disconnect', 'revoke'] as const)('中止 %s 并释放并发槽', async (reason) => {
    const { source, plan, pool, sources, result, executor } = fixture(
      reason === 'timeout' ? 100 : 1_000
    )
    const request = new AbortController()
    let started!: () => void
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    const cancelled = vi.fn()
    pool.execute.mockImplementationOnce(
      async (_sql, _params, signal) =>
        new Promise((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              cancelled()
              resolve(result)
            },
            { once: true }
          )
          started()
        })
    )
    const first = executor.execute(source, plan, 'client', request.signal)
    const outcome = expect(first).rejects.toMatchObject({ errorCode: 'QUERY_TIMEOUT' })
    await running
    if (reason === 'disconnect') request.abort()
    if (reason === 'revoke') sources.setClientAuthorization(source.datasourceId, 'client', false)
    await outcome
    expect(cancelled).toHaveBeenCalledTimes(1)
    if (reason === 'revoke') sources.setClientAuthorization(source.datasourceId, 'client', true)
    await expect(
      executor.execute(source, plan, 'client', new AbortController().signal)
    ).resolves.toMatchObject({ payload: { rowCount: 1 } })
    await executor.close()
  })

  it('同一数据源并发达到上限时直接拒绝，并共用建池操作', async () => {
    const { source, plan, pool, open, result, executor } = fixture()
    let finish!: () => void
    const blocked = new Promise<void>((resolve) => {
      finish = resolve
    })
    pool.execute.mockImplementation(async () => {
      await blocked
      return result
    })
    const signal = new AbortController().signal
    const pending = [
      executor.execute(source, plan, 'client', signal),
      executor.execute(source, plan, 'client', signal)
    ]
    await expect(executor.execute(source, plan, 'client', signal)).rejects.toMatchObject({
      errorCode: 'DB_CONCURRENCY_LIMITED'
    })
    finish()
    await Promise.all(pending)
    expect(open).toHaveBeenCalledTimes(1)
    await executor.close()
  })

  it('建池探针或结果列发现漂移时停止交付', async () => {
    const { source, plan, pool, result, sources, executor } = fixture()
    pool.execute.mockResolvedValueOnce({
      ...result,
      columns: [{ name: 'different', family: 'string' }]
    })
    await expect(
      executor.execute(source, plan, 'client', new AbortController().signal)
    ).rejects.toMatchObject({ errorCode: 'DB_SCHEMA_STALE' })
    expect(sources.getSourceById(source.datasourceId)?.tables[0].staleReason).toBeTruthy()
    await executor.close()
    const fresh = fixture()
    fresh.pool.inspect.mockResolvedValueOnce({
      tableName: 'users',
      objectType: 'table',
      columns: []
    })
    await expect(
      fresh.executor.execute(fresh.source, fresh.plan, 'client', new AbortController().signal)
    ).rejects.toMatchObject({ errorCode: 'DB_SCHEMA_STALE' })
    expect(fresh.pool.execute).not.toHaveBeenCalled()
    await fresh.executor.close()
  })

  it('换密失败保留旧池和密码，成功关闭旧池', async () => {
    const { credentials, source, plan, open, pool, executor } = fixture()
    await executor.execute(source, plan, 'client', new AbortController().signal)
    open.mockRejectedValueOnce(
      Object.assign(new Error('private-diagnostic'), { code: 'ER_ACCESS_DENIED_ERROR' })
    )
    await expect(executor.rotatePassword(source.datasourceId, 'invalid-password')).resolves.toEqual(
      { ok: false, kind: 'authentication' }
    )
    expect(credentials.getPassword(source.datasourceId)).toEqual({
      status: 'ok',
      password: 'original-password'
    })
    expect(pool.close).not.toHaveBeenCalled()
    const candidate = { ...pool, close: vi.fn().mockResolvedValue(undefined) }
    open.mockResolvedValueOnce(candidate)
    await expect(executor.rotatePassword(source.datasourceId, 'new-password')).resolves.toEqual({
      ok: true
    })
    expect(candidate.close).toHaveBeenCalledTimes(1)
    expect(pool.close).toHaveBeenCalledTimes(1)
    expect(credentials.getPassword(source.datasourceId)).toEqual({
      status: 'ok',
      password: 'new-password'
    })
  })
})
