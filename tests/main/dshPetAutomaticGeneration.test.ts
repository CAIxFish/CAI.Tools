import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { patchedFixture } from '../helpers/desktopPetPatchedFixture'

const { createPetStorage } = createRequire(import.meta.url)(
  '../../resources/desktop-pet-storage.cjs'
)
let fixture: Awaited<ReturnType<typeof patchedFixture>>,
  next = 0
const previousHome = process.env.CAI_DESKTOP_PET_HOME
beforeAll(async () => {
  fixture = await patchedFixture()
  process.env.CAI_DESKTOP_PET_HOME = fixture.owner
}, 90_000)
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-04T00:00:00Z'))
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})
afterAll(async () => {
  if (previousHome === undefined) delete process.env.CAI_DESKTOP_PET_HOME
  else process.env.CAI_DESKTOP_PET_HOME = previousHome
  await fixture?.dispose()
})

/**
 * 创建确定性异步屏障。
 * @returns 完成入口和 Promise。
 */
function barrier() {
  let release!: (value?: any) => void
  const promise = new Promise<any>((done) => {
    release = done
  })
  return { release, promise }
}

/**
 * 组合真实patched调度/记忆模块与显式模型替身。
 * @param count 配置的宠物数量。
 * @returns 真实领域对象、模型计数与宿主门控。
 */
async function service(count = 1) {
  const userRoot = join(fixture.owner, 'generation' + ++next)
  await mkdir(userRoot)
  const paths = {
    defaultFile: fixture.defaultFile,
    userFile: join(userRoot, 'main-config.jsonc'),
    legacyUserFile: join(userRoot, 'main-config.json'),
    petDir: join(userRoot, 'pet')
  }
  const baseline = fixture.api.readAllConfig(paths).main
  const pets = Array.from({ length: count }, (_, i) => ({
    ...baseline.pets[0],
    id: i === 0 ? 'main' : 'second',
    name: '测试伙伴' + i,
    balanceEnabled: false,
    whisperEnabled: true
  }))
  await writeFile(
    paths.userFile,
    JSON.stringify({
      pets,
      chatImageEnabled: false,
      chatAnimationEnabled: false,
      whisperImageEnabled: false,
      eventsRefreshSec: { whisper: 300, sleepTalk: 60 }
    })
  )
  let enabled = true,
    epoch = 0,
    sleeping = false
  const stream = vi.fn(async function* () {
    yield { type: 'text', text: 'real generated reply' }
  })
  const writes = vi.fn(),
    effects: Array<() => void> = [],
    log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const storage = createPetStorage({ paths, readConfig: () => fixture.api.readAllConfig(paths) })
  const policy = {
    isReady: () => enabled,
    automaticGenerationGuard: () => {
      const captured = epoch
      return () => enabled && captured === epoch
    }
  }
  const ctx = {
    standaloneAi: policy,
    caiPetStorage: storage,
    llm: { stream } as any,
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    effect: (effect: () => unknown) => {
      const dispose = effect()
      if (typeof dispose === 'function') effects.push(dispose as () => void)
    }
  }
  const chat = fixture.api.createChatMemory({
    ctx,
    configPaths: paths,
    log,
    memeDirsFor: () => [],
    playback: { create: vi.fn() },
    state: { writePet: writes },
    userRoot
  })
  const deps = {
    ctx,
    configPaths: paths,
    log,
    balancePeriodSec: () => 1800,
    whisperPeriodSec: () => 300,
    standaloneAiPolicy: () => policy,
    lastWhisperAt: chat.lastWhisperAt,
    lock: { locked: () => false },
    sleep: { sleeping: () => sleeping, ids: () => (sleeping ? ['main'] : []) },
    publishWhisper: chat.publishWhisper,
    publishSleepTalk: chat.publishSleepTalk,
    refreshBalance: vi.fn(async () => undefined)
  }
  return {
    ctx,
    chat,
    stream,
    writes,
    paths,
    storage,
    start: () => fixture.api.registerLoops(deps),
    setEnabled: (value: boolean) => {
      if (value !== enabled) {
        enabled = value
        epoch++
      }
    },
    setSleeping: (value: boolean) => {
      sleeping = value
    },
    dispose: () => {
      for (const dispose of effects) dispose()
    }
  }
}

