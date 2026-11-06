import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { patchedFixture } from '../helpers/desktopPetPatchedFixture'

const fs = createRequire(import.meta.url)('node:fs/promises')
let fixture: Awaited<ReturnType<typeof patchedFixture>>
let counter = 0

beforeAll(async () => {
  fixture = await patchedFixture()
}, 90_000)
afterEach(() => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
})
afterAll(async () => {
  await fixture?.dispose()
})

/**
 * 建立与其他测试隔离的真实上游待办存储。
 * @returns 文件位置与新建存储的方法。
 */
async function createService() {
  const directory = join(fixture.owner, `todo-${++counter}`)
  await mkdir(directory)
  const file = join(directory, 'todos.json')
  const make = () => new fixture.api.TodoStore({ file, log: { warn: vi.fn() }, now: () => 1000 })
  return { directory, file, make }
}

const item = {
  id: 'one',
  text: '保留',
  dueAt: null,
  done: false,
  createdAt: 1,
  updatedAt: 1,
  completedAt: null,
  lastRemindedAt: null
}

describe('patched todo storage protects original data', () => {
  it('creates missing data, serializes concurrent operations and reads it after restart', async () => {
    const { file, make } = await createService()
    const store = make()
    const [a, b] = await Promise.all([
      store.create({ text: '第一条', dueAt: null }),
      store.create({ text: '第二条', dueAt: null })
    ])
    expect(a.id).not.toBe(b.id)
    await store.update(a.id, { done: true })
    expect((await make().list()).map((value: any) => value.text).sort()).toEqual([
      '第一条',
      '第二条'
    ])
    const next = await make().create({ text: '重启后', dueAt: null })
    expect([a.id, b.id]).not.toContain(next.id)
    expect(JSON.parse(await readFile(file, 'utf8')).todos).toHaveLength(3)
  })

  it('retains valid legacy records that omitted optional fields', async () => {
    const { file, make } = await createService()
    await writeFile(file, JSON.stringify({ todos: [{ id: 'legacy', text: '旧记录' }] }))
    await make().create({ text: '新增', dueAt: null })
    const saved = JSON.parse(await readFile(file, 'utf8'))
    expect(saved.todos).toHaveLength(2)
    expect(saved.todos[0]).toMatchObject({ id: 'legacy', text: '旧记录' })
  })

  it.each([
    '{broken',
    'null',
    '{"version":2,"todos":[]}',
    '{"version":1,"todos":{}}',
    '{"version":1,"version":1,"todos":[]}',
    '{"version":1,"todos":[{"id":"one","text":"first","text":"second"}]}',
    JSON.stringify({ version: 1, todos: [item, item] }),
    JSON.stringify({ version: 1, todos: [item, { id: 'bad', text: '' }] }),
    JSON.stringify({ version: 1, todos: [{ ...item, custom: 'do not discard' }] }),
    JSON.stringify({ version: 1, todos: [{ ...item, text: ' 会变化 ' }] }),
    JSON.stringify({ version: 1, todos: [], custom: 'do not discard' })
  ])('rejects damaged, incompatible or lossy data without changing bytes: %s', async (original) => {
    const { directory, file, make } = await createService()
    await writeFile(file, original)
    const store = make()
    await expect(store.create({ text: '禁止覆盖', dueAt: null })).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe(original)
    expect(await readdir(directory)).toEqual(['todos.json'])
  })

  it('does not let an earlier cached read hide a later damaged file', async () => {
    const { file, make } = await createService()
    const store = make()
    await store.create({ text: '已有记录', dueAt: null })
    await writeFile(file, '{外部损坏')
    await expect(store.create({ text: '禁止覆盖', dueAt: null })).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe('{外部损坏')
  })

  it('rejects invalid UTF-8 without replacing bytes inside otherwise valid JSON', async () => {
    const { file, make } = await createService()
    const prefix = Buffer.from('{"version":1,"todos":[{"id":"legacy","text":"')
    const suffix = Buffer.from('"}]}')
    const original = Buffer.concat([prefix, Buffer.from([0xc3, 0x28]), suffix])
    await writeFile(file, original)
    await expect(make().create({ text: '禁止覆盖', dueAt: null })).rejects.toThrow()
    expect(await readFile(file)).toEqual(original)
  })

  it('rejects new transactions at close while draining already accepted writes', async () => {
    const { file, make } = await createService()
    const store = make()
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const opened = new Promise<void>((resolve) => {
      started = resolve
    })
    const originalOpen = fs.open
    vi.spyOn(fs, 'open').mockImplementation(async (...args: any[]) => {
      started()
      await gate
      return originalOpen(...args)
    })
    syncBuiltinESMExports()
    const first = store.create({ text: '排空一', dueAt: null })
    await opened
    const second = store.create({ text: '排空二', dueAt: null })
    const closing = store.close()
    expect(store.close()).toBe(closing)
    let drained = false
    void closing.then(() => {
      drained = true
    })
    try {
      await expect(store.list()).rejects.toThrow('Todo store is closed')
      expect(drained).toBe(false)
    } finally {
      release()
    }
    await Promise.all([first, second, closing])
    expect(JSON.parse(await readFile(file, 'utf8')).todos).toHaveLength(2)
    await expect(store.create({ text: '不能接受', dueAt: null })).rejects.toThrow(
      'Todo store is closed'
    )
  })

  it('propagates non-ENOENT read errors instead of treating them as empty', async () => {
    const { file, make } = await createService()
    await mkdir(file)
    await expect(make().create({ text: '禁止覆盖', dueAt: null })).rejects.toThrow()
  })

  it('preserves old bytes and cleans staging after atomic replacement failure', async () => {
    const { directory, file, make } = await createService()
    const original = JSON.stringify({ version: 1, todos: [item] })
    await writeFile(file, original)
    vi.spyOn(fs, 'rename').mockRejectedValue(
      Object.assign(new Error('injected rename'), { code: 'EIO' })
    )
    syncBuiltinESMExports()
    await expect(make().create({ text: '不会写入', dueAt: null })).rejects.toThrow(
      'injected rename'
    )
    expect(await readFile(file, 'utf8')).toBe(original)
    expect(await readdir(directory)).toEqual(['todos.json'])
  })

  it('preserves old bytes when creating the exclusive temporary file fails', async () => {
    const { directory, file, make } = await createService()
    const original = JSON.stringify({ version: 1, todos: [item] })
    await writeFile(file, original)
    vi.spyOn(fs, 'open').mockRejectedValue(
      Object.assign(new Error('injected open'), { code: 'EACCES' })
    )
    syncBuiltinESMExports()
    await expect(make().create({ text: '不会写入', dueAt: null })).rejects.toThrow('injected open')
    expect(await readFile(file, 'utf8')).toBe(original)
    expect(await readdir(directory)).toEqual(['todos.json'])
  })

  it.skipIf(process.platform !== 'win32')(
    'retries transient Windows sharing violations',
    async () => {
      const { file, make } = await createService()
      const originalRename = fs.rename
      const rename = vi
        .spyOn(fs, 'rename')
        .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EPERM' }))
        .mockImplementation(originalRename)
      syncBuiltinESMExports()
      await make().create({ text: '新待办', dueAt: null })
      expect(rename).toHaveBeenCalledTimes(2)
      expect(JSON.parse(await readFile(file, 'utf8')).todos[0].text).toBe('新待办')
    }
  )

  it.skipIf(process.platform !== 'win32')(
    'retains old data after repeated Windows sharing violations',
    async () => {
      const { directory, file, make } = await createService()
      const original = JSON.stringify({ version: 1, todos: [item] })
      await writeFile(file, original)
      const rename = vi
        .spyOn(fs, 'rename')
        .mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }))
      syncBuiltinESMExports()
      await expect(make().create({ text: '不会写入', dueAt: null })).rejects.toThrow('busy')
      expect(rename).toHaveBeenCalledTimes(4)
      expect(await readFile(file, 'utf8')).toBe(original)
      expect(await readdir(directory)).toEqual(['todos.json'])
    }
  )

  it('returns an explicit route failure when stored data cannot be read', async () => {
    const { file, make } = await createService()
    const original = '{坏数据'
    await writeFile(file, original)
    const result = await fixture.api.handleTodoRoutes(
      { todos: make(), log: { warn: vi.fn() } },
      { rest: 'todos', method: 'POST', body: JSON.stringify({ text: '禁止覆盖' }) }
    )
    expect(result.obj).toMatchObject({ ok: false, reason: 'internal-error' })
    expect(await readFile(file, 'utf8')).toBe(original)
  })
})

