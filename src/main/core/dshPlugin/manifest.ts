import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import type {
  DshHostServiceName,
  DshPluginCapabilityItem,
  DshPluginManifest
} from '../../../shared/dshPluginTypes'

const MAX_ICON_BYTES = 256 * 1024

const ICON_MIME_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
}

const PEER_TO_HOST_SERVICE: Record<string, DshHostServiceName> = {
  '@deepseek-ai/cordis': 'cordis',
  '@deepseek-ai/dsh-host-webserver': 'webServer',
  '@deepseek-ai/dsh-client-connection': 'connection',
  '@deepseek-ai/dsh-home-paths': 'homePaths',
  '@deepseek-ai/dsh-commands': 'commands',
  '@deepseek-ai/dsh-agent-default-model': 'agentDefaultModel',
  '@deepseek-ai/dsh-llm': 'llm',
  '@deepseek-ai/dsh-credentials': 'credentials'
}

/**
 * 解析文件并确保其真实路径严格位于插件根目录之内，防止符号链接或路径穿越。
 * @param pluginRootReal 已规范化的插件根目录真实路径。
 * @param relativePath 相对插件根目录的候选路径。
 * @param label 用于错误提示的字段名。
 * @returns 校验通过的真实文件绝对路径和规范化相对路径。
 * @throws 当路径为空、绝对路径越界、不是普通文件或跳出插件目录时抛错。
 */
export async function resolveInsidePluginRoot(
  pluginRootReal: string,
  relativePath: string,
  label: string
): Promise<{ absPath: string; relPath: string }> {
  if (typeof relativePath !== 'string' || !relativePath.trim() || path.isAbsolute(relativePath)) {
    throw new Error(`插件 ${label} 路径无效`)
  }

  const candidate = path.resolve(pluginRootReal, relativePath)
  const realCandidate = await realpath(candidate)
  const rel = path.relative(pluginRootReal, realCandidate)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`插件 ${label} 超出插件目录边界`)
  }

  const info = await lstat(realCandidate)
  if (!info.isFile()) {
    throw new Error(`插件 ${label} 不是有效的普通文件`)
  }

  return {
    absPath: realCandidate,
    relPath: rel.replace(/\\/g, '/')
  }
}

/**
 * 从 package.json 的 exports 或 main 字段提取指定导出目标路径。
 * @param pkg package.json 解析对象。
 * @param subpath 要查询的导出子路径（`.` 或 `./client`）。
 * @returns 匹配到的相对入口路径，不存在时返回 undefined。
 */
function extractExportTarget(
  pkg: Record<string, unknown>,
  subpath: '.' | './client'
): string | undefined {
  const exportsField = pkg.exports
  if (typeof exportsField === 'string' && subpath === '.') {
    return exportsField
  }

  if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
    const entry = (exportsField as Record<string, unknown>)[subpath]
    if (typeof entry === 'string') {
      return entry
    }
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>
      if (typeof record.default === 'string') return record.default
      if (typeof record.import === 'string') return record.import
    }
  }

  if (subpath === '.' && typeof pkg.main === 'string') {
    return pkg.main
  }
  return undefined
}

/**
 * 依据标准 DeepSeek Harness 插件特征检查 package.json 是否属于 DSH 插件。
 * @param pkg package.json 解析对象。
 * @returns 符合 DSH 插件标记返回 true，否则返回 false。
 */
function hasDshMarkers(pkg: Record<string, unknown>): boolean {
  if (pkg.dsh && typeof pkg.dsh === 'object' && !Array.isArray(pkg.dsh)) {
    return true
  }

  if (Array.isArray(pkg.keywords)) {
    const hasKeyword = pkg.keywords.some(
      (kw) => kw === 'dsh' || kw === 'dsh-plugin' || kw === 'deepseek-harness'
    )
    if (hasKeyword) return true
  }

  if (pkg.peerDependencies && typeof pkg.peerDependencies === 'object') {
    const keys = Object.keys(pkg.peerDependencies as Record<string, unknown>)
    if (keys.some((key) => key.startsWith('@deepseek-ai/'))) {
      return true
    }
  }

  return false
}

/**
 * 读取并校验标准 DeepSeek Harness 插件目录，提取清单、图标及宿主能力映射。
 * @param pluginDir 用户选择的插件根目录路径。
 * @returns 标准化的 DeepSeek 插件清单对象。
 * @throws 当目录无效、缺少 package.json、不符合 DSH 规范或入口越界时抛错。
 */
