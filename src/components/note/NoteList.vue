<script setup lang="ts">
/**
 * 实时纪要的列表页。
 *
 * 与导入页同构：左边是列表，右边是一列设置。区别在于这里的每一行是一个
 * **目录**（一个目录一个项目），不是单个文件。
 *
 * 排序按录制时间倒序，最新的在最上面 —— 用户找的通常是刚开完的那场会。
 */
import { computed, nextTick, ref } from 'vue'
import { useMeetingStore } from '@/stores/meeting'
import { useSettingsStore } from '@/stores/settings'
import Icon from '@/components/Icon.vue'
import UiMenu from '@/components/UiMenu.vue'
import type { MeetingSummary } from '@/types/meeting'

const meeting = useMeetingStore()
const settings = useSettingsStore()

const menu = ref<{ x: number; y: number; id: string } | null>(null)
const renamingId = ref<string | null>(null)
const renameText = ref('')

const rows = computed(() => meeting.filteredRows)

function clock(sec: number): string {
  const total = Math.max(0, Math.round(sec))
  const m = Math.floor(total / 60)
  const s = total % 60
  return m >= 100 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

function dateText(ms: number): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function openMenu(event: MouseEvent, row: MeetingSummary): void {
  event.stopPropagation()
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  menu.value = { x: rect.left, y: rect.bottom + 4, id: row.id }
}

function onPick(key: string): void {
  const id = menu.value?.id
  menu.value = null
  if (!id) return
  if (key === 'rename') startRename(id)
  else if (key === 'reveal') void meeting.revealRow(id)
  else if (key === 'remove') void meeting.removeRow(id)
}

async function startRename(id: string): Promise<void> {
  const row = meeting.rows.find((r) => r.id === id)
  renamingId.value = id
  renameText.value = row?.name ?? id
  await nextTick()
  // v-for 里的 ref 会收成数组，这里按类名取当前那一个输入框
  const input = document.querySelector<HTMLInputElement>('.noterow__rename')
  input?.focus()
  input?.select()
}

async function commitRename(): Promise<void> {
  const id = renamingId.value
  if (!id) return
  const name = renameText.value.trim()
  renamingId.value = null
  if (!name) return
  await meeting.renameRow(id, name)
}

async function start(): Promise<void> {
  await meeting.startRecording({ source: meeting.recordingSource })
}

function openRoot(): void {
  void window.xbaos?.meeting.openRoot()
}
</script>

<template>
  <div class="notelist">
    <div class="notelist__main">
      <div class="notelist__head">
        <label class="notelist__search">
          <Icon name="search" :size="13" />
          <input v-model="meeting.listQuery" type="search" placeholder="搜索纪要" spellcheck="false" />
        </label>
        <span class="notelist__count">{{ rows.length }} 场</span>
      </div>

      <div v-if="rows.length" class="notelist__rows">
        <div
          v-for="row in rows"
          :key="row.id"
          class="noterow"
          :class="{ 'is-recording': row.state === 'recording' }"
          @click="meeting.open(row.id)"
        >
          <div class="noterow__main">
            <input
              v-if="renamingId === row.id"
              v-model="renameText"
              class="noterow__rename"
              @click.stop
              @keydown.enter.prevent="commitRename"
              @keydown.esc.prevent="renamingId = null"
              @blur="commitRename"
            />
            <span v-else class="noterow__name" :title="row.name">{{ row.name }}</span>
            <span class="noterow__meta">
              {{ dateText(row.recordedAt) }}　{{ clock(row.durationSec) }}
              <template v-if="row.speakers">　{{ row.speakers }} 位讲话人</template>
              <template v-if="row.notes">　{{ row.notes }} 条批注</template>
            </span>
          </div>

          <span v-if="row.state === 'recording'" class="noterow__tag">录音中断</span>
          <button class="noterow__more" type="button" title="更多操作" @click="openMenu($event, row)">
            <Icon name="chevron-down" :size="14" />
          </button>
        </div>
      </div>

      <div v-else class="notelist__empty">
        <Icon name="mic" :size="22" />
        <p>还没有纪要</p>
        <span>在右边选择录音来源，点「开始录音」。录音过程中会自动识别并分段，结束后可加批注、导出 Word。</span>
      </div>
    </div>

    <aside class="notelist__side">
      <section class="setblock">
        <div class="setblock__head">
          <span>保存位置</span>
          <button class="setblock__link" type="button" @click="meeting.changeRoot()">更改</button>
        </div>
        <p class="setblock__path" :title="meeting.root">
          {{ meeting.root || '正在读取' }}
        </p>
        <button class="setblock__ghost" type="button" @click="openRoot">
          <Icon name="folder" :size="13" />
          打开文件夹
        </button>
      </section>

      <section class="setblock">
        <div class="setblock__head"><span>录音来源</span></div>
        <div class="source">
          <button
            v-for="item in [
              { key: 'mic', label: '麦克风', hint: '只录本机麦克风' },
              { key: 'system', label: '系统声音', hint: '只录电脑正在播放的声音' },
              { key: 'mix', label: '混音', hint: '麦克风与系统声音一起录' },
            ]"
            :key="item.key"
            class="source__item"
            :class="{ 'is-on': meeting.recordingSource === item.key }"
            type="button"
            :title="item.hint"
            @click="meeting.recordingSource = item.key as 'mic' | 'system' | 'mix'"
          >
            {{ item.label }}
          </button>
        </div>
      </section>

      <section class="setblock">
        <div class="setblock__head"><span>结束默认分离讲话人</span></div>
        <label class="toggle">
          <input v-model="settings.speakerDiarization" type="checkbox" />
          <span class="toggle__track"><span class="toggle__thumb" /></span>
          <span class="toggle__text">{{ settings.speakerDiarization ? '开启' : '关闭' }}</span>
        </label>
        <p class="setblock__hint">录音结束后统一分析一次。多人会议建议开启；单人记录可以关掉，省几分钟。</p>
      </section>

      <div class="notelist__budget">
        <Icon name="database" :size="12" />
        约 115 MB / 小时（16kHz 单声道）
      </div>

      <button class="btn btn--primary notelist__start" type="button" :disabled="meeting.isRecording" @click="start">
        <Icon name="mic" :size="15" />
        开始录音
      </button>
    </aside>

    <UiMenu
      v-if="menu"
      :x="menu.x"
      :y="menu.y"
      :items="[
        { key: 'rename', label: '重命名' },
        { key: 'reveal', label: '在资源管理器中显示' },
        { key: 'remove', label: '删除', danger: true },
      ]"
      @pick="onPick"
      @close="menu = null"
    />
  </div>
