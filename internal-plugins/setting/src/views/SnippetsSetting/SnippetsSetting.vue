<template>
  <div class="snippets-page" data-testid="snippets-page">
    <!-- 顶部标题与全局操作栏 -->
    <div class="snippets-header">
      <div class="snippets-title-block">
        <h2 class="snippets-title">快捷短语与提示词</h2>
        <p class="snippets-subtitle">
          内置 aihot.news 提示词、Docker 与 SQL Server 常用命令，主搜索框直搜即用
        </p>
      </div>
      <div class="snippets-header-actions">
        <button
          type="button"
          class="btn btn-sm"
          :disabled="syncingAihot"
          title="从 https://aihot.news/prompts 同步最新提示词"
          @click="handleSyncAihot"
        >
          {{ syncingAihot ? '同步中...' : '同步 aihot' }}
        </button>
        <button type="button" class="btn btn-sm" @click="handleImportPack">导入</button>
        <button type="button" class="btn btn-sm" @click="handleExportPack">导出</button>
        <button
          type="button"
          class="btn btn-sm btn-solid"
          data-testid="snippet-create-btn"
          @click="startCreate"
        >
          + 新建
        </button>
      </div>
    </div>

    <!-- 分类筛选、搜索框与全局自动展开控制 -->
    <div class="snippets-toolbar">
      <div class="category-tabs" role="tablist">
        <button
          v-for="tab in categoryTabs"
          :key="tab.value"
          type="button"
          class="category-tab"
          :class="{ active: activeCategory === tab.value }"
          :data-testid="`snippet-tab-${tab.value}`"
          @click="activeCategory = tab.value"
        >
          <span>{{ tab.label }}</span>
          <span class="tab-count">{{ tab.count }}</span>
        </button>
      </div>

      <div class="toolbar-bottom-row">
        <input
          v-model="searchText"
          type="text"
          class="input snippet-search-input"
          data-testid="snippet-search-input"
          placeholder="搜索标题、触发词（如 ;dk-logs / ;sql-lock）、标签或正文..."
        />

        <div class="expand-controls">
          <div class="expand-switch-label" title="在任意外部应用中输入触发词自动展开无填空短语">
            <label class="toggle">
              <input
                type="checkbox"
                :checked="settings.globalExpandEnabled"
                @change="handleToggleGlobalExpand"
              />
              <span class="toggle-slider"></span>
            </label>
            <span>全局展开</span>
          </div>
          <label
            v-if="settings.globalExpandEnabled"
            class="delimiter-label"
            title="开启后输入触发词并按空格或回车才展开，防止误触"
          >
            <input
              type="checkbox"
              :checked="settings.requireDelimiter"
              @change="handleToggleRequireDelimiter"
            />
            <span>空格确认</span>
          </label>
          <button
            type="button"
            class="link-action-btn"
            title="补回被删除的内置提示词或命令包"
            @click="handleRestoreBuiltins"
          >
            补回内置
          </button>
        </div>
      </div>
    </div>

    <!-- 主工作区：左侧短语列表 + 右侧填写使用/编辑详情 -->
    <div class="snippets-workspace">
      <!-- 左侧列表 -->
      <div class="snippet-list-pane">
        <div v-if="loading" class="empty-hint">正在加载短语库...</div>
        <div v-else-if="filteredItems.length === 0" class="empty-hint">
          当前筛选下没有匹配的短语，可调整关键词或点击「+ 新建」。
        </div>
        <div
          v-for="item in filteredItems"
          :key="item.id"
          class="snippet-card"
          :class="{ active: !isEditing && selectedId === item.id }"
          :data-snippet-id="item.id"
          data-testid="snippet-list-item"
          @click="selectSnippet(item.id)"
        >
          <div class="snippet-card-top">
            <span class="category-badge" :class="`cat-${item.category}`">
              {{ getCategoryLabel(item.category) }}
            </span>
            <span class="snippet-card-title">{{ item.title }}</span>
          </div>
          <div class="snippet-card-meta">
            <code v-if="item.keyword" class="keyword-chip">{{ item.keyword }}</code>
            <span v-if="countVariables(item.content) > 0" class="var-chip">
              {{ countVariables(item.content) }} 处填空
            </span>
            <span v-if="item.useCount > 0" class="use-count">{{ item.useCount }} 次</span>
          </div>
          <div class="snippet-card-desc">
            {{ item.description || getPreviewLine(item.content) }}
          </div>
        </div>
      </div>

      <!-- 右侧详情 / 编辑器 -->
      <div class="snippet-detail-pane">
        <!-- 编辑 / 新建表单 -->
        <div v-if="isEditing" class="editor-form" data-testid="snippet-editor-form">
          <div class="editor-header">
            <h3 class="detail-title">{{ editForm.id ? '编辑短语' : '新建快捷短语' }}</h3>
            <div class="editor-header-actions">
              <button type="button" class="btn btn-sm" @click="cancelEdit">取消</button>
              <button
                type="button"
                class="btn btn-sm btn-solid"
                data-testid="snippet-save-btn"
                :disabled="saving"
                @click="handleSaveEdit"
              >
                {{ saving ? '保存中...' : '保存' }}
              </button>
            </div>
          </div>

          <div class="form-grid-2">
            <label class="form-field">
              <span class="field-label">标题 *</span>
              <input
                v-model="editForm.title"
                type="text"
                class="input"
                data-testid="snippet-edit-title"
                placeholder="例如：查看最近 200 行容器日志"
              />
            </label>
            <label class="form-field">
              <span class="field-label">分类</span>
              <select v-model="editForm.category" class="select">
                <option value="custom">自定义</option>
                <option value="ai-prompts">AI 提示词</option>
                <option value="docker">Docker</option>
                <option value="sqlserver">SQL Server</option>
              </select>
            </label>
          </div>

          <div class="form-grid-2">
            <label class="form-field">
              <span class="field-label">触发词（建议以 ; 开头防误触）</span>
              <input
                v-model="editForm.keyword"
                type="text"
                class="input mono-input"
                data-testid="snippet-edit-keyword"
                placeholder="例如：;my-logs"
              />
            </label>
            <label class="form-field">
              <span class="field-label">标签（逗号分隔）</span>
              <input
                v-model="editForm.tagsText"
                type="text"
                class="input"
                placeholder="例如：运维, 排障, 常用"
              />
            </label>
          </div>

          <label class="form-field">
            <span class="field-label">简介说明</span>
            <input
              v-model="editForm.description"
              type="text"
              class="input"
              placeholder="简述该短语或提示词的使用场景"
            />
          </label>

          <div class="form-field">
            <div class="content-label-row">
              <span class="field-label">模板正文 *</span>
              <div class="var-insert-chips">
                <button
                  v-for="chip in VARIABLE_CHIPS"
                  :key="chip.token"
                  type="button"
                  class="insert-chip"
                  :title="chip.tip"
                  @click="insertToken(chip.token)"
                >
                  {{ chip.label }}
                </button>
              </div>
            </div>
            <textarea
              ref="editorContentRef"
              v-model="editForm.content"
              rows="8"
              class="input mono-textarea"
              data-testid="snippet-edit-content"
              placeholder="支持系统变量 {{date}} / {{clipboard}} / {{uuid}} / {{cursor}} 与交互填空 {{变量名:默认值}}"
            />
          </div>

          <div class="auto-expand-row">
            <label class="toggle">
              <input v-model="editForm.autoExpand" type="checkbox" />
              <span class="toggle-slider"></span>
            </label>
            <span>允许通过触发词在外部应用中自动展开（仅对无交互填空的短语生效）</span>
          </div>
        </div>

        <!-- 预览与填参使用模式 -->
        <div v-else-if="selectedItem" class="use-pane" data-testid="snippet-use-pane">
          <div class="use-scroll-body">
            <div class="detail-header">
              <div class="detail-title-row">
                <span class="category-badge" :class="`cat-${selectedItem.category}`">
                  {{ getCategoryLabel(selectedItem.category) }}
                </span>
                <h3 class="detail-title" data-testid="snippet-detail-title">
                  {{ selectedItem.title }}
                </h3>
                <code v-if="selectedItem.keyword" class="keyword-chip">
                  {{ selectedItem.keyword }}
                </code>
              </div>
              <div class="detail-header-actions">
                <button
                  v-if="selectedItem.sourceUrl"
                  type="button"
                  class="btn btn-sm"
                  title="在浏览器中查看来源页面"
                  @click="openSourceUrl(selectedItem.sourceUrl)"
                >
                  来源 ↗
                </button>
                <button type="button" class="btn btn-sm" @click="startEdit(selectedItem)">
                  编辑
                </button>
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  @click="handleDelete(selectedItem)"
                >
                  删除
                </button>
              </div>
            </div>

            <p v-if="selectedItem.description" class="detail-description">
              {{ selectedItem.description }}
            </p>

            <div v-if="selectedItem.tags.length > 0" class="detail-tags">
              <span v-for="tag in selectedItem.tags" :key="tag" class="tag-pill">{{ tag }}</span>
            </div>

            <!-- 交互填空变量表单 -->
            <div
              v-if="activeVariables.length > 0"
              class="variables-box"
              data-testid="snippet-variables-box"
            >
              <div class="section-label">填写模板变量（{{ activeVariables.length }} 项）</div>
              <div class="variables-list">
                <div
                  v-for="(variable, index) in activeVariables"
                  :key="variable.key"
                  class="variable-field"
                >
                  <div class="variable-label-row">
                    <label class="variable-label" :for="`snippet-var-${index}`">
                      {{ variable.label }}
                    </label>
                    <button
                      v-if="variable.preferClipboard"
                      type="button"
                      class="link-action-btn"
                      @click="fillVariableFromClipboard(variable.key)"
                    >
                      填入剪贴板
                    </button>
                  </div>
                  <textarea
                    v-if="variable.preferClipboard"
                    :id="`snippet-var-${index}`"
                    :ref="(el) => setFirstVarInputRef(el, index)"
                    v-model="variableValues[variable.key]"
                    rows="2"
                    class="input var-textarea"
                    :data-testid="`snippet-var-input-${index}`"
                    :placeholder="variable.defaultValue || `请输入或粘贴：${variable.label}`"
                  />
                  <input
                    v-else
                    :id="`snippet-var-${index}`"
                    :ref="(el) => setFirstVarInputRef(el, index)"
                    v-model="variableValues[variable.key]"
                    type="text"
                    class="input compact-input"
                    :data-testid="`snippet-var-input-${index}`"
                    :placeholder="variable.defaultValue || `请输入：${variable.label}`"
                  />
                </div>
              </div>
            </div>

            <!-- 实时渲染预览 -->
            <div class="preview-box">
              <div class="preview-header">
                <span class="section-label">实时渲染预览</span>
                <span v-if="renderedPreview.cursorOffsetLeft > 0" class="cursor-tip">
                  粘贴后光标自动左移 {{ renderedPreview.cursorOffsetLeft }} 位
                </span>
              </div>
              <pre class="preview-content" data-testid="snippet-rendered-preview">{{
                renderedPreview.text
              }}</pre>
            </div>
          </div>

          <!-- 固定底部执行操作栏 -->
          <div class="use-footer">
            <button
              type="button"
              class="btn btn-sm btn-solid"
              data-testid="snippet-paste-btn"
              @click="handleExecute('paste')"
            >
              粘贴到上个窗口
            </button>
            <button
              type="button"
              class="btn btn-sm"
              data-testid="snippet-copy-btn"
              @click="handleExecute('copy')"
            >
              复制结果
            </button>
          </div>
        </div>

        <div v-else class="empty-hint detail-empty">
          请从左侧选择一条快捷短语或 AI 提示词，或点击右上角「+ 新建」。
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useToast } from '@/components'
import {
  createDefaultSnippetSettings,
  extractTemplateVariables,
  renderSnippetTemplate,
  searchSnippets,
  SNIPPET_CATEGORY_LABELS,
  type SnippetCategory,
  type SnippetItem,
  type SnippetSettings
} from '@shared/snippets'

