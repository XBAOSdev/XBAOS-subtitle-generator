/**
 * 实时纪要的状态。
 *
 * 与字幕那条链路（`stores/project.ts`）刻意分开：
 *
 *   - 项目形态不同：一个目录一个项目，音频归属目录、自包含，不是「引用外部路径」
 *   - 数据不同：有批注、有讲话人时间段、段落是派生视图
 *   - 风险不同：这条链路是新增的，不能因为它的 bug 把字幕工作台带下水
 *
 * 于是重叠的只有「调用引擎识别」这一件事，其余各走各的。两边共用的纯函数
 * （标点、段落派生、Word 报告）放在 `utils/` 下，可以单独回归。
 */

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { MeetingAiFixMeta, MeetingDoc, MeetingNote, MeetingSummary } from '@/types/meeting'
import {
  DEFAULT_MAX_CHARS,
  deriveParagraphs,
  type Paragraph,
} from '@/utils/paragraphs'
import { punctuateCues } from '@/utils/punct'
import { splitByClause } from '@/utils/paragraphs'
import { isLikelyHallucination } from '@/utils/hallucination'
import { MEETING_VAD_OPTIONS } from '@/data/vadPresets'

import {
  assignSpeakers,
  blendCentroid,
  buildTurnsFromSegments,
  matchSpeaker,
  normalizeVector,
  DIARIZE_MIN_SILENCE,
  DIARIZE_THRESHOLD,
  migrateSpeakerMapping,
  normalizeSpeakerIndexes,
  pruneSpeakerClusters,
  smoothSpeakerTurns,
  type SpeakerClusterLike,
} from '@/utils/speaker'
import { encodeWav } from '@/utils/wav'
import { joinPath, nameOf } from '@/utils/path'
import { confirmDestructive } from '@/utils/confirm'
import { buildMeetingReport } from '@/utils/docx/report'
import { sniffImage } from '@/utils/image'
import type { DocxMedia } from '@/utils/docx/docx'
import { useUiStore } from '@/stores/ui'
import { useSettingsStore } from '@/stores/settings'
import {
  addMeetingFixFailure,
  addMeetingFixUsage,
  buildMeetingFixRequest,
  emptyMeetingFixTotals,
  markMeetingFixFailed,
  meetingFixChars,
  parseMeetingFixReply,
  MEETING_FIX_BATCH_CHARS,
  MEETING_FIX_IDLE_MS,
  MEETING_FIX_MAX_BATCH_CHARS,
  MEETING_FIX_MAX_FAILURES,
  MEETING_FIX_MIN_CHARS,
} from '@/utils/meetingFix'

/* ------------------------------------------------------------------ 常量 */

/** 采集统一到 16k 单声道：一小时约 115MB，且引擎本来就要 16k */
/**
 * 在线讲话人：一个簇就是一个人。
 *
 * 离线聚类要等整场录完，几分钟内界面只能显示「待区分」。这里在每段落盘后立刻
 * 算一条声纹向量，与已有簇比对：够像就归入并微调质心，不够像就新建一簇。
 * 段落生成时就带着编号，播放、批注、导出全程都有标签。
 */
/** 音源的中文名，通知里用 */const SOURCE_LABEL: Record<'mic' | 'system' | 'mix', string> = {
  mic: '麦克风',
  system: '系统声音',
  mix: '麦克风与系统声音',
}

const TARGET_RATE = 16000/** VAD 帧长（30ms） */
const FRAME = 480
/** 连续静音超过这个长度就切段 */
const SILENCE_CUT_SEC = 0.55
/** 连续这么久没有声音就提醒一次（秒） */
const SILENT_WARN_SEC = 25
/** 强制切段的硬上限：连说不停也要落盘，否则崩溃时丢得太多 */
const MAX_CHUNK_SEC = 90
/** 太短的段不送识别（咳嗽、关门声） */
const MIN_CHUNK_SEC = 1.2
/** 切段时保留的尾部余量，避免把最后一个字切掉 */
const TAIL_PAD_SEC = 0.12

type Phase = 'idle' | 'recording' | 'paused' | 'finishing'

function pad4(n: number): string {
  return String(n).padStart(4, '0')
}

