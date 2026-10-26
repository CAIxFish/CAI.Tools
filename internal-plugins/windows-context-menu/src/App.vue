<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useDialogs } from './dialogs'
import {
  applyDraftResults,
  buildMenuRows,
  draftsToChanges,
  filterMenuRows,
  groupBackupBatches,
  recheckDrafts,
  reconcileDrafts,
  stageDraft,
  type DraftMap,
  type MenuFilters,
  type MenuRow
} from './menuModel'
import {
  CONTEXT_MENU_KIND_LABELS,
  CONTEXT_MENU_LOCATIONS,
  type ContextMenuBackup,
  type ContextMenuEnvironment,
  type ContextMenuState
} from '@shared/windowsContextMenu'

type Page = 'organize' | 'history' | 'settings'
const STATES: ContextMenuState[] = ['shown', 'extended', 'disabled']
const PAGES: Array<{ id: Page; label: string }> = [
  { id: 'organize', label: '菜单整理' },
  { id: 'history', label: '修改记录' },
  { id: 'settings', label: '菜单设置' }
]
const LOCATIONS: Array<{ id: MenuFilters['location']; label: string }> = [
  { id: '', label: '全部' },
  { id: 'files', label: '文件' },
  { id: 'folders', label: '文件夹' },
  { id: 'background', label: '空白处' }
]
const STATE_TEXT: Record<ContextMenuState, string> = {
  shown: '已启用',
  extended: '仅 Shift 时显示',
  disabled: '已隐藏'
}
const RECORD_STATE_TEXT: Record<string, string> = { ...STATE_TEXT, on: '开启', off: '关闭' }
const { dialog, notice, confirm, finish, trapFocus, success, error, clearNotice } = useDialogs()
const supported = ref(window.ztools.internal.getPlatform() === 'win32')
const environment = ref<ContextMenuEnvironment | null>(null)
const rows = ref<MenuRow[]>([])
const backups = ref<ContextMenuBackup[]>([])
const page = ref<Page>('organize')
const busy = ref(false)
const applying = ref(false)
const loaded = ref(false)
const loadError = ref('')
const historyError = ref('')
const warnings = ref<string[]>([])
const needsRestart = ref(false)
const refreshDismissed = ref(false)
const draftMap = ref<DraftMap>({})
const reviewChanges = ref<ReturnType<typeof draftsToChanges>>([])
const details = ref(new Set<string>())
const expandedGroups = ref(new Set<string>())
const selected = ref(new Set<string>())
const batchMode = ref(false)
const filters = reactive<MenuFilters>({
  query: '',
  location: '',
  preciseLocation: '',
  kind: '',
  state: '',
  source: '',
  showSystem: false
})
const advanced = ref(false)

const drafts = computed(() => Object.values(draftMap.value))
const conflicts = computed(() => drafts.value.filter((draft) => draft.conflict))
const filtered = computed(() => filterMenuRows(rows.value, filters))
const visibleIds = computed(() => new Set(filtered.value.map((row) => row.id)))
const hiddenDrafts = computed(
  () => drafts.value.filter((draft) => !visibleIds.value.has(draft.rowId)).length
)
const groups = computed(() => {
  const map = new Map<string, MenuRow[]>()
  for (const row of filtered.value) map.set(row.group, [...(map.get(row.group) || []), row])
  return [...map.entries()]
    .map(([name, items]) => ({ name, items, system: items.every((item) => item.system) }))
    .sort((a, b) => Number(a.system) - Number(b.system) || a.name.localeCompare(b.name, 'zh-CN'))
})
const batches = computed(() => groupBackupBatches(backups.value))
const reviewItems = computed(() =>
  drafts.value.filter((draft) => reviewChanges.value.some((change) => change.id === draft.id))
)
const candidates = computed(() =>
  filtered.value.filter((row) => row.canEdit && !row.system && !draftMap.value[row.id]?.conflict)
)
const selectedRows = computed(() =>
  rows.value.filter((row) => selected.value.has(row.id) && !draftMap.value[row.id]?.conflict)
)
const allSelected = computed(
  () => candidates.value.length > 0 && candidates.value.every((row) => selected.value.has(row.id))
)
const bulkEligible = computed(() => selectedRows.value.filter((row) => row.kind === 'verb'))
const writeLocked = computed(
  () => busy.value || applying.value || !!loadError.value || !!historyError.value
)

/**
 * 把已读状态与草稿目标组合为选择器文字。
 * @param row 菜单行
 * @param state 目标或当前状态
 * @returns 用户可读的状态文字
 */