describe('patched todo storage broadcasts committed changes', () => {
  it('publishes committed snapshots and stays consistent after reopening', async () => {
    const { make } = await createService()
    const store = make()
    const changes: any[] = []
    const stop = store.subscribe((change: any) => changes.push(change))
    const created = await store.create({ text: '广播记录', dueAt: null })
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ type: 'created', id: created.id })
    expect(changes[0].todos).toEqual([
      expect.objectContaining({ id: created.id, text: '广播记录' })
    ])
    await store.update(created.id, { done: true })
    expect(changes.at(-1)).toMatchObject({ type: 'updated', id: created.id })
    expect(changes.at(-1).todos[0]).toMatchObject({ done: true })
    await store.remove(created.id)
    expect(changes.at(-1)).toMatchObject({ type: 'removed', id: created.id, todos: [] })
    // 退订只停止推送，不影响存储本身；重开后仍读到同一份磁盘内容。
    stop()
    await store.create({ text: '退订后', dueAt: null })
    expect(changes).toHaveLength(3)
    expect((await make().list()).map((value: any) => value.text)).toEqual(['退订后'])
  })

  it('keeps writes successful when a subscriber throws and stays silent on failures', async () => {
    const { file, make } = await createService()
    const store = make()
    const listener = vi.fn(() => {
      throw new Error('injected listener')
    })
    store.subscribe(listener)
    const created = await store.create({ text: '仍然成功', dueAt: null })
    expect(created.text).toBe('仍然成功')
    expect(listener).toHaveBeenCalledTimes(1)
    // 提醒记账不是用户可见变更，不广播。
    await store.markReminded(created.id, 5)
    expect(listener).toHaveBeenCalledTimes(1)
    // 原子替换失败时必须保持沉默，不能先报成功。
    const original = await readFile(file, 'utf8')
    vi.spyOn(fs, 'rename').mockRejectedValue(
      Object.assign(new Error('injected rename'), { code: 'EIO' })
    )
    syncBuiltinESMExports()
    await expect(store.update(created.id, { text: '不会写入' })).rejects.toThrow('injected rename')
    expect(listener).toHaveBeenCalledTimes(1)
    expect(await readFile(file, 'utf8')).toBe(original)
  })
})

