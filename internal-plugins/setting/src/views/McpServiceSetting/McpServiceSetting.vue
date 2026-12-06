<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useToast, DetailPanel } from '@/components'
import McpDatabaseTab from './McpDatabaseTab.vue'

const { success, error, confirm } = useToast()

const MCP_PORT = 36579
const MCP_DISABLED_PLUGINS_KEY = 'settings-mcp-disabled-plugins'

type McpPreset = 'observer' | 'developer' | 'custom'

interface McpToolEntry {
  source?: 'builtin' | 'plugin'
  riskLevel?: 'R0' | 'R1' | 'R2' | 'R3'
  pluginName?: string
  pluginPath?: string
  pluginLogo?: string
  toolName: string
  mcpName: string
  description: string
  inputSchema: Record<string, unknown>
  outputSchema?: Record<string, unknown>
  enabled: boolean
  defaultDisabled?: boolean
}

interface McpPluginGroup {
  pluginName: string
  pluginPath: string
  pluginLogo?: string
  enabled: boolean
  tools: McpToolEntry[]
}

interface McpClientItem {
  clientId: string
  displayName: string
  tokenPrefix: string
  preset: McpPreset
  enabled: boolean
  toolPolicies: Record<string, 'allow' | 'ask' | 'ask_once' | 'deny'>
  domainAllowlist: string[]
  createdAt: number
  lastSeenAt?: number
}

interface McpDataGuardState {
  redactSecrets: boolean
  privacyAppBlacklist: string[]
  allowFavoriteClipboardSearch: boolean
  maxTextResponseBytes: number
  rateLimitPerMinute: number
  browserDomainAllowlist: string[]
}

interface McpAuditItem {
  id: string
  timestamp: number
  clientId: string
  clientDisplayName: string
  toolName: string
  riskLevel: 'R0' | 'R1' | 'R2' | 'R3'
  decision: string
  redacted: boolean
  durationMs: number
  argSummary: string
}

type OnboardingAgentId = 'antigravity' | 'codex' | 'trae' | 'qoder'

interface OnboardingAgentItem {
  agentId: OnboardingAgentId
  displayName: string
  installed: boolean
  configPath: string
  configFormat: 'json' | 'toml'
  configured: boolean
  supportsAutoApply: boolean
  hasBackup: boolean
}

interface OnboardingPreviewItem {
  agentId: OnboardingAgentId
  configPath: string
  expectedHash: string | null
  httpSnippet: string
  stdioSnippet: string
  mergedConfigPreview: string
  supportsAutoApply: boolean
}

interface OnboardingProbeState {
  ok: boolean
  latencyMs: number
  toolCount: number
  protocolVersion?: string
  error?: string
}

const enabled = ref(false)
const apiKey = ref('')
const allowLan = ref(false)
const killSwitch = ref(false)
const allowLegacyApiKey = ref(false)
const running = ref(false)
const activeSection = ref<'service' | 'database'>('service')
const dirtyDatabaseRules = ref(false)

const mcpTools = ref<McpToolEntry[]>([])
const clients = ref<McpClientItem[]>([])
const auditLogs = ref<McpAuditItem[]>([])
const dataGuard = ref<McpDataGuardState>({
  redactSecrets: true,
  privacyAppBlacklist: [],
  allowFavoriteClipboardSearch: false,
  maxTextResponseBytes: 32768,
  rateLimitPerMinute: 30,
  browserDomainAllowlist: []
})

const newClientName = ref('')
const newClientPreset = ref<McpPreset>('observer')
const issuedSecretBanner = ref<{ clientName: string; plainToken: string } | null>(null)
const creatingClient = ref(false)
const savingGuard = ref(false)
const browserAllowlistText = ref('')
const builtinToolsExpanded = ref(false)

const onboardingAgents = ref<OnboardingAgentItem[]>([])
const onboardingPreview = ref<OnboardingPreviewItem | null>(null)
const onboardingTokenInput = ref('')
const onboardingBusy = ref(false)
const probeResult = ref<OnboardingProbeState | null>(null)

const expandedClientId = ref('')
const clientDomainDrafts = ref<Record<string, string>>({})

const expandedPluginPath = ref('')
const savingPluginPath = ref('')
const selectedTool = ref<McpToolEntry | null>(null)

const mcpEndpoint = computed(() => `http://127.0.0.1:${MCP_PORT}/mcp`)
const mcpEndpointWithKey = computed(
  () => `${mcpEndpoint.value}?key=${encodeURIComponent(apiKey.value)}`
)
const selectedToolJson = computed(() => {
  if (!selectedTool.value) return ''
  return JSON.stringify(
    {
      source: selectedTool.value.source ?? 'plugin',
      riskLevel: selectedTool.value.riskLevel ?? 'R2',
      description: selectedTool.value.description,
      inputSchema: selectedTool.value.inputSchema,
      outputSchema: selectedTool.value.outputSchema
    },
    null,
    2
  )
})

const pluginGroups = computed<McpPluginGroup[]>(() => {
  const groups = new Map<string, McpPluginGroup>()

  for (const tool of [...mcpTools.value].sort((a, b) => a.mcpName.localeCompare(b.mcpName))) {
    if (tool.source === 'builtin' || !tool.pluginPath || !tool.pluginName) continue

    const current = groups.get(tool.pluginPath)
    if (current) {
      current.tools.push(tool)
      continue
    }

    groups.set(tool.pluginPath, {
      pluginName: tool.pluginName,
      pluginPath: tool.pluginPath,
      pluginLogo: tool.pluginLogo,
      enabled: tool.enabled,
      tools: [tool]
    })
  }

  return [...groups.values()].sort((a, b) => a.pluginName.localeCompare(b.pluginName))
})

const builtinTools = computed<McpToolEntry[]>(() => {
  return [...mcpTools.value]
    .filter((tool) => tool.source === 'builtin')
    .sort((a, b) => a.mcpName.localeCompare(b.mcpName))
})

/**
 * 复制指定文本到剪贴板并提示用户。
 * @param text 待复制内容。
 * @param message 成功提示语。
 * @returns 操作完成的 Promise。
 */
async function copyText(text: string, message: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    success(message)
  } catch {
    error('复制失败')
  }
}

/**
 * 并行加载 MCP 服务配置、客户端档案、Data Guard 策略、审计日志及工具列表。
 * @returns 加载完成后的 Promise。
 */