const route = useRoute()
const { success, error: showError, confirm } = useToast()

const VARIABLE_CHIPS = [
  { label: '{{date}}', token: '{{date}}', tip: '当前日期 YYYY-MM-DD' },
  { label: '{{datetime}}', token: '{{datetime}}', tip: '当前日期时间' },
  { label: '{{uuid}}', token: '{{uuid}}', tip: '随机 UUID' },
  { label: '{{clipboard}}', token: '{{clipboard}}', tip: '当前剪贴板文本' },
  { label: '{{cursor}}', token: '{{cursor}}', tip: '粘贴后光标定位点' },
  { label: '{{变量:默认值}}', token: '{{参数名:默认值}}', tip: '交互式填空变量' }
] as const

const loading = ref(true)
const saving = ref(false)
const syncingAihot = ref(false)
const items = ref<SnippetItem[]>([])
const settings = ref<SnippetSettings>(createDefaultSnippetSettings())

const activeCategory = ref<SnippetCategory | 'all'>('all')
const searchText = ref('')
const selectedId = ref<string | null>(null)
const isEditing = ref(false)

const variableValues = reactive<Record<string, string>>({})
const firstVarInputRef = ref<HTMLInputElement | HTMLTextAreaElement | null>(null)
const editorContentRef = ref<HTMLTextAreaElement | null>(null)

