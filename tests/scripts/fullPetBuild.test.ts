import { afterEach, beforeAll, describe, expect, it } from 'vitest'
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

  it('serves authenticated todos and excludes desktop pet speech', async () => {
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
    const voiceRoot = `http://127.0.0.1:${server.port}/dsh-pet-7340/voice`
    const headers = { 'content-type': 'application/json', 'X-DSH-Pet-Token': security.token }
    // 未注册的桌宠路径统一落到素材兜底。
    const voices = await fetch(voiceRoot + '/voices', { headers })
    expect(voices.status).toBe(400)
    expect(await voices.text()).toContain('expected /dsh-pet-7340/thumb/')
    for (const route of ['speak', 'hear']) {
      const response = await fetch(voiceRoot + '/' + route, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: '桌宠朗读测试', audio: 'c3BlZWNo' })
      })
      expect(response.status).toBe(400)
      expect(await response.text()).toContain('expected /dsh-pet-7340/thumb/')
    }
    expect(host).not.toHaveProperty('registerVoiceProvider')
    expect(host).not.toHaveProperty('registerSpeechProvider')
    const shared = await readFile(
      'resources/dsh-pet/runtime/electron-helper/shared-core.js',
      'utf8'
    )
    expect(shared).not.toMatch(/getUserMedia|playSayVoice|按住说话/)
  }, 30_000)
})