function stateText(row: MenuRow, state: ContextMenuState): string {
  return draftMap.value[row.id] && state !== row.state
    ? `待应用：${STATE_TEXT[state]}`
    : STATE_TEXT[state]
}

/**
 * 将注册位置转换为可读文本，未知位置保留原始名称。
 * @param locations 扫描得到的影响位置
 * @returns 完整的影响范围，而非当前筛选范围
 */
function locationText(locations: string[]): string {
  return locations
    .map((item) => CONTEXT_MENU_LOCATIONS[item as keyof typeof CONTEXT_MENU_LOCATIONS] || item)
    .join('、')
}

/**
 * 说明注册来源和扩展管理方式。
 * @param row 菜单行
 * @returns 可读的来源文本
 */
function sourceText(row: MenuRow): string {
  if (row.kind !== 'verb') return '当前用户屏蔽 · 整项扩展'
  const scopes = new Set(
    row.aliases.map((item) => (item.hive === 'HKLM' ? '所有用户' : '当前用户'))
  )
  return [...scopes].join('、')
}

/**
 * 将 ISO 时间转换为本地时间供修改记录核对。
 * @param value 记录时间
 * @returns 本地时间；不可解析时返回原文本
 */
function formatTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false })
}

/**
 * 生成历史记录的不可恢复原因，避免将已撤销与已有更新混为一谈。
 * @param record 修改记录
 * @returns 状态说明
 */
function recordStatus(record: ContextMenuBackup): string {
  if (record.restoredAt) return `已于 ${formatTime(record.restoredAt)} 撤销`
  return record.canRestore ? '可撤销' : '已有更新记录，不能覆盖'
}

/**
 * 清空会限制列表的筛选条件，不触及任何草稿。
 * @returns 无返回值
 */
function clearFilters(): void {
  Object.assign(filters, {
    query: '',
    location: '',
    preciseLocation: '',
    kind: '',
    state: '',
    source: ''
  })
  selected.value = new Set()
}

/**
 * 筛选变化时清除批量选择，已生成的草稿始终保留。
 * @returns 无返回值
 */
function clearSelection(): void {
  selected.value = new Set()
}

/**
 * 设置常用位置筛选并清理过期批量选择，草稿保持不变。
 * @param location 已定义的常用位置
 * @returns 无返回值
 */
function selectLocation(location: MenuFilters['location']): void {
  filters.location = location
  clearSelection()
}

/**
 * 主动切换批量模式，并清理不再适用的选择集合。
 * @returns 无返回值
 */
function toggleBatchMode(): void {
  batchMode.value = !batchMode.value
  clearSelection()
}

/**
 * 切换软件分组的展开状态。
 * @param name 软件分组名称
 * @returns 无返回值
 */
function toggleGroup(name: string): void {
  const next = new Set(expandedGroups.value)
  if (next.has(name)) next.delete(name)
  else next.add(name)
  expandedGroups.value = next
}

/**
 * 切换详情展示，不将技术信息长期放在主列表中。
 * @param id 菜单行标识
 * @returns 无返回值
 */
