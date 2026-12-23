<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useToast } from '@/components'
import {
  GITHUB_ISSUES_URL,
  GITHUB_RELEASES_URL,
  GITHUB_RELEASES_PRIVATE,
  isPreviewVersion
} from '@shared/updateSource'
import { LOCAL_MAINTAINER_NAME, LOCAL_PRODUCT_NAME } from '@shared/localEdition'

const { success, error } = useToast()
const appVersion = ref('')
const versionReadFailed = ref(false)
const upstreamBase = ref('')
const isCheckingUpdate = ref(false)
const autoCheckUpdate = ref(false)
const previewUpdateChannel = ref(false)
const updateMessage = ref('')

/**
 * 读取关于页的运行版本、上游基线和适用的更新偏好。
 * @returns 本机信息读取结束后的 Promise。
 */
async function loadLocalEdition(): Promise<void> {
  try {
    // 首次进入只读取本机信息，由用户主动发起更新检查。
    const [version, info] = await Promise.all([
      window.ztools.internal.getAppVersion(),
      window.ztools.internal.getLocalEditionInfo()
    ])
    appVersion.value = version
    upstreamBase.value = info.upstreamBase

    if (!GITHUB_RELEASES_PRIVATE) {
      const settings = await window.ztools.internal.dbGet('settings-general')
      autoCheckUpdate.value = settings?.autoCheckUpdate !== false
      previewUpdateChannel.value =
        typeof settings?.previewUpdateChannel === 'boolean'
          ? settings.previewUpdateChannel
          : isPreviewVersion(version)
    }
  } catch (cause) {
    versionReadFailed.value = true
    console.error('读取本地版本信息失败:', cause)
    error('读取本地版本信息失败')
  }
}

/**
 * 复制实际运行版本，供排查或反馈时粘贴。
 * @returns 无返回值。
 */
function copyVersion(): void {
  // 通过现有宿主接口复制原始版本号，保留全部版本后缀。
  if (!appVersion.value) return
  if (window.ztools.copyText(appVersion.value)) success('版本号已复制')
  else error('复制版本号失败')
}

/**
 * 在系统浏览器打开项目相关页面。
 * @param url 页面链接。
 * @returns 无返回值。
 */
function openProjectLink(url: string): void {
  window.ztools.shellOpenExternal(url)
}

/**
 * 检查自有版本并由宿主显示下载与安装窗口。
 * @returns 检查结束后的 Promise。
 */
async function handleCheckUpdate(): Promise<void> {
  if (isCheckingUpdate.value) return
  isCheckingUpdate.value = true
  updateMessage.value = '正在检查 CAI 更新…'
  try {
    // 版本来源与安装目标由主进程决定。
    const result = await window.ztools.internal.updaterCheckUpdate()
    if (result.error) updateMessage.value = '检查失败：' + result.error
    else if (result.migrationRequired) updateMessage.value = '请先安装一次启用更新的完整版本。'
    else
      updateMessage.value = result.hasUpdate
        ? '发现 CAI v' + result.latestVersion + '，请在更新窗口中下载并安装。'
        : '当前已是最新版本。'
  } catch (cause) {
    updateMessage.value = '检查更新失败，请检查网络后重试。'
    console.error('检查 CAI 更新失败:', cause)
  } finally {
    isCheckingUpdate.value = false
  }
}

/**
 * 保存自动检查偏好并同步宿主定时器。
 * @returns 设置保存后的 Promise。
 */
async function changeAutoCheck(): Promise<void> {
  try {
    // 合并现有文档，保留主题、快捷键等其他偏好。
    const old = await window.ztools.internal.dbGet('settings-general')
    const saved = await window.ztools.internal.dbPut('settings-general', {
      ...(old || {}),
      autoCheckUpdate: autoCheckUpdate.value
    })
    if (!saved.ok) throw new Error(saved.error || '设置写入失败')
    const applied = await window.ztools.internal.updaterSetAutoCheck(autoCheckUpdate.value)
    if (!applied.success) throw new Error(applied.error || '开关应用失败')
  } catch (cause) {
    error('保存自动检查设置失败')
    console.error(cause)
  }
}

/**
 * 保存预览更新通道偏好并同步主进程更新器配置。
 * @returns 预览通道设置保存并应用完成后的 Promise。
 */
async function changePreviewChannel(): Promise<void> {
  const targetValue = previewUpdateChannel.value
  try {
    // 合并现有文档，保留自动检查、主题等其他偏好。
    const old = await window.ztools.internal.dbGet('settings-general')
    const saved = await window.ztools.internal.dbPut('settings-general', {
      ...(old || {}),
      previewUpdateChannel: targetValue
    })
    if (!saved.ok) throw new Error(saved.error || '设置写入失败')
    const applied = await window.ztools.internal.updaterSetPreviewChannel(targetValue)
    if (!applied.success) throw new Error(applied.error || '预览通道应用失败')
    const enabled = typeof applied.enabled === 'boolean' ? applied.enabled : targetValue
    previewUpdateChannel.value = enabled
    updateMessage.value = enabled
      ? '已切换到预览通道，点击「检查更新」可获取预览版更新。'
      : '已切换到正式通道。'
  } catch (cause) {
    previewUpdateChannel.value = !targetValue
    error('保存预览通道设置失败')
    console.error(cause)
  }
}

onMounted(loadLocalEdition)
</script>

