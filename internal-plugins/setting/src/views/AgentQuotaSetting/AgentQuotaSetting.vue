<script setup lang="ts">
import { onMounted, onUnmounted, reactive, ref } from 'vue'
import {
  AGENT_QUOTA_APP_IDS,
  AGENT_QUOTA_PROVIDERS,
  type AgentQuotaAction,
  type AgentQuotaId,
  type AgentQuotaState
} from '@shared/agentQuota'
import type { AgentAppId, AgentUpdatesSnapshot } from '@shared/agentUpdates'
import AgentVersionRows from '../AgentUpdatesSetting/AgentVersionRows.vue'

defineProps<{ updates: AgentUpdatesSnapshot | null; versionSupported: boolean }>()
defineEmits<{ openUpdate: [id: AgentAppId] }>()

interface QuotaCard {
  id: AgentQuotaId
  name: string
  state: AgentQuotaState
  pending: boolean
  error: string
}

const cards = reactive<QuotaCard[]>(
  (Object.keys(AGENT_QUOTA_PROVIDERS) as AgentQuotaId[]).map((id) => ({
    id,
    name: AGENT_QUOTA_PROVIDERS[id].name,
    state: { status: 'idle', reading: null },
    pending: false,
    error: ''
  }))
)
const statuses: Record<AgentQuotaState['status'], string> = {
  idle: '尚未查询',
  connecting: '正在连接，请在打开的浏览器中完成授权。',
  checking: '正在查询额度…',
  ready: '已获取额度',
  'sign-in-required': '请先登录或重新授权。',
  prerequisite: '请先完成客户端配置。',
  unavailable: '暂时无法查询额度，请重试。'
}
const time = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit'
})
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined
let clockTimer: ReturnType<typeof setInterval> | undefined
let passiveSyncTimer: ReturnType<typeof setInterval> | undefined

/**
 * 计算并格式化距离额度重置的实时倒计时文案。
 * @param expiresAt 重置目标毫秒时间戳。
 * @param current 当前本地毫秒时间戳。
 * @returns 可读倒计时，已到点时返回明确提示。
 */
function formatCountdown(expiresAt: number, current: number): string {
  const remainingMs = expiresAt - current
  if (remainingMs <= 0) return '已到重置时间'
  const totalMinutes = Math.ceil(remainingMs / 60_000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days} 天 ${hours} 小时后`
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟后`
  return `${minutes} 分钟后`
}

/**
 * 判断当前卡片的宿主操作是否仍在进行。
 * @param card 额度卡片。
 * @returns 是否显示取消操作并继续回读进度。
 */
function isBusy(card: QuotaCard): boolean {
  return card.state.status === 'connecting' || card.state.status === 'checking'
}

/**
 * 提交一笔设置请求或回读后台进度。
 * @param card 当前供应商卡片。
 * @param action 用户操作或状态回读。
 * @returns 状态显示更新后的 Promise。
 */
async function request(card: QuotaCard, action: AgentQuotaAction): Promise<void> {
  if (card.pending) return

  // 每家独立串行提交，避免轮询覆盖更新或取消的结果。
  card.pending = true
  card.error = ''
  try {
    card.state = await window.ztools.internal.agentQuota(card.id, action)
  } catch {
    card.error = '操作未完成，请重试。'
  } finally {
    card.pending = false
  }
}

onMounted(
  /**
   * 回读仍在运行的授权，并在页面打开期间驱动倒计时与 Antigravity 被动快照同步。
   * @returns 无返回值。
   */
  () => {
    cards.forEach((card) => void request(card, 'inspect'))
    timer = setInterval(() => {
      cards.forEach((card) => {
        if (isBusy(card)) void request(card, 'inspect')
      })
    }, 800)
    clockTimer = setInterval(() => {
      now.value = Date.now()
    }, 30_000)
    passiveSyncTimer = setInterval(() => {
      const antigravity = cards.find((card) => card.id === 'antigravity')
      if (antigravity && !isBusy(antigravity)) void request(antigravity, 'inspect')
    }, 10_000)
  }
)

onUnmounted(
  /**
   * 停止设置页轮询与本地倒计时，浏览器授权由宿主继续处理。
   * @returns 无返回值。
   */
  () => {
    clearInterval(timer)
    clearInterval(clockTimer)
    clearInterval(passiveSyncTimer)
  }
)
</script>

