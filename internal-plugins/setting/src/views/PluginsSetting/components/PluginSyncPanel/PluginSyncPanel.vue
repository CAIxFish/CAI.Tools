<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { DetailPanel, useToast } from '@/components'
import {
  DEFAULT_PLUGIN_SYNC_INTERVAL_MINUTES,
  DEFAULT_PLUGIN_SYNC_PORT,
  MAX_PLUGIN_SYNC_INTERVAL_MINUTES,
  MAX_PLUGIN_SYNC_PORT,
  MIN_PLUGIN_SYNC_INTERVAL_MINUTES,
  MIN_PLUGIN_SYNC_PORT,
  type ApplyPluginSyncChangesResult,
  type PluginSyncDiffItem,
  type PluginSyncPeerInfo,
  type PluginSyncSnapshot
} from '@shared/pluginSync'

const props = defineProps<{
  snapshot: PluginSyncSnapshot | null
}>()

const emit = defineEmits<{
  (e: 'back'): void
  (e: 'snapshot-updated', snapshot: PluginSyncSnapshot): void
  (e: 'applied', result: ApplyPluginSyncChangesResult): void
}>()

const { success, error, warning, info } = useToast()

const deviceNameInput = ref('')
const passphraseInput = ref('')
const showPassphrase = ref(false)
const portInput = ref<number>(DEFAULT_PLUGIN_SYNC_PORT)
const intervalInput = ref<number>(DEFAULT_PLUGIN_SYNC_INTERVAL_MINUTES)
const manualPeerInput = ref('')

const isSaving = ref(false)
const isChecking = ref(false)
const isApplying = ref(false)
const selectedKeys = ref<Set<string>>(new Set())
const lastApplyResults = ref<ApplyPluginSyncChangesResult['results']>([])

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

/**
 * 为单条差异项生成唯一选择键。
 * @param item 差异项对象。
 * @returns 唯一键字符串。
 */
function getDiffKey(item: PluginSyncDiffItem): string {
  return `${item.action}:${item.name}`
}

/**
 * 格式化时间用于界面展示。
 * @param value 毫秒时间戳或 ISO 字符串。
 * @returns 本地化时间文本。
 */
function formatTime(value: number | string | null | undefined): string {
  if (!value) return '尚未检查'
  const date = typeof value === 'number' ? new Date(value) : new Date(value)
  if (Number.isNaN(date.getTime())) return '未知时间'
  return dateFormat.format(date)
}

/**
 * 返回操作类型的中文标签。
 * @param action 差异操作类型。
 * @returns 中文标签。
 */
function getActionLabel(action: PluginSyncDiffItem['action']): string {
  return action === 'install' ? '新增' : '更新'
}

/**
 * 返回插件同步时的安装包获取渠道说明。
 * @param source 插件来源渠道。
 * @returns 渠道展示文本。
 */
function getSourceLabel(source: PluginSyncDiffItem['source']): string {
  if (source === 'npm') return 'npm 在线安装'
  if (source === 'local') return '局域网直传安装包'
  return '插件市场在线安装'
}

// 同步快照字段到本页表单，并按新变更指纹重置勾选列表。
watch(
  () => props.snapshot,
  (next, prev) => {
    if (!next) return
    if (!isSaving.value) {
      deviceNameInput.value = next.config.deviceName
      passphraseInput.value = next.config.syncPassphrase
      portInput.value = next.config.port
      intervalInput.value = next.config.intervalMinutes
    }
    if (next.diffFingerprint !== prev?.diffFingerprint) {
      const defaults = new Set<string>()
      for (const item of next.pendingChanges) {
        if (item.canApply) {
          defaults.add(getDiffKey(item))
        }
      }
      selectedKeys.value = defaults
    }
  },
  { immediate: true }
)

const pendingChanges = computed(() => props.snapshot?.pendingChanges ?? [])
const applicableChanges = computed(() => pendingChanges.value.filter((item) => item.canApply))
const selectedItems = computed(() =>
  pendingChanges.value.filter((item) => item.canApply && selectedKeys.value.has(getDiffKey(item)))
)
const peers = computed(() => props.snapshot?.peers ?? [])
const onlinePeerCount = computed(() => peers.value.filter((peer) => peer.online).length)
const isBusy = computed(
  () =>
    isSaving.value ||
    isChecking.value ||
    isApplying.value ||
    Boolean(props.snapshot?.checking) ||
    Boolean(props.snapshot?.applying)
)

