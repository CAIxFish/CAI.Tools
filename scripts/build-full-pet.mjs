import { createRequire } from 'node:module'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const vendor = join(root, 'vendor/dsh-pet')
const output = join(root, 'resources/dsh-pet')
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
 * @returns {Promise<void>} Resolves when all runtime artifacts have been produced.
 * @throws When input files, dependencies, or any bundling operation fail.
 */
async function main() {
  // Resolve every mandatory dependency before touching existing build artifacts.
  const dependencies = Object.fromEntries(
    ['zod', 'openai', '@anthropic-ai/sdk', '@andresaya/edge-tts', 'react', 'react-dom/client', 'react/jsx-runtime'].map(
      (name) => [name, dependency(name)]
    )
  )
  await mkdir(join(output, 'lib'), { recursive: true })
  await cp(join(vendor, 'assets'), join(output, 'assets'), { recursive: true })
  await cp(join(vendor, 'runtime'), join(output, 'runtime'), {
    recursive: true,
    // CAI owns Electron lifecycle; the upstream executable entry must never be loaded.
    filter: (file) => file !== join(vendor, 'runtime/electron-helper/main.js')
  })
  for (const file of ['LICENSE', 'NOTICE.md', 'PATCHES.md', 'UPSTREAM_README.md', 'provenance.json', 'package.json']) {
    await cp(join(vendor, file), join(output, file))
  }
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
  await build({
    stdin: { contents: entry, resolveDir: vendor, sourcefile: 'cai-entry.ts', loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'es2022',
    outfile: join(output, 'lib/host.mjs'),
    alias: {
      ...dependencies,
      '@deepseek-ai/dsh-home-paths': shim('dsh-home-paths'),
      '@deepseek-ai/dsh-credentials': shim('dsh-credentials'),
      '@deepseek-ai/dsh-llm': shim('dsh-llm')
    },
    external: ['electron', '@electron/get', '@electron-internal/extract-zip'],
    // Bundled CommonJS libraries may still need Node builtins at runtime.
    banner: { js: "import { createRequire as __caiCreateRequire } from 'node:module'; const require = __caiCreateRequire(import.meta.url);" }
  })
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
  const provenance = JSON.parse(await readFile(join(vendor, 'provenance.json'), 'utf8'))
  await writeFile(join(output, 'build.json'), `${JSON.stringify({ revision: provenance.revision, entry: 'lib/host.mjs' }, null, 2)}\n`)
  console.log(`Built complete pet runtime from ${provenance.revision}`)
}

await main()