async function loadConfig(): Promise<void> {
  try {
    const [
      configResult,
      statusResult,
      toolsResult,
      clientsResult,
      guardResult,
      auditResult,
      onboardingResult
    ] = await Promise.all([
      window.ztools.internal.mcpServerGetConfig(),
      window.ztools.internal.mcpServerStatus(),
      window.ztools.internal.mcpServerTools(),
      window.ztools.internal.mcpClientsList(),
      window.ztools.internal.mcpDataGuardGet(),
      window.ztools.internal.mcpAuditList({ limit: 50 }),
      window.ztools.internal.mcpOnboardingDetect()
    ])

    if (configResult.success && configResult.config) {
      enabled.value = configResult.config.enabled
      apiKey.value = configResult.config.apiKey
      allowLan.value = configResult.config.allowLan === true
      killSwitch.value = configResult.config.killSwitch === true
      allowLegacyApiKey.value = configResult.config.allowLegacyApiKey === true
    }
    if (statusResult.success) {
      running.value = statusResult.running ?? false
    }
    if (toolsResult.success) {
      mcpTools.value = toolsResult.data || []
    }
    if (clientsResult.success && clientsResult.data) {
      clients.value = clientsResult.data
      const drafts: Record<string, string> = {}
      for (const client of clientsResult.data) {
        drafts[client.clientId] = (client.domainAllowlist || []).join(', ')
      }
      clientDomainDrafts.value = drafts
    }
    if (guardResult.success && guardResult.data) {
      dataGuard.value = guardResult.data
      browserAllowlistText.value = (guardResult.data.browserDomainAllowlist || []).join(', ')
    }
    if (auditResult.success && auditResult.data) {
      auditLogs.value = auditResult.data
    }
    if (onboardingResult.success && onboardingResult.data) {
      onboardingAgents.value = onboardingResult.data
    }
  } catch (err) {
    console.error('加载 MCP 服务配置失败:', err)
  }
}

/**
 * 保存基础服务配置并同步运行状态。
 * @returns 保存完成后的 Promise。
 */
async function saveConfig(): Promise<void> {
  try {
    const result = await window.ztools.internal.mcpServerSaveConfig({
      enabled: enabled.value,
      port: MCP_PORT,
      apiKey: apiKey.value,
      allowLan: allowLan.value,
      killSwitch: killSwitch.value,
      allowLegacyApiKey: allowLegacyApiKey.value
    })

    if (!result.success) {
      error(`保存失败：${result.error}`)
      return
    }

    if (result.config) {
      apiKey.value = result.config.apiKey
      allowLan.value = result.config.allowLan === true
      killSwitch.value = result.config.killSwitch === true
      allowLegacyApiKey.value = result.config.allowLegacyApiKey === true
    }

    const statusResult = await window.ztools.internal.mcpServerStatus()
    running.value = statusResult.success ? (statusResult.running ?? false) : false
  } catch (err: unknown) {
    error(`保存失败：${err instanceof Error ? err.message : '未知错误'}`)
  }
}

/**
 * 响应服务启停或局域网绑定开关变更。
 * @returns 操作完成后的 Promise。
 */
async function handleServiceToggle(): Promise<void> {
  await saveConfig()
}

/**
 * 切换全局紧急熔断开关，开启后立即阻断一切外部 MCP 调用。
 * @returns 操作完成后的 Promise。
 */
async function handleKillSwitchToggle(): Promise<void> {
  try {
    const result = await window.ztools.internal.mcpSetKillSwitch(killSwitch.value)
    if (!result.success) {
      error(`更新熔断状态失败：${result.error}`)
      await loadConfig()
      return
    }
    success(killSwitch.value ? '已暂停所有 MCP 访问' : '已恢复 MCP 访问')
  } catch (err: unknown) {
    error(`更新熔断状态失败：${err instanceof Error ? err.message : '未知错误'}`)
  }
}

/**
 * 关闭旧版共享密钥兼容模式，彻底禁用 `?key=` 参数鉴权。
 * @returns 操作完成后的 Promise。
 */
async function disableLegacyCompatibility(): Promise<void> {
  allowLegacyApiKey.value = false
  await saveConfig()
  success('已关闭旧版共享密钥兼容模式')
}

/**
 * 创建新的 MCP 客户端并展示一次性明文 Bearer Token。
 * @returns 操作完成后的 Promise。
 */
async function handleCreateClient(): Promise<void> {
  const name = newClientName.value.trim()
  if (!name) {
    error('请输入客户端名称')
    return
  }

  try {
    creatingClient.value = true
    const result = await window.ztools.internal.mcpClientCreate({
      displayName: name,
      preset: newClientPreset.value
    })
    if (!result.success || !result.data) {
      error(`创建失败：${result.error}`)
      return
    }

    issuedSecretBanner.value = {
      clientName: result.data.client.displayName,
      plainToken: result.data.plainToken
    }
    onboardingTokenInput.value = result.data.plainToken
    newClientName.value = ''
    await loadConfig()
    success('客户端已创建，请立即保存 Token')
  } catch (err: unknown) {
    error(`创建失败：${err instanceof Error ? err.message : '未知错误'}`)
  } finally {
    creatingClient.value = false
  }
}

/**
 * 切换指定客户端的启停状态。
 * @param client 目标客户端条目。
 * @param event 开关变更事件。
 * @returns 操作完成后的 Promise。
 */
async function handleClientEnabledChange(client: McpClientItem, event: Event): Promise<void> {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return

  const res = await window.ztools.internal.mcpClientUpdate(client.clientId, {
    enabled: target.checked
  })
  if (!res.success) {
    error(`更新客户端状态失败：${res.error}`)
    await loadConfig()
    return
  }
  await loadConfig()
}

/**
 * 更新指定客户端的权限预设模板。
 * @param client 目标客户端条目。
 * @param event 下拉框变更事件。
 * @returns 操作完成后的 Promise。
 */
async function handleClientPresetChange(client: McpClientItem, event: Event): Promise<void> {
  const target = event.target
  if (!(target instanceof HTMLSelectElement)) return

  const res = await window.ztools.internal.mcpClientUpdate(client.clientId, {
    preset: target.value as McpPreset
  })
  if (!res.success) {
    error(`更新预设失败：${res.error}`)
    await loadConfig()
    return
  }
  await loadConfig()
}

/**
 * 轮换指定客户端 Bearer Token，旧 Token 立即失效。
 * @param client 目标客户端条目。
 * @returns 操作完成后的 Promise。
 */
async function handleRotateToken(client: McpClientItem): Promise<void> {
  const res = await window.ztools.internal.mcpClientRotateToken(client.clientId)
  if (!res.success || !res.data) {
    error(`轮换密钥失败：${res.error}`)
    return
  }
  issuedSecretBanner.value = {
    clientName: res.data.client.displayName,
    plainToken: res.data.plainToken
  }
  onboardingTokenInput.value = res.data.plainToken
  await loadConfig()
  success('新 Token 已签发，旧 Token 已失效')
}

