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
import type { MeetingDoc, MeetingNote, MeetingSummary } from '@/types/meeting'
import {
  DEFAULT_MAX_CHARS,
  deriveParagraphs,
  type Paragraph,
} from '@/utils/paragraphs'
import { punctuateCues } from '@/utils/punct'
import { assignSpeakers } from '@/utils/speaker'
import { encodeWav } from '@/utils/wav'
import { joinPath, nameOf } from '@/utils/path'
import { confirmDestructive } from '@/utils/confirm'
import { buildMeetingReport } from '@/utils/docx/report'
import { sniffImage } from '@/utils/image'
import type { DocxMedia } from '@/utils/docx/docx'
import { useUiStore } from '@/stores/ui'
import { useSettingsStore } from '@/stores/settings'

/* ------------------------------------------------------------------ 常量 */

/** 采集统一到 16k 单声道：一小时约 115MB，且引擎本来就要 16k */
const TARGET_RATE = 16000
/** VAD 帧长（30ms） */
const FRAME = 480
/** 连续静音超过这个长度就切段 */
const SILENCE_CUT_SEC = 0.4
/** 强制切段的硬上限：连说不停也要落盘，否则崩溃时丢得太多 */
const MAX_CHUNK_SEC = 90
/** 太短的段不送识别（咳嗽、关门声） */
const MIN_CHUNK_SEC = 0.6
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
  const loading = ref(false)
  const listQuery = ref('')

  const filteredRows = computed(() => {
    const q = listQuery.value.trim().toLowerCase()
    if (!q) return rows.value
    return rows.value.filter((row) => row.name.toLowerCase().includes(q))
  })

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

  function speakerName(index: number): string {
    const map = doc.value?.speakers?.mapping ?? {}
    const named = map[String(index)]
    return named && named.trim() ? named.trim() : `讲话人 ${index + 1}`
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

  const isRecording = computed(() => phase.value === 'recording' || phase.value === 'paused')
  const statusText = computed(() => {
    if (phase.value === 'finishing') return '正在收尾'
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
  let chunkBuf = new Float32Array(TARGET_RATE * 30)
  let chunkLen = 0
  let scanPos = 0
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
      return
    }
    loading.value = true
    try {
      const result = await api.list()
      rows.value = result.rows
      root.value = result.root
      const info = await api.root()
      defaultRoot.value = info.defaultRoot
    } catch (err) {
      ui.notify('error', '读取纪要失败', err instanceof Error ? err.message : String(err))
    } finally {
      loading.value = false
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
    if (isRecording.value || phase.value === 'finishing') {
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

  function onAudio(event: AudioProcessingEvent): void {
    const input = event.inputBuffer
    const frames = input.length
    const left = input.getChannelData(0)
    const right = input.numberOfChannels > 1 ? input.getChannelData(1) : null
    const mono = new Float32Array(frames)
    for (let i = 0; i < frames; i += 1) {
      mono[i] = right ? (left[i] + right[i]) * 0.5 : left[i]
    }
    pushSamples(mono)

    // ---- VAD 扫描
    while (chunkLen - scanPos >= FRAME) {
      const rms = frameRms(scanPos)
      level.value = Math.max(level.value * 0.8, Math.min(1, rms * 12))
      const speaking = rms > Math.max(0.006, noiseFloor * 3)
      if (!speaking) noiseFloor = Math.max(0.0008, noiseFloor * 0.98 + rms * 0.02)

      if (speaking) {
        silenceSec = 0
      } else if (chunkLen > FRAME * 8) {
        silenceSec += FRAME / TARGET_RATE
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
    // 切掉尾部静音，只把真正说过话的部分落盘
    const cutSec = Math.min(totalSec, Math.max(MIN_CHUNK_SEC, totalSec - SILENCE_CUT_SEC))
    const cutSamples = Math.min(chunkLen, Math.floor(cutSec * TARGET_RATE))
    if (cutSamples < MIN_CHUNK_SEC * TARGET_RATE) return

    const raw = takePrefix(cutSamples)
    const trimmed = trimTrailingSilence(raw)
    if (trimmed.length < MIN_CHUNK_SEC * TARGET_RATE) return

    chunkSeq += 1
    const index = chunkSeq
    const startSec = chunkStartSec
    const seconds = trimmed.length / TARGET_RATE
    chunkStartSec = startSec + seconds

    const wav = encodeWav({ channels: [trimmed], sampleRate: TARGET_RATE })
    const rel = `audio/chunk-${pad4(index)}.wav`
    const d = doc.value
    if (d) {
      d.chunks.push({ file: rel, startSec, endSec: chunkStartSec, state: 'pending' })
    }
    chunkCount.value = index

    // 静音计数与扫描位置都随切段归零
    silenceSec = 0
    scanPos = Math.min(scanPos, chunkLen)

    pending.value += 1
    enqueue(async () => {
      const api = bridge()
      const id = activeId.value
      if (!api || !id) return
      await api.saveChunk(id, index, wav)
      await persist()
      await recognizeChunk(index, rel, startSec)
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

  async function recognizeChunk(index: number, rel: string, startSec: number): Promise<void> {
    const engine = window.xbaos?.engine
    const d = doc.value
    if (!engine || !d) return
    if (!(await ensureModel())) return

    const audio = joinPath(dir.value, rel)
    const result = await engine.transcribe({
      taskId: `meeting-${activeId.value}-${index}`,
      audio,
      model: settings.modelFile || undefined,
      arch: settings.arch,
      language: settings.language,
    })
    if (!result.ok && !result.segments?.length) {
      throw new Error(result.message || '引擎没有返回内容')
    }

    const segments = (result.segments ?? [])
      .map((seg, i) => ({
        id: `${rel}#${i}`,
        start: Number((seg.start + startSec).toFixed(3)),
        end: Number((seg.end + startSec).toFixed(3)),
        text: (seg.text ?? '').trim(),
        speaker: 0,
      }))
      .filter((seg) => seg.text && seg.end > seg.start)

    if (segments.length) {
      d.segments.push(...segments)
      d.segments.sort((a, b) => a.start - b.start)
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

  async function openStream(source: 'mic' | 'system' | 'mix'): Promise<void> {
    const md = navigator.mediaDevices
    if (!md) throw new Error('这台机器没有可用的音频采集接口')
    const collected: MediaStream[] = []

    if (source === 'mic' || source === 'mix') {
      const mic = await md.getUserMedia({
        audio: { channelCount: 2, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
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

    const audioCtx = new AudioContext({ sampleRate: TARGET_RATE })
    await audioCtx.resume()
    const mixer = audioCtx.createGain()
    mixer.gain.value = 1

    for (const stream of collected) {
      const node = audioCtx.createMediaStreamSource(stream)
      node.connect(mixer)
    }

    const processor = audioCtx.createScriptProcessor(4096, 2, 1)
    processor.channelCount = 2
    processor.channelCountMode = 'explicit'
    processor.channelInterpretation = 'speakers'
    mixer.connect(processor)
    // ScriptProcessor 只有连到 destination 才会被拉数据；经 0 增益转一道，别出声
    const mute = audioCtx.createGain()
    mute.gain.value = 0
    processor.connect(mute)
    mute.connect(audioCtx.destination)

    processor.onaudioprocess = onAudio

    ctx = audioCtx
    proc = processor
    streams = collected
  }

  function startTimer(): void {
    stopTimer()
    timer = window.setInterval(() => {
      if (phase.value === 'paused') return
      elapsed.value = Math.round((chunkStartSec + chunkLen / TARGET_RATE) * 10) / 10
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
    if (proc) {
      proc.onaudioprocess = null
      proc.disconnect()
      proc = null
    }
    streams.forEach((stream) => stream.getTracks().forEach((track) => track.stop()))
    streams = []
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
          await recognizeChunk(index, rel, startSec)
          pending.value = Math.max(0, pending.value - 1)
        })
      }
    }

    // 等识别队列跑完，再拼整段 —— 顺序反了会把还没识别的分段删掉
    await queue.catch(() => {})
    d.durationSec = Math.round(chunkStartSec * 10) / 10
    await finalize(d, id)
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

    if (settings.speakerDiarization && d.audio) {
      try {
        const engine = window.xbaos?.engine
        if (engine) {
          const audio = joinPath(dir.value, d.audio)
          const result = await engine.diarize({ taskId: `meeting-diarize-${id}`, audio })
          if (result.ok && result.spans?.length) {
            const assigned = assignSpeakers(d.segments, result.spans)
            d.segments = assigned.segments
            d.speakerTurns = result.spans
          }
        }
      } catch (err) {
        ui.notify('warning', '讲话人分离未完成', err instanceof Error ? err.message : String(err))
      }
    }

    d.state = 'closed'
    await persist()
    await loadAudio()
    phase.value = 'idle'
    elapsed.value = d.durationSec
    duration.value = d.durationSec
    ui.notify('success', '纪要已保存', `${d.name} · ${paragraphs.value.length} 段`)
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

  async function removeNote(seq: number): Promise<void> {
    const d = doc.value
    if (!d) return
    const note = d.notes.find((n) => n.seq === seq)
    if (!note) return
    const ok = await confirmDestructive({
      title: '删除这条批注？',
      message: note.images.length ? `连同 ${note.images.length} 张图片一起删除，不进回收站。` : '删除后无法恢复。',
      confirmLabel: '删除',
    })
    if (!ok) return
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
    if (!api || !id) return ''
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
    root,
    defaultRoot,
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
    recovery,
    open,
    back,
    closeActive,
    speakerName,
    renameSpeaker,
    // 录音
    phase,
    elapsed,
    chunkCount,
    pending,
    level,
    recordingSource,
    isRecording,
    statusText,
    startRecording,
    pause,
    resume,
    stop,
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
    audio: '',
    chunks: [],
    segments,
    speakerTurns: [],
    paragraph: { maxChars: DEFAULT_MAX_CHARS },
    notes: [
      { seq: 1, at: 6.4, text: '预算的数字和财务再核一遍，外包报价单独列。', images: [] },
      { seq: 2, at: 21.8, text: '排期要出甘特图。', images: [] },
    ],
    summary: '预算收紧约两成，人力重新核算；排期把验收前移一周；上线先放核心功能，其余排到下个版本。',
    speakers: { mapping: { 0: '主持', 1: '张工', 2: '李工' } },
  }
}
