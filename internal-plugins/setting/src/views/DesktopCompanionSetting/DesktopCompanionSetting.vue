<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRouter } from 'vue-router'
import { useToast } from '@/components'
import type { PetSnapshot } from '@shared/desktopPetTypes'
import type { CompanionPet } from '@shared/desktopCompanionContracts'
import { CompanionDrafts, copyConfiguration, editableConfiguration } from './companionDrafts'

const router = useRouter()
const { confirm } = useToast()
const editor = reactive(new CompanionDrafts())
const host = ref<PetSnapshot | null>(null)
const visible = ref(false)
const selection = ref('')
const loading = ref(true)
const saving = ref(false)
const hostSaving = ref(false)
const error = ref('')
const notice = ref('')
const advanced = ref('')
const advancedError = ref('')
const voiceChoices = ref<Array<{ id: string; name: string; tag?: string; locale?: string }>>([])
const activeVoiceSummary = ref('')
const behaviorFields = [
  {
    key: 'whisperEnabled',
    label: '自动碎碎念',
    hint: '需要可用模型，且伙伴的自动生成策略已启用。'
  },
  { key: 'workStatusEnabled', label: '工作状态联动', hint: '响应已接入的真实工作状态。' },
  { key: 'balanceEnabled', label: '余额反馈', hint: '沿用已有余额来源和绑定。' },
  { key: 'fixedEnabled', label: '固定位置', hint: '停止随机漫游，保留拖动。' }
]
const globalFields = [
  { key: 'confineToScreen', label: '限制在当前屏幕' },
  { key: 'notificationsEnabled', label: '允许系统通知' },
  { key: 'clickSoundEnabled', label: '点击音效' },
  { key: 'voiceEnabled', label: '语音播报' },
  { key: 'voiceWhisperEnabled', label: '播报碎碎念' },
  { key: 'voiceTodoEnabled', label: '播报待办提醒' },
  { key: 'chatImageEnabled', label: '对话配图' },
  { key: 'chatAnimationEnabled', label: '对话动作联动' }
]

/**
 * 列出当前草稿中的实例，同名伙伴通过短 ID 区分。
 * @returns 实例选项。
 */
function listInstances(): Array<{ key: string; entry: string; id: string; label: string }> {
  const values: Array<{ key: string; entry: string; id: string; label: string }> = []
  for (const [entry, layer] of Object.entries(editor.layers))
    for (const pet of layer.pets || [])
      values.push({
        key: JSON.stringify([entry, pet.id]),
        entry,
        id: pet.id,
        label: `${pet.name || pet.id} · ${pet.id.slice(0, 8)}`
      })
  return values
}
const instances = computed(listInstances)

/**
 * 解析当前选择，不使用显示名作为关联键。
 * @returns 当前种类和实例 ID。
 */
function selected(): { entry: string; id: string } {
  try {
    const [entry, id] = JSON.parse(selection.value)
    return { entry, id }
  } catch {
    return { entry: 'main', id: '' }
  }
}
const current = computed(selected)

/**
 * 找到当前实例草稿。
 * @returns 实例或空值。
 */
function selectedPet(): CompanionPet | undefined {
  for (const pet of editor.layers[current.value.entry]?.pets || [])
    if (pet.id === current.value.id) return pet
  return undefined
}
const pet = computed(selectedPet)

/**
 * 仅显示已保存的宿主状态，不把表单草稿作为已生效设置。
 * @returns 当前状态说明。
 */
function effectiveState(): string {
  if (host.value?.error) return `伙伴未能启动：${host.value.error}`
  if (!visible.value) return '伙伴已隐藏。数据和后台服务保留。'
  if (host.value?.config.paused) return '桌面显示已开启，动画与自主调度已暂停。'
  return '桌面显示已开启。锁屏或系统挂起时暂时抑制，恢复后遵循当前显示偏好。'
}
const state = computed(effectiveState)

/**
 * 刷新高级编辑投影，不开放来源路径等只读字段。
 * @returns 无返回值。
 */
