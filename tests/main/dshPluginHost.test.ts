import { afterEach, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

vi.mock('../../src/main/api/shared/database', () => ({
  default: {
    dbGet: () => null,
    dbPut: () => ({ ok: true })
  }
}))

import {
  DshPluginManager,
  type DshPluginStoreAdapter,
  type DshSafeStorageAdapter
} from '../../src/main/core/dshPlugin/manager'
import { parseDshPluginManifest } from '../../src/main/core/dshPlugin/manifest'
import type { DshLlmBridge } from '../../src/main/core/dshPlugin/context'
import type { DshPluginRecord } from '../../src/shared/dshPluginTypes'

/**
 * 创建带自定义 Host 头的本机 HTTP GET 请求，用于测试回环校验与令牌鉴权。
 * @param port 本机 HTTP 端口。
 * @param urlPath 请求路径与查询串。
 * @param headers 可选自定义请求头。
 * @returns HTTP 状态码与响应体文本。
 */
async function rawHttpGet(
  port: number,
  urlPath: string,
  headers: Record<string, string> = {}
): Promise<{ statusCode: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        headers: {
          Host: `127.0.0.1:${port}`,
          ...headers
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.on('error', reject)
    req.end()
  })
}

/**
 * 创建内存版 DSH 插件持久化与凭据适配器。
 * @returns 内存 store 实例与读取凭据 map 的方法。
 */
function createMemoryStore(): DshPluginStoreAdapter & {
  readCredMap: () => Record<string, Record<string, string>>
} {
  let plugins: DshPluginRecord[] = []
  let credentialsMap: Record<string, Record<string, string>> = {}
  return {
    /**
     * 读取内存中的插件登记列表。
     * @returns 插件记录数组。
     */
    getPlugins(): DshPluginRecord[] {
      return plugins
    },
    /**
     * 覆盖保存插件登记列表。
     * @param records 新插件记录数组。
     * @returns 始终返回 true。
     */
    putPlugins(records: DshPluginRecord[]): boolean {
      plugins = records
      return true
    },
    /**
     * 读取内存中的插件密文凭据映射。
     * @returns 凭据映射对象。
     */
    getCredentialsMap(): Record<string, Record<string, string>> {
      return credentialsMap
    },
    /**
     * 覆盖保存插件密文凭据映射。
     * @param map 新凭据映射对象。
     * @returns 始终返回 true。
     */
    putCredentialsMap(map: Record<string, Record<string, string>>): boolean {
      credentialsMap = map
      return true
    },
    /**
     * 返回当前凭据映射副本，便于断言隔离与清理结果。
     * @returns 当前凭据映射。
     */
    readCredMap(): Record<string, Record<string, string>> {
      return credentialsMap
    }
  }
}

/**
 * 创建模拟的 safeStorage 加密适配器。
 * @returns 可逆字节异或编码的模拟 safeStorage。
 */
function createMockSafeStorage(): DshSafeStorageAdapter {
  return {
    platform: 'win32',
    /**
     * 返回加密服务可用状态。
     * @returns 始终返回 true。
     */
    isEncryptionAvailable(): boolean {
      return true
    },
    /**
     * 使用测试前缀和字节反相模拟密文封装。
     * @param plainText 明文字符串。
     * @returns 模拟密文 Buffer。
     */
    encryptString(plainText: string): Buffer {
      const raw = Buffer.from(plainText, 'utf8')
      return Buffer.from(raw.map((byte) => byte ^ 0x5a))
    },
    /**
     * 解密模拟密文 Buffer。
     * @param encrypted 模拟密文 Buffer。
     * @returns 还原后的明文字符串。
     */
    decryptString(encrypted: Buffer): string {
      return Buffer.from(encrypted.map((byte) => byte ^ 0x5a)).toString('utf8')
    }
  }
}

/**
 * 创建测试用 LLM 桥接对象。
 * @returns DshLlmBridge 测试替身。
 */
function createMockLlmBridge(): DshLlmBridge {
  return {
    /**
     * 返回测试默认模型配置。
     * @returns 测试供应商与模型标识。
     */
    currentSelection() {
      return { provider: 'MockAI', model: 'deepseek-chat' }
    },
    /**
     * 返回模型可用状态。
     * @returns 始终返回 true。
     */
    isReady() {
      return true
    },
    /**
     * 返回可用供应商列表。
     * @returns 供应商列表。
     */
    listProviders() {
      return [{ id: 'mock-1', name: 'MockAI' }]
    },
    /**
     * 返回可选模型列表。
     * @returns 模型列表。
     */
    listModels() {
      return [
        {
          id: 'MockAI - deepseek-chat',
          providerId: 'mock-1',
          providerLabel: 'MockAI',
          modelId: 'deepseek-chat'
        }
      ]
    },
    /**
     * 模拟非流式模型补全响应。
     * @param options 调用参数。
     * @returns 固定格式的补全响应。
     */
    async complete(options) {
      const last = options.messages[options.messages.length - 1]?.content ?? ''
      return {
        content: `echo:${last}`,
        model: options.model || 'deepseek-chat'
      }
    },
    /**
     * 模拟流式模型补全输出。
     * @param options 调用参数。
     * @returns 异步文本块迭代器。
     */
    async *stream(options) {
      yield { type: 'text', text: `stream:${options.messages.length}` }
    }
  }
}

