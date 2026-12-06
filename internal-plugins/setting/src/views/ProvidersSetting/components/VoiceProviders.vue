<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { useToast } from '@/components'

type VoiceProviderType = 'tts' | 'stt'

interface ProviderEntry {
  id: string
  type: VoiceProviderType
  label: string
  description: string
  source: 'builtin' | 'plugin'
  pluginName?: string
  pluginPath?: string
  pluginLogo?: string
}

interface ProviderSettings {
  enabled: Partial<Record<string, string[]>>
  defaultId: Partial<Record<string, string>>
  params: Record<string, Record<string, unknown>>
}

interface TtsVoiceInfo {
  id: string
  name: string
  locale?: string
  tag?: string
  default?: boolean
}

interface RuntimeStatus {
  status: 'idle' | 'downloading' | 'extracting' | 'initializing' | 'ready' | 'error'
  progress?: number
  message?: string
  error?: string
  installed?: boolean
  diskBytes?: number
}

interface LocalVoiceStatusPayload {
  tts: RuntimeStatus
  stt: RuntimeStatus
  manifests?: {
    tts?: { engineName: string; license: string; approxSizeLabel: string }
    stt?: { engineName: string; license: string; approxSizeLabel: string }
  }
}

interface AiProviderItem {
  id: string
  name: string
  apiUrl: string
  apiFormat: string
  enabled: boolean
}

const { success, error } = useToast()

const ttsProviders = ref<ProviderEntry[]>([])
const sttProviders = ref<ProviderEntry[]>([])
const aiProviders = ref<AiProviderItem[]>([])
const settings = ref<ProviderSettings>({ enabled: {}, defaultId: {}, params: {} })
const localStatus = ref<LocalVoiceStatusPayload>({
  tts: { status: 'idle', installed: false, progress: 0 },
  stt: { status: 'idle', installed: false, progress: 0 }
})
const voicesByProvider = reactive<Record<string, TtsVoiceInfo[]>>({})
const loading = ref(true)
const testingId = ref<string | null>(null)
let previewAudio: HTMLAudioElement | null = null
let previewObjectUrl: string | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null

const rateOptions = [
  { value: '-30%', label: '较慢 (-30%)' },
  { value: '-15%', label: '稍慢 (-15%)' },
  { value: '+0%', label: '正常 (+0%)' },
  { value: '+15%', label: '稍快 (+15%)' },
  { value: '+30%', label: '较快 (+30%)' }
]

const languageOptions = [
  { value: '', label: '自动检测' },
  { value: 'zh', label: '中文 (zh)' },
  { value: 'en', label: '英语 (en)' },
  { value: 'ja', label: '日语 (ja)' },
  { value: 'ko', label: '韩语 (ko)' }
]

const openAiCompatibleProviders = computed(() =>
  aiProviders.value.filter(
    (p) => p.enabled && (p.apiFormat === 'openai-chat' || p.apiFormat === 'openai-responses')
  )
)

const ttsEnabledIds = computed(() => new Set(settings.value.enabled.tts || []))
const sttEnabledIds = computed(() => new Set(settings.value.enabled.stt || []))
const ttsDefaultId = computed(() => settings.value.defaultId.tts)
const sttDefaultId = computed(() => settings.value.defaultId.stt)

const pluginTtsProviders = computed(() => ttsProviders.value.filter((p) => p.source === 'plugin'))
const pluginSttProviders = computed(() => sttProviders.value.filter((p) => p.source === 'plugin'))

/**
 * 读取指定提供商的持久化参数对象。
 * @param providerId 提供商唯一标识。
 * @returns 参数字典。
 */
function paramsOf(providerId: string): Record<string, unknown> {
  return settings.value.params[providerId] || {}
}

/**
 * 读取字符串型配置字段。
 * @param providerId 提供商标识。
 * @param key 参数键名。
 * @param fallback 缺省值。
 * @returns 字符串值。
 */
function paramStr(providerId: string, key: string, fallback = ''): string {
  const val = paramsOf(providerId)[key]
  return typeof val === 'string' ? val : fallback
}

/**
 * 判断某个语音提供商是否处于启用状态。
 * @param type 语音能力类型。
 * @param id 提供商标识。
 * @returns 已启用时为 true。
 */