const editForm = reactive<{
  id?: string
  title: string
  description: string
  keyword: string
  category: SnippetCategory
  tagsText: string
  content: string
  autoExpand: boolean
}>({
  id: undefined,
  title: '',
  description: '',
  keyword: '',
  category: 'custom',
  tagsText: '',
  content: '',
  autoExpand: true
})

const categoryTabs = computed(() => {
  const counts: Record<SnippetCategory, number> = {
    'ai-prompts': 0,
    docker: 0,
    sqlserver: 0,
    custom: 0
  }
  for (const item of items.value) {
    counts[item.category] = (counts[item.category] || 0) + 1
  }
  return [
    { value: 'all' as const, label: '全部', count: items.value.length },
    { value: 'ai-prompts' as const, label: 'AI 提示词', count: counts['ai-prompts'] },
    { value: 'docker' as const, label: 'Docker', count: counts.docker },
    { value: 'sqlserver' as const, label: 'SQL Server', count: counts.sqlserver },
    { value: 'custom' as const, label: '自定义', count: counts.custom }
  ]
})

const filteredItems = computed(() => {
  const categoryPool =
    activeCategory.value === 'all'
      ? items.value
      : items.value.filter((item) => item.category === activeCategory.value)

  const query = searchText.value.trim()
  if (query) {
    return searchSnippets(categoryPool, query, 200)
  }

  return [...categoryPool].sort((left, right) => {
    if (right.useCount !== left.useCount) return right.useCount - left.useCount
    return left.title.localeCompare(right.title, 'zh-CN')
  })
})

