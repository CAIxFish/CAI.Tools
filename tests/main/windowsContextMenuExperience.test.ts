import { describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { WindowsContextMenuManager } from '../../src/main/utils/windowsContextMenu'
import { BLOCKED_KEYS } from '../../src/shared/windowsContextMenu'

const verb = 'HKCU\\Software\\Classes\\*\\shell\\ExperienceTest'
const clsid = '{0D2E74C4-3C34-4B3F-9B4F-6E1D5C3A2B10}'
const older = '1700000000000-00000000-0000-4000-8000-000000000001'
const newer = '1700000000001-00000000-0000-4000-8000-000000000002'
const empty = { kind: 'String', data: '' }

/**
 * 创建临时备份目录，并在测试结束时只清理该目录。
 * @param run 使用临时目录的测试逻辑
 * @returns 测试逻辑完成后的 Promise
 */
async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cai-menu-experience-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

/**
 * 写入版本化的还原记录，模拟已经完成的真实脚本操作。
 * @param directory 临时备份目录
 * @param backupId 合法记录标识
 * @param record 记录字段
 * @returns 记录写入完成后的 Promise
 */
async function record(
  directory: string,
  backupId: string,
  record: Record<string, unknown>
): Promise<void> {
  await writeFile(
    path.join(directory, `${backupId}.json`),
    JSON.stringify({
      version: 2,
      backupId,
      createdAt: new Date(Number(backupId.slice(0, 13))).toISOString(),
      label: '测试菜单',
      fromState: 'shown',
      toState: 'disabled',
      ...record
    })
  )
}

describe('右键菜单批次与刷新体验', () => {
  it('经典菜单撤销后仍需刷新，重启成功但状态保存失败时明确报告', async () => {
    await withDirectory(async (directory) => {
      const execute = vi.fn().mockResolvedValue({ success: true })
      await record(directory, older, {
        op: 'classic-menu',
        entryId: 'CLASSIC_MENU',
        fromState: 'off',
        toState: 'on',
        before: false,
        after: true
      })
      await writeFile(
        path.join(directory, 'explorer-refresh.state'),
        JSON.stringify({
          version: 1,
          restartedAt: '2024-01-01T00:00:00.000Z'
        })
      )
      const manager = new WindowsContextMenuManager(directory, 'win32', execute)
      expect((await manager.listBackups()).needsRestart).toBe(false)
      expect((await manager.restore([older])).success).toBe(true)
      expect((await manager.listBackups()).needsRestart).toBe(true)
      await rm(path.join(directory, 'explorer-refresh.state'))
      await mkdir(path.join(directory, 'explorer-refresh.state'))
      const failedSave = await manager.restartExplorer()
      expect(failedSave).toMatchObject({ success: false, needsRestart: true })
      expect(failedSave.error).toContain('资源管理器已重启，但刷新状态保存失败')
    })
  })
  it('完整校验预期原状态，并为同一次应用分配同一个服务端批次', async () => {
    await withDirectory(async (directory) => {
      const execute = vi.fn().mockResolvedValue({ success: true, results: [] })
      const manager = new WindowsContextMenuManager(directory, 'win32', execute)
      for (const expectedState of ['invalid', 'extended', true, null]) {
        const result = await manager.apply([
          { id: `SHELLEX\\${clsid}`, state: 'disabled', expectedState }
        ])
        expect(result.success).toBe(false)
      }
      expect(execute).not.toHaveBeenCalled()
      await manager.apply([
        { id: verb, state: 'disabled', expectedState: 'shown', batchId: 'ignored' },
        { id: `SHELLEX\\${clsid}`, state: 'disabled', expectedState: 'shown' }
      ])
      const changes = execute.mock.calls[0][0].changes
      expect(changes[0].expectedState).toBe('shown')
      expect(changes[1].expectedState).toBe('shown')
      expect(changes[0].batchId).toMatch(/^[0-9a-f-]{36}$/)
      expect(changes[0].batchId).toBe(changes[1].batchId)
      expect(changes[0].batchId).not.toBe('ignored')
      expect(changes[0].batchId).not.toBe(changes[0].backupId)
      await manager.setClassicMenu(true)
      expect(execute.mock.calls[1][0].batchId).toMatch(/^[0-9a-f-]{36}$/)
      expect(execute.mock.calls[1][0].batchId).not.toBe(changes[0].batchId)
    })
  })

  it('v2 旧记录可继续读取，非法批次号按损坏记录处理', async () => {
    await withDirectory(async (directory) => {
      const execute = vi.fn()
      await record(directory, older, {
        op: 'verb-state',
        entryId: verb,
        changes: [{ key: verb, valueName: 'LegacyDisable', before: null, after: empty }]
      })
      const manager = new WindowsContextMenuManager(directory, 'win32', execute)
      expect((await manager.listBackups()).backups?.[0].batchId).toBeUndefined()
      await record(directory, newer, {
        op: 'verb-state',
        entryId: verb,
        batchId: '../../escape',
        changes: [{ key: verb, valueName: 'LegacyDisable', before: null, after: empty }]
      })
      expect((await manager.listBackups()).warnings?.[0]).toContain(newer)
      expect((await manager.apply([{ id: verb, state: 'disabled' }])).success).toBe(false)
      expect(execute).not.toHaveBeenCalled()
    })
  })

  it('待刷新状态跨实例保留，普通命令不要求刷新，成功重启后才更新时间', async () => {
    await withDirectory(async (directory) => {
      const execute = vi.fn().mockResolvedValue({ success: true })
      await record(directory, older, {
        op: 'verb-state',
        entryId: verb,
        changes: [{ key: verb, valueName: 'LegacyDisable', before: null, after: empty }]
      })
      const manager = new WindowsContextMenuManager(directory, 'win32', execute)
      expect((await manager.listBackups()).needsRestart).toBe(false)
      await record(directory, newer, {
        op: 'block',
        entryId: `SHELLEX\\${clsid}`,
        batchId: '00000000-0000-4000-8000-000000000001',
        changes: [{ key: BLOCKED_KEYS.HKCU, valueName: clsid, before: null, after: empty }]
      })
      expect((await manager.listBackups()).needsRestart).toBe(true)
      expect(
        (await new WindowsContextMenuManager(directory, 'win32', execute).listBackups())
          .needsRestart
      ).toBe(true)
      expect(await manager.restartExplorer()).toMatchObject({
        success: true,
        needsRestart: false
      })
      expect(
        (await new WindowsContextMenuManager(directory, 'win32', execute).listBackups())
          .needsRestart
      ).toBe(false)
      expect(
        JSON.parse(await readFile(path.join(directory, 'explorer-refresh.state'), 'utf8'))
      ).toMatchObject({ version: 1, restartedAt: expect.any(String) })
      expect((await manager.listBackups()).backups).toHaveLength(2)
      expect((await manager.restore([newer])).success).toBe(true)
      expect(
        (await new WindowsContextMenuManager(directory, 'win32', execute).listBackups())
          .needsRestart
      ).toBe(true)
    })
  })

  it('刷新状态损坏时保留提示，脚本失败时不写入刷新时间', async () => {
    await withDirectory(async (directory) => {
      await record(directory, older, {
        op: 'block',
        entryId: `SHELLEX\\${clsid}`,
        changes: [{ key: BLOCKED_KEYS.HKCU, valueName: clsid, before: null, after: empty }]
      })
      await writeFile(path.join(directory, 'explorer-refresh.state'), '{broken')
      const execute = vi.fn().mockResolvedValue({ success: false, error: '模拟重启失败' })
      const manager = new WindowsContextMenuManager(directory, 'win32', execute)
      const before = await manager.listBackups()
      expect(before.needsRestart).toBe(true)
      expect(before.warnings?.[0]).toContain('刷新状态无法读取')
      expect((await manager.restartExplorer()).success).toBe(false)
      expect(await readFile(path.join(directory, 'explorer-refresh.state'), 'utf8')).toBe('{broken')
    })
  })
})
