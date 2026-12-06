<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useToast } from '@/components'
import type {
  HybridFlowPreset,
  HybridFlowRunResult,
  HybridFlowStep
} from '@shared/hybridFlow/hybridFlowTypes'

const { success, error } = useToast()

interface ModelChoice {
  ref: string
  label: string
}

const DETERMINISTIC_TOOLS: Array<{ value: string; label: string }> = [
  { value: 'lines', label: '行清洗（去空/去重/修剪）' },
  { value: 'sql', label: 'SQL IN 列表拼装' },
  { value: 'json', label: 'JSON 格式化 / 压缩' },
  { value: 'url', label: 'URL 编解码' },
  { value: 'base64', label: 'Base64 编解码' },
  { value: 'case', label: '命名风格转换' },
  { value: 'escape', label: '转义 / 反转义' },
  { value: 'timestamp', label: '时间戳转换' }
]

const presets = ref<HybridFlowPreset[]>([])
const loading = ref(false)
const modelChoices = ref<ModelChoice[]>([])

// 编辑器状态
const editorVisible = ref(false)
const editingId = ref<string | undefined>(undefined)
const draftName = ref('')
const draftDescription = ref('')
const draftSteps = ref<HybridFlowStep[]>([])
const saving = ref(false)

// 试运行面板状态
const testPresetId = ref('')
const testInput = ref('')
const testRunning = ref(false)
const testResult = ref<HybridFlowRunResult | null>(null)
const testError = ref('')

const builtinPresets = computed(() => presets.value.filter((item) => item.builtin))
const customPresets = computed(() => presets.value.filter((item) => !item.builtin))

/**
 * 加载所有内置与自定义混合处理流预设，并拉取本机已配置的 BYOK 模型列表。
 * @returns 加载完成后结束的 Promise。
 */
async function loadData(): Promise<void> {
  loading.value = true
  try {
    const [flowsRes, providersRes] = await Promise.all([
      window.ztools.internal.hybridFlowsList(),
      window.ztools.internal.aiProviders.getAll().catch(() => null)
    ])
    if (flowsRes.success && Array.isArray(flowsRes.data)) {
      presets.value = flowsRes.data
      if (!testPresetId.value && presets.value.length > 0) {
        testPresetId.value = presets.value[0].id
      }
    } else if (flowsRes.error) {
      error(flowsRes.error)
    }

    // 仅抽取非敏感的模型引用与展示名称，绝不向设置页回传 API 密钥。
    const choices: ModelChoice[] = []
    if (providersRes?.success && providersRes.data?.providers) {
      for (const provider of providersRes.data.providers) {
        for (const model of provider.models || []) {
          choices.push({
            ref: model.ref,
            label: `${provider.name} / ${model.modelId}`
          })
        }
      }
    }
    modelChoices.value = choices
  } catch (err) {
    error(err instanceof Error ? err.message : '加载混合处理流失败')
  } finally {
    loading.value = false
  }
}

/**
 * 生成单个步骤的简洁中文标签。
 * @param step 混合处理流步骤对象。
 * @returns 可读步骤标签。
 */
function formatStepBadge(step: HybridFlowStep): string {
  if (step.kind === 'deterministic') {
    return `确定性 · ${step.tool}`
  }
  if (step.kind === 'redact') {
    return '本地凭据脱敏'
  }
  return step.modelRef ? 'BYOK AI（指定模型）' : 'BYOK AI（默认模型）'
}

/**
 * 打开新建自定义混合处理流编辑器，默认预置「去重清洗 + 本地脱敏」起点。
 * @returns 无返回值。
 */
function openCreateEditor(): void {
  editingId.value = undefined
  draftName.value = ''
  draftDescription.value = ''
  draftSteps.value = [
    { kind: 'deterministic', tool: 'lines', options: { trim: true, unique: true } },
    { kind: 'redact' }
  ]
  editorVisible.value = true
}

