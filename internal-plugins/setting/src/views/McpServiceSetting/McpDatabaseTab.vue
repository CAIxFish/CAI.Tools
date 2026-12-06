<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { BaseDialog, useToast } from '@/components'
import type {
  DbFieldRule,
  DbQueryParams,
  DbQueryResultPayload,
  DbRecentBlockRecord,
  DbSourceConfig,
  DbTableConfig
} from '@shared/mcp/mcpDbTypes'
import type { DbAiFieldSuggestion } from '@shared/mcp/mcpDbAiTypes'
import type { McpClientPublicInfo } from '@shared/mcp/mcpTypes'
import type { DbSettingsResult } from '@shared/mcp/mcpDbSettingsTypes'
import DbAiAdvisorModal from './DbAiAdvisorModal.vue'
import DbClientGrantModal from './DbClientGrantModal.vue'
import DbFieldReviewTable from './DbFieldReviewTable.vue'
import DbSourceFormModal from './DbSourceFormModal.vue'

const emit = defineEmits<{ dirtyChange: [dirty: boolean] }>()
const { confirm } = useToast()

type Dialog = 'add' | 'edit' | 'rotate' | 'rules' | 'ddl' | 'ai'

const api = window.ztools.internal.mcpDb
const sources = ref<DbSourceConfig[]>([])
const clients = ref<McpClientPublicInfo[]>([])
const secureStorage = ref(true)
const selectedId = ref('')
const source = computed(() => sources.value.find((item) => item.datasourceId === selectedId.value))
const busy = ref(false)
const message = ref('')
const issue = ref('')
const dialog = ref<Dialog>()
const tableDraft = ref<DbTableConfig[]>([])
const draftVersion = ref(0)
const dirty = ref(false)
const affectedClientIds = ref<string[]>([])
const tableInput = ref('')
const ddl = ref('')
const replacementPassword = ref('')
const recent = ref<DbRecentBlockRecord[]>([])
const recentIssue = ref('')
const grant = ref<{ client: McpClientPublicInfo; version: number }>()
const trialSql = ref('')
const trialParams = ref('')
const trialResult = ref<DbQueryResultPayload>()
const trialIssue = ref('')

const sourceStatus = computed(() => {
  const current = source.value
  if (!current) return ''
  if (current.credentialStatus === 'corrupted') return '凭据不可用，请重新录入密码。'
  if (current.credentialStatus === 'missing') return '尚未保存密码。'
  if (current.lastConnectionError) return current.lastConnectionError
  if (current.lastConnectedAt)
    return `最近连接成功于 ${new Date(current.lastConnectedAt).toLocaleString()}`
  return '凭据已保存。'
})
const affectedClients = computed(() =>
  affectedClientIds.value.map((clientId) => ({
    clientId,
    displayName:
      clients.value.find((client) => client.clientId === clientId)?.displayName ?? clientId
  }))
)
const persistedPendingFields = computed(
  () =>
    source.value?.tables.some(
      (table) =>
        !table.staleReason &&
        table.fields.some((field) => field.reviewStatus === 'pending' && !field.mandatoryCredential)
    ) ?? false
)

const diagnosticTips: Record<string, string> = {
  QUERY_REJECTED: '请使用单条 SELECT，逐项投影已确认字段。掩码字段只支持直接投影。',
  DB_SCHEMA_STALE: '请读取最新结构，确认受影响的表和字段后保存规则。',
  DB_SOURCE_UNAVAILABLE: '请检查数据源是否可用以及本机凭据状态。',
  DB_PERMISSION_DENIED: '请核对数据库只读账号对目标对象的 SELECT 权限。'
}

watch(dirty, (value) => emit('dirtyChange', value))

/**
 * 串行执行一次设置操作，并显示宿主返回的受控状态。
 * @param work 内置设置 IPC 操作。
 * @param onSuccess 消费成功结果。
 * @returns 操作完成后结束的 Promise。
 */