const selectedItem = computed(() => {
  if (!selectedId.value) return null
  return items.value.find((item) => item.id === selectedId.value) ?? null
})

const activeVariables = computed(() => {
  if (!selectedItem.value) return []
  return extractTemplateVariables(selectedItem.value.content)
})

const renderedPreview = computed(() => {
  if (!selectedItem.value) {
    return { text: '', cursorOffsetLeft: 0 }
  }
  return renderSnippetTemplate(selectedItem.value.content, { ...variableValues })
})

/**
 * 获取分类中文展示标签。
 * @param category 分类标识。
 * @returns 中文分类名。
 */
function getCategoryLabel(category: SnippetCategory): string {
  return SNIPPET_CATEGORY_LABELS[category] || '自定义'
}

/**
 * 计算模板正文中的交互变量数量。
 * @param content 模板正文。
 * @returns 交互变量个数。
 */
function countVariables(content: string): number {
  return extractTemplateVariables(content).length
}

/**
 * 提取短语正文首行摘要。
 * @param content 模板正文。
 * @returns 截断后的单行预览文本。
 */
function getPreviewLine(content: string): string {
  return content.replace(/\s+/g, ' ').trim().slice(0, 72)
}

/**
 * 绑定首个变量输入框引用，供跳转定位后自动聚焦。
 * @param el DOM 元素引用。
 * @param index 变量索引。
 * @returns 无返回值。
 */