describe('patched todo conditional updates', () => {
  it('compares expected text and full-precision due time inside the shared queue', async () => {
    const { file, make } = await createService()
    const store = make()
    const changes: any[] = []
    store.subscribe((change: any) => changes.push(change))
    const original = await store.create({ text: '旧正文', dueAt: 12345 })
    changes.length = 0
    // 先排入兼容入口写入，再排入基于旧正文的原生编辑。
    const otherWrite = store.update(original.id, { text: '其他入口的新正文' })
    const staleWrite = store
      .update(
        original.id,
        { dueAt: 22222 },
        {
          text: '旧正文',
          dueAt: 12345
        }
      )
      .catch((error: Error) => error)
    await otherWrite
    const committed = await readFile(file, 'utf8')
    expect((await staleWrite).message).toBe('Todo has changed')
    expect(await readFile(file, 'utf8')).toBe(committed)
    expect(changes).toHaveLength(1)
    expect((await store.list())[0]).toMatchObject({ text: '其他入口的新正文', dueAt: 12345 })
    await expect(
      store.update(
        original.id,
        { done: true },
        {
          text: '其他入口的新正文',
          dueAt: 12344
        }
      )
    ).rejects.toThrow('Todo has changed')
    expect(changes).toHaveLength(1)
    const updated = await store.update(
      original.id,
      { dueAt: 22222 },
      {
        text: '其他入口的新正文',
        dueAt: 12345
      }
    )
    expect(updated).toMatchObject({ text: '其他入口的新正文', dueAt: 22222 })
    expect(changes).toHaveLength(2)
  })

  it('reports route conflicts explicitly without writing or broadcasting and preserves old clients', async () => {
    const { file, make } = await createService()
    const store = make()
    const created = await store.create({ text: '当前正文', dueAt: null })
    const listener = vi.fn()
    store.subscribe(listener)
    const deps = { todos: store, log: { warn: vi.fn() } }
    const request = (body: unknown) =>
      fixture.api.handleTodoRoutes(deps, {
        rest: `todos/${created.id}`,
        method: 'PATCH',
        body: JSON.stringify(body)
      })
    const before = await readFile(file, 'utf8')
    const conflict = await request({
      text: '不应保存',
      expected: { text: '过期正文', dueAt: null }
    })
    expect(conflict.obj).toMatchObject({ ok: false, reason: 'todo-conflict' })
    expect(await readFile(file, 'utf8')).toBe(before)
    expect(listener).not.toHaveBeenCalled()
    const success = await request({ dueAt: 1, expected: { text: '当前正文', dueAt: null } })
    expect(success.obj).toMatchObject({ ok: true, todo: { text: '当前正文', dueAt: 1 } })
    const legacy = await request({ text: '旧客户端仍可更新' })
    expect(legacy.obj).toMatchObject({ ok: true, todo: { text: '旧客户端仍可更新' } })
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it.each([
    null,
    [],
    {},
    { text: '原文' },
    { dueAt: null },
    { text: '原文', dueAt: null, extra: 1 },
    { text: ' 原文 ', dueAt: null },
    { text: '', dueAt: null },
    { text: '原文', dueAt: '12' },
    { text: '原文', dueAt: 9e15 }
  ])('rejects invalid expected baseline %j without touching disk', async (expected) => {
    const { file, make } = await createService()
    const store = make()
    const created = await store.create({ text: '原文', dueAt: null })
    const listener = vi.fn()
    store.subscribe(listener)
    const original = await readFile(file, 'utf8')
    const result = await fixture.api.handleTodoRoutes(
      { todos: store, log: { warn: vi.fn() } },
      {
        rest: `todos/${created.id}`,
        method: 'PATCH',
        body: JSON.stringify({ text: '更改', expected })
      }
    )
    expect(result.obj).toMatchObject({ ok: false, reason: 'bad-request' })
    expect(await readFile(file, 'utf8')).toBe(original)
    expect(listener).not.toHaveBeenCalled()
  })

  it('keeps not-found semantics and rejects malformed direct store baselines', async () => {
    const { make } = await createService()
    const store = make()
    const deps = { todos: store, log: { warn: vi.fn() } }
    const result = await fixture.api.handleTodoRoutes(deps, {
      rest: 'todos/missing',
      method: 'PATCH',
      body: JSON.stringify({ text: '更改', expected: { text: '原文', dueAt: null } })
    })
    expect(result.obj).toMatchObject({ ok: false, reason: 'todo-not-found' })
    await expect(store.update('missing', { text: '更改' }, {})).rejects.toThrow(
      'Invalid todo expected baseline'
    )
  })
})
