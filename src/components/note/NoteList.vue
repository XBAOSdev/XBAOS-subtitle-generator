<script setup lang="ts">
/**
 * 实时纪要的列表页。
 *
 * 与导入页同构：两张大卡片不随页面滚动、各卡片内部自己滚，页面本身不滚，
 * 动作按钮在底栏。左边是纪要列表（一行一个目录），右边是录音设置。
 *
 * 选中按字幕工作台那一套：单击替换、Ctrl 切换、Shift 连选、双击打开。
 * 行右侧的三个操作直接铺开，不再收进二级菜单 —— 一行只有三个图标，
 * 最窄的三百像素栏位也放得下。
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref } from 'vue'
import { useMeetingStore } from '@/stores/meeting'
import { useUiStore } from '@/stores/ui'
import Icon from '@/components/Icon.vue'
import { formatBytes } from '@/utils/format'
import type { MeetingSummary } from '@/types/meeting'

const meeting = useMeetingStore()
const ui = useUiStore()

const renamingId = ref<string | null>(null)
const renameText = ref('')

const rows = computed(() => meeting.filteredRows)

/** 纪要目录占了多少。整目录递归累加，列表页刷新时顺带算一次 */
const usage = computed(() => {
  const s = meeting.stats
  if (!s) return '—'
  return formatBytes(s.bytes)
})

/** 开关双向绑定：直接写 store，写盘由 setDiarize 负责 */
const diarizeOn = computed({
  get: () => meeting.diarizeOn,
  set: (value: boolean) => void meeting.setDiarize(value),
})

/* ---- AI 纠错开关：读写 API 管理里「实时纪要」那一项 ---- */
const apiBridge = window.xbaos?.api
const aiFixOn = ref(false)
const aiFixBusy = ref(false)

async function refreshAiFix(): Promise<void> {
  if (!apiBridge) return
  try {
    const cfg = await apiBridge.getConfig()
    aiFixOn.value = cfg.enabled.meeting === true
  } catch {
    /* 读不到就按关闭显示 */
  }
}

async function onAiFixToggle(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const want = input.checked
  if (!apiBridge) {
    input.checked = aiFixOn.value
    return
  }
  if (want === aiFixOn.value) return
  aiFixBusy.value = true
  try {
    const cfg = await apiBridge.getConfig()
    const res = await apiBridge.saveConfig({
      enabled: { review: cfg.enabled.review, translate: cfg.enabled.translate, meeting: want },
    })
    aiFixOn.value = res.config.enabled.meeting === true
    input.checked = aiFixOn.value
    if (!res.ok) ui.notify('error', 'AI 纠错设置未保存', res.message)
  } catch (err) {
    input.checked = aiFixOn.value
    ui.notify('error', 'AI 纠错设置未保存', err instanceof Error ? err.message : String(err))
  } finally {
    aiFixBusy.value = false
  }
}

onMounted(() => {
  void refreshAiFix()
  window.addEventListener('focus', refreshAiFix)
})
onActivated(() => {
  void refreshAiFix()
})
onBeforeUnmount(() => {
  window.removeEventListener('focus', refreshAiFix)
})

function onSpeakerHint(event: Event): void {
  const raw = (event.target as HTMLInputElement).value.trim()
  void meeting.setSpeakerHint(raw ? Number(raw) : 0)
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

/** 单击一整行就是「进去」，选中只由左侧复选框负责 —— 双击进入不符合直觉 */
function openRow(row: MeetingSummary): void {
  if (renamingId.value === row.id) return
  void meeting.open(row.id)
}

/**
 * 行点击：带修饰键就是选，不带修饰键才是进入。
 *
 * Ctrl 点整行都能增减选中，Shift 点整行从锚点连选到这一行 —— 不必瞄准那个
 * 小复选框。不带修饰键时只有复选框能选，点行是进入纪要。
 */
function onRowClick(event: MouseEvent, row: MeetingSummary): void {
  if (event.shiftKey) {
    event.preventDefault()
    meeting.selectRow(row.id, 'range')
    return
  }
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault()
    meeting.selectRow(row.id, 'toggle')
    return
  }
  openRow(row)
}

/**
 * 复选框：Shift 连选，其余切换这一条。
 *
 * 不能在 click 里 preventDefault：浏览器回滚原生勾选比 Vue 的微任务刷新晚，
 * 会把刚更新的勾选状态盖回旧值，状态变了勾却不显示。让它照常勾选，事件结束
 * 后按最终选中状态把 DOM 对齐一次。
 */
