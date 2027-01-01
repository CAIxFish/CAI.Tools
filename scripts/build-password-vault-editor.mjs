import { build } from 'vite'
import { stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const entryPath = path.join(__dirname, 'password-vault-editor-entry.mjs')
const outDir = path.join(repoRoot, 'internal-plugins', 'password-vault', 'public', 'vendor')
const outFileName = 'memory-editor-cm6.mjs'
const licensePath = path.join(outDir, 'memory-editor-cm6.LICENSE.md')

const LICENSE_TEXT = `# CodeMirror 6 Vendor Bundle License

This bundle (\`memory-editor-cm6.mjs\`) is built locally from the following MIT-licensed
CodeMirror 6 and Lezer packages:

- \`@codemirror/state\`
- \`@codemirror/view\`
- \`@codemirror/commands\`
- \`@codemirror/search\`
- \`@codemirror/language\`
- \`@codemirror/lang-json\`
- \`@codemirror/lang-yaml\`
- \`@codemirror/lang-markdown\`
- \`@codemirror/lang-sql\`
- \`@codemirror/lang-javascript\`
- \`@codemirror/lang-xml\`
- \`@codemirror/lang-html\`
- \`@codemirror/lang-css\`
- \`@codemirror/legacy-modes\`
- \`@lezer/highlight\` (and transitive \`@lezer/*\`, \`style-mod\`, \`w3c-keyname\`, \`crelt\`)

MIT License

Copyright (C) 2018-2025 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
`

/**
 * 将 CodeMirror 6 及其语言模块打包为单个离线 ESM 文件，供密码箱内置插件静态加载。
 * @returns 打包与许可证写入完成后的 Promise。
 */
async function buildVaultEditorBundle() {
  // 使用 Vite 库模式打包为单文件 ESM，避免运行时依赖 node_modules 或外网资源。
  await build({
    configFile: false,
    logLevel: 'warn',
    build: {
      emptyOutDir: false,
      outDir,
      target: 'es2022',
      minify: 'esbuild',
      sourcemap: false,
      lib: {
        entry: entryPath,
        formats: ['es'],
        fileName: () => outFileName
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true
        }
      }
    }
  })

  await writeFile(licensePath, LICENSE_TEXT, 'utf8')
  const info = await stat(path.join(outDir, outFileName))
  console.log(
    `[build-password-vault-editor] Generated ${outFileName} (${(info.size / 1024).toFixed(1)} KiB)`
  )
}

await buildVaultEditorBundle()