/**
 * 打开编辑已有自定义预设或克隆内置预设为新自定义流。
 * @param preset 目标预设。
 * @param asClone 是否另存为新的自定义预设。
 * @returns 无返回值。
 */
function openPresetEditor(preset: HybridFlowPreset, asClone = false): void {
  editingId.value = asClone ? undefined : preset.id
  draftName.value = asClone ? `${preset.name}（自定义）` : preset.name
  draftDescription.value = preset.description
  draftSteps.value = preset.steps.map((step) => JSON.parse(JSON.stringify(step)) as HybridFlowStep)
  editorVisible.value = true
}

/**
 * 向编辑器草稿追加一个指定类型的步骤。
 * @param kind 步骤类型。
 * @returns 无返回值。
 */
function appendStep(kind: HybridFlowStep['kind']): void {
  if (draftSteps.value.length >= 12) {
    error('单条混合处理流最多包含 12 个步骤')
    return
  }
  if (kind === 'deterministic') {
    draftSteps.value.push({
      kind: 'deterministic',
      tool: 'lines',
      options: { trim: true, unique: true }
    })
  } else if (kind === 'redact') {
    draftSteps.value.push({ kind: 'redact' })
  } else {
    draftSteps.value.push({
      kind: 'ai',
      systemPrompt: '请基于已脱敏的上下文给出简洁、准确的中文结论。',
      prompt: '请处理以下内容：',
      modelRef: ''
    })
  }
}

/**
 * 切换某确定性步骤的工具类型时重置对应默认参数。
 * @param index 步骤下标。
 * @param tool 新的工具名。
 * @returns 无返回值。
 */
function onDeterministicToolChange(index: number, tool: string): void {
  const step = draftSteps.value[index]
  if (!step || step.kind !== 'deterministic') return
  step.tool = tool
  if (tool === 'lines') {
    step.options = { trim: true, unique: true }
  } else if (tool === 'sql') {
    step.options = { mode: 'auto', wrap: true }
  } else if (tool === 'json') {
    step.options = { mode: 'format' }
  } else {
    step.options = {}
  }
}

/**
 * 上下移动编辑器中的步骤顺序。
 * @param index 当前下标。
 * @param delta 位移（-1 上移 / +1 下移）。
 * @returns 无返回值。
 */
function moveStep(index: number, delta: number): void {
  const target = index + delta
  if (target < 0 || target >= draftSteps.value.length) return
  const [moved] = draftSteps.value.splice(index, 1)
  draftSteps.value.splice(target, 0, moved)
}

/**
 * 移除编辑器中的指定步骤。
 * @param index 步骤下标。
 * @returns 无返回值。
 */
function removeStep(index: number): void {
  draftSteps.value.splice(index, 1)
}

/**
 * 校验并保存自定义混合处理流预设到本机设备库。
 * @returns 保存完成后结束的 Promise。
 */
async function saveDraftPreset(): Promise<void> {
  const name = draftName.value.trim()
  if (!name) {
    error('请填写处理流名称')
    return
  }
  if (draftSteps.value.length === 0) {
    error('请至少添加一个处理步骤')
    return
  }

  // 清理 AI 步骤中空的 modelRef，确保未指定时回退到默认本机模型。
  const normalizedSteps: HybridFlowStep[] = draftSteps.value.map((step) => {
    if (step.kind === 'ai') {
      const cleaned = { ...step }
      if (!cleaned.modelRef?.trim()) {
        delete cleaned.modelRef
      }
      if (!cleaned.systemPrompt?.trim()) {
        delete cleaned.systemPrompt
      }
      return cleaned
    }
    return JSON.parse(JSON.stringify(step)) as HybridFlowStep
  })

  saving.value = true
  try {
    const res = await window.ztools.internal.hybridFlowSave({
      id: editingId.value,
      name,
      description: draftDescription.value.trim(),
      steps: normalizedSteps
    })
    if (res.success && res.data) {
      success(editingId.value ? '已更新混合处理流' : '已创建混合处理流')
      editorVisible.value = false
      testPresetId.value = res.data.id
      await loadData()
    } else {
      error(res.error || '保存混合处理流失败')
    }
  } catch (err) {
    error(err instanceof Error ? err.message : '保存混合处理流失败')
  } finally {
    saving.value = false
  }
}

