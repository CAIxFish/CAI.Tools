<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import type { AgentAppId, AgentUpdateStatus, AgentUpdatesSnapshot } from '@shared/agentUpdates'

const supported = window.ztools.isWindows()
const snapshot = ref<AgentUpdatesSnapshot | null>(null)
const pending = ref(false)
const error = ref('')
let timer: ReturnType<typeof setInterval> | undefined
let reading = false
let requestNumber = 0

const labels: Record<AgentUpdateStatus, string> = {
  unchecked: '待检查',
  update: '有更新',
  current: '当前渠道无更新',
  'unknown-version': '版本未识别',
  unavailable: '暂时无法检查'
}

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

/**
 * 格式化本机检查时间。
 * @param time 毫秒时间戳。
 * @returns 本地化时间或尚未检查的提示。
 */
function formatTime(time: number | null): string {
  return time ? dateFormat.format(time) : '尚未检查'
}

/**
 * 回读后台检查进度，保留之后触发的手动操作结果。
 * @returns 快照读取后的 Promise。
 */
async function readSnapshot(): Promise<void> {
  if (pending.value || reading) return
  reading = true
  const currentRequest = requestNumber
  try {
    const latest = await window.ztools.internal.getAgentUpdates()
    if (currentRequest === requestNumber) {
      if (!snapshot.value) error.value = ''
      snapshot.value = latest
    }
  } catch {
    if (!snapshot.value) error.value = '读取已安装应用失败，请点击「立即检查」重试。'
  } finally {
    reading = false
  }
}

/**
 * 经宿主触发一次手动扫描及版本检查。
 * @returns 检查完成后的 Promise。
 */
async function checkNow(): Promise<void> {
  requestNumber++
  pending.value = true
  error.value = ''
  try {
    snapshot.value = await window.ztools.internal.checkAgentUpdates()
  } catch {
    error.value = '检查失败，请稍后重试。'
  } finally {
    pending.value = false
  }
}

/**
 * 保存后台检查开关，由主进程回传实际生效状态。
 * @param event 开关输入事件。
 * @returns 设置请求完成后的 Promise。
 */
async function changeAutoCheck(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  requestNumber++
  pending.value = true
  error.value = ''
  try {
    snapshot.value = await window.ztools.internal.setAgentUpdatesAutoCheck(input.checked)
  } catch {
    input.checked = snapshot.value?.autoCheck ?? false
    error.value = '无法保存后台检查设置。'
  } finally {
    pending.value = false
  }
}

/**
 * 将用户交接给厂商的正式更新入口。
 * @param id 用户选中的已识别应用。
 * @returns 系统处理链接请求后的 Promise。
 */
async function openUpdatePage(id: AgentAppId): Promise<void> {
  error.value = ''
  try {
    await window.ztools.internal.openAgentUpdatePage(id)
  } catch {
    error.value = '无法打开更新入口。你也可以在应用内检查更新。'
  }
}

onMounted(
  /**
   * 页面打开期间跟踪后台刷新。
   * @returns 无返回值。
   */
  () => {
    if (!supported) return
    void readSnapshot()
    timer = setInterval(readSnapshot, 5000)
  }
)
onUnmounted(
  /**
   * 撤销页面轮询与尚未完成的状态读取。
   * @returns 无返回值。
   */
  () => {
    clearInterval(timer)
    requestNumber++
  }
)
</script>