/**
 * 删除并吊销指定客户端。
 * @param client 目标客户端条目。
 * @returns 操作完成后的 Promise。
 */
async function handleDeleteClient(client: McpClientItem): Promise<void> {
  const res = await window.ztools.internal.mcpClientDelete(client.clientId)
  if (!res.success) {
    error(`删除失败：${res.error}`)
    return
  }
  if (expandedClientId.value === client.clientId) {
    expandedClientId.value = ''
  }
  await loadConfig()
  success(`已吊销客户端 ${client.displayName}`)
}

/**
 * 展开或收起指定客户端的逐工具权限与专属域名面板。
 * @param clientId 目标客户端 ID。
 * @returns 无返回值。
 */
function toggleClientPolicyDrawer(clientId: string): void {
  expandedClientId.value = expandedClientId.value === clientId ? '' : clientId
}

/**
 * 更新指定客户端针对单个内置工具的细粒度权限覆写。
 * @param client 目标客户端档案。
 * @param toolName 目标 MCP 工具名。
 * @param event 下拉选择事件。
 * @returns 操作完成后的 Promise。
 */
async function handleClientToolPolicyChange(
  client: McpClientItem,
  toolName: string,
  event: Event
): Promise<void> {
  const target = event.target
  if (!(target instanceof HTMLSelectElement)) return
  const nextPolicies: Record<string, 'allow' | 'ask' | 'ask_once' | 'deny'> = {
    ...(client.toolPolicies || {})
  }
  if (!target.value) {
    delete nextPolicies[toolName]
  } else {
    nextPolicies[toolName] = target.value as 'allow' | 'ask' | 'ask_once' | 'deny'
  }
  const res = await window.ztools.internal.mcpClientUpdate(client.clientId, {
    toolPolicies: nextPolicies
  })
  if (!res.success) {
    error(`更新工具策略失败：${res.error}`)
    await loadConfig()
    return
  }
  await loadConfig()
}

/**
 * 保存指定客户端专属的 ZBrowser 域名白名单。
 * @param client 目标客户端档案。
 * @returns 操作完成后的 Promise。
 */