async function run<T>(
  work: () => Promise<DbSettingsResult<T>>,
  onSuccess: (value: T) => void
): Promise<void> {
  if (busy.value) return
  busy.value = true
  issue.value = ''
  message.value = ''
  try {
    const result = await work()
    if (result.success) onSuccess(result.data)
    else issue.value = result.error
  } catch {
    issue.value = '无法完成数据库设置操作，请重试。'
  } finally {
    busy.value = false
  }
}

/**
 * 创建可在渲染进程编辑的规则副本，并保留生效版本用于保存。
 * @param tables 当前可显示的结构规则。
 * @param version 生效规则版本。
 * @param edited 副本是否包含未保存内容。
 * @returns 无返回值。
 */
function installDraft(tables: DbTableConfig[], version: number, edited = false): void {
  tableDraft.value = JSON.parse(JSON.stringify(tables)) as DbTableConfig[]
  draftVersion.value = version
  dirty.value = edited
}

/**
 * 载入数据源和客户端列表，选择首个可配置来源。
 * @returns 操作完成后结束的 Promise。
 */
async function load(): Promise<void> {
  await run(api.list, (data) => {
    sources.value = data.sources
    clients.value = data.clients
    secureStorage.value = data.secureStorageAvailable
    choose(data.sources[0]?.datasourceId ?? '')
  })
}

/**
 * 刷新当前数据源的诊断记录，忽略切换来源后的迟到响应。
 * @param datasourceId 请求数据源标识。
 * @returns 操作完成后结束的 Promise。
 */
async function loadRecent(datasourceId: string): Promise<void> {
  if (!datasourceId) return
  try {
    const result = await api.recentBlocks({ datasourceId })
    if (selectedId.value !== datasourceId) return
    if (result.success) {
      recent.value = result.data
      recentIssue.value = ''
    } else recentIssue.value = result.error
  } catch {
    if (selectedId.value === datasourceId) recentIssue.value = '无法读取拦截记录。'
  }
}

/**
 * 选择数据源并清空上一数据源的临时 SQL、结果和诊断。
 * @param datasourceId 选中的来源标识。
 * @returns 无返回值。
 */
function choose(datasourceId: string): void {
  selectedId.value = datasourceId
  installDraft(source.value?.tables ?? [], source.value?.ruleVersion ?? 0)
  tableInput.value = ''
  trialSql.value = ''
  trialParams.value = ''
  trialResult.value = undefined
  trialIssue.value = ''
  recent.value = []
  recentIssue.value = ''
  void loadRecent(datasourceId)
}

/**
 * 在离开未保存草稿前请求用户确认。
 * @param event 数据源选择事件。
 * @returns 操作完成后结束的 Promise。
 */
async function changeSource(event: Event): Promise<void> {
  const input = event.currentTarget as HTMLSelectElement
  const next = input.value
  if (
    dirty.value &&
    !(await confirm({
      title: '切换数据源',
      message: '放弃当前未保存的字段规则？',
      type: 'warning'
    }))
  ) {
    input.value = selectedId.value
    return
  }
  message.value = ''
  issue.value = ''
  choose(next)
}

/**
 * 更新已保存数据源及其打开的规则副本。
 * @param saved 宿主保存后的数据源配置。
 * @param keepDraft 是否在仅改变授权时保留尚未保存的规则。
 * @returns 无返回值。
 */
function updateSource(saved: DbSourceConfig, keepDraft = false): void {
  const previousVersion = source.value?.ruleVersion
  const sourcesById = new Map(sources.value.map((item) => [item.datasourceId, item]))
  sourcesById.set(saved.datasourceId, saved)
  sources.value = [...sourcesById.values()]
  if (saved.datasourceId !== selectedId.value) choose(saved.datasourceId)
  else if (!keepDraft || previousVersion !== saved.ruleVersion) {
    trialResult.value = undefined
    trialIssue.value = ''
    installDraft(saved.tables, saved.ruleVersion)
  }
}