function toggleDetails(id: string): void {
  const next = new Set(details.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  details.value = next
}

/**
 * 从主进程读取真实菜单与历史，并对已有草稿做冲突对账。
 * @returns 读取和对账完成后结束的 Promise
 */
async function refresh(): Promise<void> {
  if (busy.value || applying.value) return
  supported.value = window.ztools.internal.getPlatform() === 'win32'
  if (!supported.value) return
  busy.value = true
  loadError.value = ''
  historyError.value = ''
  try {
    const [menu, history] = await Promise.all([
      window.ztools.internal.listWindowsContextMenus(),
      window.ztools.internal.getWindowsContextMenuBackups()
    ])
    if (history.success) {
      backups.value = history.backups || []
      needsRestart.value = history.needsRestart === true
      historyError.value = history.warnings?.join('\n') || ''
      if (needsRestart.value) refreshDismissed.value = false
    } else historyError.value = history.error || '读取修改记录失败。'
    if (!menu.success) throw new Error(menu.error || '读取右键菜单失败。')
    environment.value = menu.environment || null
    rows.value = buildMenuRows(menu.entries || [], menu.environment?.isAdmin === true)
    warnings.value = menu.warnings || []
    draftMap.value = reconcileDrafts(draftMap.value, rows.value)
    // 最新数据下仅保留仍可选的项目，切换页签不会清空草稿。
    selected.value = new Set(
      [...selected.value].filter((id) => rows.value.some((row) => row.id === id && row.canEdit))
    )
  } catch (cause) {
    // 读取失败保留可读旧列表，但锁定写入，防止基于过期信息操作。
    loadError.value = String(cause)
  } finally {
    loaded.value = true
    busy.value = false
  }
}

/**
 * 调整一项的内存草稿，不改变注册表；失败草稿需重新检查后重试。
 * @param row 被调整的菜单行
 * @param target 目标状态
 * @returns 无返回值
 */
function changeDraft(row: MenuRow, target: ContextMenuState): void {
  if (writeLocked.value) return
  if (draftMap.value[row.id]?.failure) {
    error('该项上次修改未完成，请先点击「重新检查」核对当前状态。')
    return
  }
  draftMap.value = stageDraft(draftMap.value, row, target)
  clearNotice()
}

/**
 * 将原生选择器事件转换为受支持状态，再写入内存草稿。
 * @param row 当前菜单行
 * @param event 原生选择事件
 * @returns 无返回值
 */
function selectDraft(row: MenuRow, event: Event): void {
  changeDraft(row, (event.target as HTMLSelectElement).value as ContextMenuState)
}

/**
 * 勾选或取消勾选一个批量候选项，不立即生成修改。
 * @param id 菜单行标识
 * @returns 无返回值
 */
function toggleSelected(id: string): void {
  const next = new Set(selected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selected.value = next
}

/**
 * 全选当前筛选内可修改的第三方项目，系统组件和只读项永不加入。
 * @returns 无返回值
 */
function toggleSelectAll(): void {
  selected.value = allSelected.value ? new Set() : new Set(candidates.value.map((row) => row.id))
}

/**
 * 将批量选择按目标状态加入统一草稿，混合类型会报告未支持的项目。
 * @param target 批量目标状态
 * @returns 无返回值
 */
function stageSelected(target: ContextMenuState): void {
  if (writeLocked.value) return
  const eligible = target === 'extended' ? bulkEligible.value : selectedRows.value
  const compatible = eligible.filter((row) => row.canEdit && !row.system && row.state !== target)
  if (!compatible.length) {
    error('所选项没有可加入该状态的修改；请查看权限、系统保护或目标状态支持范围。')
    return
  }
  let next = { ...draftMap.value }
  for (const row of compatible) next = stageDraft(next, row, target)
  draftMap.value = next
  const skipped = selectedRows.value.length - compatible.length
  success(
    `已加入 ${compatible.length} 项草稿。${skipped ? `另有 ${skipped} 项不支持或已是目标状态，未加入。` : ''}`
  )
}

/**
 * 打开应用前检查清单，存在冲突时要求显式重新检查。
 * @returns 无返回值
 */
function reviewDrafts(): void {
  if (!drafts.value.length || conflicts.value.length || writeLocked.value) return
  reviewChanges.value = draftsToChanges(draftMap.value)
  void confirm({ title: '检查这次修改', confirmText: '备份并应用' }).then((accepted) => {
    if (!accepted) reviewChanges.value = []
  })
}

/**
 * 关闭确认层并放弃尚未发送的检查快照，不清除正在编辑的草稿。
 * @returns 无返回值
 */
function closeDialog(): void {
  reviewChanges.value = []
  finish(false)
}

/**
 * 用户核对最新状态后更新冲突草稿基线，不自动重放旧修改。
 * @returns 无返回值
 */
function recheck(): void {
  const checked = recheckDrafts(draftMap.value, rows.value)
  draftMap.value = checked.drafts
  success(
    checked.settled
      ? `已重新检查；${checked.settled} 项已是目标状态，无需写入。`
      : '已按最新状态重新检查，请再次核对后应用。'
  )
}

/**
 * 明确确认放弃当前会话草稿，不产生系统写入。
 * @returns 用户选择完成后结束的 Promise
 */
async function discardDrafts(): Promise<void> {
  if (!drafts.value.length) return
  const accepted = await confirm({
    title: '放弃全部待应用调整？',
    message: `将放弃 ${drafts.value.length} 项尚未写入的调整。已经应用的修改记录不会删除。`,
    confirmText: '放弃调整'
  })
  if (accepted) {
    draftMap.value = {}
    selected.value = new Set()
    clearNotice()
  }
}

/**
 * 应用已检查的快照，成功后仅清除明确成功项并重新读取真实状态。
 * @returns 应用、结果整理和刷新完成后结束的 Promise
 */
async function applyReview(): Promise<void> {
  if (applying.value || !reviewChanges.value.length || conflicts.value.length) return
  // Vue 响应式对象不能通过 Electron 的结构化克隆；请求只投影普通字段。
  const changes = reviewChanges.value.map((change) => ({
    id: change.id,
    state: change.state,
    label: change.label,
    expectedState: change.expectedState
  }))
  const snapshot = { ...draftMap.value }
  applying.value = true
  reviewChanges.value = []
  finish(true)
  try {
    const result = await window.ztools.internal.applyWindowsContextMenuStates(changes)
    if (result.results?.length) {
      draftMap.value = applyDraftResults(snapshot, result.results)
      const failed = result.results.filter((item) => !item.success)
      const succeeded = result.results.length - failed.length
      const failures = failed
        .map(
          (item) =>
            `${snapshot[Object.keys(snapshot).find((key) => snapshot[key].id === item.id) || '']?.label || item.id}：${item.error}`
        )
        .join('\n')
      if (failed.length) error(`已写入 ${succeeded} 项，失败 ${failed.length} 项。\n${failures}`)
      else
        success(
          `已备份、写入并回读 ${succeeded} 项，可在「修改记录」中撤销。请重新打开实际菜单检查效果。`
        )
    } else {
      // 没有逐项结果时不能推定任何草稿成功。
      const reason = result.error || '后端未返回逐项结果，不能确认修改状态，请重新检查。'
      for (const [id, draft] of Object.entries(snapshot)) {
        draftMap.value[id] = { ...draft, failure: reason }
      }
      error(reason)
    }
  } catch (cause) {
    for (const [id, draft] of Object.entries(snapshot)) {
      draftMap.value[id] = { ...draft, failure: String(cause) }
    }
    error(String(cause))
  } finally {
    applying.value = false
    selected.value = new Set()
    await refresh()
  }
}

/**
 * 通过原有受保护的还原接口撤销单项或一个批次中仍可撤销的记录。
 * @param items 要撤销的已校验记录
 * @returns 撤销和刷新完成后结束的 Promise
 */
async function restore(items: ContextMenuBackup[]): Promise<void> {
  const restorable = items.filter((item) => item.canRestore)
  if (!restorable.length || busy.value || historyError.value) return
  const skipped = items.length - restorable.length
  const accepted = await confirm({
    title: restorable.length === 1 ? '撤销这项修改' : '撤销本次可恢复修改',
    message: `将恢复 ${restorable.length} 项到修改前状态。${skipped ? `另有 ${skipped} 项已撤销或已有更新记录，不会处理。` : ''}\n仅恢复本工具写入的值；外部修改或项目删除会停止该项，不覆盖现状。`,
    confirmText: '确认还原'
  })
  if (!accepted) return
  busy.value = true
  try {
    const result = await window.ztools.internal.restoreWindowsContextMenus(
      restorable.map((item) => item.backupId)
    )
    const results = result.results || []
    if (!results.length && !result.success) throw new Error(result.error || '撤销失败。')
    const failed = results.filter((item) => !item.success)
    if (failed.length) {
      error(
        `已撤销 ${results.length - failed.length} 项，失败 ${failed.length} 项：\n${failed.map((item) => item.error).join('\n')}`
      )
    } else success(`已撤销 ${results.length} 项并通过回读校验。请重新打开实际菜单检查效果。`)
  } catch (cause) {
    error(String(cause))
  } finally {
    busy.value = false
    await refresh()
  }
}

/**
 * 用户主动确认后重启资源管理器；成功状态仍来自下一次历史读取。
 * @returns 重启及状态刷新完成后结束的 Promise
 */
async function restartExplorer(): Promise<void> {
  if (busy.value || !supported.value) return
  const accepted = await confirm({
    title: '重启资源管理器',
    message:
      '已打开的文件夹窗口会关闭，任务栏和桌面会短暂消失后恢复，正在进行的文件复制等操作可能被中断。',
    confirmText: '立即重启'
  })
  if (!accepted) return
  busy.value = true
  try {
    const result = await window.ztools.internal.restartWindowsExplorer()
    if (!result.success) throw new Error(result.error || '重启失败。')
    success('资源管理器已重启，请重新打开实际右键菜单检查效果。')
  } catch (cause) {
    error(String(cause))
  } finally {
    busy.value = false
    await refresh()
  }
}

/**
 * 切页时保留草稿，并关闭不属于新页面的检查层。
 * @param target 目标页签
 * @returns 无返回值
 */
function switchPage(target: Page): void {
  page.value = target
  reviewChanges.value = []
}

/**
 * 优先处理模态框 Escape；普通退出有草稿时先明确确认放弃。
 * @param event 键盘事件
 * @returns 无返回值
 */
function handleKeys(event: KeyboardEvent): void {
  if (event.key !== 'Escape') {
    trapFocus(event)
    return
  }
  if (dialog.visible) {
    event.preventDefault()
    event.stopImmediatePropagation()
    closeDialog()
  } else if (drafts.value.length) {
    // 宿主可能在捕获阶段处理 Escape；这里只能保护页面实际接收到的事件。
    event.preventDefault()
    event.stopImmediatePropagation()
    void discardDrafts()
  }
}

onMounted(refresh)
window.ztools.onPluginEnter(() => {
  window.ztools.setExpendHeight(620)
  void refresh()
})
window.addEventListener('focus', refresh)
window.addEventListener('keydown', handleKeys, true)
onBeforeUnmount(() => {
  window.removeEventListener('focus', refresh)
  window.removeEventListener('keydown', handleKeys, true)
  finish(false)
})
</script>

<template>
  <div class="context-menu-page">
    <header class="app-header">
      <div>
        <h2>右键菜单管理</h2>
        <p>按软件整理不常用的菜单，每次修改都有记录。</p>
      </div>
      <button
        class="quiet"
        aria-label="重新读取菜单"
        :disabled="busy || applying || !supported"
        @click="refresh"
      >
        {{ busy ? '正在读取…' : '刷新' }}
      </button>
    </header>
    <nav class="tabs" aria-label="右键菜单管理页面">
      <button
        v-for="item in PAGES"
        :key="item.id"
        :aria-current="page === item.id ? 'page' : undefined"
        @click="switchPage(item.id)"
      >
        {{ item.label
        }}<span v-if="item.id === 'history' && backups.length">（{{ backups.length }}）</span>
      </button>
    </nav>

    <div v-if="notice.message" class="feedback" :class="notice.type" role="status">
      <span>{{ notice.message }}</span>
      <button class="quiet" aria-label="关闭结果提示" @click="clearNotice">知道了</button>
    </div>
    <p v-if="!supported" class="empty">此工具仅支持 Windows，请在 Windows 电脑上使用。</p>
    <template v-else>
      <p v-if="loadError" class="feedback error" role="alert">
        {{ loadError }}。旧列表仅供查看，请重新读取后再修改。
      </p>
      <p v-if="historyError" class="feedback error" role="alert">{{ historyError }}</p>
      <div v-if="needsRestart && !refreshDismissed" class="restart-banner">
        <div>
          <strong>有修改待重启资源管理器</strong>
          <p>记录来自本机修改历史；重开插件后仍会保留。实际菜单效果请重新打开右键确认。</p>
        </div>
        <div class="inline-actions">
          <button :disabled="busy" @click="restartExplorer">重启资源管理器</button
          ><button class="quiet" @click="refreshDismissed = true">稍后处理</button>
        </div>
      </div>

      <main v-if="page === 'organize'" class="content">
        <div class="search-box">
          <input
            v-model="filters.query"
            aria-label="搜索菜单"
            type="search"
            placeholder="搜索菜单名称、软件、命令或路径"
            @input="clearSelection"
          />
        </div>
        <div class="location-filter" aria-label="常用菜单位置">
          <button
            v-for="item in LOCATIONS"
            :key="item.id"
            :aria-pressed="filters.location === item.id"
            @click="selectLocation(item.id)"
          >
            {{ item.label }}
          </button>
          <span>位置用于查找，不改变实际影响范围</span>
        </div>
        <div class="filter-summary">
          <label class="check-label"
            ><input
              v-model="filters.showSystem"
              type="checkbox"
              @change="clearSelection"
            />查看系统组件（始终只读）</label
          >
          <button class="quiet" :aria-expanded="advanced" @click="advanced = !advanced">
            更多筛选
          </button>
        </div>
        <div v-if="advanced" class="advanced-filters">
          <select v-model="filters.kind" aria-label="菜单类型" @change="clearSelection">
            <option value="">全部类型</option>
            <option v-for="(label, key) in CONTEXT_MENU_KIND_LABELS" :key="key" :value="key">
              {{ label }}
            </option>
          </select>
          <select v-model="filters.state" aria-label="菜单状态" @change="clearSelection">
            <option value="">全部状态</option>
            <option v-for="state in STATES" :key="state" :value="state">
              {{ STATE_TEXT[state] }}
            </option>
          </select>
          <select v-model="filters.source" aria-label="菜单来源" @change="clearSelection">
            <option value="">默认来源</option>
            <option value="third">第三方与待确认来源</option>
            <option value="system">Windows 系统组件</option>
            <option value="unknown">来源待确认</option>
          </select>
          <select v-model="filters.preciseLocation" aria-label="精确位置" @change="clearSelection">
            <option value="">全部精确位置</option>
            <option v-for="(label, key) in CONTEXT_MENU_LOCATIONS" :key="key" :value="key">
              {{ label }}
            </option>
          </select>
        </div>
        <p v-for="warning in warnings" :key="warning" class="warning">{{ warning }}</p>
        <div class="list-toolbar">
          <span>当前 {{ filtered.length }} 项 · 共 {{ rows.length }} 项</span
          ><button class="quiet" :disabled="writeLocked" @click="toggleBatchMode">
            {{ batchMode ? '收起批量' : '批量整理' }}
          </button>
        </div>
        <p v-if="busy && !loaded" class="empty">正在读取右键菜单，新式菜单扫描可能需要数秒…</p>
        <div v-else-if="loaded && !filtered.length" class="empty">
          <p>{{ rows.length ? '当前筛选没有匹配的菜单项。' : '未扫描到支持管理的菜单项。' }}</p>
          <button v-if="rows.length" @click="clearFilters">清除筛选</button>
        </div>
        <section v-for="group in groups" :key="group.name" class="menu-group">
          <button
            class="group-heading"
            :aria-expanded="!expandedGroups.has(group.name)"
            @click="toggleGroup(group.name)"
          >
            <span>{{ group.name }}</span
            ><small
              >{{ group.items.length }} 项{{ group.name === '其他' ? ' · 来源待确认' : '' }}</small
            >
          </button>
          <div v-show="!expandedGroups.has(group.name)">
            <article v-for="row in group.items" :key="row.id" class="entry" :data-entry-id="row.id">
              <input
                v-if="batchMode"
                class="entry-check"
                type="checkbox"
                :aria-label="`选择 ${row.name}`"
                :checked="selected.has(row.id)"
                :disabled="writeLocked || !row.canEdit || row.system"
                @change="toggleSelected(row.id)"
              />
              <div class="entry-info">
                <div class="entry-title">
                  <strong>{{ row.name }}</strong
                  ><span>{{
                    row.kinds.map((item) => CONTEXT_MENU_KIND_LABELS[item]).join(' / ')
                  }}</span>
                </div>
                <p class="entry-meta">{{ locationText(row.locations) }} · {{ sourceText(row) }}</p>
                <p v-if="row.requiresRestart" class="entry-hint">
                  修改整个扩展，同时影响以上 {{ row.locations.length }} 处，需刷新资源管理器。
                </p>
                <p v-if="row.readOnlyReason" class="entry-hint">{{ row.readOnlyReason }}</p>
                <p
                  v-if="draftMap[row.id]"
                  class="draft-note"
                  :class="{ error: draftMap[row.id].conflict || draftMap[row.id].failure }"
                >
                  <template v-if="draftMap[row.id].conflict">{{
                    draftMap[row.id].conflict
                  }}</template>
                  <template v-else-if="draftMap[row.id].failure">{{
                    draftMap[row.id].failure
                  }}</template>
                  <template v-else
                    >待应用：{{ STATE_TEXT[row.state] }} →
                    {{ STATE_TEXT[draftMap[row.id].targetState] }}</template
                  >
                </p>
              </div>
              <div class="entry-actions">
                <select
                  :aria-label="`${row.name} 的状态`"
                  :value="draftMap[row.id]?.targetState || row.state"
                  :disabled="
                    writeLocked ||
                    !row.canEdit ||
                    !!draftMap[row.id]?.conflict ||
                    !!draftMap[row.id]?.failure
                  "
                  @change="selectDraft(row, $event)"
                >
                  <option
                    v-for="state in STATES.filter(
                      (item) => item !== 'extended' || row.kind === 'verb'
                    )"
                    :key="state"
                    :value="state"
                  >
                    {{ stateText(row, state) }}
                  </option>
                </select>
                <button
                  class="quiet"
                  :aria-label="`${row.name} 的详情`"
                  :aria-expanded="details.has(row.id)"
                  @click="toggleDetails(row.id)"
                >
                  详情
                </button>
              </div>
              <div v-if="details.has(row.id)" class="entry-details">
                <p>
                  <strong>管理方式：</strong
                  >{{
                    row.kind === 'verb'
                      ? '修改该注册单元的菜单标记'
                      : '按 CLSID 修改当前用户屏蔽列表；同一扩展不能逐个子菜单独立控制'
                  }}
                </p>
                <p>
                  <strong>当前注册状态：</strong
                  >{{
                    STATE_TEXT[row.state]
                  }}。已启用不代表实际菜单一定出现，仍受软件、系统策略与选中对象影响。
                </p>
                <p><strong>实际影响位置：</strong>{{ locationText(row.locations) }}</p>
                <p v-if="row.readOnlyReason"><strong>只读原因：</strong>{{ row.readOnlyReason }}</p>
                <p v-if="row.rawName && row.rawName !== row.name">
                  <strong>原始标识名称：</strong><code>{{ row.rawName }}</code>
                </p>
                <p v-if="row.name.startsWith('未命名') || row.name.startsWith('未知')">
                  <strong>说明：</strong>第三方扩展模块，菜单项在用户右键点击时由动态链接库生成。
                </p>
                <template v-for="alias in row.aliases" :key="alias.id"
                  ><p>
                    <strong>{{ alias.kind === 'packaged' ? '包名' : '命令 / DLL' }}：</strong
                    ><code>{{ alias.command || '无直接命令，可能为子菜单或委托执行项' }}</code>
                  </p>
                  <p>
                    <strong>注册标识：</strong><code>{{ alias.id }}</code>
                  </p></template
                >
              </div>
            </article>
          </div>
        </section>
        <div v-if="batchMode" class="batch-toolbar">
          <p>已选 {{ selectedRows.length }} 项；全选不含系统组件、只读项和冲突草稿。</p>
          <div class="inline-actions">
            <button :disabled="!candidates.length" @click="toggleSelectAll">
              {{ allSelected ? '取消全选' : '全选当前可修改项' }}</button
            ><button
              :disabled="writeLocked || !selectedRows.length"
              @click="stageSelected('shown')"
            >
              加入显示清单</button
            ><button
              :disabled="writeLocked || !bulkEligible.length"
              @click="stageSelected('extended')"
            >
              仅 Shift 可用于 {{ bulkEligible.length }}/{{ selectedRows.length }} 项</button
            ><button
              :disabled="writeLocked || !selectedRows.length"
              @click="stageSelected('disabled')"
            >
              加入隐藏清单
            </button>
          </div>
        </div>
      </main>

      <main v-else-if="page === 'history'" class="content">
        <div class="section-heading">
          <div>
            <h3>修改记录</h3>
            <p>一次应用为一个批次；撤销只恢复本工具写入的值，不覆盖外部变化。</p>
          </div>
        </div>
        <p v-if="!backups.length && !historyError" class="empty">
          暂无修改记录。旧版 .reg 备份仍保留在原位置。
        </p>
        <section
          v-for="batch in batches"
          :key="batch.id"
          class="history-batch"
          :data-batch-id="batch.id"
        >
          <div class="batch-heading">
            <div>
              <strong>{{ formatTime(batch.createdAt) }} · {{ batch.records.length }} 项</strong>
              <p v-if="!batch.records[0].batchId">旧版记录，单独作为一个批次。</p>
              <p v-else-if="!batch.restorable.length">本批次已无可恢复修改。</p>
              <p v-else-if="batch.restorable.length !== batch.records.length">
                部分项目已撤销或已有更新记录，将被跳过。
              </p>
            </div>
            <button
              :disabled="busy || !!historyError || !batch.restorable.length"
              @click="restore(batch.records)"
            >
              撤销本次可恢复修改
            </button>
          </div>
          <article v-for="record in batch.records" :key="record.backupId" class="history-entry">
            <div>
              <strong>{{ record.label }}</strong>
              <p>
                {{ RECORD_STATE_TEXT[record.fromState] || record.fromState }} →
                {{ RECORD_STATE_TEXT[record.toState] || record.toState }} ·
                {{ recordStatus(record) }}
              </p>
              <code>{{ record.entryId }}</code>
              <p class="backup-path">备份：{{ record.backupPath }}</p>
            </div>
            <button
              class="quiet"
              :disabled="busy || !!historyError || !record.canRestore"
              :aria-label="`撤销 ${record.label}`"
              @click="restore([record])"
            >
              撤销
            </button>
          </article>
        </section>
      </main>

      <main v-else class="content settings-page">
        <section>
          <h3>当前权限与读取范围</h3>
          <p>软件归属根据注册信息推断；「来源待确认」不代表不安全，分组也不构成安全认证。</p>
          <p>
            {{
              environment?.isAdmin
                ? '当前以管理员身份运行。'
                : '当前未以管理员身份运行；所有用户项目及系统级屏蔽项保持只读。'
            }}
          </p>
          <p>支持常用文件、文件夹和空白位置。不包含特定文件类型专属命令及 32 位独立注册表视图。</p>
        </section>
        <section>
          <h3>Windows 原生菜单设置</h3>
          <p>当前版本没有已验证的原生菜单设置入口，不提供猜测的系统链接。</p>
        </section>
        <section>
          <h3>经典菜单兼容设置 <span class="tag">未验证</span></h3>
          <p>
            当前注册表开关：{{
              environment?.win11
                ? environment.classicMenu
                  ? '已开启'
                  : '已关闭'
                : '当前系统未报告 Windows 11'
            }}。
          </p>
          <p>
            本机适用性尚未验证，暂不开放切换。注册表状态不等于实际菜单效果；已有经典菜单修改仍可在「修改记录」中撤销。
          </p>
        </section>
        <section>
          <h3>资源管理器维护</h3>
          <p v-if="needsRestart">有待刷新的扩展或经典菜单修改，可在方便时重启资源管理器。</p>
          <p v-else>当前没有待刷新的扩展或经典菜单修改。</p>
          <button v-if="needsRestart" :disabled="busy" @click="restartExplorer">
            重启资源管理器
          </button>
          <p>只在你明确确认后执行；不会自动结束资源管理器进程。</p>
        </section>
      </main>

      <footer v-if="page === 'organize'" class="draft-bar">
        <div data-testid="draft-count">
          <strong v-if="drafts.length">待应用 {{ drafts.length }} 项</strong
          ><span v-else>调整状态后，统一检查并应用</span
          ><small v-if="hiddenDrafts">{{ hiddenDrafts }} 项在当前筛选外，草稿仍保留</small>
        </div>
        <div class="inline-actions">
          <button
            v-if="drafts.some((item) => item.conflict || item.failure)"
            :disabled="writeLocked"
            @click="recheck"
          >
            重新检查</button
          ><button v-if="drafts.length" class="quiet" :disabled="applying" @click="discardDrafts">
            放弃调整</button
          ><button
            class="primary"
            :disabled="
              !drafts.length ||
              !!conflicts.length ||
              drafts.some((item) => item.failure) ||
              writeLocked
            "
            @click="reviewDrafts"
          >
            检查并应用
          </button>
        </div>
      </footer>
    </template>
  </div>

  <div v-if="dialog.visible" class="modal-overlay" @click.self="closeDialog">
    <section class="modal" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
      <h3 id="confirm-title">{{ dialog.title }}</h3>
      <div v-if="reviewItems.length" class="review-content">
        <p>修改前逐项备份，写入后回读。每项独立完成，不承诺整批原子事务。</p>
        <ul>
          <li v-for="draft in reviewItems" :key="draft.rowId">
            <strong>{{ draft.label }}</strong>
            <p>{{ STATE_TEXT[draft.expectedState] }} → {{ STATE_TEXT[draft.targetState] }}</p>
            <p>
              影响：{{ locationText(draft.locations)
              }}{{ draft.kind !== 'verb' ? '；整个扩展一起修改' : '' }}
            </p>
            <small
              >{{
                draft.requiresRestart
                  ? '需重启资源管理器后检查实际效果。'
                  : '重新打开实际菜单检查效果。'
              }}
              权限：{{
                draft.id.startsWith('HKLM') ||
                rows
                  .find((row) => row.id === draft.rowId)
                  ?.aliases.some((entry) => entry.blockedBy?.includes('HKLM'))
                  ? '需要管理员'
                  : '当前用户'
              }}；后端将重新检查权限。</small
            >
          </li>
        </ul>
      </div>
      <p v-else class="dialog-message">{{ dialog.message }}</p>
      <footer>
        <button data-dialog-cancel :disabled="applying" @click="closeDialog">
          {{ reviewItems.length ? '继续调整' : '取消' }}</button
        ><button
          v-if="reviewItems.length"
          class="primary"
          :disabled="applying"
          @click="applyReview"
        >
          备份并应用 {{ reviewChanges.length }} 项</button
        ><button v-else class="primary" @click="finish(true)">{{ dialog.confirmText }}</button>
      </footer>
    </section>
  </div>
</template>