async function handleSaveClientDomains(client: McpClientItem): Promise<void> {
  const raw = clientDomainDrafts.value[client.clientId] || ''
  const domains = raw
    .split(/[\s,，]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  const res = await window.ztools.internal.mcpClientUpdate(client.clientId, {
    domainAllowlist: domains
  })
  if (!res.success) {
    error(`保存客户端白名单失败：${res.error}`)
    return
  }
  await loadConfig()
  success('客户端允许域名已保存')
}

/**
 * 保存 Data Guard 数据守卫配置。
 * @returns 操作完成后的 Promise。
 */
async function saveDataGuard(): Promise<void> {
  try {
    savingGuard.value = true
    const domains = browserAllowlistText.value
      .split(/[\s,，]+/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
    const res = await window.ztools.internal.mcpDataGuardSave({
      redactSecrets: dataGuard.value.redactSecrets,
      allowFavoriteClipboardSearch: dataGuard.value.allowFavoriteClipboardSearch,
      rateLimitPerMinute: Number(dataGuard.value.rateLimitPerMinute) || 30,
      browserDomainAllowlist: domains
    })
    if (!res.success || !res.data) {
      error(`保存数据守卫失败：${res.error}`)
      return
    }
    dataGuard.value = res.data
    browserAllowlistText.value = (res.data.browserDomainAllowlist || []).join(', ')
    success('数据守卫策略已保存')
  } catch (err: unknown) {
    error(`保存数据守卫失败：${err instanceof Error ? err.message : '未知错误'}`)
  } finally {
    savingGuard.value = false
  }
}

/**
 * 打开指定本机 AI 客户端的接入配置预览卡片。
 * @param agentId 目标客户端 ID。
 * @returns 操作完成后的 Promise。
 */
async function handlePreviewOnboarding(agentId: OnboardingAgentId): Promise<void> {
  const token = onboardingTokenInput.value.trim() || undefined
  const res = await window.ztools.internal.mcpOnboardingPreview(agentId, token)
  if (!res.success || !res.data) {
    error(`生成配置预览失败：${res.error}`)
    return
  }
  onboardingPreview.value = res.data
}

/**
 * 核对原文件哈希后安全备份并写入目标客户端配置文件。
 * @returns 操作完成后的 Promise。
 */
async function handleApplyOnboarding(): Promise<void> {
  if (!onboardingPreview.value) return
  const token = onboardingTokenInput.value.trim()
  if (!token) {
    error('请先在上方创建客户端或填入有效 Bearer Token 再写入配置')
    return
  }
  try {
    onboardingBusy.value = true
    const res = await window.ztools.internal.mcpOnboardingApply(
      onboardingPreview.value.agentId,
      token,
      onboardingPreview.value.expectedHash
    )
    if (!res.success || !res.data) {
      error(`写入配置失败：${res.error}`)
      return
    }
    onboardingPreview.value = res.data
    await loadConfig()
    success('已安全备份原文件并写入 MCP 配置')
  } finally {
    onboardingBusy.value = false
  }
}

/**
 * 从备份快照撤销写入目标客户端的 MCP 配置。
 * @param agentId 目标客户端 ID。
 * @returns 操作完成后的 Promise。
 */
async function handleRollbackOnboarding(agentId: OnboardingAgentId): Promise<void> {
  const res = await window.ztools.internal.mcpOnboardingRollback(agentId)
  if (!res.success) {
    error(`撤销失败：${res.error}`)
    return
  }
  onboardingPreview.value = null
  await loadConfig()
  success('已从快照恢复原配置')
}

/**
 * 使用当前填入的 Bearer Token 向本机 MCP 服务发起真实连通性探测。
 * @returns 操作完成后的 Promise。
 */
async function handleProbeOnboarding(): Promise<void> {
  const token = onboardingTokenInput.value.trim()
  if (!token) {
    error('请先填入需要探测的 Bearer Token')
    return
  }
  try {
    onboardingBusy.value = true
    const res = await window.ztools.internal.mcpOnboardingProbe(token)
    if (!res.success || !res.data) {
      error(`探测失败：${res.error}`)
      return
    }
    probeResult.value = res.data
  } finally {
    onboardingBusy.value = false
  }
}

/**
 * 刷新最近调用审计日志。
 * @returns 操作完成后的 Promise。
 */
async function refreshAuditLogs(): Promise<void> {
  const res = await window.ztools.internal.mcpAuditList({ limit: 50 })
  if (res.success && res.data) {
    auditLogs.value = res.data
  }
}

/**
 * 清空本机 MCP 审计日志。
 * @returns 操作完成后的 Promise。
 */
async function clearAuditLogs(): Promise<void> {
  const res = await window.ztools.internal.mcpAuditClear()
  if (res.success) {
    auditLogs.value = []
    success('审计日志已清空')
  }
}

/**
 * 格式化审计时间戳。
 * @param ts 毫秒时间戳。
 * @returns 本地时间短格式文本。
 */
function formatTimestamp(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
}

/**
 * 切换指定插件的 MCP 暴露状态。
 * @param plugin 插件分组条目。
 * @param value 是否启用暴露。
 * @returns 操作完成后的 Promise。
 */
async function togglePlugin(plugin: McpPluginGroup, value: boolean): Promise<void> {
  try {
    savingPluginPath.value = plugin.pluginPath
    const current = await window.ztools.internal.dbGet(MCP_DISABLED_PLUGINS_KEY)
    const disabled = new Set<string>(
      Array.isArray(current) ? current.filter((item: unknown) => typeof item === 'string') : []
    )

    if (value) {
      disabled.delete(plugin.pluginPath)
    } else {
      disabled.add(plugin.pluginPath)
    }

    await window.ztools.internal.dbPut(MCP_DISABLED_PLUGINS_KEY, [...disabled])
    await loadConfig()
  } catch (err: unknown) {
    error(`更新插件状态失败：${err instanceof Error ? err.message : '未知错误'}`)
  } finally {
    savingPluginPath.value = ''
  }
}

function handlePluginToggle(plugin: McpPluginGroup, event: Event): void {
  const target = event.target
  if (!(target instanceof HTMLInputElement)) return
  togglePlugin(plugin, target.checked)
}

function togglePluginExpand(pluginPath: string): void {
  expandedPluginPath.value = expandedPluginPath.value === pluginPath ? '' : pluginPath
}

function openToolDetail(tool: McpToolEntry): void {
  selectedTool.value = tool
}

function closeToolDetail(): void {
  selectedTool.value = null
}

/**
 * 返回服务概览前确认是否放弃未保存的数据库规则。
 * @returns 切换完成后结束的 Promise。
 */
async function openServiceOverview(): Promise<void> {
  if (
    dirtyDatabaseRules.value &&
    !(await confirm({
      title: '返回服务概览',
      message: '放弃当前未保存的数据库字段规则？',
      type: 'warning'
    }))
  )
    return
  dirtyDatabaseRules.value = false
  activeSection.value = 'service'
}

onMounted(() => {
  loadConfig()
})
</script>

<template>
  <div class="content-panel">
    <Transition name="list-slide">
      <div v-show="!selectedTool" class="scrollable-content">
        <h2 class="section-title">桌面 MCP 枢纽</h2>
        <nav class="mcp-sections" aria-label="MCP 服务设置">
          <button
            class="btn btn-sm"
            data-testid="mcp-service-tab"
            :class="{ 'btn-primary': activeSection === 'service' }"
            :aria-pressed="activeSection === 'service'"
            @click="openServiceOverview"
          >
            服务概览
          </button>
          <button
            class="btn btn-sm"
            data-testid="mcp-database-tab"
            :class="{ 'btn-primary': activeSection === 'database' }"
            :aria-pressed="activeSection === 'database'"
            @click="activeSection = 'database'"
          >
            数据库
          </button>
        </nav>
        <McpDatabaseTab
          v-if="activeSection === 'database'"
          @dirty-change="dirtyDatabaseRules = $event"
        />
        <p v-show="activeSection === 'service'" class="section-desc">
          默认仅监听本机回环端口 {{ MCP_PORT }}，通过独立客户端 Bearer
          Token、权限策略与脱敏守卫暴露桌面与插件工具。
        </p>

        <div v-show="activeSection === 'service'" class="setting-item">
          <div class="setting-label">
            <span>启用 MCP 服务</span>
            <span class="setting-desc">开启后本机 AI 客户端可通过 Bearer Token 连接此枢纽</span>
          </div>
          <label class="toggle">
            <input
              v-model="enabled"
              data-testid="mcp-enable-toggle"
              type="checkbox"
              @change="handleServiceToggle"
            />
            <span class="toggle-slider"></span>
          </label>
        </div>

        <div v-if="enabled" v-show="activeSection === 'service'" class="service-config">
          <div class="status-bar" :class="{ paused: killSwitch }">
            <span
              class="status-dot"
              :class="{ active: running && !killSwitch, danger: killSwitch }"
            ></span>
            <span class="status-text">
              {{
                killSwitch
                  ? '已开启紧急熔断（所有调用将被拒绝）'
                  : running
                    ? `服务运行中 · ${allowLan ? '0.0.0.0' : '127.0.0.1'}:${MCP_PORT}`
                    : '服务未启动'
              }}
            </span>
          </div>

          <div class="setting-item-inline">
            <div class="setting-label">
              <span>紧急熔断（暂停所有 MCP 访问）</span>
              <span class="setting-desc">保留配置与客户端密钥，立即拒绝全部工具列表与执行请求</span>
            </div>
            <label class="toggle">
              <input
                v-model="killSwitch"
                data-testid="mcp-kill-switch-toggle"
                type="checkbox"
                @change="handleKillSwitchToggle"
              />
              <span class="toggle-slider"></span>
            </label>
          </div>

          <div class="setting-item-inline">
            <div class="setting-label">
              <span>允许局域网访问（0.0.0.0）</span>
              <span class="setting-desc">默认仅绑定 127.0.0.1 本机回环；仅跨机调试时建议开启</span>
            </div>
            <label class="toggle">
              <input v-model="allowLan" type="checkbox" @change="handleServiceToggle" />
              <span class="toggle-slider"></span>
            </label>
          </div>

          <div class="setting-item">
            <label class="setting-label">服务端点</label>
            <div class="address-row">
              <code class="mono-text">{{ mcpEndpoint }}</code>
              <button class="btn btn-sm" @click="copyText(mcpEndpoint, '服务端点已复制')">
                复制地址
              </button>
            </div>
          </div>

          <div v-if="allowLegacyApiKey" class="notice-card warning-card">
            <div class="notice-body">
              <strong>当前仍启用旧版共享密钥兼容模式（?key=）</strong>
              <p>
                建议尽快在下方创建独立客户端并使用 Authorization: Bearer 鉴权，随后关闭旧版模式。
              </p>
            </div>
            <div class="notice-actions">
              <button
                class="btn btn-sm"
                @click="copyText(mcpEndpointWithKey, '旧版带密钥地址已复制')"
              >
                复制旧地址
              </button>
              <button class="btn btn-primary btn-sm" @click="disableLegacyCompatibility">
                关闭旧版兼容
              </button>
            </div>
          </div>

          <div v-if="issuedSecretBanner" class="notice-card secret-card">
            <div class="notice-body">
              <strong>{{ issuedSecretBanner.clientName }} 的新 Bearer Token（仅展示这一次）</strong>
              <code class="mono-text secret-code" data-testid="mcp-issued-token">{{
                issuedSecretBanner.plainToken
              }}</code>
            </div>
            <div class="notice-actions">
              <button
                class="btn btn-primary btn-sm"
                @click="copyText(issuedSecretBanner.plainToken, 'Bearer Token 已复制')"
              >
                复制 Token
              </button>
              <button class="btn btn-sm" @click="issuedSecretBanner = null">关闭</button>
            </div>
          </div>

          <h3 class="subsection-title">
            接入客户端
            <span class="count-badge">{{ clients.length }}</span>
          </h3>
          <p class="subsection-desc">
            为不同 Agent 签发独立 Token 与风险预设，可随时单独轮换或吊销。
          </p>

          <div class="client-create-row">
            <input
              v-model="newClientName"
              data-testid="mcp-client-name-input"
              class="text-input"
              type="text"
              maxlength="64"
              placeholder="输入客户端名称，例如 Codex CLI / Antigravity"
              @keyup.enter="handleCreateClient"
            />
            <select
              v-model="newClientPreset"
              data-testid="mcp-client-preset-select"
              class="select-input"
            >
              <option value="observer">只读观察者（默认）</option>
              <option value="developer">日常开发助手</option>
              <option value="custom">自定义</option>
            </select>
            <button
              data-testid="mcp-create-client-btn"
              class="btn btn-primary btn-sm"
              :disabled="creatingClient"
              @click="handleCreateClient"
            >
              创建客户端
            </button>
          </div>

          <div v-if="clients.length" class="card-list">
            <div v-for="client in clients" :key="client.clientId" class="client-card-wrap">
              <div class="list-card">
                <div class="list-card-main">
                  <div class="client-title-row">
                    <span class="client-name">{{ client.displayName }}</span>
                    <code class="token-prefix">{{ client.tokenPrefix }}</code>
                  </div>
                  <span class="client-meta">
                    {{
                      client.lastSeenAt
                        ? `最近调用 ${formatTimestamp(client.lastSeenAt)}`
                        : '尚未调用'
                    }}
                  </span>
                </div>
                <div class="list-card-actions">
                  <select
                    class="select-input select-sm"
                    :value="client.preset"
                    @change="handleClientPresetChange(client, $event)"
                  >
                    <option value="observer">只读观察者</option>
                    <option value="developer">日常开发助手</option>
                    <option value="custom">自定义</option>
                  </select>
                  <button
                    data-testid="mcp-client-policy-toggle"
                    class="btn btn-sm"
                    @click="toggleClientPolicyDrawer(client.clientId)"
                  >
                    {{ expandedClientId === client.clientId ? '收起权限' : '权限配置' }}
                  </button>
                  <button class="btn btn-sm" @click="handleRotateToken(client)">轮换</button>
                  <button class="btn btn-sm btn-danger" @click="handleDeleteClient(client)">
                    删除
                  </button>
                  <label class="toggle">
                    <input
                      :checked="client.enabled"
                      type="checkbox"
                      @change="handleClientEnabledChange(client, $event)"
                    />
                    <span class="toggle-slider"></span>
                  </label>
                </div>
              </div>

              <div v-if="expandedClientId === client.clientId" class="client-policy-drawer">
                <div class="setting-item-inline">
                  <div class="setting-label">
                    <span>专属浏览器允许域名</span>
                    <span class="setting-desc">与全局 Data Guard 白名单合并生效（逗号分隔）</span>
                  </div>
                  <div class="inline-number-row">
                    <input
                      v-model="clientDomainDrafts[client.clientId]"
                      class="text-input"
                      type="text"
                      placeholder="internal.example.com"
                    />
                    <button class="btn btn-sm" @click="handleSaveClientDomains(client)">
                      保存
                    </button>
                  </div>
                </div>

                <div class="policy-tool-list">
                  <div v-for="tool in builtinTools" :key="tool.mcpName" class="policy-tool-row">
                    <div class="tool-names">
                      <code class="tool-mcp-name">{{ tool.mcpName }}</code>
                      <span class="decision-badge" :class="`risk-${tool.riskLevel || 'R1'}`">
                        {{ tool.riskLevel || 'R1' }}
                      </span>
                    </div>
                    <select
                      :data-testid="`mcp-tool-policy-select-${tool.mcpName}`"
                      class="select-input select-sm"
                      :value="client.toolPolicies?.[tool.mcpName] || ''"
                      @change="handleClientToolPolicyChange(client, tool.mcpName, $event)"
                    >
                      <option value="">{{ tool.defaultDisabled ? '默认隐藏' : '跟随预设' }}</option>
                      <option v-if="tool.riskLevel !== 'R3'" value="allow">自动允许</option>
                      <option v-if="tool.riskLevel !== 'R3'" value="ask_once">15 分钟免审</option>
                      <option value="ask">每次审批</option>
                      <option value="deny">禁止暴露</option>
                    </select>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div v-else class="empty-state compact-empty">
            暂无客户端，请在上方创建并获取 Bearer Token
          </div>

          <h3 class="subsection-title section-gap">数据守卫（Data Guard）</h3>
          <p class="subsection-desc">
            在响应返回外部 Agent 前自动执行凭据脱敏、隐私保护与频率限制。
          </p>

          <div class="guard-box">
            <div class="setting-item-inline">
              <div class="setting-label">
                <span>自动脱敏高熵密钥与凭据</span>
                <span class="setting-desc"
                  >拦截 sk-、ghp_、AKIA、JWT、PEM 私钥等替换为 [REDACTED_SECRET]</span
                >
              </div>
              <label class="toggle">
                <input v-model="dataGuard.redactSecrets" type="checkbox" @change="saveDataGuard" />
                <span class="toggle-slider"></span>
              </label>
            </div>

            <div class="setting-item-inline">
              <div class="setting-label">
                <span>允许检索剪贴板收藏夹</span>
                <span class="setting-desc">默认关闭，避免长期收藏的敏感文本被外部代理检索</span>
              </div>
              <label class="toggle">
                <input
                  v-model="dataGuard.allowFavoriteClipboardSearch"
                  type="checkbox"
                  @change="saveDataGuard"
                />
                <span class="toggle-slider"></span>
              </label>
            </div>

            <div class="setting-item-inline">
              <div class="setting-label">
                <span>单客户端限频（次/分钟）</span>
                <span class="setting-desc">防止失控 Agent 高频轮询本地桌面接口</span>
              </div>
              <div class="inline-number-row">
                <input
                  v-model.number="dataGuard.rateLimitPerMinute"
                  class="text-input number-input"
                  type="number"
                  min="1"
                  max="600"
                />
                <button class="btn btn-sm" :disabled="savingGuard" @click="saveDataGuard">
                  保存
                </button>
              </div>
            </div>

            <div v-if="dataGuard.privacyAppBlacklist.length" class="blacklist-row">
              <span class="setting-desc">隐私应用过滤：</span>
              <code v-for="app in dataGuard.privacyAppBlacklist" :key="app" class="chip">{{
                app
              }}</code>
            </div>

            <div class="setting-item-inline domain-row">
              <div class="setting-label">
                <span>ZBrowser 全局允许域名</span>
                <span class="setting-desc"
                  >多个域名用逗号分隔（支持 *.example.com）；默认空列表拦截全部外网抓取</span
                >
              </div>
              <div class="inline-number-row">
                <input
                  v-model="browserAllowlistText"
                  class="text-input"
                  type="text"
                  placeholder="docs.example.com, *.github.com"
                />
                <button class="btn btn-sm" :disabled="savingGuard" @click="saveDataGuard">
                  保存
                </button>
              </div>
            </div>
          </div>

          <h3 class="subsection-title section-gap">一键接入本机 Agent</h3>
          <p class="subsection-desc">
            自动探测已安装的 AI
            客户端配置路径，支持非破坏性预览、哈希防冲突安全写入、快照撤销及连通性自检。
          </p>

          <div class="client-create-row">
            <input
              v-model="onboardingTokenInput"
              class="text-input"
              type="text"
              placeholder="粘贴或使用刚签发的 Bearer Token（用于生成配置与自检探测）"
            />
            <button class="btn btn-sm" :disabled="onboardingBusy" @click="handleProbeOnboarding">
              探测连通性
            </button>
          </div>

          <div
            v-if="probeResult"
            class="notice-card"
            :class="probeResult.ok ? 'secret-card' : 'warning-card'"
          >
            <div class="notice-body">
              <strong>{{ probeResult.ok ? 'MCP 端点连通正常' : 'MCP 端点探测失败' }}</strong>
              <p v-if="probeResult.ok">
                协议 {{ probeResult.protocolVersion }} · 可见工具 {{ probeResult.toolCount }} 个 ·
                延迟 {{ probeResult.latencyMs }}ms
              </p>
              <p v-else>{{ probeResult.error }}</p>
            </div>
          </div>

          <div class="card-list">
            <div v-for="agent in onboardingAgents" :key="agent.agentId" class="list-card">
              <div class="list-card-main">
                <div class="client-title-row">
                  <span class="client-name">{{ agent.displayName }}</span>
                  <span class="decision-badge">{{ agent.installed ? '已探测' : '未探测' }}</span>
                  <span class="decision-badge">{{ agent.configured ? '已配置' : '未配置' }}</span>
                </div>
                <code class="token-prefix">{{ agent.configPath }}</code>
              </div>
              <div class="list-card-actions">
                <button class="btn btn-sm" @click="handlePreviewOnboarding(agent.agentId)">
                  预览配置
                </button>
                <button
                  v-if="agent.hasBackup"
                  class="btn btn-sm btn-danger"
                  @click="handleRollbackOnboarding(agent.agentId)"
                >
                  撤销写入
                </button>
              </div>
            </div>
          </div>

          <div v-if="onboardingPreview" class="notice-card preview-card">
            <div class="notice-body">
              <strong>{{ onboardingPreview.configPath }} 配置预览</strong>
              <div class="notice-actions">
                <button
                  class="btn btn-sm"
                  @click="copyText(onboardingPreview.httpSnippet, 'HTTP 配置片段已复制')"
                >
                  复制 HTTP 片段
                </button>
                <button
                  class="btn btn-sm"
                  @click="copyText(onboardingPreview.stdioSnippet, 'stdio 桥接配置已复制')"
                >
                  复制 stdio 桥接
                </button>
                <button
                  v-if="onboardingPreview.supportsAutoApply"
                  class="btn btn-primary btn-sm"
                  :disabled="onboardingBusy"
                  @click="handleApplyOnboarding"
                >
                  安全写入配置
                </button>
                <button class="btn btn-sm" @click="onboardingPreview = null">关闭</button>
              </div>
              <pre class="tool-json preview-json">{{ onboardingPreview.mergedConfigPreview }}</pre>
            </div>
          </div>

          <div class="audit-header section-gap">
            <h3 class="subsection-title">
              内置桌面工具
              <span class="count-badge">{{ builtinTools.length }}</span>
            </h3>
            <button class="btn btn-sm" @click="builtinToolsExpanded = !builtinToolsExpanded">
              {{ builtinToolsExpanded ? '收起列表' : '展开全部' }}
            </button>
          </div>
          <p class="subsection-desc">
            由 CAI.Tools 原生提供的桌面感知、处理流、离线翻译、ZBrowser
            与受控动作工具（受客户端预设与审批浮窗控制）。
          </p>

          <div v-if="builtinToolsExpanded && builtinTools.length" class="card-list">
            <div v-for="tool in builtinTools" :key="tool.mcpName" class="tool-item">
              <div class="tool-top">
                <div class="tool-names">
                  <code class="tool-mcp-name">{{ tool.mcpName }}</code>
                  <span class="decision-badge" :class="`risk-${tool.riskLevel || 'R1'}`">
                    {{ tool.riskLevel || 'R1' }}
                  </span>
                </div>
                <button class="btn btn-sm" @click="openToolDetail(tool)">详情</button>
              </div>
              <p class="tool-desc">{{ tool.description }}</p>
            </div>
          </div>

          <h3 class="subsection-title section-gap">
            支持 MCP 的插件
            <span class="count-badge">{{ pluginGroups.length }}</span>
          </h3>
          <p class="subsection-desc">关闭某个插件后，它的所有 MCP 工具都会从服务端隐藏。</p>

          <div v-if="pluginGroups.length" class="plugin-list">
            <div v-for="plugin in pluginGroups" :key="plugin.pluginPath" class="plugin-item">
              <button
                class="plugin-head"
                type="button"
                @click="togglePluginExpand(plugin.pluginPath)"
              >
                <div class="plugin-left">
                  <svg
                    class="expand-icon"
                    :class="{ expanded: expandedPluginPath === plugin.pluginPath }"
                    width="12"
                    height="12"
                    viewBox="0 0 12 12"
                    fill="none"
                  >
                    <path
                      d="M4.5 2.5L8 6L4.5 9.5"
                      stroke="currentColor"
                      stroke-width="1.5"
                      stroke-linecap="round"
                      stroke-linejoin="round"
                    />
                  </svg>
                  <img
                    v-if="plugin.pluginLogo"
                    :src="plugin.pluginLogo"
                    :alt="plugin.pluginName"
                    class="plugin-logo"
                  />
                  <div v-else class="plugin-logo plugin-logo-fallback">
                    {{ plugin.pluginName.slice(0, 1) }}
                  </div>
                  <div class="plugin-info">
                    <span class="plugin-name">{{ plugin.pluginName }}</span>
                    <span class="plugin-meta"
                      >{{ plugin.tools.length }} 个工具 ·
                      {{ plugin.enabled ? '已暴露' : '已禁用' }}</span
                    >
                  </div>
                </div>
                <label class="toggle" @click.stop>
                  <input
                    :checked="plugin.enabled"
                    :disabled="savingPluginPath === plugin.pluginPath"
                    type="checkbox"
                    @change="handlePluginToggle(plugin, $event)"
                  />
                  <span class="toggle-slider"></span>
                </label>
              </button>

              <div class="plugin-tools" :class="{ open: expandedPluginPath === plugin.pluginPath }">
                <div class="plugin-tools-inner">
                  <div v-for="tool in plugin.tools" :key="tool.mcpName" class="tool-item">
                    <div class="tool-top">
                      <div class="tool-names">
                        <code class="tool-mcp-name">{{ tool.mcpName }}</code>
                        <code class="tool-original-name">{{ tool.toolName }}</code>
                      </div>
                      <button class="btn btn-sm" @click="openToolDetail(tool)">详情</button>
                    </div>
                    <p class="tool-desc">{{ tool.description }}</p>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div v-else class="empty-state">当前没有插件声明 MCP 工具</div>

          <div class="audit-header section-gap">
            <h3 class="subsection-title">
              调用审计日志
              <span class="count-badge">{{ auditLogs.length }}</span>
            </h3>
            <div class="audit-actions">
              <button
                data-testid="mcp-audit-refresh-btn"
                class="btn btn-sm"
                @click="refreshAuditLogs"
              >
                刷新
              </button>
              <button class="btn btn-sm" @click="clearAuditLogs">清空</button>
            </div>
          </div>
          <p class="subsection-desc">
            仅记录脱敏后的参数摘要与决策结论，最多保留最近 500 条于本机。
          </p>

          <div v-if="auditLogs.length" data-testid="mcp-audit-list" class="card-list">
            <div v-for="item in auditLogs" :key="item.id" class="audit-row">
              <div class="audit-top">
                <span class="audit-time">{{ formatTimestamp(item.timestamp) }}</span>
                <span class="audit-client">{{ item.clientDisplayName }}</span>
                <code class="tool-mcp-name">{{ item.toolName }}</code>
                <span class="decision-badge" :class="item.decision">{{ item.decision }}</span>
                <span v-if="item.redacted" class="decision-badge redacted">已脱敏</span>
                <span class="audit-duration">{{ item.durationMs }}ms</span>
              </div>
              <code class="audit-args">{{ item.argSummary }}</code>
            </div>
          </div>
          <div v-else class="empty-state compact-empty">暂无 MCP 调用记录</div>
        </div>
      </div>
    </Transition>

    <Transition name="slide">
      <DetailPanel v-if="selectedTool" :title="selectedTool.toolName" @back="closeToolDetail">
        <div class="tool-detail-content">
          <div class="tool-detail-card">
            <div class="tool-detail-header">
              <code class="tool-mcp-name">{{ selectedTool.mcpName }}</code>
              <p class="subsection-desc">
                {{ selectedTool.pluginName || '内置桌面工具' }} 的 MCP 工具 JSON 描述
              </p>
            </div>
            <pre class="tool-json">{{ selectedToolJson }}</pre>
          </div>
        </div>
      </DetailPanel>
    </Transition>
  </div>
</template>

<style scoped>
.content-panel {
  height: 100%;
  overflow: hidden;
  position: relative;
  background: var(--bg-color);
}

.scrollable-content {
  position: absolute;
  inset: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 20px;
}

.list-slide-enter-active,
.list-slide-leave-active {
  transition:
    transform 0.2s ease,
    opacity 0.15s ease;
}

.list-slide-enter-from,
.list-slide-leave-to {
  transform: translateX(-100%);
  opacity: 0;
}

.section-title {
  font-size: 20px;
  font-weight: 600;
  color: var(--text-color);
  margin: 0 0 8px 0;
}

.mcp-sections {
  display: flex;
  gap: 8px;
  margin: 12px 0 20px;
}

.section-desc {
  font-size: 13px;
  color: var(--text-secondary);
  margin: 0 0 24px 0;
}

.section-gap {
  margin-top: 24px;
}

.setting-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}

.setting-item-inline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.setting-label {
  font-size: 14px;
  color: var(--text-color);
  font-weight: 500;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.setting-desc {
  font-size: 12px;
  color: var(--text-secondary);
  font-weight: 400;
}

.service-config {
  margin-top: 20px;
  padding-top: 20px;
  border-top: 1px solid var(--divider-color);
}

.service-config > .setting-item {
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
}

.address-row {
  display: flex;
  gap: 8px;
  width: 100%;
  align-items: center;
}

.mono-text {
  flex: 1;
  font-family: 'SF Mono', 'Menlo', 'Monaco', monospace;
  font-size: 13px;
  padding: 8px 12px;
  background: var(--hover-bg);
  border-radius: 6px;
  color: var(--text-color);
  word-break: break-all;
}

.status-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 16px;
  padding: 10px 14px;
  background: var(--hover-bg);
  border-radius: 8px;
}

.status-bar.paused {
  border: 1px solid var(--danger-color, #ff3b30);
}

.status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-secondary);
  transition: background 0.3s;
  flex-shrink: 0;
}

