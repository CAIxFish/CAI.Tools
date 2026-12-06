<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import { BaseDialog } from '@/components'
import type { DbEngine, DbSourceConfig } from '@shared/mcp/mcpDbTypes'

const props = defineProps<{ source?: DbSourceConfig; secureStorageAvailable: boolean }>()
const emit = defineEmits<{ close: []; saved: [source: DbSourceConfig] }>()

const draft = reactive({
  displayName: props.source?.displayName ?? '',
  engine: props.source?.engine ?? ('mysql' as DbEngine),
  host: props.source?.host ?? '',
  port: props.source?.port,
  database: props.source?.database ?? '',
  username: props.source?.username ?? '',
  tlsEnabled: props.source?.tlsEnabled ?? true,
  caCertPem: props.source?.caCertPem ?? '',
  enabled: props.source?.enabled ?? true
})
const password = ref('')
const form = ref<HTMLFormElement>()
const busy = ref(false)
const connectionMessage = ref('')
const connectionFailed = ref(false)
const loopback = computed(() =>
  ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(draft.host.trim().toLowerCase())
)
const defaultPort = computed(() => (draft.engine === 'mysql' ? 3306 : 1433))
const showPassword = computed(() => {
  const source = props.source
  return (
    !source ||
    source.engine !== draft.engine ||
    source.host !== draft.host ||
    source.port !== (Number(draft.port) || defaultPort.value) ||
    source.database !== draft.database ||
    source.username !== draft.username ||
    source.tlsEnabled !== (!loopback.value || draft.tlsEnabled) ||
    (source.caCertPem ?? '') !== draft.caCertPem.trim()
  )
})

const connectionErrors: Record<string, string> = {
  network: '无法连接数据库。请核对主机、端口和网络。',
  certificate: '证书校验失败。请核对证书名称和 CA。',
  authentication: '账号验证失败。请核对只读账号和密码。',
  permission: '账号缺少选定对象的读取权限。',
  object_permission: '账号缺少选定对象的读取权限。',
  unknown: '连接测试失败。请核对连接配置。'
}

watch(loopback, (allowed) => {
  if (!allowed) draft.tlsEnabled = true
})
watch(showPassword, (shown) => {
  if (!shown) password.value = ''
})

/**
 * 用当前表单测试或保存来源，并在捕获值后立即清空密码输入。
 * @param mode 当前发起的连接操作。
 * @returns 操作完成后结束的 Promise。
 */
async function submit(mode: 'test' | 'save'): Promise<void> {
  if (busy.value || !form.value?.reportValidity()) return
  const input = {
    ...draft,
    datasourceId: props.source?.datasourceId,
    port: Number(draft.port) || undefined,
    password: password.value || undefined,
    tlsEnabled: !loopback.value || draft.tlsEnabled
  }
  password.value = ''
  connectionMessage.value = ''
  busy.value = true
  try {
    const db = window.ztools.internal.mcpDb
    if (mode === 'test') {
      const result = await db.testConnection(input)
      connectionFailed.value = !result.success || !result.data.ok
      connectionMessage.value = !result.success
        ? result.error
        : result.data.ok
          ? '连接测试通过。'
          : (connectionErrors[result.data.kind ?? 'unknown'] ?? connectionErrors.unknown)
    } else {
      const result = await db.save(input)
      if (result.success) emit('saved', result.data)
      else {
        connectionFailed.value = true
        connectionMessage.value = result.error
      }
    }
  } catch {
    connectionFailed.value = true
    connectionMessage.value = '无法完成操作，请重试。'
  } finally {
    busy.value = false
  }
}

/**
 * 结束编辑并清空未提交的密码。
 * @returns 无返回值。
 */
function close(): void {
  password.value = ''
  emit('close')
}
</script>

