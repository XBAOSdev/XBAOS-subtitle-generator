<script setup lang="ts">
/**
 * 纪要工作台。
 *
 * 两列：左边是段落（正常文档流，决定整体高度），右边是这一段的批注。
 * 批注用同一行的第二列承载，而不是绝对定位 —— 行高由两边较高的一边决定，
 * 于是「一句批注比正文长」时它自然把这一行撑开，下一段跟着往下走，
 * 既不会互相压住，也不需要监听高度重算位置。
 *
 * 底栏两态：录音时是计时与暂停/终止，结束后原位变成播放控制与导出。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useMeetingStore } from '@/stores/meeting'
import Icon from '@/components/Icon.vue'
import ImageViewer from '@/components/note/ImageViewer.vue'
import AiFixBadge from '@/components/note/AiFixBadge.vue'
import type { Paragraph } from '@/utils/paragraphs'
import type { MeetingNote } from '@/types/meeting'

const meeting = useMeetingStore()

/*
 * 采集指示的平滑跟随。
 *
 * store 里的 `level` 跟着音频回调的缓冲周期走，每两三百毫秒才更新一次，
 * 直接绑上去线会一跳一跳的。这里用 rAF 做指数缓动：每一帧朝目标靠一点，
 * 伸缩看起来才是连续的。
 */
const meterLevel = ref(0)
let meterRaf = 0

function pumpMeter(): void {
  const target = meeting.isRecording ? Math.min(1, Math.max(0, meeting.level)) : 0
  meterLevel.value += (target - meterLevel.value) * 0.16
  if (meterLevel.value < 0.001) meterLevel.value = 0
  meterRaf = requestAnimationFrame(pumpMeter)
}

onMounted(() => {
  meterRaf = requestAnimationFrame(pumpMeter)
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
})

onBeforeUnmount(() => {
  cancelAnimationFrame(meterRaf)
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
})

/** 线宽 0 到 100%，以中央为锚点向两侧伸展 */
const meterWidth = computed(() => `${(meterLevel.value * 100).toFixed(1)}%`)

const audioEl = ref<HTMLAudioElement | null>(null)
const playing = ref(false)
const current = ref(0)
const total = ref(0)

const editingKey = ref<string | null>(null)
const editText = ref('')
const composerKey = ref<string | null>(null)
const composerText = ref('')
const dropKey = ref<string | null>(null)
const speakerPanel = ref<{ key: string; index: number; text: string } | null>(null)
const imageInput = ref<HTMLInputElement | null>(null)
const imageTarget = ref(0)

const imageUrls = ref<Record<string, string>>({})

/** 正在全屏看的批注图片；空串表示没开 */
const viewerSrc = ref('')

function openViewer(url: string | undefined): void {
  if (url) viewerSrc.value = url
}

function closeViewer(): void {
  viewerSrc.value = ''
}

const paragraphs = computed(() => meeting.paragraphs)
const notesOf = (key: string): MeetingNote[] => meeting.notesByParagraph.get(key) ?? []

function clock(sec: number): string {
  const totalSec = Math.max(0, Math.round(sec))
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

/* ---------------------------------------------------------------- 导航 */

async function goBack(): Promise<void> {
  pause()
  await meeting.back()
}

/* ---------------------------------------------------------------- 播放 */

function togglePlay(): void {
  const el = audioEl.value
  if (!el) return
  if (el.paused) void el.play()
  else el.pause()
}

function pause(): void {
  audioEl.value?.pause()
}

function onTime(): void {
  const el = audioEl.value
  if (el) current.value = el.currentTime
}

function onMeta(): void {
  const el = audioEl.value
  if (el) total.value = Number.isFinite(el.duration) ? el.duration : meeting.duration
}

function seek(sec: number): void {
  const el = audioEl.value
  if (!el) return
  el.currentTime = Math.max(0, Math.min(sec, el.duration || sec))
  current.value = el.currentTime
}

function onScrub(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  seek(value)
}

watch(
  () => meeting.audioUrl,
  () => {
    current.value = 0
    total.value = 0
    playing.value = false
  },
)

/* ---------------------------------------------------------------- 段落编辑 */

function startEdit(p: Paragraph): void {
  if (!meeting.canEdit) return
  editingKey.value = p.key
  editText.value = p.text
}

function commitEdit(p: Paragraph): void {
  if (editingKey.value !== p.key) return
  const text = editText.value
  editingKey.value = null
  if (text.trim() && text !== p.text) meeting.updateParagraph(p.key, text)
}

function cancelEdit(): void {
  editingKey.value = null
}

/**
 * 点讲话人打开的小面板：上面改名，下面把**这一段**换成别的讲话人。
 *
 * 改名改的是这个编号在全篇里的称呼；换人只动当前段落覆盖的那几条 segment。
 * 两件事放在同一个浮层里，是因为用户点下去的意图本来就是「这里显示的人不对」。
 */
function openSpeakerPanel(p: Paragraph): void {
  speakerPanel.value = { key: p.key, index: p.speaker, text: meeting.speakerName(p.speaker) }
}

function commitSpeakerPanel(): void {
  const panel = speakerPanel.value
  speakerPanel.value = null
  if (!panel) return
  const name = panel.text.trim()
  if (name && name !== meeting.speakerName(panel.index)) meeting.renameSpeaker(panel.index, name)
}

function switchSpeaker(p: Paragraph, speaker: number): void {
  speakerPanel.value = null
  if (p.speaker === speaker) return
  meeting.setParagraphSpeaker(p.key, speaker)
}

/* ---------------------------------------------------------------- 搜索 */

const searchQuery = ref('')
const searchOpen = ref(false)
/** 跳转后短暂高亮的那一段 */
const hitKey = ref('')

interface SearchHit {
  key: string
  time: number
  text: string
  kind: '段落' | '批注' | '讲话人'
}

/**
 * 某一时刻落在哪一段。
 *
 * 批注按时间锚定，跳转要落到它所在的那一段；没有正好覆盖的，就取最近的一段。
 */
function paragraphAt(sec: number): Paragraph | undefined {
  const list = paragraphs.value
  const hit = list.find((p) => sec >= p.start && sec < p.end)
  if (hit) return hit
  let best = list[0]
  for (const p of list) {
    if (Math.abs(p.start - sec) < Math.abs(best.start - sec)) best = p
  }
  return best
}

const searchHits = computed<SearchHit[]>(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return []
  const out: SearchHit[] = []
  for (const p of paragraphs.value) {
    if (p.text.toLowerCase().includes(q)) {
      out.push({ key: p.key, time: p.start, text: p.text, kind: '段落' })
    }
  }
  for (const note of meeting.doc?.notes ?? []) {
    if (!(note.text ?? '').toLowerCase().includes(q)) continue
    out.push({ key: paragraphAt(note.at)?.key ?? '', time: note.at, text: note.text, kind: '批注' })
  }
  for (const sp of meeting.speakerIndexes) {
    const name = meeting.speakerName(sp)
    if (!name.toLowerCase().includes(q)) continue
    const first = paragraphs.value.find((p) => p.speaker === sp)
    if (first) out.push({ key: first.key, time: first.start, text: name, kind: '讲话人' })
  }
  return out.sort((a, b) => a.time - b.time).slice(0, 40)
})

