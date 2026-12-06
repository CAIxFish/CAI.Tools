<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { BaseDialog } from '@/components'
import type { DbFieldRuleAction, DbSourceConfig, DbTableConfig } from '@shared/mcp/mcpDbTypes'
import type {
  DbAiFieldPreview,
  DbAiFieldSelection,
  DbAiFieldSuggestion,
  DbAiModelChoice
} from '@shared/mcp/mcpDbAiTypes'

const props = defineProps<{ source: DbSourceConfig; draft: DbTableConfig[] }>()
const emit = defineEmits<{ close: []; apply: [suggestions: DbAiFieldSuggestion[]] }>()

const activeTables = computed(() => props.source.tables.filter((table) => !table.staleReason))
const eligibleFields = computed(() =>
  activeTables.value.flatMap((table) => {
    const draftTable = props.draft.find(
      (draft) =>
        draft.schemaName === table.schemaName &&
        draft.tableName === table.tableName &&
        draft.fingerprint === table.fingerprint
    )
    return table.fields
      .filter(
        (field) =>
          field.reviewStatus === 'pending' &&
          !field.mandatoryCredential &&
          draftTable?.fields.some(
            (draft) => draft.columnName === field.columnName && draft.reviewStatus === 'pending'
          )
      )
      .map((field) => ({
        schemaName: table.schemaName,
        tableName: table.tableName,
        columnName: field.columnName,
        dataType: field.dataType
      }))
  })
)
const models = ref<DbAiModelChoice[]>([])
const modelRef = ref('')
const selected = ref<string[]>([])
const preview = ref<DbAiFieldPreview>()
const suggestions = ref<DbAiFieldSuggestion[] | null>(null)
const chosen = ref<string[]>([])
const busy = ref(false)
const notice = ref('')
const MAX_FIELDS = 200

const actionLabels: Record<DbFieldRuleAction, string> = {
  allow: '原样返回',
  mask_partial: '部分掩码',
  mask_full: '完全遮盖',
  deny: '禁止访问'
}

/**
 * 确保同名表和字段的选择按实际结构区分。
 * @param field 表和字段的身份。
 * @returns 可用作列表键和勾选值的字符串。
 */
function fieldKey(field: DbAiFieldSelection): string {
  return JSON.stringify([field.schemaName, field.tableName, field.columnName])
}

/**
 * 载入可选供应商与模型，等待用户指定发送对象。
 * @returns 操作完成后结束的 Promise。
 */
async function loadModels(): Promise<void> {
  busy.value = true
  try {
    const result = await window.ztools.internal.mcpDb.aiModels()
    if (result.success) models.value = result.data
    else notice.value = result.error
  } catch {
    notice.value = '无法读取 AI 供应商配置。'
  } finally {
    busy.value = false
  }
}

/**
 * 从宿主生成本次可发送的准确字段预览。
 * @returns 操作完成后结束的 Promise。
 */
async function loadPreview(): Promise<void> {
  if (busy.value || !modelRef.value || !selected.value.length || selected.value.length > MAX_FIELDS)
    return
  const fields = eligibleFields.value
    .filter((field) => selected.value.includes(fieldKey(field)))
    .map(({ schemaName, tableName, columnName }) => ({ schemaName, tableName, columnName }))
  notice.value = ''
  busy.value = true
  try {
    const result = await window.ztools.internal.mcpDb.aiPreview({
      datasourceId: props.source.datasourceId,
      modelRef: modelRef.value,
      fields
    })
    if (result.success) preview.value = result.data
    else notice.value = result.error
  } catch {
    notice.value = '无法生成字段发送预览。'
  } finally {
    busy.value = false
  }
}

/**
 * 消费已展示的单次预览令牌，发起字段识别并载入可选建议。
 * @returns 操作完成后结束的 Promise。
 */
async function requestAdvice(): Promise<void> {
  if (busy.value || !preview.value) return
  const { previewId } = preview.value
  busy.value = true
  notice.value = ''
  try {
    const result = await window.ztools.internal.mcpDb.aiSuggest({
      datasourceId: props.source.datasourceId,
      previewId
    })
    preview.value = undefined
    if (result.success) {
      suggestions.value = result.data
      chosen.value = result.data.map(fieldKey)
    } else notice.value = result.error
  } catch {
    preview.value = undefined
    notice.value = 'AI 字段识别未完成。'
  } finally {
    busy.value = false
  }
}

/**
 * 把当前勾选的建议交给规则草稿，不直接写入生效规则。
 * @returns 无返回值。
 */
function applySuggestions(): void {
  const kept = suggestions.value?.filter((field) => chosen.value.includes(fieldKey(field))) ?? []
  if (kept.length) emit('apply', kept)
}

onMounted(loadModels)
</script>

