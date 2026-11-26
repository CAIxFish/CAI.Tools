<script setup lang="ts">
import type { AgentAppId, AgentUpdateRow, AgentUpdateStatus } from '@shared/agentUpdates'

defineProps<{ rows: AgentUpdateRow[] }>()
defineEmits<{ open: [id: AgentAppId] }>()

const labels: Record<AgentUpdateStatus, string> = {
  unchecked: '待检查',
  update: '有更新',
  current: '当前渠道无更新',
  'unknown-version': '版本未识别',
  unavailable: '暂时无法检查'
}
const format = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
</script>

<template>
  <ul class="version-rows">
    <li v-for="app in rows" :key="app.id" class="version-row" :data-app="app.id">
      <div class="version-details">
        <div class="version-title">
          <strong>{{ app.name }}</strong>
          <span>{{ app.channel }}</span>
        </div>
        <div class="version-numbers">
          <span>已安装 {{ app.installedVersion ?? '未知' }}</span>
          <span v-if="app.status === 'update' && app.availableVersion">
            {{ app.id === 'chatgpt' ? '官网已发布' : '可用版本' }} {{ app.availableVersion }}
          </span>
        </div>
        <span v-if="app.lastSuccessfulCheck" class="version-checked">
          上次确认 {{ format.format(app.lastSuccessfulCheck) }}
        </span>
      </div>
      <div class="version-actions">
        <span :class="{ 'has-update': app.status === 'update' }">{{ labels[app.status] }}</span>
        <button
          v-if="app.status !== 'current'"
          type="button"
          class="btn btn-sm"
          @click="$emit('open', app.id)"
        >
          {{
            app.id === 'chatgpt' || app.id === 'chatgpt-classic'
              ? '打开 Microsoft Store'
              : '前往官方更新页'
          }}
        </button>
      </div>
    </li>
  </ul>
</template>

<style scoped>
.version-rows {
  margin: 0;
  padding: 0;
  list-style: none;
}

.version-row,
.version-title,
.version-numbers,
.version-actions {
  display: flex;
  align-items: baseline;
  gap: 6px 10px;
  flex-wrap: wrap;
}

.version-row {
  justify-content: space-between;
  padding: 7px 0;
  font-size: 12px;
  border-top: 1px solid var(--border-color);
}

.version-row:first-child {
  border-top: 0;
}

.version-numbers,
.version-title span,
.version-checked {
  color: var(--text-secondary);
}

.version-numbers {
  font-variant-numeric: tabular-nums;
}

.has-update {
  color: var(--primary-color);
  font-weight: 650;
}
</style>