function jumpTo(hit: SearchHit): void {
  searchOpen.value = false
  searchQuery.value = ''
  if (!hit.key) return
  // 跳转要离开跟尾状态，否则下一次新内容进来会被拽回去
  followTail.value = false
  nextTick(() => {
    const el = bodyEl.value?.querySelector<HTMLElement>(`[data-key="${hit.key}"]`)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    hitKey.value = hit.key
    window.setTimeout(() => {
      if (hitKey.value === hit.key) hitKey.value = ''
    }, 1800)
  })
}

/* ---------------------------------------------------------------- 跟随滚动 */

const bodyEl = ref<HTMLElement | null>(null)
/** 是否跟着新内容往下走。用户往上滑一下就关掉，自己滑回底部再打开 */
const followTail = ref(true)
/** 只有录音中、且用户已经往上翻时，才需要那个「回到最新」的按钮 */
const showJump = computed(() => !followTail.value && meeting.isRecording)

const NEAR_BOTTOM = 96
/** 新内容把页面撑开时，滚到底的缓动用时（毫秒） */
const FOLLOW_MS = 520

/*
 * 跟随到底的动画自己按帧改 scrollTop。
 *
 * 不能用原生 smooth：中途又有新内容时两个动画会抢 scrollTop；也不能直接
 * scrollTop = scrollHeight —— 那就是「瞬间被顶上去」。这里用 easeOutQuart：
 * 开头快、末尾慢慢停，新段落从视口下方把上面的内容平滑顶上去。
 */
let followRaf = 0
let followAnim: { from: number; to: number; start: number; dur: number; last: number } | null = null

function easeOutQuart(t: number): number {
  return 1 - Math.pow(1 - t, 4)
}

function cancelFollowAnim(): void {
  if (followRaf) cancelAnimationFrame(followRaf)
  followRaf = 0
  followAnim = null
}

function stepFollow(now: number): void {
  const el = bodyEl.value
  const anim = followAnim
  if (!el || !anim) {
    followRaf = 0
    return
  }
  const t = Math.min(1, (now - anim.start) / anim.dur)
  const value = anim.from + (anim.to - anim.from) * easeOutQuart(t)
  anim.last = value
  el.scrollTop = value
  if (t >= 1) {
    el.scrollTop = anim.to
    followAnim = null
    followRaf = 0
    followTail.value = true
    return
  }
  followRaf = requestAnimationFrame(stepFollow)
}

/** 从当前位置缓动到 target；中途再调一次会从当下位置重新起步，不跳 */
function animateFollowTo(target: number, dur = FOLLOW_MS): void {
  const el = bodyEl.value
  if (!el) return
  const from = el.scrollTop
  if (Math.abs(target - from) < 0.5) {
    cancelFollowAnim()
    el.scrollTop = target
    return
  }
  followAnim = { from, to: target, start: performance.now() - 16, dur, last: el.scrollTop }
  if (!followRaf) followRaf = requestAnimationFrame(stepFollow)
}

function syncFollow(): void {
  const el = bodyEl.value
  if (!el) return
  const gap = el.scrollHeight - el.scrollTop - el.clientHeight
  followTail.value = gap <= NEAR_BOTTOM
}

/** 滚动事件：动画期间先看位置是不是被用户自己挪走了（滚轮、拖滚动条、触摸） */
function onBodyScroll(): void {
  const el = bodyEl.value
  if (!el) return
  if (followAnim) {
    if (Math.abs(el.scrollTop - followAnim.last) > 2) {
      cancelFollowAnim()
      syncFollow()
    }
    return
  }
  syncFollow()
}

/** 用户主动滚动时立即让出跟随，交给下一次滚动事件更新 followTail */
function onBodyWheel(): void {
  if (followAnim) cancelFollowAnim()
}

function scrollToTail(smooth = false): void {
  const el = bodyEl.value
  if (!el) return
  followTail.value = true
  const target = Math.max(0, el.scrollHeight - el.clientHeight)
  if (smooth) animateFollowTo(target, 380)
  else {
    cancelFollowAnim()
    el.scrollTop = target
  }
}

/** 刚出现过的段落 key。只给它们播入场动画，播完就摘掉 —— 一直挂着 filter 会形成层叠上下文 */
const liveKeys = ref<string[]>([])

watch(
  () => paragraphs.value.map((p) => p.key),
  (keys, previous) => {
    if (!meeting.isRecording) return
    const fresh = keys.filter((key) => !(previous ?? []).includes(key))
    if (!fresh.length) return
    liveKeys.value = [...liveKeys.value, ...fresh]
    window.setTimeout(() => {
      liveKeys.value = liveKeys.value.filter((key) => !fresh.includes(key))
    }, 700)
  },
)

/*
 * 段落增加或变长都要跟：同一段合并进新句子时长度也会变。
 *
 * 只有「本来就停在底部」时才动滚动条：这时新段落从视口下方进来，把上面的
 * 内容平滑顶上去。用户翻了历史就不动 scrollTop —— 已有内容在屏幕上原地不动，
 * 新段落自己按 rowIn 从下往上浮入（它本来就在视口外的位置）。
 */
