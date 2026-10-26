import { describe, expect, it } from 'vitest'
import {
  applyDraftResults,
  buildMenuRows,
  draftsToChanges,
  filterMenuRows,
  groupBackupBatches,
  matchesLocation,
  recheckDrafts,
  reconcileDrafts,
  stageDraft,
  type MenuFilters
} from '../../internal-plugins/windows-context-menu/src/menuModel'
import type {
  ContextMenuBackup,
  WindowsContextMenuEntry
} from '../../src/shared/windowsContextMenu'

const clsid = '{0D2E74C4-3C34-4B3F-9B4F-6E1D5C3A2B10}'
const verb: WindowsContextMenuEntry = {
  id: 'HKCU\\Software\\Classes\\Directory\\shell\\Demo',
  kind: 'verb',
  hive: 'HKCU',
  name: '示例命令',
  locations: ['Directory'],
  command: 'demo.exe',
  state: 'shown',
  system: false,
  group: '示例软件'
}
const extension: WindowsContextMenuEntry = {
  id: `SHELLEX\\${clsid}`,
  kind: 'shellex',
  name: '示例扩展',
  clsid,
  locations: ['*', 'Directory'],
  command: 'demo.dll',
  state: 'shown',
  system: false,
  group: '示例软件'
}
const defaults: MenuFilters = {
  query: '',
  location: '',
  preciseLocation: '',
  kind: '',
  state: '',
  source: '',
  showSystem: false
}

/**
 * 创建一条可还原记录。
 * @param backupId 记录标识
 * @param batchId 可选批次标识
 * @returns 测试用历史记录
 */
function backup(backupId: string, batchId?: string): ContextMenuBackup {
  return {
    backupId,
    batchId,
    entryId: verb.id,
    createdAt: '2026-10-24T00:00:00.000Z',
    backupPath: 'example.reg',
    op: 'verb-state',
    label: verb.name,
    fromState: 'shown',
    toState: 'disabled',
    canRestore: true
  }
}