const localEndpoints = computed(() => {
  const port = props.snapshot?.listeningPort ?? props.snapshot?.config.port
  const addresses = props.snapshot?.localAddresses ?? []
  if (!port || addresses.length === 0) return []
  return addresses.map((ip) => `${ip}:${port}`)
})

const summaryText = computed(() => {
  const installCount = pendingChanges.value.filter((item) => item.action === 'install').length
  const upgradeCount = pendingChanges.value.filter((item) => item.action === 'upgrade').length
  const parts: string[] = []
  if (installCount > 0) parts.push(`新增 ${installCount}`)
  if (upgradeCount > 0) parts.push(`更新 ${upgradeCount}`)
  return parts.join(' · ')
})

/**
 * 切换单条待确认变更的勾选状态。
 * @param item 待切换的差异项。
 * @returns 无返回值。
 */
function toggleSelectItem(item: PluginSyncDiffItem): void {
  if (!item.canApply || isBusy.value) return
  const key = getDiffKey(item)
  const next = new Set(selectedKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  selectedKeys.value = next
}

/**
 * 全选或清空所有可执行的新增/更新项。
 * @param selectAll true 为全选，false 为清空。
 * @returns 无返回值。
 */
function setAllSelected(selectAll: boolean): void {
  if (isBusy.value) return
  if (!selectAll) {
    selectedKeys.value = new Set()
    return
  }
  selectedKeys.value = new Set(applicableChanges.value.map((item) => getDiffKey(item)))
}

/**
 * 提交部分局域网互联配置更新并刷新状态快照。
 * @param patch 要修改的配置字段。
 * @param successMessage 可选成功提示文本。
 * @returns 配置保存完成后的 Promise。
 */
async function saveConfigPatch(
  patch: Parameters<typeof window.ztools.internal.pluginSyncUpdateConfig>[0],
  successMessage?: string
): Promise<void> {
  isSaving.value = true
  try {
    const updated = await window.ztools.internal.pluginSyncUpdateConfig(patch)
    emit('snapshot-updated', updated)
    if (successMessage) success(successMessage)
  } catch (err: unknown) {
    error(err instanceof Error ? err.message : '保存局域网互联配置失败')
    if (props.snapshot) {
      deviceNameInput.value = props.snapshot.config.deviceName
      passphraseInput.value = props.snapshot.config.syncPassphrase
      portInput.value = props.snapshot.config.port
      intervalInput.value = props.snapshot.config.intervalMinutes
    }
  } finally {
    isSaving.value = false
  }
}

/**
 * 生成易读的 8 位随机配对口令并填入输入框。
 * @returns 无返回值。
 */
function generatePassphrase(): void {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('')
  passphraseInput.value = `${code.slice(0, 4)}-${code.slice(4)}`
  showPassphrase.value = true
}

/**
 * 保存本机名称、同步口令、监听端口与检查间隔设置。
 * @returns 保存完成后的 Promise。
 */
async function handleSaveBasicSettings(): Promise<void> {
  if (isBusy.value) return
  const nextPort = Math.round(Number(portInput.value))
  if (
    !Number.isFinite(nextPort) ||
    nextPort < MIN_PLUGIN_SYNC_PORT ||
    nextPort > MAX_PLUGIN_SYNC_PORT
  ) {
    warning(`端口需在 ${MIN_PLUGIN_SYNC_PORT} 到 ${MAX_PLUGIN_SYNC_PORT} 之间`)
    portInput.value = props.snapshot?.config.port ?? DEFAULT_PLUGIN_SYNC_PORT
    return
  }

  const nextInterval = Math.round(Number(intervalInput.value))
  if (
    !Number.isFinite(nextInterval) ||
    nextInterval < MIN_PLUGIN_SYNC_INTERVAL_MINUTES ||
    nextInterval > MAX_PLUGIN_SYNC_INTERVAL_MINUTES
  ) {
    warning(
      `检查间隔需在 ${MIN_PLUGIN_SYNC_INTERVAL_MINUTES} 到 ${MAX_PLUGIN_SYNC_INTERVAL_MINUTES} 分钟之间`
    )
    intervalInput.value =
      props.snapshot?.config.intervalMinutes ?? DEFAULT_PLUGIN_SYNC_INTERVAL_MINUTES
    return
  }

  await saveConfigPatch(
    {
      deviceName: deviceNameInput.value.trim(),
      syncPassphrase: passphraseInput.value.trim(),
      port: nextPort,
      intervalMinutes: nextInterval
    },
    '局域网互联配置已保存'
  )
}

/**
 * 切换局域网互联总开关。
 * @param event 复选框变更事件。
 * @returns 保存完成后的 Promise。
 */
async function handleToggleEnabled(event: Event): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked
  const trimmedPassphrase = passphraseInput.value.trim()
  if (checked && !trimmedPassphrase) {
    ;(event.target as HTMLInputElement).checked = false
    warning('请先填写或生成同步口令，两台电脑填相同口令即可互信')
    return
  }
  await saveConfigPatch(
    {
      enabled: checked,
      deviceName: deviceNameInput.value.trim(),
      syncPassphrase: trimmedPassphrase,
      port: Math.round(Number(portInput.value)) || DEFAULT_PLUGIN_SYNC_PORT,
      intervalMinutes:
        Math.round(Number(intervalInput.value)) || DEFAULT_PLUGIN_SYNC_INTERVAL_MINUTES
    },
    checked ? '已开启局域网插件互联' : '已关闭局域网插件互联'
  )
}