watch(
  [() => paragraphs.value.length, () => paragraphs.value.reduce((n, p) => n + p.text.length, 0)],
  () => {
    if (!meeting.isRecording || !followTail.value) return
    nextTick(() => {
      const el = bodyEl.value
      if (!el || !meeting.isRecording || !followTail.value) return
      animateFollowTo(Math.max(0, el.scrollHeight - el.clientHeight), FOLLOW_MS)
    })
  },
)

/** 底栏左下角的一行活动提示：程序现在在做什么 */
const activityText = computed(() => {
  if (meeting.phase === 'finishing') return meeting.finalizeStep || '正在收尾…'
  if (!meeting.isRecording || meeting.phase === 'paused') return ''
  if (liveKeys.value.length > 0) return '正在生成新段落…'
  if (meeting.pending > 0) return '正在识别新的一段…'
  if (meeting.aiFixBusy) return '正在校对纪要文字…'
  return '正在听取发言…'
})

/**
 * 点空白就提交。
 *
 * 编辑态只靠 `blur` 不够：点不可获焦的容器不会触发，用户就会带着一段没保存的
 * 输入去做别的事。这里在捕获阶段拦一次，凡是点在编辑控件之外，一律当作「保存」。
 */
function onDocumentPointerDown(event: PointerEvent): void {
  const el = event.target as HTMLElement | null
  if (!el) return
  if (speakerPanel.value && !el.closest('.speakerpanel') && !el.closest('.mrow__speaker')) {
    commitSpeakerPanel()
  }
  if (composerKey.value && !el.closest('.composer')) {
    const target = paragraphs.value.find((p) => p.key === composerKey.value)
    if (target) submitComposer(target)
    else composerKey.value = null
  }
  if (searchOpen.value && !el.closest('.work__search')) searchOpen.value = false
  if (noteEditSeq.value !== null && !el.closest('.notecard')) {
    const target = (meeting.doc?.notes ?? []).find((n) => n.seq === noteEditSeq.value)
    if (target) commitNoteEdit(target)
    else noteEditSeq.value = null
  }
}

/* ---------------------------------------------------------------- 批注 */

/** 批注正文的逐字编辑：双击进编辑，失焦或 Ctrl+Enter 提交，Esc 放弃 */
const noteEditSeq = ref<number | null>(null)
const noteEditText = ref('')

function startNoteEdit(note: MeetingNote): void {
  noteEditSeq.value = note.seq
  noteEditText.value = note.text
}

function commitNoteEdit(note: MeetingNote): void {
  if (noteEditSeq.value !== note.seq) return
  const text = noteEditText.value
  noteEditSeq.value = null
  if (text === note.text) return
  // 改空且没有图片：这条批注什么都不剩了，删掉而不是留一张空卡片
  if (!text.trim() && !note.images.length) {
    void meeting.removeNote(note.seq, { silent: true })
    return
  }
  meeting.updateNoteText(note.seq, text)
}

/** 录音中锚当前播放头（正在说的这句），历史态锚段首 */
function anchorOf(p: Paragraph): number {
  return meeting.isRecording ? meeting.elapsed : p.start
}

function openComposer(p: Paragraph): void {
  composerKey.value = p.key
  composerText.value = ''
}

function submitComposer(p: Paragraph): void {
  const text = composerText.value.trim()
  const key = composerKey.value
  composerKey.value = null
  composerText.value = ''
  if (!text || key !== p.key) return
  meeting.addTextNote(anchorOf(p), text)
}

function pickImages(p: Paragraph): void {
  imageTarget.value = anchorOf(p)
  imageInput.value?.click()
}

async function onImagePicked(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const files = [...(input.files ?? [])]
  input.value = ''
  if (!files.length) return
  await meeting.addImages(imageTarget.value, files)
  await loadImages()
}

