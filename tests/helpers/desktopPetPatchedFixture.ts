import { createRequire } from 'node:module'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  replayPatches,
  verifiedFile,
  verifySnapshot
} from '../../scripts/lib/desktopPetUpstream.mjs'

/**
 * 核验完整来源，再对实际执行所需源码投影重放全部补丁并编译测试模块。
 * @returns 模块、原始默认路径及显式清理入口。
 */
export async function patchedFixture() {
  const project = process.cwd(),
    lock = JSON.parse(await readFile('vendor/dsh-pet.lock.json', 'utf8'))
  await verifySnapshot(project, lock)
  await mkdir('test-results', { recursive: true })
  const owner = await mkdtemp(resolve('test-results/pet-patched-')),
    source = join(owner, 'source')
  await mkdir(source)
  // 从锁文件纳入全部补丁目标，包括源码目录以外的文件，同时避免复制无关媒体。
  const patchedPaths = new Set<string>()
  for (const { file } of lock.patchedFiles) patchedPaths.add(file)
  const files = lock.files.filter(
    (record: { snapshotPath: string }) =>
      patchedPaths.has(record.snapshotPath) ||
      record.snapshotPath.startsWith('src/') ||
      record.snapshotPath === 'assets/config.jsonc' ||
      record.snapshotPath.startsWith('runtime/electron-helper/')
  )
  for (const record of files) {
    const file = record.snapshotPath ?? record.file
    const bytes = await verifiedFile(resolve('vendor/dsh-pet'), { ...record, file })
    await mkdir(dirname(join(source, file)), { recursive: true })
    await writeFile(join(source, file), bytes)
  }
  await replayPatches(project, source, { ...lock, files })
  const require = createRequire(import.meta.url),
    viteRequire = createRequire(require.resolve('vite')),
    { build } = viteRequire('esbuild')
  const output = join(owner, 'bundle.mjs')
  await build({
    stdin: {
      contents: [
        "export { createHttpRoute, registerHttpRoute } from './src/host/plugin/http-route.ts'",
        "export { readAllConfig, saveUserConfig } from './src/host/config.ts'",
        "export { createChatMemory } from './src/host/plugin/chat-memory.ts'",
        "export { TodoStore } from './src/host/todo/store.ts'",
        "export { handleTodoRoutes } from './src/host/routes/todos.ts'",
        "export { registerLoops } from './src/host/plugin/loops.ts'",
        "export { generateWhisper } from './src/host/whisper.ts'",
        "export { coreScript } from './src/standalone/settings-page/script/core.ts'",
        "export * as clientConfig from './src/client/settings/config/http.ts'"
      ].join('\n'),
      resolveDir: source,
      sourcefile: 'fixture.ts',
      loader: 'ts'
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    outfile: output,
    alias: {
      '@deepseek-ai/dsh-home-paths': join(source, 'src/standalone/shims/dsh-home-paths.ts'),
      '@deepseek-ai/dsh-credentials': join(source, 'src/standalone/shims/dsh-credentials.ts'),
      '@deepseek-ai/dsh-llm': join(source, 'src/standalone/shims/dsh-llm.ts')
    },
    banner: {
      js: "import {createRequire as _require} from 'node:module';const require=_require(import.meta.url);"
    },
    external: ['electron']
  })
  const api = await import(/* @vite-ignore */ pathToFileURL(output).href)
  return {
    owner,
    source,
    api,
    defaultFile: join(source, 'assets/config.jsonc'),
    /**
     * 清理本次唯一夹具目录。
     * @returns 清理完成的 Promise。
     */
    async dispose() {
      if (
        !resolve(owner).startsWith(resolve('test-results') + '\\') &&
        !resolve(owner).startsWith(resolve('test-results') + '/')
      )
        throw new Error('Unsafe fixture cleanup')
      await rm(owner, { recursive: true, force: true })
    }
  }
}