/**
 * 保存连接后关闭表单并引导读取结构。
 * @param saved 已保存的数据源。
 * @returns 无返回值。
 */
function connectionSaved(saved: DbSourceConfig): void {
  updateSource(saved)
  dialog.value = undefined
  issue.value = ''
  message.value = '连接已保存。'
}

/**
 * 提取输入的单个对象，未指定时由宿主发现当前账号可读对象。
 * @returns 宿主的可选对象过滤条件。
 */
function requestedTables(): Array<{ schemaName?: string; tableName: string }> | undefined {
  const requested = tableInput.value.trim()
  if (!requested) return undefined
  const divider = source.value?.engine === 'mssql' ? requested.indexOf('.') : -1
  if (divider < 0) return [{ tableName: requested }]
  return [
    {
      schemaName: requested.slice(0, divider).trim(),
      tableName: requested.slice(divider + 1).trim()
    }
  ]
}

/**
 * 检索实际授权的列，或将本地 DDL 描述与实际列对照。
 * @param withDdl 是否附带由用户选取的 DDL 文本。
 * @returns 操作完成后结束的 Promise。
 */
async function refreshStructure(withDdl = false): Promise<void> {
  const datasourceId = selectedId.value
  if (!datasourceId || dirty.value) return
  const payload = { datasourceId, tables: requestedTables() }
  await run(
    () => (withDdl ? api.parseDdl({ ...payload, ddl: ddl.value }) : api.refresh(payload)),
    (result) => {
      installDraft(result.tables, result.ruleVersion, true)
      if (withDdl) {
        ddl.value = ''
        dialog.value = undefined
      }
      message.value = result.tables.length
        ? '结构已读取。请复核字段并保存规则。'
        : '账号没有可读取的目标对象。'
    }
  )
}

/**
 * 读取用户主动选取的本地 SQL 文件。
 * @param event 文件输入事件。
 * @returns 操作完成后结束的 Promise。
 */
async function selectDdlFile(event: Event): Promise<void> {
  const input = event.currentTarget as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  if (!file.name.toLowerCase().endsWith('.sql') || file.size > 256 * 1024) {
    issue.value = '请选择不超过 256 KB 的 .sql 文件。'
    return
  }
  await run(
    async () => ({ success: true, data: await file.text() }),
    (text) => {
      ddl.value = text
    }
  )
}

/**
 * 更新草稿对象的启用选项。
 * @param table 被编辑的对象。
 * @param enabled 是否启用。
 * @returns 无返回值。
 */
function changeTable(table: DbTableConfig, enabled: boolean): void {
  table.enabled = enabled
  dirty.value = true
}

/**
 * 写入字段草稿，等待用户确认整份共享规则。
 * @param _table 字段所属对象。
 * @param field 被编辑的字段。
 * @param patch 本次字段修改。
 * @returns 无返回值。
 */
function changeField(_table: DbTableConfig, field: DbFieldRule, patch: Partial<DbFieldRule>): void {
  if (field.mandatoryCredential) return
  Object.assign(field, patch)
  dirty.value = true
}

/**
 * 保存前读取当前客户端名单，用于显示受影响的授权方。
 * @returns 操作完成后结束的 Promise。
 */
async function reviewRules(): Promise<void> {
  if (!dirty.value || !source.value) return
  await run(api.list, (data) => {
    clients.value = data.clients
    sources.value = data.sources
    if (source.value?.ruleVersion !== draftVersion.value) {
      issue.value = '生效规则已有变化，请放弃草稿并刷新结构后重试。'
      return
    }
    affectedClientIds.value = [...source.value.authorizedClientIds]
    dialog.value = 'rules'
  })
}

/**
 * 在确认影响范围后保存整个字段规则草稿。
 * @returns 操作完成后结束的 Promise。
 */