function refreshAdvanced(): void {
  const layer = editor.layers[current.value.entry]
  advanced.value = layer
    ? JSON.stringify(editableConfiguration(layer, current.value.entry), null, 2)
    : ''
  advancedError.value = ''
}
watch(selection, refreshAdvanced)

/**
 * 读取原子配置与宿主状态，不隐式显示伙伴。
 * @returns 读取处理完成后的 Promise。
 */
async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const [snapshot, runtime, enabled] = await Promise.all([
      window.ztools.internal.getCompanionConfiguration(),
      window.ztools.internal.getDesktopPetConfig(),
      window.ztools.internal.getFloatingBallEnabled()
    ])
    editor.reset(snapshot)
    host.value = runtime
    visible.value = enabled
    if (!instances.value.some(matchesSelection)) selection.value = instances.value[0]?.key || ''
    refreshAdvanced()
    await loadVoiceOptions()
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '伙伴配置读取失败，请重试。'
  } finally {
    loading.value = false
  }
}

/**
 * 检查选项是否仍匹配当前选择。
 * @param value 实例选项。
 * @returns 是否匹配。
 */
function matchesSelection(value: { key: string }): boolean {
  return value.key === selection.value
}

/**
 * 在丢弃草稿前请求明确确认。
 * @returns 是否允许离开或重新读取。
 */
async function mayDiscard(): Promise<boolean> {
  if (!editor.hasChanges() && !advancedError.value) return true
  return confirm({
    title: '放弃未保存的伙伴设置？',
    message: '本页的所有未保存草稿将被放弃。',
    confirmText: '放弃修改',
    cancelText: '继续编辑',
    type: 'warning'
  })
}

/**
 * 用户明确重新读取后才重置草稿和冲突。
 * @returns 重新读取完成后的 Promise。
 */
async function reload(): Promise<void> {
  if (await mayDiscard()) {
    notice.value = ''
    await load()
  }
}
onBeforeRouteLeave(mayDiscard)

/**
 * 更新实例字段并同步同一份高级草稿。
 * @param key 当前实例的可编辑字段。
 * @param value 新字段值。
 * @returns 无返回值。
 */
function updatePet(key: string, value: unknown): void {
  if (!pet.value) return
  pet.value[key] = value
  error.value = ''
  notice.value = ''
  refreshAdvanced()
}

/**
 * 从表单读取字符串。
 * @param event 表单事件。
 * @returns 当前文本。
 */
function text(event: Event): string {
  return (event.target as HTMLInputElement).value
}
/**
 * 从表单读取布尔值。
 * @param event 表单事件。
 * @returns 当前勾选状态。
 */
function checked(event: Event): boolean {
  return (event.target as HTMLInputElement).checked
}

/**
 * 编辑已支持的位置字段，其他值继续保留。
 * @param key 位置字段名。
 * @param value 新位置值。
 * @returns 无返回值。
 */
function updatePosition(key: string, value: string | number): void {
  const position = pet.value?.position || { corner: 'bottom-right', marginX: 24, marginY: 24 }
  updatePet('position', { ...position, [key]: value })
}

/**
 * 加载当前默认语音通道摘要与可选音色列表，失败时不阻断伙伴设置页。
 * @returns 读取完成后结束的 Promise。
 */
async function loadVoiceOptions(): Promise<void> {
  try {
    const [ttsRes, setRes, voicesRes] = await Promise.all([
      window.ztools.internal.providers.getAll('tts'),
      window.ztools.internal.providers.getSettings(),
      window.ztools.internal.providers.listVoices()
    ])
    const allTts = ttsRes.success && ttsRes.data ? ttsRes.data : []
    const defaultId = setRes.success && setRes.data ? setRes.data.defaultId.tts : undefined
    const active = allTts.find((item) => item.id === defaultId) ?? allTts[0]
    activeVoiceSummary.value = active ? `当前朗读通道：${active.label}` : '当前尚未配置朗读通道'
    voiceChoices.value = voicesRes.success && voicesRes.data ? voicesRes.data : []
  } catch {
    activeVoiceSummary.value = '语音通道状态暂不可用'
    voiceChoices.value = []
  }
}