</template>

<style scoped>
.notelist {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: var(--space-6);
  padding: var(--space-6) var(--space-7);
  overflow: hidden;
}

.notelist__main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.notelist__head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
}

.notelist__search {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 30px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  background: var(--color-bg-inset);
  color: var(--color-text-tertiary);
  min-width: 240px;
}

.notelist__search input {
  flex: 1;
  min-width: 0;
  background: transparent;
  border: none;
  color: var(--color-text-primary);
  font-size: var(--font-size-sm);
  outline: none;
}

.notelist__search:focus-within {
  box-shadow: inset 0 0 0 1px var(--color-accent-border);
}

.notelist__count {
  font-size: 11px;
  color: var(--color-text-tertiary);
  font-variant-numeric: tabular-nums;
}

.notelist__rows {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-gutter: stable;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.noterow {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 9px var(--space-3);
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease-out);
}

.noterow:hover {
  background: var(--color-bg-hover);
}

.noterow.is-recording .noterow__name {
  color: var(--color-warning-text);
}

.noterow__main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.noterow__name {
  font-size: var(--font-size-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.noterow__rename {
  font-size: var(--font-size-sm);
  font-weight: var(--weight-medium);
  background: var(--color-bg-raised);
  border: 1px solid var(--color-accent-border);
  border-radius: var(--radius-sm);
  padding: 1px 5px;
  color: var(--color-text-primary);
  outline: none;
}

.noterow__meta {
  font-size: 11px;
  color: var(--color-text-tertiary);
  font-variant-numeric: tabular-nums;
}

.noterow__tag {
  flex: none;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--color-warning-subtle);
  color: var(--color-warning-text);
  font-size: 10px;
}

.noterow__more {
  flex: none;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: var(--radius-sm);
  color: var(--color-text-tertiary);
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out);
}

.noterow:hover .noterow__more,
.noterow__more:focus-visible {
  opacity: 1;
}

.noterow__more:hover {
  background: var(--color-bg-raised);
  color: var(--color-text-primary);
}

.notelist__empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  color: var(--color-text-tertiary);
  text-align: center;
  padding: var(--space-8);
}

.notelist__empty p {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary);
}

.notelist__empty span {
  max-width: 380px;
  font-size: 11px;
  line-height: 1.7;
}

.notelist__side {
  flex: none;
  width: clamp(300px, 24vw, 400px);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-4);
  border-radius: var(--radius-lg);
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border);
  overflow-y: auto;
  scrollbar-gutter: stable;
}

.setblock {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.setblock__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  font-weight: var(--weight-medium);
  color: var(--color-text-secondary);
}

.setblock__link {
  font-size: 11px;
  color: var(--color-accent-text);
}

.setblock__path {
  margin: 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--color-text-tertiary);
  word-break: break-all;
}

.setblock__ghost {
  align-self: flex-start;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 26px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
  font-size: 11px;
}

.setblock__ghost:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

.setblock__hint {
  margin: 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--color-text-tertiary);
}

.source {
  display: flex;
  gap: 4px;
}

.source__item {
  flex: 1;
  height: 30px;
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
  font-size: 11px;
  transition: background var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
}

.source__item.is-on {
  background: var(--color-bg-raised);
  border-color: var(--color-accent-border);
  color: var(--color-text-primary);
  font-weight: var(--weight-medium);
}

.toggle {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  cursor: pointer;
}

.toggle input {
  position: absolute;
  opacity: 0;
  pointer-events: none;
}

.toggle__track {
  width: 30px;
  height: 17px;
  border-radius: var(--radius-pill);
  background: var(--color-bg-inset);
  box-shadow: inset 0 0 0 1px var(--color-border-strong);
  position: relative;
  transition: background var(--dur-fast) var(--ease-out);
}

.toggle input:checked + .toggle__track {
  background: var(--color-accent);
}

.toggle__thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 13px;
  height: 13px;
  border-radius: 50%;
  background: #fff;
  transition: transform var(--dur-fast) var(--ease-out);
}

.toggle input:checked + .toggle__track .toggle__thumb {
  transform: translateX(13px);
}

.toggle__text {
  font-size: 11px;
  color: var(--color-text-tertiary);
}

.notelist__budget {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: 11px;
  color: var(--color-text-tertiary);
}

.notelist__start {
  margin-top: auto;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
}

.notelist__start:disabled {
  opacity: 0.5;
}
</style>