async function onDrop(event: DragEvent, p: Paragraph): Promise<void> {
  dropKey.value = null
  const files = [...(event.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/'))
  if (!files.length) return
  await meeting.addImages(anchorOf(p), files)
  await loadImages()
}

async function pasteImage(p: Paragraph): Promise<void> {
  await meeting.addClipboardImage(anchorOf(p))
  await loadImages()
}

async function loadImages(): Promise<void> {
  const notes = meeting.doc?.notes ?? []
  for (const note of notes) {
    for (const image of note.images) {
      if (imageUrls.value[image.file]) continue
      const url = await meeting.noteImageUrl(image.file)
      if (url) imageUrls.value = { ...imageUrls.value, [image.file]: url }
    }
  }
}

watch(
  () => (meeting.doc?.notes ?? []).map((n) => n.images.map((i) => i.file).join(',')).join('|'),
  () => void loadImages(),
  { immediate: true },
)

async function removeNote(seq: number): Promise<void> {
  await meeting.removeNote(seq)
}

/* ---------------------------------------------------------------- 录音控制 */

async function togglePause(): Promise<void> {
  if (meeting.phase === 'paused') await meeting.resume()
  else meeting.pause()
}

async function stopRecording(): Promise<void> {
  await meeting.stop()
  await loadImages()
}

onBeforeUnmount(() => {
  pause()
})
</script>

<template>
  <div class="work">
    <header class="work__head">
      <button class="work__back" type="button" title="返回列表" @click="goBack">
        <Icon name="chevron-left" :size="14" />
        返回
      </button>
      <span class="work__name" :title="meeting.doc?.name">{{ meeting.doc?.name }}</span>
      <span class="work__status" :class="{ 'is-live': meeting.isRecording }">
        {{ meeting.statusText }}
      </span>
      <button
        v-if="!meeting.isRecording && meeting.phase === 'idle' && meeting.doc?.audio && paragraphs.length"
        class="btn work__export"
        type="button"
        title="用整段音频重跑一次分析（会弹窗确认）"
        @click="meeting.rediarize()"
      >
        <Icon name="user" :size="13" />
        重新区分
      </button>
      <button
        v-if="!meeting.isRecording && meeting.phase === 'idle'"
        class="btn work__export"
        type="button"
        :disabled="!paragraphs.length"
        @click="meeting.exportReport()"
      >
        <Icon name="download" :size="13" />
        导出报告
      </button>

      <!-- 搜索放在最右：它是这一栏里最不需要看、但最常用的入口 -->
      <div class="work__search" @pointerdown.stop>
        <Icon name="search" :size="13" />
        <input
          v-model="searchQuery"
          type="search"
          placeholder="搜索内容"
          spellcheck="false"
          @focus="searchOpen = true"
        />
        <div v-if="searchOpen && searchQuery.trim()" class="work__search-list">
          <button
            v-for="hit in searchHits"
            :key="hit.kind + hit.time"
            type="button"
            class="work__search-item"
            @click="jumpTo(hit)"
          >
            <span class="work__search-kind">{{ hit.kind }}</span>
            <span class="work__search-text">{{ hit.text }}</span>
          </button>
          <p v-if="!searchHits.length" class="work__search-empty">没有匹配的内容</p>
        </div>
      </div>
    </header>

    <div v-if="meeting.recovery" class="work__banner">
      <Icon name="alert" :size="13" />
      <span>
        上次录音中断了，已恢复 {{ meeting.recovery.chunks }} 段，约
        {{ Math.round(meeting.recovery.seconds / 60) }} 分钟。
      </span>
      <button type="button" @click="meeting.finishRecovery()">补识别并结束</button>
      <button type="button" class="is-quiet" @click="meeting.discardRecovery()">丢弃分段</button>
    </div>

    <div ref="bodyEl" class="work__body" @scroll.passive="onBodyScroll" @wheel.passive="onBodyWheel">
      <div v-if="!paragraphs.length" class="work__empty">
        <template v-if="meeting.isRecording">
          <Icon name="wave" :size="22" />
          <p>正在收音</p>
          <span>纪要文案将会在人声结束后生成。</span>
        </template>
        <template v-else>
          <Icon name="mic" :size="22" />
          <span>尚未录音。</span>
        </template>
      </div>

      <div
        v-for="p in paragraphs"
        :key="p.key"
        class="mrow"
        :data-key="p.key"
        :class="{ 'is-live': liveKeys.includes(p.key), 'is-hit': hitKey === p.key }",
      >
        <div class="mrow__text">
          <div class="mrow__head">
            <button class="mrow__time" type="button" :title="'跳到 ' + clock(p.start)" @click="seek(p.start)">
              {{ clock(p.start) }}
            </button>
            <div class="mrow__who">
              <!--
                区分结束前每条段落的 speaker 都是占位的 0，不能拿它拼成「讲话人 1」。
                区分结束时若一次都没得到标签，同样显示「未区分」。
              -->
              <span v-if="!meeting.speakersSettled" class="mrow__speaker is-pending">
                等待区分讲话人
              </span>
              <span v-else-if="!meeting.diarized" class="mrow__speaker is-pending" title="本次没有区分讲话人">
                未区分
              </span>
              <button
                v-else
                class="mrow__speaker"
                type="button"
                :class="{ 'is-open': speakerPanel?.key === p.key }"
                :title="'改名，或把这一段换成别的讲话人'"
                @click.stop="openSpeakerPanel(p)"
              >
                {{ meeting.speakerName(p.speaker) }}
              </button>

              <div
                v-if="speakerPanel?.key === p.key"
                class="speakerpanel"
                @click.stop
                @pointerdown.stop
              >
                <input
                  v-model="speakerPanel.text"
                  class="speakerpanel__input"
                  placeholder="改名字"
                  @keydown.enter.prevent="commitSpeakerPanel"
                  @keydown.esc.prevent="speakerPanel = null"
                />
                <template v-if="meeting.speakerIndexes.length > 1">
                  <span class="speakerpanel__label">这一段改成</span>
                  <div class="speakerpanel__list">
                    <button
                      v-for="sp in meeting.speakerIndexes"
                      :key="sp"
                      class="speakerpanel__item"
                      type="button"
                      :class="{ 'is-on': sp === p.speaker }"
                      @click="switchSpeaker(p, sp)"
                    >
                      <span class="speakerpanel__dot" />
                      <span class="speakerpanel__name">{{ meeting.speakerName(sp) }}</span>
                      <Icon v-if="sp === p.speaker" name="check" :size="12" class="speakerpanel__tick" />
                    </button>
                  </div>
                </template>
              </div>
            </div>
            <span v-if="p.edited" class="mrow__edited">已改</span>

            <span class="mrow__tools">
              <button type="button" title="加批注" @click="openComposer(p)">
                <Icon name="quote" :size="13" />
              </button>
              <button type="button" title="加图片" @click="pickImages(p)">
                <Icon name="image" :size="13" />
              </button>
            </span>
          </div>

          <textarea
            v-if="editingKey === p.key"
            v-model="editText"
            class="mrow__editor"
            rows="3"
            @keydown.esc.prevent="cancelEdit"
            @keydown.ctrl.enter.prevent="commitEdit(p)"
            @blur="commitEdit(p)"
          />
          <p
            v-else
            class="mrow__body"
            :class="{ 'is-locked': !meeting.canEdit }"
            :title="meeting.canEdit ? '双击改字' : '录音结束前不可编辑'"
            @dblclick="startEdit(p)"
          >
            {{ p.text }}
          </p>
        </div>

        <div
          class="mrow__notes"
          :class="{ 'is-drop': dropKey === p.key }"
          @dragenter.prevent.stop="dropKey = p.key"
          @dragover.prevent.stop="dropKey = p.key"
          @dragleave="dropKey = null"
          @drop.prevent.stop="onDrop($event, p)"
        >
          <article v-for="note in notesOf(p.key)" :key="note.seq" class="notecard">
            <div class="notecard__head">
              <span class="notecard__time">{{ clock(note.at) }}</span>
              <span class="notecard__acts">
                <button
                  v-if="note.text"
                  class="notecard__icon"
                  type="button"
                  title="修改这条批注"
                  @click.stop="startNoteEdit(note)"
                >
                  <Icon name="pencil" :size="12" />
                </button>
                <button
                  class="notecard__icon is-danger"
                  type="button"
                  title="删除这条批注"
                  @click="removeNote(note.seq)"
                >
                  <Icon name="trash" :size="12" />
                </button>
              </span>
            </div>
            <div class="notecard__scroll">
              <p
                v-if="note.text && noteEditSeq !== note.seq"
                class="notecard__text"
                title="双击修改"
                @dblclick.stop="startNoteEdit(note)"
              >
                {{ note.text }}
              </p>
              <textarea
                v-if="noteEditSeq === note.seq"
                v-model="noteEditText"
                class="notecard__editor"
                rows="2"
                @click.stop
                @keydown.esc.prevent="noteEditSeq = null"
                @keydown.ctrl.enter.prevent="commitNoteEdit(note)"
                @blur="commitNoteEdit(note)"
              />
              <!--
                按钮与失焦两套保存都留着：多数人习惯点别处就走，但也有人要一个
                明确的动作。按钮上挂 mousedown.prevent 是为了挡住 blur ——
                不挡的话点「取消」会先触发一次失焦保存，取消等于没取消。
              -->
              <div v-if="noteEditSeq === note.seq" class="notecard__edit-actions">
                <button type="button" class="is-primary" @mousedown.prevent @click="commitNoteEdit(note)">
                  保存
                </button>
                <button type="button" @mousedown.prevent @click="noteEditSeq = null">取消</button>
              </div>
              <div v-if="note.images.length" class="notecard__images">
                <img
                  v-for="img in note.images"
                  :key="img.file"
                  :src="imageUrls[img.file]"
                  :alt="'批注图片'"
                  :title="'点开查看大图'"
                  loading="lazy"
                  @click.stop="openViewer(imageUrls[img.file])"
                />
              </div>
            </div>
          </article>

          <div v-if="composerKey === p.key" class="composer">
            <textarea
              v-model="composerText"
              class="composer__text"
              rows="2"
              placeholder="记一句"
              @keydown.ctrl.enter.prevent="submitComposer(p)"
              @keydown.esc.prevent="composerKey = null"
            />
            <div class="composer__actions">
              <button type="button" @click="pickImages(p)">
                <Icon name="image" :size="12" />
                图片
              </button>
              <button type="button" @click="pasteImage(p)">读剪贴板</button>
              <span class="composer__gap" />
              <button type="button" class="is-quiet" @click="composerKey = null">取消</button>
              <button type="button" class="is-primary" @click="submitComposer(p)">添加</button>
            </div>
          </div>

        </div>
      </div>
    </div>

    <!--
      用户往上翻看历史时，新内容还在往下长。这个按钮让他一键回到最新，
      从底栏上方飞入，录音结束就不再出现。
    -->
    <Transition name="jump">
      <button
        v-if="showJump"
        class="work__jump"
        type="button"
        title="回到最新"
        aria-label="回到最新"
        @click="scrollToTail(true)"
      >
        <Icon name="chevron-down" :size="16" />
      </button>
    </Transition>

    <Transition name="activity">
      <div v-if="activityText" class="work__activity" role="status" aria-live="polite">
        <span class="work__activity-dot" aria-hidden="true" />
        <span class="work__activity-text">{{ activityText }}</span>
      </div>
    </Transition>

    <footer class="work__foot">
      <!--
        采集指示：一条从中间向两侧伸展的白线，长度跟着输入电平走。
        它不占任何布局空间，但能一眼看出「软件现在到底有没有在收到声音」。
      -->
      <span
        v-if="meeting.isRecording"
        class="work__meter"
        :style="{ width: meterWidth }"
        aria-hidden="true"
      />
      <template v-if="meeting.isRecording || meeting.phase === 'finishing'">
        <!-- 录音中也能换音源：会议里临时切到系统声音（放一段录音）是常事 -->
        <span v-if="meeting.phase !== 'finishing'" class="work__srcs">
          <button
            v-for="item in [
              { key: 'mic', icon: 'mic', label: '麦克风' },
              { key: 'system', icon: 'monitor', label: '系统声音' },
              { key: 'mix', icon: 'layers', label: '麦克风与系统声音' },
            ]"
            :key="item.key"
            class="work__src"
            :class="{ 'is-on': meeting.recordingSource === item.key }"
            type="button"
            :title="'切到' + item.label"
            @click="meeting.switchSource(item.key as 'mic' | 'system' | 'mix')"
          >
            <Icon :name="item.icon" :size="13" />
          </button>
        </span>
        <span class="rec">
          <span class="rec__dot" :class="{ 'is-paused': meeting.phase === 'paused' }" />
          {{ clock(meeting.elapsed) }}
        </span>
        <span class="work__foot-note">
          {{ meeting.statusText }}
          <template v-if="meeting.diarizePercent !== null">　{{ meeting.diarizePercent }}%</template>
          <template v-else-if="meeting.pending">　识别中 {{ meeting.pending }} 段</template>
          <template v-else-if="meeting.chunkCount && meeting.phase !== 'finishing'">
            　已落 {{ meeting.chunkCount }} 段
          </template>
        </span>
        <AiFixBadge :fix="meeting.doc?.aiFix" />
        <span class="work__foot-gap" />
        <template v-if="meeting.diarizePercent !== null">
          <button class="btn" type="button" @click="meeting.abortDiarize()">
            <Icon name="x" :size="12" />
            中止区分
          </button>
        </template>
        <template v-else>
          <button
            class="btn"
            type="button"
            :disabled="meeting.phase === 'finishing'"
            @click="togglePause"
          >
            <Icon :name="meeting.phase === 'paused' ? 'play' : 'pause'" :size="13" />
            {{ meeting.phase === 'paused' ? '继续' : '暂停' }}
          </button>
          <button class="btn btn--primary" type="button" :disabled="meeting.phase === 'finishing'" @click="stopRecording">
            <Icon name="stop" :size="12" />
            终止
          </button>
        </template>
      </template>

      <template v-else>
        <button class="work__play" type="button" :disabled="!meeting.audioUrl" :title="playing ? '暂停' : '播放'" @click="togglePlay">
          <Icon :name="playing ? 'pause' : 'play'" :size="14" />
        </button>
        <span class="work__clock">{{ clock(current) }} / {{ clock(total || meeting.duration) }}</span>
        <input
          class="work__scrub"
          type="range"
          min="0"
          :max="Math.max(1, Math.round(total || meeting.duration))"
          step="1"
          :value="Math.round(current)"
          :disabled="!meeting.audioUrl"
          @input="onScrub"
        />
        <span v-if="meeting.audioError" class="work__foot-error" :title="meeting.audioError">
          音频不可用
        </span>
        <span v-else-if="!meeting.audioUrl" class="work__foot-note">没有整段音频</span>
        <AiFixBadge :fix="meeting.doc?.aiFix" />
      </template>
    </footer>

    <audio
      ref="audioEl"
      :src="meeting.audioUrl || undefined"
      preload="metadata"
      @timeupdate="onTime"
      @loadedmetadata="onMeta"
      @play="playing = true"
      @pause="playing = false"
      @ended="playing = false"
    />

    <input
      ref="imageInput"
      class="work__file"
      type="file"
      accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
      multiple
      @change="onImagePicked"
    />

    <ImageViewer v-if="viewerSrc" :src="viewerSrc" @close="closeViewer" />
  </div>
</template>

<style scoped>
.work {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--color-bg-base);
}

