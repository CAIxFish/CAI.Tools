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
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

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
 * 只在明确目录内解析路径，并拒绝现有链接祖先。
 * @param {string} root 所属目录。
 * @param {string} value 相对路径。
 * @returns {Promise<string>} 所属目录内的绝对路径。
 * @throws 链接、越界或检查失败时抛错。
 */
export async function containedPath(root, value) {
  portablePath(value)
  if ((await lstat(root)).isSymbolicLink()) throw new Error('Symbolic link rejected')
  const base = await realpath(root),
    target = resolve(base, value),
    rel = relative(base, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Error('Path escapes root')
  let current = base
  for (const part of value.split('/')) {
    current = join(current, part)
    try {
      if ((await lstat(current)).isSymbolicLink())
        throw new Error(`Symbolic link rejected: ${current}`)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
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
    try {
      await lstat(output)
      await listFiles(output)
      await rename(output, backup)
      previous = true
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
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