<template>
  <BaseDialog
    visible
    title="AI 识别字段"
    max-width="660px"
    :close-on-escape="!busy"
    :close-on-overlay="false"
    @close="emit('close')"
  >
    <div class="advisor" data-testid="db-ai-advisor">
      <p v-if="notice" role="alert" class="advisor-error">{{ notice }}</p>
      <template v-if="suggestions">
        <p v-if="!suggestions.length" role="status">模型没有返回可采纳的建议。</p>
        <ul v-else class="field-list">
          <li v-for="field in suggestions" :key="fieldKey(field)">
            <label>
              <input v-model="chosen" type="checkbox" :value="fieldKey(field)" />
              <code
                >{{ field.schemaName ? `${field.schemaName}.` : '' }}{{ field.tableName }}.{{
                  field.columnName
                }}</code
              >
              <strong>{{ actionLabels[field.action] }}</strong>
            </label>
            <p>{{ field.reason }}</p>
            <p v-if="field.example">
              样例效果 <code>{{ field.example }}</code>
            </p>
          </li>
        </ul>
        <small>采纳建议后仍需保存规则，已手动复核的字段优先保留。</small>
      </template>
      <template v-else-if="preview">
        <p>
          发送到 <strong>{{ preview.model.targetDomain }}</strong
          >，使用 {{ preview.model.providerName }} 的 {{ preview.model.modelName }}。
        </p>
        <p>本次仅发送以下表名、字段名与字段类型。数据库连接信息、DDL 和数据行保留在本机。</p>
        <section v-for="table in preview.tables" :key="table.tableName" class="preview-table">
          <strong
            ><code>{{ table.tableName }}</code></strong
          >
          <ul>
            <li v-for="field in table.fields" :key="field.columnName">
              <code>{{ field.columnName }}</code> <span>{{ field.dataType }}</span>
            </li>
          </ul>
        </section>
      </template>
      <template v-else>
        <label class="model-label">
          AI 供应商和模型
          <select v-model="modelRef" class="select" data-testid="db-ai-model" :disabled="busy">
            <option value="">选择模型</option>
            <option v-for="model in models" :key="model.modelRef" :value="model.modelRef">
              {{ model.providerName }} / {{ model.modelName }}（{{ model.targetDomain }}）
            </option>
          </select>
        </label>
        <p v-if="!busy && !models.length">请在 AI 模型设置中启用可用的供应商及模型。</p>
        <p v-if="!eligibleFields.length">当前没有可选的待确认字段。请先保存探测到的结构。</p>
        <template v-else>
          <strong>待识别字段</strong>
          <ul class="field-list">
            <li v-for="field in eligibleFields" :key="fieldKey(field)">
              <label>
                <input
                  v-model="selected"
                  type="checkbox"
                  :value="fieldKey(field)"
                  :disabled="busy"
                />
                <code
                  >{{ field.schemaName ? `${field.schemaName}.` : '' }}{{ field.tableName }}.{{
                    field.columnName
                  }}</code
                >
                <small>{{ field.dataType }}</small>
              </label>
            </li>
          </ul>
          <small>{{ selected.length }} / {{ MAX_FIELDS }} 个字段已选</small>
        </template>
      </template>
    </div>
    <template #footer>
      <button class="btn" :disabled="busy" @click="emit('close')">关闭</button>
      <button
        v-if="suggestions"
        class="btn btn-primary"
        data-testid="db-ai-apply"
        :disabled="!chosen.length"
        @click="applySuggestions"
      >
        采纳已选建议
      </button>
      <template v-else-if="preview">
        <button class="btn" :disabled="busy" @click="preview = undefined">返回修改</button>
        <button
          class="btn btn-primary"
          data-testid="db-ai-send"
          :disabled="busy"
          @click="requestAdvice"
        >
          {{ busy ? '识别中…' : '确认发送' }}
        </button>
      </template>
      <button
        v-else
        class="btn btn-primary"
        data-testid="db-ai-preview"
        :disabled="busy || !modelRef || !selected.length || selected.length > MAX_FIELDS"
        @click="loadPreview"
      >
        预览发送内容
      </button>
    </template>
  </BaseDialog>
</template>

<style scoped>
.advisor {
  display: grid;
  gap: 10px;
  max-height: 55vh;
  padding: 0 2px;
  overflow: auto;
  font-size: 13px;
}

.advisor p,
.advisor ul {
  margin: 0;
}

.advisor-error {
  color: var(--danger-color);
}

.model-label {
  display: grid;
  gap: 6px;
}

.field-list {
  padding: 0;
  list-style: none;
}

.field-list li {
  padding: 7px 0;
  border-bottom: 1px solid var(--divider-color);
}

.field-list label {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.field-list p {
  padding-left: 22px;
}

.advisor small,
.preview-table span {
  color: var(--text-secondary);
}

.preview-table ul {
  padding-left: 20px;
}
</style>
