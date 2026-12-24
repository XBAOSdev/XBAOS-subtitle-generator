<script setup lang="ts">
/**
 * 实时纪要 AI 纠错的用量胶囊：底栏一小段「AI 纠错 · N token」，
 * 悬停（或键盘聚焦）显示明细。只显示 Token，不显示金额。
 */
import { computed } from 'vue'
import type { MeetingAiFixMeta } from '@/types/meeting'
import { API_PROVIDER_PRESETS } from '@/data/apiProviders'
import Icon from '@/components/Icon.vue'

const props = defineProps<{ fix?: MeetingAiFixMeta }>()

const totals = computed(() => props.fix?.totals ?? null)
const visible = computed(() => !!totals.value && totals.value.calls > 0)

function fmt(n: number | null | undefined): string {
  return typeof n === 'number' ? n.toLocaleString('en-US') : '—'
}

const chipText = computed(() => {
  const t = totals.value
  if (!t) return ''
  return t.metered ? `AI 纠错 · ${fmt(t.total)} token` : 'AI 纠错 · 用量未知'
})

const providerLabel = computed(() => {
  const id = props.fix?.provider ?? ''
  if (!id) return '—'
  if (id === 'custom') return '自定义接口'
  return API_PROVIDER_PRESETS.find((p) => p.id === id)?.label ?? id
})

const updatedText = computed(() => {
  const at = props.fix?.updatedAt ?? 0
  if (!at) return ''
  const d = new Date(at)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
})
</script>

<template>
  <button
    v-if="visible && totals"
    class="aifix"
    type="button"
    :aria-label="`${chipText}，查看明细`"
  >
    <Icon name="zap" :size="11" />
    <span>{{ chipText }}</span>
    <span class="aifix__pop" role="tooltip">
      <span class="aifix__head">
        <span class="aifix__title">实时纪要 AI 纠错</span>
        <span class="aifix__model">{{ providerLabel }} · {{ fix?.model || '—' }}</span>
      </span>
      <span v-if="totals.metered" class="aifix__grid">
        <span class="aifix__cap">输入 Token</span>
        <span class="aifix__num mono">{{ fmt(totals.prompt) }}</span>
        <span class="aifix__cap">缓存命中</span>
        <span class="aifix__num mono">{{ totals.cacheKnown ? fmt(totals.cacheHit) : '—' }}</span>
        <span class="aifix__cap">缓存未命中</span>
        <span class="aifix__num mono">{{ totals.cacheKnown ? fmt(totals.cacheMiss) : '—' }}</span>
        <span class="aifix__cap">输出 Token</span>
        <span class="aifix__num mono">{{ fmt(totals.completion) }}</span>
        <span class="aifix__cap">合计 Token</span>
        <span class="aifix__num mono">{{ fmt(totals.total) }}</span>
      </span>
      <span v-else class="aifix__na">服务商没有返回 Token 用量</span>
      <span class="aifix__meta">
        <span>调用 {{ fmt(totals.calls) }} 次</span>
        <span v-if="totals.failed > 0">失败 {{ fmt(totals.failed) }} 次</span>
        <span v-if="updatedText">{{ updatedText }}</span>
      </span>
      <span class="aifix__hint">用量取自服务商返回，费用以服务商后台为准。</span>
    </span>
  </button>
</template>

<style scoped>
.aifix {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 11px;
  white-space: nowrap;
  cursor: default;
}

.aifix:hover,
.aifix:focus-visible {
  color: var(--color-text-primary);
  border-color: var(--color-border-strong);
  outline: none;
}

.aifix__pop {
  display: none;
  position: absolute;
  right: 0;
  bottom: 100%;
  z-index: 40;
  width: 248px;
  padding: 0 0 8px;
  text-align: left;
  white-space: normal;
  color: var(--color-text-primary);
  font-size: 12px;
}

.aifix__pop::after {
  /* 透明垫片：鼠标从胶囊移到浮层时不会经过空隙丢掉 hover */
  content: '';
  position: absolute;
  inset: 0;
  z-index: -1;
  border-radius: var(--radius-md);
}

.aifix:hover .aifix__pop,
.aifix:focus-visible .aifix__pop {
  display: block;
}

.aifix__head,
.aifix__grid,
.aifix__meta,
.aifix__hint,
.aifix__na {
  background: var(--color-bg-surface);
  border-left: 1px solid var(--color-border);
  border-right: 1px solid var(--color-border);
}

.aifix__head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 10px 12px 6px;
  border-top: 1px solid var(--color-border);
  border-radius: var(--radius-md) var(--radius-md) 0 0;
}

.aifix__title {
  font-weight: 600;
  color: var(--color-text-primary);
}

.aifix__model {
  color: var(--color-text-secondary);
  font-size: 11px;
}

.aifix__grid {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 4px 12px;
  padding: 4px 12px 8px;
}

.aifix__cap {
  color: var(--color-text-secondary);
}

.aifix__num {
  text-align: right;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-primary);
}

.aifix__na {
  padding: 4px 12px 8px;
  color: var(--color-text-secondary);
}

.aifix__meta {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  padding: 4px 12px 4px;
  color: var(--color-text-secondary);
  font-size: 11px;
}

.aifix__hint {
  display: block;
  padding: 2px 12px 10px;
  border-bottom: 1px solid var(--color-border);
  border-radius: 0 0 var(--radius-md) var(--radius-md);
  color: var(--color-text-tertiary, var(--color-text-secondary));
  font-size: 11px;
  line-height: 1.5;
}
</style>