<template>
  <section class="agent-quota" aria-labelledby="agent-quota-title">
    <h2 id="agent-quota-title" class="section-title">额度查询</h2>
    <div class="quota-grid">
      <section
        v-for="card in cards"
        :key="card.id"
        class="quota-card"
        :aria-labelledby="`${card.id}-quota-title`"
        :data-provider="card.id"
      >
        <header class="quota-header">
          <h3 :id="`${card.id}-quota-title`">{{ card.name }}</h3>
          <span v-if="card.state.reading" class="quota-time">
            上次查询 {{ time.format(card.state.reading.checkedAt) }}
          </span>
        </header>
        <p
          v-if="card.state.status !== 'ready' || card.state.message"
          class="quota-status"
          role="status"
        >
          {{
            card.state.message ||
            (card.id === 'deepseek-harness' && card.state.status === 'connecting'
              ? '正在连接 Harness…'
              : statuses[card.state.status])
          }}
        </p>
        <p
          v-if="card.id === 'deepseek-harness' && card.state.status === 'idle'"
          class="quota-status"
        >
          首次连接会安装只读余额插件。请先退出 Harness。
        </p>

        <dl
          v-if="card.state.reading?.metrics.length"
          class="quota-metrics"
          :aria-label="`${card.name} 额度`"
        >
          <div
            v-for="(metric, index) in card.state.reading.metrics"
            :key="index"
            class="quota-metric"
          >
            <dt>{{ metric.label }}</dt>
            <dd>
              <strong v-if="metric.unlimited">不限量</strong>
              <strong v-else-if="metric.remaining !== undefined">
                {{ metric.remaining }} {{ metric.unit }}
              </strong>
              <span v-if="metric.used !== undefined">
                已用 {{ metric.used
                }}<template v-if="metric.total !== undefined"> / {{ metric.total }}</template>
                {{ metric.unit }}
              </span>
              <span v-else-if="metric.total !== undefined"
                >总量 {{ metric.total }} {{ metric.unit }}</span
              >
              <span v-if="metric.expiresAt">
                {{ card.id === 'codex' || card.id === 'antigravity' ? '重置' : '到期' }}
                {{ time.format(metric.expiresAt) }}
                <template v-if="card.id === 'codex' || card.id === 'antigravity'">
                  （{{ formatCountdown(metric.expiresAt, now) }}）
                </template>
              </span>
            </dd>
          </div>
        </dl>

        <p v-if="card.error" role="alert" class="quota-error">{{ card.error }}</p>
        <div class="quota-actions">
          <button
            v-if="isBusy(card)"
            type="button"
            class="btn btn-sm"
            :disabled="card.pending"
            @click="request(card, 'cancel')"
          >
            取消
          </button>
          <template v-else>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              :disabled="card.pending"
              @click="request(card, 'refresh')"
            >
              查询额度
            </button>
            <button
              v-if="card.id !== 'codex' && card.id !== 'antigravity'"
              type="button"
              class="btn btn-sm"
              :disabled="card.pending"
              @click="request(card, 'connect')"
            >
              {{
                card.id === 'deepseek-harness'
                  ? '连接 Harness'
                  : card.state.reading
                    ? '重新授权'
                    : '在浏览器授权'
              }}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              :disabled="card.pending"
              @click="request(card, 'open-official')"
            >
              官网用量
            </button>
            <button
              v-if="
                (card.id === 'trae-cn' || card.id === 'qoder' || card.id === 'antigravity') &&
                card.state.status !== 'idle'
              "
              type="button"
              class="btn btn-sm"
              :disabled="card.pending"
              @click="request(card, 'disconnect')"
            >
              {{ card.id === 'antigravity' ? '移除桥接' : '清除授权' }}
            </button>
          </template>
        </div>
        <div v-if="versionSupported" class="quota-versions" :aria-label="`${card.name} 版本`">
          <h4>客户端版本</h4>
          <AgentVersionRows
            v-if="updates?.rows.some((row) => AGENT_QUOTA_APP_IDS[card.id].includes(row.id))"
            :rows="updates.rows.filter((row) => AGENT_QUOTA_APP_IDS[card.id].includes(row.id))"
            @open="$emit('openUpdate', $event)"
          />
          <p v-else class="quota-status">
            {{
              !updates
                ? '正在读取安装信息…'
                : updates.inventoryWarning
                  ? '暂无可读的安装信息'
                  : '未检测到客户端'
            }}
          </p>
        </div>
      </section>
    </div>
  </section>
</template>

<style scoped>
.section-title {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-color);
}

.quota-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  gap: 10px;
  align-items: start;
}

.quota-card {
  min-width: 0;
  border: 1px solid var(--border-color);
  border-radius: 8px;
  padding: 12px;
}

.quota-header,
.quota-actions {
  display: flex;
  align-items: baseline;
  gap: 6px 10px;
  flex-wrap: wrap;
}

.quota-header {
  justify-content: space-between;
}

.quota-header h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.quota-time,
.quota-status,
.quota-metric dd span {
  color: var(--text-secondary);
  font-size: 12px;
}

.quota-status,
.quota-error {
  margin: 5px 0 0;
  line-height: 1.45;
}

.quota-error {
  color: var(--text-color);
  font-size: 12px;
}

.quota-metrics {
  margin: 8px 0 0;
  font-size: 13px;
}

.quota-metric {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 6px 16px;
  border-top: 1px solid var(--border-color);
  padding: 5px 0;
}

.quota-metric dd {
  display: grid;
  gap: 2px;
  margin: 0;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.quota-metric strong {
  font-size: 14px;
  font-weight: 650;
}

.quota-actions {
  margin-top: 10px;
}

.quota-versions {
  border-top: 1px solid var(--border-color);
  margin-top: 10px;
  padding-top: 7px;
}

.quota-versions h4 {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
}
</style>