export async function parseDshPluginManifest(pluginDir: string): Promise<DshPluginManifest> {
  if (typeof pluginDir !== 'string' || !pluginDir.trim()) {
    throw new Error('请选择有效的 DeepSeek 插件目录')
  }

  let rootReal: string
  try {
    rootReal = await realpath(path.resolve(pluginDir))
    const stat = await lstat(rootReal)
    if (!stat.isDirectory()) {
      throw new Error('目标路径不是目录')
    }
  } catch {
    throw new Error('DeepSeek 插件目录不存在或无法访问')
  }

  const pkgPath = path.join(rootReal, 'package.json')
  let pkgRaw: string
  try {
    pkgRaw = await readFile(pkgPath, 'utf8')
  } catch {
    throw new Error('插件目录缺少 package.json 清单')
  }

  let pkg: Record<string, unknown>
  try {
    pkg = JSON.parse(pkgRaw) as Record<string, unknown>
  } catch {
    throw new Error('插件 package.json 不是有效的 JSON')
  }

  const name = typeof pkg.name === 'string' ? pkg.name.trim() : ''
  const version = typeof pkg.version === 'string' ? pkg.version.trim() : ''
  if (!name || !version) {
    throw new Error('插件 package.json 必须包含有效的 name 和 version 字段')
  }

  if (!hasDshMarkers(pkg)) {
    throw new Error('该目录不包含 DeepSeek Harness 插件标识（dsh / dsh-plugin / @deepseek-ai/*）')
  }

  const rawEntry = extractExportTarget(pkg, '.')
  if (!rawEntry) {
    throw new Error('插件缺少主入口（main 或 exports["."]）')
  }
  const entryResolved = await resolveInsidePluginRoot(rootReal, rawEntry, '主入口')

  const rawClient = extractExportTarget(pkg, './client')
  let clientRelative: string | undefined
  if (rawClient) {
    clientRelative = (await resolveInsidePluginRoot(rootReal, rawClient, '前端入口')).relPath
  }

  const dshMeta =
    pkg.dsh && typeof pkg.dsh === 'object' && !Array.isArray(pkg.dsh)
      ? (pkg.dsh as Record<string, unknown>)
      : {}
  const bundleMeta =
    dshMeta.bundle && typeof dshMeta.bundle === 'object' && !Array.isArray(dshMeta.bundle)
      ? (dshMeta.bundle as Record<string, unknown>)
      : {}
  let patchRelative: string | undefined
  if (typeof bundleMeta.patch === 'string' && bundleMeta.patch.trim()) {
    patchRelative = (await resolveInsidePluginRoot(rootReal, bundleMeta.patch, 'bundle.patch'))
      .relPath
  }

  let iconDataUrl: string | undefined
  if (typeof pkg.icon === 'string' && pkg.icon.trim()) {
    const iconResolved = await resolveInsidePluginRoot(rootReal, pkg.icon, '图标')
    const ext = path.extname(iconResolved.absPath).toLowerCase()
    const mime = ICON_MIME_TYPES[ext]
    if (mime) {
      const iconBuf = await readFile(iconResolved.absPath)
      if (iconBuf.length <= MAX_ICON_BYTES) {
        iconDataUrl = `data:${mime};base64,${iconBuf.toString('base64')}`
      }
    }
  }

  const compatMeta =
    dshMeta.compatibility &&
    typeof dshMeta.compatibility === 'object' &&
    !Array.isArray(dshMeta.compatibility)
      ? (dshMeta.compatibility as Record<string, unknown>)
      : {}
  const rawReleases =
    compatMeta.dshReleases &&
    typeof compatMeta.dshReleases === 'object' &&
    !Array.isArray(compatMeta.dshReleases)
      ? (compatMeta.dshReleases as Record<string, unknown>)
      : {}
  const compatibilityReleases: Record<string, string> = {}
  for (const [ver, status] of Object.entries(rawReleases)) {
    if (typeof status === 'string') {
      compatibilityReleases[ver] = status
    }
  }

  const peerRecord =
    pkg.peerDependencies &&
    typeof pkg.peerDependencies === 'object' &&
    !Array.isArray(pkg.peerDependencies)
      ? (pkg.peerDependencies as Record<string, unknown>)
      : {}
  const capabilities: DshPluginCapabilityItem[] = Object.keys(peerRecord).map((peer) => {
    const mapped = PEER_TO_HOST_SERVICE[peer] ?? null
    return {
      peer,
      service: mapped,
      supported: mapped !== null
    }
  })

  return {
    name,
    version,
    description: typeof pkg.description === 'string' ? pkg.description : '',
    entryRelative: entryResolved.relPath,
    ...(clientRelative ? { clientRelative } : {}),
    ...(patchRelative ? { patchRelative } : {}),
    ...(iconDataUrl ? { iconDataUrl } : {}),
    keywords: Array.isArray(pkg.keywords)
      ? pkg.keywords.filter((item): item is string => typeof item === 'string')
      : [],
    compatibilityReleases,
    capabilities
  }
}