function isEnabled(type: VoiceProviderType, id: string): boolean {
  return type === 'tts' ? ttsEnabledIds.value.has(id) : sttEnabledIds.value.has(id)
}

/**
 * 判断某个语音提供商是否为当前默认项。
 * @param type 语音能力类型。
 * @param id 提供商标识。
 * @returns 为默认项时为 true。
 */
function isDefault(type: VoiceProviderType, id: string): boolean {
  return (type === 'tts' ? ttsDefaultId.value : sttDefaultId.value) === id
}

/**
 * 将字节数格式化为 MB 展示文案。
 * @param bytes 字节数。
 * @returns 可读大小文本。
 */
function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * 拉取全部语音提供商、AI 供应商、本地神经语音状态与音色列表。
 * @returns 加载完成后结束的 Promise。
 */
async function load(): Promise<void> {
  loading.value = true
  try {
    const [ttsRes, sttRes, setRes, localRes, aiRes] = await Promise.all([
      window.ztools.internal.providers.getAll('tts'),
      window.ztools.internal.providers.getAll('stt'),
      window.ztools.internal.providers.getSettings(),
      window.ztools.internal.providers.getLocalVoiceStatus(),
      window.ztools.internal.aiProviders.getAll()
    ])
    if (ttsRes.success && ttsRes.data) ttsProviders.value = ttsRes.data as ProviderEntry[]
    if (sttRes.success && sttRes.data) sttProviders.value = sttRes.data as ProviderEntry[]
    if (setRes.success && setRes.data) settings.value = setRes.data
    if (localRes.success && localRes.data) {
      localStatus.value = localRes.data
      ensurePollingIfBusy()
    }
    if (aiRes.success && aiRes.data?.providers) {
      aiProviders.value = aiRes.data.providers
    }
    // 并行拉取三个内置 TTS 通道的音色列表，单个失败不影响页面展示。
    await Promise.all(
      ['builtin-system-tts', 'builtin-local-tts', 'builtin-openai-tts'].map(async (id) => {
        const res = await window.ztools.internal.providers.listVoices(id)
        if (res.success && res.data) voicesByProvider[id] = res.data
      })
    )
  } catch (err) {
    console.error('加载语音提供商失败:', err)
    error('加载语音提供商失败')
  } finally {
    loading.value = false
  }
}

/**
 * 刷新本地神经语音下载/解压状态；若已停止下载则结束轮询。
 * @returns 状态刷新完成后结束的 Promise。
 */
async function refreshLocalStatus(): Promise<void> {
  try {
    const res = await window.ztools.internal.providers.getLocalVoiceStatus()
    if (res.success && res.data) {
      localStatus.value = res.data
    }
    const busy =
      isBusyStatus(localStatus.value.tts.status) || isBusyStatus(localStatus.value.stt.status)
    if (!busy) stopPolling()
  } catch {
    /* 轮询失败忽略，等待下一次刷新 */
  }
}

/**
 * 判断状态是否处于下载或解压进行中。
 * @param status 状态标识。
 * @returns 进行中时为 true。
 */
function isBusyStatus(status: RuntimeStatus['status']): boolean {
  return status === 'downloading' || status === 'extracting' || status === 'initializing'
}

/**
 * 若存在进行中的本地模型下载则启动定时状态轮询。
 * @returns 无返回值。
 */
function ensurePollingIfBusy(): void {
  const busy =
    isBusyStatus(localStatus.value.tts.status) || isBusyStatus(localStatus.value.stt.status)
  if (busy && !pollTimer) {
    pollTimer = setInterval(() => void refreshLocalStatus(), 1000)
  }
}

/**
 * 停止状态轮询定时器。
 * @returns 无返回值。
 */
function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

/**
 * 切换指定语音提供商的启用状态。
 * @param providerId 提供商标识。
 * @param enabled 目标启用状态。
 * @returns 持久化完成后结束的 Promise。
 */
async function handleToggle(providerId: string, enabled: boolean): Promise<void> {
  try {
    const res = await window.ztools.internal.providers.setEnabled(providerId, enabled)
    if (res.success && res.data) {
      settings.value = res.data
      success(enabled ? '已启用' : '已禁用')
    } else {
      error(res.error || '操作失败')
    }
  } catch {
    error('操作失败')
  }
}