.status-dot.active {
  background: var(--success-color, #34c759);
  box-shadow: 0 0 6px var(--success-color, #34c759);
}

.status-dot.danger {
  background: var(--danger-color, #ff3b30);
}

.status-text {
  font-size: 13px;
  color: var(--text-secondary);
}

.notice-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 8px;
  margin-bottom: 16px;
  border: 1px solid var(--divider-color);
  background: var(--card-bg);
}

.warning-card {
  border-color: var(--warning-color, #ff9f0a);
}

.secret-card {
  border-color: var(--primary-color, #0a84ff);
}

.notice-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1;
  font-size: 13px;
  color: var(--text-color);
}

.notice-body p {
  margin: 0;
  font-size: 12px;
  color: var(--text-secondary);
}

.secret-code {
  padding: 6px 10px;
}

.notice-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.subsection-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-color);
  margin: 0 0 6px 0;
  display: flex;
  align-items: center;
  gap: 8px;
}

.count-badge {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  background: var(--hover-bg);
  padding: 2px 8px;
  border-radius: 4px;
}

.subsection-desc {
  font-size: 13px;
  color: var(--text-secondary);
  margin: 0 0 12px 0;
}

.client-create-row {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
  flex-wrap: wrap;
}

.text-input,
.select-input {
  height: 32px;
  padding: 0 10px;
  border-radius: 6px;
  border: 1px solid var(--divider-color);
  background: var(--card-bg);
  color: var(--text-color);
  font-size: 13px;
}

.text-input {
  flex: 1;
  min-width: 180px;
}

.number-input {
  width: 82px;
  min-width: 82px;
  flex: 0 0 auto;
}

.select-sm {
  height: 28px;
  font-size: 12px;
}

.inline-number-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.card-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.list-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  background: var(--card-bg);
}