/**
 * 删除一条用户自定义混合处理流预设。
 * @param preset 目标自定义预设。
 * @returns 删除完成后结束的 Promise。
 */
async function deleteCustomPreset(preset: HybridFlowPreset): Promise<void> {
  try {
    const res = await window.ztools.internal.hybridFlowDelete(preset.id)
    if (res.success) {
      success(`已删除「${preset.name}」`)
      if (testPresetId.value === preset.id) {
        testPresetId.value = builtinPresets.value[0]?.id || ''
      }
      await loadData()
    } else {
      error(res.error || '删除失败')
    }
  } catch (err) {
    error(err instanceof Error ? err.message : '删除失败')
  }
}

/**
 * 选中指定预设并在下方试运行区域立即准备测试。
 * @param preset 目标预设。
 * @returns 无返回值。
 */
function selectPresetForTest(preset: HybridFlowPreset): void {
  testPresetId.value = preset.id
  testError.value = ''
  testResult.value = null
}

/**
 * 使用试运行区域的样本文本执行当前选中的混合处理流预设。
 * @returns 运行完成后结束的 Promise。
 */
async function runTestPreset(): Promise<void> {
  if (!testPresetId.value) {
    error('请先选择要试运行的预设')
    return
  }
  if (!testInput.value.trim()) {
    error('请输入用于试运行的样本文本')
    return
  }

  testRunning.value = true
  testError.value = ''
  testResult.value = null
  try {
    const res = await window.ztools.internal.hybridFlowRun({
      text: testInput.value,
      presetId: testPresetId.value
    })
    if (res.success && res.data) {
      testResult.value = res.data
    } else {
      testError.value = res.error || '试运行失败'
    }
  } catch (err) {
    testError.value = err instanceof Error ? err.message : '试运行失败'
  } finally {
    testRunning.value = false
  }
}

onMounted(() => {
  void loadData()
})
</script>