/**
 * 切换 UDP 局域网自动发现开关。
 * @param event 复选框变更事件。
 * @returns 保存完成后的 Promise。
 */
async function handleToggleDiscovery(event: Event): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked
  await saveConfigPatch({ enableDiscovery: checked })
}

/**
 * 切换插件增删改时自动更新本机清单开关。
 * @param event 复选框变更事件。
 * @returns 保存完成后的 Promise。
 */
async function handleToggleAutoUpdate(event: Event): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked
  await saveConfigPatch({ autoUpdateManifest: checked })
}

/**
 * 切换检测到新变更时发送桌面通知开关。
 * @param event 复选框变更事件。
 * @returns 保存完成后的 Promise。
 */
async function handleToggleNotify(event: Event): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked
  await saveConfigPatch({ notifyOnChanges: checked })
}

/**
 * 复制本机局域网监听地址到剪贴板，方便在另一台电脑手动添加兜底连接。
 * @param endpoint 本机 `IP:端口` 地址。
 * @returns 复制完成后的 Promise。
 */
async function handleCopyEndpoint(endpoint: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(endpoint)
    success(`已复制本机地址：${endpoint}`)
  } catch {
    error('复制地址失败')
  }
}

/**
 * 手动添加局域网对端地址（用于跨网段或禁用 UDP 广播时兜底）。
 * @returns 添加完成后的 Promise。
 */
async function handleAddManualPeer(): Promise<void> {
  const address = manualPeerInput.value.trim()
  if (!address || isBusy.value) return
  isSaving.value = true
  try {
    const updated = await window.ztools.internal.pluginSyncAddManualPeer(address)
    emit('snapshot-updated', updated)
    manualPeerInput.value = ''
    success(`已添加对端地址：${address}`)
  } catch (err: unknown) {
    error(err instanceof Error ? err.message : '添加对端地址失败')
  } finally {
    isSaving.value = false
  }
}

/**
 * 移除手动添加的对端地址。
 * @param peer 对端设备信息。
 * @returns 移除完成后的 Promise。
 */
async function handleRemoveManualPeer(peer: PluginSyncPeerInfo): Promise<void> {
  if (isBusy.value) return
  isSaving.value = true
  try {
    const updated = await window.ztools.internal.pluginSyncRemoveManualPeer(
      `${peer.host}:${peer.port}`
    )
    emit('snapshot-updated', updated)
    info(`已移除对端 ${peer.host}:${peer.port}`)
  } catch (err: unknown) {
    error(err instanceof Error ? err.message : '移除对端失败')
  } finally {
    isSaving.value = false
  }
}

/**
 * 手动触发一次局域网发现与清单比对（绝不自动安装）。
 * @returns 检查完成后的 Promise。
 */