describe('DSH 插件兼容宿主', () => {
  const tempDirs: string[] = []
  const managers: DshPluginManager[] = []

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      await manager.cleanup()
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('能正确解析标准 DeepSeek Harness 插件清单并内联图标与能力映射', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cai-dsh-manifest-'))
    tempDirs.push(dir)

    await mkdir(path.join(dir, 'dist'), { recursive: true })
    await writeFile(path.join(dir, 'dist', 'index.mjs'), 'export function apply() {}\n', 'utf8')
    await writeFile(path.join(dir, 'dist', 'client.mjs'), 'export const mounted = true\n', 'utf8')
    await writeFile(
      path.join(dir, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"></svg>',
      'utf8'
    )
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo-dsh-plugin',
        version: '1.2.3',
        type: 'module',
        description: '测试标准 DeepSeek 插件',
        icon: './icon.svg',
        exports: {
          '.': { import: './dist/index.mjs' },
          './client': './dist/client.mjs'
        },
        peerDependencies: {
          '@deepseek-ai/cordis': '^1.0.0',
          '@deepseek-ai/dsh-llm': '^1.0.0',
          '@deepseek-ai/unknown-service': '^0.1.0'
        },
        dsh: {
          compatibility: {
            dshReleases: { '0.4.0': 'supported' }
          }
        }
      }),
      'utf8'
    )

    const manifest = await parseDshPluginManifest(dir)
    expect(manifest.name).toBe('demo-dsh-plugin')
    expect(manifest.version).toBe('1.2.3')
    expect(manifest.entryRelative).toBe('dist/index.mjs')
    expect(manifest.clientRelative).toBe('dist/client.mjs')
    expect(manifest.iconDataUrl).toMatch(/^data:image\/svg\+xml;base64,/)
    expect(manifest.compatibilityReleases).toEqual({ '0.4.0': 'supported' })
    expect(manifest.capabilities).toEqual([
      { peer: '@deepseek-ai/cordis', service: 'cordis', supported: true },
      { peer: '@deepseek-ai/dsh-llm', service: 'llm', supported: true },
      { peer: '@deepseek-ai/unknown-service', service: null, supported: false }
    ])
  })

  it('拒绝非 DSH 标识插件及越界入口路径', async () => {
    const plainDir = await mkdtemp(path.join(os.tmpdir(), 'cai-dsh-plain-'))
    tempDirs.push(plainDir)
    await writeFile(path.join(plainDir, 'index.js'), 'export default {}\n', 'utf8')
    await writeFile(
      path.join(plainDir, 'package.json'),
      JSON.stringify({
        name: 'plain-pkg',
        version: '1.0.0',
        main: './index.js'
      }),
      'utf8'
    )
    await expect(parseDshPluginManifest(plainDir)).rejects.toThrow(
      '不包含 DeepSeek Harness 插件标识'
    )

    const parentDir = await mkdtemp(path.join(os.tmpdir(), 'cai-dsh-escape-'))
    tempDirs.push(parentDir)
    const pluginDir = path.join(parentDir, 'plugin')
    await mkdir(pluginDir, { recursive: true })
    await writeFile(path.join(parentDir, 'outside.mjs'), 'export function apply() {}\n', 'utf8')
    await writeFile(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'escape-dsh-plugin',
        version: '1.0.0',
        keywords: ['dsh-plugin'],
        main: '../outside.mjs'
      }),
      'utf8'
    )
    await expect(parseDshPluginManifest(pluginDir)).rejects.toThrow('超出插件目录边界')
  })

  it('支持导入、运行、HTTP 鉴权分发、命令调用、隔离凭据与 LIFO 停用清理', async () => {
    const pluginDir = await mkdtemp(path.join(os.tmpdir(), 'cai-dsh-runtime-'))
    const dataRoot = await mkdtemp(path.join(os.tmpdir(), 'cai-dsh-dataroot-'))
    tempDirs.push(pluginDir, dataRoot)

    await writeFile(
      path.join(pluginDir, 'client.mjs'),
      'document.getElementById("app").textContent = "client-ok";\n',
      'utf8'
    )
    await writeFile(
      path.join(pluginDir, 'index.mjs'),
      `import { appendFileSync } from 'node:fs'
import path from 'node:path'

export async function apply(ctx) {
  const disposeLog = path.join(ctx.homePaths.home, 'dispose.log')
  ctx.provide('greeting', { text: 'hello-cordis' })

  ctx.effect(() => () => {
    appendFileSync(disposeLog, 'first\\n', 'utf8')
  })

  ctx.inject(['greeting', 'llm'], (resolved) => {
    const g = resolved.get('greeting')
    ctx.commands.register('ping', async (arg) => {
      const llmReply = await ctx.llm.complete({
        messages: [{ role: 'user', content: String(arg ?? g.text) }]
      })
      await ctx.credentials.set('apiToken', 'secret-123')
      const loaded = await ctx.credentials.get('apiToken')
      return {
        greeting: g.text,
        home: ctx.homePaths.home,
        model: ctx.agentDefaultModel.currentSelection().model,
        reply: llmReply.content,
        credential: loaded
      }
    })
    return () => {
      appendFileSync(disposeLog, 'second\\n', 'utf8')
    }
  })

  ctx.webServer.register({
    kind: 'exact',
    path: '/api/demo/status',
    handler(_req, res) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true, url: ctx.connection.authenticatedUrl('http://127.0.0.1:' + ctx.webServer.port + '/api/demo/status') }))
    }
  })
}
`,
      'utf8'
    )
    await writeFile(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'runtime-dsh-demo',
        version: '0.1.0',
        type: 'module',
        keywords: ['dsh-plugin'],
        exports: {
          '.': './index.mjs',
          './client': './client.mjs'
        }
      }),
      'utf8'
    )

    const store = createMemoryStore()
    const manager = new DshPluginManager({
      store,
      safeStorage: createMockSafeStorage(),
      llmBridge: createMockLlmBridge(),
      dataRoot: () => dataRoot
    })
    managers.push(manager)

    const imported = await manager.importFromDirectory(pluginDir)
    expect(imported.status).toBe('running')
    expect(imported.httpPort).toBeGreaterThan(0)
    expect(imported.routes).toEqual([{ kind: 'exact', path: '/api/demo/status' }])
    expect(imported.commands).toEqual([{ name: 'ping', description: '' }])
    expect(imported.clientUrl).toContain(`/plugins/${imported.id}/?token=`)

    const cmdResult = (await manager.invokeCommand(imported.id, 'ping', 'world')) as {
      greeting: string
      home: string
      model: string
      reply: string
      credential: string
    }
    expect(cmdResult.greeting).toBe('hello-cordis')
    expect(cmdResult.home).toBe(path.join(dataRoot, 'dsh-plugins', imported.id))
    expect(cmdResult.model).toBe('deepseek-chat')
    expect(cmdResult.reply).toBe('echo:world')
    expect(cmdResult.credential).toBe('secret-123')
    // 验证密文在存储中未以明文出现。
    expect(store.readCredMap()[imported.id]?.apiToken).not.toBe('secret-123')

    const port = imported.httpPort!
    const clientUrl = new URL(imported.clientUrl!)
    const token = clientUrl.searchParams.get('token')!

    const noTokenRes = await rawHttpGet(port, '/api/demo/status')
    expect(noTokenRes.statusCode).toBe(401)

    const badHostRes = await rawHttpGet(port, `/api/demo/status?token=${token}`, {
      Host: 'evil.example:8080'
    })
    expect(badHostRes.statusCode).toBe(403)

    const authedHeaderRes = await rawHttpGet(port, '/api/demo/status', {
      'X-CAI-DSH-Token': token
    })
    expect(authedHeaderRes.statusCode).toBe(200)
    expect(JSON.parse(authedHeaderRes.body)).toMatchObject({ ok: true })

    const clientHtmlRes = await rawHttpGet(port, `/plugins/${imported.id}/?token=${token}`)
    expect(clientHtmlRes.statusCode).toBe(200)
    expect(clientHtmlRes.body).toContain('./client.js?token=')

    const clientJsRes = await rawHttpGet(port, `/plugins/${imported.id}/client.js?token=${token}`)
    expect(clientJsRes.statusCode).toBe(200)
    expect(clientJsRes.body).toContain('client-ok')

    const stopped = await manager.stopPlugin(imported.id)
    expect(stopped.status).toBe('stopped')
    expect(stopped.routes).toEqual([])
    expect(stopped.commands).toEqual([])
    const disposeLogContent = await readFile(path.join(cmdResult.home, 'dispose.log'), 'utf8')
    expect(disposeLogContent).toBe('second\nfirst\n')

    const afterStopRes = await rawHttpGet(port, `/api/demo/status?token=${token}`)
    expect(afterStopRes.statusCode).toBe(404)

    await manager.removePlugin(imported.id)
    expect(manager.listPlugins()).toEqual([])
    expect(store.readCredMap()[imported.id]).toBeUndefined()
  })
})
