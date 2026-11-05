'use strict'
const fs = require('node:fs/promises')
const { createHash, randomUUID } = require('node:crypto')
const { basename, dirname, isAbsolute, join, parse, resolve, sep } = require('node:path')
const { createWriteQueue } = require('./desktop-pet-write-queue.cjs')

/**
 * 校验跨平台可用的种类文件名前缀。
 * @param {string} value 已有配置文件中的种类标识。
 * @returns {boolean} 标识是否无歧义。
 */
function validKind(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 64 &&
    value !== '.' &&
    value !== '..' &&
    !/[\\/:\x00-\x1f<>"|?*]/.test(value) &&
    !/[. ]$/.test(value) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
  )
}

/**
 * 拒绝相对路径、遍历段与 Windows 流路径。
 * @param {string} value 明确的绝对文件路径。
 * @returns {string} 规范化绝对路径。
 * @throws 路径非法时抛错。
 */
function absolutePath(value) {
  if (
    typeof value !== 'string' ||
    !isAbsolute(value) ||
    /[\x00-\x1f]/.test(value) ||
    value.split(/[\\/]/).some((part) => part === '.' || part === '..')
  )
    throw new Error('Unsafe storage path')
  const path = resolve(value)
  if (path.slice(parse(path).root.length).includes(':'))
    throw new Error('Unsafe storage stream path')
  return path
}

/**
 * 拒绝 JSON 中的重复对象键，避免解析时静默丢失已有记忆。
 * @param {string} source 已通过 JSON.parse 的原始 JSON。
 * @returns {void} 无返回值。
 * @throws 对象包含重复键时抛错。
 */
function assertUniqueJsonKeys(source) {
  let index = 0
  /**
   * 跳过值之间的空白。
   * @returns {void} 无返回值。
   */
  function whitespace() {
    while (index < source.length && /\s/.test(source[index])) index++
  }
  /**
   * 读取一个 JSON 字符串。
   * @returns {string} 解码后的字符串。
   */
  function string() {
    const start = index++
    while (index < source.length) {
      const char = source[index++]
      if (char === '\\') index++
      else if (char === '"') break
    }
    return JSON.parse(source.slice(start, index))
  }
  /**
   * 递归检查 JSON 值。
   * @returns {void} 无返回值。
   * @throws 对象键重复时抛错。
   */
  function value() {
    whitespace()
    if (source[index] === '{') {
      index++
      const keys = new Set()
      whitespace()
      while (source[index] !== '}') {
        const key = string()
        if (keys.has(key)) throw new Error('Duplicate memory JSON property')
        keys.add(key)
        whitespace()
        index++
        value()
        whitespace()
        if (source[index] === ',') {
          index++
          whitespace()
        } else break
      }
      index++
    } else if (source[index] === '[') {
      index++
      whitespace()
      while (source[index] !== ']') {
        value()
        whitespace()
        if (source[index] === ',') {
          index++
          whitespace()
        } else break
      }
      index++
    } else if (source[index] === '"') string()
    else while (index < source.length && !/[\s,\]}]/.test(source[index])) index++
  }
  value()
}

/**
 * 判断记忆节点是否为 JSON 对象。
 * @param {unknown} value 待检查的节点。
 * @returns {boolean} 是否为非数组对象。
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 检查现有祖先，拒绝目录 junction 和符号链接。
 * @param {string} path 已校验的绝对路径。
 * @returns {Promise<object|undefined>} 目标 lstat 或经证明的不存在。
 * @throws 祖先链接、非目录或检查失败时抛错；lstat 的 ENOENT 必须由父目录枚举独立证明。
 */
async function inspectPath(path) {
  const root = parse(path).root,
    parts = path.slice(root.length).split(sep).filter(Boolean)
  let current = root,
    result
  for (let index = 0; index < parts.length; index++) {
    const parent = current
    current = join(current, parts[index])
    try {
      result = await fs.lstat(current)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      // 过滤驱动可能对真实链接返回假 ENOENT；只有父目录枚举能独立证明缺失时才可当作不存在。
      let entries
      try {
        entries = await fs.readdir(parent, { withFileTypes: true })
      } catch (readError) {
        throw new Error(
          `Storage path is not inspectable: ${current} (lstat ENOENT, parent ${parent} unreadable: ${
            readError.code ?? 'unknown'
          })`
        )
      }
      const entry = entries.find((item) => item.name.toLowerCase() === parts[index].toLowerCase())
      if (!entry) return undefined
      // 目录枚举能看到该名字却无法 lstat，说明文件系统状态不稳定，不能放行写入。
      if (entry.isSymbolicLink()) throw new Error(`Storage link rejected: ${current}`)
      throw new Error(
        `Storage path is not inspectable: ${current} (lstat ENOENT while its parent lists the entry)`
      )
    }
    if (result.isSymbolicLink()) throw new Error(`Storage link rejected: ${current}`)
    if (index < parts.length - 1 && !result.isDirectory())
      throw new Error('Storage ancestor is not a directory')
  }
  return result
}