async function saveRules(): Promise<void> {
  if (dialog.value !== 'rules' || !source.value || !dirty.value) return
  const tables = JSON.parse(JSON.stringify(tableDraft.value)) as DbTableConfig[]
  await run(
    () =>
      api.saveRules({
        datasourceId: selectedId.value,
        ruleVersion: draftVersion.value,
        tables,
        affectedClientIds: [...affectedClientIds.value]
      }),
    (saved) => {
      updateSource(saved)
      dialog.value = undefined
      message.value = '字段规则已保存。'
    }
  )
}

/**
 * 采纳仍待确认的建议，保留已手动复核的规则。
 * @param suggestions 用户显式勾选的字段建议。
 * @returns 无返回值。
 */
function applyAdvice(suggestions: DbAiFieldSuggestion[]): void {
  if (!source.value) return
  let applied = 0
  for (const suggested of suggestions) {
    const field = tableDraft.value
      .find(
        (table) =>
          table.schemaName === suggested.schemaName && table.tableName === suggested.tableName
      )
      ?.fields.find((entry) => entry.columnName === suggested.columnName)
    if (!field || field.mandatoryCredential || field.reviewStatus !== 'pending') continue
    field.action = suggested.action
    field.partialMaskType =
      suggested.action === 'mask_partial' ? (suggested.partialMaskType ?? 'generic') : undefined
    field.reviewStatus = 'confirmed'
    applied += 1
  }
  dirty.value ||= applied > 0
  dialog.value = undefined
  message.value = applied
    ? `已采纳 ${applied} 项建议，请保存规则。`
    : '当前没有可采纳的待确认字段。'
}

/**
 * 使用新密码验证并更换本机凭据。
 * @returns 操作完成后结束的 Promise。
 */
async function rotatePassword(): Promise<void> {
  if (busy.value || !replacementPassword.value) return
  const input = { datasourceId: selectedId.value, password: replacementPassword.value }
  replacementPassword.value = ''
  await run(
    () => api.rotatePassword(input),
    (saved) => {
      updateSource(saved)
      dialog.value = undefined
      message.value = '密码已更新。'
    }
  )
}

/**
 * 关闭当前配置弹窗并释放其中的敏感输入。
 * @returns 无返回值。
 */
function dismissDialog(): void {
  dialog.value = undefined
  replacementPassword.value = ''
  ddl.value = ''
}

/**
 * 打开设置弹窗并清除前一次操作反馈。
 * @param view 要显示的弹窗。
 * @returns 无返回值。
 */
function openDialog(view: Dialog): void {
  issue.value = ''
  dialog.value = view
}

/**
 * 用户确认后删除数据源及其本机配置。
 * @returns 操作完成后结束的 Promise。
 */
async function removeSource(): Promise<void> {
  const current = source.value
  if (!current || busy.value) return
  const accepted = await confirm({
    title: '删除数据源',
    message: `删除「${current.displayName}」的本机配置、凭据及客户端授权？`,
    type: 'danger'
  })
  if (!accepted || selectedId.value !== current.datasourceId) return
  await run(
    () => api.deleteSource({ datasourceId: current.datasourceId }),
    (removed) => {
      if (!removed) {
        issue.value = '该数据源已不存在。'
        return
      }
      sources.value = sources.value.filter((item) => item.datasourceId !== current.datasourceId)
      choose(sources.value[0]?.datasourceId ?? '')
      message.value = '本机数据源配置已删除。'
    }
  )
}

/**
 * 将客户端授权预览固定到当前生效规则版本。
 * @param client 待授权客户端。
 * @returns 无返回值。
 */
function reviewGrant(client: McpClientPublicInfo): void {
  if (!source.value || dirty.value) return
  issue.value = ''
  grant.value = { client, version: source.value.ruleVersion }
}

/**
 * 提交预览后的数据源授权，或撤销该客户端的数据源权限。
 * @param clientId 客户端标识。
 * @param authorized 是否授权。
 * @returns 操作完成后结束的 Promise。
 */