function setFirstVarInputRef(el: unknown, index: number): void {
  if (index === 0) {
    firstVarInputRef.value = (el as HTMLInputElement | HTMLTextAreaElement) || null
  }
}

/**
 * 重置交互变量表单值为当前短语的默认值。
 * @param item 当前选中的短语。
 * @returns 无返回值。
 */
function resetVariableValuesForItem(item: SnippetItem | null): void {
  for (const key of Object.keys(variableValues)) {
    delete variableValues[key]
  }
  if (!item) return
  for (const variable of extractTemplateVariables(item.content)) {
    variableValues[variable.key] = variable.defaultValue || ''
  }
}

/**
 * 选中指定 ID 的短语并退出编辑态。
 * @param id 短语 ID。
 * @param focusFirstVar 是否自动聚焦首个交互变量输入框。
 * @returns 无返回值。
 */
function selectSnippet(id: string, focusFirstVar = false): void {
  isEditing.value = false
  selectedId.value = id
  const found = items.value.find((item) => item.id === id) ?? null
  resetVariableValuesForItem(found)
  if (focusFirstVar) {
    nextTick(() => {
      firstVarInputRef.value?.focus()
    })
  }
}

/**
 * 应用来自路由查询参数 `?id=...` 的短语直达定位。
 * @returns 无返回值。
 */
function applyRouteSelection(): void {
  const targetId = typeof route.query.id === 'string' ? route.query.id : ''
  if (targetId && items.value.some((item) => item.id === targetId)) {
    activeCategory.value = 'all'
    searchText.value = ''
    selectSnippet(targetId, true)
    return
  }

  // 若当前未选中任何条目（或选中条目已删），自动选中筛选列表首条。
  if (!selectedId.value || !items.value.some((item) => item.id === selectedId.value)) {
    const first = filteredItems.value[0]
    if (first) {
      selectSnippet(first.id, false)
    } else {
      selectedId.value = null
    }
  }
}

/**
 * 从主进程加载短语库完整快照。
 * @returns 加载完成后结束的 Promise。
 */