/**
 * 将指定语音提供商设为默认通道。
 * @param type 语音能力类型。
 * @param providerId 提供商标识。
 * @param label 展示名称。
 * @returns 持久化完成后结束的 Promise。
 */
async function handleSetDefault(
  type: VoiceProviderType,
  providerId: string,
  label: string
): Promise<void> {
  try {
    const res = await window.ztools.internal.providers.setDefault(type, providerId)
    if (res.success && res.data) {
      settings.value = res.data
      success(`已设为默认：${label}`)
    } else {
      error(res.error || '设置默认失败')
    }
  } catch {
    error('设置默认失败')
  }
}

/**
 * 更新并保存指定语音提供商的单个参数字段。
 * @param providerId 提供商标识。
 * @param key 参数名。
 * @param value 新参数值。
 * @returns 保存完成后结束的 Promise。
 */
async function updateParam(providerId: string, key: string, value: unknown): Promise<void> {
  const next = { ...paramsOf(providerId), [key]: value }
  try {
    const res = await window.ztools.internal.providers.setParams(providerId, next)
    if (res.success && res.data) {
      settings.value = res.data
    } else {
      error(res.error || '保存参数失败')
    }
  } catch {
    error('保存参数失败')
  }
}

/**
 * 停止当前正在播放的试听音频并释放对象 URL。
 * @returns 无返回值。
 */
function stopPreviewAudio(): void {
  if (previewAudio) {
    previewAudio.pause()
    previewAudio = null
  }
  if (previewObjectUrl) {
    URL.revokeObjectURL(previewObjectUrl)
    previewObjectUrl = null
  }
}

/**
 * 使用指定 TTS 提供商合成固定短句并在页面内试听。
 * @param providerId 目标 TTS 提供商标识。
 * @returns 试听请求完成后结束的 Promise。
 */
