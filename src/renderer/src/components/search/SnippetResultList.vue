<template>
  <div v-if="items.length > 0" class="snippet-result-list" data-testid="snippet-result-list">
    <div class="snippet-section-header">
      <span class="snippet-section-title">快捷短语与提示词</span>
      <button
        type="button"
        class="snippet-manage-link"
        title="打开快捷短语与提示词管理"
        @click.stop="emit('open-manage')"
      >
        管理全部 →
      </button>
    </div>

    <div class="snippet-rows">
      <div
        v-for="(item, index) in items"
        :key="item.id"
        class="snippet-result-item"
        :class="{ selected: index === selectedIndex }"
        :data-snippet-id="item.id"
        data-testid="snippet-result-item"
        @click="emit('select', item)"
      >
        <div class="snippet-item-main">
          <div class="snippet-item-top">
            <span class="snippet-category-tag" :class="`cat-${item.category}`">
              {{ getCategoryLabel(item.category) }}
            </span>
            <span class="snippet-item-title">{{ item.title }}</span>
            <code v-if="item.keyword" class="snippet-keyword-pill">{{ item.keyword }}</code>
          </div>
          <div class="snippet-item-desc">
            {{ item.description || getPreviewLine(item.content) }}
          </div>
        </div>

        <div class="snippet-item-actions">
          <span v-if="needsFillIn(item)" class="snippet-hint-pill fill">
            {{ getVariableCount(item) }} 处填空 · 回车填写
          </span>
          <template v-else>
            <button
              type="button"
              class="snippet-copy-btn"
              title="仅复制到剪贴板"
              @click.stop="handleCopyClick(item)"
            >
              {{ copiedId === item.id ? '已复制' : '复制' }}
            </button>
            <span class="snippet-hint-pill paste">回车粘贴</span>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import {
  extractTemplateVariables,
  SNIPPET_CATEGORY_LABELS,
  type SnippetCategory,
  type SnippetItem
} from '@shared/snippets'

interface Props {
  items: SnippetItem[]
  selectedIndex?: number
}

withDefaults(defineProps<Props>(), {
  selectedIndex: -1
})

const emit = defineEmits<{
  select: [item: SnippetItem]
  copy: [item: SnippetItem]
  'open-manage': []
}>()

const copiedId = ref<string | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 获取分类中文展示标签。
 * @param category 短语分类标识。
 * @returns 分类展示文案。
 */
function getCategoryLabel(category: SnippetCategory): string {
  return SNIPPET_CATEGORY_LABELS[category] || '自定义'
}

/**
 * 判断短语是否包含需要用户手工填写的交互变量。
 * @param item 短语条目。
 * @returns 是否含交互变量。
 */
function needsFillIn(item: SnippetItem): boolean {
  return extractTemplateVariables(item.content).length > 0
}

/**
 * 统计短语中的交互填空数量。
 * @param item 短语条目。
 * @returns 填空变量个数。
 */
function getVariableCount(item: SnippetItem): number {
  return extractTemplateVariables(item.content).length
}

/**
 * 提取短语正文首行摘要，供无简介条目展示。
 * @param content 短语模板正文。
 * @returns 去除多余空白后的单行摘要。
 */
function getPreviewLine(content: string): string {
  return content.replace(/\s+/g, ' ').trim().slice(0, 90)
}

/**
 * 响应行内「复制」按钮并展示短暂的已复制反馈。
 * @param item 当前短语条目。
 * @returns 无返回值。
 */
function handleCopyClick(item: SnippetItem): void {
  emit('copy', item)
  copiedId.value = item.id
  if (copiedTimer) clearTimeout(copiedTimer)
  copiedTimer = setTimeout(() => {
    copiedId.value = null
    copiedTimer = null
  }, 1200)
}
</script>

<style scoped>
.snippet-result-list {
  padding: 6px 12px 4px;
}

.snippet-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 4px 6px;
}

.snippet-section-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.snippet-manage-link {
  border: none;
  background: transparent;
  color: var(--primary-color, #0284c7);
  font-size: 12px;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 4px;
  transition: background-color 0.15s ease;
}

.snippet-manage-link:hover {
  background: color-mix(in srgb, var(--primary-color, #0284c7) 12%, transparent);
}

.snippet-rows {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.snippet-result-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border-radius: 8px;
  cursor: pointer;
  border: 1px solid transparent;
  transition:
    background-color 0.12s ease,
    border-color 0.12s ease;
}

.snippet-result-item:hover {
  background: var(--hover-bg, rgba(0, 0, 0, 0.04));
}

.snippet-result-item.selected {
  background: color-mix(in srgb, var(--primary-color, #0284c7) 12%, transparent);
  border-color: color-mix(in srgb, var(--primary-color, #0284c7) 35%, transparent);
}

.snippet-item-main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.snippet-item-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.snippet-category-tag {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 4px;
  line-height: 16px;
}

.snippet-category-tag.cat-ai-prompts {
  background: rgba(139, 92, 246, 0.14);
  color: #7c3aed;
}

.snippet-category-tag.cat-docker {
  background: rgba(14, 165, 233, 0.14);
  color: #0284c7;
}

.snippet-category-tag.cat-sqlserver {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}

.snippet-category-tag.cat-custom {
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}

@media (prefers-color-scheme: dark) {
  .snippet-category-tag.cat-ai-prompts {
    color: #c4b5fd;
  }
  .snippet-category-tag.cat-docker {
    color: #7dd3fc;
  }
  .snippet-category-tag.cat-sqlserver {
    color: #fcd34d;
  }
  .snippet-category-tag.cat-custom {
    color: #6ee7b7;
  }
}

.snippet-item-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-color);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.snippet-keyword-pill {
  flex-shrink: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--control-bg, rgba(128, 128, 128, 0.14));
  color: var(--text-secondary);
}

.snippet-item-desc {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.snippet-item-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}

.snippet-copy-btn {
  border: 1px solid var(--border-color, rgba(128, 128, 128, 0.25));
  background: transparent;
  color: var(--text-color);
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 5px;
  cursor: pointer;
}

.snippet-copy-btn:hover {
  border-color: var(--primary-color, #0284c7);
  color: var(--primary-color, #0284c7);
}

.snippet-hint-pill {
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 5px;
  white-space: nowrap;
}

.snippet-hint-pill.fill {
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
}

.snippet-hint-pill.paste {
  color: var(--text-secondary);
  background: var(--control-bg, rgba(128, 128, 128, 0.1));
}

@media (prefers-color-scheme: dark) {
  .snippet-hint-pill.fill {
    color: #fcd34d;
  }
}
</style>
