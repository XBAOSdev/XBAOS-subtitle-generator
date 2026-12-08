<script setup lang="ts">
/**
 * 实时纪要的列表页。
 *
 * 与导入页同构：两张大卡片不随页面滚动、各卡片内部自己滚，页面本身不滚，
 * 动作按钮在底栏。左边是纪要列表（一行一个目录），右边是录音设置。
 *
 * 排序按录制时间倒序，最新的在最上面 —— 用户找的通常是刚开完的那场会。
 */
import { computed, nextTick, ref } from 'vue'
import { useMeetingStore } from '@/stores/meeting'
import Icon from '@/components/Icon.vue'
import UiMenu from '@/components/UiMenu.vue'
import { formatBytes } from '@/utils/format'
import type { MeetingSummary } from '@/types/meeting'

const meeting = useMeetingStore()

const menu = ref<{ x: number; y: number; id: string } | null>(null)
const renamingId = ref<string | null>(null)
const renameText = ref('')

const rows = computed(() => meeting.filteredRows)

/** 纪要目录占了多少。整目录递归累加，列表页刷新时顺带算一次 */
const usage = computed(() => {
  const s = meeting.stats
  if (!s) return '—'
  return formatBytes(s.bytes)
})

function toggleDiarize(event: Event): void {
  void meeting.setDiarize((event.target as HTMLInputElement).checked)
}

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
  <div class="view view--fill">
    <div class="view__body">
      <div class="view__body-inner">
        <section class="col">
          <header class="col__head">
            <Icon name="list" :size="14" class="notelist__headicon" />
            <span class="col__title">纪要</span>
            <span class="spacer" />
            <label class="notelist__search">
              <Icon name="search" :size="13" />
              <input v-model="meeting.listQuery" type="search" placeholder="搜索纪要" spellcheck="false" />
            </label>
            <span class="notelist__count">{{ rows.length }} 场</span>
          </header>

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
                  <!-- 没做过区分时不报人数：那只是「全部算同一个人」，说了会误导 -->
                  <template v-if="row.diarized">　{{ row.speakers }} 位讲话人</template>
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
        </section>

        <section class="col">
          <header class="col__head">
            <Icon name="sliders" :size="14" class="notelist__headicon" />
            <span class="col__title">录音设置</span>
            <span class="spacer" />
            <span class="hint">即时生效</span>
          </header>

          <div class="notelist__settings">
            <section class="setblock">
              <div class="setblock__head"><span>保存位置</span></div>
              <p class="notelist__path mono" :title="meeting.root">
                {{ meeting.root || '正在读取…' }}
              </p>
              <div class="notelist__actions">
                <button class="btn btn--sm" type="button" @click="meeting.changeRoot()">
                  <Icon name="folder" :size="13" />
                  <span>更改位置</span>
                </button>
                <button class="btn btn--sm" type="button" @click="openRoot">
                  <Icon name="folder-open" :size="13" />
                  <span>打开文件夹</span>
                </button>
              </div>
              <p class="setblock__hint">
                更改后只影响之后新建的纪要，已经存在的纪要需要自行移动。
              </p>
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
              <div class="setblock__head"><span>识别语言</span></div>
              <div class="source">
                <button
                  v-for="item in [
                    { key: 'zh', label: '中文' },
                    { key: 'en', label: '英文' },
                    { key: 'auto', label: '自动' },
                  ]"
                  :key="item.key"
                  class="source__item"
                  :class="{ 'is-on': meeting.language === item.key }"
                  type="button"
                  @click="meeting.setLanguage(item.key as 'zh' | 'en' | 'auto')"
                >
                  {{ item.label }}
                </button>
              </div>
              <p class="setblock__hint">
                固定一种语言比逐段自动判断更稳。选自动时，短片段容易被听成别的语言。
              </p>
            </section>

            <section class="setblock">
              <div class="setblock__head"><span>结束后区分讲话人</span></div>
              <label class="switch">
                <input :checked="meeting.diarizeOn" type="checkbox" @change="toggleDiarize" />
                <span class="switch__track" />
                <span class="switch__label">{{ meeting.diarizeOn ? '开启' : '关闭' }}</span>
              </label>
              <p class="setblock__hint">讲话人的区分将在本次纪要结束后进行。</p>
            </section>
          </div>
        </section>
      </div>
    </div>

    <footer class="view__foot">
      <div class="view__foot-inner">
        <span class="hint notelist__budget">
          <Icon name="database" :size="12" />
          {{ rows.length }} 场，占用 {{ usage }}
        </span>
        <span class="spacer" />
        <button class="btn btn--primary btn--lg" type="button" :disabled="meeting.isRecording" @click="start">
          <Icon name="mic" :size="15" />
          <span>开始录音</span>
        </button>
      </div>
    </footer>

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
/* ---- 两栏外壳：页面不滚，卡片自己滚（与导入页同一套尺寸） ---- */
.view--fill .view__body {
  overflow: hidden;
  padding-bottom: var(--space-4);
}

.view--fill .view__body-inner {
  height: 100%;
  display: grid;
  grid-template-columns: minmax(0, 1fr) clamp(300px, 24vw, 420px);
  gap: var(--space-4);
  align-items: stretch;
}

@media (max-width: 940px) {
  .view--fill .view__body {
    overflow-y: auto;
    scrollbar-gutter: stable;
  }

  .view--fill .view__body-inner {
    height: auto;
    grid-template-columns: minmax(0, 1fr);
  }
}

.notelist__headicon {
  flex: none;
  color: var(--color-text-tertiary);
}

.notelist__search {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 26px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  background: var(--color-bg-inset);
  color: var(--color-text-tertiary);
  min-width: 200px;
  max-width: 260px;
  flex: 1;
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
  flex: none;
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
  padding: var(--space-2);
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

/* 设置卡片的内部：与识别设置同一条规矩（space-4 内边距 + space-4 间隔） */
.notelist__settings {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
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

/* 路径框与按钮行：与设置页「模型存储位置」同一套尺寸，两处看起来才是同一件事 */
.notelist__path {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--color-bg-inset);
  border: 1px solid var(--color-border-subtle);
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
  user-select: text;
}

.notelist__actions {
  display: flex;
  gap: var(--space-2);
  flex-wrap: wrap;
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

/* 开关用全局那一套（.switch / .switch__track），与设置页保持同一个尺寸与配色 */
.switch__label {
  font-size: 11px;
  color: var(--color-text-tertiary);
}

.notelist__budget {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
</style>
