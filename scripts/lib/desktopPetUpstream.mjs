import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm
} from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/**
 * 路径边界检查使用的文件系统读取实现。
 * 生产环境始终使用 Node 原生实现；测试可替换其中的单个方法，
 * 以确定性覆盖 Windows 过滤驱动下无法在真机稳定复现的失败分支。
 */
export const pathProbe = {
  lstat: (target) => lstat(target),
  realpath: (target) => realpath(target),
  readdir: (target, options) => readdir(target, options)
}

/**
 * 对原始字节计算摘要，不转换上游换行。
 * @param {Buffer|string} bytes 文件内容。
 * @returns {string} SHA256 摘要。
 */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * 拒绝跨平台歧义、保留名和越界的相对路径。
 * @param {string} value 便携相对路径。
 * @returns {string} 已校验的路径。
 * @throws 路径不安全时抛错。
 */
export function portablePath(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    isAbsolute(value) ||
    /[\\\x00-\x1f:<>"|?*]/.test(value) ||
    value
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          /[. ]$/.test(part) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
      )
  )
    throw new Error(`Unsafe relative path: ${value}`)
  return value
}

/**
 * 读取目录项；`lstat` 的 ENOENT 只有在父目录枚举独立证明缺失时才视为不存在。
 * @param {string} parent 已由调用方确认存在的父目录。
 * @param {string} name 目录项名称。
 * @param {string} target 目标绝对路径，仅用于错误文案。
 * @returns {Promise<import('node:fs').Stats|null>} 目标状态或经证明的缺失。
 * @throws 父目录不可读、枚举结果自相矛盾或目录项是链接时抛错。
 */
async function inspectEntry(parent, name, target) {
  try {
    return await pathProbe.lstat(target)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    let entries
    try {
      entries = await pathProbe.readdir(parent, { withFileTypes: true })
    } catch (readError) {
      throw new Error(
        `Path cannot be inspected: ${target} (lstat ENOENT, parent unreadable: ${
          readError.code ?? 'unknown'
        })`
      )
    }
    const entry = entries.find((item) => item.name.toLowerCase() === name.toLowerCase())
    if (!entry) return null
    if (entry.isSymbolicLink()) throw new Error(`Symbolic link rejected: ${target}`)
    throw new Error(
      `Path cannot be inspected: ${target} (lstat ENOENT while directory lists the entry)`
    )
  }
}

/**
 * 把相对值解析到根目录以内，并逐级拒绝链接和无法检查的目录项。
 * @param {string} root 已存在的同步根。
 * @param {string} value POSIX 分隔的相对路径。
 * @returns {Promise<string>} 根目录内的绝对路径，允许尾部尚未创建。
 * @throws 路径逃逸、链接或路径不可检查时抛错。
 */
