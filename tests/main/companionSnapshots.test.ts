import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  companionUserConfigPath,
  deleteCompanionSnapshot,
  listCompanionSnapshots,
  restoreCompanionSnapshot
} from '../../src/main/core/desktopPet/companionSnapshots'

/** 每个用例独立的临时数据根。 */
let root: string | null = null

/**
 * 建立临时数据根并返回引擎用户配置路径。
 * @returns 用户配置路径与该目录。
 * @throws 临时目录创建失败时抛错。
 */
async function workspace(): Promise<{ userConfig: string; directory: string }> {
  root = await mkdtemp(path.join(os.tmpdir(), 'cai-companion-snapshot-'))
  await mkdir(path.join(root, 'desktop-pet', 'dsh-pet'), { recursive: true })
  const userConfig = companionUserConfigPath(root)
  return { userConfig, directory: path.dirname(userConfig) }
}

/**
 * 生成与迁移快照一致的文件名。
 * @param kind bak 或 pending。
 * @param stamp 文件名时间戳片段。
 * @returns 完整快照文件名。
 */
function snapshotName(kind: 'bak' | 'pending', stamp: string): string {
  return `main-config.jsonc.${kind}-${stamp}`
}

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = null
  vi.restoreAllMocks()
})

describe('桌面伙伴配置快照', () => {
  it('由数据根推导绝对主配置路径并拒绝相对路径', () => {
    expect(companionUserConfigPath(path.join(os.tmpdir(), 'data'))).toContain('main-config.jsonc')
    expect(() => companionUserConfigPath('relative/data')).toThrow()
  })

  it('只读列出备份与待确认快照，按时间倒序且忽略无关文件', async () => {
    const { userConfig, directory } = await workspace()
    await writeFile(userConfig, '{"pets":[]}')
    await writeFile(path.join(directory, snapshotName('bak', '2026-11-04T10-00-00-000Z')), '{}')
    await writeFile(path.join(directory, snapshotName('pending', '2026-11-04T11-00-00-000Z')), '{}')
    await writeFile(path.join(directory, 'main-config.jsonc.notes'), 'ignore')
    await mkdir(path.join(directory, snapshotName('bak', '2026-11-04T12-00-00-000Z')))
    const entries = await listCompanionSnapshots(userConfig)
    expect(entries.map((entry) => entry.name)).toEqual([
      snapshotName('pending', '2026-11-04T11-00-00-000Z'),
      snapshotName('bak', '2026-11-04T10-00-00-000Z')
    ])
    expect(entries[0]).toMatchObject({ kind: 'pending', size: 2 })
    expect(entries[0].capturedAt).toBe(Date.UTC(2026, 10, 4, 11))
  })

  it('快照目录尚不存在时返回空列表且不创建目录', async () => {
    const { userConfig } = await workspace()
    await expect(listCompanionSnapshots(userConfig)).resolves.toEqual([])
  })

  it('恢复前备份当前层，解析 JSONC 并交给单一写队列', async () => {
    const { userConfig, directory } = await workspace()
    const name = snapshotName('bak', '2026-11-04T09-00-00-000Z')
    await writeFile(
      path.join(directory, name),
      '{\n  // 旧设置\n  "pets": [{"id": "dsh-pet",}],\n  "chatModel": {"provider": "", "model": ""},\n}'
    )
    await writeFile(userConfig, '{"pets":[{"id":"current"}]}')
    let sawBackupBeforeWrite = false
    const writer = vi.fn(async (layer: Record<string, unknown>) => {
      const backups = await listCompanionSnapshots(userConfig)
      sawBackupBeforeWrite = backups.some((entry) => entry.kind === 'backup' && entry.name !== name)
      expect(layer).toEqual({
        pets: [{ id: 'dsh-pet' }],
        chatModel: { provider: '', model: '' }
      })
    })
    const result = await restoreCompanionSnapshot(userConfig, name, writer)
    expect(writer).toHaveBeenCalledOnce()
    expect(sawBackupBeforeWrite).toBe(true)
    expect(result.backupPath).toBeTruthy()
    expect(await readFile(result.backupPath!, 'utf8')).toBe('{"pets":[{"id":"current"}]}')
    expect(await readFile(path.join(directory, name), 'utf8')).toContain('"pets"')
  })

  it('同毫秒并发恢复创建独立备份且序号备份可列出', async () => {
    const { userConfig, directory } = await workspace()
    const first = snapshotName('bak', '2026-11-04T04-00-00-000Z')
    const second = snapshotName('pending', '2026-11-04T03-00-00-000Z')
    await writeFile(path.join(directory, first), '{"pets":[{"id":"first"}]}')
    await writeFile(path.join(directory, second), '{"pets":[{"id":"second"}]}')
    await writeFile(userConfig, '{"pets":[{"id":"current"}]}')
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 4, 14, 30))

    const [one, two] = await Promise.all([
      restoreCompanionSnapshot(userConfig, first, async () => undefined),
      restoreCompanionSnapshot(userConfig, second, async () => undefined)
    ])

    expect(one.backupPath).toBeTruthy()
    expect(two.backupPath).toBeTruthy()
    expect(one.backupPath).not.toBe(two.backupPath)
    expect(await readFile(one.backupPath!, 'utf8')).toBe('{"pets":[{"id":"current"}]}')
    expect(await readFile(two.backupPath!, 'utf8')).toBe('{"pets":[{"id":"current"}]}')
    const listed = await listCompanionSnapshots(userConfig)
    expect(listed.map((entry) => entry.name)).toContain(path.basename(one.backupPath!))
    expect(listed.map((entry) => entry.name)).toContain(path.basename(two.backupPath!))
    expect(listed.some((entry) => /\.bak-.*-[1-9]\d*$/.test(entry.name))).toBe(true)
  })

  it('恢复写入失败时保留源快照与新备份，且不改动当前层', async () => {
    const { userConfig, directory } = await workspace()
    const name = snapshotName('pending', '2026-11-04T08-00-00-000Z')
    await writeFile(path.join(directory, name), '{"pets":[{"id":"old"}]}')
    await writeFile(userConfig, '{"pets":[{"id":"current"}]}')
    const writer = vi.fn(async () => {
      throw new Error('队列写入失败')
    })
    await expect(restoreCompanionSnapshot(userConfig, name, writer)).rejects.toThrow('队列写入失败')
    expect(await readFile(path.join(directory, name), 'utf8')).toBe('{"pets":[{"id":"old"}]}')
    expect(await readFile(userConfig, 'utf8')).toBe('{"pets":[{"id":"current"}]}')
    const backups = await listCompanionSnapshots(userConfig)
    expect(backups.some((entry) => entry.kind === 'backup')).toBe(true)
  })

  it('损坏快照不进入写入流程且保持原文件', async () => {
    const { userConfig, directory } = await workspace()
    const name = snapshotName('bak', '2026-11-04T07-00-00-000Z')
    await writeFile(path.join(directory, name), '{ broken')
    const writer = vi.fn()
    await expect(restoreCompanionSnapshot(userConfig, name, writer)).rejects.toThrow('无法解析')
    expect(writer).not.toHaveBeenCalled()
    expect(await readFile(path.join(directory, name), 'utf8')).toBe('{ broken')
  })

  it('拒绝路径片段与未知命名，源文件不受影响', async () => {
    const { userConfig, directory } = await workspace()
    const name = snapshotName('bak', '2026-11-04T06-00-00-000Z')
    await writeFile(path.join(directory, name), '{}')
    await expect(restoreCompanionSnapshot(userConfig, `../${name}`, vi.fn())).rejects.toThrow(
      '文件名无效'
    )
    await expect(
      restoreCompanionSnapshot(userConfig, 'main-config.jsonc', vi.fn())
    ).rejects.toThrow('文件名无效')
    await expect(deleteCompanionSnapshot(userConfig, 'main-config.jsonc.bak')).rejects.toThrow(
      '文件名无效'
    )
    expect(await readFile(path.join(directory, name), 'utf8')).toBe('{}')
  })

  it('清理必须显式指定单个快照，其余快照与配置保持原样', async () => {
    const { userConfig, directory } = await workspace()
    const first = snapshotName('bak', '2026-11-04T05-00-00-000Z')
    const second = snapshotName('pending', '2026-11-04T04-00-00-000Z')
    await writeFile(path.join(directory, first), '{"pets":[]}')
    await writeFile(path.join(directory, second), '{"pets":[]}')
    await writeFile(userConfig, '{"pets":[]}')
    const removed = await deleteCompanionSnapshot(userConfig, first)
    expect(removed.name).toBe(first)
    await expect(readFile(path.join(directory, first), 'utf8')).rejects.toThrow()
    expect(await readFile(path.join(directory, second), 'utf8')).toBe('{"pets":[]}')
    expect(await readFile(userConfig, 'utf8')).toBe('{"pets":[]}')
  })
})