async function handleTestVoice(providerId: string): Promise<void> {
  stopPreviewAudio()
  testingId.value = providerId
  try {
    const res = await window.ztools.internal.providers.testVoice({
      providerId,
      voice: paramStr(providerId, 'voice') || undefined,
      rate: paramStr(providerId, 'rate') || '+0%'
    })
    if (!res.success || !res.data?.audioBase64) {
      error(res.error || '语音试听失败')
      return
    }
    const binary = atob(res.data.audioBase64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    const blob = new Blob([bytes], { type: res.data.mimeType || 'audio/wav' })
    previewObjectUrl = URL.createObjectURL(blob)
    const audio = new Audio(previewObjectUrl)
    previewAudio = audio
    audio.onended = () => stopPreviewAudio()
    audio.onerror = () => stopPreviewAudio()
    await audio.play()
  } catch (err) {
    error(err instanceof Error ? err.message : '语音试听失败')
  } finally {
    testingId.value = null
  }
}

/**
 * 触发按需下载本地神经语音运行时与模型。
 * @param kind 本地语音能力类型（tts 或 stt）。
 * @returns 请求提交完成后结束的 Promise。
 */
async function handleDownloadLocal(kind: VoiceProviderType): Promise<void> {
  try {
    const res = await window.ztools.internal.providers.downloadLocalVoice(kind)
    if (!res.success) {
      error(res.error || '启动下载失败')
      return
    }
    if (res.data) localStatus.value[kind] = res.data
    ensurePollingIfBusy()
  } catch {
    error('启动下载失败')
  }
}

/**
 * 取消正在进行的本地神经语音下载。
 * @param kind 本地语音能力类型。
 * @returns 取消请求完成后结束的 Promise。
 */
async function handleCancelLocal(kind: VoiceProviderType): Promise<void> {
  try {
    const res = await window.ztools.internal.providers.cancelLocalVoiceDownload(kind)
    if (res.success && res.data) localStatus.value[kind] = res.data
  } catch {
    error('取消下载失败')
  }
}

/**
 * 卸载并清理已下载的本地神经语音模型文件。
 * @param kind 本地语音能力类型。
 * @returns 清理完成后结束的 Promise。
 */
async function handleUninstallLocal(kind: VoiceProviderType): Promise<void> {
  try {
    const res = await window.ztools.internal.providers.uninstallLocalVoice(kind)
    if (res.success && res.data) {
      localStatus.value[kind] = res.data
      success('已清理本地模型文件')
    } else {
      error(res.error || '清理失败')
    }
  } catch {
    error('清理失败')
  }
}

onMounted(load)
onUnmounted(() => {
  stopPolling()
  stopPreviewAudio()
})
</script>

<template>
  <div class="content-panel" data-testid="voice-providers-panel">
    <div class="scrollable-content">
      <div class="section-title">语音合成（朗读 / TTS）</div>

      <!-- 1. 本地神经语音（Kokoro，免费离线高音质，按需下载） -->
      <div class="card provider-card" data-testid="voice-card-local-tts">
        <div class="provider-top">
          <div class="provider-info">
            <div class="provider-header">
              <h3 class="card-title">本地神经语音（Kokoro）</h3>
              <span class="source-badge builtin-badge">离线高音质</span>
              <span class="meta-tag">{{
                localStatus.manifests?.tts?.license || 'Apache-2.0'
              }}</span>
            </div>
            <p class="card-desc">
              免费离线自然中英语音，按需下载至本地数据目录（{{
                localStatus.manifests?.tts?.approxSizeLabel || '约 165 MB'
              }}），不随安装包捆绑。
            </p>
            <div class="status-line">
              <span v-if="localStatus.tts.installed" class="status-ready">
                已就绪 {{ formatSize(localStatus.tts.diskBytes) }}
              </span>
              <span v-else-if="isBusyStatus(localStatus.tts.status)" class="status-busy">
                {{ localStatus.tts.message || '正在下载…' }}
                <template v-if="typeof localStatus.tts.progress === 'number'">
                  ({{ localStatus.tts.progress }}%)
                </template>
              </span>
              <span v-else-if="localStatus.tts.status === 'error'" class="status-error">
                {{ localStatus.tts.error || '下载失败' }}
              </span>
              <span v-else class="status-idle">未下载模型</span>
            </div>
            <div v-if="isBusyStatus(localStatus.tts.status)" class="progress-track">
              <div
                class="progress-bar"
                :style="{ width: `${Math.min(100, Math.max(0, localStatus.tts.progress || 0))}%` }"
              />
            </div>
          </div>
          <div class="provider-actions">
            <button
              v-if="!localStatus.tts.installed && !isBusyStatus(localStatus.tts.status)"
              class="text-btn primary-outline"
              @click="handleDownloadLocal('tts')"
            >
              下载模型
            </button>
            <button
              v-if="isBusyStatus(localStatus.tts.status)"
              class="text-btn"
              @click="handleCancelLocal('tts')"
            >
              取消
            </button>
            <button
              v-if="localStatus.tts.installed"
              class="text-btn"
              @click="handleUninstallLocal('tts')"
            >
              清理模型
            </button>
            <button
              class="text-btn"
              :disabled="!localStatus.tts.installed || testingId === 'builtin-local-tts'"
              @click="handleTestVoice('builtin-local-tts')"
            >
              {{ testingId === 'builtin-local-tts' ? '合成中…' : '试听' }}
            </button>
            <button
              class="text-btn"
              :class="{ 'text-btn-active': isDefault('tts', 'builtin-local-tts') }"
              :disabled="!localStatus.tts.installed"
              @click="handleSetDefault('tts', 'builtin-local-tts', '本地神经语音（Kokoro）')"
            >
              {{ isDefault('tts', 'builtin-local-tts') ? '默认' : '设为默认' }}
            </button>
          </div>
        </div>
        <div v-if="localStatus.tts.installed" class="provider-fields">
          <label class="inline-field">
            <span>默认音色</span>
            <select
              class="select"
              :value="paramStr('builtin-local-tts', 'voice', 'zf_001')"
              @change="
                updateParam(
                  'builtin-local-tts',
                  'voice',
                  ($event.target as HTMLSelectElement).value
                )
              "
            >
              <option
                v-for="v in voicesByProvider['builtin-local-tts'] || []"
                :key="v.id"
                :value="v.id"
              >
                {{ v.name }} · {{ v.tag || v.locale }}
              </option>
            </select>
          </label>
          <label class="inline-field">
            <span>默认语速</span>
            <select
              class="select"
              :value="paramStr('builtin-local-tts', 'rate', '+0%')"
              @change="
                updateParam('builtin-local-tts', 'rate', ($event.target as HTMLSelectElement).value)
              "
            >
              <option v-for="opt in rateOptions" :key="opt.value" :value="opt.value">
                {{ opt.label }}
              </option>
            </select>
          </label>
        </div>
      </div>

      <!-- 2. 系统原生语音（零配置离线兜底） -->
      <div class="card provider-card" data-testid="voice-card-system-tts">
        <div class="provider-top">
          <div class="provider-info">
            <div class="provider-header">
              <h3 class="card-title">系统原生语音（离线）</h3>
              <span class="source-badge builtin-badge">内置 · 免配置</span>
            </div>
            <p class="card-desc">
              使用操作系统自带语音引擎（Windows OneCore / macOS say），零下载、纯离线开箱可用。
            </p>
          </div>
          <div class="provider-actions">
            <button
              class="text-btn"
              :disabled="testingId === 'builtin-system-tts'"
              @click="handleTestVoice('builtin-system-tts')"
            >
              {{ testingId === 'builtin-system-tts' ? '合成中…' : '试听' }}
            </button>
            <button
              class="text-btn"
              :class="{ 'text-btn-active': isDefault('tts', 'builtin-system-tts') }"
              @click="handleSetDefault('tts', 'builtin-system-tts', '系统原生语音（离线）')"
            >
              {{ isDefault('tts', 'builtin-system-tts') ? '默认' : '设为默认' }}
            </button>
          </div>
        </div>
        <div class="provider-fields">
          <label class="inline-field">
            <span>系统音色</span>
            <select
              class="select"
              :value="paramStr('builtin-system-tts', 'voice', '')"
              @change="
                updateParam(
                  'builtin-system-tts',
                  'voice',
                  ($event.target as HTMLSelectElement).value
                )
              "
            >
              <option value="">跟随系统默认音色</option>
              <option
                v-for="v in voicesByProvider['builtin-system-tts'] || []"
                :key="v.id"
                :value="v.id"
              >
                {{ v.name }} <template v-if="v.tag">· {{ v.tag }}</template>
              </option>
            </select>
          </label>
          <label class="inline-field">
            <span>默认语速</span>
            <select
              class="select"
              :value="paramStr('builtin-system-tts', 'rate', '+0%')"
              @change="
                updateParam(
                  'builtin-system-tts',
                  'rate',
                  ($event.target as HTMLSelectElement).value
                )
              "
            >
              <option v-for="opt in rateOptions" :key="opt.value" :value="opt.value">
                {{ opt.label }}
              </option>
            </select>
          </label>
        </div>
      </div>

      <!-- 3. OpenAI 兼容语音合成 -->
      <div class="card provider-card" data-testid="voice-card-openai-tts">
        <div class="provider-top">
          <div class="provider-info">
            <div class="provider-header">
              <h3 class="card-title">OpenAI 兼容语音合成</h3>
              <span class="source-badge builtin-badge">内置 · 复用 AI 密钥</span>
            </div>
            <p class="card-desc">
              调用已配置 AI 供应商的 /audio/speech 接口，支持 OpenAI TTS 及各类开源/云端兼容网关。
            </p>
          </div>
          <div class="provider-actions">
            <button
              class="text-btn"
              :disabled="
                openAiCompatibleProviders.length === 0 || testingId === 'builtin-openai-tts'
              "
              @click="handleTestVoice('builtin-openai-tts')"
            >
              {{ testingId === 'builtin-openai-tts' ? '合成中…' : '试听' }}
            </button>
            <button
              class="text-btn"
              :class="{ 'text-btn-active': isDefault('tts', 'builtin-openai-tts') }"
              @click="handleSetDefault('tts', 'builtin-openai-tts', 'OpenAI 兼容语音合成')"
            >
              {{ isDefault('tts', 'builtin-openai-tts') ? '默认' : '设为默认' }}
            </button>
          </div>
        </div>
        <div class="provider-fields">
          <label class="inline-field">
            <span>AI 供应商</span>
            <select
              class="select"
              :value="paramStr('builtin-openai-tts', 'aiProviderId', '')"
              @change="
                updateParam(
                  'builtin-openai-tts',
                  'aiProviderId',
                  ($event.target as HTMLSelectElement).value
                )
              "
            >
              <option value="">自动选用首个可用 OpenAI 兼容供应商</option>
              <option v-for="ai in openAiCompatibleProviders" :key="ai.id" :value="ai.id">
                {{ ai.name }}
              </option>
            </select>
          </label>
          <label class="inline-field">
            <span>模型名</span>
            <input
              class="input"
              :value="paramStr('builtin-openai-tts', 'model', 'tts-1')"
              placeholder="tts-1"
              @change="
                updateParam(
                  'builtin-openai-tts',
                  'model',
                  ($event.target as HTMLInputElement).value.trim() || 'tts-1'
                )
              "
            />
          </label>
          <label class="inline-field">
            <span>音色</span>
            <input
              class="input"
              list="openai-tts-voices"
              :value="paramStr('builtin-openai-tts', 'voice', 'alloy')"
              placeholder="alloy"
              @change="
                updateParam(
                  'builtin-openai-tts',
                  'voice',
                  ($event.target as HTMLInputElement).value.trim() || 'alloy'
                )
              "
            />
            <datalist id="openai-tts-voices">
              <option
                v-for="v in voicesByProvider['builtin-openai-tts'] || []"
                :key="v.id"
                :value="v.id"
              >
                {{ v.name }} · {{ v.tag }}
              </option>
            </datalist>
          </label>
        </div>
      </div>

      <!-- 4. 插件 TTS 列表 -->
      <div v-if="pluginTtsProviders.length > 0" class="provider-list">
        <div v-for="p in pluginTtsProviders" :key="p.id" class="card provider-item">
          <div class="provider-info">
            <div class="provider-header">
              <h3 class="card-title">{{ p.label }}</h3>
              <span class="source-badge plugin-badge">插件</span>
              <span v-if="p.pluginName" class="plugin-name">来自：{{ p.pluginName }}</span>
            </div>
            <p v-if="p.description" class="card-desc">{{ p.description }}</p>
          </div>
          <div class="provider-actions">
            <button
              class="text-btn"
              :disabled="!isEnabled('tts', p.id) || testingId === p.id"
              @click="handleTestVoice(p.id)"
            >
              {{ testingId === p.id ? '合成中…' : '试听' }}
            </button>
            <button
              class="text-btn"
              :class="{ 'text-btn-active': isDefault('tts', p.id) }"
              :disabled="!isEnabled('tts', p.id)"
              @click="handleSetDefault('tts', p.id, p.label)"
            >
              {{ isDefault('tts', p.id) ? '默认' : '设为默认' }}
            </button>
            <label class="toggle toggle-sm">
              <input
                type="checkbox"
                :checked="isEnabled('tts', p.id)"
                @change="handleToggle(p.id, ($event.target as HTMLInputElement).checked)"
              />
              <span class="toggle-slider"></span>
            </label>
          </div>
        </div>
      </div>

      <div class="section-title stt-section">语音识别（转写 / STT）</div>

      <!-- 5. 本地离线 STT（SenseVoice-Small） -->
      <div class="card provider-card" data-testid="voice-card-local-stt">
        <div class="provider-top">
          <div class="provider-info">
            <div class="provider-header">
              <h3 class="card-title">本地离线语音识别（SenseVoice）</h3>
              <span class="source-badge builtin-badge">离线免费</span>
              <span class="meta-tag">{{
                localStatus.manifests?.stt?.license || 'Apache-2.0'
              }}</span>
            </div>
            <p class="card-desc">
              免费离线中英日韩粤高精度转写，按需下载（{{
                localStatus.manifests?.stt?.approxSizeLabel || '约 245 MB'
              }}），录音仅在本地处理。
            </p>
            <div class="status-line">
              <span v-if="localStatus.stt.installed" class="status-ready">
                已就绪 {{ formatSize(localStatus.stt.diskBytes) }}
              </span>
              <span v-else-if="isBusyStatus(localStatus.stt.status)" class="status-busy">
                {{ localStatus.stt.message || '正在下载…' }}
                <template v-if="typeof localStatus.stt.progress === 'number'">
                  ({{ localStatus.stt.progress }}%)
                </template>
              </span>
              <span v-else-if="localStatus.stt.status === 'error'" class="status-error">
                {{ localStatus.stt.error || '下载失败' }}
              </span>
              <span v-else class="status-idle">未下载模型</span>
            </div>
            <div v-if="isBusyStatus(localStatus.stt.status)" class="progress-track">
              <div
                class="progress-bar"
                :style="{ width: `${Math.min(100, Math.max(0, localStatus.stt.progress || 0))}%` }"
              />
            </div>
          </div>
          <div class="provider-actions">
            <button
              v-if="!localStatus.stt.installed && !isBusyStatus(localStatus.stt.status)"
              class="text-btn primary-outline"
              @click="handleDownloadLocal('stt')"
            >
              下载模型
            </button>
            <button
              v-if="isBusyStatus(localStatus.stt.status)"
              class="text-btn"
              @click="handleCancelLocal('stt')"
            >
              取消
            </button>
            <button
              v-if="localStatus.stt.installed"
              class="text-btn"
              @click="handleUninstallLocal('stt')"
            >
              清理模型
            </button>
            <button
              class="text-btn"
              :class="{ 'text-btn-active': isDefault('stt', 'builtin-local-stt') }"
              :disabled="!localStatus.stt.installed"
              @click="
                handleSetDefault('stt', 'builtin-local-stt', '本地离线语音识别（SenseVoice）')
              "
            >
              {{ isDefault('stt', 'builtin-local-stt') ? '默认' : '设为默认' }}
            </button>
          </div>
        </div>
        <div v-if="localStatus.stt.installed" class="provider-fields">
          <label class="inline-field">
            <span>默认语言</span>
            <select
              class="select"
              :value="paramStr('builtin-local-stt', 'language', '')"
              @change="
                updateParam(
                  'builtin-local-stt',
                  'language',
                  ($event.target as HTMLSelectElement).value
                )
              "
            >
              <option v-for="opt in languageOptions" :key="opt.value" :value="opt.value">
                {{ opt.label }}
              </option>
            </select>
          </label>
        </div>
      </div>

      <!-- 6. OpenAI 兼容语音识别 -->
      <div class="card provider-card" data-testid="voice-card-openai-stt">
        <div class="provider-top">
          <div class="provider-info">
            <div class="provider-header">
              <h3 class="card-title">OpenAI 兼容语音识别</h3>
              <span class="source-badge builtin-badge">内置 · 复用 AI 密钥</span>
            </div>
            <p class="card-desc">
              调用已配置 AI 供应商的 /audio/transcriptions 接口（支持 Whisper / SenseVoice
              兼容服务）。
            </p>
          </div>
          <div class="provider-actions">
            <button
              class="text-btn"
              :class="{ 'text-btn-active': isDefault('stt', 'builtin-openai-stt') }"
              @click="handleSetDefault('stt', 'builtin-openai-stt', 'OpenAI 兼容语音识别')"
            >
              {{ isDefault('stt', 'builtin-openai-stt') ? '默认' : '设为默认' }}
            </button>
          </div>
        </div>
        <div class="provider-fields">
          <label class="inline-field">
            <span>AI 供应商</span>
            <select
              class="select"
              :value="paramStr('builtin-openai-stt', 'aiProviderId', '')"
              @change="
                updateParam(
                  'builtin-openai-stt',
                  'aiProviderId',
                  ($event.target as HTMLSelectElement).value
                )
              "
            >
              <option value="">自动选用首个可用 OpenAI 兼容供应商</option>
              <option v-for="ai in openAiCompatibleProviders" :key="ai.id" :value="ai.id">
                {{ ai.name }}
              </option>
            </select>
          </label>
          <label class="inline-field">
            <span>转写模型</span>
            <input
              class="input"
              :value="paramStr('builtin-openai-stt', 'model', 'whisper-1')"
              placeholder="whisper-1"
              @change="
                updateParam(
                  'builtin-openai-stt',
                  'model',
                  ($event.target as HTMLInputElement).value.trim() || 'whisper-1'
                )
              "
            />
          </label>
          <label class="inline-field">
            <span>默认语言</span>
            <select
              class="select"
              :value="paramStr('builtin-openai-stt', 'language', '')"
              @change="
                updateParam(
                  'builtin-openai-stt',
                  'language',
                  ($event.target as HTMLSelectElement).value
                )
              "
            >
              <option v-for="opt in languageOptions" :key="opt.value" :value="opt.value">
                {{ opt.label }}
              </option>
            </select>
          </label>
        </div>
      </div>

      <!-- 7. 插件 STT 列表 -->
      <div v-if="pluginSttProviders.length > 0" class="provider-list">
        <div v-for="p in pluginSttProviders" :key="p.id" class="card provider-item">
          <div class="provider-info">
            <div class="provider-header">
              <h3 class="card-title">{{ p.label }}</h3>
              <span class="source-badge plugin-badge">插件</span>
              <span v-if="p.pluginName" class="plugin-name">来自：{{ p.pluginName }}</span>
            </div>
            <p v-if="p.description" class="card-desc">{{ p.description }}</p>
          </div>
          <div class="provider-actions">
            <button
              class="text-btn"
              :class="{ 'text-btn-active': isDefault('stt', p.id) }"
              :disabled="!isEnabled('stt', p.id)"
              @click="handleSetDefault('stt', p.id, p.label)"
            >
              {{ isDefault('stt', p.id) ? '默认' : '设为默认' }}
            </button>
            <label class="toggle toggle-sm">
              <input
                type="checkbox"
                :checked="isEnabled('stt', p.id)"
                @change="handleToggle(p.id, ($event.target as HTMLInputElement).checked)"
              />
              <span class="toggle-slider"></span>
            </label>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.content-panel {
  position: relative;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg-color);
}
.scrollable-content {
  position: absolute;
  inset: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 20px;
}
.section-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-secondary);
  margin: 0 0 12px;
}
.stt-section {
  margin-top: 24px;
}
.provider-card,
.provider-item {
  padding: 16px;
  margin-bottom: 12px;
}
.provider-top,
.provider-item {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.provider-info {
  flex: 1;
  min-width: 0;
}
.provider-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  flex-wrap: wrap;
}
.card-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-color);
  margin: 0;
}
.card-desc {
  font-size: 12px;
  color: var(--text-secondary);
  line-height: 1.5;
  margin: 0;
}
.source-badge {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 11px;
  line-height: 1;
}
.builtin-badge {
  color: var(--primary-color);
  background: var(--primary-light-bg);
}
.plugin-badge {
  color: #0891b2;
  background: rgba(8, 145, 178, 0.12);
}
.meta-tag,
.plugin-name {
  font-size: 11px;
  color: var(--text-secondary);
}
.status-line {
  margin-top: 8px;
  font-size: 12px;
}
.status-ready {
  color: var(--success-color, #16a34a);
}
.status-busy {
  color: var(--primary-color);
}
.status-error {
  color: var(--danger-color, #dc2626);
}
.status-idle {
  color: var(--text-secondary);
}
.progress-track {
  margin-top: 8px;
  height: 6px;
  border-radius: 999px;
  background: var(--control-bg);
  overflow: hidden;
}
.progress-bar {
  height: 100%;
  background: var(--primary-color);
  transition: width 0.25s ease;
}
.provider-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  flex-wrap: wrap;
}
.provider-fields {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--divider-color);
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px 14px;
}
.inline-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: var(--text-secondary);
}
.inline-field .input,
.inline-field .select {
  width: 100%;
}
.text-btn {
  font-size: 12px;
  padding: 5px 10px;
  border: 1px solid var(--divider-color);
  background: transparent;
  color: var(--text-secondary);
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.2s;
}
.text-btn:hover:not(:disabled) {
  border-color: var(--primary-color);
  color: var(--primary-color);
}
.text-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.text-btn-active,
.primary-outline {
  border-color: var(--primary-color);
  color: var(--primary-color);
  background: var(--primary-light-bg);
}
.toggle-sm {
  display: flex;
  align-items: center;
  width: 36px;
  height: 20px;
  margin: 0;
}
.toggle-sm .toggle-slider {
  border-radius: 20px;
}
.toggle-sm .toggle-slider::before {
  width: 12px;
  height: 12px;
}
.toggle-sm input:checked + .toggle-slider::before {
  transform: translateX(16px);
}
</style>
