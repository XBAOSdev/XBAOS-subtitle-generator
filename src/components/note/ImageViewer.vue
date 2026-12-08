<script setup lang="ts">
/**
 * 批注图片的全屏查看器。
 *
 * 批注里的截图经常是整屏照片，缩在二百多像素宽的批注列里看不清。这里给一个
 * 最基本的看图能力：滚轮缩放、按住拖动、双击复位、Esc 关闭。
 *
 * 缩放以**指针位置为锚**，不是以图片中心为锚 —— 想看清右下角的字时，
 * 中心缩放会把目标点推出视口，得再拖回来。
 *
 * 用 `<img>` + `transform` 而不是 canvas：图片本身就是原始分辨率，
 * 缩放交给合成器，比逐帧重绘省事也不掉画质。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import Icon from '@/components/Icon.vue'

defineProps<{ src: string; alt?: string }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const stage = ref<HTMLElement | null>(null)
const scale = ref(1)
const tx = ref(0)
const ty = ref(0)
const dragging = ref(false)

let startX = 0
let startY = 0
let fromX = 0
let fromY = 0

const MIN_SCALE = 0.2
const MAX_SCALE = 8

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value))
}

function reset(): void {
  scale.value = 1
  tx.value = 0
  ty.value = 0
}

/** 以 (clientX, clientY) 为锚缩放；不给坐标就以视口中心为锚 */
function zoomAt(factor: number, clientX?: number, clientY?: number): void {
  const el = stage.value
  const next = clamp(scale.value * factor, MIN_SCALE, MAX_SCALE)
  if (!el || next === scale.value) return
  const rect = el.getBoundingClientRect()
  const cx = (clientX ?? rect.left + rect.width / 2) - rect.left - rect.width / 2
  const cy = (clientY ?? rect.top + rect.height / 2) - rect.top - rect.height / 2
  const ratio = next / scale.value
  tx.value = cx - (cx - tx.value) * ratio
  ty.value = cy - (cy - ty.value) * ratio
  scale.value = next
}

function onWheel(event: WheelEvent): void {
  event.preventDefault()
  zoomAt(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX, event.clientY)
}

function onDown(event: PointerEvent): void {
  if (event.button !== 0) return
  dragging.value = true
  startX = event.clientX
  startY = event.clientY
  fromX = tx.value
  fromY = ty.value
  ;(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId)
}

function onMove(event: PointerEvent): void {
  if (!dragging.value) return
  tx.value = fromX + (event.clientX - startX)
  ty.value = fromY + (event.clientY - startY)
}

function onUp(event: PointerEvent): void {
  dragging.value = false
  ;(event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId)
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.stopPropagation()
    emit('close')
  } else if (event.key === '+' || event.key === '=') {
    zoomAt(1.2)
  } else if (event.key === '-') {
    zoomAt(1 / 1.2)
  } else if (event.key === '0') {
    reset()
  }
}

onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <div class="viewer" @wheel.prevent="onWheel">
    <!-- 点空白处关闭。图片自己吞掉点击，否则拖到一半松手会直接把查看器关掉 -->
    <div ref="stage" class="viewer__stage" @click.self="emit('close')">
      <img
        class="viewer__img"
        :class="{ 'is-dragging': dragging }"
        :src="src"
        :alt="alt ?? '批注图片'"
        :style="{ transform: `translate(${tx}px, ${ty}px) scale(${scale})` }"
        draggable="false"
        @pointerdown="onDown"
        @pointermove="onMove"
        @pointerup="onUp"
        @pointercancel="onUp"
        @dblclick="reset"
        @click.stop
      />
    </div>

    <div class="viewer__bar">
      <button type="button" title="缩小" @click="zoomAt(1 / 1.2)">
        <Icon name="zoom-out" :size="14" />
      </button>
      <span class="viewer__pct">{{ Math.round(scale * 100) }}%</span>
      <button type="button" title="放大" @click="zoomAt(1.2)">
        <Icon name="zoom-in" :size="14" />
      </button>
      <span class="viewer__sep" />
      <button type="button" title="复位（双击图片也可以）" @click="reset">
        <Icon name="refresh" :size="14" />
      </button>
      <button type="button" title="关闭（Esc）" @click="emit('close')">
        <Icon name="x" :size="14" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.viewer {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  display: flex;
  flex-direction: column;
  background: rgba(0, 0, 0, 0.82);
  user-select: none;
}

.viewer__stage {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  cursor: zoom-out;
}

.viewer__img {
  max-width: 92%;
  max-height: 88%;
  transform-origin: center center;
  will-change: transform;
  cursor: grab;
  border-radius: var(--radius-sm);
  box-shadow: 0 12px 48px rgba(0, 0, 0, 0.55);
}

.viewer__img.is-dragging {
  cursor: grabbing;
}

.viewer__bar {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-1);
  height: 44px;
  margin-bottom: var(--space-4);
}

.viewer__bar button {
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  border-radius: var(--radius-md);
  color: rgba(255, 255, 255, 0.82);
  background: rgba(255, 255, 255, 0.08);
}

.viewer__bar button:hover {
  background: rgba(255, 255, 255, 0.16);
  color: #fff;
}

.viewer__pct {
  min-width: 46px;
  text-align: center;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: rgba(255, 255, 255, 0.72);
}

.viewer__sep {
  width: 1px;
  height: 16px;
  margin: 0 var(--space-1);
  background: rgba(255, 255, 255, 0.18);
}
</style>
