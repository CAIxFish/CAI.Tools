import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readUpdateMetadata, withReleaseNotes, writeUpdateMetadata } from './update-metadata.mjs'

/* eslint-disable @typescript-eslint/explicit-function-return-type */

/**
 * 从版本记录中提取指定版本的 Markdown 正文。
 * @param {string} changelog 所有版本的记录。
 * @param {string} version 实际构建的版本号。
 * @returns {string} 去掉版本标题和段末分隔线后的正文。
 * @throws {Error} 找不到唯一对应的版本或正文为空时抛出。
 */
export function getVersionReleaseNotes(changelog, version) {
  // 用版本标题确定边界，保留章节内的普通 Markdown 小标题。
  const headings = [
    ...changelog.matchAll(
      /^#{1,2}[ \t]+(?:CAI\.Tools[ \t]+)?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?=[ \t（(\r\n]|$)[^\r\n]*/gm
    )
  ]
  const index = headings.findIndex((heading) => heading[1] === version)
  if (index < 0 || headings.findLastIndex((heading) => heading[1] === version) !== index) {
    throw new Error('changelog.md 必须包含唯一的版本标题 ' + version)
  }

  const start = headings[index].index + headings[index][0].length
  const notes = changelog
    .slice(start, headings[index + 1]?.index)
    .trim()
    .replace(/(?:^|\r?\n)---$/, '')
    .trim()
  if (!notes) throw new Error('changelog.md 缺少版本摘要 ' + version)
  return notes
}

// 在校验制品及计算 SHA256SUMS 之前，用同一份摘要生成发行正文和更新元数据。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const channel = process.argv[2]
  if (channel !== 'preview' && channel !== 'latest') throw new Error('未知 Windows 发布通道')
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
  const notes = getVersionReleaseNotes(readFileSync('changelog.md', 'utf8'), version)
  const metadataPath = 'dist/' + channel + '.yml'
  const metadata = readUpdateMetadata(metadataPath)
  if (metadata.version !== version) throw new Error('更新元数据版本与 package.json 不一致')

  writeUpdateMetadata(metadataPath, withReleaseNotes(metadata, notes))
  writeFileSync(
    'dist/release-notes.md',
    [
      '## 本次更新',
      '',
      notes,
      '',
      '## Windows x64 下载与安装',
      '',
      '发布通道：' + channel + '。',
      '',
      '请使用有权访问私有仓库的 GitHub 账号，在发布页下载 *-setup.exe 并安装。ZIP 为便携分发。已有安装请使用完整安装程序原位更新，以保留本地设置、插件和数据库。',
      '',
      '更新元数据 ' + channel + '.yml、差分 blockmap 与 SHA256SUMS.txt 随本版本发布。',
      '',
      '本流水线校验更新制品的版本、来源和摘要。实际安装升级、多显示器/DPI 和不同硬件环境的验证结果请查阅对应版本的验收记录。',
      ''
    ].join('\n')
  )
}