<template>
  <div class="content-panel hybrid-flows-page">
    <div class="page-header">
      <div>
        <h2 class="section-title">混合处理流</h2>
        <p class="section-subtitle">
          串联「0 Token 确定性清洗 → 本地 Data Guard 凭据脱敏 → 本机 BYOK AI」步骤链；超级面板与外部
          MCP
          Agent（<code>cai_hybrid_flow_run</code>）共用同一套预设，凭据严格留在设备库且不落盘原文。
        </p>
      </div>
      <button
        type="button"
        class="btn btn-primary"
        data-testid="hybrid-new-btn"
        @click="openCreateEditor"
      >
        + 新建自定义流
      </button>
    </div>

    <!-- 自定义预设编辑器 -->
    <div v-if="editorVisible" class="card editor-card" data-testid="hybrid-editor">
      <div class="card-header">
        <h3>{{ editingId ? '编辑自定义混合处理流' : '新建自定义混合处理流' }}</h3>
        <button type="button" class="btn btn-ghost" @click="editorVisible = false">关闭</button>
      </div>

      <div class="form-grid">
        <label class="form-field">
          <span class="field-label">名称</span>
          <input
            v-model="draftName"
            type="text"
            class="input"
            placeholder="例如：脱敏转 SQL 列表"
            data-testid="hybrid-name-input"
          />
        </label>
        <label class="form-field">
          <span class="field-label">说明</span>
          <input
            v-model="draftDescription"
            type="text"
            class="input"
            placeholder="简述该流的用途与适用场景"
            data-testid="hybrid-desc-input"
          />
        </label>
      </div>

      <div class="steps-section">
        <div class="steps-toolbar">
          <span class="field-label">处理步骤链（按顺序执行，共 {{ draftSteps.length }} 步）</span>
          <div class="steps-add-group">
            <button
              type="button"
              class="btn btn-sm"
              data-testid="hybrid-add-deterministic"
              @click="appendStep('deterministic')"
            >
              + 确定性步骤
            </button>
            <button
              type="button"
              class="btn btn-sm"
              data-testid="hybrid-add-redact"
              @click="appendStep('redact')"
            >
              + 凭据脱敏
            </button>
            <button
              type="button"
              class="btn btn-sm"
              data-testid="hybrid-add-ai"
              @click="appendStep('ai')"
            >
              + BYOK AI 节点
            </button>
          </div>
        </div>

        <div v-for="(step, idx) in draftSteps" :key="idx" class="step-row">
          <div class="step-row-header">
            <span class="step-index">#{{ idx + 1 }}</span>
            <span class="step-kind-tag">{{ formatStepBadge(step) }}</span>
            <div class="step-row-actions">
              <button
                type="button"
                class="btn btn-xs"
                :disabled="idx === 0"
                @click="moveStep(idx, -1)"
              >
                上移
              </button>
              <button
                type="button"
                class="btn btn-xs"
                :disabled="idx === draftSteps.length - 1"
                @click="moveStep(idx, 1)"
              >
                下移
              </button>
              <button type="button" class="btn btn-xs btn-danger" @click="removeStep(idx)">
                删除
              </button>
            </div>
          </div>

          <div v-if="step.kind === 'deterministic'" class="step-body">
            <select
              class="select"
              :value="step.tool"
              @change="onDeterministicToolChange(idx, ($event.target as HTMLSelectElement).value)"
            >
              <option v-for="tool in DETERMINISTIC_TOOLS" :key="tool.value" :value="tool.value">
                {{ tool.label }}
              </option>
            </select>

            <div v-if="step.tool === 'lines'" class="step-inline-opts">
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  :checked="Boolean(step.options?.trim)"
                  @change="
                    step.options = {
                      ...(step.options || {}),
                      trim: ($event.target as HTMLInputElement).checked
                    }
                  "
                />
                去除首尾空白
              </label>
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  :checked="Boolean(step.options?.unique)"
                  @change="
                    step.options = {
                      ...(step.options || {}),
                      unique: ($event.target as HTMLInputElement).checked
                    }
                  "
                />
                按行去重
              </label>
            </div>

            <div v-else-if="step.tool === 'sql'" class="step-inline-opts">
              <select
                class="select select-compact"
                :value="String(step.options?.mode || 'auto')"
                @change="
                  step.options = {
                    ...(step.options || {}),
                    mode: ($event.target as HTMLSelectElement).value
                  }
                "
              >
                <option value="auto">自动识别类型</option>
                <option value="text">强制文本引号</option>
                <option value="number">纯数字列表</option>
              </select>
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  :checked="step.options?.wrap !== false"
                  @change="
                    step.options = {
                      ...(step.options || {}),
                      wrap: ($event.target as HTMLInputElement).checked
                    }
                  "
                />
                外层包裹括号 (...)
              </label>
            </div>
          </div>

          <div v-else-if="step.kind === 'redact'" class="step-body step-hint">
            自动识别并替换 OpenAI Key、GitHub Token、Bearer、JWT 与 PEM 私钥为
            <code>[REDACTED_SECRET]</code>，建议放在任何 AI 节点之前。
          </div>

          <div v-else-if="step.kind === 'ai'" class="step-body step-ai-body">
            <select v-model="step.modelRef" class="select">
              <option value="">默认本机 BYOK 模型</option>
              <option v-for="choice in modelChoices" :key="choice.ref" :value="choice.ref">
                {{ choice.label }}
              </option>
            </select>
            <input
              v-model="step.prompt"
              type="text"
              class="input"
              placeholder="用户指令，例如：请提炼核心报错原因并给出 3 条排查建议"
              data-testid="hybrid-ai-prompt-input"
            />
            <textarea
              v-model="step.systemPrompt"
              rows="2"
              class="textarea"
              placeholder="可选 System Prompt（角色与输出格式约束）"
            />
          </div>
        </div>
      </div>

      <div class="editor-footer">
        <button type="button" class="btn" @click="editorVisible = false">取消</button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="saving"
          data-testid="hybrid-save-btn"
          @click="saveDraftPreset"
        >
          {{ saving ? '保存中...' : '保存预设' }}
        </button>
      </div>
    </div>

    <!-- 自定义预设列表 -->
    <div class="card">
      <div class="card-header">
        <h3>自定义预设（{{ customPresets.length }}）</h3>
      </div>
      <div v-if="loading" class="empty-hint">正在加载...</div>
      <div v-else-if="customPresets.length === 0" class="empty-hint">
        暂无自定义处理流，点击右上角「新建自定义流」或从下方内置预设克隆一份开始定制。
      </div>
      <div v-else class="preset-list">
        <div
          v-for="preset in customPresets"
          :key="preset.id"
          class="preset-item"
          :data-testid="`hybrid-preset-card-${preset.id}`"
        >
          <div class="preset-main">
            <div class="preset-title-row">
              <strong>{{ preset.name }}</strong>
              <span class="tag tag-custom">自定义</span>
              <code class="preset-id">{{ preset.id }}</code>
            </div>
            <p v-if="preset.description" class="preset-desc">{{ preset.description }}</p>
            <div class="preset-steps">
              <span v-for="(step, idx) in preset.steps" :key="idx" class="step-pill">
                {{ formatStepBadge(step) }}
              </span>
            </div>
          </div>
          <div class="preset-actions">
            <button
              type="button"
              class="btn btn-sm"
              :data-testid="`hybrid-test-btn-${preset.id}`"
              @click="selectPresetForTest(preset)"
            >
              试运行
            </button>
            <button
              type="button"
              class="btn btn-sm"
              :data-testid="`hybrid-edit-btn-${preset.id}`"
              @click="openPresetEditor(preset, false)"
            >
              编辑
            </button>
            <button
              type="button"
              class="btn btn-sm btn-danger"
              :data-testid="`hybrid-delete-btn-${preset.id}`"
              @click="deleteCustomPreset(preset)"
            >
              删除
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- 内置预设列表 -->
    <div class="card">
      <div class="card-header">
        <h3>内置预设（{{ builtinPresets.length }}）</h3>
      </div>
      <div class="preset-list">
        <div
          v-for="preset in builtinPresets"
          :key="preset.id"
          class="preset-item"
          :data-testid="`hybrid-preset-card-${preset.id}`"
        >
          <div class="preset-main">
            <div class="preset-title-row">
              <strong>{{ preset.name }}</strong>
              <span class="tag tag-builtin">内置</span>
              <code class="preset-id">{{ preset.id }}</code>
            </div>
            <p class="preset-desc">{{ preset.description }}</p>
            <div class="preset-steps">
              <span v-for="(step, idx) in preset.steps" :key="idx" class="step-pill">
                {{ formatStepBadge(step) }}
              </span>
            </div>
          </div>
          <div class="preset-actions">
            <button
              type="button"
              class="btn btn-sm"
              :data-testid="`hybrid-test-btn-${preset.id}`"
              @click="selectPresetForTest(preset)"
            >
              试运行
            </button>
            <button type="button" class="btn btn-sm" @click="openPresetEditor(preset, true)">
              克隆定制
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- 在线试运行面板 -->
    <div class="card runner-card" data-testid="hybrid-runner">
      <div class="card-header">
        <h3>试运行验证</h3>
        <select
          v-model="testPresetId"
          class="select runner-select"
          data-testid="hybrid-test-select"
        >
          <option v-for="preset in presets" :key="preset.id" :value="preset.id">
            {{ preset.name }} ({{ preset.builtin ? '内置' : '自定义' }})
          </option>
        </select>
      </div>
      <textarea
        v-model="testInput"
        rows="4"
        class="textarea"
        placeholder="粘贴任意测试文本（如含密钥的日志或多行待清洗数据），点击下方执行试运行..."
        data-testid="hybrid-test-input"
      />
      <div class="runner-actions">
        <button
          type="button"
          class="btn btn-primary"
          :disabled="testRunning"
          data-testid="hybrid-run-btn"
          @click="runTestPreset"
        >
          {{ testRunning ? '执行中...' : '执行试运行' }}
        </button>
      </div>

      <div v-if="testError" class="runner-error">{{ testError }}</div>
      <div v-if="testResult" class="runner-result">
        <div class="runner-meta">
          <span>总耗时 {{ testResult.totalDurationMs }}ms</span>
          <span v-if="testResult.redactedAny" class="tag tag-custom">已触发本地凭据脱敏</span>
          <span v-for="trace in testResult.stepResults" :key="trace.index" class="step-pill">
            {{ trace.label }} · {{ trace.durationMs }}ms
          </span>
        </div>
        <pre class="runner-output" data-testid="hybrid-test-output">{{ testResult.output }}</pre>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hybrid-flows-page {
  height: 100%;
  overflow-y: auto;
  padding: 20px 24px 36px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--text-color);
}

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.section-title {
  margin: 0 0 6px;
  font-size: 20px;
  font-weight: 600;
}