async function handleCheckNow(): Promise<void> {
  if (isBusy.value) return
  isChecking.value = true
  lastApplyResults.value = []
  try {
    const updated = await window.ztools.internal.pluginSyncCheckNow()
    emit('snapshot-updated', updated)
    if (updated.lastError) {
      error(`检查失败: ${updated.lastError}`)
    } else if (updated.hasPendingChanges) {
      info(`检测到 ${updated.pendingChanges.length} 项新增/更新插件，请确认后同步`)
    } else if (updated.peers.filter((peer) => peer.online).length === 0) {
      info('暂未发现同口令在线设备，可确认两台电脑口令一致或手动添加对方 IP:端口')
    } else {
      success('检查完成，本机插件已是最新状态')
    }
  } catch (err: unknown) {
    error(err instanceof Error ? err.message : '检查局域网设备失败')
  } finally {
    isChecking.value = false
  }
}

/**
 * 执行用户勾选确认的新增与更新项。
 * @returns 执行完成后的 Promise。
 */
async function handleApplySelected(): Promise<void> {
  if (isBusy.value || selectedItems.value.length === 0) return

  const installNames = selectedItems.value
    .filter((item) => item.action === 'install')
    .map((item) => item.name)
  const upgradeNames = selectedItems.value
    .filter((item) => item.action === 'upgrade')
    .map((item) => item.name)

  isApplying.value = true
  lastApplyResults.value = []
  try {
    const result = await window.ztools.internal.pluginSyncApplyChanges({
      installNames,
      upgradeNames
    })
    lastApplyResults.value = result.results
    emit('snapshot-updated', result.snapshot)
    emit('applied', result)

    if (result.error) {
      error(result.error)
    } else if (result.failedCount === 0) {
      success(`同步完成，已安装/更新 ${result.appliedCount} 个插件`)
    } else if (result.appliedCount === 0) {
      error(`同步失败，共 ${result.failedCount} 项未能完成`)
    } else {
      warning(`部分同步完成：成功 ${result.appliedCount} 项，失败 ${result.failedCount} 项`)
    }
  } catch (err: unknown) {
    error(err instanceof Error ? err.message : '执行插件同步失败')
  } finally {
    isApplying.value = false
  }
}

/**
 * 暂缓当前批次变更提醒（不修改本机插件）。
 * @returns 暂缓完成后的 Promise。
 */
async function handleDismissChanges(): Promise<void> {
  if (isBusy.value) return
  try {
    const updated = await window.ztools.internal.pluginSyncDismissChanges()
    emit('snapshot-updated', updated)
    info('已暂缓本次提醒，后续可随时手动同步')
  } catch (err: unknown) {
    error(err instanceof Error ? err.message : '操作失败')
  }
}
</script>

