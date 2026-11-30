<script setup lang="ts">
import { computed } from 'vue'
import { BaseDialog } from '@/components'
import type { DbSourceConfig } from '@shared/mcp/mcpDbTypes'
import type { McpClientPublicInfo } from '@shared/mcp/mcpTypes'

const props = defineProps<{
  source: DbSourceConfig
  client: McpClientPublicInfo
  busy: boolean
  error?: string
}>()
const emit = defineEmits<{ close: []; confirm: [] }>()

const objects = computed(() =>
  props.source.tables
    .filter((table) => table.enabled && !table.staleReason)
    .map((table) => {
      const fields = table.fields.filter(
        (field) =>
          field.reviewStatus === 'confirmed' &&
          !field.mandatoryCredential &&
          field.action !== 'deny'
      )
      return {
        name: table.schemaName ? `${table.schemaName}.${table.tableName}` : table.tableName,
        unmasked: fields.filter((field) => field.action === 'allow'),
        masked: fields.filter((field) => field.action !== 'allow')
      }
    })
    .filter((table) => table.unmasked.length || table.masked.length)
)
</script>

<template>
  <BaseDialog
    visible
    title="确认数据源授权"
    max-width="580px"
    :close-on-overlay="false"
    :close-on-escape="!busy"
    @close="emit('close')"
  >
    <div class="grant-preview" data-testid="db-grant-preview">
      <p>
        将 <strong>{{ source.displayName }}</strong> 的以下读取范围授权给
        <strong>{{ client.displayName }}</strong
        >。
      </p>
      <section v-for="table in objects" :key="table.name">
        <strong
          ><code>{{ table.name }}</code></strong
        >
        <dl>
          <dt>原样返回</dt>
          <dd>{{ table.unmasked.map((field) => field.columnName).join('、') || '无' }}</dd>
          <dt>脱敏返回</dt>
          <dd>
            {{
              table.masked
                .map(
                  (field) =>
                    `${field.columnName}（${field.action === 'mask_full' ? '遮盖' : '部分掩码'}）`
                )
                .join('、') || '无'
            }}
          </dd>
        </dl>
      </section>
      <p v-if="!objects.length" role="status">当前没有已确认的可读字段。请先保存表和字段规则。</p>
      <p class="grant-note">客户端还需在服务概览中启用相应数据库工具的权限。</p>
      <p v-if="error" role="alert" class="grant-error">{{ error }}</p>
    </div>
    <template #footer>
      <button class="btn" :disabled="busy" @click="emit('close')">取消</button>
      <button
        class="btn btn-primary"
        data-testid="db-grant-confirm"
        :disabled="busy || !objects.length"
        @click="emit('confirm')"
      >
        确认授权
      </button>
    </template>
  </BaseDialog>
</template>

<style scoped>
.grant-preview {
  max-height: 55vh;
  overflow: auto;
  font-size: 13px;
}

.grant-preview p {
  margin: 0 0 10px;
}

.grant-preview section {
  padding: 10px 0;
  border-top: 1px solid var(--divider-color);
}

dl {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 4px 12px;
  margin: 7px 0 0;
}

dt,
.grant-note {
  color: var(--text-secondary);
}

.grant-error {
  color: var(--danger-color);
}

dd {
  margin: 0;
  overflow-wrap: anywhere;
}
</style>
