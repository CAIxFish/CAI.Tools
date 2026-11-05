import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { patchedFixture } from '../helpers/desktopPetPatchedFixture'

const { createPetStorage } = createRequire(import.meta.url)(
  '../../resources/desktop-pet-storage.cjs'
)
let fixture: Awaited<ReturnType<typeof patchedFixture>>,
  counter = 0
const previousHome = process.env.CAI_DESKTOP_PET_HOME
beforeAll(async () => {
  fixture = await patchedFixture()
  process.env.CAI_DESKTOP_PET_HOME = fixture.owner
}, 90_000)
afterEach(() => vi.unstubAllGlobals())
afterAll(async () => {
  if (previousHome === undefined) delete process.env.CAI_DESKTOP_PET_HOME
  else process.env.CAI_DESKTOP_PET_HOME = previousHome
  await fixture?.dispose()
})

/**
 * 建立真实patched配置路由与宿主存储的独立数据目录。
 * @returns 实际路由、存储和依赖替身。
 */
async function service() {
  const userRoot = join(fixture.owner, 'data' + ++counter)
  await mkdir(userRoot)
  const paths = {
    defaultFile: fixture.defaultFile,
    userFile: join(userRoot, 'main-config.jsonc'),
    legacyUserFile: join(userRoot, 'main-config.json'),
    petDir: join(userRoot, 'pet')
  }
  const storage = createPetStorage({ paths, readConfig: () => fixture.api.readAllConfig(paths) })
  await storage.prepare()
  const state = { writeSection: vi.fn(), writePet: vi.fn() },
    log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    requestRestart = vi.fn(async () => undefined)
  const ctx = { caiPetStorage: storage, logger: log }
  const deps = {
    ctx,
    configPaths: paths,
    userRoot,
    userConfigPath: paths.userFile,
    petConfigDir: paths.petDir,
    state,
    requestRestart,
    log,
    lock: { release: vi.fn() }
  }
  const { handlePetRoute } = fixture.api.createHttpRoute(deps)
  return { userRoot, paths, storage, state, log, ctx, deps, handlePetRoute, requestRestart }
}