export const useMeetingStore = defineStore('meeting', () => {
  const ui = useUiStore()
  const settings = useSettingsStore()

  /* ---------------------------------------------------------------- 列表 */

  const rows = ref<MeetingSummary[]>([])
  const root = ref('')
  const defaultRoot = ref('')
  /** 结束后是否区分讲话人。纪要自己一份，与字幕页那个开关解耦，默认开 */
  const diarizeOn = ref(true)
  /** 识别语言：zh / en / auto。默认中文，理由见 meeting.js 的 getLanguage */
  const language = ref<'zh' | 'en' | 'auto'>('zh')
  /** 预计讲话人数，0 表示让聚类自己判 */
  const speakerHint = ref(0)
  const stats = ref<{ bytes: number; files: number; rows: number } | null>(null)
  const loading = ref(false)
  const listQuery = ref('')

  const filteredRows = computed(() => {
    const q = listQuery.value.trim().toLowerCase()
    if (!q) return rows.value
    return rows.value.filter((row) => row.name.toLowerCase().includes(q))
  })

  /**
   * 列表选中。
   *
   * 与字幕工作台的字幕条选中是同一套：单击替换、Ctrl 切换、Shift 连选，
   * 锚点记在第一次单击的那一行上。两边操作手感一致，用户不用重新学。
   */
  const selectedIds = ref<string[]>([])
  const anchorId = ref<string | null>(null)
  const hasSelection = computed(() => selectedIds.value.length > 0)
  const selectedRows = computed(() => rows.value.filter((row) => selectedIds.value.includes(row.id)))

  function selectRow(id: string, mode: 'replace' | 'toggle' | 'range' = 'replace'): void {
    if (mode === 'toggle') {
      selectedIds.value = selectedIds.value.includes(id)
        ? selectedIds.value.filter((x) => x !== id)
        : [...selectedIds.value, id]
      anchorId.value = id
      return
    }
    if (mode === 'range') {
      const all = filteredRows.value.map((row) => row.id)
      const from = all.indexOf(anchorId.value ?? id)
      const to = all.indexOf(id)
      if (from < 0 || to < 0) {
        selectedIds.value = [id]
        anchorId.value = id
        return
      }
      const [lo, hi] = from <= to ? [from, to] : [to, from]
      selectedIds.value = all.slice(lo, hi + 1)
      return
    }
    selectedIds.value = [id]
    anchorId.value = id
  }

  function clearSelection(): void {
    selectedIds.value = []
    anchorId.value = null
  }

  /** 批量删除。一次确认，逐条删，删不掉的留一条汇总提示 */
  async function removeSelected(): Promise<void> {
    const api = bridge()
    const ids = [...selectedIds.value]
    if (!api || !ids.length) return
    const ok = await confirmDestructive({
      title: `删除 ${ids.length} 场纪要？`,
      message: '这些目录会被移入系统回收站。',
      detail: '录音、批注图片与正文一起移走，可在回收站还原。',
      confirmLabel: '删除',
    })
    if (!ok) return
    let failed = 0
    for (const id of ids) {
      try {
        await api.remove(id)
      } catch {
        failed += 1
      }
    }
    clearSelection()
    await refresh()
    if (failed > 0) ui.notify('warning', `${failed} 场没有删掉`, '它们可能正被其他程序占用')
    else ui.notify('success', `已删除 ${ids.length} 场纪要`)
  }

  /* ---------------------------------------------------------------- 当前项目 */

  const activeId = ref<string | null>(null)
  const dir = ref('')
  const doc = ref<MeetingDoc | null>(null)
  /** 录音中断留下的分段，需要用户决定是否补识别 */
  const recovery = ref<{ chunks: number; seconds: number } | null>(null)

  const paragraphs = computed<Paragraph[]>(() => {
    const d = doc.value
    if (!d) return []
    return deriveParagraphs(d.segments ?? [], d.speakerTurns ?? [], d.paragraph?.maxChars ?? DEFAULT_MAX_CHARS)
  })

  const canEdit = computed(() => {
    const d = doc.value
    if (!d) return false
    // 录音进行中的段落还没定稿，锁住编辑（方案 5.2 第一层）
    return phase.value === 'idle' && d.state === 'closed'
  })

  /**
   * 讲话人标签是否已经可信到可以直接显示。
   *
   * 随录随标之后，录音中一旦有段落拿到编号就可以显示；没有编号时只有
   * 收尾完成才算。
   */
  const speakersSettled = computed(() => {
    const d = doc.value
    if (!d) return false
    if (d.segments.some((s) => typeof s.speaker === 'number')) return diarizeOn.value
    return phase.value === 'idle' && d.state === 'closed'
  })

  /**
   * 这场纪要是否真的做过讲话人区分。
   *
   * 区分为假、或引擎一次都没给出标签时，段落上的编号全是占位的 0。
   * 界面据此显示「未区分」，而不是报一个假的「1 位讲话人」。
   */
  const diarized = computed(() => {
    const d = doc.value
    if (!d) return false
    if (typeof d.diarized === 'boolean') return d.diarized
    // 旧工程没有这个字段：句子或时间段里能看出不止一个人，就说明当时做过区分
    const fromTurns = new Set((d.speakerTurns ?? []).map((turn) => Number(turn.speaker) || 0))
    const fromSegments = new Set((d.segments ?? []).map((seg) => Number(seg.speaker) || 0))
    return fromTurns.size > 1 || fromSegments.size > 1
  })

  function speakerName(index: number): string {
    const map = doc.value?.speakers?.mapping ?? {}
    const named = map[String(index)]
    return named && named.trim() ? named.trim() : `讲话人 ${index + 1}`
  }

  /** 这场会里已经出现过的讲话人编号，升序 */
  const speakerIndexes = computed<number[]>(() => {
    const set = new Set<number>()
    for (const seg of doc.value?.segments ?? []) set.add(Number(seg.speaker) || 0)
    for (const turn of doc.value?.speakerTurns ?? []) set.add(Number(turn.speaker) || 0)
    return [...set].sort((a, b) => a - b)
  })

  /**
   * 把一整段换成另一个讲话人。
   *
   * 段落是若干条 segment 合并出来的，只改「当前这一条」的话，下一次按讲话人
   * 重新分组时它又会被拆出去 —— 所以按段落覆盖的 segmentIds 整批改。
   * turns 同步重算：列表页的人数与播放高亮都读它。
   */
  function setParagraphSpeaker(key: string, speaker: number): void {
    const d = doc.value
    if (!d) return
    const paragraph = paragraphs.value.find((item) => item.key === key)
    if (!paragraph) return
    const ids = new Set(paragraph.segmentIds)
    d.segments = d.segments.map((seg) => (ids.has(seg.id) ? { ...seg, speaker } : seg))
    d.speakerTurns = buildTurnsFromSegments(d.segments)
    void persist()
  }

  function renameSpeaker(index: number, name: string): void {
    const d = doc.value
    if (!d) return
    const next = name.trim()
    if (!d.speakers) d.speakers = { mapping: {} }
    if (next) d.speakers.mapping[String(index)] = next
    else delete d.speakers.mapping[String(index)]
    void persist()
  }

  /* ---------------------------------------------------------------- 录音状态 */

  const phase = ref<Phase>('idle')
  const elapsed = ref(0)
  const chunkCount = ref(0)
  const pending = ref(0)
  const recordingSource = ref<'mic' | 'system' | 'mix'>('mix')
  const level = ref(0)
  /** 收尾里的分步文案。区分讲话人可能要几十秒，界面得说清在干什么 */
  const finalizeStep = ref('')
  /** 讲话人区分的进度（0–100），null 表示没在跑 */
  const diarizePercent = ref<number | null>(null)
  /** 当前用的采集路径：worklet 优先，失败才退回 script。诊断用 */
  const captureMode = ref<'worklet' | 'script' | ''>('')

  const isRecording = computed(() => phase.value === 'recording' || phase.value === 'paused')
  const statusText = computed(() => {
    if (phase.value === 'finishing') return finalizeStep.value || '正在收尾'
    if (phase.value === 'paused') return '已暂停'
    if (phase.value === 'recording') return '录音中'
    return doc.value?.state === 'closed' ? '已结束' : '未开始'
  })

  /* ---------------------------------------------------------------- 音频播放 */

  const audioUrl = ref('')
  const audioError = ref('')
  const duration = ref(0)

  /** 计数与状态用普通的模块级变量，不放 ref —— 音频回调每 85ms 触发一次 */
  let ctx: AudioContext | null = null
  let streams: MediaStream[] = []
  let proc: ScriptProcessorNode | null = null
  /** AudioWorklet 采集节点（优先路径）。为空表示回退到了 ScriptProcessor */
  let captureNode: AudioWorkletNode | null = null
  /** 混音节点：切换音源时它不动，只换上面挂着的几路采集 */
  let mixerNode: GainNode | null = null
  let sourceNodes: MediaStreamAudioSourceNode[] = []
  let chunkBuf = new Float32Array(TARGET_RATE * 30)
  let chunkLen = 0
  let scanPos = 0
  /** 当前这一轮是否处在「已经开口」的状态，用于 VAD 的迟滞判定 */
  let voiceActive = false
  /** 连续无语音的秒数，以及这次静音是否已经提醒过 */
  let silentSec = 0
  let silentWarned = false
  /** 在线讲话人的簇。编号即索引，与 segment.speaker 对齐 */
  let profiles: SpeakerClusterLike[] = []
  /** 上一段落在哪个簇：声纹算不出来时沿用它，避免整段丢标签 */
  let lastSpeaker = -1
  let noiseFloor = 0.004
  let silenceSec = 0
  let chunkStartSec = 0
  let chunkSeq = 0
  let timer: number | null = null
  let queue: Promise<void> = Promise.resolve()
  let saveChain: Promise<unknown> = Promise.resolve()
  let modelReady = false

  const bridge = () => window.xbaos?.meeting

  /* ---------------------------------------------------------------- 列表操作 */

  async function refresh(): Promise<void> {
    const api = bridge()
    if (!api) {
      loadDemoRows()
      void loadStats()
      return
    }
    loading.value = true
    try {
      const result = await api.list()
      rows.value = result.rows
      root.value = result.root
      const info = await api.root()
      defaultRoot.value = info.defaultRoot
      diarizeOn.value = (await api.getDiarize()).diarize
      language.value = (await api.getLanguage()).language as 'zh' | 'en' | 'auto'
      speakerHint.value = (await api.getSpeakers()).speakers
      void loadStats()
    } catch (err) {
      ui.notify('error', '读取纪要失败', err instanceof Error ? err.message : String(err))
    } finally {
      loading.value = false
    }
  }

  /** 纪要目录一共占了多少。整目录递归累加，可能在几百 MB 上花一两秒 */
  async function loadStats(): Promise<void> {
    const api = bridge()
    if (!api) {
      stats.value = { bytes: 0, files: 0, rows: 0 }
      return
    }
    try {
      stats.value = await api.stats()
    } catch {
      stats.value = null
    }
  }

  async function setDiarize(on: boolean): Promise<void> {
    diarizeOn.value = on
    const api = bridge()
    if (!api) return
    try {
      const result = await api.setDiarize(on)
      diarizeOn.value = result.diarize
    } catch (err) {
      ui.notify('error', '设置没有保存', err instanceof Error ? err.message : String(err))
    }
  }

  async function setLanguage(next: 'zh' | 'en' | 'auto'): Promise<void> {
    language.value = next
    const api = bridge()
    if (!api) return
    try {
      const result = await api.setLanguage(next)
      language.value = result.language as 'zh' | 'en' | 'auto'
    } catch (err) {
      ui.notify('error', '设置没有保存', err instanceof Error ? err.message : String(err))
    }
  }

  async function setSpeakerHint(count: number): Promise<void> {
    const safe = Number.isFinite(count) && count >= 1 && count <= 12 ? Math.round(count) : 0
    speakerHint.value = safe
    const api = bridge()
    if (!api) return
    try {
      const result = await api.setSpeakers(safe)
      speakerHint.value = result.speakers
    } catch (err) {
      ui.notify('error', '设置没有保存', err instanceof Error ? err.message : String(err))
    }
  }

  async function changeRoot(): Promise<void> {
    const api = bridge()
    if (!api) return
    const picked = await window.xbaos?.dialog.pickDirectory({ title: '选择纪要保存位置' })
    if (!picked) return
    try {
      const result = await api.setRoot(picked)
      root.value = result.root
      await refresh()
      ui.notify('success', '保存位置已更改', '只影响之后新建的纪要')
    } catch (err) {
      ui.notify('error', '无法使用该目录', err instanceof Error ? err.message : String(err))
    }
  }

  async function removeRow(id: string): Promise<void> {
    const api = bridge()
    if (!api) {
      rows.value = rows.value.filter((row) => row.id !== id)
      return
    }
    const ok = await confirmDestructive({
      title: '删除这个纪要？',
      message: '整个目录会被移入系统回收站。',
      detail: '录音、批注图片与正文一起移走，可在回收站还原。',
      confirmLabel: '删除',
    })
    if (!ok) return
    try {
      await api.remove(id)
      rows.value = rows.value.filter((row) => row.id !== id)
      if (activeId.value === id) closeActive()
    } catch (err) {
      ui.notify('error', '删除失败', err instanceof Error ? err.message : String(err))
    }
  }

  async function renameRow(id: string, name: string): Promise<void> {
    const api = bridge()
    const next = name.trim()
    if (!next) return
    if (!api) {
      const row = rows.value.find((r) => r.id === id)
      if (row) row.name = next
      return
    }
    try {
      const result = await api.rename(id, next)
      await refresh()
      if (activeId.value === id) {
        activeId.value = result.id
        if (doc.value) doc.value.name = result.id
      }
    } catch (err) {
      ui.notify('error', '改名失败', err instanceof Error ? err.message : String(err))
    }
  }

  async function revealRow(id: string): Promise<void> {
    await bridge()?.reveal(id)
  }

  /* ---------------------------------------------------------------- 打开与关闭 */

  async function open(id: string): Promise<boolean> {
    // 收尾中换项目，正在改的那份会失去落盘目标（理由见 back()）
    if (phase.value === 'finishing') {
      ui.notify('info', '正在收尾', '讲话人区分尚未结束。')
      return false
    }
    resetMeetingFix()
    const api = bridge()
    if (!api) {
      loadDemoDoc(id)
      return true
    }
    try {
      const result = await api.read(id)
      activeId.value = id
      dir.value = result.dir
      doc.value = normalizeDoc(result.doc)
      elapsed.value = doc.value.durationSec
      duration.value = doc.value.durationSec
      chunkCount.value = doc.value.chunks.length
      recovery.value = null
      if (result.doc.state === 'recording') {
        const seconds = doc.value.chunks.reduce((n, c) => n + Math.max(0, c.endSec - c.startSec), 0)
        recovery.value = { chunks: doc.value.chunks.length, seconds }
      }
      await loadAudio()
      return true
    } catch (err) {
      ui.notify('error', '打开纪要失败', err instanceof Error ? err.message : String(err))
      return false
    }
  }

  function closeActive(): void {
    resetMeetingFix()
    void stopPlayback()
    activeId.value = null
    dir.value = ''
    doc.value = null
    recovery.value = null
    revokeAudio()
    elapsed.value = 0
    duration.value = 0
    chunkCount.value = 0
    phase.value = 'idle'
  }

  /** 返回列表。录音中先问一句，避免误触把录音丢了 */
  async function back(): Promise<boolean> {
    /*
     * 收尾进行中不许走。
     *
     * 收尾里最耗时的就是讲话人区分，整段音频跑一次可能十几秒到几分钟；
     * 这期间 `doc` 还在被改写，而 `persist()` 取的是**当前**活动项目 ——
     * 一旦在这里 closeActive()，后面的写盘会落空，这一场的区分结果就丢了。
     */
    if (phase.value === 'finishing') {
      ui.notify('info', '正在收尾', '讲话人区分尚未结束。')
      return false
    }
    if (isRecording.value) {
      const ok = await confirmDestructive({
        title: '正在录音，返回会先终止',
        message: '返回列表会立即结束录音并保存。',
        confirmLabel: '结束并返回',
      })
      if (!ok) return false
      await stop()
    }
    closeActive()
    await refresh()
    return true
  }

  function normalizeDoc(raw: MeetingDoc): MeetingDoc {
    return {
      ...raw,
      chunks: Array.isArray(raw.chunks) ? raw.chunks : [],
      segments: Array.isArray(raw.segments) ? raw.segments : [],
      speakerTurns: Array.isArray(raw.speakerTurns) ? raw.speakerTurns : [],
      notes: Array.isArray(raw.notes) ? raw.notes : [],
      paragraph: { maxChars: raw.paragraph?.maxChars ?? DEFAULT_MAX_CHARS },
      speakers: raw.speakers ?? { mapping: {} },
      summary: raw.summary ?? '',
      audio: raw.audio ?? '',
      state: raw.state === 'recording' ? 'recording' : 'closed',
    }
  }

  function persist(): Promise<unknown> {
    const api = bridge()
    const id = activeId.value
    const current = doc.value
    if (!api || !id || !current) return Promise.resolve()
    // 快照：写盘是异步的，期间界面可能又改了字段
    const snapshot = JSON.parse(JSON.stringify(current)) as MeetingDoc
    saveChain = saveChain.then(() => api.write(id, snapshot)).catch((err) => {
      ui.notify('error', '保存纪要失败', err instanceof Error ? err.message : String(err))
    })
    return saveChain
  }

  /* ---------------------------------------------------------------- 实时纪要 API 纠错 */

  /*
   * 识别出来的文字在后台分批交给外部 AI 改错，不另开窗口、不挡录音。
   *
   * 省 Token 的三条底线：只送新增的段落；按字数攒批（不逐句）；固定前缀每次相同。
   * 任何失败都保留识别原文，只把 token 累计记到当前纪要的 aiFix 上。
   */
  const aiFixPending: string[] = []
  /** 是否正在等一批纠错的结果（底栏活动提示用） */
  const aiFixBusy = ref(false)
  let aiFixTimer: number | null = null
  let aiFixInFlightTask: Promise<void> | null = null
  let aiFixGen = 0
  let aiFixStopped = true
  let aiFixPaused = false
  let aiFixFailStreak = 0

  function clearAiFixTimer(): void {
    if (aiFixTimer !== null) {
      window.clearTimeout(aiFixTimer)
      aiFixTimer = null
    }
  }

  /** 没有新内容后等一会儿再把零头发出去 */
  function armAiFixTimer(delay = MEETING_FIX_IDLE_MS): void {
    clearAiFixTimer()
    aiFixTimer = window.setTimeout(() => {
      aiFixTimer = null
      void flushMeetingFix(false)
    }, delay)
  }

  function pendingAiFixChars(): number {
    const d = doc.value
    if (!d) return 0
    const texts = new Map(d.segments.map((s) => [s.id, s.text]))
    let sum = 0
    for (const id of aiFixPending) sum += meetingFixChars(texts.get(id) ?? '')
    return sum
  }

  function resetMeetingFix(): void {
    aiFixGen += 1
    clearAiFixTimer()
    aiFixPending.length = 0
    aiFixInFlightTask = null
    aiFixStopped = true
    aiFixPaused = false
    aiFixFailStreak = 0
    aiFixBusy.value = false
  }

  /** 新识别出的字幕段落排进纠错队列；攒够一批或空闲计时到点后发送 */
  function queueMeetingFix(segments: readonly { id: string }[]): void {
    if (aiFixStopped || aiFixPaused || segments.length === 0) return
    for (const s of segments) aiFixPending.push(s.id)
    if (aiFixInFlightTask) return
    if (pendingAiFixChars() >= MEETING_FIX_BATCH_CHARS) {
      clearAiFixTimer()
      void flushMeetingFix(false)
    } else if (aiFixTimer === null) {
      armAiFixTimer()
    }
  }

  function ensureMeetingFixMeta(d: MeetingDoc): MeetingAiFixMeta {
    if (!d.aiFix) {
      d.aiFix = { version: 1, totals: emptyMeetingFixTotals(), provider: '', model: '', updatedAt: 0 }
    }
    return d.aiFix
  }

  function flushMeetingFix(force: boolean): Promise<void> {
    if (aiFixInFlightTask) return aiFixInFlightTask
    const task = runMeetingFixBatch(force).finally(() => {
      if (aiFixInFlightTask === task) aiFixInFlightTask = null
      if (!aiFixStopped && !aiFixPaused && aiFixPending.length > 0 && aiFixTimer === null) {
        if (pendingAiFixChars() >= MEETING_FIX_BATCH_CHARS) void flushMeetingFix(false)
        else armAiFixTimer()
      }
    })
    aiFixInFlightTask = task
    return task
  }

  async function runMeetingFixBatch(force: boolean): Promise<void> {
    if (!force && aiFixStopped) return
    const api = window.xbaos?.api
    const d = doc.value
    if (!api || !d || aiFixPaused || aiFixPending.length === 0) return

    let cfg: Awaited<ReturnType<NonNullable<typeof api>['getConfig']>> | null = null
    try {
      cfg = await api.getConfig()
    } catch {
      return
    }
    if (!cfg?.enabled?.meeting || !cfg.hasKey) {
      // 没开这一项：不再积压，也不发请求
      aiFixPending.length = 0
      return
    }

    const gen = aiFixGen
    const byId = new Map(d.segments.map((s) => [s.id, s]))
    const picked: { id: string; text: string }[] = []
    const rest: string[] = []
    let chars = 0
    for (const id of aiFixPending) {
      const seg = byId.get(id)
      // 已被清空/改没了的段落不发：空行送给模型没有意义
      if (!seg || !seg.text.trim()) continue
      const len = meetingFixChars(seg.text)
      if (picked.length > 0 && (chars + len > MEETING_FIX_MAX_BATCH_CHARS || picked.length >= 40)) {
        rest.push(id)
        continue
      }
      picked.push({ id, text: seg.text })
      chars += len
    }
    aiFixPending.length = 0
    aiFixPending.push(...rest)
    if (picked.length === 0) return
    if (!force && rest.length === 0 && chars < MEETING_FIX_MIN_CHARS) {
      // 太短：放回去等后面的内容
      aiFixPending.unshift(...picked.map((p) => p.id))
      armAiFixTimer()
      return
    }
    if (chars < 2) return

    const originals = picked.map((p) => p.text)
    const req = buildMeetingFixRequest(originals)
    let res:
      | Awaited<ReturnType<NonNullable<typeof api>['chat']>>
      | { ok: false; message: string }
    aiFixBusy.value = true
    try {
      res = await api.chat({ task: 'meeting', prompt: req.prompt, system: req.system })
    } catch (err) {
      res = { ok: false, message: err instanceof Error ? err.message : String(err) }
    } finally {
      // 已经换了一份纪要/一场录音时不碰新的忙碌状态
      if (gen === aiFixGen) aiFixBusy.value = false
    }
    // 已经切走/开了另一场录音：结果作废，不动新文档
    if (gen !== aiFixGen || doc.value !== d) return

    const meta = ensureMeetingFixMeta(d)
    if (!res.ok) {
      meta.totals = addMeetingFixFailure(meta.totals)
      meta.updatedAt = Date.now()
      aiFixFailStreak += 1
      if (aiFixFailStreak >= MEETING_FIX_MAX_FAILURES && !aiFixPaused) {
        aiFixPaused = true
        aiFixPending.length = 0
        ui.notify('warning', '实时纪要纠错已暂停', res.message || '连续几次调用未成功')
      }
      await persist()
      return
    }

    // 请求成功就产生了费用：不管回复能不能用，Token 都要记
    meta.totals = addMeetingFixUsage(meta.totals, res.usage)
    meta.provider = cfg.provider || meta.provider
    meta.model = res.model || cfg.model || meta.model
    meta.updatedAt = Date.now()

    const merged = parseMeetingFixReply(res.content, originals)
    if (!merged) {
      meta.totals = markMeetingFixFailed(meta.totals)
      aiFixFailStreak += 1
      if (aiFixFailStreak >= MEETING_FIX_MAX_FAILURES) {
        aiFixPaused = true
        aiFixPending.length = 0
      }
      await persist()
      return
    }

    aiFixFailStreak = 0
    for (let i = 0; i < picked.length; i += 1) {
      const next = merged[i]
      if (!next) continue
      const item = picked[i]
      const seg = d.segments.find((s) => s.id === item.id)
      if (!seg) continue
      // 请求在飞时用户已经改过这一句：不要把 AI 的结果盖上去
      if (seg.text !== item.text) continue
      if (seg.text === next) continue
      seg.text = next
    }
    await persist()
  }

  /** 录音结束时把剩下的零头发完（最多一次，失败即停） */
  async function drainMeetingFix(): Promise<void> {
    clearAiFixTimer()
    aiFixStopped = true
    if (aiFixInFlightTask) await aiFixInFlightTask.catch(() => {})
    let guard = 0
    while (aiFixPending.length > 0 && !aiFixPaused && guard < 3) {
      guard += 1
      const before = aiFixPending.length
      await flushMeetingFix(true)
      if (aiFixPending.length >= before) break
    }
  }

  /* ---------------------------------------------------------------- 录音采集 */

  function pushSamples(mono: Float32Array): void {
    if (chunkLen + mono.length > chunkBuf.length) {
      const next = new Float32Array(Math.max(chunkBuf.length * 2, chunkLen + mono.length))
      next.set(chunkBuf.subarray(0, chunkLen))
      chunkBuf = next
    }
    chunkBuf.set(mono, chunkLen)
    chunkLen += mono.length
  }

  function frameRms(at: number): number {
    let sum = 0
    for (let i = 0; i < FRAME; i += 1) {
      const v = chunkBuf[at + i] ?? 0
      sum += v * v
    }
    return Math.sqrt(sum / FRAME)
  }

  function takePrefix(count: number): Float32Array {
    const out = chunkBuf.slice(0, count)
    chunkBuf.copyWithin(0, count, chunkLen)
    chunkLen -= count
    scanPos = Math.max(0, scanPos - count)
    return out
  }

  function trimTrailingSilence(samples: Float32Array): Float32Array {
    const pad = Math.floor(TAIL_PAD_SEC * TARGET_RATE)
    let end = samples.length
    const floor = Math.max(pad, Math.floor(0.3 * TARGET_RATE))
    while (end > floor) {
      const from = end - FRAME
      let sum = 0
      for (let i = from; i < end; i += 1) sum += samples[i] * samples[i]
      if (Math.sqrt(sum / FRAME) > Math.max(0.004, noiseFloor * 2)) break
      end = from
    }
    return samples.subarray(0, Math.min(samples.length, end + pad))
  }

  /** ScriptProcessor 的回退路径：先把多声道并成单声道，再交给共用处理 */
  function onAudio(event: AudioProcessingEvent): void {
    const input = event.inputBuffer
    const frames = input.length
    const left = input.getChannelData(0)
    const right = input.numberOfChannels > 1 ? input.getChannelData(1) : null
    const mono = new Float32Array(frames)
    for (let i = 0; i < frames; i += 1) {
      mono[i] = right ? (left[i] + right[i]) * 0.5 : left[i]
    }
    handleSamples(mono)
  }

  /**
   * 一段单声道 16 kHz 采样进来之后要做的事：入缓冲、跑 VAD、该切就切。
   *
   * 从采集节点上拆出来，两条采集路径（AudioWorklet 与回退的 ScriptProcessor）
   * 共用同一套逻辑，不会出现「换了采集方式行为就不一样」。
   */
  function handleSamples(mono: Float32Array): void {
    pushSamples(mono)

    // ---- VAD 扫描
    while (chunkLen - scanPos >= FRAME) {
      const rms = frameRms(scanPos)
      level.value = Math.max(level.value * 0.8, Math.min(1, rms * 12))
      /*
       * 迟滞判定：开口要越过较高的门槛，已经开口之后只要不回落到很低就算还在说。
       *
       * 单阈值的老写法把「底噪的 3 倍」当门槛，安静会议室里这个值低到 0.006，
       * 空调声、风扇、键盘都能触发 —— 于是没有语音的片段也被切出来送识别，
       * 识别结果自然是编的。抬高开口门槛之后，短促噪声不再能单独开一段。
       */
      const openGate = Math.max(0.014, noiseFloor * 5)
      const holdGate = Math.max(0.008, noiseFloor * 2.5)
      const speaking = rms > (voiceActive ? holdGate : openGate)
      if (!speaking) noiseFloor = Math.max(0.0008, noiseFloor * 0.98 + rms * 0.02)

      if (speaking) {
        voiceActive = true
        silenceSec = 0
        silentSec = 0
        silentWarned = false
      } else if (voiceActive && chunkLen > FRAME * 8) {
        silenceSec += FRAME / TARGET_RATE
        if (silenceSec >= SILENCE_CUT_SEC) voiceActive = false
      }

      /*
       * 连续很久没有声音时提醒一次。
       *
       * 常见场景：录的是系统声音，视频被暂停或音源被切走，采集链路还在正常跑，
       * 只是送进来的全是静音 —— 用户以为在录，事后才发现只有开头几分钟有内容。
       * 只提醒一次，恢复有声后重新计数。
       */
      if (!speaking) {
        silentSec += FRAME / TARGET_RATE
        if (silentSec >= SILENT_WARN_SEC && !silentWarned) {
          silentWarned = true
          ui.notify(
            'warning',
            `已经 ${SILENT_WARN_SEC} 秒没有采集到声音`,
            '检查播放器是否还在播、音源是否被切走；也可以在底栏换一个录音来源',
          )
        }
      }
      scanPos += FRAME

      const totalSec = chunkLen / TARGET_RATE
      if (silenceSec >= SILENCE_CUT_SEC && totalSec > MIN_CHUNK_SEC) {
        flushChunk(totalSec)
      } else if (totalSec >= MAX_CHUNK_SEC) {
        flushChunk(totalSec)
      }
    }
  }

  function flushChunk(totalSec: number): void {
    /*
     * 这一段切成两刀：`cutSec` 只给下一段留一点尾巴，取出来的 `raw` **不做任何处理**
     * 就落盘 —— 它是这场录音唯一的原件，拼整段、崩溃恢复、以后重新识别都靠它。
     *
     * 剪尾部静音只作用于送去识别的那一份副本（写进 tmp/，识别完即删）。
     * 原件一个字都不动：原件准不准是模型的事，不能由预处理替它决定。
     */
    const cutSec = Math.min(totalSec, Math.max(MIN_CHUNK_SEC, totalSec - SILENCE_CUT_SEC))
    const cutSamples = Math.min(chunkLen, Math.floor(cutSec * TARGET_RATE))
    if (cutSamples < MIN_CHUNK_SEC * TARGET_RATE) return

    const raw = takePrefix(cutSamples)
    const trimmed = trimTrailingSilence(raw)
    // 剪完太短就整段送去识别：宁可多带一点静音，也不能把这段从识别里丢掉
    const feed = trimmed.length >= MIN_CHUNK_SEC * TARGET_RATE ? trimmed : raw

    chunkSeq += 1
    const index = chunkSeq
    const startSec = chunkStartSec
    // 时间轴按**原件长度**推进，段落偏移才对得上拼出来的整段音频
    const seconds = raw.length / TARGET_RATE
    chunkStartSec = startSec + seconds

    const rawWav = encodeWav({ channels: [raw], sampleRate: TARGET_RATE })
    const feedWav = feed === raw ? rawWav : encodeWav({ channels: [feed], sampleRate: TARGET_RATE })
    const rel = `audio/chunk-${pad4(index)}.wav`
    const d = doc.value
    if (d) {
      d.chunks.push({ file: rel, startSec, endSec: chunkStartSec, state: 'pending' })
    }
    chunkCount.value = index

    // 静音计数与扫描位置都随切段归零
    silenceSec = 0
    voiceActive = false
    scanPos = Math.min(scanPos, chunkLen)

    pending.value += 1
    enqueue(async () => {
      const api = bridge()
      const id = activeId.value
      if (!api || !id) return
      await api.saveChunk(id, index, rawWav)
      await persist()
      await recognizeChunk(index, rel, startSec, feedWav)
      pending.value = Math.max(0, pending.value - 1)
    })
  }

  function enqueue(task: () => Promise<void>): void {
    queue = queue.then(task).catch((err) => {
      pending.value = Math.max(0, pending.value - 1)
      ui.notify('warning', '这一段没有识别成功', err instanceof Error ? err.message : String(err))
    })
  }

  async function ensureModel(): Promise<boolean> {
    if (modelReady) return true
    const engine = window.xbaos?.engine
    if (!engine) return false
    try {
      await engine.load({ model: settings.modelFile || undefined, arch: settings.arch })
      modelReady = true
      return true
    } catch (err) {
      ui.notify('error', '没有可用的识别模型', err instanceof Error ? err.message : String(err))
      return false
    }
  }

  /**
   * 给这一段音频定一个讲话人编号。返回 null 表示算不出来，调用方沿用上一段。
   *
   * 半秒以内的片段算不出稳定声纹（引擎会直接报错），这类段不新建簇，
   * 否则「嗯」「对」这种短句每个人都会多出一个讲话人。
   */
  /** 在线簇上限：再多就是模型把同一个人拆碎了，宁可沿用上一段 */
  const ONLINE_MAX_PROFILES = 10
  /** 短于这个秒数的片段不新建簇：几句话的声纹不够稳，单开一个人只会是噪音 */
  const ONLINE_MIN_NEW_SEC = 2
  /** 换人迟滞：连续几段都更像新簇才换，一次更像不算 */
  const ONLINE_SWITCH_HITS = 2
  let pendingSpeaker = { id: -1, hits: 0 }

  function resetPendingSpeaker(): void {
    pendingSpeaker = { id: -1, hits: 0 }
  }

  /** 把一条声纹落到簇上：够像就归入并微调质心，否则新建。返回簇编号 */
  function applyVector(vector: number[], seconds: number): number {
    const best = matchSpeaker(vector, profiles)
    if (best >= 0) {
      const profile = profiles[best]
      profile.centroid = blendCentroid(profile.centroid, vector, profile.hits)
      profile.hits += 1
      profile.seconds += seconds
      if (lastSpeaker >= 0 && best !== lastSpeaker) {
        if (pendingSpeaker.id === best) pendingSpeaker.hits += 1
        else pendingSpeaker = { id: best, hits: 1 }
        // 还没攒够：先沿用上一段，别让一次更像就跳过去又跳回来
        if (pendingSpeaker.hits < ONLINE_SWITCH_HITS) return lastSpeaker
      }
      resetPendingSpeaker()
      return best
    }
    // 够像的一个都没有：短片段的「新人」多半是噪音；簇到上限也不再加
    if (profiles.length > 0 && (seconds < ONLINE_MIN_NEW_SEC || profiles.length >= ONLINE_MAX_PROFILES)) {
      return lastSpeaker >= 0 ? lastSpeaker : 0
    }
    profiles.push({ centroid: vector, seconds, hits: 1 })
    resetPendingSpeaker()
    return profiles.length - 1
  }

  async function assignSpeaker(audio: string, seconds: number): Promise<number | null> {
    if (!diarizeOn.value) return null
    const engineApi = window.xbaos?.engine
    if (!engineApi?.embed) return null

    let vector: number[]
    try {
      const res = await engineApi.embed({ audio, threads: 2 })
      if (!res.ok || !Array.isArray(res.vector) || res.vector.length === 0) return null
      vector = normalizeVector(res.vector)
    } catch {
      return null
    }

    return applyVector(vector, seconds)
  }

  async function recognizeChunk(
    index: number,
    rel: string,
    startSec: number,
    feedWav?: Uint8Array,
  ): Promise<void> {
    const engine = window.xbaos?.engine
    const api = bridge()
    const id = activeId.value
    const d = doc.value
    if (!engine || !d) return
    if (!(await ensureModel())) return

    /*
     * 送模型的那份写在 tmp/ 里，识别完就删。
     *
     * 原件（audio/chunk-XXXX.wav）从不参与识别：它要保持录音的原始数据，
     * 一旦被别的流程覆写或裁剪，就再也拿不回真实内容。临时文件写不进去时
     * 退回用原件识别 —— 少一层处理也要先保证这段有话。
     */
    const tempRel = `tmp/tmp-${pad4(index)}.wav`
    let audio = joinPath(dir.value, rel)
    let cleaned = false
    if (feedWav && api && id) {
      try {
        await api.saveChunk(id, index, feedWav, true)
        audio = joinPath(dir.value, tempRel)
        cleaned = true
      } catch {
        // 走原件
      }
    }

    try {
      await runChunkRecognition(index, rel, startSec, audio, d)
    } finally {
      if (cleaned && api && id) await api.removeFile(id, tempRel).catch(() => {})
    }
  }

  async function runChunkRecognition(
    index: number,
    rel: string,
    startSec: number,
    audio: string,
    d: MeetingDoc,
  ): Promise<void> {
    const engine = window.xbaos?.engine
    if (!engine) return

    const result = await engine.transcribe({
      taskId: `meeting-${activeId.value}-${index}`,
      audio,
      model: settings.modelFile || undefined,
      arch: settings.arch,
      // 纪要用自己那份语言设置：分段识别让自动检测变得不可靠（见 meeting.js 的 getLanguage）
      language: language.value,
      // 切分参数按会议场景固定，不交给用户选：段本身已经很短，需要的是更严的起判
      vad: true,
      vadOptions: MEETING_VAD_OPTIONS,
      normalize: true,
      highPass: true,
    })
    if (!result.ok && !result.segments?.length) {
      throw new Error(result.message || '引擎没有返回内容')
    }

    /*
     * 整段几乎没有语音：外层 VAD 切出的这一段里，引擎自己统计的有效语音
     * 不足 0.6 秒。这种段送去识别只会得到「Okay.」「Yeah.」这类幻觉，
     * 整段跳过，一条都不落。
     */
    const speech = typeof result.speechSeconds === 'number' ? result.speechSeconds : null
    if (speech !== null && speech < 0.6) {
      const empty = d.chunks.find((c) => c.file === rel)
      if (empty) empty.state = 'done'
      await persist()
      return
    }

    /*
     * 先按引擎自报的置信度与文本规则筛一遍。
     *
     * `noSpeech` 是「这段不是语音」的概率，纯音乐、掌声、风扇会在 0.9 以上；
     * `avgLogprob` 低于 -1.5 基本是乱码。这两个值比文本规则准得多，
     * 文本规则只处理已经漏过来的那部分。
     */
    const kept = (result.segments ?? [])
      .filter((seg) => (seg.noSpeech ?? 0) < 0.85)
      .filter((seg) => !(typeof seg.avgLogprob === 'number' && seg.avgLogprob < -1.5))
      .filter((seg) => typeof seg.text === 'string' && seg.text.trim())
      .filter((seg) => seg.end > seg.start)
      // 没有语音的片段会被模型编成「(音乐)」或一整句日语，别让它进纪要
      .filter((seg) => !isLikelyHallucination(seg.text, language.value))

    /*
     * 按句末标点再切短，逐句认人。
     *
     * 只按「段」认人不够：一段连续讲话里插进来另一个人，中间未必有足够长的停顿
     * 让引擎切开，整段就被贴上同一个标签 —— 用户看到的正是「一句话里有半句是
     * 别人说的」。切到句子粒度之后，换人点才有机会落在两句之间。
     * 时间按字数比例分配（`splitByClause` 保留标点，字数即权重）。
     */
    const clauses: { start: number; end: number; text: string }[] = []
    for (const seg of kept) {
      const parts = splitByClause(seg.text)
      const span = Math.max(0, seg.end - seg.start)
      if (parts.length <= 1 || span <= 0) {
        clauses.push({ start: seg.start, end: seg.end, text: seg.text.trim() })
        continue
      }
      const weights = parts.map((piece) => piece.length)
      const total = weights.reduce((n, w) => n + w, 0) || parts.length
      let cursor = seg.start
      parts.forEach((text, k) => {
        const width = k === parts.length - 1 ? seg.end - cursor : (span * weights[k]) / total
        clauses.push({ start: cursor, end: cursor + width, text })
        cursor += width
      })
    }

    /*
     * 整段一次认人，不逐句算。
     *
     * 逐句试过，行不通：对真实录音量了余弦矩阵，同一个人各句之间 0.82~1.00、
     * 不同人之间也是 0.82~1.00 —— 一两秒的片段在这个声纹模型上几乎没有区分度，
     * 阈值 0.62 于是每句都判成「新人」，两个人能分出十四位。
     * 同一段音频交给离线分离（segmentation + 聚类）分出的是 3 位，差了一个量级。
     *
     * 所以录音中只做粗分（每段落一个编号，靠簇的质心累积），
     * 收尾时再用整段跑一次离线分离做校正。
     */
    let tag = lastSpeaker >= 0 ? lastSpeaker : 0
    if (clauses.length) {
      const piece = d.chunks.find((c) => c.file === rel)
      const pieceSeconds = piece ? Math.max(0, piece.endSec - piece.startSec) : 0
      const assigned = await assignSpeaker(audio, pieceSeconds)
      if (assigned !== null) lastSpeaker = assigned
      tag = assigned ?? tag
    }

    const segments: typeof d.segments = clauses.map((clause, k) => ({
      id: `${rel}#${k}`,
      start: Number((clause.start + startSec).toFixed(3)),
      end: Number((clause.end + startSec).toFixed(3)),
      text: clause.text,
      speaker: tag,
    }))

    if (segments.length) {
      d.segments.push(...segments)
      d.segments.sort((a, b) => a.start - b.start)
      // 新出的段落排进后台纠错队列：攒批后发送，不阻塞识别
      queueMeetingFix(segments)
    }
    const chunk = d.chunks.find((c) => c.file === rel)
    if (chunk) chunk.state = 'done'
    await persist()
  }

  async function startRecording(opts: { source?: 'mic' | 'system' | 'mix'; name?: string } = {}): Promise<boolean> {
    if (phase.value !== 'idle') return false
    const api = bridge()
    if (!api) {
      ui.notify('info', '浏览器预览不能录音', '请在桌面应用里试这个功能')
      return false
    }
    if (!(await ensureModel())) return false

    const source = opts.source ?? recordingSource.value
    const created = await api.create({ name: opts.name, source })
    activeId.value = created.id
    dir.value = created.dir
    doc.value = normalizeDoc(created.doc)
    chunkSeq = 0
    chunkStartSec = 0
    chunkLen = 0
    scanPos = 0
    silenceSec = 0
    silentSec = 0
    silentWarned = false
    // 新的一场录音：讲话人簇从头开始
    profiles = []
    lastSpeaker = -1
    resetPendingSpeaker()
    // 新的一场录音：AI 纠错从空队列开始
    resetMeetingFix()
    aiFixStopped = false
    noiseFloor = 0.004
    chunkBuf = new Float32Array(TARGET_RATE * 30)
    elapsed.value = 0
    duration.value = 0
    chunkCount.value = 0
    recovery.value = null

    try {
      await openStream(source)
    } catch (err) {
      phase.value = 'idle'
      if (doc.value) {
        await api.write(created.id, { ...doc.value, state: 'closed' }).catch(() => {})
      }
      ui.notify('error', '无法开始录音', err instanceof Error ? err.message : String(err))
      return false
    }

    phase.value = 'recording'
    startTimer()
    void persist()
    return true
  }

  /** 按来源拿到一路或多路音频流。切换来源时只换这一层，不动下面的处理管线 */
  async function createStreams(source: 'mic' | 'system' | 'mix'): Promise<MediaStream[]> {
    const md = navigator.mediaDevices
    if (!md) throw new Error('这台机器没有可用的音频采集接口')
    const collected: MediaStream[] = []

    if (source === 'mic' || source === 'mix') {
      const mic = await md.getUserMedia({
        /*
         * 只留回声消除，关掉噪声抑制与自动增益。
         *
         * 这两项是给人耳准备的：降噪会连辅音一起削掉，自动增益则把底噪
         * 一路抬到与说话相近的电平 —— 后者的后果是外层 VAD 永远认为「有人在说」，
         * 于是一段接一段地送去识别，识别出来的全是幻觉。
         * 代价是录出来的声音更「生」，底噪与键盘声会更明显。
         */
        audio: {
          channelCount: 2,
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: false,
        },
      })
      collected.push(mic)
    }
    if (source === 'system' || source === 'mix') {
      if (typeof md.getDisplayMedia !== 'function') throw new Error('当前环境不支持录制系统声音')
      const sys = await md.getDisplayMedia({ video: true, audio: true })
      if (!sys.getAudioTracks().length) {
        sys.getTracks().forEach((t) => t.stop())
        throw new Error('系统声音没有取到，请检查系统音频输出是否正在播放')
      }
      collected.push(sys)
    }
    if (!collected.length) throw new Error('至少选择一种录音来源')
    return collected
  }

  /** 把几路流接到混音节点上 */
  function attachStreams(next: MediaStream[]): void {
    const target = mixerNode
    if (!target) return
    for (const stream of next) {
      /*
       * 音轨断开会悄无声息地变成「一直在录静音」。
       *
       * 系统声音尤其容易断：用户点了「停止共享」、把那个窗口关了、或者播放器
       * 切走了输出设备，采集循环照常跑，送进来的全是零。用户以为在录，
       * 事后才发现只有开头几分钟有内容。这里主动报一句。
       */
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          if (!isRecording.value) return
          // 自己调用 stop() 也会触发 ended，那种不算断开
          if (!streams.includes(stream)) return
          ui.notify('warning', '录音来源已断开', '之后不会记录声音，请切换音源或重新开始录音。')
        })
      }
      const node = ctx?.createMediaStreamSource(stream)
      if (!node) continue
      node.connect(target)
      sourceNodes.push(node)
    }
    streams = next
  }

  /** 断掉当前的采集，但保留音频上下文与混音节点 */
  function detachStreams(): void {
    for (const node of sourceNodes) {
      try {
        node.disconnect()
      } catch {
        // 已经断开的节点再断一次会抛，忽略
      }
    }
    sourceNodes = []
    // 先把引用清掉，`ended` 回调据此判断这次停是自己发起的
    const previous = streams
    streams = []
    previous.forEach((stream) => stream.getTracks().forEach((track) => track.stop()))
  }

  async function openStream(source: 'mic' | 'system' | 'mix'): Promise<void> {
    const collected = await createStreams(source)

    const audioCtx = new AudioContext({ sampleRate: TARGET_RATE })
    await audioCtx.resume()
    /*
     * 设备切换、系统休眠、独占独占被抢走，都会把上下文挂起。挂起期间
     * 一个样本都不会进来，而录音看着还在跑 —— 这就是「中间一段凭空消失」。
     */
    audioCtx.addEventListener('statechange', () => {
      if (audioCtx.state === 'suspended' && isRecording.value) void audioCtx.resume()
    })

    const mixer = audioCtx.createGain()
    mixer.gain.value = 1

    ctx = audioCtx
    mixerNode = mixer

    // ScriptProcessor 只有连到 destination 才会被拉数据；经 0 增益转一道，别出声
    const mute = audioCtx.createGain()
    mute.gain.value = 0

    let worklet: AudioWorkletNode | null = null
    try {
      // 放在 public/ 下原样拷贝：走打包会被内联成 data URI，而 CSP 不允许
      await audioCtx.audioWorklet.addModule(`${import.meta.env.BASE_URL}meeting-capture.js`)
      worklet = new AudioWorkletNode(audioCtx, 'meeting-capture')
      worklet.port.onmessage = (event) => {
        if (event.data instanceof Float32Array) handleSamples(event.data)
      }
      mixer.connect(worklet)
      worklet.connect(mute)
      mute.connect(audioCtx.destination)
      captureNode = worklet
      proc = null
      captureMode.value = 'worklet'
    } catch {
      // 拿不到 worklet 就退回旧路径：会丢帧，但至少还能录
      worklet = null
      const processor = audioCtx.createScriptProcessor(4096, 2, 1)
      processor.channelCount = 2
      processor.channelCountMode = 'explicit'
      processor.channelInterpretation = 'speakers'
      mixer.connect(processor)
      processor.connect(mute)
      mute.connect(audioCtx.destination)
      processor.onaudioprocess = onAudio
      proc = processor
      captureNode = null
      captureMode.value = 'script'
    }

    attachStreams(collected)
  }

  /**
   * 录音中换音源。
   *
   * 只换采集这一层：音频上下文、混音节点、切段缓冲全部留着，所以时间轴不断、
   * 已录的部分不受影响，正在说话的那一段也不会被打断成两段。
   * 换不到新音源时把旧的接回去，宁可维持现状也不能让录音断掉。
   */
  async function switchSource(next: 'mic' | 'system' | 'mix'): Promise<boolean> {
    if (!isRecording.value || !mixerNode) {
      recordingSource.value = next
      return false
    }
    if (next === recordingSource.value) return true
    let fresh: MediaStream[]
    try {
      fresh = await createStreams(next)
    } catch (err) {
      ui.notify('error', '切换音源失败', err instanceof Error ? err.message : String(err))
      return false
    }
    const previous = streams
    detachStreams()
    attachStreams(fresh)
    recordingSource.value = next
    void persist()
    ui.notify('info', '已切换音源', SOURCE_LABEL[next])
    // 旧流已经在 detachStreams 里停掉了；previous 只是留个引用方便排查
    void previous
    return true
  }

  function startTimer(): void {
    stopTimer()
    timer = window.setInterval(() => {
      if (phase.value === 'paused') return
      const next = Math.round((chunkStartSec + chunkLen / TARGET_RATE) * 10) / 10
      /*
       * 只增不减。`flushChunk` 会先剪掉尾部静音再推进 `chunkStartSec`，
       * 于是「已落盘净时长 + 当前缓冲」会比上一帧小 0.4 到 0.5 秒 ——
       * 看起来像计时器卡了一下。停顿期间停住可以接受，倒退不行。
       */
      if (next > elapsed.value) elapsed.value = next
      level.value *= 0.7
    }, 200)
  }

  function stopTimer(): void {
    if (timer !== null) {
      window.clearInterval(timer)
      timer = null
    }
  }

  function pause(): void {
    if (phase.value !== 'recording') return
    phase.value = 'paused'
    // 停拾音，时间轴一起停：不把暂停期间的空隙算进纪要
    if (ctx) void ctx.suspend()
    streams.forEach((s) => s.getAudioTracks().forEach((t) => (t.enabled = false)))
  }

  async function resume(): Promise<void> {
    if (phase.value !== 'paused') return
    streams.forEach((s) => s.getAudioTracks().forEach((t) => (t.enabled = true)))
    if (ctx) await ctx.resume()
    phase.value = 'recording'
  }

  function teardownCapture(): void {
    stopTimer()
    if (captureNode) {
      // 先让处理器停下，再断开；不然它还会往主线程抛最后几块
      captureNode.port.postMessage('stop')
      captureNode.disconnect()
      captureNode = null
    }
    if (proc) {
      proc.onaudioprocess = null
      proc.disconnect()
      proc = null
    }
    sourceNodes.forEach((node) => {
      try {
        node.disconnect()
      } catch {
        // 已经断开的节点再断一次会抛
      }
    })
    sourceNodes = []
    streams.forEach((stream) => stream.getTracks().forEach((track) => track.stop()))
    streams = []
    mixerNode = null
    if (ctx) {
      void ctx.close()
      ctx = null
    }
  }

  async function stop(): Promise<void> {
    if (phase.value === 'idle' || phase.value === 'finishing') return
    phase.value = 'finishing'
    const api = bridge()
    const d = doc.value
    const id = activeId.value
    if (!api || !d || !id) return

    teardownCapture()

    // 缓冲区里剩下的最后一段
    if (chunkLen > MIN_CHUNK_SEC * TARGET_RATE) {
      const leftover = trimTrailingSilence(chunkBuf.slice(0, chunkLen))
      chunkLen = 0
      scanPos = 0
      if (leftover.length >= MIN_CHUNK_SEC * TARGET_RATE) {
        chunkSeq += 1
        const index = chunkSeq
        const startSec = chunkStartSec
        const seconds = leftover.length / TARGET_RATE
        chunkStartSec = startSec + seconds
        const wav = encodeWav({ channels: [leftover], sampleRate: TARGET_RATE })
        const rel = `audio/chunk-${pad4(index)}.wav`
        d.chunks.push({ file: rel, startSec, endSec: chunkStartSec, state: 'pending' })
        chunkCount.value = index
        pending.value += 1
        enqueue(async () => {
          await api.saveChunk(id, index, wav)
          await persist()
          // 最后这段既当原件也当送识别的那份：它已经剪过一次，没有更原始的来源了
          await recognizeChunk(index, rel, startSec, wav)
          pending.value = Math.max(0, pending.value - 1)
        })
      }
    }

    // 等识别队列跑完，再拼整段 —— 顺序反了会把还没识别的分段删掉
    await queue.catch(() => {})
    // 收尾前把纠错队列里剩下的零头发完（最多一次，失败即停）
    await drainMeetingFix()
    d.durationSec = Math.round(chunkStartSec * 10) / 10
    await finalize(d, id)
  }

  /**
   * 关窗专用：把缓冲区里最后一段写盘，然后退出，不做识别。
   *
   * 不能直接调 stop()：收尾要拼整段、跑讲话人区分，几分钟都有可能，关窗等不起。
   * 这里只保证「声音不丢」：段落标成 pending、`state` 保持 recording，
   * 下次打开走的是「录音中断」那条恢复路径。
   */
  async function suspendForClose(): Promise<void> {
    stopTimer()
    teardownCapture()
    phase.value = 'idle'

    const api = bridge()
    const d = doc.value
    const id = activeId.value
    if (!api || !d || !id) return

    if (chunkLen > MIN_CHUNK_SEC * TARGET_RATE) {
      const leftover = trimTrailingSilence(chunkBuf.slice(0, chunkLen))
      chunkLen = 0
      scanPos = 0
      if (leftover.length >= MIN_CHUNK_SEC * TARGET_RATE) {
        chunkSeq += 1
        const index = chunkSeq
        const startSec = chunkStartSec
        const seconds = leftover.length / TARGET_RATE
        chunkStartSec = startSec + seconds
        const wav = encodeWav({ channels: [leftover], sampleRate: TARGET_RATE })
        const rel = `audio/chunk-${pad4(index)}.wav`
        try {
          await api.saveChunk(id, index, wav)
          d.chunks.push({ file: rel, startSec, endSec: chunkStartSec, state: 'pending' })
        } catch {
          // 写不进去也拦不住关窗，能写的都已经写了
        }
      }
    }
    d.durationSec = Math.round(chunkStartSec * 10) / 10
    d.state = 'recording'
    await persist()
  }

  /** 收尾：拼整段 → 清分段 → 分离 → 重分段 → 标点 → 解锁 */
  async function finalize(d: MeetingDoc, id: string): Promise<void> {
    const api = bridge()
    if (!api) return

    const files = d.chunks.map((c) => c.file)
    if (files.length) {
      try {
        const merged = await api.mergeChunks(id, files)
        d.audio = merged.audio
        d.chunks = []
        d.durationSec = Math.max(d.durationSec, Math.round(merged.seconds * 10) / 10)
      } catch (err) {
        // 拼失败就保留分段：它们是整场录音唯一的副本
        ui.notify('error', '拼接录音失败，分段已保留', err instanceof Error ? err.message : String(err))
        phase.value = 'idle'
        await persist()
        return
      }
    }

    // 标点：只对纪要生效，普通字幕不加
    d.segments = punctuateCues(d.segments)

    /*
     * 收尾时用整段音频做一次讲话人校正。
     *
     * 录音中只能按段落粗分：一两秒的片段在声纹模型上几乎没有区分度（实测同人
     * 异人的余弦都在 0.82 以上），逐句聚类会把两个人拆成十四位。离线分离走的
     * 是 segmentation + 聚类，同一段音频分出 3 位，差一个量级，所以这里跑一次。
     *
     * 它的 spans 比句子还细，交给 `assignSpeakers` 与按标点切开的段落求交之后，
     * 一句话中间换人也能被切开 —— 这才是「按句区分」的正确做法。
     *
     * 耗时与音频长度成正比（一分钟约十二秒），底栏有进度与「中止区分」；
     * 不想要的话在设置里关掉「区分讲话人」。
     */
    const labelled = profiles.length > 0
    if (diarizeOn.value && d.audio) {
      finalizeStep.value = '正在校正讲话人'
      const result = await runDiarize(d, id)
      finalizeStep.value = ''
      // 离线校正失败时，录音中随录随标的标签仍然有效，不能一并作废
      d.diarized = result.ok || labelled
      if (result.ok) {
        ui.notify('info', `已区分 ${result.speakers} 位讲话人`)
      } else if (!labelled) {
        ui.notify('warning', '讲话人校正未完成', result.message)
      }
    } else {
      d.diarized = false
      d.speakerTurns = buildTurnsFromSegments(d.segments)
    }

    d.state = 'closed'
    await persist()
    await loadAudio()
    phase.value = 'idle'
    elapsed.value = d.durationSec
    duration.value = d.durationSec
    ui.notify('success', '纪要已保存', `${d.name}，${paragraphs.value.length} 段`)
  }

  /**
   * 对整段音频跑一次讲话人区分，并把用户改过的称呼按时间重叠迁到新编号上。
   *
   * 收尾与「重新区分」共用这一段，两者只差什么时候调用。
   */
  async function runDiarize(
    d: MeetingDoc,
    id: string,
  ): Promise<{ ok: boolean; speakers: number; message?: string }> {
    const engine = window.xbaos?.engine
    if (!engine) return { ok: false, speakers: 0, message: '引擎没有就绪' }
    if (!d.audio) return { ok: false, speakers: 0, message: '没有整段音频' }

    const audio = joinPath(dir.value, d.audio)
    const oldTurns = [...d.speakerTurns]
    const taskId = `meeting-diarize-${id}`
    /*
     * 整段音频跑一次分离，一小时会议在 CPU 上要几分钟。
     * 没有进度的话用户只会看到「正在区分讲话人」一直挂着，既不知道还要多久，
     * 也没法停 —— 而引擎本来就会推百分比，桥里也有 abort。
     */
    const off = window.xbaos?.engine?.onDiarizeProgress?.((msg) => {
      if (msg.taskId && msg.taskId !== taskId) return
      diarizePercent.value = msg.percent
    })
    diarizePercent.value = 0
    try {
      const result = await engine.diarize({
        taskId,
        audio,
        numSpeakers: speakerHint.value > 0 ? speakerHint.value : undefined,
        threshold: DIARIZE_THRESHOLD,
        minDurationOff: DIARIZE_MIN_SILENCE,
      })
      if (!result.ok || !result.spans?.length) {
        return { ok: false, speakers: 0, message: '这段音频里没有可分辨的人声' }
      }
      // 先做轮平滑：夹在同一位中间的极短孤岛并回去，再按重叠贴编号
      const smoothed = smoothSpeakerTurns(result.spans)
      const assigned = assignSpeakers(d.segments, smoothed.turns)
      // 碎片簇先并回相邻的主簇，再压成 0..n-1：咳嗽、呼吸不该算成一个讲话人
      const pruned = pruneSpeakerClusters(assigned.segments, smoothed.turns)
      const normalized = normalizeSpeakerIndexes(pruned.segments, pruned.turns)
      d.speakerTurns = normalized.turns
      d.segments = normalized.segments
      // 重新区分会重排编号，称呼得跟着走，否则用户改过的名字一次就白改
      d.speakers = { mapping: migrateSpeakerMapping(d.speakers?.mapping ?? {}, oldTurns, normalized.turns) }
      const actual = new Set(normalized.segments.map((s) => Number(s.speaker) || 0)).size
      return { ok: true, speakers: actual }
    } catch (err) {
      return { ok: false, speakers: 0, message: err instanceof Error ? err.message : String(err) }
    } finally {
      off?.()
      diarizePercent.value = null
    }
  }

  /** 中止正在跑的讲话人区分。引擎是独立进程，abort 之后那个请求会立刻返回 */
  async function abortDiarize(): Promise<void> {
    await window.xbaos?.engine?.abort().catch(() => {})
  }

  /** 用户主动「重新区分」：整段重跑一次，编号与称呼都会重排 */
  async function rediarize(): Promise<void> {
    const d = doc.value
    const id = activeId.value
    if (!d || !id || !d.audio || phase.value !== 'idle') return
    const ok = await confirmDestructive({
      title: '重新区分讲话人？',
      message: '会用整段音频重跑一次分析，段落按新的换人时刻重新切分。',
      detail: '正文改过的段落不会丢，称呼会按时间重叠保留；批注按时间挂着，可能落到别的段落里。',
      confirmLabel: '重新区分',
    })
    if (!ok) return

    phase.value = 'finishing'
    finalizeStep.value = '正在区分讲话人'
    try {
      const result = await runDiarize(d, id)
      if (result.ok) {
        d.diarized = true
        await persist()
        ui.notify('success', `已重新区分出 ${result.speakers} 位讲话人`)
      } else {
        ui.notify('warning', '讲话人区分未完成', result.message)
      }
    } finally {
      finalizeStep.value = ''
      phase.value = 'idle'
    }
  }

  /** 崩溃恢复：补识别剩余分段，再走一遍收尾 */
  async function finishRecovery(): Promise<void> {
    const d = doc.value
    const id = activeId.value
    const api = bridge()
    if (!d || !id || !api) return
    phase.value = 'finishing'
    const pendingChunks = d.chunks.filter((c) => c.state !== 'done')
    for (const chunk of pendingChunks) {
      const index = Number(chunk.file.replace(/\D/g, '')) || 1
      enqueue(async () => {
        await recognizeChunk(index, chunk.file, chunk.startSec)
      })
    }
    await queue.catch(() => {})
    recovery.value = null
    await finalize(d, id)
  }

  async function discardRecovery(): Promise<void> {
    const d = doc.value
    if (!d) return
    const ok = await confirmDestructive({
      title: '丢弃这次录音？',
      message: '未识别的分段会被删除，已识别的文字保留。',
      confirmLabel: '丢弃分段',
    })
    if (!ok) return
    d.chunks = []
    d.state = 'closed'
    recovery.value = null
    await persist()
  }

  /* ---------------------------------------------------------------- 音频播放 */

  function revokeAudio(): void {
    if (audioUrl.value) {
      URL.revokeObjectURL(audioUrl.value)
      audioUrl.value = ''
    }
  }

  async function loadAudio(): Promise<void> {
    const d = doc.value
    const id = activeId.value
    const api = bridge()
    revokeAudio()
    audioError.value = ''
    if (!d || !id || !api || !d.audio) return
    try {
      const abs = joinPath(dir.value, d.audio)
      const buffer = await window.xbaos?.fs.readArrayBuffer(abs)
      if (!buffer) return
      audioUrl.value = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }))
    } catch (err) {
      audioError.value = err instanceof Error ? err.message : String(err)
    }
  }

  /** 播放器由工作台组件持有；这里只负责在切换项目时收住 */
  async function stopPlayback(): Promise<void> {
    /* 组件卸载时自己会暂停，这个方法只用于「离开项目」的统一入口 */
  }

  /* ---------------------------------------------------------------- 段落与批注 */

  /**
   * 改一段的字。
   *
   * 提交时把这一段覆盖的识别段落合成一个（方案 5.2 第二层）：文本与时间归属
   * 始终一致，不需要字级 diff，也不会出现「半句话不知道属于谁」。代价是这一段
   * 从此不可再切，可接受 —— 纪要没有段内时间轴。
   */
  function updateParagraph(key: string, text: string): boolean {
    const d = doc.value
    if (!d || !canEdit.value) return false
    const target = paragraphs.value.find((p) => p.key === key)
    if (!target) return false
    const next = text.trim()
    if (!next || next === target.text) return false

    const covered = new Set(target.segmentIds)
    const firstIndex = d.segments.findIndex((s) => covered.has(s.id))
    if (firstIndex < 0) return false

    const start = Math.min(...d.segments.filter((s) => covered.has(s.id)).map((s) => s.start))
    const end = Math.max(...d.segments.filter((s) => covered.has(s.id)).map((s) => s.end))

    const merged = {
      id: target.segmentIds[0] ?? `p${Date.now()}`,
      start,
      end,
      text: next,
      speaker: target.speaker,
      edited: true,
    }
    d.segments = [
      ...d.segments.filter((s) => !covered.has(s.id)),
      merged,
    ].sort((a, b) => a.start - b.start)
    void persist()
    return true
  }

  function nextSeq(): number {
    const list = doc.value?.notes ?? []
    return list.reduce((max, note) => Math.max(max, note.seq), 0) + 1
  }

  function addTextNote(at: number, text: string): void {
    const d = doc.value
    const content = text.trim()
    if (!d || !content) return
    d.notes.push({ seq: nextSeq(), at, text: content, images: [] })
    void persist()
  }

  /** 图片：拖入 / 选择文件 / 读剪贴板 三条通道最后都走这里 */
  async function addImages(at: number, files: File[]): Promise<number> {
    const d = doc.value
    const id = activeId.value
    const api = bridge()
    if (!d || !id || !api) return 0
    let added = 0
    for (const file of files) {
      if (file.size > 20 * 1024 * 1024) {
        ui.notify('warning', '图片太大', `${file.name} 超过 20MB`)
        continue
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      const kind = sniffImage(bytes.subarray(0, 16))
      if (!kind) {
        ui.notify('warning', '不支持这种图片格式', file.name)
        continue
      }
      const size = await imageSize(bytes, kind.mime)
      const saved = await api.saveAsset(id, bytes, kind.ext)
      pushImageNote(at, saved.rel, size.width, size.height)
      added += 1
    }
    if (added) await persist()
    return added
  }

  async function addClipboardImage(at: number): Promise<boolean> {
    const api = bridge()
    const id = activeId.value
    if (!api || !id) return false
    const image = await api.clipboardImage()
    if (!image) {
      ui.notify('info', '剪贴板里没有图片')
      return false
    }
    const saved = await api.saveAsset(id, image.bytes, 'png')
    pushImageNote(at, saved.rel, image.width, image.height)
    await persist()
    return true
  }

  function pushImageNote(at: number, rel: string, w: number, h: number): void {
    const d = doc.value
    if (!d) return
    const existing = d.notes[d.notes.length - 1]
    // 同一时刻连续加的图片归到同一条批注里，最多 9 张
    if (existing && Math.abs(existing.at - at) < 0.05 && existing.images.length < 9) {
      existing.images.push({ file: rel, w, h })
      return
    }
    d.notes.push({ seq: nextSeq(), at, text: '', images: [{ file: rel, w, h }] })
  }

  /** `silent` 用在「改空后自动删除」这条路上：内容已经空了，再问一遍没有意义 */
  async function removeNote(seq: number, opts: { silent?: boolean } = {}): Promise<void> {
    const d = doc.value
    if (!d) return
    const note = d.notes.find((n) => n.seq === seq)
    if (!note) return
    if (!opts.silent) {
      const ok = await confirmDestructive({
        title: '删除这条批注？',
        message: note.images.length ? `连同 ${note.images.length} 张图片一起删除，不进回收站。` : '删除后无法恢复。',
        confirmLabel: '删除',
      })
      if (!ok) return
    }
    d.notes = d.notes.filter((n) => n.seq !== seq)
    await persist()
  }

  function updateNoteText(seq: number, text: string): void {
    const d = doc.value
    const note = d?.notes.find((n) => n.seq === seq)
    if (!d || !note) return
    note.text = text
    void persist()
  }

  async function noteImageUrl(rel: string): Promise<string> {
    const api = bridge()
    const id = activeId.value
    // 浏览器预览没有主进程，给一张内置长图占位：界面探针要靠它验卡片限高与查看器
    if (!api || !id) return DEMO_IMAGE
    try {
      return await api.readAsset(id, rel)
    } catch {
      return ''
    }
  }

  /** 批注按锚定段落分组，供界面把批注挂到段上 */
  const notesByParagraph = computed(() => {
    const map = new Map<string, MeetingNote[]>()
    const list = paragraphs.value
    if (!list.length) return map
    for (const note of [...(doc.value?.notes ?? [])].sort((a, b) => a.at - b.at || a.seq - b.seq)) {
      let hit = list.find((p) => note.at >= p.start && note.at < p.end)
      if (!hit) {
        let best = list[0]
        for (const p of list) {
          if (Math.abs(p.start - note.at) < Math.abs(best.start - note.at)) best = p
        }
        hit = best
      }
      const bucket = map.get(hit.key) ?? []
      bucket.push(note)
      map.set(hit.key, bucket)
    }
    return map
  })

  /* ---------------------------------------------------------------- 导出 */

  async function exportReport(): Promise<void> {
    const d = doc.value
    const api = bridge()
    if (!d || !api) return
    if (!paragraphs.value.length) {
      ui.notify('info', '还没有内容可以导出')
      return
    }

    const media: DocxMedia[] = []
    for (const note of d.notes) {
      for (const image of note.images) {
        const url = await noteImageUrl(image.file)
        if (!url) continue
        const prepared = await toDocxImage(url, image.file)
        if (!prepared) continue
        media.push({
          id: image.file,
          name: prepared.name,
          ext: prepared.ext,
          bytes: prepared.bytes,
          widthPx: image.w || prepared.width || 1280,
          heightPx: image.h || prepared.height || 720,
        })
      }
    }

    try {
      const data = buildMeetingReport({
        name: d.name,
        recordedAt: d.recordedAt,
        durationSec: d.durationSec,
        paragraphs: paragraphs.value,
        notes: d.notes,
        speakerName,
        summary: d.summary,
        media,
      })
      const result = await api.saveReport({ name: d.name, data })
      if (result.ok) ui.notify('success', '报告已导出', result.path)
    } catch (err) {
      ui.notify('error', '导出失败', err instanceof Error ? err.message : String(err))
    }
  }

  /* ---------------------------------------------------------------- 演示数据 */

  function loadDemoRows(): void {
    root.value = '%USERPROFILE%\\Documents\\小包听幕\\纪要'
    defaultRoot.value = root.value
    rows.value = DEMO_ROWS()
  }

  function loadDemoDoc(id: string): void {
    const demo = DEMO_DOC()
    activeId.value = id
    dir.value = '演示目录'
    doc.value = demo
    elapsed.value = demo.durationSec
    duration.value = demo.durationSec
    chunkCount.value = 0
    recovery.value = null
  }

  return {
    // 列表
    rows,
    filteredRows,
    selectedIds,
    hasSelection,
    selectedRows,
    selectRow,
    clearSelection,
    removeSelected,
    root,
    defaultRoot,
    diarizeOn,
    language,
    speakerHint,
    stats,
    setDiarize,
    setLanguage,
    setSpeakerHint,
    loadStats,
    loading,
    listQuery,
    refresh,
    changeRoot,
    removeRow,
    renameRow,
    revealRow,
    // 当前项目
    activeId,
    dir,
    doc,
    paragraphs,
    canEdit,
    speakersSettled,
    diarized,
    recovery,
    open,
    back,
    closeActive,
    speakerName,
    speakerIndexes,
    renameSpeaker,
    setParagraphSpeaker,
    // 录音
    phase,
    elapsed,
    chunkCount,
    pending,
    level,
    recordingSource,
    switchSource,
    isRecording,
    statusText,
    finalizeStep,
    diarizePercent,
    captureMode,
    aiFixBusy,
    abortDiarize,
    startRecording,
    pause,
    resume,
    stop,
    suspendForClose,
    rediarize,
    finishRecovery,
    discardRecovery,
    // 播放
    audioUrl,
    audioError,
    duration,
    stopPlayback,
    // 段落与批注
    updateParagraph,
    addTextNote,
    addImages,
    addClipboardImage,
    removeNote,
    updateNoteText,
    noteImageUrl,
    notesByParagraph,
    // 导出
    exportReport,
  }
})