/**
 * 编辑 main 层全局偏好，不改其他种类默认值。
 * @param key 全局字段名。
 * @param value 新偏好值。
 * @returns 无返回值。
 */
function updateGlobal(key: string, value: boolean | string | number): void {
  editor.layers.main[key] = value
  notice.value = ''
  refreshAdvanced()
}

/**
 * 新增当前种类的实例，仅复制受支持的实例偏好。
 * @returns 无返回值。
 */
function addPet(): void {
  const entry = current.value.entry
  const source = editableConfiguration(editor.layers[entry], entry).pets?.[0]
  if (!source) return
  const next = copyConfiguration(source)
  next.id = crypto.randomUUID()
  next.name = '新伙伴'
  next.whisperEnabled = false
  next.balanceEnabled = false
  editor.layers[entry].pets!.push(next)
  selection.value = JSON.stringify([entry, next.id])
  notice.value = ''
}

/**
 * 移除当前实例前确认，至少保留同种类的一只。
 * @returns 移除草稿处理完成后的 Promise。
 */
async function removePet(): Promise<void> {
  const layer = editor.layers[current.value.entry]
  if (!layer?.pets || layer.pets.length <= 1 || !pet.value) return
  if (
    !(await confirm({
      title: '移除此伙伴？',
      message: '保存后移除该实例，待办与历史不会因此清空。',
      confirmText: '移除伙伴',
      cancelText: '取消',
      type: 'warning'
    }))
  )
    return
  const pets: CompanionPet[] = []
  for (const item of layer.pets) if (item.id !== current.value.id) pets.push(item)
  layer.pets = pets
  selection.value = JSON.stringify([current.value.entry, pets[0].id])
  notice.value = ''
}

/**
 * 解析高级输入，非法文本保留并阻止其他表单覆盖它。
 * @param event 高级文本编辑事件。
 * @returns 无返回值。
 */
function updateAdvanced(event: Event): void {
  advanced.value = text(event)
  try {
    editor.replaceEditable(current.value.entry, JSON.parse(advanced.value))
    advancedError.value = ''
    notice.value = ''
  } catch (reason) {
    advancedError.value = reason instanceof Error ? reason.message : '偏好格式无效'
  }
}

/**
 * 保存当前种类，保留其他种类草稿及其独立冲突状态。
 * @returns 保存处理完成后的 Promise。
 */
async function save(): Promise<void> {
  if (advancedError.value) return
  saving.value = true
  error.value = ''
  notice.value = ''
  const entry = current.value.entry
  try {
    const result = await window.ztools.internal.saveCompanionConfiguration(editor.input(entry))
    if (!result.ok) {
      if (result.code === 'conflict') editor.conflicts.add(entry)
      error.value = result.error
      return
    }
    editor.accept(entry, result.snapshot)
    if (!instances.value.some(matchesSelection)) selection.value = instances.value[0]?.key || ''
    refreshAdvanced()
    notice.value = '已保存当前种类的伙伴设置'
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '保存失败，草稿已保留。'
  } finally {
    saving.value = false
  }
}

/**
 * 即时保存显示偏好；失败时恢复控件为宿主实际状态。
 * @param event 显示开关事件。
 * @returns 保存完成后的 Promise。
 */
async function changeVisible(event: Event): Promise<void> {
  hostSaving.value = true
  const requested = checked(event)
  let saved = false
  try {
    await window.ztools.internal.setFloatingBallEnabled(requested)
    saved = true
    visible.value = requested
    visible.value = await window.ztools.internal.getFloatingBallEnabled()
    host.value = await window.ztools.internal.getDesktopPetConfig()
  } catch (reason) {
    error.value = saved
      ? '显示偏好已保存，但状态读取失败，请重新读取。'
      : reason instanceof Error
        ? reason.message
        : '显示偏好保存失败'
    // A failed readback must not hide the original save result or reject the UI handler.
    try {
      visible.value = await window.ztools.internal.getFloatingBallEnabled()
    } catch {
      // Keep the last known value until the user refreshes the page.
    }
  } finally {
    ;(event.target as HTMLInputElement).checked = visible.value
    hostSaving.value = false
  }
}