.list-card-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.client-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.client-name {
  font-size: 14px;
  font-weight: 500;
  color: var(--text-color);
}

.token-prefix {
  font-family: 'SF Mono', 'Menlo', 'Monaco', monospace;
  font-size: 12px;
  color: var(--text-secondary);
  background: var(--hover-bg);
  padding: 2px 6px;
  border-radius: 4px;
}

.client-meta {
  font-size: 12px;
  color: var(--text-secondary);
}

.list-card-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.btn-danger {
  color: var(--danger-color, #ff3b30);
}

.guard-box {
  padding: 12px 14px;
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  background: var(--card-bg);
}

.blacklist-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-top: 8px;
  border-top: 1px solid var(--divider-color);
}

.domain-row {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--divider-color);
  margin-bottom: 0;
}

.preview-card {
  margin-top: 12px;
}

.preview-json {
  max-height: 220px;
  overflow-y: auto;
  background: var(--hover-bg);
  border-radius: 6px;
}

.client-card-wrap {
  display: flex;
  flex-direction: column;
}

.client-policy-drawer {
  margin-top: -4px;
  padding: 12px 14px;
  border: 1px solid var(--divider-color);
  border-top: 0;
  border-radius: 0 0 8px 8px;
  background: var(--hover-bg);
}

.policy-tool-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 260px;
  overflow-y: auto;
  padding-top: 8px;
  border-top: 1px solid var(--divider-color);
}