describe('real automatic generation source gates', () => {
  it.each(['hidden', 'paused', 'suppressed'])(
    'does not start sleep-talk requests while %s',
    async () => {
      const s = await service()
      s.setSleeping(true)
      s.setEnabled(false)
      s.start()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(s.stream).not.toHaveBeenCalled()
      expect(s.writes).not.toHaveBeenCalled()
      s.setEnabled(true)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(s.stream).toHaveBeenCalledOnce()
      s.dispose()
    }
  )

  it.each(['hidden', 'paused', 'suppressed'])(
    'drops queued second pets and stale generated results after %s is restored',
    async () => {
      const s = await service(2),
        wait = barrier()
      s.stream.mockImplementationOnce(async function* () {
        await wait.promise
        yield { type: 'text', text: 'stale first result' }
      })
      s.start()
      await vi.waitFor(() => expect(s.stream).toHaveBeenCalledOnce())
      s.setEnabled(false)
      s.setEnabled(true)
      wait.release()
      await vi.advanceTimersByTimeAsync(10_100)
      expect(s.stream).toHaveBeenCalledOnce()
      expect(s.writes).not.toHaveBeenCalled()
      s.dispose()
    }
  )

  it('checks the epoch after asynchronous model capability preparation', async () => {
    const s = await service(),
      wait = barrier()
    s.ctx.llm.resolveModelInfo = vi.fn(() => wait.promise)
    const guard = s.ctx.standaloneAi.automaticGenerationGuard()
    const pending = fixture.api.generateWhisper(s.ctx, { system: 'synthetic', canGenerate: guard })
    await vi.waitFor(() => expect(s.ctx.llm.resolveModelInfo).toHaveBeenCalledOnce())
    s.setEnabled(false)
    s.setEnabled(true)
    wait.release(undefined)
    await expect(pending).resolves.toMatchObject({ ok: false })
    expect(s.stream).not.toHaveBeenCalled()
  })

  it('does not start the fallback model after the host invalidates an autonomous request', async () => {
    const s = await service(),
      guard = s.ctx.standaloneAi.automaticGenerationGuard()
    s.stream.mockImplementationOnce(async function* () {
      s.setEnabled(false)
      throw new Error('first candidate failed')
    })
    await expect(
      fixture.api.generateWhisper(s.ctx, {
        system: 'synthetic',
        preferred: { provider: 'preferred', model: 'first' },
        canGenerate: guard
      })
    ).resolves.toMatchObject({ ok: false })
    expect(s.stream).toHaveBeenCalledOnce()
  })

  it('completes submitted chat while hidden and permits a second explicit chat', async () => {
    const s = await service(),
      wait = barrier()
    s.stream.mockImplementationOnce(async function* () {
      await wait.promise
      yield { type: 'text', text: 'chat survives hide' }
    })
    const pending = s.chat.chatWithPet('main', 'synthetic user message')
    await vi.waitFor(() => expect(s.stream).toHaveBeenCalledOnce())
    s.setEnabled(false)
    wait.release()
    await expect(pending).resolves.toMatchObject({ ok: true, text: 'chat survives hide' })
    await expect(s.chat.chatWithPet('main', 'another explicit message')).resolves.toMatchObject({
      ok: true
    })
    expect(s.stream).toHaveBeenCalledTimes(2)
    const disk = JSON.parse(await readFile(join(s.paths.userFile, '../memory.json'), 'utf8'))
    expect(disk.main.main.messages).toHaveLength(4)
  })
})
