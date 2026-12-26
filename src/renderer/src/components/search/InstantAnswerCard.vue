<template>
  <div
    class="instant-answer-wrapper"
    :class="{ selected }"
    role="button"
    tabindex="-1"
    @click="handleCopyPrimary"
  >
    <div class="instant-answer-main">
      <!-- 左侧视觉标识：颜色预览色块或分类图标 -->
      <div v-if="answer.colorSwatch" class="color-swatch-box" :title="answer.colorSwatch">
        <div class="color-swatch-fill" :style="{ backgroundColor: answer.colorSwatch }" />
      </div>
      <div v-else class="category-glyph" :class="`glyph-${answer.category}`">
        <span>{{ categoryGlyph }}</span>
      </div>

      <!-- 中间核心结果 -->
      <div class="instant-answer-body">
        <div class="instant-answer-meta">
          <span class="category-badge">{{ answer.categoryLabel }}</span>
          <span class="instant-subtitle" :title="answer.subtitle">{{ answer.subtitle }}</span>
        </div>
        <div class="instant-primary" :title="answer.primaryValue">{{ answer.primaryValue }}</div>
      </div>

      <!-- 右侧快捷操作 -->
      <div class="instant-actions">
        <button
          v-if="answer.regenerable"
          type="button"
          class="action-pill"
          title="重新生成"
          @click.stop="emit('regenerate')"
        >
          换一个
        </button>
        <span class="copy-hint" :class="{ copied: copiedTarget === 'primary' }">
          {{ copiedTarget === 'primary' ? '已复制 ✓' : 'Enter 复制' }}
        </span>
      </div>
    </div>

    <!-- 底部衍生结果芯片（千分位、人民币大写、HEX/RGB/HSL、未来触发时间等） -->
    <div v-if="answer.chips.length > 0" class="instant-chips">
      <button
        v-for="chip in answer.chips"
        :key="`${chip.label}:${chip.value}`"
        type="button"
        class="instant-chip"
        :class="{ copied: copiedTarget === chip.label }"
        :title="`点击复制 ${chip.value}`"
        @click.stop="handleCopyChip(chip)"
      >
        <span class="chip-label">{{ chip.label }}</span>
        <span class="chip-value">{{ copiedTarget === chip.label ? '已复制 ✓' : chip.value }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import type { InstantAnswerChip, InstantAnswerResult } from '@shared/instantAnswer'

const props = defineProps<{
  answer: InstantAnswerResult
  selected: boolean
}>()

const emit = defineEmits<{
  (e: 'copy', payload: { text: string; keepOpen?: boolean }): void
  (e: 'regenerate'): void
}>()

const copiedTarget = ref<string | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

const categoryGlyph = computed(() => {
  switch (props.answer.category) {
    case 'calculator':
      return '='
    case 'radix':
      return '0x'
    case 'unit':
      return '⇄'
    case 'timestamp':
      return '⏱'
    case 'cron':
      return '⏰'
    case 'generator':
      return '✦'
    default:
      return '◈'
  }
})

/**
 * 在卡片上短暂展示复制成功反馈状态。
 * @param target 刚被复制的区域标识（primary 或芯片标签）。
 * @returns 无返回值。
 */
function flashCopied(target: string): void {
  copiedTarget.value = target
  if (copiedTimer) clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => {
    copiedTarget.value = null
    copiedTimer = null
  }, 1200)
}

/**
 * 复制卡片主结果。
 * @returns 无返回值。
 */
function handleCopyPrimary(): void {
  flashCopied('primary')
  emit('copy', { text: props.answer.copyValue, keepOpen: false })
}

/**
 * 复制单个衍生结果芯片的值，保持窗口打开便于连续查看其他芯片。
 * @param chip 被点击的衍生芯片。
 * @returns 无返回值。
 */
function handleCopyChip(chip: InstantAnswerChip): void {
  flashCopied(chip.label)
  emit('copy', { text: chip.copyValue, keepOpen: true })
}

watch(
  () => props.answer.id,
  () => {
    copiedTarget.value = null
  }
)

onUnmounted(() => {
  if (copiedTimer) {
    clearTimeout(copiedTimer)
    copiedTimer = null
  }
})
</script>

<style scoped>
.instant-answer-wrapper {
  margin: 8px 12px 6px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1.5px solid var(--border-color);
  background: var(--card-bg, var(--control-bg));
  cursor: pointer;
  transition:
    border-color 0.16s ease,
    background-color 0.16s ease,
    box-shadow 0.16s ease;
}

.instant-answer-wrapper:hover {
  border-color: var(--primary-color);
}

.instant-answer-wrapper.selected {
  border-color: var(--primary-color);
  background: var(--active-bg);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.06);
}

.instant-answer-main {
  display: flex;
  align-items: center;
  gap: 12px;
}

.color-swatch-box {
  width: 42px;
  height: 42px;
  border-radius: 10px;
  flex-shrink: 0;
  overflow: hidden;
  border: 1px solid var(--divider-color);
  background-image:
    linear-gradient(45deg, rgba(0, 0, 0, 0.08) 25%, transparent 25%),
    linear-gradient(-45deg, rgba(0, 0, 0, 0.08) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, rgba(0, 0, 0, 0.08) 75%),
    linear-gradient(-45deg, transparent 75%, rgba(0, 0, 0, 0.08) 75%);
  background-size: 10px 10px;
  background-position:
    0 0,
    0 5px,
    5px -5px,
    -5px 0;
}

.color-swatch-fill {
  width: 100%;
  height: 100%;
}

.category-glyph {
  width: 42px;
  height: 42px;
  border-radius: 10px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 18px;
  font-weight: 700;
  color: var(--primary-color);
  background: rgba(5, 150, 105, 0.12);
}

.glyph-radix {
  font-size: 15px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

.instant-answer-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.instant-answer-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.category-badge {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--primary-color);
  color: var(--text-on-primary, #fff);
}

.instant-subtitle {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.instant-primary {
  font-size: 20px;
  font-weight: 700;
  line-height: 1.25;
  color: var(--text-color);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.instant-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.action-pill {
  border: 1px solid var(--divider-color);
  background: var(--bg-color);
  color: var(--text-color);
  font-size: 11px;
  padding: 4px 9px;
  border-radius: 6px;
  cursor: pointer;
}

.action-pill:hover {
  border-color: var(--primary-color);
  color: var(--primary-color);
}

.copy-hint {
  font-size: 11px;
  font-weight: 500;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--control-bg);
  color: var(--text-secondary);
}

.copy-hint.copied {
  background: var(--primary-color);
  color: var(--text-on-primary, #fff);
}

.instant-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid var(--divider-color);
}

.instant-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  border: 1px solid var(--divider-color);
  border-radius: 6px;
  padding: 3px 8px;
  background: var(--bg-color);
  color: var(--text-color);
  font-size: 11px;
  cursor: pointer;
  transition: border-color 0.15s ease;
}

.instant-chip:hover,
.instant-chip.copied {
  border-color: var(--primary-color);
}

.chip-label {
  color: var(--text-secondary);
  font-weight: 600;
  flex-shrink: 0;
}

.chip-value {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