.work__search {
  position: relative;
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 26px;
  width: 200px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  background: var(--color-bg-inset);
  color: var(--color-text-tertiary);
}

.work__search input {
  flex: 1;
  min-width: 0;
  background: transparent;
  border: none;
  color: var(--color-text-primary);
  font-size: 11px;
  outline: none;
}

.work__search:focus-within {
  box-shadow: inset 0 0 0 1px var(--color-accent-border);
}

.work__search-list {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  z-index: 4;
  width: 320px;
  max-height: 300px;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding: var(--space-1);
  display: flex;
  flex-direction: column;
  gap: 1px;
  border-radius: var(--radius-md);
  background: var(--color-bg-raised);
  box-shadow: var(--shadow-md), inset 0 0 0 1px var(--color-border);
}

.work__search-item {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  padding: 5px var(--space-2);
  border-radius: var(--radius-sm);
  text-align: left;
}

.work__search-item:hover {
  background: var(--color-bg-hover);
}

.work__search-kind {
  flex: none;
  font-size: 10px;
  color: var(--color-text-tertiary);
}

.work__search-text {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  color: var(--color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.work__search-empty {
  margin: 0;
  padding: var(--space-2);
  font-size: 11px;
  color: var(--color-text-tertiary);
}

/* 跳转后的短暂高亮，帮眼睛落到正确的位置 */
.mrow.is-hit {
  background: var(--color-accent-subtle);
  border-radius: var(--radius-md);
}

/* 新段落入场：模糊到清晰、略向上浮一点，与官网首页大标题的入场是同一个意思 */
@keyframes rowIn {
  from {
    opacity: 0;
    filter: blur(7px);
    transform: translateY(7px);
  }
  to {
    opacity: 1;
    filter: blur(0);
    transform: none;
  }
}

/*
 * 用 backwards 而不是 both：both 会把 to 帧的 filter 一直保留在元素上，
 * 而带 filter 的元素会形成层叠上下文 —— 后面的段落于是压在讲话人浮层之上，
 * 浮层既看不见也点不到。backwards 只在动画播放期间生效，结束后元素回到
 * 自身样式（没有 filter），层叠上下文随之消失。
 */
.mrow.is-live {
  animation: rowIn 520ms var(--ease-out) backwards;
}

/* 往上翻看历史时出现的「回到最新」 */
.work__jump {
  position: absolute;
  left: 50%;
  bottom: calc(44px + var(--space-4));
  transform: translateX(-50%);
  width: 34px;
  height: 34px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--color-bg-raised);
  color: var(--color-text-secondary);
  box-shadow: var(--shadow-md), inset 0 0 0 1px var(--color-border);
  z-index: 2;
}

.work__jump:hover {
  color: var(--color-text-primary);
  background: var(--color-bg-hover);
}

.jump-enter-active,
.jump-leave-active {
  transition: opacity 180ms var(--ease-out), transform 220ms var(--ease-out);
}

.jump-enter-from,
.jump-leave-to {
  opacity: 0;
  transform: translateX(-50%) translateY(18px);
}

/* ---- 底栏上方靠左的一行活动提示：程序现在正在干什么 ---- */
.work__activity {
  position: absolute;
  left: var(--space-6);
  bottom: 52px;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 10px;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--color-bg-surface) 86%, transparent);
  box-shadow: var(--shadow-sm, 0 1px 3px rgb(0 0 0 / 14%));
  backdrop-filter: blur(6px);
  pointer-events: none;
}

