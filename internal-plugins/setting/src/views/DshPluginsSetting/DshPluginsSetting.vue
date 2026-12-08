<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useToast } from '@/components'
import type { DshHostCapabilitiesSummary, DshPluginRuntimeSnapshot } from '@shared/dshPluginTypes'

const { success, error, confirm } = useToast()

const capabilities = ref<DshHostCapabilitiesSummary | null>(null)
const plugins = ref<DshPluginRuntimeSnapshot[]>([])
const loading = ref(false)
const busyId = ref('')
const commandResults = ref<Record<string, string>>({})

/**
 * 读取 DeepSeek 插件宿主能力摘要与已导入插件列表。
 * @returns 刷新完成后结束的 Promise。
 */
async function refreshAll(): Promise<void> {
  loading.value = true
  try {
    const [caps, list] = await Promise.all([
      window.ztools.internal.dshPluginCapabilities(),
      window.ztools.internal.dshPluginList()
    ])
    capabilities.value = caps
    plugins.value = list
  } catch (err) {
    error(err instanceof Error ? err.message : '读取 DeepSeek 插件列表失败')
  } finally {
    loading.value = false
  }
}

/**
 * 打开目录选择对话框并导入标准 DeepSeek Harness 插件。
 * @returns 导入流程完成后的 Promise。
 */
async function handlePickAndImport(): Promise<void> {
  busyId.value = '__import__'
  try {
    const result = await window.ztools.internal.dshPluginPickAndImport()
    if (result.cancelled) return
    await refreshAll()
    if (result.plugin) {
      success(`已导入并启动 DeepSeek 插件：${result.plugin.manifest.name}`)
    }
  } catch (err) {
    error(err instanceof Error ? err.message : '导入 DeepSeek 插件失败')
  } finally {
    busyId.value = ''
  }
}

/**
 * 手动启动或停止指定 DeepSeek 插件。
 * @param plugin 目标插件快照。
 * @returns 启停操作完成后结束的 Promise。
 */
async function handleToggleRun(plugin: DshPluginRuntimeSnapshot): Promise<void> {
  busyId.value = plugin.id
  try {
    if (plugin.status === 'running') {
      await window.ztools.internal.dshPluginStop(plugin.id)
      success(`已停止 ${plugin.manifest.name}`)
    } else {
      await window.ztools.internal.dshPluginStart(plugin.id)
      success(`已启动 ${plugin.manifest.name}`)
    }
    await refreshAll()
  } catch (err) {
    error(err instanceof Error ? err.message : '切换运行状态失败')
    await refreshAll()
  } finally {
    busyId.value = ''
  }
}

/**
 * 切换插件开机随宿主自启开关。
 * @param plugin 目标插件快照。
 * @param event 原生复选框变化事件。
 * @returns 保存完成后的 Promise。
 */
async function handleToggleAutoStart(
  plugin: DshPluginRuntimeSnapshot,
  event: Event
): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked
  busyId.value = plugin.id
  try {
    await window.ztools.internal.dshPluginSetEnabled(plugin.id, checked)
    await refreshAll()
  } catch (err) {
    error(err instanceof Error ? err.message : '更新自启设置失败')
    await refreshAll()
  } finally {
    busyId.value = ''
  }
}

/**
 * 打开插件的前端 `./client` 沙箱窗口。
 * @param plugin 目标插件快照。
 * @returns 窗口打开后的 Promise。
 */
async function handleOpenClient(plugin: DshPluginRuntimeSnapshot): Promise<void> {
  busyId.value = plugin.id
  try {
    await window.ztools.internal.dshPluginOpenClient(plugin.id)
  } catch (err) {
    error(err instanceof Error ? err.message : '打开插件界面失败')
  } finally {
    busyId.value = ''
  }
}

/**
 * 测试调用运行中插件注册的斜杠命令。
 * @param pluginId 插件 ID。
 * @param commandName 命令名称。
 * @returns 命令执行并记录结果后的 Promise。
 */
async function handleInvokeCommand(pluginId: string, commandName: string): Promise<void> {
  const key = `${pluginId}:${commandName}`
  busyId.value = pluginId
  try {
    const result = await window.ztools.internal.dshPluginInvokeCommand(pluginId, commandName)
    commandResults.value[key] =
      result === undefined ? '执行完成（无返回值）' : JSON.stringify(result)
  } catch (err) {
    error(err instanceof Error ? err.message : `执行命令 ${commandName} 失败`)
  } finally {
    busyId.value = ''
  }
}