<template>
  <DetailPanel title="局域网插件互联" @back="emit('back')">
    <div class="sync-panel-content">
      <!-- 局域网互联配置 -->
      <section class="card sync-section">
        <div class="section-header">
          <div>
            <h3 class="section-title">互联设置</h3>
            <p class="section-desc">
              两台电脑填写相同的同步口令即可局域网互信：市场/npm
              插件同步清单并在线安装，本地导入的私有插件直接走局域网传输。仅同步新增和更新，不会移除本机已有插件。
            </p>
          </div>
          <label class="toggle">
            <input
              type="checkbox"
              :checked="snapshot?.config.enabled ?? false"
              :disabled="isBusy"
              @change="handleToggleEnabled"
            />
            <span class="toggle-slider"></span>
          </label>
        </div>

        <div v-if="snapshot?.serverRunning && localEndpoints.length > 0" class="endpoint-strip">
          <span class="status-dot online" />
          <span class="endpoint-label">本机服务运行中：</span>
          <div class="endpoint-chips">
            <button
              v-for="endpoint in localEndpoints"
              :key="endpoint"
              type="button"
              class="endpoint-chip"
              title="点击复制，方便在另一台电脑手动添加"
              @click="handleCopyEndpoint(endpoint)"
            >
              {{ endpoint }}
            </button>
          </div>
        </div>

        <div class="form-grid">
          <div class="field-group">
            <label class="field-label">本机名称</label>
            <input
              v-model="deviceNameInput"
              type="text"
              class="input"
              placeholder="例如：公司台式机 / 笔记本"
              :disabled="isBusy"
            />
          </div>

          <div class="field-group">
            <label class="field-label">同步口令 / 配对码（两台电脑需一致）</label>
            <div class="inline-control">
              <input
                v-model="passphraseInput"
                :type="showPassphrase ? 'text' : 'password'"
                class="input flex-1"
                placeholder="输入任意共享口令或点击生成配对码"
                :disabled="isBusy"
              />
              <button
                type="button"
                class="btn"
                :disabled="isBusy"
                @click="showPassphrase = !showPassphrase"
              >
                {{ showPassphrase ? '隐藏' : '显示' }}
              </button>
              <button type="button" class="btn" :disabled="isBusy" @click="generatePassphrase">
                生成
              </button>
            </div>
          </div>

          <div class="field-row-two">
            <div class="field-group">
              <label class="field-label">监听端口</label>
              <input
                v-model.number="portInput"
                type="number"
                class="input"
                :min="MIN_PLUGIN_SYNC_PORT"
                :max="MAX_PLUGIN_SYNC_PORT"
                :disabled="isBusy"
              />
            </div>
            <div class="field-group">
              <label class="field-label">定时检查间隔（分钟）</label>
              <input
                v-model.number="intervalInput"
                type="number"
                class="input"
                :min="MIN_PLUGIN_SYNC_INTERVAL_MINUTES"
                :max="MAX_PLUGIN_SYNC_INTERVAL_MINUTES"
                :disabled="isBusy"
              />
            </div>
          </div>

          <div class="save-row">
            <span class="option-hint">默认每 15 分钟检查一次，也可以随时手动触发</span>
            <button
              type="button"
              class="btn btn-solid btn-sm"
              :disabled="isBusy"
              @click="handleSaveBasicSettings"
            >
              {{ isSaving ? '保存中...' : '保存配置' }}
            </button>
          </div>
        </div>

        <div class="option-grid">
          <div class="option-row">
            <div class="option-label">
              <span>局域网自动发现（UDP 广播）</span>
              <span class="option-hint"
                >同一局域网自动发现同口令设备；受限网络可下方手动添加 IP:端口</span
              >
            </div>
            <label class="toggle">
              <input
                type="checkbox"
                :checked="snapshot?.config.enableDiscovery ?? true"
                :disabled="isBusy"
                @change="handleToggleDiscovery"
              />
              <span class="toggle-slider"></span>
            </label>
          </div>

          <div class="option-row">
            <div class="option-label">
              <span>插件变动时自动更新本机清单</span>
              <span class="option-hint">新装、更新或移除插件时自动刷新本机对外清单</span>
            </div>
            <label class="toggle">
              <input
                type="checkbox"
                :checked="snapshot?.config.autoUpdateManifest ?? true"
                :disabled="isBusy"
                @change="handleToggleAutoUpdate"
              />
              <span class="toggle-slider"></span>
            </label>
          </div>

          <div class="option-row">
            <div class="option-label">
              <span>检测到变更时桌面通知</span>
              <span class="option-hint">不自动同步，发现可同步插件时弹窗提醒你确认</span>
            </div>
            <label class="toggle">
              <input
                type="checkbox"
                :checked="snapshot?.config.notifyOnChanges ?? true"
                :disabled="isBusy"
                @change="handleToggleNotify"
              />
              <span class="toggle-slider"></span>
            </label>
          </div>
        </div>
      </section>

      <!-- 局域网设备与手动触发 -->
      <section class="card sync-section">
        <div class="status-bar">
          <div class="status-meta">
            <div class="status-line">
              <span>本机插件 {{ snapshot?.localPluginCount ?? 0 }} 个</span>
              <span class="divider">·</span>
              <span>在线设备 {{ onlinePeerCount }} / {{ peers.length }}</span>
              <span class="divider">·</span>
              <span>上次检查：{{ formatTime(snapshot?.lastCheckedAt) }}</span>
            </div>
          </div>
          <button
            type="button"
            class="btn btn-solid"
            :disabled="isBusy || !snapshot?.config.enabled"
            @click="handleCheckNow"
          >
            {{ isChecking || snapshot?.checking ? '检查中...' : '立即检查' }}
          </button>
        </div>

        <div class="inline-control">
          <input
            v-model="manualPeerInput"
            type="text"
            class="input flex-1"
            placeholder="跨网段或禁用广播时，手动输入对方 IP:端口（如 192.168.1.25:27183）"
            :disabled="isBusy"
            @keyup.enter="handleAddManualPeer"
          />
          <button
            type="button"
            class="btn"
            :disabled="isBusy || !manualPeerInput.trim()"
            @click="handleAddManualPeer"
          >
            添加设备
          </button>
        </div>

        <p v-if="snapshot?.lastError" class="error-banner" role="alert">
          {{ snapshot.lastError }}
        </p>

        <div v-if="peers.length === 0" class="changes-empty">
          {{
            snapshot?.config.enabled
              ? '尚未发现其他同口令设备。请在另一台电脑开启局域网互联并输入相同口令，或直接手动添加对方 IP:端口。'
              : '开启局域网互联并填写同步口令后，同局域网设备会自动出现在这里。'
          }}
        </div>

        <div v-else class="peer-list">
          <div
            v-for="peer in peers"
            :key="`${peer.origin}:${peer.host}:${peer.port}`"
            class="peer-item"
          >
            <span class="status-dot" :class="peer.online ? 'online' : 'offline'" />
            <div class="peer-info">
              <div class="peer-title-row">
                <span class="peer-name">{{ peer.deviceName }}</span>
                <span class="peer-address">{{ peer.host }}:{{ peer.port }}</span>
                <span class="source-tag">{{
                  peer.origin === 'discovered' ? '自动发现' : '手动添加'
                }}</span>
              </div>
              <div class="peer-detail">
                <span v-if="peer.online">
                  在线 · {{ peer.pluginCount }} 个插件 · 清单更新
                  {{ formatTime(peer.manifestUpdatedAt) }}
                </span>
                <span v-else class="reason-text">
                  离线或不可达{{ peer.lastError ? `：${peer.lastError}` : '' }}
                </span>
              </div>
            </div>
            <button
              v-if="peer.origin === 'manual'"
              type="button"
              class="link-btn danger-link"
              :disabled="isBusy"
              @click="handleRemoveManualPeer(peer)"
            >
              移除
            </button>
          </div>
        </div>
      </section>

      <!-- 待确认变更列表（仅新增与更新） -->
      <section class="card sync-section">
        <div class="changes-header">
          <div>
            <h3 class="section-title">待确认变更</h3>
            <p class="section-desc">
              {{
                pendingChanges.length > 0
                  ? `${summaryText} — 勾选需要安装的插件后点击确认同步（不移除本机已有插件）`
                  : '当前没有待确认的新增或更新插件'
              }}
            </p>
          </div>
          <div v-if="applicableChanges.length > 0" class="select-actions">
            <button type="button" class="link-btn" :disabled="isBusy" @click="setAllSelected(true)">
              全选
            </button>
            <button
              type="button"
              class="link-btn"
              :disabled="isBusy"
              @click="setAllSelected(false)"
            >
              清空
            </button>
          </div>
        </div>

        <div v-if="pendingChanges.length === 0" class="changes-empty">
          本机插件已包含局域网设备中的全部插件与最新版本。
        </div>

        <div v-else class="diff-list">
          <label
            v-for="item in pendingChanges"
            :key="getDiffKey(item)"
            class="diff-item"
            :class="{ disabled: !item.canApply }"
          >
            <input
              type="checkbox"
              class="diff-checkbox"
              :checked="selectedKeys.has(getDiffKey(item))"
              :disabled="!item.canApply || isBusy"
              @change="toggleSelectItem(item)"
            />
            <span class="action-badge" :class="`action-${item.action}`">
              {{ getActionLabel(item.action) }}
            </span>
            <div class="diff-info">
              <div class="diff-title-row">
                <span class="diff-title">{{ item.title }}</span>
                <span class="diff-name">{{ item.name }}</span>
                <span class="source-tag">{{ getSourceLabel(item.source) }}</span>
              </div>
              <div class="diff-detail">
                <span v-if="item.action === 'install'">将安装 v{{ item.remoteVersion }}</span>
                <span v-else>v{{ item.localVersion }} → v{{ item.remoteVersion }}</span>
                <span> · 来自 {{ item.peerDeviceName }}</span>
                <span v-if="!item.canApply && item.reason" class="reason-text">
                  · {{ item.reason }}
                </span>
              </div>
            </div>
          </label>
        </div>

        <div v-if="pendingChanges.length > 0" class="confirm-footer">
          <button type="button" class="btn" :disabled="isBusy" @click="handleDismissChanges">
            稍后提醒
          </button>
          <button
            type="button"
            class="btn btn-solid"
            :disabled="isBusy || selectedItems.length === 0"
            @click="handleApplySelected"
          >
            {{
              isApplying || snapshot?.applying
                ? '正在同步...'
                : `确认同步所选 (${selectedItems.length})`
            }}
          </button>
        </div>

        <div v-if="lastApplyResults.length > 0" class="apply-results">
          <div class="apply-results-title">最近一次同步结果</div>
          <div
            v-for="row in lastApplyResults"
            :key="`${row.action}:${row.name}`"
            class="apply-result-row"
            :class="{ failed: !row.success }"
          >
            <span>{{ getActionLabel(row.action) }} {{ row.title }}</span>
            <span>{{ row.success ? '成功' : row.error || '失败' }}</span>
          </div>
        </div>
      </section>
    </div>
  </DetailPanel>