.work__activity-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--color-text-tertiary);
  animation: activityPulse 1.5s ease-in-out infinite;
}

/* 文字上一道从左扫到右的光 */
.work__activity-text {
  font-size: 11px;
  line-height: 1;
  color: var(--color-text-secondary);
  background: linear-gradient(
    90deg,
    var(--color-text-secondary) 0%,
    var(--color-text-secondary) 36%,
    var(--color-text-primary) 50%,
    var(--color-text-secondary) 64%,
    var(--color-text-secondary) 100%
  );
  background-size: 220% 100%;
  background-clip: text;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: activitySweep 2.2s linear infinite;
}

@keyframes activitySweep {
  from {
    background-position: 100% 0;
  }
  to {
    background-position: 0% 0;
  }
}

@keyframes activityPulse {
  0%,
  100% {
    opacity: 0.3;
    transform: scale(0.8);
  }
  50% {
    opacity: 1;
    transform: scale(1);
  }
}

/* 出现与消失都是模糊过渡 */
.activity-enter-active,
.activity-leave-active {
  transition:
    opacity 260ms var(--ease-out),
    filter 260ms var(--ease-out),
    transform 260ms var(--ease-out);
}

.activity-enter-from,
.activity-leave-to {
  opacity: 0;
  filter: blur(6px);
  transform: translateY(4px);
}