async function loadSnapshot(): Promise<void> {
  loading.value = true
  try {
    const snapshot = await window.ztools.internal.snippetsGetSnapshot()
    items.value = snapshot.items
    settings.value = snapshot.settings
    applyRouteSelection()
  } catch (err) {
    showError(`加载快捷短语失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    loading.value = false
  }
}

/**
 * 进入新建短语表单。
 * @returns 无返回值。
 */
function startCreate(): void {
  editForm.id = undefined
  editForm.title = ''
  editForm.description = ''
  editForm.keyword = ''
  editForm.category = activeCategory.value === 'all' ? 'custom' : activeCategory.value
  editForm.tagsText = ''
  editForm.content = ''
  editForm.autoExpand = true
  isEditing.value = true
}

/**
 * 进入编辑现有短语表单。
 * @param item 待编辑短语。
 * @returns 无返回值。
 */
function startEdit(item: SnippetItem): void {
  editForm.id = item.id
  editForm.title = item.title
  editForm.description = item.description
  editForm.keyword = item.keyword
  editForm.category = item.category
  editForm.tagsText = item.tags.join(', ')
  editForm.content = item.content
  editForm.autoExpand = item.autoExpand
  isEditing.value = true
}

/**
 * 取消当前编辑并回到使用预览视图。
 * @returns 无返回值。
 */
function cancelEdit(): void {
  isEditing.value = false
  if (!selectedId.value && filteredItems.value[0]) {
    selectSnippet(filteredItems.value[0].id)
  }
}

/**
 * 在编辑正文的光标位置插入模板变量占位符。
 * @param token 待插入的占位符文本。
 * @returns 无返回值。
 */
function insertToken(token: string): void {
  const el = editorContentRef.value
  if (!el) {
    editForm.content += token
    return
  }
  const start = el.selectionStart ?? editForm.content.length
  const end = el.selectionEnd ?? start
  editForm.content = editForm.content.slice(0, start) + token + editForm.content.slice(end)
  nextTick(() => {
    el.focus()
    const nextPos = start + token.length
    el.setSelectionRange(nextPos, nextPos)
  })
}

/**
 * 保存新建或编辑后的短语。
 * @returns 保存完成后结束的 Promise。
 */
async function handleSaveEdit(): Promise<void> {
  if (!editForm.title.trim()) {
    showError('请输入短语标题')
    return
  }
  if (!editForm.content.trim()) {
    showError('请输入短语模板正文')
    return
  }

  saving.value = true
  try {
    const tags = editForm.tagsText
      .split(/[,，\s]+/)
      .map((tag) => tag.trim())
      .filter(Boolean)

    const saved = await window.ztools.internal.snippetsUpsert({
      id: editForm.id,
      title: editForm.title.trim(),
      description: editForm.description.trim(),
      keyword: editForm.keyword.trim(),
      category: editForm.category,
      tags,
      content: editForm.content,
      autoExpand: editForm.autoExpand
    })

    // 同步本地列表，若广播还未抵达也立即切换到刚保存的短语。
    const idx = items.value.findIndex((item) => item.id === saved.id)
    if (idx >= 0) {
      items.value[idx] = saved
    } else {
      items.value.unshift(saved)
    }
    selectSnippet(saved.id)
    success(editForm.id ? '短语已更新' : '新短语已创建')
  } catch (err) {
    showError(`保存失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    saving.value = false
  }
}

/**
 * 删除选中的短语（二次确认防误删）。
 * @param item 待删除短语。
 * @returns 删除流程完成后结束的 Promise。
 */
async function handleDelete(item: SnippetItem): Promise<void> {
  const ok = await confirm({
    title: '删除短语',
    message: `确定要删除「${item.title}」吗？内置短语可随时通过「补回内置」恢复。`,
    type: 'danger',
    confirmText: '删除',
    cancelText: '取消'
  })
  if (!ok) return

  try {
    await window.ztools.internal.snippetsDelete(item.id)
    items.value = items.value.filter((entry) => entry.id !== item.id)
    if (selectedId.value === item.id) {
      selectedId.value = null
      applyRouteSelection()
    }
    success('已删除短语')
  } catch (err) {
    showError(`删除失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * 执行当前选中的短语（复制或粘贴到上一个活动窗口）。
 * @param mode `'copy'` 或 `'paste'`。
 * @returns 执行完成后结束的 Promise。
 */
async function handleExecute(mode: 'copy' | 'paste'): Promise<void> {
  if (!selectedItem.value) return
  try {
    await window.ztools.internal.snippetsExecute(selectedItem.value.id, { ...variableValues }, mode)
    if (mode === 'copy') {
      success('已复制渲染结果到剪贴板')
    }
  } catch (err) {
    showError(`执行失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * 读取系统剪贴板文本并填充到指定变量输入框。
 * @param key 变量键名。
 * @returns 填充完成后结束的 Promise。
 */
async function fillVariableFromClipboard(key: string): Promise<void> {
  try {
    const text = await navigator.clipboard.readText()
    if (!text) {
      showError('当前剪贴板没有文本内容')
      return
    }
    variableValues[key] = text
  } catch {
    showError('读取剪贴板失败，请直接在输入框中粘贴（Ctrl+V / Cmd+V）')
  }
}

/**
 * 从 https://aihot.news/prompts 同步最新提示词。
 * @returns 同步完成后结束的 Promise。
 */
async function handleSyncAihot(): Promise<void> {
  syncingAihot.value = true
  try {
    const result = await window.ztools.internal.snippetsSyncAihot()
    success(
      `已同步 aihot.news 提示词：共 ${result.total} 条（新增 ${result.added}，更新 ${result.updated}）`
    )
  } catch (err) {
    showError(`同步失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    syncingAihot.value = false
  }
}

/**
 * 补回被删除的内置提示词与命令包。
 * @returns 补回完成后结束的 Promise。
 */
async function handleRestoreBuiltins(): Promise<void> {
  try {
    const result = await window.ztools.internal.snippetsRestoreBuiltins()
    if (result.added > 0) {
      success(`已补回 ${result.added} 条内置短语`)
    } else {
      success('所有内置短语包均已完整')
    }
  } catch (err) {
    showError(`补回失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * 导入外部 JSON 短语包文件。
 * @returns 导入完成后结束的 Promise。
 */
async function handleImportPack(): Promise<void> {
  try {
    const result = await window.ztools.internal.snippetsImportPack()
    if (result.canceled) return
    if (result.success) {
      success(`导入完成：新增 ${result.added ?? 0} 条，更新 ${result.updated ?? 0} 条`)
    } else if (result.error) {
      showError(result.error)
    }
  } catch (err) {
    showError(`导入失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * 导出当前分类（或全部）短语包为 JSON 文件。
 * @returns 导出完成后结束的 Promise。
 */
async function handleExportPack(): Promise<void> {
  try {
    const result = await window.ztools.internal.snippetsExportPack(activeCategory.value)
    if (result.canceled) return
    if (result.success) {
      success(`短语包已导出至 ${result.exportPath}`)
    } else if (result.error) {
      showError(result.error)
    }
  } catch (err) {
    showError(`导出失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * 切换全局触发词自动展开开关。
 * @param event 复选框变更事件。
 * @returns 保存完成后结束的 Promise。
 */
async function handleToggleGlobalExpand(event: Event): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked
  try {
    settings.value = await window.ztools.internal.snippetsUpdateSettings({
      globalExpandEnabled: checked
    })
  } catch (err) {
    showError(`更新设置失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * 切换自动展开是否要求空格/回车分隔符。
 * @param event 复选框变更事件。
 * @returns 保存完成后结束的 Promise。
 */
async function handleToggleRequireDelimiter(event: Event): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked
  try {
    settings.value = await window.ztools.internal.snippetsUpdateSettings({
      requireDelimiter: checked
    })
  } catch (err) {
    showError(`更新设置失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * 在外部浏览器打开提示词来源链接。
 * @param url 外部链接地址。
 * @returns 无返回值。
 */
function openSourceUrl(url: string): void {
  window.ztools.shellOpenExternal(url)
}

watch(
  () => [route.query.id, route.query.t],
  () => {
    if (!loading.value) {
      applyRouteSelection()
    }
  }
)

let disposeStateListener: (() => void) | null = null

onMounted(() => {
  void loadSnapshot()
  disposeStateListener =
    window.ztools.internal.onSnippetsStateChanged?.((snapshot) => {
      items.value = snapshot.items
      settings.value = snapshot.settings
      if (!isEditing.value && selectedId.value) {
        const stillExists = snapshot.items.some((item) => item.id === selectedId.value)
        if (!stillExists) {
          applyRouteSelection()
        }
      }
    }) ?? null
})

onUnmounted(() => {
  disposeStateListener?.()
  disposeStateListener = null
})
</script>

<style scoped>
.snippets-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  box-sizing: border-box;
  overflow: hidden;
  color: var(--text-color);
}

.snippets-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
}

.snippets-title-block {
  min-width: 0;
}

.snippets-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.3;
}

.snippets-subtitle {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--text-secondary);
}

.snippets-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.snippets-toolbar {
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex-shrink: 0;
}

.category-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.category-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--border-color);
  background: var(--card-bg);
  color: var(--text-secondary);
  font-size: 12px;
  padding: 4px 10px;
  border-radius: 999px;
  cursor: pointer;
  transition: all 0.15s ease;
}

.category-tab:hover {
  color: var(--text-color);
  background: var(--hover-bg);
}

.category-tab.active {
  background: color-mix(in srgb, var(--primary-color) 14%, transparent);
  border-color: color-mix(in srgb, var(--primary-color) 45%, transparent);
  color: var(--primary-color);
  font-weight: 600;
}

.tab-count {
  font-size: 11px;
  opacity: 0.85;
}

.toolbar-bottom-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.snippet-search-input {
  flex: 1;
  min-width: 0;
  height: 32px;
  font-size: 12px;
}

.expand-controls {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
  font-size: 12px;
  color: var(--text-secondary);
}

.expand-switch-label,
.delimiter-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  white-space: nowrap;
}

.expand-switch-label .toggle,
.auto-expand-row .toggle {
  flex-shrink: 0;
}

.link-action-btn {
  border: none;
  background: transparent;
  color: var(--primary-color);
  font-size: 12px;
  cursor: pointer;
  padding: 2px 4px;
  white-space: nowrap;
}

.link-action-btn:hover {
  text-decoration: underline;
}

.snippets-workspace {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 216px minmax(0, 1fr);
  gap: 10px;
}

.snippet-list-pane {
  overflow-y: auto;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--card-bg);
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.snippet-card {
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid transparent;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition:
    background-color 0.12s ease,
    border-color 0.12s ease;
}

.snippet-card:hover {
  background: var(--hover-bg);
}

.snippet-card.active {
  background: color-mix(in srgb, var(--primary-color) 11%, transparent);
  border-color: color-mix(in srgb, var(--primary-color) 40%, transparent);
}

.snippet-card-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.snippet-card-title {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.snippet-card-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.snippet-card-desc {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.category-badge {
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
  line-height: 16px;
}

.category-badge.cat-ai-prompts {
  background: rgba(139, 92, 246, 0.14);
  color: #7c3aed;
}

.category-badge.cat-docker {
  background: rgba(14, 165, 233, 0.14);
  color: #0284c7;
}

.category-badge.cat-sqlserver {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}

.category-badge.cat-custom {
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}

@media (prefers-color-scheme: dark) {
  .category-badge.cat-ai-prompts {
    color: #c4b5fd;
  }
  .category-badge.cat-docker {
    color: #7dd3fc;
  }
  .category-badge.cat-sqlserver {
    color: #fcd34d;
  }
  .category-badge.cat-custom {
    color: #6ee7b7;
  }
}

.keyword-chip {
  flex-shrink: 0;
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--control-bg);
  color: var(--text-secondary);
}

.var-chip {
  flex-shrink: 0;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
}

@media (prefers-color-scheme: dark) {
  .var-chip {
    color: #fcd34d;
  }
}

.use-count {
  font-size: 10px;
  color: var(--text-secondary);
}

.snippet-detail-pane {
  overflow: hidden;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  background: var(--card-bg);
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.editor-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  overflow-y: auto;
  height: 100%;
}

.use-pane {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.use-scroll-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.detail-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
}

.editor-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.detail-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}

.detail-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.detail-header-actions,
.editor-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.detail-description {
  margin: 0;
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.45;
}

.detail-tags {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.tag-pill {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--control-bg);
  color: var(--text-secondary);
}

.variables-box {
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 9px 11px;
  background: var(--bg-color);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.section-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.variables-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.variable-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.variable-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.variable-label {
  font-size: 12px;
  color: var(--text-color);
}

.compact-input {
  padding: 5px 10px;
  font-size: 13px;
}

.var-textarea {
  resize: vertical;
  min-height: 48px;
  padding: 6px 10px;
  font-family: inherit;
  font-size: 12px;
}

.preview-box {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.preview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.cursor-tip {
  font-size: 11px;
  color: var(--primary-color);
}

.preview-content {
  margin: 0;
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid var(--border-color);
  background: var(--bg-color);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 180px;
  overflow-y: auto;
  user-select: text;
}

.use-footer {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 14px;
  border-top: 1px solid var(--border-color);
  background: var(--card-bg);
}

.form-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

.mono-input,
.mono-textarea {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
}

.mono-textarea {
  resize: vertical;
  min-height: 150px;
  line-height: 1.5;
}

.content-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.var-insert-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.insert-chip {
  border: 1px solid var(--border-color);
  background: var(--control-bg);
  color: var(--text-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
  cursor: pointer;
}

.insert-chip:hover {
  border-color: var(--primary-color);
  color: var(--primary-color);
}

.auto-expand-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
}

.empty-hint {
  font-size: 12px;
  color: var(--text-secondary);
  text-align: center;
  padding: 24px 12px;
}

.detail-empty {
  margin: auto;
}
</style>