async function setGrant(clientId: string, authorized: boolean): Promise<void> {
  if (!source.value || (authorized && dirty.value)) return
  const ruleVersion = authorized ? grant.value?.version : source.value.ruleVersion
  if (ruleVersion === undefined) return
  const input = { datasourceId: source.value.datasourceId, clientId, authorized, ruleVersion }
  await run(
    () => api.setGrant(input),
    (saved) => {
      updateSource(saved, !authorized && dirty.value)
      grant.value = undefined
      message.value = authorized ? '客户端授权已保存。' : '客户端授权已撤销。'
    }
  )
}

/**
 * 以当前持久规则执行只读试运行，只渲染脱敏响应。
 * @returns 操作完成后结束的 Promise。
 */
async function runTrial(): Promise<void> {
  if (!source.value || busy.value || dirty.value || !trialSql.value.trim()) return
  const datasourceId = source.value.datasourceId
  trialIssue.value = ''
  trialResult.value = undefined
  let params: DbQueryParams | undefined
  try {
    if (trialParams.value.trim()) {
      params = JSON.parse(trialParams.value) as DbQueryParams
      if (params === null || typeof params !== 'object')
        throw new Error('invalid parameter structure')
    }
  } catch {
    trialIssue.value = '请使用 JSON 数组（MySQL）或 JSON 对象（SQL Server）填写绑定参数。'
    return
  }

  busy.value = true
  try {
    const result = await api.trial({ datasourceId, sql: trialSql.value, params })
    if (result.success) trialResult.value = result.data
    else {
      const suggestion = result.errorCode ? diagnosticTips[result.errorCode] : undefined
      trialIssue.value = [result.error, suggestion].filter(Boolean).join(' ')
    }
    await loadRecent(datasourceId)
  } catch {
    trialIssue.value = '无法完成只读试运行，请重试。'
  } finally {
    busy.value = false
  }
}

onMounted(load)
</script>