.work__head {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  height: 42px;
  padding: 0 var(--space-6);
  border-bottom: 1px solid var(--color-border);
}

.work__back {
  display: flex;
  align-items: center;
  gap: 2px;
  height: 26px;
  padding: 0 var(--space-2) 0 var(--space-1);
  border-radius: var(--radius-md);
  color: var(--color-text-secondary);
  font-size: 11px;
}

.work__back:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

.work__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-sm);
  font-weight: var(--weight-medium);
  color: var(--color-text-primary);
}

.work__status {
  font-size: var(--font-size-xs);
  color: var(--color-text-hint);
}

.work__status.is-live {
  color: var(--color-warning-text);
}

.work__export {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 26px;
  padding: 0 var(--space-3);
}

.work__banner {
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: 8px var(--space-6);
  background: var(--color-warning-subtle);
  color: var(--color-warning-text);
  font-size: 11px;
  border-bottom: 1px solid var(--color-border);
}

.work__banner button {
  height: 22px;
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
  border: 1px solid var(--color-border);
  color: var(--color-text-primary);
  font-size: 11px;
}

.work__banner button.is-quiet {
  color: var(--color-text-secondary);
}

.work__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding: var(--space-5) var(--space-6) var(--space-8);
}

.work__empty {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  color: var(--color-text-hint);
  text-align: center;
}

.work__empty p {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary);
}

.work__empty span {
  max-width: 420px;
  font-size: var(--font-size-xs);
  line-height: 1.7;
}

/* 讲话人的下拉浮层：上面改名，下面竖直列出可切换的讲话人 */
.mrow__who {
  position: relative;
  flex: none;
}

.mrow__speaker.is-open {
  color: var(--color-text-primary);
}

.speakerpanel {
  position: absolute;
  left: 0;
  top: calc(100% + 6px);
  z-index: 3;
  width: 200px;
  padding: var(--space-2);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  border-radius: var(--radius-md);
  background: var(--color-bg-raised);
  box-shadow: 0 8px 24px rgb(0 0 0 / 38%), inset 0 0 0 1px var(--color-border);
}

.speakerpanel__input {
  height: 26px;
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
  border: 1px solid var(--color-border);
  background: var(--color-bg-inset);
  color: var(--color-text-primary);
  font-size: 11px;
  outline: none;
}

.speakerpanel__input:focus {
  border-color: var(--color-accent-border);
}

.speakerpanel__label {
  font-size: 10px;
  color: var(--color-text-tertiary);
}

/* 竖直列表、每项一行：横排那版一多就撑爆浮层，也看不出哪个是当前 */
.speakerpanel__list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 208px;
  overflow-y: auto;
  scrollbar-gutter: stable;
  padding-right: 2px;
}

.speakerpanel__item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  height: 26px;
  padding: 0 var(--space-2);
  border-radius: var(--radius-sm);
  color: var(--color-text-secondary);
  font-size: 11px;
  text-align: left;
}

.speakerpanel__item:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

.speakerpanel__item.is-on {
  color: var(--color-text-primary);
  font-weight: var(--weight-medium);
}

.speakerpanel__dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  border: 1px solid var(--color-border-strong);
}

.speakerpanel__item.is-on .speakerpanel__dot {
  background: var(--color-text-primary);
  border-color: var(--color-text-primary);
}

.speakerpanel__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.speakerpanel__tick {
  flex: none;
  color: var(--color-text-tertiary);
}

.mrow {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 250px;
  gap: var(--space-5);
  padding: var(--space-4) 0;
  border-bottom: 1px solid var(--color-border);
}

.mrow:last-child {
  border-bottom: none;
}

.mrow__text {
  min-width: 0;
}

.mrow__head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: 4px;
}

.mrow__time {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-hint);
  padding: 0 2px;
  border-radius: var(--radius-sm);
}

.mrow__time:hover {
  color: var(--color-accent-text);
  background: var(--color-bg-hover);
}

.mrow__speaker {
  font-size: 11px;
  font-weight: var(--weight-medium);
  color: var(--color-text-secondary);
  padding: 0 2px;
  border-radius: var(--radius-sm);
}

.mrow__speaker:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

/* 还没做区分的占位：不可点、不抢眼，但要让用户知道「这里之后会有人名」 */
.mrow__speaker.is-pending {
  color: var(--color-text-tertiary);
  font-weight: var(--weight-regular);
  font-style: normal;
  cursor: default;
}

.mrow__speaker.is-pending:hover {
  background: transparent;
  color: var(--color-text-tertiary);
}

.mrow__speaker-edit {
  width: 90px;
  font-size: 11px;
  background: var(--color-bg-raised);
  border: 1px solid var(--color-accent-border);
  border-radius: var(--radius-sm);
  padding: 1px 4px;
  outline: none;
  color: var(--color-text-primary);
}

.mrow__edited {
  font-size: 10px;
  color: var(--color-text-tertiary);
  padding: 0 4px;
  border-radius: var(--radius-sm);
  background: var(--color-bg-inset);
}

.mrow__tools {
  margin-left: auto;
  display: flex;
  gap: 2px;
  /*
   * 常显，不做悬停露出：悬停才出现的按钮，第一次用的人根本不知道它在那儿
   * （方案 6.3 的同一条理由）。默认用三级文字色，hover 才提亮。
   */
  opacity: 0.55;
  transition: opacity var(--dur-fast) var(--ease-out);
}

.mrow:hover .mrow__tools,
.mrow__tools:focus-within {
  opacity: 1;
}

.mrow__tools button {
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: var(--radius-sm);
  color: var(--color-text-tertiary);
}

.mrow__tools button:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

.mrow__body {
  margin: 0;
  /* 一行太长眼睛会串行，限到一个适合阅读的宽度 */
  max-width: 760px;
  font-size: var(--font-size-sm);
  line-height: 1.8;
  color: var(--color-text-primary);
  white-space: pre-wrap;
  word-break: break-word;
}

.mrow__body.is-locked {
  color: var(--color-text-secondary);
}