/** 图片自然尺寸：解码一次，只为排版用 */
function imageSize(bytes: Uint8Array, mime: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: mime }))
    const img = new Image()
    img.onload = () => {
      resolve({ width: img.naturalWidth || 1280, height: img.naturalHeight || 720 })
      URL.revokeObjectURL(url)
    }
    img.onerror = () => {
      resolve({ width: 1280, height: 720 })
      URL.revokeObjectURL(url)
    }
    img.src = url
  })
}

function base64Bytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
}

/**
 * 把批注图片转成 Word 认的两种格式之一。
 *
 * Word 对 webp / gif / bmp 的支持随版本变化，塞进去可能打不开。统一在导出时
 * 用 canvas 转 PNG：GIF 会变成静帧，但报告里本来也动不了，静帧是可接受的代价。
 */
async function toDocxImage(
  dataUrl: string,
  rel: string,
): Promise<{ name: string; ext: 'png' | 'jpeg'; bytes: Uint8Array; width: number; height: number } | null> {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  const lower = rel.toLowerCase()
  const stem = nameOf(rel).replace(/\.[^.]+$/, '')

  if (/\.(png|jpe?g)$/.test(lower)) {
    const isJpeg = /\.jpe?g$/.test(lower)
    return {
      name: `${stem}.${isJpeg ? 'jpeg' : 'png'}`,
      ext: isJpeg ? 'jpeg' : 'png',
      bytes: base64Bytes(dataUrl.slice(comma + 1)),
      width: 0,
      height: 0,
    }
  }

  const converted = await new Promise<{ bytes: Uint8Array; width: number; height: number } | null>(
    (resolve) => {
      const img = new Image()
      img.onload = () => {
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth || 1280
        canvas.height = img.naturalHeight || 720
        const context = canvas.getContext('2d')
        if (!context) {
          resolve(null)
          return
        }
        context.drawImage(img, 0, 0)
        const png = canvas.toDataURL('image/png')
        const at = png.indexOf(',')
        resolve({
          bytes: base64Bytes(png.slice(at + 1)),
          width: canvas.width,
          height: canvas.height,
        })
      }
      img.onerror = () => resolve(null)
      img.src = dataUrl
    },
  )
  if (!converted) return null
  return { name: `${stem}.png`, ext: 'png', ...converted }
}

