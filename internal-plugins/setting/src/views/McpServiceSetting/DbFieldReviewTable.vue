<script setup lang="ts">
import { computed, ref } from 'vue'
import type {
  DbFieldRule,
  DbFieldRuleAction,
  DbPartialMaskType,
  DbTableConfig
} from '@shared/mcp/mcpDbTypes'

const props = defineProps<{ tables: DbTableConfig[]; busy: boolean }>()
const emit = defineEmits<{
  tableChanged: [table: DbTableConfig, enabled: boolean]
  fieldChanged: [table: DbTableConfig, field: DbFieldRule, patch: Partial<DbFieldRule>]
}>()

const pendingOnly = ref(false)
const pendingCount = computed(() =>
  props.tables.reduce(
    (count, table) =>
      count + table.fields.filter((field) => field.reviewStatus === 'pending').length,
    0
  )
)

const actionLabels: Record<DbFieldRuleAction, string> = {
  allow: '原样返回',
  mask_partial: '部分掩码',
  mask_full: '完全遮盖',
  deny: '禁止访问'
}

const masks: Record<DbPartialMaskType, string> = {
  generic: '通用',
  phone: '手机号',
  email: '电子邮件',
  id_card: '证件号',
  bank_card: '银行卡号',
  name: '姓名'
}

/**
 * 选择可见字段，同时保留每张表的启用和漂移状态。
 * @param table 数据源对象和当前草稿字段。
 * @returns 当前过滤条件下的字段列表。
 */
function visibleFields(table: DbTableConfig): DbFieldRule[] {
  return pendingOnly.value
    ? table.fields.filter((field) => field.reviewStatus === 'pending')
    : table.fields
}

/**
 * 将用户显式选择的字段动作标记为已复核。
 * @param table 字段所属对象。
 * @param field 被编辑的字段。
 * @param event 字段动作选择事件。
 * @returns 无返回值。
 */
function changeAction(table: DbTableConfig, field: DbFieldRule, event: Event): void {
  if (field.mandatoryCredential) return
  const action = (event.currentTarget as HTMLSelectElement).value as DbFieldRuleAction
  emit('fieldChanged', table, field, {
    action,
    reviewStatus: 'confirmed',
    partialMaskType: action === 'mask_partial' ? (field.partialMaskType ?? 'generic') : undefined
  })
}

/**
 * 更新部分掩码的类型。
 * @param table 字段所属对象。
 * @param field 被编辑的字段。
 * @param event 掩码选择事件。
 * @returns 无返回值。
 */
function changeMask(table: DbTableConfig, field: DbFieldRule, event: Event): void {
  emit('fieldChanged', table, field, {
    partialMaskType: (event.currentTarget as HTMLSelectElement).value as DbPartialMaskType
  })
}
</script>

<template>
  <div v-if="tables.length" class="review">
    <div class="review-filter">
      <label>
        <input v-model="pendingOnly" data-testid="db-filter-pending" type="checkbox" />
        仅看待确认
      </label>
      <small>{{ pendingCount }} 个字段待确认</small>
    </div>
    <section
      v-for="table in tables"
      :key="JSON.stringify([table.schemaName, table.tableName])"
      class="object"
      data-testid="db-table-row"
      :data-table-name="table.tableName"
      :data-schema-name="table.schemaName"
    >
      <div class="object-title">
        <strong
          ><code
            >{{ table.schemaName ? `${table.schemaName}.` : '' }}{{ table.tableName }}</code
          ></strong
        >
        <span class="object-type">{{ table.objectType === 'view' ? '视图' : '表' }}</span>
        <label class="object-enabled">
          <input
            type="checkbox"
            data-testid="db-table-enabled"
            :checked="table.enabled && !table.staleReason"
            :disabled="busy || !!table.staleReason"
            @change="
              emit('tableChanged', table, ($event.currentTarget as HTMLInputElement).checked)
            "
          />
          启用
        </label>
      </div>
      <p v-if="table.staleReason" class="warning" data-testid="db-table-stale">
        {{ table.staleReason }}
      </p>
      <div v-if="visibleFields(table).length" class="field-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">字段</th>
              <th scope="col">类型</th>
              <th scope="col">访问规则</th>
              <th scope="col">复核状态</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="field in visibleFields(table)"
              :key="field.columnName"
              data-testid="db-field-row"
              :data-column-name="field.columnName"
            >
              <td>
                <code>{{ field.columnName }}</code
                ><small v-if="field.comment">{{ field.comment }}</small>
              </td>
              <td>
                <code class="field-type">{{ field.dataType }}</code>
              </td>
              <td class="rule-cell">
                <select
                  class="select"
                  data-testid="db-field-action"
                  :aria-label="`${field.columnName} 的访问规则`"
                  :value="field.reviewStatus === 'confirmed' ? field.action : ''"
                  :disabled="busy || field.mandatoryCredential || !!table.staleReason"
                  @change="changeAction(table, field, $event)"
                >
                  <option value="" disabled>建议{{ actionLabels[field.action] }}</option>
                  <option v-for="(label, action) in actionLabels" :key="action" :value="action">
                    {{ label }}
                  </option>
                </select>
                <select
                  v-if="field.action === 'mask_partial' && field.reviewStatus === 'confirmed'"
                  class="select"
                  :aria-label="`${field.columnName} 的掩码类型`"
                  :value="field.partialMaskType ?? 'generic'"
                  :disabled="busy || !!table.staleReason"
                  @change="changeMask(table, field, $event)"
                >
                  <option v-for="(label, mask) in masks" :key="mask" :value="mask">
                    {{ label }}
                  </option>
                </select>
              </td>
              <td>
                <span v-if="field.mandatoryCredential">系统禁查</span>
                <span v-else-if="field.reviewStatus === 'confirmed'">已确认</span>
                <span v-else class="warning">待确认</span>
                <small v-if="field.reason" class="field-note">{{ field.reason }}</small>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="field-note">{{ pendingOnly ? '没有待确认字段。' : '账号没有可读字段。' }}</p>
    </section>
  </div>
</template>

<style scoped>
.review,
.object {
  display: grid;
  gap: 8px;
}

.review-filter,
.object-title,
label {
  display: flex;
  align-items: center;
  gap: 8px;
}

.review-filter {
  justify-content: space-between;
  font-size: 13px;
}

.object {
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  padding: 10px;
}

.object-title {
  flex-wrap: wrap;
  font-size: 13px;
}

.object-type,
small,
.field-type,
.field-note {
  color: var(--text-secondary);
}

.object-enabled {
  margin-left: auto;
}

.field-scroll {
  overflow-x: auto;
}

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

th,
td {
  border-top: 1px solid var(--divider-color);
  padding: 7px 6px;
  text-align: left;
  vertical-align: top;
}

th {
  color: var(--text-secondary);
  background: var(--hover-bg);
}

td small {
  display: block;
  max-width: 22ch;
  overflow-wrap: anywhere;
}

.rule-cell select {
  display: block;
  min-width: 104px;
  padding: 4px 14px 4px 6px;
  font-size: 12px;
}

.rule-cell select + select {
  margin-top: 4px;
}

.field-note,
.warning {
  margin: 0;
  font-size: 12px;
}

.warning {
  color: var(--warning-color);
}
</style>
