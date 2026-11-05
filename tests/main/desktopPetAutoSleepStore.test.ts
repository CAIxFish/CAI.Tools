import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { patchedFixture } from '../helpers/desktopPetPatchedFixture'

let fixture: Awaited<ReturnType<typeof patchedFixture>>
let api: any

beforeAll(async () => {
  fixture = await patchedFixture()
  const require = createRequire(import.meta.url)
  const viteRequire = createRequire(require.resolve('vite'))
  const { build } = viteRequire('esbuild')
  const output = join(fixture.owner, 'auto-sleep.mjs')
  // 直接编译重放补丁后的上游实现，不能以测试替身替代实际 SleepStore。
  await build({
    entryPoints: [join(fixture.source, 'src/host/sleep.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    outfile: output
  })
  api = await import(/* @vite-ignore */ pathToFileURL(output).href)
}, 90_000)

afterAll(async () => {
  await fixture?.dispose()
})

const names = { start: 'sleep-in', loop: 'sleep-loop', end: 'sleep-out' }
const animations = { sleep: [{ start: ['sleep-in'], loop: ['sleep-loop'], end: ['sleep-out'] }] }

describe('桌宠自动睡眠所有权', () => {
  it('迟到 token 不会唤醒手动唤醒后再次手动睡眠的宠物', () => {
    const changed = vi.fn()
    const store = new api.SleepStore({ onChange: changed })
    expect(store.enterAuto('a', names, 'first')).toBe(true)
    expect(store.wake('a')).toBe(true)
    expect(store.enter('a', names)).toBe(true)
    expect(store.wakeAuto('a', 'first')).toBe(false)
    expect(store.sleeping('a')).toBe(true)
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('重复手动入睡接管所有权且不重播，并隔离其他宠物', () => {
    const changed = vi.fn()
    const store = new api.SleepStore({ onChange: changed })
    expect(store.enterAuto('a', names, 'a-token')).toBe(true)
    expect(store.enterAuto('b', names, 'b-token')).toBe(true)
    expect(store.enter('a', { start: 'other', loop: 'other', end: 'other' })).toBe(false)
    expect(store.setOf('a')).toEqual(names)
    expect(store.wakeAuto('a', 'a-token')).toBe(false)
    expect(store.wakeAuto('b', 'a-token')).toBe(false)
    expect(store.wakeAuto('b', 'b-token')).toBe(true)
    expect(store.sleeping('a')).toBe(true)
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('无条件唤醒和全部唤醒清除所有旧 token', () => {
    const store = new api.SleepStore()
    expect(store.enterAuto('a', names, 'old')).toBe(true)
    expect(store.wake('a')).toBe(true)
    expect(store.enterAuto('a', names, 'new')).toBe(true)
    expect(store.wakeAuto('a', 'old')).toBe(false)
    store.wakeAll()
    expect(store.enter('a', names)).toBe(true)
    expect(store.wakeAuto('a', 'new')).toBe(false)
    expect(store.sleeping('a')).toBe(true)
  })

  it('宿主适配器实时过滤桌面可见性、锁和动画，并在写入前检查门控', () => {
    const store = new api.SleepStore()
    const pets = [
      { id: 'a', display: 'desktop' },
      { id: 'b', display: 'both' },
      { id: 'c', display: 'web' },
      { id: 'd', display: 'none' }
    ]
    let locked = false
    let currentAnimations: unknown = animations
    const adapter = api.createCaiAutoSleepAdapter({
      sleep: store,
      list: () => pets,
      lookup: (id: string) => {
        const pet = pets.find((item) => item.id === id)
        return pet ? { pet, conf: { animations: currentAnimations } } : undefined
      },
      locked: () => locked
    })
    expect(adapter.listEligibleIds()).toEqual(['a', 'b'])
    expect(adapter.enter('c', 'token', () => true)).toBe(false)
    expect(adapter.enter('missing', 'token', () => true)).toBe(false)
    locked = true
    expect(adapter.enter('a', 'token', () => true)).toBe(false)
    locked = false
    currentAnimations = { sleep: [] }
    expect(adapter.enter('a', 'token', () => true)).toBe(false)
    currentAnimations = animations
    expect(adapter.enter('a', 'token', () => false)).toBe(false)
    expect(store.sleeping('a')).toBe(false)
    expect(adapter.enter('a', 'token', () => true)).toBe(true)
    expect(adapter.owns('a', 'token')).toBe(true)
    expect(adapter.owns('a', 'wrong')).toBe(false)
    expect(adapter.wake('a', 'wrong')).toBe(false)
    // 模拟第三方取锁时调用原始 wake；宿主能发现旧所有权已失效。
    expect(store.wake('a')).toBe(true)
    expect(adapter.owns('a', 'token')).toBe(false)
    expect(adapter.enter('a', 'next', () => true)).toBe(true)
    expect(adapter.owns('a', 'next')).toBe(true)
    expect(adapter.wake('a', 'next')).toBe(true)
    expect(adapter.owns('a', 'next')).toBe(false)
  })
})
