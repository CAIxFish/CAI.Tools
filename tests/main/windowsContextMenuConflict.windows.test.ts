import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { WindowsContextMenuManager } from '../../src/main/utils/windowsContextMenu'
import { BLOCKED_KEYS } from '../../src/shared/windowsContextMenu'

const execFileAsync = promisify(execFile)
const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
const view = process.arch === 'ia32' && !process.env.PROCESSOR_ARCHITEW6432 ? '/reg:32' : '/reg:64'

/**
 * 检查专用测试项是否存在禁用标记，不读取其他菜单内容。
 * @param id 本次测试创建的注册表键
 * @returns 标记是否存在
 */
async function hasDisabledMarker(id: string): Promise<boolean> {
  return execFileAsync(reg, ['query', id, '/v', 'LegacyDisable', view])
    .then(() => true)
    .catch(() => false)
}

it.skipIf(process.platform !== 'win32')(
  'Windows 专用测试项：预期状态冲突在备份前拒绝，整批仍保留逐项结果',
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'cai-context-menu-conflict-'))
    const id = `HKCU\\Software\\Classes\\*\\shell\\CAIToolsConflict_${randomUUID()}`
    const clsid = `{${randomUUID().toUpperCase()}}`
    const extensionId = `SHELLEX\\${clsid}`
    const manager = new WindowsContextMenuManager(directory)
    try {
      // 只创建唯一命名且不含可执行命令的测试项，扩展也使用未注册的随机 CLSID。
      await execFileAsync(reg, ['add', id, '/ve', '/d', '冲突检查测试', '/f', view])
      const initialConflict = await manager.apply([
        { id, state: 'disabled', expectedState: 'extended' }
      ])
      expect(initialConflict.results?.[0]).toMatchObject({ success: false })
      expect(initialConflict.results?.[0].error).toContain('状态')
      expect(await hasDisabledMarker(id)).toBe(false)
      expect((await manager.listBackups()).backups).toHaveLength(0)

      // 匹配时正常写入；随后即便目标已达到，过期原状态也不能绕过检查。
      const applied = await manager.apply([{ id, state: 'disabled', expectedState: 'shown' }])
      expect(applied.results?.[0]).toMatchObject({ success: true, changed: true })
      expect(await hasDisabledMarker(id)).toBe(true)
      const firstHistory = await manager.listBackups()
      expect(firstHistory.backups).toHaveLength(1)
      expect(firstHistory.backups?.[0].batchId).toMatch(/^[0-9a-f-]{36}$/i)
      const staleNoop = await manager.apply([{ id, state: 'disabled', expectedState: 'shown' }])
      expect(staleNoop.results?.[0].success).toBe(false)
      expect((await manager.listBackups()).backups).toHaveLength(1)

      // 一项冲突不能阻止其他项成功，失败项不新增备份记录。
      const mixed = await manager.apply([
        { id, state: 'shown', expectedState: 'shown' },
        { id: extensionId, state: 'disabled', expectedState: 'shown' }
      ])
      expect(mixed.success).toBe(false)
      expect(mixed.results?.map((item) => item.success)).toEqual([false, true])
      expect(await hasDisabledMarker(id)).toBe(true)
      const afterMixed = await manager.listBackups()
      expect(afterMixed.backups).toHaveLength(2)
      expect(afterMixed.needsRestart).toBe(true)

      // 关闭再打开服务仍能知道待刷新；还原扩展后仍待刷新，不重启真实资源管理器。
      const reopened = new WindowsContextMenuManager(directory)
      expect((await reopened.listBackups()).needsRestart).toBe(true)
      const extensionRecord = afterMixed.backups!.find((item) => item.entryId === extensionId)!
      expect((await reopened.restore([extensionRecord.backupId])).success).toBe(true)
      expect((await new WindowsContextMenuManager(directory).listBackups()).needsRestart).toBe(true)
    } finally {
      // 只清理已核定的本次测试键、随机屏蔽值和临时目录，失败也不遗留菜单项。
      await execFileAsync(reg, ['delete', id, '/f', view]).catch(() => undefined)
      await execFileAsync(reg, ['delete', BLOCKED_KEYS.HKCU, '/v', clsid, '/f', view]).catch(
        () => undefined
      )
      await rm(directory, { recursive: true, force: true })
    }
  },
  120_000
)