/**
 * 确认后卸载 DeepSeek 插件记录并清理专属加密凭据。
 * @param plugin 目标插件快照。
 * @returns 卸载完成后结束的 Promise。
 */
async function handleRemove(plugin: DshPluginRuntimeSnapshot): Promise<void> {
  const confirmed = await confirm({
    title: '移除 DeepSeek 插件',
    message: `确定移除「${plugin.manifest.name}」吗？\n\n这只会取消宿主登记并清除其专属加密凭据，不会删除磁盘源码目录。`,
    type: 'danger',
    confirmText: '确认移除',
    cancelText: '取消'
  })
  if (!confirmed) return

  busyId.value = plugin.id
  try {
    await window.ztools.internal.dshPluginRemove(plugin.id)
    success(`已移除 ${plugin.manifest.name}`)
    await refreshAll()
  } catch (err) {
    error(err instanceof Error ? err.message : '移除 DeepSeek 插件失败')
  } finally {
    busyId.value = ''
  }
}

onMounted(() => {
  void refreshAll()
})
</script>

<template>
  <div class="dsh-plugins-page">
    <div class="page-header">
      <div>
        <h2 class="page-title">DeepSeek 插件兼容宿主</h2>
        <p class="page-subtitle">
          已移除内置桌宠资源包，仅保留标准 DeepSeek
          Harness（Cordis）插件兼容接口，按需导入外部插件。
        </p>
      </div>
      <div class="header-actions">
        <button class="btn" :disabled="loading || Boolean(busyId)" @click="refreshAll">刷新</button>
        <button class="btn btn-primary" :disabled="Boolean(busyId)" @click="handlePickAndImport">
          导入本地 DSH 插件目录
        </button>
      </div>
    </div>

    <div v-if="capabilities" class="card capability-card">
      <div class="section-head">
        <strong>兼容宿主能力（{{ capabilities.protocol }}）</strong>
        <span class="muted">支持标准 package.json `dsh` 清单与 `apply(ctx)` 入口</span>
      </div>
      <div class="capability-grid">
        <div v-for="svc in capabilities.services" :key="svc.name" class="capability-item">
          <code>{{ svc.peerPackage }}</code>
          <span class="muted">{{ svc.description }}</span>
        </div>
      </div>
    </div>

    <div v-if="loading && plugins.length === 0" class="card empty-card">
      正在读取已安装的 DeepSeek 插件…
    </div>

    <div v-else-if="plugins.length === 0" class="card empty-card">
      <p class="empty-title">暂未导入外部 DeepSeek 插件</p>
      <p class="muted">
        选择包含 <code>package.json</code>（声明 <code>dsh</code>、<code>dsh-plugin</code> 或
        <code>@deepseek-ai/*</code> peerDependencies）的本地插件目录即可接入运行。
      </p>
    </div>

    <div v-else class="plugin-list">
      <div v-for="plugin in plugins" :key="plugin.id" class="card plugin-card">
        <div class="plugin-main">
          <div class="plugin-identity">
            <img
              v-if="plugin.manifest.iconDataUrl"
              :src="plugin.manifest.iconDataUrl"
              alt=""
              class="plugin-icon"
            />
            <div v-else class="plugin-icon placeholder">D</div>
            <div>
              <div class="plugin-title-row">
                <strong>{{ plugin.manifest.name }}</strong>
                <span class="version-pill">v{{ plugin.manifest.version }}</span>
                <span class="status-pill" :data-status="plugin.status">
                  {{
                    plugin.status === 'running'
                      ? '运行中'
                      : plugin.status === 'error'
                        ? '异常'
                        : '已停止'
                  }}
                </span>
              </div>
              <p class="muted desc">{{ plugin.manifest.description || '无插件描述' }}</p>
              <p class="muted path">{{ plugin.dirPath }}</p>
            </div>
          </div>

          <div class="plugin-controls">
            <label class="auto-start-label" title="随 CAI.Tools 启动自动加载">
              <span class="muted">自启</span>
              <label class="toggle">
                <input
                  type="checkbox"
                  :checked="plugin.enabled"
                  :disabled="busyId === plugin.id"
                  @change="handleToggleAutoStart(plugin, $event)"
                />
                <span class="toggle-slider"></span>
              </label>
            </label>
            <button
              v-if="plugin.clientUrl"
              class="btn"
              :disabled="busyId === plugin.id"
              @click="handleOpenClient(plugin)"
            >
              打开界面
            </button>
            <button class="btn" :disabled="busyId === plugin.id" @click="handleToggleRun(plugin)">
              {{ plugin.status === 'running' ? '停止' : '启动' }}
            </button>
            <button
              class="btn btn-danger"
              :disabled="busyId === plugin.id"
              @click="handleRemove(plugin)"
            >
              移除
            </button>
          </div>
        </div>

        <p v-if="plugin.error" class="error-banner">{{ plugin.error }}</p>

        <div v-if="plugin.manifest.capabilities.length > 0" class="meta-row">
          <span class="muted">依赖接口：</span>
          <span
            v-for="cap in plugin.manifest.capabilities"
            :key="cap.peer"
            class="cap-chip"
            :data-supported="cap.supported"
          >
            {{ cap.peer }} {{ cap.supported ? '✓' : '?' }}
          </span>
        </div>

        <div v-if="plugin.routes.length > 0" class="meta-row">
          <span class="muted">本地路由（127.0.0.1:{{ plugin.httpPort }}）：</span>
          <code
            v-for="route in plugin.routes"
            :key="`${route.kind}:${route.path}`"
            class="route-chip"
          >
            {{ route.kind }} {{ route.path }}
          </code>
        </div>

        <div v-if="plugin.commands.length > 0" class="commands-block">
          <span class="muted">已注册命令：</span>
          <div class="commands-list">
            <div v-for="cmd in plugin.commands" :key="cmd.name" class="command-item">
              <button
                class="btn command-btn"
                :disabled="busyId === plugin.id"
                @click="handleInvokeCommand(plugin.id, cmd.name)"
              >
                /{{ cmd.name }}
              </button>
              <span v-if="cmd.description" class="muted">{{ cmd.description }}</span>
              <code v-if="commandResults[`${plugin.id}:${cmd.name}`]" class="cmd-result">
                {{ commandResults[`${plugin.id}:${cmd.name}`] }}
              </code>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.dsh-plugins-page {
  height: 100%;
  overflow-y: auto;
  padding: 24px 28px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.page-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
}

.page-title {
  margin: 0 0 4px;
  font-size: 20px;
  font-weight: 600;
}

.page-subtitle {
  margin: 0;
  font-size: 13px;
  color: var(--text-secondary);
}

.header-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.capability-card,
.plugin-card,
.empty-card {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.empty-card {
  text-align: center;
  padding: 32px 20px;
}

.empty-title {
  margin: 0;
  font-weight: 600;
}

.section-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}

.capability-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 8px 14px;
}

.capability-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
}

.plugin-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.plugin-main {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 14px;
}

.plugin-identity {
  display: flex;
  gap: 12px;
  min-width: 0;
}

.plugin-icon {
  width: 40px;
  height: 40px;
  border-radius: 8px;
  object-fit: cover;
  flex-shrink: 0;
}

.plugin-icon.placeholder {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--primary-color-alpha, rgba(50, 100, 203, 0.14));
  color: var(--primary-color, #3264cb);
  font-weight: 700;
}

.plugin-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.version-pill,
.status-pill,
.cap-chip,
.route-chip {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--border-color);
}

.status-pill[data-status='running'] {
  color: #157f4b;
  border-color: rgba(21, 127, 75, 0.35);
}

.status-pill[data-status='error'] {
  color: #b42318;
  border-color: rgba(180, 35, 24, 0.35);
}

.cap-chip[data-supported='true'] {
  border-color: rgba(21, 127, 75, 0.35);
}

.plugin-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.auto-start-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.desc,
.path {
  margin: 3px 0 0;
  word-break: break-all;
}

.muted {
  color: var(--text-secondary);
  font-size: 12px;
}

.error-banner {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  color: #b42318;
  background: rgba(180, 35, 24, 0.08);
  font-size: 12px;
}

.meta-row,
.commands-block {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.commands-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.command-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.command-btn {
  padding: 2px 8px;
  font-size: 12px;
}

.cmd-result {
  font-size: 11px;
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