<template>
  <div class="agent-updates-panel">
    <h2 class="section-title">AI 应用更新</h2>
    <p v-if="!supported" class="section-desc">目前可在 Windows 上检查已安装 AI 应用的版本。</p>
    <template v-else>
      <div class="agent-preference">
        <div class="setting-label">
          <span id="agent-auto-check">后台检查</span>
          <span class="setting-desc">CAI.Tools 运行期间每 6 小时检查，发现新版时通知你。</span>
        </div>
        <label class="toggle">
          <input
            type="checkbox"
            aria-labelledby="agent-auto-check"
            :checked="snapshot?.autoCheck ?? false"
            :disabled="!snapshot || pending"
            @change="changeAutoCheck"
          />
          <span class="toggle-slider"></span>
        </label>
      </div>
      <div class="agent-toolbar">
        <span role="status">{{
          snapshot?.lastAttempt ? '上次检查 ' + formatTime(snapshot.lastAttempt) : '尚未检查更新'
        }}</span>
        <button
          type="button"
          class="btn btn-primary btn-sm"
          :disabled="pending || snapshot?.checking"
          @click="checkNow"
        >
          {{ pending || snapshot?.checking ? '正在检查…' : '立即检查' }}
        </button>
      </div>
      <p v-if="error" class="agent-warning" role="alert">{{ error }}</p>
      <p v-if="snapshot?.inventoryWarning" class="agent-warning" role="status">
        部分安装信息暂时无法读取，可以稍后重试。
      </p>
      <p v-if="!snapshot && !error" class="agent-empty" role="status">正在读取已安装的应用…</p>
      <p
        v-else-if="snapshot && !snapshot.rows.length && !snapshot.inventoryWarning"
        class="agent-empty"
      >
        没有检测到受支持的 AI 应用。
      </p>
      <ul v-else-if="snapshot?.rows.length" class="agent-rows" aria-label="已识别的 AI 应用">
        <li v-for="app in snapshot.rows" :key="app.id" class="agent-row">
          <div class="agent-details">
            <div class="agent-title">
              <strong>{{ app.name }}</strong>
              <span class="agent-channel">{{ app.channel }}</span>
            </div>
            <div class="agent-versions">
              <span>已安装 {{ app.installedVersion ?? '未知' }}</span>
              <span v-if="app.status === 'update' && app.availableVersion">
                {{ app.id === 'chatgpt' ? '官网已发布' : '可用版本' }} {{ app.availableVersion }}
              </span>
            </div>
            <span v-if="app.lastSuccessfulCheck" class="agent-checked"
              >上次确认 {{ formatTime(app.lastSuccessfulCheck) }}</span
            >
          </div>
          <div class="agent-actions">
            <span class="agent-status" :class="{ 'has-update': app.status === 'update' }">{{
              labels[app.status]
            }}</span>
            <button
              v-if="app.status !== 'current'"
              type="button"
              class="btn btn-sm"
              @click="openUpdatePage(app.id)"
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
  </div>
</template>

<style scoped>
.agent-updates-panel {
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

.agent-preference {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 12px;
}

.agent-preference .toggle {
  flex: 0 0 44px;
}

.agent-preference .toggle input:focus-visible + .toggle-slider {
  outline: 2px solid var(--primary-color);
  outline-offset: 2px;
}

.setting-label {
  display: grid;
  gap: 2px;
  font-size: 14px;
}

.setting-desc,
.section-desc {
  color: var(--text-secondary);
  font-size: 12px;
}

.agent-toolbar,
.agent-row,
.agent-title,
.agent-versions,
.agent-actions {
  display: flex;
  align-items: center;
  gap: 0.65rem;
}

.agent-toolbar,
.agent-row {
  justify-content: space-between;
}

.agent-toolbar {
  margin-bottom: 8px;
  font-size: 0.85rem;
}

.agent-rows {
  margin: 0;
  padding: 0;
  list-style: none;
}

.agent-row {
  padding: 9px 0;
  border-top: 1px solid var(--border-color);
  flex-wrap: wrap;
  line-height: 1.35;
}

.agent-title,
.agent-versions,
.agent-actions {
  flex-wrap: wrap;
}

.agent-channel,
.agent-checked,
.agent-versions,
.agent-empty {
  color: var(--text-secondary);
  font-size: 0.82rem;
}

.agent-versions {
  margin: 3px 0;
  font-variant-numeric: tabular-nums;
}

.agent-status {
  font-size: 0.84rem;
}

.agent-status.has-update {
  color: var(--primary-color);
  font-weight: 650;
}

.agent-warning {
  color: var(--text-secondary);
  font-size: 0.85rem;
  margin: 0.65rem 0;
}
</style>