/**
 * 即时保存动画暂停，已有对话保持运行。
 * @param event 暂停开关事件。
 * @returns 保存完成后的 Promise。
 */
async function changePaused(event: Event): Promise<void> {
  if (!host.value) return
  hostSaving.value = true
  try {
    host.value = await window.ztools.internal.setDesktopPetConfig({
      ...copyConfiguration(host.value.config),
      paused: checked(event)
    })
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '暂停偏好保存失败'
  } finally {
    ;(event.target as HTMLInputElement).checked = host.value?.config.paused === true
    hostSaving.value = false
  }
}

/**
 * 启动保留的独立快跑。
 * @returns 打开处理完成后的 Promise。
 */
async function openRunner(): Promise<void> {
  try {
    await window.ztools.internal.startCompanionRunner()
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : '桌面快跑打开失败'
  }
}
/**
 * 前往统一 CAI 提供商设置。
 * @returns 路由切换结果。
 */
function openProviders(): Promise<unknown> {
  return router.push('/providers')
}

/**
 * 直达 CAI 提供商设置中的语音 Tab。
 * @returns 路由切换结果。
 */
function openVoiceProviders(): Promise<unknown> {
  return router.push({ path: '/providers', query: { tab: 'voice' } })
}

onMounted(load)
</script>

