import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const fs = require('node:fs/promises') as typeof import('node:fs/promises')
const { createPetStorage } = require('../../resources/desktop-pet-storage.cjs')
const owners: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const owner of owners.splice(0)) {
    if (
      !resolve(owner).startsWith(resolve('test-results') + '\\') &&
      !resolve(owner).startsWith(resolve('test-results') + '/')
    )
      throw new Error('Unsafe fixture cleanup')
    await rm(owner, { recursive: true, force: true })
  }
})

/**
 * 建立没有真实用户数据的持久化夹具。
 * @returns 路径、原始字节和实际存储服务。
 */
async function fixture() {
  await mkdir('test-results', { recursive: true })
  const owner = await mkdtemp(resolve('test-results/pet-storage-'))
  owners.push(owner)
  const paths = {
    defaultFile: join(owner, 'defaults.jsonc'),
    userFile: join(owner, 'data/main-config.jsonc'),
    legacyUserFile: join(owner, 'data/main-config.json'),
    petDir: join(owner, 'data/pet')
  }
  await mkdir(join(owner, 'data'), { recursive: true })
  await writeFile(paths.defaultFile, '// defaults\n{"name":"default"}\n')
  const old = '// exact old bytes\n{"name":"old"}\n'
  await writeFile(paths.userFile, old)
  const readConfig = async () => {
    const raw = await readFile(paths.userFile, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '{"name":"default"}'
      throw error
    })
    return { main: JSON.parse(raw.replace(/^\/\/[^\n]*\n/gm, '')) }
  }
  return { owner, paths, old, readConfig, store: createPetStorage({ paths, readConfig }) }
}

/**
 * 创建无需真实等待的屏障。
 * @returns Promise 及完成入口。
 */
function barrier() {
  let release!: () => void
  const promise = new Promise<void>((done) => {
    release = done
  })
  return { promise, release }
}