function onCheckClick(event: MouseEvent, row: MeetingSummary): void {
  meeting.selectRow(row.id, event.shiftKey ? 'range' : 'toggle')
  const input = event.target as HTMLInputElement | null
  void nextTick(() => {
    if (input) input.checked = meeting.selectedIds.includes(row.id)
  })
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

function removeOne(id: string): void {
  void meeting.removeRow(id)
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
            <!-- 有选中就把头部换成批量操作条：这一层是唯一能整体处置多份内容的地方 -->
            <template v-if="meeting.hasSelection">
              <span class="col__title">已选 {{ meeting.selectedIds.length }} 项</span>
              <span class="spacer" />
              <button class="btn btn--sm" type="button" @click="meeting.removeSelected()">
                <Icon name="trash" :size="13" />
                <span>删除</span>
              </button>
              <button class="btn btn--sm" type="button" @click="meeting.clearSelection()">
                <span>取消</span>
              </button>
            </template>
            <template v-else>
              <Icon name="list" :size="14" class="notelist__headicon" />
              <span class="col__title">纪要</span>
              <span class="spacer" />
              <label class="notelist__search">
                <Icon name="search" :size="13" />
                <input v-model="meeting.listQuery" type="search" placeholder="搜索纪要" spellcheck="false" />
              </label>
              <span class="notelist__count">{{ rows.length }} 场</span>
            </template>
          </header>

          <div v-if="rows.length" class="notelist__rows">
            <div
              v-for="row in rows"
              :key="row.id"
              class="noterow"
              :class="{
                'is-recording': row.state === 'recording',
                'is-selected': meeting.selectedIds.includes(row.id),
              }"
              :title="'打开「' + row.name + '」'"
              @click="onRowClick($event, row)"
            >
              <input
                class="noterow__check"
                type="checkbox"
                :checked="meeting.selectedIds.includes(row.id)"
                :aria-label="'选中「' + row.name + '」'"
                @click.stop="onCheckClick($event, row)"
              />

              <div class="noterow__main">
                <input
                  v-if="renamingId === row.id"
                  v-model="renameText"
                  class="noterow__rename"
                  @click.stop
                  @dblclick.stop
                  @keydown.enter.prevent="commitRename"
                  @keydown.esc.prevent="renamingId = null"
                  @blur="commitRename"
                />
                <span v-else class="noterow__name">{{ row.name }}</span>
                <span class="noterow__meta">
                  {{ dateText(row.recordedAt) }}　{{ clock(row.durationSec) }}
                  <!-- 没做过区分时报「未知」：段落上的编号是占位的 0，报人数会误导 -->
                  <template v-if="row.diarized">　{{ row.speakers }} 位讲话人</template>
                  <template v-else>　讲话人未知</template>
                  <template v-if="row.notes">　{{ row.notes }} 条批注</template>
                </span>
              </div>

              <span v-if="row.state === 'recording'" class="noterow__tag">录音中断</span>

              <span class="noterow__acts">
                <button type="button" title="重命名" @click.stop="startRename(row.id)">
                  <Icon name="pencil" :size="12" />
                </button>
                <button
                  type="button"
                  title="在资源管理器中显示"
                  @click.stop="meeting.revealRow(row.id)"
                >
                  <Icon name="folder-open" :size="12" />
                </button>
                <button class="is-danger" type="button" title="删除" @click.stop="removeOne(row.id)">
                  <Icon name="trash" :size="12" />
                </button>
              </span>
            </div>
          </div>

          <div v-else class="notelist__empty">
            <Icon name="mic" :size="22" />
            <p>还没有纪要</p>
            <span>在右侧选择录音来源后开始录音。</span>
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
            </section>

            <section class="setblock">
              <div class="setblock__head"><span>区分讲话人</span></div>
              <label class="switch">
                <input v-model="diarizeOn" type="checkbox" />
                <span class="switch__track" />
                <span class="switch__label">{{ meeting.diarizeOn ? '开启' : '关闭' }}</span>
              </label>
            </section>

            <section class="setblock">
              <div class="setblock__head"><span>预计讲话人数</span></div>
              <input
                class="notelist__num"
                type="number"
                min="1"
                max="12"
                placeholder="自动"
                :value="meeting.speakerHint || ''"
                @change="onSpeakerHint"
              />
            </section>

            <section class="setblock">
              <div class="setblock__head"><span>AI 纠错</span></div>
              <label class="switch">
                <input
                  type="checkbox"
                  :checked="aiFixOn"
                  :disabled="!apiBridge || aiFixBusy"
                  @change="onAiFixToggle"
                />
                <span class="switch__track" />
                <span class="switch__label">{{ aiFixOn ? '开启' : '关闭' }}</span>
              </label>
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
  gap: var(--space-2);
  padding: 8px var(--space-2);
  border-radius: var(--radius-md);
  cursor: default;
  transition: background var(--dur-fast) var(--ease-out);
}

.noterow:hover {
  background: var(--color-bg-hover);
}

/* 选中态与字幕条同一套：底色抬起 + 强调描边 + 名称加粗 */
.noterow.is-selected {
  background: var(--color-bg-raised);
  box-shadow: inset 0 0 0 1px var(--color-accent-border);
}

.noterow.is-selected .noterow__name {
  color: var(--color-text-primary);
  font-weight: var(--weight-semibold);
}

.noterow.is-recording .noterow__name {
  color: var(--color-warning-text);
}

.noterow__check {
  flex: none;
  width: 14px;
  height: 14px;
  accent-color: var(--color-accent);
  cursor: pointer;
}

.noterow__main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  cursor: pointer;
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
  color: var(--color-text-hint);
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

/* 三个操作常显，不靠悬停：藏起来用户就不知道这一行能做什么 */
.noterow__acts {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
}

.noterow__acts button {
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: var(--radius-sm);
  color: var(--color-text-tertiary);
  opacity: 0.55;
  transition: opacity var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out);
}

.noterow:hover .noterow__acts button {
  opacity: 1;
}

.noterow__acts button:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

.noterow__acts button.is-danger:hover {
  color: var(--color-danger-text);
}

.notelist__empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  color: var(--color-text-hint);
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
  font-size: var(--font-size-xs);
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
  font-size: var(--font-size-xs);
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

.notelist__num {
  width: 84px;
  height: 26px;
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
  border: 1px solid var(--color-border);
  background: var(--color-bg-inset);
  color: var(--color-text-primary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  outline: none;
}

.notelist__num:focus {
  border-color: var(--color-accent-border);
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
  font-size: var(--font-size-xs);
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
