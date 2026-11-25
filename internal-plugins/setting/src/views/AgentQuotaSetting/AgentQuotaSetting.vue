<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { TraeQuotaAction, TraeQuotaState } from '@shared/traeQuota'

const state = ref<TraeQuotaState>({ status: 'idle', quota: null })
const pending = ref<TraeQuotaAction | null>(null)
const error = ref('')
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 })
const date = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit'
})

const statusMessage = computed(() => {
  if (pending.value === 'connect' || state.value.status === 'connecting') {
    return '请在打开的 TRAE CN 窗口登录并进入「用量管理」。'
  }
  if (pending.value === 'refresh' || state.value.status === 'checking') return '正在查询积分…'
  if (state.value.status === 'sign-in-required') return '登录已失效，请重新登录 TRAE CN。'
  if (state.value.status === 'unavailable') return '暂时查不到积分，可以重试或打开官网查看。'
  if (state.value.quota) return `查询于 ${date.format(state.value.quota.checkedAt)}`
  return '连接 TRAE CN 后可查看个人账号的积分。'
})

/**
 * 运行可信宿主的积分操作，避免重复提交并显示本轮结果。
 * @param action 用户选择的积分操作。
 * @returns 操作完成后的 Promise。
 */
async function run(action: TraeQuotaAction): Promise<void> {
  if (pending.value) return
  pending.value = action
  error.value = ''
  try {
    state.value = await window.ztools.internal.traeQuota(action)
  } catch {
    error.value = '操作未完成，请重试。'
  } finally {
    pending.value = null
  }
}

onMounted(() => void run('inspect'))
</script>

<template>
  <div class="agent-quota">
    <h2 class="section-title">AI 应用额度</h2>
    <section class="quota-card" aria-labelledby="trae-quota-title">
      <header class="quota-header">
        <div>
          <h3 id="trae-quota-title">TRAE CN</h3>
          <p class="quota-status" role="status">{{ statusMessage }}</p>
        </div>
        <div v-if="state.quota" class="quota-balance" aria-label="可用积分">
          <strong>{{ number.format(state.quota.remaining) }}</strong>
          <span>可用积分</span>
        </div>
      </header>

      <table v-if="state.quota?.packs.length" class="quota-packs" aria-label="可用积分包">
        <thead>
          <tr>
            <th scope="col">积分来源</th>
            <th scope="col">剩余</th>
            <th scope="col">到期时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(pack, index) in state.quota.packs" :key="index">
            <td>{{ pack.name }}</td>
            <td>{{ number.format(pack.remaining) }}</td>
            <td>{{ pack.expiresAt ? date.format(pack.expiresAt) : '未提供' }}</td>
          </tr>
        </tbody>
      </table>

      <p v-if="error" role="alert" class="quota-error">{{ error }}</p>
      <footer class="quota-actions">
        <button
          v-if="state.status === 'ready' || state.status === 'unavailable'"
          type="button"
          class="btn btn-primary btn-sm"
          :disabled="pending !== null"
          @click="run('refresh')"
        >
          刷新
        </button>
        <button
          v-if="state.status !== 'ready'"
          type="button"
          class="btn btn-sm"
          :class="{ 'btn-primary': state.status !== 'unavailable' }"
          :disabled="pending !== null"
          @click="run('connect')"
        >
          登录 TRAE CN
        </button>
        <button
          type="button"
          class="btn btn-sm"
          :disabled="pending !== null"
          @click="run('open-official')"
        >
          打开官方用量
        </button>
        <button
          type="button"
          class="btn btn-sm quota-disconnect"
          :disabled="pending !== null"
          @click="run('disconnect')"
        >
          {{ state.status === 'ready' ? '断开连接' : '清除登录状态' }}
        </button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.agent-quota {
  height: 100%;
  box-sizing: border-box;
  overflow: auto;
  padding: 18px 20px;
  background: var(--bg-color);
}

.section-title {
  margin: 0 0 14px;
  font-size: 20px;
  font-weight: 600;
  color: var(--text-color);
}

.quota-card {
  border: 1px solid var(--border-color);
  border-radius: 10px;
  padding: 16px;
}

.quota-header,
.quota-actions {
  display: flex;
  align-items: flex-start;
  gap: 10px 16px;
  flex-wrap: wrap;
}

.quota-header {
  justify-content: space-between;
  align-items: center;
}

.quota-header h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.quota-status,
.quota-balance span {
  color: var(--text-secondary);
  font-size: 12px;
}

.quota-status {
  margin: 6px 0 0;
}

.quota-balance {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.quota-balance strong {
  font-size: 24px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}

.quota-packs {
  width: 100%;
  margin-top: 14px;
  border-collapse: collapse;
  font-size: 13px;
}

.quota-packs th,
.quota-packs td {
  padding: 8px 8px 8px 0;
  border-bottom: 1px solid var(--border-color);
  text-align: left;
}

.quota-packs th {
  font-weight: 500;
  color: var(--text-secondary);
}

.quota-packs td:not(:first-child) {
  font-variant-numeric: tabular-nums;
}

.quota-actions {
  margin-top: 16px;
}

.quota-disconnect {
  margin-left: auto;
}

.quota-error {
  margin: 10px 0 0;
  font-size: 13px;
}
</style>