/**
 * 为一个桌宠服务创建配置与记忆两个独立的权威写入队列。
 * @param {object} options ConfigPaths 与完整配置读取器。
 * @param {object} options.paths 引擎配置路径集。
 * @param {Function} options.readConfig 完整继承配置读取器。
 * @returns {object} 快照、版本路由、原子写入、迁移与排空入口。
 * @throws 路径布局或读取器非法时抛错。
 */
function createPetStorage({ paths, readConfig }) {
  if (!paths || typeof readConfig !== 'function')
    throw new Error('Config paths and readConfig are required')
  const userFile = absolutePath(paths.userFile),
    userRoot = dirname(userFile),
    defaultFile = absolutePath(paths.defaultFile),
    petDir = absolutePath(paths.petDir)
  const legacyFile = paths.legacyUserFile ? absolutePath(paths.legacyUserFile) : undefined,
    memoryFile = join(userRoot, 'memory.json')
  if (
    basename(userFile) !== 'main-config.jsonc' ||
    petDir !== join(userRoot, 'pet') ||
    (legacyFile && legacyFile !== join(userRoot, 'main-config.json'))
  )
    throw new Error('Unexpected configuration storage layout')
  const configQueue = createWriteQueue(),
    memoryQueue = createWriteQueue()

  /**
   * 将写目标限制为主配置、合法种类配置与记忆文件。
   * @param {string} value 引擎选择的文件路径。
   * @returns {string} 已允许的绝对路径。
   * @throws 目标不在明确白名单时抛错。
   */
  function writeTarget(value) {
    const target = absolutePath(value)
    if (target === userFile || target === memoryFile) return target
    const match = /^(.+)-config\.(json|jsonc)$/.exec(basename(target))
    if (dirname(target) === petDir && match && validKind(match[1])) return target
    throw new Error('Storage write target is not allowed')
  }
  /**
   * 读取配置原字节，缺失与真正 I/O 失败分别处理。
   * @param {string} path 原始配置绝对路径。
   * @param {boolean} optional 是否允许文件不存在。
   * @returns {Promise<Buffer|null>} 原始字节或缺失。
   * @throws 链接、非文件或读取失败时抛错。
   */
  async function readBytes(path, optional) {
    const info = await inspectPath(path)
    if (info && !info.isFile()) throw new Error('Configuration path is not a file')
    try {
      return await fs.readFile(path)
    } catch (error) {
      if (optional && error.code === 'ENOENT') return null
      throw error
    }
  }
  /**
   * 在当前配置事务内对全部原始配置层计算稳定摘要。
   * @returns {Promise<string>} 裸 SHA256 版本。
   * @throws 文件非法、变化或读取失败时抛错。
   */
  async function revisionUnlocked() {
    const records = [
      ['default', await readBytes(defaultFile, false)],
      ['user', await readBytes(userFile, true)]
    ]
    if (legacyFile) records.push(['legacy', await readBytes(legacyFile, true)])
    const directory = await inspectPath(petDir)
    if (directory && !directory.isDirectory())
      throw new Error('Kind configuration path is not a directory')
    const names = directory
      ? (await fs.readdir(petDir)).filter((name) => /^.+-config\.(json|jsonc)$/.test(name)).sort()
      : []
    if (new Set(names.map((name) => name.toLowerCase())).size !== names.length)
      throw new Error('Case-colliding kind configuration files')
    for (const name of names) {
      const match = /^(.+)-config\.(json|jsonc)$/.exec(name)
      if (!validKind(match[1])) throw new Error('Unsafe kind configuration name')
      records.push([`pet/${name}`, await readBytes(join(petDir, name), false)])
    }
    const hash = createHash('sha256').update('cai-pet-config-v1\0')
    for (const [name, bytes] of records) {
      hash.update(JSON.stringify([name, bytes === null ? null : bytes.length]) + '\n')
      if (bytes !== null) hash.update(bytes)
    }
    return hash.digest('hex')
  }
  /**
   * 返回一致的配置和版本，手工编辑竞争时最多重读三次。
   * @returns {Promise<object>} 配置和裸 SHA256 版本。
   * @throws 配置持续变化或读取失败时抛错。
   */
  function snapshot() {
    return configQueue.run(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const revision = await revisionUnlocked(),
          config = await readConfig()
        if (revision === (await revisionUnlocked())) return { revision, config }
      }
      throw new Error('Configuration changed while reading; refresh and retry')
    })
  }
  /**
   * 在唯一配置队列中校验预期版本并执行既有完整读改写。
   * @param {object} metadata HTTP 方法与可选裸/引号版本。
   * @param {string} metadata.method 规范化 HTTP 方法。
   * @param {string} [metadata.expectedRevision] 请求携带的 If-Match。
   * @param {Function} operation 不再次嵌套入配置队列的原路由。
   * @returns {Promise<object>} 原路由结果及 ETag，或拒绝陈旧写入的 412。
   * @throws 读取或操作失败时抛错，后续操作仍可继续。
   */
  function runConfigRoute({ method, expectedRevision }, operation) {
    return configQueue.run(async () => {
      const before = await revisionUnlocked()
      if (method !== 'GET' && expectedRevision !== undefined) {
        const match = /^(?:([a-f0-9]{64})|"([a-f0-9]{64})")$/.exec(
          typeof expectedRevision === 'string' ? expectedRevision : ''
        )
        if (!match || (match[1] ?? match[2]) !== before)
          return {
            kind: 'json',
            status: 412,
            obj: {
              ok: false,
              reason: 'config-revision-conflict',
              message: '配置已被其他入口修改，请刷新配置后重试；未保存的草稿已保留。'
            },
            headers: { ETag: `"${before}"` }
          }
      }
      const result = await operation(),
        revision = await revisionUnlocked()
      return result.kind === 'json'
        ? { ...result, headers: { ...result.headers, ETag: `"${revision}"` } }
        : result
    })
  }
  /**
   * 将记忆读改写交给独立队列，聊天网络不会阻塞配置保存。
   * @param {Function} operation 当前记忆事务。
   * @returns {Promise<unknown>} 当前事务结果。
   */
  function runMemoryTransaction(operation) {
    return memoryQueue.run(operation)
  }
  /**
   * 将完成回复追加到真实伙伴分组，复用兼容入口的唯一记忆事务。
   * @param {string} petId 伙伴实例标识。
   * @param {string} userText 用户正文。
   * @param {string} assistantText 已完成的回复正文。
   * @param {AbortSignal} [signal] 可选取消信号。
   * @returns {Promise<void>} 原子保存完成的 Promise。
   * @throws 伙伴不存在、取消、记忆损坏或写入失败时抛错。
   */
  function appendChatTurn(petId, userText, assistantText, signal) {
    return runMemoryTransaction(async () => {
      // 在事务执行时解析真实归属，避免把其他种类的伙伴写入 main。
      const { config } = await snapshot()
      const matches = Object.entries(config).filter(
        ([, layer]) => Array.isArray(layer?.pets) && layer.pets.some((pet) => pet.id === petId)
      )
      if (matches.length !== 1) throw new Error('伙伴不存在或实例标识不唯一')
      if (
        typeof userText !== 'string' ||
        !userText.trim() ||
        typeof assistantText !== 'string' ||
        !assistantText.trim()
      )
        throw new Error('对话正文无效')
      const entry = matches[0][0]
      // 严格读取和发布处于同一队列；损坏文件不能回落为空记忆。
      const memory = await readMemoryStrict()
      const bucket = memory[entry] ?? (memory[entry] = {})
      const history = bucket[petId] ?? (bucket[petId] = { messages: [] })
      const now = Date.now()
      history.messages.push({ role: 'user', content: userText, ts: now })
      history.messages.push({ role: 'assistant', content: assistantText, ts: now })
      if (history.messages.length > 400) history.messages = history.messages.slice(-400)
      if (signal?.aborted) throw new Error('桌宠模型请求已取消')
      await writeTextAtomic(memoryFile, JSON.stringify(memory, null, 2))
    })
  }
  /**
   * 严格读取记忆树；无法无损解析的源文件不得被后续对话覆盖。
   * @returns {Promise<object>} 原始记忆树，文件缺失时为空对象。
   * @throws 读取失败、无效 UTF-8、重复键或不兼容结构时抛错。
   */
  async function readMemoryStrict() {
    const bytes = await readBytes(memoryFile, true)
    if (bytes === null) return {}
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const data = JSON.parse(raw)
    assertUniqueJsonKeys(raw)
    if (!isRecord(data)) throw new Error('Invalid memory root')
    // 上游遇到不兼容桶时会重建为空，拒绝写入以保留已有内容。
    for (const bucket of Object.values(data)) {
      if (!isRecord(bucket)) throw new Error('Invalid memory bucket')
      for (const pet of Object.values(bucket))
        if (!isRecord(pet) || !Array.isArray(pet.messages))
          throw new Error('Invalid memory messages')
    }
    return data
  }
  /**
   * 完整准备同目录唯一临时文件后交给原子发布回调。
   * @param {string} target 已允许的目标路径。
   * @param {string} text 完整文本。
   * @param {Function} publish 原子 rename 或无覆盖 link 回调。
   * @returns {Promise<void>} 发布完成的 Promise。
   * @throws 准备、写入、同步、关闭或发布失败时抛错，旧文件不先删除。
   */
  async function stagedWrite(target, text, publish) {
    const previous = await inspectPath(target)
    if (previous && !previous.isFile()) throw new Error('Storage target is not a file')
    const directory = dirname(target)
    await fs.mkdir(directory, { recursive: true })
    await inspectPath(directory)
    const temporary = join(directory, `.${basename(target)}.${randomUUID()}.tmp`)
    let handle,
      created = false
    try {
      handle = await fs.open(temporary, 'wx', 0o600)
      created = true
      await handle.writeFile(text, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      await inspectPath(target)
      await publish(temporary, target)
    } finally {
      if (handle) await handle.close().catch(() => undefined)
      // 临时路径来自当前调用的随机同目录名称，绝不递归清理其他内容。
      if (created)
        await fs.unlink(temporary).catch((error) => {
          if (error.code !== 'ENOENT') throw error
        })
    }
  }
  /**
   * 原子替换明确允许的文本文件，内部不入队以避免嵌套死锁。
   * @param {string} path 原路由选定的目标文件。
   * @param {string} text 完整文本。
   * @returns {Promise<void>} 原子替换完成的 Promise。
   * @throws 路径、文本或文件操作失败时抛错。
   */
  async function writeTextAtomic(path, text) {
    if (typeof text !== 'string') throw new Error('Storage text must be a string')
    await stagedWrite(writeTarget(path), text, async (temporary, target) => {
      // Windows can briefly deny replacement while another process holds the file.
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.rename(temporary, target)
          return
        } catch (error) {
          if (
            process.platform !== 'win32' ||
            !['EPERM', 'EBUSY'].includes(error.code) ||
            attempt >= 3
          )
            throw error
          await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt))
        }
      }
    })
  }
  /**
   * 用独占链接发布旧主配置，已存在的新配置永不覆盖。
   * @returns {Promise<void>} 迁移准备完成的 Promise。
   * @throws 非竞争型 I/O 失败时抛错，源文件仍保留。
   */
  function prepare() {
    return configQueue.run(async () => {
      if (!legacyFile || (await readBytes(userFile, true)) !== null) return
      const original = await readBytes(legacyFile, true)
      if (original === null) return
      try {
        await stagedWrite(userFile, original.toString('utf8'), async (temporary, target) =>
          fs.link(temporary, target)
        )
      } catch (error) {
        // 并发写入者已建好目标时，Windows 返回 EISDIR、POSIX 返回 EEXIST，都按“保留两份”处理。
        if (error.code === 'EEXIST' || error.code === 'EISDIR') return
        throw error
      }
      // 仅当源字节仍与迁移时相同才移除旧名称，手工编辑竞争留下两份供用户处理。
      const current = await readBytes(legacyFile, true)
      if (current?.equals(original)) await fs.unlink(legacyFile)
    })
  }
  /**
   * 等待调用前已受理的配置与记忆操作收尾。
   * @returns {Promise<void>} 两个领域队列排空后的 Promise。
   */
  async function idle() {
    await Promise.all([configQueue.idle(), memoryQueue.idle()])
  }
  return {
    prepare,
    snapshot,
    runConfigRoute,
    runMemoryTransaction,
    appendChatTurn,
    readMemoryStrict,
    writeTextAtomic,
    idle
  }
}
module.exports = { createPetStorage }