export async function containedPath(root, value) {
  portablePath(value)
  const rootInfo = await inspectEntry(dirname(root), basename(root), root)
  if (!rootInfo) throw new Error(`Root does not exist: ${root}`)
  if (rootInfo.isSymbolicLink()) throw new Error('Symbolic link rejected')
  const base = await pathProbe.realpath(root),
    target = resolve(base, value),
    rel = relative(base, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error('Path escapes root')
  let current = base
  for (const part of value.split('/')) {
    current = join(current, part)
    const info = await inspectEntry(dirname(current), part, current)
    // 已独立证明该层缺失时，更深的层级不可能存在，无需继续探测。
    if (!info) break
    if (info.isSymbolicLink()) throw new Error(`Symbolic link rejected: ${current}`)
  }
  return target
}

/**
 * 枚举普通文件，拒绝链接、特殊文件和大小写碰撞。
 * @param {string} root 明确的源目录。
 * @param {string} prefix 递归相对前缀。
 * @returns {Promise<string[]>} 排序后的清单。
 * @throws 存在非法目录项时抛错。
 */
export async function listFiles(root, prefix = '') {
  if ((await lstat(root)).isSymbolicLink()) throw new Error('Symbolic link rejected')
  const result = []
  for (const entry of await readdir(prefix ? await containedPath(root, prefix) : root, {
    withFileTypes: true
  })) {
    const file = portablePath(prefix ? `${prefix}/${entry.name}` : entry.name)
    if (entry.isSymbolicLink()) throw new Error(`Symbolic link rejected: ${file}`)
    if (entry.isDirectory()) result.push(...(await listFiles(root, file)))
    else if (entry.isFile()) result.push(file)
    else throw new Error(`Special file rejected: ${file}`)
  }
  if (new Set(result.map((file) => file.toLowerCase())).size !== result.length)
    throw new Error('Case-colliding paths')
  return result.sort()
}

/**
 * 读取并核对锁中的字节长度与摘要。
 * @param {string} root 文件所属目录。
 * @param {object} record 锁定的文件描述。
 * @returns {Promise<Buffer>} 已核验的原始字节。
 * @throws 文件变化或元数据非法时抛错。
 */
export async function verifiedFile(root, record) {
  const bytes = await readFile(await containedPath(root, record.file))
  if (
    !/^[a-f0-9]{64}$/.test(record.sha256) ||
    sha256(bytes) !== record.sha256 ||
    (record.bytes !== undefined && bytes.length !== record.bytes)
  )
    throw new Error(`Digest mismatch: ${record.file}`)
  return bytes
}

/**
 * 核对完整原始清单、路径映射及全部管理文件/补丁摘要。
 * @param {string} root 宿主项目根目录。
 * @param {object} lock 固定来源锁。
 * @returns {Promise<void>} 核验完成的 Promise。
 * @throws 来源或路径不一致时抛错。
 */
export async function verifySnapshot(root, lock) {
  if (
    lock.schemaVersion !== 1 ||
    !/^[a-f0-9]{40}$/.test(lock.source?.revision) ||
    !Array.isArray(lock.files) ||
    !lock.files.length ||
    !Array.isArray(lock.patches) ||
    !Array.isArray(lock.metadata) ||
    !Array.isArray(lock.patchedFiles)
  )
    throw new Error('Invalid upstream lock')
  const vendor = await containedPath(root, 'vendor/dsh-pet')
  // 格式化后的快照仍保留原始来源证据；禁止将本地摘要冒充上游原始摘要。
  const transformation = lock.source.snapshotTransformation
  if (transformation) {
    if (
      transformation.kind !== 'prettier' ||
      !/^\d+\.\d+\.\d+$/.test(transformation.version ?? '') ||
      !/^[a-f0-9]{64}$/.test(transformation.configSha256 ?? '') ||
      !/^[a-f0-9]{40}$/.test(transformation.originalEvidenceCommit ?? '') ||
      !transformation.config ||
      typeof transformation.config !== 'object' ||
      lock.files.some(
        /**
         * 检查当前快照记录是否缺少可审查的原始摘要和长度。
         * @param {object} file 当前来源锁记录。
         * @returns {boolean} 原始来源证据非法时为真。
         */
        (file) =>
          !/^[a-f0-9]{64}$/.test(file.originalSha256 ?? '') ||
          !Number.isSafeInteger(file.originalBytes) ||
          file.originalBytes < 0
      )
    )
      throw new Error('Invalid snapshot transformation provenance')
  }
  const inventory = lock.files.map((file) => portablePath(file.snapshotPath ?? file.file)).sort()
  if (new Set(inventory.map((file) => file.toLowerCase())).size !== inventory.length)
    throw new Error('Duplicate snapshot paths')
  if (JSON.stringify(await listFiles(vendor)) !== JSON.stringify(inventory))
    throw new Error('Snapshot file inventory mismatch')
  for (const file of lock.files) {
    portablePath(file.upstreamPath ?? file.file)
    if (file.repositoryPath) portablePath(file.repositoryPath)
    await verifiedFile(vendor, { ...file, file: file.snapshotPath ?? file.file })
  }
  for (const record of lock.metadata) portablePath(record.artifactName)
  for (const record of lock.patchedFiles)
    if (!inventory.includes(portablePath(record.file)))
      throw new Error('Patched path outside snapshot')
  for (const record of [...lock.metadata, ...lock.patches]) await verifiedFile(root, record)
}

/**
 * 按顺序检查并重放标准补丁，再核验全部最终字节。
 * @param {string} root 宿主项目根目录。
 * @param {string} source 受控干净源目录。
 * @param {object} lock 固定来源和补丁序列。
 * @returns {Promise<void>} 重放完成的 Promise。
 * @throws 补丁冲突、路径越界或输出摘要不符时抛错。
 */
export async function replayPatches(root, source, lock) {
  const allowed = new Set(lock.files.map((file) => file.snapshotPath ?? file.file))
  for (const record of lock.patches) {
    const text = (await verifiedFile(root, record)).toString('utf8')
    const headers = [...text.matchAll(/^(---|\+\+\+) ([^\r\n]+)$/gm)]
    if (
      headers.length < 2 ||
      headers.length % 2 ||
      /^(?:rename |copy |GIT binary patch|Binary files|(?:old|new|deleted file|new file) mode)/m.test(
        text
      )
    )
      throw new Error('Unsupported patch')
    for (const [, kind, path] of headers) {
      if (!path.startsWith(kind === '---' ? 'a/' : 'b/')) throw new Error('Unsafe patch header')
      const file = portablePath(path.slice(2))
      if (!allowed.has(file)) throw new Error('Patch path outside snapshot')
      await containedPath(source, file)
    }
    const diffHeaders = text.match(/^diff --git .*$/gm) ?? []
    if (diffHeaders.length !== headers.length / 2) throw new Error('Unsupported diff header')
    for (const header of diffHeaders) {
      const match = /^diff --git a\/(\S+) b\/(\S+)\r?$/.exec(header)
      if (!match || match[1] !== match[2] || !allowed.has(portablePath(match[1])))
        throw new Error('Diff path outside snapshot')
    }
    // 阻止 Git 发现父仓库后将临时目录误认为子路径而跳过所有补丁。
    const options = {
      cwd: source,
      windowsHide: true,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_CEILING_DIRECTORIES: await realpath(dirname(source)),
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined
      }
    }
    const args = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'apply', '--no-index']
    const patch = await containedPath(root, record.file)
    execFileSync('git', [...args, '--check', '--whitespace=nowarn', patch], options)
    execFileSync('git', [...args, '--whitespace=nowarn', patch], options)
  }
  for (const file of lock.patchedFiles) await verifiedFile(source, file)
  for (const file of lock.files) {
    const path = file.snapshotPath ?? file.file
    if (!lock.patchedFiles.some((record) => record.file === path))
      await verifiedFile(source, { ...file, file: path })
  }
}