describe('desktop pet persistence authority', () => {
  it('rejects damaged memory without changing its original bytes', async () => {
    const f = await fixture()
    const memory = join(f.owner, 'data/memory.json')
    await expect(f.store.readMemoryStrict()).resolves.toEqual({})
    const valid = Buffer.from(
      '{"main":{"pet":{"messages":[{"role":"user","content":"hi","ts":1}]}}}'
    )
    await writeFile(memory, valid)
    expect(await f.store.readMemoryStrict()).toMatchObject({
      main: { pet: { messages: [{ content: 'hi' }] } }
    })
    const failedRead = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(
      Object.assign(new Error('denied'), { code: 'EACCES' })
    )
    await expect(f.store.readMemoryStrict()).rejects.toThrow('denied')
    failedRead.mockRestore()
    expect(await readFile(memory)).toEqual(valid)
    for (const bytes of [
      Buffer.from('{"main":'),
      Buffer.from('{"main":{},"main":{}}'),
      Buffer.from('{"main":{"pet":{"messages":{}}}}'),
      Buffer.concat([
        Buffer.from('{"main":{"pet":{"messages":[{"content":"'),
        Buffer.from([0xff]),
        Buffer.from('"}]}}}')
      ])
    ]) {
      await writeFile(memory, bytes)
      await expect(f.store.readMemoryStrict()).rejects.toThrow()
      expect(await readFile(memory)).toEqual(bytes)
    }
  })
  it('uses stable raw-byte revisions across service instances and detects manual and kind edits', async () => {
    const f = await fixture(),
      first = await f.store.snapshot()
    expect(first).toMatchObject({
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      config: { main: { name: 'old' } }
    })
    expect(
      (await createPetStorage({ paths: f.paths, readConfig: f.readConfig }).snapshot()).revision
    ).toBe(first.revision)
    await writeFile(f.paths.userFile, f.old + '\n')
    const edited = await f.store.snapshot()
    expect(edited.revision).not.toBe(first.revision)
    await mkdir(f.paths.petDir)
    await writeFile(join(f.paths.petDir, '鲸鱼-config.jsonc'), '{"pets":[]}')
    expect((await f.store.snapshot()).revision).not.toBe(edited.revision)
  })

  it('accepts only one of two writes submitted with the same version', async () => {
    const f = await fixture(),
      { revision } = await f.store.snapshot()
    const operation = vi.fn(async () => {
      await f.store.writeTextAtomic(f.paths.userFile, '{"name":"saved"}')
      return { kind: 'json', status: 200, obj: { ok: true } }
    })
    const results = await Promise.all([
      f.store.runConfigRoute({ method: 'PUT', expectedRevision: `"${revision}"` }, operation),
      f.store.runConfigRoute({ method: 'PUT', expectedRevision: revision }, operation)
    ])
    expect(results.map((result) => result.status)).toEqual([200, 412])
    expect(results[1].headers.ETag).toBe(results[0].headers.ETag)
    expect(operation).toHaveBeenCalledOnce()
    expect(await readFile(f.paths.userFile, 'utf8')).toBe('{"name":"saved"}')
  })

  it('rejects malformed expected versions and retains compatibility without If-Match', async () => {
    const f = await fixture(),
      operation = vi.fn(async () => ({ kind: 'json', status: 200, obj: {} }))
    for (const value of ['*', '"' + 'a'.repeat(64) + '","' + 'b'.repeat(64) + '"', '../bad', 1])
      expect(
        (await f.store.runConfigRoute({ method: 'POST', expectedRevision: value }, operation))
          .status
      ).toBe(412)
    expect(operation).not.toHaveBeenCalled()
    expect((await f.store.runConfigRoute({ method: 'POST' }, operation)).status).toBe(200)
    expect(operation).toHaveBeenCalledOnce()
  })

  it('recovers configuration and memory queues after independent failures', async () => {
    const f = await fixture()
    await expect(
      f.store.runConfigRoute({ method: 'GET' }, async () => {
        throw new Error('config failed')
      })
    ).rejects.toThrow('config failed')
    await expect(f.store.snapshot()).resolves.toMatchObject({ config: { main: { name: 'old' } } })
    await expect(
      f.store.runMemoryTransaction(async () => {
        throw new Error('memory failed')
      })
    ).rejects.toThrow('memory failed')
    await expect(f.store.runMemoryTransaction(async () => 'next')).resolves.toBe('next')
    await expect(f.store.idle()).resolves.toBeUndefined()
  })

  it('does not let a blocked chat memory transaction block configuration', async () => {
    const f = await fixture(),
      wait = barrier(),
      started = barrier()
    const memory = f.store.runMemoryTransaction(async () => {
      started.release()
      await wait.promise
      return 'chat saved'
    })
    await started.promise
    const snapshot = await f.store.snapshot()
    expect(snapshot.config.main.name).toBe('old')
    let drained = false
    const idle = f.store.idle().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    wait.release()
    await expect(memory).resolves.toBe('chat saved')
    await idle
  })

  it.each(['writeFile', 'sync', 'close', 'rename'])(
    'preserves exact old bytes after a %s failure and cleans its own staging file',
    async (step) => {
      const f = await fixture(),
        originalOpen = fs.open
      if (step === 'rename')
        vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('injected rename failure'))
      else
        vi.spyOn(fs, 'open').mockImplementationOnce(async (path, flags, mode) => {
          const handle = await originalOpen(path, flags, mode)
          const result = {
            writeFile: handle.writeFile.bind(handle),
            sync: handle.sync.bind(handle),
            close: handle.close.bind(handle)
          }
          result[step] = vi
            .fn()
            .mockRejectedValueOnce(new Error('injected ' + step + ' failure'))
            .mockImplementation(result[step])
          return result as any
        })
      await expect(f.store.writeTextAtomic(f.paths.userFile, '{"name":"new"}')).rejects.toThrow(
        'injected'
      )
      expect(await readFile(f.paths.userFile, 'utf8')).toBe(f.old)
      expect(await readdir(join(f.owner, 'data'))).toEqual(['main-config.jsonc'])
    }
  )

  it('does not delete a staging name it failed to create', async () => {
    const f = await fixture()
    const unlink = vi.spyOn(fs, 'unlink')
    vi.spyOn(fs, 'open').mockRejectedValueOnce(
      Object.assign(new Error('exists'), { code: 'EEXIST' })
    )
    await expect(f.store.writeTextAtomic(f.paths.userFile, 'new')).rejects.toThrow('exists')
    expect(unlink).not.toHaveBeenCalled()
    expect(await readFile(f.paths.userFile, 'utf8')).toBe(f.old)
  })

  it.skipIf(process.platform !== 'win32')(
    'retries a transient Windows sharing failure',
    async () => {
      const f = await fixture()
      const originalRename = fs.rename
      const rename = vi
        .spyOn(fs, 'rename')
        .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EPERM' }))
        .mockImplementation(originalRename)
      await f.store.writeTextAtomic(f.paths.userFile, 'new')
      expect(rename).toHaveBeenCalledTimes(2)
      expect(await readFile(f.paths.userFile, 'utf8')).toBe('new')
    }
  )

  it.skipIf(process.platform !== 'win32')(
    'preserves old bytes after persistent Windows sharing failure',
    async () => {
      const f = await fixture()
      const rename = vi
        .spyOn(fs, 'rename')
        .mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }))
      await expect(f.store.writeTextAtomic(f.paths.userFile, 'new')).rejects.toThrow('busy')
      expect(rename).toHaveBeenCalledTimes(4)
      expect(await readFile(f.paths.userFile, 'utf8')).toBe(f.old)
      expect(await readdir(join(f.owner, 'data'))).toEqual(['main-config.jsonc'])
    }
  )

  it('replaces only the selected file and leaves unrelated temporary files intact', async () => {
    const f = await fixture(),
      unrelated = join(f.owner, 'data/.other-writer.tmp')
    await writeFile(unrelated, 'keep')
    await f.store.writeTextAtomic(f.paths.userFile, '{"name":"new"}')
    expect(await readFile(unrelated, 'utf8')).toBe('keep')
    expect(await readFile(f.paths.userFile, 'utf8')).toBe('{"name":"new"}')
  })

  it.each([
    'outside.json',
    'pet/../outside.json',
    'pet/CON-config.json',
    'pet/bad.-config.json',
    'pet/bad/nested-config.json'
  ])('rejects an unowned or unsafe target %s', async (name) => {
    const f = await fixture()
    await expect(f.store.writeTextAtomic(join(f.owner, 'data', name), '{}')).rejects.toThrow()
    expect(await readFile(f.paths.userFile, 'utf8')).toBe(f.old)
  })

  it('refuses junctions and does not touch their outside target', async () => {
    const f = await fixture(),
      outside = join(f.owner, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'fish-config.json'), 'keep')
    await symlink(outside, f.paths.petDir, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(
      f.store.writeTextAtomic(join(f.paths.petDir, 'fish-config.json'), '{}')
    ).rejects.toThrow('link')
    expect(await readFile(join(outside, 'fish-config.json'), 'utf8')).toBe('keep')
    await expect(f.store.snapshot()).rejects.toThrow('link')
  })

  it('migrates legacy bytes once and never replaces an existing new file', async () => {
    const f = await fixture(),
      legacy = '// legacy comments\n{"name":"legacy"}\n'
    await writeFile(f.paths.legacyUserFile, legacy)
    await f.store.prepare()
    expect(await readFile(f.paths.userFile, 'utf8')).toBe(f.old)
    await rm(f.paths.userFile)
    await f.store.prepare()
    expect(await readFile(f.paths.userFile, 'utf8')).toBe(legacy)
    await expect(readFile(f.paths.legacyUserFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await f.store.prepare()
    expect(await readFile(f.paths.userFile, 'utf8')).toBe(legacy)
  })

  it('keeps both files when a new configuration wins the legacy migration race', async () => {
    const f = await fixture()
    await rm(f.paths.userFile)
    await writeFile(f.paths.legacyUserFile, '{"name":"legacy"}')
    const originalLink = fs.link
    vi.spyOn(fs, 'link').mockImplementationOnce(async (before, after) => {
      await writeFile(f.paths.userFile, 'new winner')
      return originalLink(before, after)
    })
    await f.store.prepare()
    expect(await readFile(f.paths.userFile, 'utf8')).toBe('new winner')
    expect(await readFile(f.paths.legacyUserFile, 'utf8')).toBe('{"name":"legacy"}')
    expect((await readdir(join(f.owner, 'data'))).sort()).toEqual([
      'main-config.json',
      'main-config.jsonc'
    ])
  })
})
