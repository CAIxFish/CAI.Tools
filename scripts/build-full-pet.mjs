import { createRequire } from 'node:module'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildFromSnapshot, containedPath, listFiles, sha256 } from './lib/desktopPetUpstream.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const viteRequire = createRequire(require.resolve('vite'))
const { build } = viteRequire('esbuild')

/**
 * Resolve build dependencies through the host project without installing upstream scripts.
 * @param {string} name Dependency package name.
 * @returns {string} Absolute dependency entry path.
 * @throws When a dependency required by the vendored runtime is unavailable.
 */
function dependency(name) {
  try {
    return fileURLToPath(import.meta.resolve(name))
  } catch {
    return viteRequire.resolve(name)
  }
}

/**
 * Build the audited standalone module graph and copy its original desktop resources.
 * @param {string} vendor Verified patched source directory.
 * @param {string} output Empty staging directory.
 * @param {object} lock Verified source and patch manifest.
 * @returns {Promise<void>} Resolves when all runtime artifacts have been produced.
 * @throws When input files, dependencies, or any bundling operation fail.
 */
export async function buildRuntime(vendor, output, lock) {
  // Resolve every mandatory dependency before touching existing build artifacts.
  const dependencies = Object.fromEntries(
    [
      'zod',
      'openai',
      '@anthropic-ai/sdk',
      '@andresaya/edge-tts',
      'react',
      'react-dom/client',
      'react/jsx-runtime'
    ].map((name) => [name, dependency(name)])
  )
  await mkdir(join(output, 'lib'), { recursive: true })
  await cp(join(vendor, 'assets'), join(output, 'assets'), { recursive: true })
  await cp(join(vendor, 'runtime'), join(output, 'runtime'), {
    recursive: true,
    // CAI owns Electron lifecycle; the upstream executable entry must never be loaded.
    filter: (file) => file !== join(vendor, 'runtime/electron-helper/main.js')
  })
  for (const file of ['LICENSE', 'README.md', 'package.json']) {
    await cp(join(vendor, file), join(output, file))
  }
  for (const file of lock.metadata)
    await cp(await containedPath(root, file.file), join(output, file.artifactName))
  /**
   * Resolve a compatibility shim from the verified source tree.
   * @param {string} name Compatibility module name.
   * @returns {string} Absolute module path.
   */
  const shim = (name) => join(vendor, 'src/standalone/shims', `${name}.ts`)
  const entry = [
    "export { createStandaloneContext } from './src/standalone/context.ts'",
    "export { createStandaloneAi } from './src/standalone/ai-provider.ts'",
    "export { apply } from './src/host/index.ts'",
    "export { startRouter } from './src/app/router.ts'",
    "export { installDesktopAuth } from './src/app/desktop-auth.ts'",
    "export { createRequestSecurity } from './src/standalone/request-security.ts'",
    "export { flattenPetList, readAllConfig } from './src/host/config.ts'",
    "export { configPathsFor } from './src/standalone/options.ts'",
    "export { PACKAGE_ROOT } from './src/host/paths.ts'",
    "export { registerSpeechProvider, listSpeechProviders } from './src/host/voice/speech-registry.ts'",
    "export { registerVoiceProvider, listVoiceProviders } from './src/host/voice/registry.ts'"
  ].join('\n')
  const upstreamElectronDownloads = ['@electron/get', '@electron-internal/extract-zip']
  const host = await build({
    stdin: { contents: entry, resolveDir: vendor, sourcefile: 'cai-entry.ts', loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    // 配置重载始终走 CAI 的进程内窗口重建，外部环境不能切换此模式。
    define: { 'process.env.DSH_PET_IN_PROCESS': '"1"' },
    metafile: true,
    outfile: join(output, 'lib/host.mjs'),
    alias: {
      ...dependencies,
      '@deepseek-ai/dsh-home-paths': shim('dsh-home-paths'),
      '@deepseek-ai/dsh-credentials': shim('dsh-credentials'),
      '@deepseek-ai/dsh-llm': shim('dsh-llm')
    },
    external: ['electron', ...upstreamElectronDownloads],
    // Bundled CommonJS libraries may still need Node builtins at runtime.
    banner: {
      js: "import { createRequire as __caiCreateRequire } from 'node:module'; const require = __caiCreateRequire(import.meta.url);"
    }
  })
  // 下载包仅供打包器解析原始源码。上游改动若让它们进入成品，则中止发布。
  for (const artifact of Object.values(host.metafile.outputs)) {
    for (const dependency of artifact.imports) {
      if (upstreamElectronDownloads.includes(dependency.path)) {
        throw new Error(`CAI desktop pet must not import ${dependency.path}`)
      }
    }
  }
  await build({
    entryPoints: [join(vendor, 'src/shared/index.ts')],
    bundle: true,
    format: 'iife',
    globalName: 'PetShared',
    platform: 'browser',
    target: 'es2022',
    outfile: join(output, 'runtime/electron-helper/shared-core.js')
  })
  await build({
    entryPoints: [join(vendor, 'src/standalone/settings-page/chat-mount.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    alias: dependencies,
    define: { 'process.env.NODE_ENV': '"production"' },
    outfile: join(output, 'lib/chat-panel.js')
  })
  // Keep generated provenance next to the entry consumed by the CAI lifecycle manager.
  const artifacts = []
  for (const file of await listFiles(output)) {
    const bytes = await readFile(join(output, file))
    artifacts.push({ file, bytes: bytes.length, sha256: sha256(bytes) })
  }
  await writeFile(
    join(output, 'build.json'),
    `${JSON.stringify({ revision: lock.source.revision, source: lock.source, entry: 'lib/host.mjs', patches: lock.patches, patchedFiles: lock.patchedFiles, originalManifestSha256: sha256(JSON.stringify(lock.files)), artifacts }, null, 2)}\n`
  )
}

/**
 * Verify pinned source, replay patches and atomically publish a complete build.
 * @returns {Promise<void>} Resolves after the complete new resource generation is published.
 * @throws When source validation, bundling or publication fails.
 */
export async function main() {
  const lock = await buildFromSnapshot(root, buildRuntime)
  console.log(`Built complete pet runtime from ${lock.source.revision}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main()