<template>
  <main class="companion-page" data-testid="companion-page" :aria-busy="loading">
    <header>
      <div>
        <h2>桌面伙伴</h2>
        <p>伙伴留在桌面，设置留在 CAI。</p>
      </div>
      <button
        class="btn"
        data-testid="companion-reload"
        :disabled="loading || saving"
        @click="reload"
      >
        重新读取
      </button>
    </header>
    <p v-if="loading" role="status">正在读取伙伴设置…</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <template v-if="!loading && editor.latest">
      <section class="overview">
        <label class="switch-row"
          ><span>显示桌面伙伴</span
          ><input
            data-testid="companion-enabled"
            type="checkbox"
            :checked="visible"
            :disabled="hostSaving"
            @change="changeVisible"
        /></label>
        <label class="switch-row"
          ><span>暂停动画与自主调度</span
          ><input
            type="checkbox"
            :checked="host?.config.paused"
            :disabled="hostSaving"
            @change="changePaused"
        /></label>
        <p data-testid="companion-status" role="status">{{ state }}</p>
      </section>
      <div class="instance-row">
        <label for="companion-instance">当前伙伴</label
        ><select
          id="companion-instance"
          v-model="selection"
          class="select"
          data-testid="companion-instance"
          :disabled="saving || !!advancedError"
        >
          <option v-for="item in instances" :key="item.key" :value="item.key">
            {{ item.label }}
          </option></select
        ><button class="btn" :disabled="saving || !!advancedError" @click="addPet">添加同类</button>
      </div>
      <p v-if="editor.conflicts.has(current.entry)" class="error" role="alert">
        此种类已被其他页面修改。草稿已保留，请明确重新读取后再编辑。
      </p>
      <fieldset
        v-if="pet"
        :disabled="saving || !!advancedError || editor.conflicts.has(current.entry)"
      >
        <legend>我的伙伴 <span>当前实例</span></legend>
        <label class="field"
          ><span>名称</span
          ><input
            class="input"
            data-testid="companion-name"
            :value="pet.name"
            @input="updatePet('name', text($event))"
        /></label>
        <label class="field"
          ><span>画布宽度（像素）</span
          ><input
            class="input"
            type="number"
            min="1"
            :value="pet.size"
            @input="updatePet('size', Number(text($event)))"
        /></label>
        <label class="field"
          ><span>显示位置</span
          ><select class="select" :value="pet.display" @change="updatePet('display', text($event))">
            <option value="desktop">桌面</option>
            <option value="web">本机浏览器</option>
            <option value="both">桌面与本机浏览器</option>
            <option value="none">隐藏此伙伴</option>
          </select></label
        >
        <label class="field"
          ><span>起始角落</span
          ><select
            class="select"
            :value="pet.position?.corner"
            @change="updatePosition('corner', text($event))"
          >
            <option value="top-left">左上</option>
            <option value="top-right">右上</option>
            <option value="bottom-left">左下</option>
            <option value="bottom-right">右下</option>
          </select></label
        >
        <div class="field">
          <span>位置偏移（像素）</span>
          <div class="offsets">
            <input
              class="input"
              aria-label="水平位置偏移"
              type="number"
              :value="pet.position?.marginX"
              @input="updatePosition('marginX', Number(text($event)))"
            /><input
              class="input"
              aria-label="垂直位置偏移"
              type="number"
              :value="pet.position?.marginY"
              @input="updatePosition('marginY', Number(text($event)))"
            />
          </div>
        </div>
        <label class="field"
          ><span>伙伴人设</span
          ><textarea
            class="input"
            rows="3"
            :value="String(pet.whisperPrompt || '')"
            placeholder="留空沿用当前种类的人设"
            @input="updatePet('whisperPrompt', text($event))"
          />
        </label>
        <label v-for="field in behaviorFields" :key="field.key" class="switch-row"
          ><div>
            <span>{{ field.label }}</span>
            <p>{{ field.hint }}</p>
          </div>
          <input
            type="checkbox"
            :checked="pet[field.key] === true"
            @change="updatePet(field.key, checked($event))"
        /></label>
        <button
          class="btn"
          :disabled="(editor.layers[current.entry].pets?.length || 0) <= 1"
          @click="removePet"
        >
          移除当前伙伴
        </button>
      </fieldset>
      <fieldset
        v-if="current.entry === 'main'"
        :disabled="saving || !!advancedError || editor.conflicts.has(current.entry)"
      >
        <legend>声音与提醒 <span>全局默认偏好</span></legend>
        <div class="voice-provider-bar">
          <p data-testid="companion-voice-summary">
            {{ activeVoiceSummary || '语音朗读通过 CAI 统一语音提供商驱动。' }}
          </p>
          <button
            type="button"
            class="btn"
            data-testid="companion-open-voice-providers"
            @click="openVoiceProviders"
          >
            配置语音提供商
          </button>
        </div>
        <label class="field">
          <span>朗读音色</span>
          <select
            class="select"
            data-testid="companion-voice-name"
            :value="String(editor.layers.main.voiceName ?? '')"
            @change="updateGlobal('voiceName', text($event))"
          >
            <option value="">跟随提供商默认音色</option>
            <option
              v-if="
                editor.layers.main.voiceName &&
                !voiceChoices.some((item) => item.id === editor.layers.main.voiceName)
              "
              :value="String(editor.layers.main.voiceName)"
            >
              当前已保存（{{ editor.layers.main.voiceName }}）
            </option>
            <option v-for="voice in voiceChoices" :key="voice.id" :value="voice.id">
              {{ voice.name }} <template v-if="voice.tag">· {{ voice.tag }}</template>
            </option>
          </select>
        </label>
        <label class="field">
          <span
            >朗读音量（{{ Math.round(Number(editor.layers.main.voiceVolume ?? 1) * 100) }}%）</span
          >
          <input
            class="input"
            data-testid="companion-voice-volume"
            type="range"
            min="0"
            max="1"
            step="0.05"
            :value="Number(editor.layers.main.voiceVolume ?? 1)"
            @input="updateGlobal('voiceVolume', Number(text($event)))"
          />
        </label>
        <label v-for="field in globalFields" :key="field.key" class="switch-row"
          ><span>{{ field.label }}</span
          ><input
            type="checkbox"
            :checked="editor.layers.main[field.key] === true"
            @change="updateGlobal(field.key, checked($event))"
        /></label>
      </fieldset>
      <p v-else class="muted">当前种类的默认声音和素材沿用已有配置；全局偏好在 main 种类中管理。</p>
      <details>
        <summary>高级偏好</summary>
        <p class="muted">
          只编辑当前种类可保存的偏好。实例 ID 是数据关联标识；留空人设可恢复种类默认。
        </p>
        <textarea
          class="input advanced"
          aria-label="高级伙伴偏好"
          :value="advanced"
          :disabled="saving || editor.conflicts.has(current.entry)"
          @input="updateAdvanced"
        />
        <p v-if="advancedError" class="error" role="alert">{{ advancedError }}</p>
      </details>
      <details>
        <summary>查看完整配置（只读）</summary>
        <pre>{{ JSON.stringify(editor.latest.config[current.entry], null, 2) }}</pre>
        <p class="muted">其他精调字段目前仅供查看；如需手动编辑配置文件，请先备份。</p>
      </details>
      <section class="links">
        <h3>相关功能</h3>
        <div>
          <button class="btn" @click="openProviders">管理 CAI 提供商</button
          ><button class="btn" @click="openRunner">桌面快跑</button>
        </div>
      </section>
      <p class="muted">
        桌面伙伴基于 PC2005-cloud/dsh-pet；代码采用 MIT 许可，素材与形象限非商业使用并保留署名。
      </p>
      <footer>
        <p role="status">
          {{
            notice || (editor.dirty(current.entry) ? '当前种类有未保存的更改' : '当前种类已保存')
          }}
        </p>
        <button
          class="btn primary"
          data-testid="companion-save"
          :disabled="
            saving ||
            !!advancedError ||
            editor.conflicts.has(current.entry) ||
            !editor.dirty(current.entry)
          "
          @click="save"
        >
          {{ saving ? '正在保存…' : '保存当前种类' }}
        </button>
      </footer>
    </template>
  </main>
