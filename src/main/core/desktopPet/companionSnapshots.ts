import { copyFile, lstat, readdir, readFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import { constants, type Stats } from 'node:fs'

/** 主配置快照的文件类型：迁移前备份或校验失败现场。 */
export type CompanionSnapshotKind = 'backup' | 'pending'

/** 只读快照描述；时间优先取自文件名，无法解析时回退到文件修改时间。 */
export interface CompanionSnapshotEntry {
  name: string
  kind: CompanionSnapshotKind
  capturedAt: number | null
  modifiedAt: number
  size: number
}

/** 一次成功恢复的结果；backupPath 是恢复前对当前层的备份。 */
export interface CompanionSnapshotRestoreResult {
  snapshot: CompanionSnapshotEntry
  backupPath: string | null
}

/** 快照写入器；实现必须复用引擎的单一配置队列，不能直接覆盖文件。 */
export type CompanionSnapshotWriter = (layer: Record<string, unknown>) => Promise<void>

/**
 * 由数据根推导引擎用户主配置路径；列表与清理不需要启动引擎服务。
 * @param dataRoot CAI 数据根目录。
 * @returns 形如 `<数据根>/desktop-pet/dsh-pet/main-config.jsonc` 的绝对路径。
 * @throws 数据根不是绝对路径时抛错。
 */
export function companionUserConfigPath(dataRoot: string): string {
  if (typeof dataRoot !== 'string' || !path.isAbsolute(dataRoot))
    throw new Error('伙伴数据根必须是绝对路径')
  return path.join(dataRoot, 'desktop-pet', 'dsh-pet', 'main-config.jsonc')
}

/**
 * 只读列出主配置旁的迁移快照，不读取快照内容，也不修改任何文件。
 * @param userConfigPath 引擎用户主配置的绝对路径。
 * @returns 按时间倒序的快照描述；目录不存在时为空数组。
 * @throws 目录可访问但读取失败时抛错。
 */
export async function listCompanionSnapshots(
  userConfigPath: string
): Promise<CompanionSnapshotEntry[]> {
  const target = snapshotDirectory(userConfigPath)
  let names: string[]
  try {
    names = await readdir(target)
  } catch (error) {
    // 目录尚不存在表示从未迁移：返回空列表，不创建目录也不报错。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const base = path.basename(userConfigPath)
  const entries: CompanionSnapshotEntry[] = []
  for (const name of names) {
    const parsed = parseSnapshotName(base, name)
    if (!parsed) continue
    const file = path.join(target, name)
    let info: Stats
    try {
      info = await lstat(file)
    } catch {
      // 列举期间被删除的条目直接跳过，不能让单个条目影响整表。
      continue
    }
    // 只接受普通文件，符号链接与目录不进入可恢复清单。
    if (!info.isFile()) continue
    entries.push({
      name,
      kind: parsed.kind,
      capturedAt: parsed.capturedAt,
      modifiedAt: info.mtimeMs,
      size: info.size
    })
  }
  entries.sort((left, right) => {
    const leftAt = left.capturedAt ?? left.modifiedAt
    const rightAt = right.capturedAt ?? right.modifiedAt
    return rightAt - leftAt || right.name.localeCompare(left.name)
  })
  return entries
}

/**
 * 用指定快照恢复主配置：先备份当前层，再交给引擎的单一写队列落盘。
 * 任一失败都不删除源快照；恢复失败时新备份同样保留，供追溯。
 * @param userConfigPath 引擎用户主配置的绝对路径。
 * @param name 必须来自快照列表的文件名，不接受路径片段。
 * @param writeLayer 复用单一配置队列的写入器。
 * @returns 已恢复快照与恢复前备份路径（当前层不存在时为 null）。
 * @throws 文件名非法、快照不可读或不可解析、备份失败、队列写入失败时抛错。
 */
export async function restoreCompanionSnapshot(
  userConfigPath: string,
  name: string,
  writeLayer: CompanionSnapshotWriter
): Promise<CompanionSnapshotRestoreResult> {
  const snapshot = await resolveSnapshotEntry(userConfigPath, name)
  const source = path.join(snapshotDirectory(userConfigPath), name)
  // 只接受能解析为普通对象的 JSONC 层；损坏快照不进入恢复流程，也不删除。
  const text = await readFile(source, 'utf8')
  const layer = parseCompanionJsonc(text)
  // 覆盖前先备份当前层，恢复失败仍可用这份新备份回到操作前状态。
  const backupPath = await backupCurrentLayer(userConfigPath)
  // 写入失败直接抛出；源快照与新备份都保留，由调用方决定是否重试或人工处理。
  await writeLayer(layer)
  return { snapshot, backupPath }
}

/**
 * 显式清理一个快照文件；不提供“清空全部”，也没有默认目标。
 * @param userConfigPath 引擎用户主配置的绝对路径。
 * @param name 必须来自快照列表的文件名。
 * @returns 被删除的快照描述。
 * @throws 文件名非法、目标不是普通快照文件或删除失败时抛错，源文件保持原样。
 */
export async function deleteCompanionSnapshot(
  userConfigPath: string,
  name: string
): Promise<CompanionSnapshotEntry> {
  const snapshot = await resolveSnapshotEntry(userConfigPath, name)
  const file = path.join(snapshotDirectory(userConfigPath), name)
  try {
    await unlink(file)
  } catch (error) {
    // 删除失败不补偿、不吞错；源快照仍在原位。
    throw error
  }
  return snapshot
}

/**
 * 校验文件名并读取目标快照的元信息，阻止路径穿越与非普通文件。
 * @param userConfigPath 引擎用户主配置的绝对路径。
 * @param name 调用方指定的快照文件名。
 * @returns 目标快照描述。
 * @throws 文件名非法、目标不存在、不是普通文件或状态读取失败时抛错。
 */
async function resolveSnapshotEntry(
  userConfigPath: string,
  name: string
): Promise<CompanionSnapshotEntry> {
  const directory = snapshotDirectory(userConfigPath)
  const parsed = parseSnapshotName(path.basename(userConfigPath), name)
  if (!parsed) throw new Error('快照文件名无效')
  // 只允许同目录下的明确文件，任何路径片段都在白名单之外。
  if (path.basename(name) !== name || path.dirname(path.join(directory, name)) !== directory)
    throw new Error('快照路径无效')
  const file = path.join(directory, name)
  const info = await lstat(file)
  if (!info.isFile()) throw new Error('快照目标不是普通文件')
  return {
    name,
    kind: parsed.kind,
    capturedAt: parsed.capturedAt,
    modifiedAt: info.mtimeMs,
    size: info.size
  }
}

/**
 * 将当前主配置复制为新的 .bak 快照；当前层不存在时明确返回 null。
 * @param userConfigPath 引擎用户主配置的绝对路径。
 * @returns 新备份路径；当前层不存在时为 null。
 * @throws 当前层不是普通文件或复制失败时抛错。
 */
async function backupCurrentLayer(userConfigPath: string): Promise<string | null> {
  let info: Stats
  try {
    info = await lstat(userConfigPath)
  } catch (error) {
    // 当前层缺失属于可恢复场景：没有可备份对象，直接进入恢复写入。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (!info.isFile()) throw new Error('当前伙伴配置不是普通文件')
  const base = `${userConfigPath}.bak-${isoFileStamp(Date.now())}`
  // 用独占创建解决检查与复制之间的并发竞态。
  for (let suffix = 0; ; suffix += 1) {
    const candidate = suffix ? `${base}-${suffix}` : base
    try {
      await copyFile(userConfigPath, candidate, constants.COPYFILE_EXCL)
      return candidate
    } catch (error) {
      // 仅名字已被占用时尝试下一个后缀，其他错误立即中止恢复。
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
  }
}

/**
 * 解析快照文件名中的类型与时间；其余命名一律拒绝。
 * @param base 主配置文件名（main-config.jsonc）。
 * @param name 目录中的候选文件名。
 * @returns 类型与时间；不符合快照命名时返回 null。
 */
function parseSnapshotName(
  base: string,
  name: string
): { kind: CompanionSnapshotKind; capturedAt: number | null } | null {
  if (typeof name !== 'string' || typeof base !== 'string') return null
  const match = new RegExp(
    `^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(bak|pending)-(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z)(?:-[1-9]\\d*)?$`
  ).exec(name)
  if (!match) return null
  return {
    kind: match[1] === 'bak' ? 'backup' : 'pending',
    capturedAt: parseStamp(match[2])
  }
}

/**
 * 把文件名时间戳还原为毫秒值。
 * @param stamp 形如 2026-11-04T14-30-00-000Z 的片段。
 * @returns 毫秒时间戳；格式非法时返回 null。
 */
function parseStamp(stamp: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(stamp)
  if (!match) return null
  const value = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(match[7])
  )
  return Number.isFinite(value) ? value : null
}

/**
 * 生成与迁移快照一致的文件名时间戳。
 * @param now 毫秒时间戳。
 * @returns 形如 2026-11-04T14-30-00-000Z 的片段。
 */
function isoFileStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-')
}

/**
 * 宽容解析用户层 JSONC：去注释与尾逗号后按 JSON 解析。
 * @param source 快照原文。
 * @returns 解析后的普通对象层。
 * @throws 顶层不是对象或内容无法解析时抛错。
 */
function parseCompanionJsonc(source: string): Record<string, unknown> {
  const text = stripJsonc(source.replace(/^\uFEFF/, ''))
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('快照内容无法解析')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('快照内容不是配置对象')
  return value as Record<string, unknown>
}

/**
 * 去掉 JSONC 注释与尾逗号，字符串内容保持原样。
 * @param source 原始 JSONC 文本。
 * @returns 可交给 JSON.parse 的文本。
 */
function stripJsonc(source: string): string {
  let output = ''
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (char === '"') {
      const start = index
      index += 1
      while (index < source.length) {
        if (source[index] === '\\') index += 2
        else if (source[index++] === '"') break
      }
      output += source.slice(start, index)
      continue
    }
    if (char === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/'))
        index += 1
      index += 2
      continue
    }
    if (char === ',') {
      // 尾逗号只有在后面紧跟 } 或 ] 时才删除，字符串内逗号已在上面整体跳过。
      let next = index + 1
      while (next < source.length) {
        if (/\s/.test(source[next])) next += 1
        else if (source[next] === '/' && source[next + 1] === '/') {
          while (next < source.length && source[next] !== '\n') next += 1
        } else if (source[next] === '/' && source[next + 1] === '*') {
          next += 2
          while (next < source.length && !(source[next] === '*' && source[next + 1] === '/'))
            next += 1
          next += 2
        } else break
      }
      if (source[next] === '}' || source[next] === ']') {
        index += 1
        continue
      }
    }
    output += char
    index += 1
  }
  return output
}

/**
 * 校验并返回快照所在目录。
 * @param userConfigPath 引擎用户主配置的绝对路径。
 * @returns 主配置目录的绝对路径。
 * @throws 路径不是绝对路径时抛错。
 */
function snapshotDirectory(userConfigPath: string): string {
  if (typeof userConfigPath !== 'string' || !path.isAbsolute(userConfigPath))
    throw new Error('伙伴配置路径必须是绝对路径')
  return path.dirname(userConfigPath)
}