describe('右键菜单草稿模型', () => {
  it('常用位置只筛选，不窄化扩展实际影响范围', () => {
    expect(matchesLocation(verb, 'folders')).toBe(true)
    expect(matchesLocation(verb, 'files')).toBe(false)
    expect(matchesLocation(extension, 'files')).toBe(true)
    expect(matchesLocation(extension, 'folders')).toBe(true)
    const rows = buildMenuRows([verb, extension], false)
    expect(filterMenuRows(rows, { ...defaults, location: 'folders' })).toHaveLength(2)
    expect(filterMenuRows(rows, { ...defaults, location: 'background' })).toHaveLength(0)
  })

  it('大小写不同的同一 CLSID 聚合为一项，权限与系统组件保持只读', () => {
    const packaged = {
      ...extension,
      id: `PACKAGED\\${clsid.toLowerCase()}`,
      kind: 'packaged' as const,
      clsid: clsid.toLowerCase(),
      locations: ['DesktopBackground']
    }
    const [row] = buildMenuRows([extension, packaged], false)
    expect(row.aliases).toHaveLength(2)
    expect(row.locations).toContain('DesktopBackground')
    expect(row.canEdit).toBe(true)
    expect(buildMenuRows([{ ...verb, system: true }], false)[0].canEdit).toBe(false)
    expect(buildMenuRows([{ ...verb, hive: 'HKLM' }], false)[0].canEdit).toBe(false)
    expect(
      filterMenuRows(buildMenuRows([{ ...verb, system: true }], false), defaults)
    ).toHaveLength(0)
  })

  it('筛选不清草稿，改回原状态移除草稿，应用始终带预期原状态', () => {
    const [row] = buildMenuRows([verb], false)
    const staged = stageDraft({}, row, 'disabled')
    expect(Object.keys(staged)).toHaveLength(1)
    expect(filterMenuRows([row], { ...defaults, query: '找不到' })).toHaveLength(0)
    expect(Object.keys(staged)).toHaveLength(1)
    expect(draftsToChanges(staged)).toEqual([
      { id: verb.id, state: 'disabled', label: verb.name, expectedState: 'shown' }
    ])
    expect(stageDraft(staged, row, 'shown')).toEqual({})
  })

  it('刷新冲突不能自动换基，必须显式重新检查', () => {
    const [row] = buildMenuRows([verb], false)
    const staged = stageDraft({}, row, 'disabled')
    const [changed] = buildMenuRows([{ ...verb, state: 'extended' }], false)
    const reconciled = reconcileDrafts(staged, [changed])
    expect(reconciled[row.id].conflict).toContain('extended')
    expect(draftsToChanges(reconciled)).toHaveLength(0)
    expect(stageDraft(reconciled, changed, 'shown')).toBe(reconciled)
    const checked = recheckDrafts(reconciled, [changed])
    expect(checked.drafts[row.id].expectedState).toBe('extended')
    expect(checked.drafts[row.id].conflict).toBeUndefined()
    expect(draftsToChanges(checked.drafts)[0].expectedState).toBe('extended')
    const missing = reconcileDrafts(staged, [])
    expect(recheckDrafts(missing, []).drafts[row.id].conflict).toContain('不存在')
  })

  it('只清理成功项，逐项失败原因和未发送的草稿都保留', () => {
    const rows = buildMenuRows([verb, extension], false)
    const staged = stageDraft(stageDraft({}, rows[0], 'disabled'), rows[1], 'disabled')
    const result = applyDraftResults(staged, [
      { id: verb.id, success: true },
      { id: extension.id, success: false, error: '模拟拒绝访问' }
    ])
    expect(result[rows[0].id]).toBeUndefined()
    expect(result[rows[1].id].failure).toBe('模拟拒绝访问')
  })

  it('新记录按批次分组，旧记录退化为单条批次', () => {
    const groups = groupBackupBatches([
      backup('a', 'batch-1'),
      backup('b', 'batch-1'),
      { ...backup('c'), canRestore: false }
    ])
    expect(groups.map((item) => item.records.length)).toEqual([2, 1])
    expect(groups[0].restorable).toHaveLength(2)
    expect(groups[1].restorable).toHaveLength(0)
  })

  it('名称友好化：解析打包应用、系统动词、知名扩展，未知 GUID 友好降级且支持全向搜索', () => {
    // 1. 打包应用: 汉化包名与动作
    const terminalEntry: WindowsContextMenuEntry = {
      id: 'PACKAGED\\{2A109A0D-9E9C-47E4-B6E9-4B5EB9F7D0D9}',
      kind: 'packaged',
      name: 'Microsoft.WindowsTerminal · openInTerminal',
      rawName: 'openInTerminal',
      command: 'Microsoft.WindowsTerminal_1.18.10301.0_x64__8wekyb3d8bbwe',
      clsid: '{2A109A0D-9E9C-47E4-B6E9-4B5EB9F7D0D9}',
      locations: ['Directory'],
      state: 'shown',
      system: false,
      group: 'Microsoft.WindowsTerminal'
    }

    // 2. 传统动词: 映射已知系统动词
    const psEntry: WindowsContextMenuEntry = {
      id: 'HKCU\\Software\\Classes\\Directory\\Background\\shell\\powershell',
      kind: 'verb',
      name: 'powershell',
      command: 'powershell.exe',
      locations: ['Directory\\Background'],
      state: 'shown',
      system: true,
      group: 'Windows 系统'
    }

    // 3. 知名扩展: 映射已知 Handler (EPP)
    const eppEntry: WindowsContextMenuEntry = {
      id: 'SHELLEX\\{09A47860-11B0-4DA5-AFA5-26D86198A780}',
      kind: 'shellex',
      name: 'EPP',
      rawName: 'EPP',
      command: 'C:\\ProgramData\\Microsoft\\Windows Defender\\Platform\\shellext.dll',
      clsid: '{09A47860-11B0-4DA5-AFA5-26D86198A780}',
      locations: ['*'],
      state: 'shown',
      system: true,
      group: 'Windows 系统'
    }

    // 4. 未知扩展: 裸 GUID 友好降级（选项 1，杜绝裸露大括号 GUID）
    const unknownClsid = '{12345678-ABCD-EF01-2345-6789ABCDEF01}'
    const unknownEntry: WindowsContextMenuEntry = {
      id: `SHELLEX\\${unknownClsid}`,
      kind: 'shellex',
      name: unknownClsid,
      command: 'C:\\Vendor\\custom_handler.dll',
      clsid: unknownClsid,
      locations: ['*'],
      state: 'shown',
      system: false,
      group: '其他'
    }

    const rows = buildMenuRows([terminalEntry, psEntry, eppEntry, unknownEntry], false)
    expect(rows).toHaveLength(4)

    const terminalRow = rows.find((r) => r.changeId === terminalEntry.id)!
    expect(terminalRow.name).toBe('在终端中打开')
    expect(terminalRow.group).toBe('Windows 终端')

    const psRow = rows.find((r) => r.changeId === psEntry.id)!
    expect(psRow.name).toBe('在此处打开 PowerShell 窗口')

    const eppRow = rows.find((r) => r.changeId === eppEntry.id)!
    expect(eppRow.name).toBe('Microsoft Defender 扫描与防护')
    expect(eppRow.group).toBe('Windows 安全中心')

    const unknownRow = rows.find((r) => r.changeId === unknownEntry.id)!
    expect(unknownRow.name).toBe('未知扩展模块 (来自 custom_handler.dll)')
    expect(unknownRow.name).not.toContain('{12345678')
    expect(unknownRow.rawName).toBe(unknownClsid)

    // 全向搜索验证：中文名、英文名、包名、CLSID 均可命中
    const search = (q: string) => filterMenuRows(rows, { ...defaults, showSystem: true, query: q })
    expect(search('终端')).toHaveLength(1)
    expect(search('openInTerminal')).toHaveLength(1)
    expect(search('powershell')).toHaveLength(1)
    expect(search('PowerShell 窗口')).toHaveLength(1)
    expect(search('Defender')).toHaveLength(1)
    expect(search('EPP')).toHaveLength(1)
    expect(search('custom_handler.dll')).toHaveLength(1)
    expect(search(unknownClsid)).toHaveLength(1)
  })
})
