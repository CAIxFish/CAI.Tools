import {
  resolveFriendlyName,
  supportsState,
  type ContextMenuBackup,
  type ContextMenuChange,
  type ContextMenuItemResult,
  type ContextMenuState,
  type WindowsContextMenuEntry
} from '@shared/windowsContextMenu'

export interface MenuFilters {
  query: string
  location: '' | 'files' | 'folders' | 'background'
  preciseLocation: string
  kind: string
  state: string
  source: string
  showSystem: boolean
}

export interface MenuRow {
  id: string
  changeId: string
  name: string
  rawName?: string
  kind: WindowsContextMenuEntry['kind']
  kinds: WindowsContextMenuEntry['kind'][]
  group: string
  state: ContextMenuState
  locations: string[]
  aliases: WindowsContextMenuEntry[]
  clsid?: string
  system: boolean
  readOnlyReason: string
  canEdit: boolean
  requiresRestart: boolean
}

export interface MenuDraft {
  rowId: string
  id: string
  label: string
  kind: WindowsContextMenuEntry['kind']
  expectedState: ContextMenuState
  targetState: ContextMenuState
  locations: string[]
  requiresRestart: boolean
  conflict?: string
  failure?: string
}

export interface BackupBatch {
  id: string
  createdAt: string
  records: ContextMenuBackup[]
  restorable: ContextMenuBackup[]
}

export type DraftMap = Record<string, MenuDraft>

/**
 * 判断菜单项是否匹配常用位置；位置仅用于筛选，不改变修改范围。
 * @param entry 扫描得到的菜单项
 * @param filter 常用位置筛选
 * @returns 是否应在该位置筛选中展示
 */
export function matchesLocation(
  entry: Pick<WindowsContextMenuEntry, 'locations'>,
  filter: MenuFilters['location']
): boolean {
  if (!filter) return true
  const locations = new Set(entry.locations)
  if (filter === 'files') return locations.has('*') || locations.has('AllFilesystemObjects')
  if (filter === 'folders') {
    return ['Folder', 'Directory', 'AllFilesystemObjects'].some((item) => locations.has(item))
  }
  return locations.has('Directory\\Background') || locations.has('DesktopBackground')
}

/**
 * 按权限和系统保护规则判断一个原始菜单项是否只读。
 * @param entry 原始菜单项
 * @param isAdmin 当前应用是否以管理员运行
 * @returns 只读原因；可修改时为空字符串
 */
export function entryReadOnlyReason(entry: WindowsContextMenuEntry, isAdmin: boolean): string {
  if (entry.system) return 'Windows 系统组件默认保护，仅可查看。'
  if (!isAdmin && entry.kind === 'verb' && entry.hive === 'HKLM') {
    return '所有用户菜单需要以管理员身份运行 CAI.Tools。'
  }
  if (!isAdmin && entry.blockedBy?.includes('HKLM')) {
    return '该扩展已被系统级屏蔽，恢复需要管理员权限。'
  }
  return ''
}

/**
 * 合并共享 CLSID 的扩展草稿，避免同一物理项被重复修改或撤销。
 * @param entries 扫描得到的菜单项
 * @param isAdmin 当前是否管理员
 * @returns 可直接用于界面和草稿的菜单行
 */
export function buildMenuRows(entries: WindowsContextMenuEntry[], isAdmin: boolean): MenuRow[] {
  const groups = new Map<string, WindowsContextMenuEntry[]>()
  for (const entry of entries) {
    const key = entry.clsid ? `CLSID\\${entry.clsid.toUpperCase()}` : entry.id
    groups.set(key, [...(groups.get(key) || []), entry])
  }
  return [...groups.entries()].map(([id, aliases]) => {
    // 优先保留 Shell 扩展标识；它和新式入口在后端使用同一屏蔽值。
    const entry = aliases.find((item) => item.kind === 'shellex') || aliases[0]
    const states = new Set(aliases.map((item) => item.state))
    const kinds = [...new Set(aliases.map((item) => item.kind))]
    const reasons = [...new Set(aliases.map((item) => entryReadOnlyReason(item, isAdmin)))].filter(
      Boolean
    )
    if (states.size > 1) reasons.push('同一扩展的不同入口状态不一致，请重新读取并检查。')
    const readOnlyReason = reasons.join(' ')
    // 规格化友好名称与分组；保留原始标识供搜索与追溯
    const resolved = resolveFriendlyName(entry)
    const rawName = entry.rawName || resolved.rawName
    const group = resolved.group || entry.group || '其他'
    return {
      id,
      changeId: entry.id,
      name: resolved.name,
      rawName,
      kind: entry.kind,
      kinds,
      group,
      state: entry.state,
      locations: [...new Set(aliases.flatMap((item) => item.locations))],
      aliases,
      clsid: entry.clsid?.toUpperCase(),
      system: aliases.some((item) => item.system),
      readOnlyReason,
      canEdit: !readOnlyReason,
      requiresRestart: entry.kind !== 'verb'
    }
  })
}

/**
 * 按搜索、位置和高级条件筛选菜单行，系统组件默认隐藏。
 * @param rows 已聚合的菜单行
 * @param filters 当前筛选条件
 * @returns 符合条件的菜单行
 */