</template>

<style scoped>
.sync-panel-content {
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.sync-section {
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.section-header,
.changes-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
}

.section-header .toggle,
.option-row .toggle {
  flex-shrink: 0;
}

.section-title {
  margin: 0 0 4px;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-color);
}

.section-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.endpoint-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--control-bg);
  font-size: 12px;
}

.endpoint-label {
  color: var(--text-secondary);
}

.endpoint-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.endpoint-chip {
  border: 1px solid var(--divider-color);
  background: var(--bg-color);
  color: var(--text-color);
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 12px;
  font-family: monospace;
  cursor: pointer;
}

.endpoint-chip:hover {
  border-color: var(--primary-color);
  color: var(--primary-color);
}

.form-grid {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.field-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

.field-row-two {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.inline-control {
  display: flex;
  align-items: center;
  gap: 8px;
}

.flex-1 {
  flex: 1;
  min-width: 0;
}

.save-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}

.option-grid {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--divider-color);
}

.option-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
}

.option-label {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 13px;
  color: var(--text-color);
}

.option-hint {
  font-size: 12px;
  color: var(--text-secondary);
}

.status-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.status-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.status-line {
  font-size: 13px;
  color: var(--text-color);
}

.divider {
  margin: 0 6px;
  color: var(--text-secondary);
}

