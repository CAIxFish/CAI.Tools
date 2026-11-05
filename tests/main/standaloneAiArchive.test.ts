import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { archiveStandaloneAiSettings } from '../../src/main/core/desktopPet/standaloneAiArchive'

/** 每个用例独立的数据根，模拟宿主注入的 CAI 桌宠目录。 */
let home = ''
/** 旧独立配置真实路径。 */
let sourcePath = ''
/** 归档目标路径。 */
let archivedPath = ''

/**
 * 创建隔离数据根，禁止触碰真实用户目录。
 * @returns Promise：目录准备完成后结束。
 */
async function prepareHome(): Promise<void> {
  home = await mkdtemp(path.join(tmpdir(), 'cai-standalone-ai-'))
  const userRoot = path.join(home, 'dsh-pet')
  await mkdir(userRoot, { recursive: true })
  sourcePath = path.join(userRoot, 'standalone-ai.json')
  archivedPath = sourcePath + '.migrated'
}

/**
 * 判断路径是否存在，用于核对归档后文件位置。
 * @param target 待检查路径。
 * @returns 是否存在。
 */
async function exists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

describe('旧独立 AI 配置归档' /**
 * 覆盖迁移成功、失败保留原文件与重复归档边界。
 * @returns 无返回值。
 */, () => {
  beforeEach(prepareHome)

  afterEach(async () => {
    // 每个用例后清理临时目录，避免跨用例串数据。
    await rm(home, { recursive: true, force: true })
  })

  it('迁移成功后改名并保留原文，不返回任何凭据', async () => {
    const legacy = JSON.stringify({
      protocol: 'openai-compatible',
      baseUrl: 'https://legacy.example/v1',
      model: 'legacy-model',
      apiKey: 'legacy-plain-secret'
    })
    await writeFile(sourcePath, legacy, 'utf8')

    const result = await archiveStandaloneAiSettings(home)
    expect(result.status).toBe('migrated')
    expect(result.model).toBe('legacy-model')
    // 归档后运行时只能看到 .migrated，原文件名不再存在。
    expect(await exists(sourcePath)).toBe(false)
    expect(await readFile(archivedPath, 'utf8')).toBe(legacy)
    // 结果与日志都不得携带明文密钥。
    expect(JSON.stringify(result)).not.toContain('legacy-plain-secret')
  })

  it('解析失败时保持原文件不动，并记录失败原因', async () => {
    await writeFile(sourcePath, '{not-json', 'utf8')
    const result = await archiveStandaloneAiSettings(home)
    expect(result.status).toBe('failed-parse')
    expect(result.reason).toBe('parse-failed')
    expect(await exists(sourcePath)).toBe(true)
    expect(await exists(archivedPath)).toBe(false)
    expect(await readFile(sourcePath, 'utf8')).toBe('{not-json')
  })

  it('归档目标已存在时只保留第一版，不覆盖也不删除源文件', async () => {
    await writeFile(sourcePath, JSON.stringify({ model: 'second' }), 'utf8')
    await writeFile(archivedPath, JSON.stringify({ model: 'first' }), 'utf8')
    const result = await archiveStandaloneAiSettings(home)
    expect(result.status).toBe('already-migrated')
    expect(await readFile(archivedPath, 'utf8')).toContain('first')
    expect(await readFile(sourcePath, 'utf8')).toContain('second')
  })

  it('没有旧配置时不创建任何文件', async () => {
    const result = await archiveStandaloneAiSettings(home)
    expect(result.status).toBe('no-legacy')
    expect(await exists(sourcePath)).toBe(false)
    expect(await exists(archivedPath)).toBe(false)
  })

  it('同名路径不是普通文件时不改名，避免越界写入', async () => {
    await mkdir(sourcePath)
    const result = await archiveStandaloneAiSettings(home)
    expect(result.status).toBe('unsafe-file')
    expect(result.reason).toBe('not-regular-file')
    expect(await exists(archivedPath)).toBe(false)
  })

  it('缺少数据根时拒绝调用，避免猜测用户目录', async () => {
    await expect(archiveStandaloneAiSettings('')).rejects.toThrow(TypeError)
  })
})