<template>
  <BaseDialog
    visible
    :title="source ? '编辑数据库连接' : '添加数据库连接'"
    max-width="620px"
    :close-on-overlay="false"
    :close-on-escape="!busy"
    @close="close"
  >
    <form ref="form" class="source-form" @submit.prevent="submit('save')">
      <fieldset :disabled="busy">
        <label
          >数据源名称<input
            v-model.trim="draft.displayName"
            class="input"
            data-testid="db-source-name"
            required
            maxlength="120"
        /></label>
        <label>
          数据库引擎
          <select v-model="draft.engine" class="select" data-testid="db-source-engine">
            <option value="mysql">MySQL</option>
            <option value="mssql">SQL Server</option>
          </select>
        </label>
        <label
          >主机<input
            v-model.trim="draft.host"
            class="input"
            data-testid="db-source-host"
            required
            placeholder="db.example.com"
        /></label>
        <label>
          端口
          <input
            v-model.number="draft.port"
            type="number"
            class="input"
            data-testid="db-source-port"
            :placeholder="String(defaultPort)"
            min="1"
            max="65535"
          />
        </label>
        <label
          >数据库名称<input
            v-model.trim="draft.database"
            class="input"
            data-testid="db-source-database"
            required
        /></label>
        <label
          >只读账号<input
            v-model.trim="draft.username"
            class="input"
            data-testid="db-source-username"
            required
            autocomplete="off"
        /></label>
        <label v-if="showPassword" class="wide">
          {{ source ? '重新输入数据库密码' : '数据库密码' }}
          <input
            v-model="password"
            type="password"
            class="input"
            data-testid="db-source-password"
            autocomplete="new-password"
            required
            :disabled="!secureStorageAvailable"
          />
        </label>
        <p v-else class="wide field-note" data-testid="db-password-status">
          {{
            source?.credentialStatus === 'ok'
              ? '密码已保存在本机。可在数据源上更换密码。'
              : '本机凭据不可用，请在数据源上重新录入密码。'
          }}
        </p>
        <label v-if="loopback" class="wide inline">
          <input v-model="draft.tlsEnabled" type="checkbox" data-testid="db-source-tls" />
          校验证书并通过 TLS 连接
        </label>
        <p v-else class="wide field-note">远程连接使用 TLS 并校验证书和主机名。</p>
        <details v-if="draft.tlsEnabled" class="wide">
          <summary>自定义 CA 证书（可选）</summary>
          <label>
            CA 证书（PEM）
            <textarea
              v-model.trim="draft.caCertPem"
              class="input"
              data-testid="db-source-ca"
              rows="3"
              spellcheck="false"
            />
          </label>
        </details>
        <label class="wide inline">
          <input v-model="draft.enabled" type="checkbox" />
          启用数据源
        </label>
      </fieldset>
      <p v-if="!secureStorageAvailable" role="alert" class="error-note">
        系统安全存储不可用，当前无法保存数据库密码。
      </p>
      <p
        v-if="connectionMessage"
        role="status"
        data-testid="db-connection-status"
        :class="{ 'error-note': connectionFailed }"
      >
        {{ connectionMessage }}
      </p>
    </form>
    <template #footer>
      <button class="btn" :disabled="busy" @click="close">取消</button>
      <button
        class="btn"
        data-testid="db-test-connection"
        :disabled="busy || (!secureStorageAvailable && showPassword)"
        @click="submit('test')"
      >
        测试连接
      </button>
      <button
        class="btn btn-primary"
        data-testid="db-source-save"
        :disabled="busy || (!secureStorageAvailable && showPassword)"
        @click="submit('save')"
      >
        {{ busy ? '处理中…' : '保存连接' }}
      </button>
    </template>
  </BaseDialog>
</template>

<style scoped>
.source-form {
  max-height: 56vh;
  overflow: auto;
}

fieldset {
  min-width: 0;
  margin: 0;
  padding: 0 2px;
  border: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

label {
  display: grid;
  gap: 5px;
  font-size: 13px;
}

.input,
.select {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
}

.wide {
  grid-column: 1 / -1;
}

.inline {
  display: flex;
  align-items: center;
  gap: 8px;
}

.field-note {
  margin: 0;
  color: var(--text-secondary);
  font-size: 12px;
}

details label {
  margin-top: 8px;
}

.error-note {
  color: var(--danger-color);
}
</style>