<template>
  <section class="database-settings" data-testid="mcp-database-settings" aria-label="数据库设置">
    <div class="source-bar">
      <label v-if="sources.length">
        <span>数据源</span>
        <select
          class="select"
          data-testid="db-source-select"
          :value="selectedId"
          :disabled="busy"
          @change="changeSource"
        >
          <option v-for="entry in sources" :key="entry.datasourceId" :value="entry.datasourceId">
            {{ entry.displayName }}
          </option>
        </select>
      </label>
      <p v-else class="empty">
        {{ busy ? '正在读取本机数据源…' : '添加一个只读连接即可开始配置。' }}
      </p>
      <button
        class="btn btn-primary"
        data-testid="db-source-add"
        :disabled="busy || !secureStorage || dirty"
        @click="openDialog('add')"
      >
        添加数据源
      </button>
    </div>
    <p v-if="!secureStorage" class="warning" role="alert">
      系统安全存储不可用，当前无法保存数据库密码。
    </p>
    <p
      v-if="issue && !dialog && !grant"
      class="error"
      role="alert"
      data-testid="db-operation-error"
    >
      {{ issue }}
    </p>
    <p v-if="message" class="status" role="status" data-testid="db-operation-status">
      {{ message }}
    </p>

    <template v-if="source">
      <div class="connection">
        <div>
          <strong>{{ source.engine === 'mysql' ? 'MySQL' : 'SQL Server' }}</strong>
          <code>{{ source.host }}:{{ source.port }} / {{ source.database }}</code>
          <span v-if="!source.enabled" class="warning">已停用</span>
          <p
            data-testid="db-source-status"
            :class="{ warning: source.credentialStatus !== 'ok' || !!source.lastConnectionError }"
          >
            {{ sourceStatus }}
          </p>
        </div>
        <div class="actions">
          <button
            class="btn btn-sm"
            data-testid="db-source-edit"
            :disabled="busy || dirty"
            @click="openDialog('edit')"
          >
            编辑连接
          </button>
          <button
            class="btn btn-sm"
            data-testid="db-rotate-open"
            :disabled="busy || dirty || !secureStorage"
            @click="openDialog('rotate')"
          >
            {{ source.credentialStatus === 'ok' ? '更换密码' : '录入密码' }}
          </button>
          <button class="btn btn-sm btn-danger" :disabled="busy || dirty" @click="removeSource">
            删除
          </button>
        </div>
      </div>

      <section class="section-block">
        <h3>表和字段规则</h3>
        <div class="actions">
          <input
            v-model.trim="tableInput"
            class="input table-input"
            :disabled="busy || dirty"
            data-testid="db-table-name"
            aria-label="筛选对象名称"
            placeholder="对象名称（可选）"
          />
          <button
            class="btn"
            data-testid="db-refresh-structure"
            :disabled="busy || dirty || source.credentialStatus !== 'ok'"
            @click="refreshStructure()"
          >
            读取结构
          </button>
          <button
            class="btn"
            data-testid="db-ddl-open"
            :disabled="busy || dirty || source.credentialStatus !== 'ok'"
            @click="openDialog('ddl')"
          >
            导入 DDL
          </button>
          <button
            class="btn"
            data-testid="db-ai-open"
            :disabled="busy || !persistedPendingFields"
            @click="openDialog('ai')"
          >
            AI 识别字段
          </button>
        </div>
        <p v-if="!tableDraft.length" class="empty">
          读取已授权的对象以配置字段。可直接读取数据库结构。
        </p>
        <DbFieldReviewTable
          :tables="tableDraft"
          :busy="busy"
          @table-changed="changeTable"
          @field-changed="changeField"
        />
        <div v-if="dirty" class="draft-footer">
          <span>字段规则草稿待保存</span>
          <button
            class="btn btn-sm"
            :disabled="busy"
            @click="installDraft(source.tables, source.ruleVersion)"
          >
            放弃草稿
          </button>
          <button
            class="btn btn-sm btn-primary"
            data-testid="db-rules-save"
            :disabled="busy"
            @click="reviewRules"
          >
            保存规则
          </button>
        </div>
      </section>

      <section class="section-block">
        <h3>只读试运行</h3>
        <label class="input-label">
          SELECT 语句
          <textarea
            v-model="trialSql"
            class="input sql"
            data-testid="db-trial-sql"
            rows="3"
            :disabled="busy"
            spellcheck="false"
          />
        </label>
        <label class="input-label">
          绑定参数（可选）
          <input
            v-model="trialParams"
            class="input sql"
            data-testid="db-trial-params"
            :placeholder="
              source.engine === 'mysql' ? '[1]' : '{&quot;status&quot;:&quot;active&quot;}'
            "
            :disabled="busy"
            spellcheck="false"
          />
        </label>
        <div class="actions">
          <button
            class="btn btn-primary"
            data-testid="db-trial-run"
            :disabled="busy || dirty || !trialSql.trim() || source.credentialStatus !== 'ok'"
            @click="runTrial"
          >
            运行只读查询
          </button>
          <small v-if="dirty">试运行使用已保存的字段规则。</small>
        </div>
        <p v-if="trialIssue" role="alert" class="error" data-testid="db-trial-error">
          {{ trialIssue }}
        </p>
        <div v-if="trialResult" class="trial-result" data-testid="db-trial-result">
          <p>
            返回 {{ trialResult.rowCount }} 行<span v-if="trialResult.truncated">，结果已截断</span>
          </p>
          <div class="result-scroll">
            <table>
              <thead>
                <tr>
                  <th v-for="(column, index) in trialResult.columns" :key="index" scope="col">
                    <code>{{ column.name }}</code>
                    <small v-if="trialResult.maskedColumnIndexes.includes(index)">（已脱敏）</small>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, rowIndex) in trialResult.rows" :key="rowIndex">
                  <td v-for="(cell, cellIndex) in row" :key="cellIndex">
                    <code>{{ cell === null ? 'NULL' : String(cell) }}</code>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section class="section-block">
        <h3>客户端授权</h3>
        <p v-if="!clients.length" class="empty">在服务概览中创建独立客户端后即可授权。</p>
        <ul v-else class="client-list">
          <li
            v-for="client in clients"
            :key="client.clientId"
            data-testid="db-client-row"
            :data-client-id="client.clientId"
          >
            <div>
              <strong>{{ client.displayName }}</strong
              ><small>{{ client.enabled ? '' : ' 已禁用' }}</small>
            </div>
            <button
              v-if="source.authorizedClientIds.includes(client.clientId)"
              class="btn btn-sm"
              data-testid="db-grant-revoke"
              :disabled="busy"
              @click="setGrant(client.clientId, false)"
            >
              撤销授权
            </button>
            <button
              v-else
              class="btn btn-sm"
              data-testid="db-grant-review"
              :disabled="busy || dirty || !client.enabled || !source.enabled"
              @click="reviewGrant(client)"
            >
              查看授权范围
            </button>
          </li>
        </ul>
      </section>

      <section class="section-block">
        <div class="section-bar">
          <h3>最近拦截</h3>
          <button class="btn btn-sm" :disabled="busy" @click="loadRecent(selectedId)">
            刷新记录
          </button>
        </div>
        <p v-if="recentIssue" class="error" role="alert">{{ recentIssue }}</p>
        <p v-else-if="!recent.length" class="empty">暂无拦截记录。</p>
        <ul v-else class="block-list">
          <li v-for="entry in recent" :key="entry.id">
            <small>{{ new Date(entry.timestamp).toLocaleString() }}</small>
            <code>{{ entry.errorCode }}</code>
            <span>{{ entry.reason }}</span>
          </li>
        </ul>
      </section>
    </template>

    <DbSourceFormModal
      v-if="dialog === 'add' || dialog === 'edit'"
      :key="dialog"
      :source="dialog === 'edit' ? source : undefined"
      :secure-storage-available="secureStorage"
      @close="dismissDialog"
      @saved="connectionSaved"
    />
    <DbAiAdvisorModal
      v-if="dialog === 'ai' && source"
      :source="source"
      :draft="tableDraft"
      @close="dismissDialog"
      @apply="applyAdvice"
    />
    <DbClientGrantModal
      v-if="grant && source"
      :source="source"
      :client="grant.client"
      :busy="busy"
      :error="issue"
      @confirm="setGrant(grant.client.clientId, true)"
      @close="grant = undefined"
    />

    <BaseDialog
      v-if="dialog === 'rules'"
      visible
      title="确认共享字段规则"
      :close-on-overlay="false"
      :close-on-escape="!busy"
      @close="dismissDialog"
    >
      <div class="preview-notice" data-testid="db-rules-affected-clients">
        <p v-if="affectedClients.length">保存后的字段规则会应用到以下已获授权的客户端。</p>
        <ul v-if="affectedClients.length">
          <li v-for="client in affectedClients" :key="client.clientId">{{ client.displayName }}</li>
        </ul>
        <p v-else>当前没有已获授权的客户端。</p>
        <p v-if="issue" class="error" role="alert">{{ issue }}</p>
      </div>
      <template #footer>
        <button class="btn" :disabled="busy" @click="dismissDialog">取消</button>
        <button
          class="btn btn-primary"
          data-testid="db-rules-confirm"
          :disabled="busy"
          @click="saveRules"
        >
          确认保存
        </button>
      </template>
    </BaseDialog>

    <BaseDialog
      v-if="dialog === 'rotate'"
      visible
      title="重新录入数据库密码"
      :close-on-overlay="false"
      :close-on-escape="!busy"
      @close="dismissDialog"
    >
      <form @submit.prevent="rotatePassword">
        <label class="input-label">
          新密码
          <input
            v-model="replacementPassword"
            type="password"
            class="input"
            data-testid="db-rotate-password"
            autocomplete="new-password"
            :disabled="busy"
            required
          />
        </label>
      </form>
      <p v-if="issue" class="error" role="alert">{{ issue }}</p>
      <template #footer>
        <button class="btn" :disabled="busy" @click="dismissDialog">取消</button>
        <button
          class="btn btn-primary"
          data-testid="db-rotate-confirm"
          :disabled="busy || !replacementPassword"
          @click="rotatePassword"
        >
          测试并保存
        </button>
      </template>
    </BaseDialog>

    <BaseDialog
      v-if="dialog === 'ddl'"
      visible
      title="导入数据定义"
      max-width="650px"
      :close-on-overlay="false"
      :close-on-escape="!busy"
      @close="dismissDialog"
    >
      <div class="ddl-form">
        <p>在本机解析表定义，并与数据库账号实际可读的列匹配。</p>
        <label class="input-label">
          粘贴 DDL
          <textarea
            v-model="ddl"
            class="input sql"
            data-testid="db-ddl-input"
            spellcheck="false"
            rows="5"
            :disabled="busy"
          />
        </label>
        <label class="input-label">
          或选择 .sql 文件
          <input
            type="file"
            accept=".sql,text/plain"
            data-testid="db-ddl-file"
            :disabled="busy"
            @change="selectDdlFile"
          />
        </label>
        <p v-if="issue" class="error" role="alert">{{ issue }}</p>
      </div>
      <template #footer>
        <button class="btn" :disabled="busy" @click="dismissDialog">取消</button>
        <button
          class="btn btn-primary"
          data-testid="db-ddl-parse"
          :disabled="busy || !ddl.trim()"
          @click="refreshStructure(true)"
        >
          解析并比对
        </button>
      </template>
    </BaseDialog>
  </section>