export function filterMenuRows(rows: MenuRow[], filters: MenuFilters): MenuRow[] {
  const query = filters.query.trim().toLocaleLowerCase()
  return rows.filter((row) => {
    const unknown = row.group === '其他'
    const sourceMatches = filters.source
      ? filters.source === 'system'
        ? row.system
        : filters.source === 'unknown'
          ? unknown
          : !row.system
      : filters.showSystem || !row.system
    // 全向搜索：支持友好中文名称、原始标识代码、所属软件分组、注册标识及 CLSID
    const searchable = [
      row.name,
      row.rawName || '',
      row.group,
      row.id,
      row.clsid || '',
      ...row.aliases.flatMap((entry) => [
        entry.name,
        entry.rawName || '',
        entry.group,
        entry.command,
        entry.id,
        entry.clsid || ''
      ])
    ]
      .join(' ')
      .toLocaleLowerCase()
    return (
      sourceMatches &&
      matchesLocation(row, filters.location) &&
      (!filters.preciseLocation || row.locations.includes(filters.preciseLocation)) &&
      (!filters.kind || row.kinds.includes(filters.kind as WindowsContextMenuEntry['kind'])) &&
      (!filters.state || row.state === filters.state) &&
      (!query || searchable.includes(query))
    )
  })
}

/**
 * 只调整内存草稿；改回原状态时移除草稿，不产生系统写入。
 * @param drafts 当前草稿表
 * @param row 被调整的菜单行
 * @param targetState 目标状态
 * @returns 新的草稿表
 */
export function stageDraft(
  drafts: DraftMap,
  row: MenuRow,
  targetState: ContextMenuState
): DraftMap {
  if (!row.canEdit || !supportsState(row.kind, targetState) || drafts[row.id]?.conflict) {
    return drafts
  }
  const next = { ...drafts }
  if (targetState === row.state) delete next[row.id]
  else {
    next[row.id] = {
      rowId: row.id,
      id: row.changeId,
      label: row.name,
      kind: row.kind,
      expectedState: row.state,
      targetState,
      locations: [...row.locations],
      requiresRestart: row.requiresRestart
    }
  }
  return next
}

/**
 * 将新读取的系统状态与草稿对照，外部变化只标记冲突而不自动换基。
 * @param drafts 调整前的草稿
 * @param rows 最新读取的菜单行
 * @returns 带逐项冲突原因的新草稿表
 */
export function reconcileDrafts(drafts: DraftMap, rows: MenuRow[]): DraftMap {
  const byId = new Map(rows.map((row) => [row.id, row]))
  return Object.fromEntries(
    Object.entries(drafts).map(([id, draft]) => {
      const row = byId.get(id)
      let conflict = draft.conflict
      if (!row) conflict = '菜单项已不存在，请重新检查后再决定是否保留。'
      else if (row.state !== draft.expectedState) {
        conflict = `原状态已从「${draft.expectedState}」变为「${row.state}」，需重新检查。`
      } else if (!row.canEdit) conflict = row.readOnlyReason || '当前项目不可修改。'
      return [id, { ...draft, conflict }]
    })
  )
}

/**
 * 用户明确重新检查后，以最新状态更新冲突草稿的基线；已经达到目标的草稿移除。
 * @param drafts 当前草稿表
 * @param rows 最新菜单行
 * @returns 重新检查后的草稿表及被移除的数量
 */
export function recheckDrafts(
  drafts: DraftMap,
  rows: MenuRow[]
): { drafts: DraftMap; settled: number } {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const next: DraftMap = {}
  let settled = 0
  for (const [id, draft] of Object.entries(drafts)) {
    const row = byId.get(id)
    if (!row || !row.canEdit) {
      next[id] = draft
      continue
    }
    if (row.state === draft.targetState) {
      settled += 1
      continue
    }
    next[id] = { ...draft, expectedState: row.state, conflict: undefined, failure: undefined }
  }
  return { drafts: next, settled }
}

/**
 * 将无冲突草稿转换为后端请求，始终携带用于覆盖保护的预期原状态。
 * @param drafts 已检查的草稿表
 * @returns 可发送给受鉴权 IPC 的修改列表
 */
export function draftsToChanges(drafts: DraftMap): ContextMenuChange[] {
  return Object.values(drafts)
    .filter((draft) => !draft.conflict)
    .map((draft) => ({
      id: draft.id,
      state: draft.targetState,
      label: draft.label,
      expectedState: draft.expectedState
    }))
}

/**
 * 仅清除后端明确成功的草稿，失败项保留原因供用户检查。
 * @param drafts 发起请求时的草稿快照
 * @param results 后端逐项结果
 * @returns 应用后的草稿表
 */
export function applyDraftResults(drafts: DraftMap, results: ContextMenuItemResult[]): DraftMap {
  const byId = new Map(Object.values(drafts).map((draft) => [draft.id, draft]))
  const next = { ...drafts }
  for (const result of results) {
    const draft = byId.get(result.id)
    if (!draft) continue
    if (result.success) delete next[draft.rowId]
    else next[draft.rowId] = { ...draft, failure: result.error || '该项修改失败。' }
  }
  return next
}

/**
 * 按应用批次组织记录，旧版本无批次号时保持单条独立分组。
 * @param records 已校验的历史记录
 * @returns 按最近修改排序的批次列表
 */
export function groupBackupBatches(records: ContextMenuBackup[]): BackupBatch[] {
  const batches = new Map<string, ContextMenuBackup[]>()
  for (const record of records) {
    const id = record.batchId || record.backupId
    batches.set(id, [...(batches.get(id) || []), record])
  }
  return [...batches.entries()]
    .map(([id, items]) => ({
      id,
      createdAt:
        items
          .map((item) => item.createdAt)
          .sort()
          .at(-1) || '',
      records: items,
      restorable: items.filter((item) => item.canRestore)
    }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}