<template>
  <div class="content-panel">
    <div class="about-container">
      <header class="about-header">
        <img class="about-logo" src="/logo.png" alt="" width="48" height="48" draggable="false" />
        <div>
          <h1 class="about-title">{{ LOCAL_PRODUCT_NAME }}</h1>
          <div class="about-version-row">
            <span class="about-version">{{
              appVersion ? 'v' + appVersion : versionReadFailed ? '版本未知' : '正在读取版本…'
            }}</span>
            <button type="button" class="about-link" :disabled="!appVersion" @click="copyVersion">
              复制版本号
            </button>
          </div>
          <p class="about-maintainer">{{ LOCAL_MAINTAINER_NAME }} 维护</p>
        </div>
      </header>

      <div class="about-actions">
        <button
          v-if="!GITHUB_RELEASES_PRIVATE"
          type="button"
          class="btn about-primary"
          :disabled="isCheckingUpdate"
          @click="handleCheckUpdate"
        >
          {{ isCheckingUpdate ? '检查中…' : '检查更新' }}
        </button>
        <button
          type="button"
          :class="GITHUB_RELEASES_PRIVATE ? 'btn about-primary' : 'about-link'"
          @click="openProjectLink(GITHUB_RELEASES_URL)"
        >
          查看发布版本
        </button>
        <button type="button" class="about-link" @click="openProjectLink(GITHUB_ISSUES_URL)">
          报告问题
        </button>
      </div>
      <div v-if="!GITHUB_RELEASES_PRIVATE" class="about-update">
        <p role="status">{{ updateMessage }}</p>
        <div class="about-update-options">
          <div class="about-checkbox-row">
            <input
              id="about-auto-check-update"
              v-model="autoCheckUpdate"
              name="autoCheckUpdate"
              type="checkbox"
              @change="changeAutoCheck"
            />
            <label for="about-auto-check-update">自动检查更新（下载和安装前需确认）</label>
          </div>
          <div class="about-checkbox-row">
            <input
              id="about-preview-channel"
              v-model="previewUpdateChannel"
              name="previewUpdateChannel"
              type="checkbox"
              @change="changePreviewChannel"
            />
            <label for="about-preview-channel">接收预览通道更新（包含预发布版本）</label>
          </div>
        </div>
      </div>

      <div class="about-attribution">
        <p>基于 ZTools，感谢 Zing 与 ZToolsCenter。</p>
        <details class="about-credits">
          <summary>致谢与许可</summary>
          <div class="credits-content">
            <p>
              ZTools © 2025 lzx8589561（Zing），CAI 修改 © 2026 {{ LOCAL_MAINTAINER_NAME }}。 ZTools
              源代码采用 MIT 许可。感谢所有上游贡献者和开源依赖作者。
            </p>
            <p v-if="upstreamBase">上游基线 ZTools v{{ upstreamBase }}</p>
            <div class="credits-links">
              <button
                type="button"
                class="about-link"
                @click="openProjectLink('https://github.com/ZToolsCenter/ZTools')"
              >
                原始项目
              </button>
              <button
                type="button"
                class="about-link"
                @click="openProjectLink('https://afdian.com/a/ZTools')"
              >
                支持原作者 Zing
              </button>
            </div>
          </div>
        </details>
      </div>
    </div>
  </div>
</template>

<style scoped>
.content-panel {
  height: 100%;
  overflow-y: auto;
}

.about-container {
  max-width: 560px;
  padding: 32px;
  box-sizing: content-box;
}

.about-header {
  display: flex;
  align-items: flex-start;
  gap: 14px;
}

.about-logo {
  display: block;
  flex: none;
  border-radius: 11px;
}

.about-title {
  margin: 0;
  font-size: 24px;
  font-weight: 650;
  line-height: 1.2;
}

.about-version-row,
.about-actions,
.credits-links {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 12px;
}

.about-version-row {
  margin-top: 4px;
  font-size: 14px;
}

.about-version {
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.about-maintainer {
  margin: 4px 0 0;
  color: var(--text-secondary);
  font-size: 13px;
}

.about-actions {
  margin-top: 20px;
  gap: 8px 16px;
}

.about-primary {
  background: color-mix(in srgb, var(--primary-color) 15%, var(--control-bg));
  border-color: color-mix(in srgb, var(--primary-color) 45%, var(--control-border));
}

.about-link {
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: var(--text-color);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.about-link:hover:not(:disabled),
.about-link:focus-visible {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.about-link:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.about-container :is(button, summary):focus-visible {
  outline: 2px solid var(--primary-color);
  outline-offset: 3px;
  border-radius: 4px;
}

.about-attribution,
.about-update {
  color: var(--text-secondary);
  font-size: 13px;
  line-height: 1.6;
}

.about-update {
  margin-top: 10px;
}

.about-update p {
  margin: 0 0 4px;
}

.about-update p:empty {
  margin: 0;
}

.about-update-options {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.about-checkbox-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.about-checkbox-row input[type='checkbox'] {
  flex: none;
  margin: 0;
}

.about-checkbox-row label {
  cursor: pointer;
}

.about-attribution {
  margin-top: 24px;
  padding-top: 16px;
  border-top: 1px solid var(--divider-color);
}

.about-attribution > p {
  margin: 0 0 6px;
}

.about-credits summary {
  width: fit-content;
  padding: 2px 0;
  color: var(--text-color);
  cursor: pointer;
}

.credits-content {
  padding-top: 6px;
}

.credits-content p {
  margin: 0 0 8px;
}

.credits-links {
  margin-bottom: 12px;
}

@media (max-width: 600px) {
  .about-container {
    padding: 24px 20px;
  }
}
</style>