</template>

<style scoped>
.database-settings,
.section-block {
  display: grid;
  gap: 12px;
  min-width: 0;
}

.source-bar,
.section-bar,
.connection,
.actions,
.draft-footer,
.client-list li {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.source-bar,
.section-bar,
.connection,
.client-list li {
  justify-content: space-between;
}

.source-bar label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}

.source-bar select {
  min-width: 140px;
}

.source-bar label > span {
  white-space: nowrap;
}

.connection {
  padding: 10px 12px;
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  background: var(--hover-bg);
  font-size: 13px;
}

.connection code,
.connection span {
  margin-left: 8px;
  overflow-wrap: anywhere;
}

.connection p,
.preview-notice p,
.ddl-form p {
  margin: 5px 0;
}

.section-block {
  padding: 15px 0;
  border-top: 1px solid var(--divider-color);
}

.section-block h3 {
  margin: 0;
  font-size: 15px;
}

.table-input {
  min-width: 110px;
  max-width: 210px;
}

.input-label {
  display: grid;
  gap: 5px;
  font-size: 13px;
}

.input-label .input {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
}

.sql,
.trial-result code {
  font-family: 'IBM Plex Mono', Consolas, monospace;
}

.sql {
  resize: vertical;
}

.draft-footer {
  padding: 8px;
  border-radius: 6px;
  background: var(--hover-bg);
  font-size: 13px;
}

.draft-footer span {
  margin-right: auto;
}

.result-scroll {
  max-height: 300px;
  overflow: auto;
}

.trial-result p {
  margin: 0 0 6px;
  font-size: 13px;
}

.trial-result table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.trial-result th,
.trial-result td {
  padding: 7px;
  border: 1px solid var(--divider-color);
  text-align: left;
  overflow-wrap: anywhere;
}

.trial-result th {
  background: var(--hover-bg);
}

.client-list,
.block-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.client-list li,
.block-list li {
  border-bottom: 1px solid var(--divider-color);
  padding: 7px 0;
  font-size: 13px;
}

.block-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 5px 9px;
}

.ddl-form {
  display: grid;
  gap: 10px;
}

.empty,
.status,
.warning,
.error,
small {
  margin: 0;
  font-size: 12px;
}

.empty,
small {
  color: var(--text-secondary);
}

.warning {
  color: var(--warning-color);
}

.status {
  color: var(--success-color);
}

.error {
  color: var(--danger-color);
}
</style>