/* ------------------------------------------------------------------ 演示素材 */

/**
 * 演示态用的批注图片：一张 600×1400 的长图。
 *
 * 只有浏览器预览会用到（那里没有主进程，读不了项目目录里的图片）。
 * 尺寸刻意取成长条 —— 界面探针要靠它验「卡片限高 + 内部滚动」这条规则。
 */
const DEMO_IMAGE = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="1400">' +
    '<rect width="600" height="1400" fill="#2f2f2f"/>' +
    '<g fill="#3d3d3d">' +
    '<rect x="40" y="60" width="520" height="120" rx="8"/>' +
    '<rect x="40" y="220" width="520" height="120" rx="8"/>' +
    '<rect x="40" y="380" width="520" height="120" rx="8"/>' +
    '<rect x="40" y="540" width="520" height="120" rx="8"/>' +
    '<rect x="40" y="700" width="520" height="120" rx="8"/>' +
    '<rect x="40" y="860" width="520" height="120" rx="8"/>' +
    '<rect x="40" y="1020" width="520" height="120" rx="8"/>' +
    '<rect x="40" y="1180" width="520" height="120" rx="8"/>' +
    '</g></svg>',
)}`

function DEMO_ROWS(): MeetingSummary[] {
  return [
    {
      id: '2026-12-08 产品评审',
      dir: '演示目录',
      name: '2026-12-08 产品评审',
      recordedAt: Date.now() - 3600_000,
      durationSec: 2882,
      segments: 312,
      speakers: 4,
      diarized: true,
      notes: 3,
      chunks: 0,
      state: 'closed',
      hasAudio: false,
    },
    {
      id: '2026-12-05 周会',
      dir: '演示目录',
      name: '2026-12-05 周会',
      recordedAt: Date.now() - 3 * 86400_000,
      durationSec: 1512,
      segments: 168,
      speakers: 3,
      diarized: true,
      notes: 0,
      chunks: 0,
      state: 'closed',
      hasAudio: false,
    },
  ]
}

function DEMO_DOC(): MeetingDoc {
  const texts: [number, number, string, number][] = [
    [0, 6.4, '今天我们主要讨论三件事。第一是预算，第二是排期，第三是上线范围。', 0],
    [6.4, 14.2, '我先说预算这块。今年的额度比去年紧了大概两成，所以人力要重新算一遍。', 1],
    [14.2, 21.8, '预算的数字要和财务再核一遍，尤其是外包那部分的报价。', 0],
    [21.8, 30.5, '排期上我建议把验收往前挪一周。这样出了问题还有时间补，不至于卡在最后。', 1],
    [30.5, 38.0, '同意。那上线范围是不是可以先只放核心功能？剩下的放到下一个版本。', 2],
    [38.0, 46.5, '可以，但要在说明里写清楚哪些功能是后续版本才有的，避免用户误解。', 0],
  ]
  const segments = texts.map(([start, end, text, speaker], i) => ({
    id: `demo-${i}`,
    start,
    end,
    text,
    speaker,
  }))
  return {
    format: 'xbsgp',
    version: 2,
    kind: 'meeting',
    name: '2026-12-08 产品评审',
    recordedAt: Date.now() - 3600_000,
    durationSec: 46.5,
    source: 'mix',
    state: 'closed',
    // 演示态写一个占位路径：有音频才可能出现「重新区分讲话人」，按钮的显隐要能验到
    audio: 'audio/full.wav',
    chunks: [],
    segments,
    speakerTurns: [],
    diarized: true,
    paragraph: { maxChars: DEFAULT_MAX_CHARS },
    notes: [
      { seq: 1, at: 6.4, text: '预算的数字和财务再核一遍，外包报价单独列。', images: [] },
      {
        seq: 2,
        at: 21.8,
        text: '排期要出甘特图。',
        images: [{ file: 'demo-note.svg', w: 600, h: 1400 }],
      },
    ],
    summary: '预算收紧约两成，人力重新核算；排期把验收前移一周；上线先放核心功能，其余排到下个版本。',
    speakers: { mapping: { 0: '主持', 1: '张工', 2: '李工' } },
  }
}