.mrow__editor {
  width: 100%;
  padding: var(--space-2);
  font-size: var(--font-size-sm);
  line-height: 1.8;
  color: var(--color-text-primary);
  background: var(--color-bg-raised);
  border: 1px solid var(--color-accent-border);
  border-radius: var(--radius-md);
  resize: vertical;
  outline: none;
}

.mrow__notes {
  border-left: 1px solid var(--color-border);
  padding-left: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-height: 72px;
  transition: background var(--dur-fast) var(--ease-out);
}

.mrow__notes.is-drop {
  background: var(--color-accent-subtle);
  border-radius: var(--radius-md);
}

/*
 * 批注卡片。
 *
 * 限高 + 内部滚动：一张长截图能把卡片撑到几百像素高，同一条段落里的正文
 * 被挤到看不见。超过这个高度就在卡片里滚，不再往下长。
 */
.notecard {
  display: flex;
  flex-direction: column;
  max-height: 260px;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background: var(--color-bg-surface);
  border: 1px solid var(--color-border);
  box-shadow: var(--shadow-sm);
}

.notecard__head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-bottom: 2px;
}

.notecard__time {
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-tertiary);
}

/* 时间在左，操作在右。两个按钮常显而不是悬停才露出：批注没有选中态，
   藏起来用户就不知道这条能改 */
.notecard__acts {
  display: flex;
  align-items: center;
  gap: 2px;
}

.notecard__icon {
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border-radius: var(--radius-sm);
  color: var(--color-text-tertiary);
  opacity: 0.7;
  transition: opacity var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out);
}

.notecard:hover .notecard__icon {
  opacity: 1;
}

.notecard__icon:hover {
  color: var(--color-text-primary);
  background: var(--color-bg-hover);
}

.notecard__icon.is-danger:hover {
  color: var(--color-danger-text);
}

/* 内容区自己滚，卡片高度封顶 */
.notecard__scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-gutter: stable;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.notecard__text {
  margin: 0;
  font-size: 11px;
  line-height: 1.7;
  color: var(--color-text-primary);
  white-space: pre-wrap;
  word-break: break-word;
  cursor: text;
}

/* 批注正文的编辑态：与正文同字号同底色，只补一圈强调边，不做成输入框的样子 */
.notecard__editor {
  width: 100%;
  min-height: 44px;
  padding: 4px 6px;
  font-size: 11px;
  line-height: 1.7;
  font-family: inherit;
  color: var(--color-text-primary);
  background: var(--color-bg-raised);
  border: 1px solid var(--color-accent-border);
  border-radius: var(--radius-sm);
  resize: vertical;
  outline: none;
}

/* 编辑态的操作行：与「记一句」那条输入框同一套按钮尺寸 */
.notecard__edit-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.notecard__edit-actions button {
  height: 20px;
  padding: 0 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
  font-size: 10px;
}

.notecard__edit-actions button:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

.notecard__edit-actions button.is-primary {
  border-color: var(--color-accent-border);
  color: var(--color-accent-text);
}

.notecard__images {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.notecard__images img {
  width: 100%;
  height: auto;
  border-radius: var(--radius-sm);
  display: block;
  cursor: zoom-in;
}

.composer {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-2);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-accent-border);
  background: var(--color-bg-raised);
}

.composer__text {
  width: 100%;
  font-size: 11px;
  line-height: 1.6;
  background: transparent;
  color: var(--color-text-primary);
  resize: vertical;
  outline: none;
}

.composer__actions {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
}

.composer__actions button {
  height: 20px;
  padding: 0 6px;
  border-radius: var(--radius-sm);
  color: var(--color-text-secondary);
  display: flex;
  align-items: center;
  gap: 2px;
}

.composer__actions button:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

.composer__actions button.is-primary {
  color: var(--color-accent-text);
}

.composer__actions button.is-quiet {
  color: var(--color-text-tertiary);
}

.composer__gap {
  flex: 1;
}

.work__foot {
  position: relative;
  flex: none;
  display: flex;
  align-items: center;
  gap: var(--space-3);
  height: 44px;
  padding: 0 var(--space-6);
  border-top: 1px solid var(--color-border);
  background: var(--color-bg-surface);
}

/*
 * 采集指示：压在底栏上边缘的一条细线，以中央为锚点向两侧伸展。
 * 不参与布局（absolute），所以无论底栏是录音态还是播放态都占同一个位置。
 */
.work__meter {
  position: absolute;
  left: 50%;
  top: 0;
  height: 1px;
  transform: translateX(-50%);
  background: var(--color-text-primary);
  opacity: 0.6;
  border-radius: 1px;
  pointer-events: none;
  will-change: width;
}

.rec {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-primary);
}

/* 录音中的音源切换：三个纯图标小按钮，选中态与设置区那组同一条规矩 */
.work__srcs {
  display: flex;
  align-items: center;
  gap: 2px;
  padding-right: var(--space-2);
  margin-right: var(--space-1);
  border-right: 1px solid var(--color-border);
}

.work__src {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: var(--radius-sm);
  color: var(--color-text-tertiary);
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}

.work__src:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}

.work__src.is-on {
  background: var(--color-bg-raised);
  color: var(--color-accent-text);
  box-shadow: inset 0 0 0 1px var(--color-accent-border);
}

.rec__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--color-danger);
  animation: recpulse 1.6s ease-in-out infinite;
}

.rec__dot.is-paused {
  background: var(--color-text-tertiary);
  animation: none;
}

@keyframes recpulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

.work__foot-note {
  font-size: 11px;
  color: var(--color-text-hint);
}

.work__foot-gap {
  flex: 1;
}

.work__play {
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--color-bg-raised);
  box-shadow: inset 0 0 0 1px var(--color-border);
  color: var(--color-text-primary);
}

.work__play:hover {
  background: var(--color-bg-hover);
}

.work__play:disabled {
  opacity: 0.45;
}

.work__clock {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--color-text-secondary);
  min-width: 86px;
}

.work__scrub {
  flex: 1;
  height: 3px;
  accent-color: var(--color-accent);
}

.work__foot-error {
  font-size: 11px;
  color: var(--color-warning-text);
}

.work__file {
  display: none;
}

.work audio {
  display: none;
}
</style>
