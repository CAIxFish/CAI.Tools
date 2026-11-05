import { lstat, readFile, rename } from 'node:fs/promises'
import path from 'node:path'

/** 旧独立配置的字节上限；与上游读取边界保持一致，超限文件不触碰。 */
const MAX_LEGACY_BYTES = 32_768

/** 旧独立配置归档后的后缀；只保留一版供回滚与审计。 */
const ARCHIVED_SUFFIX = '.migrated'

/** 归档结果状态；失败一律保留原文件，不删除任何用户数据。 */
export type StandaloneAiArchiveStatus =
  | 'migrated'
  | 'already-migrated'
  | 'no-legacy'
  | 'unsafe-file'
  | 'failed-parse'
  | 'failed-rename'

/** 归档结果；只携带旧配置中的模型名称，绝不携带凭据或地址。 */
export interface StandaloneAiArchiveResult {
  /** 本次归档的结论。 */
  status: StandaloneAiArchiveStatus
  /** 旧配置原始路径。 */
  sourcePath: string
  /** 归档目标路径。 */
  archivedPath: string
  /** 旧配置中的模型名称，仅用于兼容展示；未读到或无需展示时为空。 */
  model?: string
  /** 失败原因代码或说明，不含文件内容与凭据。 */
  reason?: string
}

/**
 * 判断路径是否存在；只用于区分“没有旧配置”和“无法安全归档”。
 * @param target 待检查的路径。
 * @returns 是否存在。
 */
async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch {
    return false
  }
}

/**
 * 从旧独立配置中只提取模型名称，凭据、地址与余额字段一律忽略。
 * @param raw 已解析的旧配置值。
 * @returns 去除首尾空白的模型名称；字段缺失或类型不符时为空。
 */
function legacyModelOf(raw: unknown): string | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const model = (raw as Record<string, unknown>).model
  return typeof model === 'string' && model.trim() ? model.trim() : undefined
}

/**
 * 把旧独立 AI 配置归档为 `.migrated`，成功后运行时不再把它当作可写来源。
 * 只有解析成功并完成改名后才返回 `migrated`；任何失败都保持原文件不动。
 * @param home CAI 传入的桌宠数据根，真实用户目录为 `<home>/dsh-pet`。
 * @returns 归档结论与可展示的模型名称。
 * @throws 数据根为空或不是字符串时抛出调用方参数错误。
 */
export async function archiveStandaloneAiSettings(
  home: string
): Promise<StandaloneAiArchiveResult> {
  // 数据根由宿主注入，缺失说明装配错误，直接失败而不是猜测路径。
  if (typeof home !== 'string' || !home.trim()) throw new TypeError('缺少桌宠数据根')
  const userRoot = path.join(home, 'dsh-pet')
  const sourcePath = path.join(userRoot, 'standalone-ai.json')
  const archivedPath = sourcePath + ARCHIVED_SUFFIX

  // 归档文件已存在时只保留第一版，绝不覆盖或删除既有备份。
  if (await exists(archivedPath)) {
    console.info('[desktop-pet] 独立 AI 配置已归档，保留现有版本', { archivedPath })
    return { status: 'already-migrated', sourcePath, archivedPath, reason: 'target-exists' }
  }
  // 没有旧配置时无需迁移，空库路径也不应创建任何文件。
  if (!(await exists(sourcePath))) return { status: 'no-legacy', sourcePath, archivedPath }

  let info
  try {
    info = await lstat(sourcePath)
  } catch {
    return { status: 'unsafe-file', sourcePath, archivedPath, reason: 'stat-failed' }
  }
  // 只处理普通文件；符号链接或目录不触碰，避免把归档动作变成越界写入。
  if (!info.isFile() || info.isSymbolicLink())
    return { status: 'unsafe-file', sourcePath, archivedPath, reason: 'not-regular-file' }
  if (info.size > MAX_LEGACY_BYTES)
    return { status: 'unsafe-file', sourcePath, archivedPath, reason: 'too-large' }

  let model: string | undefined
  try {
    const raw = await readFile(sourcePath, 'utf8')
    // 只取模型名称用于兼容展示；解析后立即丢弃其余字段，凭据不进入内存副本。
    model = legacyModelOf(JSON.parse(raw))
  } catch {
    // 损坏文件不能被改名，否则用户失去唯一可恢复的原始数据。
    console.warn('[desktop-pet] 独立 AI 配置解析失败，保持原文件不动', { sourcePath })
    return { status: 'failed-parse', sourcePath, archivedPath, reason: 'parse-failed' }
  }

  try {
    // 解析成功后才改名；同一目录内 rename 是原子动作，失败时原文件仍在。
    await rename(sourcePath, archivedPath)
  } catch {
    console.warn('[desktop-pet] 独立 AI 配置归档改名失败，保持原文件不动', { sourcePath })
    return { status: 'failed-rename', sourcePath, archivedPath, reason: 'rename-failed' }
  }
  // 改名后重新校验目标确实是普通文件，避免出现在不完整的归档状态。
  try {
    const archivedInfo = await lstat(archivedPath)
    if (!archivedInfo.isFile()) throw new Error('archived target is not a file')
  } catch {
    // 校验失败时尽力改回原名，仍失败则保留目标文件供人工恢复。
    await rename(archivedPath, sourcePath).catch(() => undefined)
    console.warn('[desktop-pet] 独立 AI 配置归档校验失败，已尝试恢复原名', { sourcePath })
    return { status: 'failed-rename', sourcePath, archivedPath, reason: 'verify-failed' }
  }
  console.info('[desktop-pet] 独立 AI 配置已归档；运行时不再读取其凭据', {
    status: 'migrated',
    model: model ?? ''
  })
  return { status: 'migrated', sourcePath, archivedPath, ...(model ? { model } : {}) }
}