</template>

<style scoped>
.companion-page {
  height: 100%;
  overflow-y: auto;
  padding: 24px;
  color: var(--text-color);
  background: var(--bg-color);
}
header,
.instance-row,
footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
h2 {
  margin: 0 0 6px;
  font-size: 20px;
}
h3 {
  font-size: 14px;
  margin-bottom: 8px;
}
p {
  color: var(--text-secondary);
  line-height: 1.65;
  font-size: 12px;
  margin: 6px 0;
}
.overview,
fieldset,
details,
.links {
  margin: 20px 0;
  border: 0;
  border-top: 1px solid var(--border-color);
  padding: 16px 0 0;
}
fieldset {
  min-width: 0;
}
legend {
  font-size: 14px;
  font-weight: 600;
  padding: 0 8px 0 0;
}
legend span {
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 400;
  margin-left: 8px;
}
.switch-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  min-height: 42px;
  font-size: 13px;
}
.switch-row input {
  accent-color: var(--primary-color);
  width: 16px;
  height: 16px;
  flex-shrink: 0;
}
.field {
  display: grid;
  grid-template-columns: 146px minmax(0, 1fr);
  align-items: center;
  gap: 12px;
  margin: 14px 0;
  font-size: 13px;
}
.field .input,
.field .select {
  width: 100%;
}
.offsets {
  display: flex;
  gap: 8px;
}
.instance-row .select {
  flex: 1;
  min-width: 80px;
}
.error {
  color: var(--danger-color, #c64242);
}
.muted {
  color: var(--text-secondary);
}
summary {
  cursor: pointer;
  font-size: 13px;
}
.advanced {
  width: 100%;
  height: 230px;
  margin-top: 10px;
  font-family: monospace;
  line-height: 1.6;
  font-size: 12px;
}
pre {
  max-height: 320px;
  overflow: auto;
  font-size: 11px;
  line-height: 1.5;
  padding: 10px;
  background: var(--control-bg);
}
.links div {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.voice-provider-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
footer {
  position: sticky;
  bottom: -24px;
  padding: 14px 0;
  background: var(--dialog-bg);
  border-top: 1px solid var(--border-color);
}
.primary {
  background: var(--primary-color);
  color: white;
}
fieldset:disabled {
  opacity: 0.65;
}
@media (max-width: 660px) {
  .field {
    grid-template-columns: 1fr;
    gap: 6px;
  }
  .companion-page {
    padding: 18px;
  }
  .instance-row {
    flex-wrap: wrap;
  }
}
</style>