describe('real patched configuration and memory integration', () => {
  it('shares ETag and rejects stale native/legacy saves without restarting twice', async () => {
    const s = await service(),
      initial = await s.handlePetRoute('/dsh-pet-7340/config', 'GET'),
      value = structuredClone(initial.obj.main)
    value.pets[0].name = 'saved through shared route'
    const saved = await s.handlePetRoute(
      '/dsh-pet-7340/config',
      'PUT',
      JSON.stringify(value),
      undefined,
      initial.headers.ETag
    )
    expect(saved.status).toBe(200)
    expect(saved.obj.main.pets[0].name).toBe('saved through shared route')
    value.pets[0].name = 'stale overwrite'
    const rejected = await s.handlePetRoute(
      '/dsh-pet-7340/config',
      'PUT',
      JSON.stringify(value),
      undefined,
      initial.headers.ETag
    )
    expect(rejected.status).toBe(412)
    expect(s.requestRestart).toHaveBeenCalledOnce()
    expect((await s.storage.snapshot()).config.main.pets[0].name).toBe('saved through shared route')
  })

  it('retains main/kind unknown fields only from the same existing id and preserves clearing semantics', async () => {
    const s = await service(),
      current = (await s.storage.snapshot()).config.main,
      pet = {
        ...current.pets[0],
        privateTuning: { keep: true },
        whisperPrompt: 'old override',
        sizePercent: 120,
        whisperEnabled: true
      }
    await writeFile(s.paths.userFile, JSON.stringify({ pets: [pet], customTop: 'keep' }))
    const raw = {
      ...current,
      pets: [
        {
          ...pet,
          name: 'renamed',
          privateTuning: { keep: false },
          newUnexpected: 'reject',
          whisperPrompt: '',
          sizePercent: null,
          whisperEnabled: undefined
        }
      ]
    }
    const saved = await s.handlePetRoute('/dsh-pet-7340/config', 'PUT', JSON.stringify(raw))
    expect(saved.obj.ok).not.toBe(false)
    const disk = JSON.parse(await readFile(s.paths.userFile, 'utf8'))
    expect(disk.customTop).toBe('keep')
    expect(disk.pets[0].privateTuning).toEqual({ keep: true })
    expect(disk.pets[0]).not.toHaveProperty('newUnexpected')
    expect(disk.pets[0]).not.toHaveProperty('whisperPrompt')
    expect(disk.pets[0]).not.toHaveProperty('sizePercent')
    expect(disk.pets[0]).not.toHaveProperty('whisperEnabled')
    await mkdir(s.paths.petDir)
    const kind = join(s.paths.petDir, 'kind-config.json')
    await writeFile(
      kind,
      JSON.stringify({ pets: [{ ...pet, id: 'kind-1' }], whisperPrompt: 'kind persona' })
    )
    const layer = await s.handlePetRoute(
      '/dsh-pet-7340/pet-config',
      'POST',
      JSON.stringify({
        entry: 'kind',
        pets: [{ ...pet, id: 'kind-1', privateTuning: 'ignored', newUnexpected: 1 }]
      })
    )
    expect(layer.obj.ok, JSON.stringify(layer.obj)).not.toBe(false)
    const kindDisk = JSON.parse(await readFile(kind, 'utf8'))
    expect(kindDisk.pets[0].privateTuning).toEqual({ keep: true })
    expect(kindDisk.whisperPrompt).toBe('kind persona')
    expect(kindDisk.pets[0]).not.toHaveProperty('newUnexpected')
  })

  it('keeps upstream unknown per-pet fields when a draft only carries fixed keys', async () => {
    const s = await service(),
      pet = (await s.storage.snapshot()).config.main.pets[0]
    // 模拟只重建固定字段的草稿，磁盘上的上游扩展字段必须先被读到再合并。
    await writeFile(
      s.paths.userFile,
      JSON.stringify({ pets: [{ ...pet, futureTuning: { level: 2 } }] })
    )
    const draft = {
      pets: [
        {
          id: pet.id,
          name: pet.name,
          size: pet.size,
          balanceEnabled: pet.balanceEnabled,
          display: pet.display,
          position: pet.position,
          whisperEnabled: pet.whisperEnabled
        }
      ]
    }
    const saved = await s.handlePetRoute('/dsh-pet-7340/config', 'PUT', JSON.stringify(draft))
    expect(saved.status).toBe(200)
    // 聚合读取只返回白名单视图，必须直接核对落盘原文才能证明扩展字段未丢。
    const disk = JSON.parse(await readFile(s.paths.userFile, 'utf8'))
    expect(disk.pets[0].futureTuning).toEqual({ level: 2 })
  })

  it('writes the exact commented built-in defaults through the atomic host writer', async () => {
    const s = await service(),
      spy = vi.spyOn(s.storage, 'writeTextAtomic')
    const result = await s.handlePetRoute('/dsh-pet-7340/config', 'POST')
    expect(result.obj.ok).not.toBe(false)
    expect(spy).toHaveBeenCalledOnce()
    expect(await readFile(s.paths.userFile, 'utf8')).toBe(
      await readFile(s.paths.defaultFile, 'utf8')
    )
  })

  it('preserves explicit false and does not copy unknown keys from a different instance id', async () => {
    const s = await service(),
      pet = (await s.storage.snapshot()).config.main.pets[0]
    const clean = fixture.api.saveUserConfig(
      {
        pets: [
          {
            ...pet,
            whisperEnabled: false,
            fixedEnabled: false,
            whisperPrompt: '',
            sizePercent: null,
            requestUnknown: 'ignored'
          }
        ]
      },
      {
        pets: [
          { ...pet, id: 'another', privateTuning: 'wrong owner' },
          {
            ...pet,
            privateTuning: 'correct owner',
            whisperEnabled: true,
            fixedEnabled: true,
            whisperPrompt: 'old',
            sizePercent: 125
          }
        ]
      }
    )
    expect(clean.pets[0]).toMatchObject({
      whisperEnabled: false,
      fixedEnabled: false,
      privateTuning: 'correct owner'
    })
    expect(clean.pets[0]).not.toHaveProperty('whisperPrompt')
    expect(clean.pets[0]).not.toHaveProperty('sizePercent')
    expect(clean.pets[0]).not.toHaveProperty('requestUnknown')
  })

  it('retains an existing special unknown key without changing object prototypes', async () => {
    const s = await service(),
      pet = (await s.storage.snapshot()).config.main.pets[0]
    const previous = { ...pet }
    Object.defineProperty(previous, '__proto__', {
      value: { privateTuning: true },
      enumerable: true
    })
    const clean = fixture.api.saveUserConfig({ pets: [pet] }, { pets: [previous] })
    expect(Object.hasOwn(clean.pets[0], '__proto__')).toBe(true)
    expect(clean.pets[0]['__proto__']).toEqual({ privateTuning: true })
    expect(Object.getPrototypeOf(clean.pets[0])).toBe(Object.prototype)
  })

  it('retains the original route behavior when the optional CAI storage capability is absent', async () => {
    const s = await service(),
      { handlePetRoute } = fixture.api.createHttpRoute({ ...s.deps, ctx: {} })
    const result = await handlePetRoute('/dsh-pet-7340/config', 'POST')
    expect(result.status).toBe(200)
    expect(result).not.toHaveProperty('headers.ETag')
    expect(await readFile(s.paths.userFile, 'utf8')).toBe(
      await readFile(s.paths.defaultFile, 'utf8')
    )
  })

  it('passes real HTTP If-Match metadata to the shared business handler', async () => {
    let registered: any
    const ctx = {
      effect: (fn: () => unknown) => fn(),
      webServer: {
        register: (spec: unknown) => {
          registered = spec
          return () => undefined
        }
      },
      logger: { warn: vi.fn() }
    }
    const business = vi.fn(async () => ({
      kind: 'json',
      status: 412,
      obj: { ok: false },
      headers: { ETag: '"current"' }
    }))
    fixture.api.registerHttpRoute(ctx, business)
    const req = Object.assign(new EventEmitter(), {
      method: 'DELETE',
      url: '/dsh-pet-7340/config',
      headers: { 'if-match': '"previous"' }
    })
    const res = Object.assign(new EventEmitter(), {
      writeHead: vi.fn(),
      end: vi.fn(),
      destroyed: false,
      writableEnded: false
    })
    await registered.handler(req, res)
    expect(business.mock.calls[0][4]).toBe('"previous"')
    expect(res.writeHead).toHaveBeenCalledWith(412, expect.objectContaining({ ETag: '"current"' }))
  })

  it('routes history deletion and orphan cleanup through the same memory queue and atomic writer', async () => {
    const s = await service(),
      memory = join(s.userRoot, 'memory.json')
    const model = { caiPetStorage: s.storage },
      queue = vi.spyOn(s.storage, 'runMemoryTransaction'),
      atomic = vi.spyOn(s.storage, 'writeTextAtomic')
    const chat = fixture.api.createChatMemory({
      ctx: model,
      configPaths: s.paths,
      log: s.log,
      memeDirsFor: () => [],
      playback: { create: vi.fn() },
      state: s.state,
      userRoot: s.userRoot
    })
    await writeFile(
      memory,
      JSON.stringify({
        main: {
          main: {
            messages: [
              { role: 'user', content: 'a', ts: 1 },
              { role: 'assistant', content: 'b', ts: 1 }
            ]
          },
          removed: { messages: [{ role: 'user', content: 'orphan', ts: 2 }] }
        }
      })
    )
    await chat.deleteHistory('main')
    expect(queue).toHaveBeenCalledOnce()
    expect(atomic).toHaveBeenCalledOnce()
    await expect(chat.deleteOrphans()).resolves.toMatchObject({ ok: true, pets: 1, messages: 1 })
    expect(queue).toHaveBeenCalledTimes(2)
    expect(atomic).toHaveBeenCalledTimes(2)
    expect(await readFile(memory, 'utf8')).toBe('{}')
  })

  it('refuses to rewrite incompatible history through the real chat service', async () => {
    const s = await service(),
      memory = join(s.userRoot, 'memory.json')
    const original = '{"main":{"main":{"messages":{"lost":"history"}}}}'
    await writeFile(memory, original)
    const chat = fixture.api.createChatMemory({
      ctx: { caiPetStorage: s.storage },
      configPaths: s.paths,
      log: s.log,
      memeDirsFor: () => [],
      playback: { create: vi.fn() },
      state: s.state,
      userRoot: s.userRoot
    })
    await expect(chat.deleteHistory('main')).rejects.toThrow('Invalid memory messages')
    await expect(chat.chatWithPet('main', 'new message')).rejects.toThrow('Invalid memory messages')
    expect(await readFile(memory, 'utf8')).toBe(original)
  })

  it('keeps standalone and browser client draft ETags after a 412', async () => {
    const responses = [
      new Response(JSON.stringify({ main: { pets: [] } }), { headers: { ETag: '"draft-one"' } }),
      new Response(JSON.stringify({ ok: false, message: '配置已变化' }), {
        status: 412,
        headers: { ETag: '"latest-two"' }
      }),
      new Response(JSON.stringify({ ok: false }), { status: 412 })
    ]
    const fetchMock = vi.fn(async () => responses.shift()!)
    vi.stubGlobal('fetch', fetchMock)
    const script = fixture.api.coreScript('/dsh-pet-7340', {
      voices: [],
      fonts: [],
      displays: [],
      corners: [],
      physics: {},
      font: {}
    })
    const call = new Function('fetch', 'location', 'history', script + ';return callApi;')(
      fetchMock,
      { hash: '', pathname: '/test' },
      { replaceState() {} }
    )
    await call('GET', '/config')
    await expect(call('PUT', '/config', { pets: [] })).rejects.toThrow('配置已变化')
    await expect(call('PUT', '/config', { pets: [] })).rejects.toThrow()
    expect(fetchMock.mock.calls[1][1].headers['If-Match']).toBe('"draft-one"')
    expect(fetchMock.mock.calls[2][1].headers['If-Match']).toBe('"draft-one"')
    const client = fixture.api.clientConfig
    fetchMock.mockReset()
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ main: { pets: [] } }), { headers: { ETag: '"browser-one"' } })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false }), { status: 412, headers: { ETag: '"new-two"' } })
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false }), { status: 412 }))
    await client.loadConfig()
    await client.saveConfig({ pets: [] }, false)
    await client.saveConfig({ pets: [] }, false)
    expect(fetchMock.mock.calls[1][1].headers['if-match']).toBe('"browser-one"')
    expect(fetchMock.mock.calls[2][1].headers['if-match']).toBe('"browser-one"')
  })
})
