import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const entry = pathToFileURL(resolve('resources/dsh-pet/lib/host.mjs')).href
const cleanups: Array<() => Promise<void>> = []
const originalHome = process.env.CAI_DESKTOP_PET_HOME

beforeAll(
  /**
   * 从固定源码生成资源，使全新检出也能独立运行集成测试。
   * @returns 无返回值。
   * @throws 构建失败时终止本测试文件。
   */
  () => {
    execFileSync(process.execPath, ['scripts/build-full-pet.mjs'], { stdio: 'pipe' })
  },
  90_000
)

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  if (originalHome === undefined) delete process.env.CAI_DESKTOP_PET_HOME
  else process.env.CAI_DESKTOP_PET_HOME = originalHome
})

describe('complete pet standalone bundle', () => {
  it('loads without DSH and keeps every configured animation available', async () => {
    const host = await import(/* @vite-ignore */ entry)
    const home = await mkdtemp(join(tmpdir(), 'cai-pet-manifest-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    const config = host.readAllConfig(host.configPathsFor(host.PACKAGE_ROOT, home))
    expect(host.flattenPetList(config).length).toBeGreaterThan(0)
    expect(host.PACKAGE_ROOT.replaceAll('\\', '/')).toMatch(/resources\/dsh-pet$/)
    await expect(access('resources/dsh-pet/runtime/electron-helper/main.js')).rejects.toMatchObject(
      {
        code: 'ENOENT'
      }
    )
    const provenance = JSON.parse(await readFile('patches/dsh-pet/provenance.json', 'utf8'))
    const animations = provenance.files.filter((file: { file: string }) =>
      file.file.startsWith('assets/webm/')
    )
    expect(animations.length).toBeGreaterThan(100)
    for (const animation of animations) {
      expect((await readFile(join('resources/dsh-pet', animation.file))).byteLength).toBe(
        animation.bytes
      )
    }
    expect(
      await readFile('resources/dsh-pet/runtime/electron-helper/shared-core.js', 'utf8')
    ).toContain('PetShared')
    expect(await readFile('resources/dsh-pet/lib/chat-panel.js', 'utf8')).toContain('pet-chat-root')
  }, 30_000)

  it('serves authenticated todo and provider-backed speech routes with isolated data', async () => {
    const host = await import(/* @vite-ignore */ entry)
    const home = await mkdtemp(join(tmpdir(), 'cai-full-pet-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    process.env.CAI_DESKTOP_PET_HOME = home
    const log = { info() {}, warn() {}, error() {}, debug() {} }
    const context = host.createStandaloneContext({ port: 0, logger: log })
    cleanups.push(() => context.dispose())
    const security = host.createRequestSecurity()
    const server = await host.startRouter(context.routes, {
      security,
      log() {},
      status: () => ({ ready: true }),
      landingPage: () => 'test'
    })
    cleanups.push(() => server.close())
    host.apply(context.ctx)
    expect(context.failures).toEqual([])
    const endpoint = `http://127.0.0.1:${server.port}/dsh-pet-7340/todos`
    // 本机普通进程也不能不带凭据读取用户的待办内容。
    expect((await fetch(endpoint)).status).toBe(403)
    const rejected = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'test isolated reminder', dueAt: null })
    })
    expect(rejected.status).toBe(403)
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-DSH-Pet-Token': security.token },
      body: JSON.stringify({ text: 'test isolated reminder', dueAt: null })
    })
    const created = await response.json()
    expect(response.status).toBe(200)
    expect(created.ok).toBe(true)
    const disk = JSON.parse(await readFile(join(home, 'dsh-pet/todos.json'), 'utf8'))
    expect(JSON.stringify(disk)).toContain('test isolated reminder')
    const listed = await fetch(endpoint, { headers: { 'X-DSH-Pet-Token': security.token } })
    expect((await listed.json()).todos).toEqual([created.todo])
    const crossSite = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-DSH-Pet-Token': security.token,
        Origin: 'https://example.com'
      },
      body: JSON.stringify({ text: 'rejected cross-site', dueAt: null })
    })
    expect(crossSite.status).toBe(403)

    // 验证 CAI 实际生成的桌宠宿主和资源清单，避免静态声明掩盖旧依赖仍被打包。
    const manifest = JSON.parse(await readFile('resources/dsh-pet/package.json', 'utf8'))
    expect(manifest.dependencies).not.toHaveProperty('@andresaya/edge-tts')
    expect(await readFile('resources/dsh-pet/lib/host.mjs', 'utf8')).not.toContain(
      '@andresaya/edge-tts'
    )
    expect(host.listVoiceProviders()).toEqual({ builtin: [], external: [] })
    const voiceEndpoint = `http://127.0.0.1:${server.port}/dsh-pet-7340/voice/speak`
    const speechRequest = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-DSH-Pet-Token': security.token },
      body: JSON.stringify({ text: '桌宠朗读测试', voice: 'zh-CN-XiaoyiNeural', rate: '+35%' })
    }
    const unavailable = await fetch(voiceEndpoint, speechRequest)
    expect(await unavailable.json()).toMatchObject({ ok: false, reason: 'unsupported' })

    const fixtureAudio = Uint8Array.from([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45
    ])
    let scopeTag = 'v1'
    const synthesize = vi.fn(async () => ({ audio: fixtureAudio, mimeType: 'audio/wav' }))
    const disposeProvider = host.registerVoiceProvider({
      id: 'fixture-provider',
      name: 'Fixture',
      cacheScope: () => scopeTag,
      listVoices: async () => [{ id: 'zf_001', name: '晓雅', tag: '女 · 自然', default: true }],
      synthesize
    })
    try {
      expect(host.listVoiceProviders()).toEqual({ builtin: [], external: ['fixture-provider'] })
      const voicesRes = await fetch(`http://127.0.0.1:${server.port}/dsh-pet-7340/voice/voices`, {
        headers: { 'X-DSH-Pet-Token': security.token }
      })
      expect(await voicesRes.json()).toEqual({
        ok: true,
        voices: [{ id: 'zf_001', name: '晓雅', tag: '女 · 自然', default: true }]
      })
      const customVoiceRequest = {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-DSH-Pet-Token': security.token },
        body: JSON.stringify({ text: '桌宠朗读测试', voice: 'zf_001', rate: '+35%' })
      }
      const speech = await fetch(voiceEndpoint, customVoiceRequest)
      expect(speech.headers.get('content-type')).toContain('audio/wav')
      expect(new Uint8Array(await speech.arrayBuffer())).toEqual(fixtureAudio)
      expect(synthesize).toHaveBeenCalledExactlyOnceWith({
        text: '桌宠朗读测试',
        rate: '+35%',
        voice: 'zf_001'
      })
      const cached = await fetch(voiceEndpoint, customVoiceRequest)
      expect(new Uint8Array(await cached.arrayBuffer())).toEqual(fixtureAudio)
      expect(synthesize).toHaveBeenCalledTimes(1)
      // 切换缓存作用域后应重新合成，不命中旧音频缓存。
      scopeTag = 'v2'
      const afterScopeChange = await fetch(voiceEndpoint, customVoiceRequest)
      expect(new Uint8Array(await afterScopeChange.arrayBuffer())).toEqual(fixtureAudio)
      expect(synthesize).toHaveBeenCalledTimes(2)
    } finally {
      disposeProvider()
    }
    const removed = await fetch(voiceEndpoint, speechRequest)
    expect(await removed.json()).toMatchObject({ ok: false, reason: 'unsupported' })
  }, 30_000)
})
