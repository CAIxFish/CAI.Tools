# 字符串工具 JSON 库接入实施计划

> 方案已确认并实施。

**目标**　为字符串工具的 JSON 格式化、压缩和校验接入成熟的第三方库，保留原文语义和既有入口。

**架构**　在静态插件中随附 `jsonc-parser` 3.3.1 的浏览器 ESM 产物。`jsonDocument.mjs` 通过库扫描和格式化原始文本，插件负责严格 JSON 校验规则、行列诊断和缩进开销限制。

**技术栈**　`jsonc-parser` 3.3.1（MIT）、esbuild、Vitest、源码 Playwright Electron。

## 1. 引入可离线加载的库

- [x] 从 npm 获取 `jsonc-parser@3.3.1` 官方归档，核对 `sha512-HUgH65KyejrUFPvHFPbqOY0rsFip3Bo5wb4ngvdi1EpCYWUQDC5V+Y7mZws+DLkr4M//zQJoanu1SP+87Dv1oQ==`。用项目 Vite 已安装的 esbuild 将以下入口打成浏览器 ESM，写入 `internal-plugins/string-tools/public/vendor/jsonc-parser.mjs`。

  ```js
  export { createScanner, format, ScanError, SyntaxKind } from 'jsonc-parser'
  ```

- [x] 将上游 MIT 许可证放在同目录，在 `internal-plugins/string-tools/README.md` 记录归档、校验值和生成方式。对生成文件设置精确的 ESLint 和 Prettier 忽略范围。源码宿主直接加载 `public/`，安装包的现有复制逻辑递归包含 `vendor/`。

## 2. 接入现有 JSON 文档转换

- [x] 在 `internal-plugins/string-tools/public/jsonDocument.mjs` 保留 `formatJsonDocument(text, { mode })`。将正则词法路径替换为 `createScanner(text)`，只跳过 `SyntaxKind.Trivia` 和 `SyntaxKind.LineBreakTrivia`。遇到注释、未知词法单元或 `ScanError`，在原文坐标上报告错误。扫描循环按现有容器状态验证属性、值、分隔符和根值，深层输入仍可迭代处理。
- [x] 压缩时按 `getTokenOffset()` 与 `getTokenLength()` 拼接原文切片。扫描同时累计非空容器首个子项、逗号后和闭合位置的两空格缩进预算。格式化模式超过 16 MiB 时停止，避免先生成超大文本。
- [x] 将已验证的压缩文本传给库排版。对有序 edits 按偏移一次拼接，沿用两空格、LF 和无尾换行输出。先生成压缩文本可以避免库跟随输入中的 CRLF。

  ```js
  const edits = format(compact, undefined, { tabSize: 2, insertSpaces: true, eol: '\n' })
  const chunks = []
  let offset = 0
  for (const edit of edits) {
    chunks.push(compact.slice(offset, edit.offset), edit.content)
    offset = edit.offset + edit.length
  }
  chunks.push(compact.slice(offset))
  return chunks.join('')
  ```

- [x] 沿用 `app.mjs` 中的搜索入口和处理流调用。JSON 字符串转义与反转义继续由 `codecs.mjs` 处理。

## 3. 验证兼容性

- [x] 运行 `pnpm exec vitest run tests/main/stringToolsJsonDocument.test.ts tests/main/stringToolsCodecs.test.ts tests/main/stringToolsFlows.test.ts`。保留已有行列断言，核对重复键、长整数、指数、转义、5000 层嵌套压缩及展开上限。
- [x] 运行 `pnpm test:e2e tests/e2e/string-tools.spec.ts`。通过源码 Electron 验证静态模块加载、JSON 格式化和压缩搜索入口、非法输入反馈以及保存的处理流。测试沿用临时数据目录。
- [x] 运行 `git diff --check`，复核差异仅涉及字符串工具和精确的生成文件忽略配置。

## 验证结果

- 相关 Vitest 通过 202 项，包含 JSON 文档、编解码、处理流、搜索和内置插件接入。
- 源码构建通过。桌面会话使用相同的 Playwright 配置和隔离目录重跑，字符串工具 E2E 通过 6 项，真实剪贴板用例跳过。
- ESLint、Prettier 和相关文件的 `git diff --check` 通过。
