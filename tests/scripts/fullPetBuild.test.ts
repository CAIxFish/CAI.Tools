import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const entry = pathToFileURL(resolve('resources/dsh-pet/lib/host.mjs')).href
const cleanups: Array<() => Promise<void>> = []
const originalHome = process.env.CAI_DESKTOP_PET_HOME
const originalInProcess = process.env.DSH_PET_IN_PROCESS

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
  if (originalInProcess === undefined) delete process.env.DSH_PET_IN_PROCESS
  else process.env.DSH_PET_IN_PROCESS = originalInProcess
})

describe('complete pet standalone bundle', () => {
  it('loads without DSH and keeps every configured animation available', async () => {
    const host = await import(/* @vite-ignore */ entry)
    const home = await mkdtemp(join(tmpdir(), 'cai-pet-manifest-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    const config = host.readAllConfig(host.configPathsFor(host.PACKAGE_ROOT, home))
    expect(host.flattenPetList(config).length).toBeGreaterThan(0)
    expect(host.PACKAGE_ROOT.replaceAll('\\', '/')).toMatch(/resources\/dsh-pet$/)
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

  it('isolates data and persists todo updates through authenticated local routes', async () => {
    const host = await import(/* @vite-ignore */ entry)
    const home = await mkdtemp(join(tmpdir(), 'cai-full-pet-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    process.env.CAI_DESKTOP_PET_HOME = home
    process.env.DSH_PET_IN_PROCESS = '1'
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
  }, 30_000)
})