.error-banner {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(239, 68, 68, 0.12);
  color: #ef4444;
  font-size: 12px;
}

.peer-list,
.diff-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.peer-item,
.diff-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--control-bg);
}

.diff-item {
  cursor: pointer;
}

.diff-item.disabled {
  opacity: 0.65;
  cursor: not-allowed;
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
}

.status-dot.online {
  background: #10b981;
}

.status-dot.offline {
  background: #9ca3af;
}

.peer-info,
.diff-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.peer-title-row,
.diff-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.peer-name,
.diff-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-color);
}

.peer-address,
.diff-name {
  font-size: 12px;
  color: var(--text-secondary);
  font-family: monospace;
}

.peer-detail,
.diff-detail {
  font-size: 12px;
  color: var(--text-secondary);
}

.source-tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--hover-bg);
  color: var(--text-secondary);
}

.select-actions {
  display: flex;
  gap: 10px;
}

.link-btn {
  border: none;
  background: transparent;
  color: var(--primary-color);
  font-size: 12px;
  cursor: pointer;
  padding: 2px 4px;
}

.link-btn.danger-link {
  color: #ef4444;
}

.link-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.changes-empty {
  padding: 16px 12px;
  text-align: center;
  font-size: 13px;
  color: var(--text-secondary);
  background: var(--control-bg);
  border-radius: 8px;
}

.diff-checkbox {
  width: 16px;
  height: 16px;
  accent-color: var(--primary-color);
  cursor: pointer;
}

.action-badge {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.action-install {
  background: rgba(16, 185, 129, 0.15);
  color: #10b981;
}

.action-upgrade {
  background: rgba(59, 130, 246, 0.15);
  color: #3b82f6;
}

.reason-text {
  color: #f59e0b;
}

.confirm-footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--divider-color);
}

.apply-results {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 10px;
  border-top: 1px solid var(--divider-color);
}

.apply-results-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.apply-result-row {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: var(--text-color);
}

.apply-result-row.failed {
  color: #ef4444;
}
</style>