/**
 * 仅删除经过解析的自有临时子目录。
 * @param {string} parent 明确的所属目录。
 * @param {string} target 待清理的绝对路径。
 * @returns {Promise<void>} 清理完成的 Promise。
 * @throws 目标不在所属目录或含链接时抛错。
 */
export async function removeOwned(parent, target) {
  const base = await realpath(parent),
    rel = relative(base, resolve(target)).split(sep).join('/')
  const checked = await containedPath(base, rel)
  try {
    await listFiles(checked)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  await rm(checked, { recursive: true, force: true })
}

/**
 * 在干净 staging 完整构建后发布，失败保留上一完整代次。
 * @param {string} root 宿主项目根目录。
 * @param {Function} compile 可信宿主构建回调。
 * @returns {Promise<object>} 本次使用的来源锁。
 * @throws 验证、构建、发布失败时抛错；回滚失败保留备份目录。
 */
export async function buildFromSnapshot(root, compile) {
  root = await realpath(root)
  const lock = JSON.parse(
    await readFile(await containedPath(root, 'vendor/dsh-pet.lock.json'), 'utf8')
  )
  await verifySnapshot(root, lock)
  const resources = await containedPath(root, 'resources')
  await mkdir(resources, { recursive: true })
  const output = await containedPath(root, 'resources/dsh-pet')
  const task = await mkdtemp(join(resources, '.dsh-pet-build-'))
  const source = join(task, 'source'),
    staging = join(task, 'staging'),
    backup = join(task, 'previous')
  let previous = false,
    preserveBackup = false
  try {
    await cp(await containedPath(root, 'vendor/dsh-pet'), source, { recursive: true })
    await replayPatches(root, source, lock)
    await mkdir(staging)
    await compile(source, staging, lock)
    await listFiles(staging)
    // 只有父目录枚举独立证明输出目录缺失时才按“首次构建”处理，否则拒绝而不是覆盖。
    const outputInfo = await inspectEntry(dirname(output), basename(output), output)
    if (outputInfo) {
      await listFiles(output)
      await rename(output, backup)
      previous = true
    }
    try {
      await rename(staging, output)
    } catch (error) {
      if (previous)
        try {
          await rename(backup, output)
        } catch (rollbackError) {
          preserveBackup = true
          throw new AggregateError([error, rollbackError], `Previous output retained at ${backup}`)
        }
      throw error
    }
  } finally {
    if (!preserveBackup) await removeOwned(resources, task)
  }
  return lock
}