.policy-tool-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 6px;
  border-radius: 6px;
  background: var(--card-bg);
}

.chip {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--hover-bg);
  color: var(--text-color);
}

.audit-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
}

.audit-actions {
  display: flex;
  gap: 8px;
}

.audit-row {
  padding: 10px 12px;
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  background: var(--card-bg);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.audit-top {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}

.audit-time,
.audit-duration {
  color: var(--text-secondary);
}

.audit-client {
  color: var(--text-color);
  font-weight: 500;
}

.decision-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--hover-bg);
  color: var(--text-color);
}

.decision-badge.denied,
.decision-badge.kill_switch,
.decision-badge.rate_limited {
  color: var(--danger-color, #ff3b30);
}

.decision-badge.redacted {
  color: var(--warning-color, #ff9f0a);
}

.decision-badge.risk-R0 {
  color: var(--success-color, #34c759);
}

.decision-badge.risk-R1 {
  color: var(--primary-color, #0a84ff);
}

.decision-badge.risk-R2 {
  color: var(--warning-color, #ff9f0a);
}

.decision-badge.risk-R3 {
  color: var(--danger-color, #ff3b30);
}

.audit-args {
  font-family: 'SF Mono', 'Menlo', 'Monaco', monospace;
  font-size: 11px;
  color: var(--text-secondary);
  word-break: break-all;
}

.plugin-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.plugin-item {
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  background: var(--card-bg);
  overflow: hidden;
}

.plugin-head {
  width: 100%;
  padding: 12px 14px;
  border: 0;
  background: transparent;
  display: flex;
  align-items: center;
  justify-content: space-between;
  cursor: pointer;
  text-align: left;
}

.plugin-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.expand-icon {
  color: var(--text-secondary);
  flex-shrink: 0;
  transition: transform 0.2s ease;
}

.expand-icon.expanded {
  transform: rotate(90deg);
}

.plugin-logo {
  width: 28px;
  height: 28px;
  border-radius: 6px;
  object-fit: cover;
  flex-shrink: 0;
}

.plugin-logo-fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--hover-bg);
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 600;
}

.plugin-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.plugin-name {
  color: var(--text-color);
  font-size: 14px;
  font-weight: 500;
}

.plugin-meta {
  color: var(--text-secondary);
  font-size: 12px;
}

.plugin-tools {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.25s ease;
}

.plugin-tools.open {
  grid-template-rows: 1fr;
}

.plugin-tools-inner {
  overflow: hidden;
  min-height: 0;
}

.plugin-tools.open .plugin-tools-inner {
  padding: 12px 14px 14px;
  border-top: 1px solid var(--divider-color);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tool-item {
  padding: 10px 12px;
  background: var(--hover-bg);
  border-radius: 6px;
}

.tool-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.tool-names {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.tool-mcp-name,
.tool-original-name {
  font-family: 'SF Mono', 'Menlo', 'Monaco', monospace;
  font-size: 12px;
}

.tool-mcp-name {
  color: var(--text-color);
}

.tool-original-name {
  color: var(--text-secondary);
}

.tool-desc {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--text-secondary);
  line-height: 1.5;
}

.tool-detail-content {
  padding: 20px;
}

.tool-detail-card {
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  background: var(--card-bg);
  overflow: hidden;
}

.tool-detail-header {
  padding: 14px;
  border-bottom: 1px solid var(--divider-color);
}

.tool-json {
  margin: 0;
  padding: 14px;
  font-family: 'SF Mono', 'Menlo', 'Monaco', monospace;
  font-size: 12px;
  line-height: 1.7;
  color: var(--text-color);
  white-space: pre-wrap;
  word-break: break-word;
}

.empty-state {
  padding: 20px;
  border-radius: 8px;
  background: var(--hover-bg);
  color: var(--text-secondary);
  text-align: center;
  font-size: 13px;
}

.compact-empty {
  padding: 14px;
}
</style>