.section-subtitle {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.card {
  background: var(--card-bg, var(--control-bg));
  border: 1px solid var(--divider-color);
  border-radius: 10px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.card-header h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-secondary);
}

.steps-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.steps-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.steps-add-group {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.step-row {
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--bg-color);
}

.step-row-header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.step-index {
  font-weight: 600;
  font-size: 12px;
  color: var(--primary-color);
}

.step-kind-tag {
  font-size: 12px;
  font-weight: 500;
}

.step-row-actions {
  margin-left: auto;
  display: flex;
  gap: 4px;
}

.step-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.step-inline-opts {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}

.checkbox-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  cursor: pointer;
}

.step-hint {
  font-size: 12.5px;
  color: var(--text-secondary);
}

.step-ai-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.editor-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.preset-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.preset-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 12px;
  border: 1px solid var(--divider-color);
  border-radius: 8px;
  background: var(--bg-color);
}

.preset-main {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.preset-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.preset-id {
  font-size: 11px;
  color: var(--text-secondary);
}

.preset-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-secondary);
}

.preset-steps {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.step-pill {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--hover-bg);
  color: var(--text-secondary);
}

.tag {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 999px;
}

.tag-builtin {
  background: var(--hover-bg);
  color: var(--text-secondary);
}

.tag-custom {
  background: color-mix(in srgb, var(--primary-color) 16%, transparent);
  color: var(--primary-color);
}

.preset-actions {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}

.empty-hint {
  font-size: 13px;
  color: var(--text-secondary);
}

.runner-select {
  max-width: 280px;
}

.runner-actions {
  display: flex;
  justify-content: flex-end;
}

.runner-error {
  font-size: 13px;
  color: #ef4444;
}

.runner-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.runner-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
  color: var(--text-secondary);
}

.runner-output {
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--divider-color);
  background: var(--bg-color);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow-y: auto;
}

.textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid var(--divider-color);
  background: var(--bg-color);
  color: var(--text-color);
  font-family: inherit;
  font-size: 13px;
  resize: vertical;
}

.btn-sm {
  padding: 4px 10px;
  font-size: 12px;
}

.btn-xs {
  padding: 2px 7px;
  font-size: 11px;
}

.btn-danger {
  color: #ef4444;
}

.select-compact {
  max-width: 160px;
}
</style>
