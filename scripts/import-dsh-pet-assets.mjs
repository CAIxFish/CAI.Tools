import { mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const revision = '8ad3d957f83052d332f0d0f09e90993e9756d2ec'
const repository = 'https://github.com/PC2005-cloud/dsh-pet'
const base = `https://raw.githubusercontent.com/PC2005-cloud/dsh-pet/${revision}/`
const destination = new URL('../src/renderer/src/dshPet/assets/', import.meta.url)
const assets = [
  ['idle', '待机呼吸休闲', 441437],
  ['dragging', '被鼠标拖拽悬空反馈', 464764],
  ['walking', '螃蟹走路', 596902],
  ['thinking', '工作状态-思考冒泡', 408849],
  ['working', '工作状态-忙碌点按', 475613],
  ['result', '工作状态-清点归档', 362510],
  ['waiting', '工作状态-原地踱步张望', 471725],
  ['success', '工作状态-雀跃庆祝', 488024],
  ['error', '工作状态-垂头叹气冒汗', 198937],
  ['sleeping', '睡觉-循环', 237002],
  ['waving', '点击回应-元气挥手', 421669]
]

/**
 * 下载固定版本原文件，网络失败时停止，避免产生未核验素材。
 * @param {string} url 固定来源 URL。
 * @returns {Promise<Buffer>} 原始文件字节。
 * @throws 网络或 HTTP 状态无效时抛错。
 */
async function downloadFile(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) })
  if (!response.ok) throw new Error(`Download failed: ${response.status} ${url}`)
  return Buffer.from(await response.arrayBuffer())
}

/**
 * 保存已核对大小的上游视频，并记录可复查的来源与摘要。
 * @param {[string, string, number]} asset 本地名称、原始名称和固定版本大小。
 * @returns {Promise<object>} 素材来源记录。
 * @throws 文件大小与固定版本树不一致或写入失败时抛错。
 */
async function importAsset([name, original, expectedBytes]) {
  const upstreamPath = `dsh-pet/assets/webm/${original}.webm`
  const url = `${base}dsh-pet/assets/webm/${encodeURIComponent(original)}.webm`
  const bytes = await downloadFile(url)
  // 大小来自固定版本 Git tree；摘要供后续打包和本地检查复验。
  if (bytes.length !== expectedBytes) throw new Error(`Unexpected size: ${upstreamPath}`)
  await writeFile(new URL(`${name}.webm`, destination), bytes)
  return {
    file: `${name}.webm`,
    upstreamPath,
    url,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex')
  }
}

/**
 * 仅导入接入版本所需的媒体与 MIT 许可，不执行上游代码或安装依赖。
 * @returns {Promise<void>} 素材和来源清单写入后结束。
 * @throws 任一下载、校验或文件写入失败时抛错。
 */
async function main() {
  await mkdir(destination, { recursive: true })
  const imported = await Promise.all(assets.map(importAsset))
  const license = await downloadFile(`${base}LICENSE`)
  if (!license.toString('utf8').includes('Copyright (c) 2026 PC2005-cloud'))
    throw new Error('Unexpected upstream license')
  await writeFile(new URL('LICENSE', destination), license)
  const bundledLicense = new URL('../resources/licenses/', import.meta.url)
  await mkdir(bundledLicense, { recursive: true })
  await writeFile(new URL('dsh-pet.txt', bundledLicense), license)
  await writeFile(
    new URL('provenance.json', destination),
    `${JSON.stringify({ repository, revision, license: 'MIT', assets: imported }, null, 2)}\n`
  )
  console.log(`Imported ${imported.length} verified WebM assets to ${fileURLToPath(destination)}`)
}

await main()
