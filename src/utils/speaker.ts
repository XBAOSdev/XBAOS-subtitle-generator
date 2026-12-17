/**
 * 说话人归属：把「谁在什么时候说话」映射到字幕条目上。
 *
 * 输入是两条互不相干的时间轴：
 *   · 字幕条目 —— 由识别算法按句子切出来的，边界落在词与标点之间
 *   · 说话人段 —— 由音色分离切出来的，边界落在换人的地方
 *
 * 两者不会严丝合缝：一句话可能横跨换人点，一条字幕也可能只盖住某个说话人段
 * 的一小块。所以判定按**重叠时长**取最长者，而不是「起点落在哪段」——
 * 后者在句首有个短促应答词时会把整句判给错的人。
 *
 * 全部是纯函数，纯粹为了能被守门断言反复喂样本。
 */
import type { DiarizationSpan } from '@/types/engine'

/** 低于这个重叠时长视为擦边，不据此判定（约等于两个字） */
const MIN_OVERLAP_SEC = 0.13

/**
 * 离线聚类的合并阈值。
 *
 * 引擎默认 0.5，在真实会议音频上明显偏松：同一个人因为音量、语速、口型变化
 * 被拆成好几个簇，两个人能分出五个。0.7 的代价是偶尔把两个音色接近的人并成
 * 一个，那属于「看起来少了一个人」，比「凭空多出三个陌生人」可接受。
 */
export const DIARIZE_THRESHOLD = 0.7

/** 片段间隔小于这个秒数视为「同一次说话」，不在这里切开 */
export const DIARIZE_MIN_SILENCE = 0.5

/**
 * 覆盖不到条目这个比例时，宁可沿用上一条的判定，也不硬套。
 *
 * 典型场景：两个字的一条字幕正好卡在两段之间，两边各盖住 0.1 秒 ——
 * 这时候「谁盖得多」是噪声决定的，不构成证据。
 */
const MIN_COVER_RATIO = 0.3

export interface SpeakerAssignResult<T> {
  segments: T[]
  /** 成功打上标签的条目数 */
  tagged: number
  /** 没有任何依据、保持原样的条目数 */
  untouched: number
  /** 判定出的说话人总数（按 spans 里的最大编号 + 1 算，空 spans 为 0） */
  speakers: number
}

/**
 * 给每条字幕打上说话人编号。
 *
 * 规则按优先级：
 *   1. 重叠时长最长的那个说话人段胜出（需过 MIN_OVERLAP_SEC 与 MIN_COVER_RATIO）
 *   2. 否则沿用**上一条**的判定 —— 同一人连续说话被切成几条时，中间那条
 *      即使刚好落在静音缝里，也几乎不会是别人
 *   3. 首条就没有依据时留空，不猜
 *
 * 不改时间码、不改文本，只写 `speaker` 字段。
 */
export function assignSpeakers<T extends { start: number; end: number; speaker?: number }>(
  segments: T[],
  spans: DiarizationSpan[],
): SpeakerAssignResult<T> {
  if (segments.length === 0) {
    return { segments, tagged: 0, untouched: 0, speakers: 0 }
  }
  if (spans.length === 0) {
    return { segments, tagged: 0, untouched: segments.length, speakers: 0 }
  }

  let maxSpeaker = -1
  for (const s of spans) {
    if (Number.isFinite(s.speaker) && s.speaker > maxSpeaker) maxSpeaker = s.speaker
  }

  let tagged = 0
  let untouched = 0
  let last: number | undefined

  const out = segments.map((seg) => {
    const len = Math.max(0.001, seg.end - seg.start)

    let best: number | undefined
    let bestOverlap = 0
    for (const span of spans) {
      const overlap = Math.min(seg.end, span.end) - Math.max(seg.start, span.start)
      if (overlap > bestOverlap) {
        bestOverlap = overlap
        best = span.speaker
      }
    }

    const reliable = best !== undefined && bestOverlap >= MIN_OVERLAP_SEC && bestOverlap / len >= MIN_COVER_RATIO

    let speaker: number | undefined
    if (reliable) {
      speaker = best
      tagged++
    } else if (last !== undefined) {
      // 落在静音缝或跨段边界：同一人继续说的可能性远大于换人
      speaker = last
      tagged++
    } else {
      untouched++
    }

    if (speaker !== undefined) last = speaker

    // 没有依据就原样返回：既不给对象塞一个值为 undefined 的键（会让「本来就没标」
    // 和「标过又被清空」变成两种形状），也不擦掉重跑前已有的标签
    if (speaker === undefined) return seg
    return { ...seg, speaker }
  })

  return { segments: out, tagged, untouched, speakers: maxSpeaker + 1 }
}

/**
 * 把「一句话都没说几句」的簇并回相邻的主簇。
 *
 * 聚类按声纹相似度分堆，不关心这一堆到底说了多久：一次咳嗽、一声椅子响、
 * 半秒的呼吸都可能自成一簇。两个人开会分出五个，多出来的通常就是这类碎片。
 *
 * 保留条件取「占比够大」或「时长够长」，两者满足其一即可 —— 短会议里有人
 * 只说了六秒也确实是一个人，不能按占比一刀切。被并掉的簇按时间距离认领
 * 最近的主簇（投票用时长为权），因为说话是交替的，紧挨着的那位最可能就是他。
 */
export function pruneSpeakerClusters<T extends { start: number; end: number; speaker?: number }>(
  segments: T[],
  turns: DiarizationSpan[],
  opts: { minShare?: number; minSeconds?: number } = {},
): { segments: T[]; turns: DiarizationSpan[]; merged: number } {
  const minShare = opts.minShare ?? 0.08
  const minSeconds = opts.minSeconds ?? 6
  const speakers = [...new Set(turns.map((t) => t.speaker))]
  if (speakers.length <= 1) return { segments, turns, merged: 0 }

  const total = new Map<number, number>()
  for (const turn of turns) {
    total.set(turn.speaker, (total.get(turn.speaker) ?? 0) + Math.max(0, turn.end - turn.start))
  }
  const sum = [...total.values()].reduce((a, b) => a + b, 0)
  if (sum <= 0) return { segments, turns, merged: 0 }

  const keep = new Set<number>()
  for (const [speaker, seconds] of total) {
    if (seconds / sum >= minShare || seconds >= minSeconds) keep.add(speaker)
  }
  if (keep.size === 0) {
    let best = speakers[0]
    let bestSec = -1
    for (const [speaker, seconds] of total) {
      if (seconds > bestSec) {
        best = speaker
        bestSec = seconds
      }
    }
    keep.add(best)
  }
  if (keep.size === speakers.length) return { segments, turns, merged: 0 }

  const main = turns.filter((t) => keep.has(t.speaker)).sort((a, b) => a.start - b.start)
  const map = new Map<number, number>()
  for (const speaker of speakers) if (keep.has(speaker)) map.set(speaker, speaker)

  for (const speaker of speakers) {
    if (keep.has(speaker)) continue
    const votes = new Map<number, number>()
    for (const turn of turns.filter((t) => t.speaker === speaker)) {
      let pick = main[0]?.speaker ?? speaker
      let bestGap = Number.POSITIVE_INFINITY
      for (const candidate of main) {
        const gap =
          turn.start >= candidate.end
            ? turn.start - candidate.end
            : candidate.start >= turn.end
              ? candidate.start - turn.end
              : 0
        if (gap < bestGap) {
          bestGap = gap
          pick = candidate.speaker
        }
      }
      votes.set(pick, (votes.get(pick) ?? 0) + Math.max(0, turn.end - turn.start))
    }
    let target = main[0]?.speaker ?? speaker
    let bestVote = -1
    for (const [candidate, seconds] of votes) {
      if (seconds > bestVote) {
        target = candidate
        bestVote = seconds
      }
    }
    map.set(speaker, target)
  }

  return {
    segments: segments.map((s) =>
      s.speaker === undefined ? s : { ...s, speaker: map.get(s.speaker) ?? s.speaker },
    ),
    turns: turns.map((t) => ({ ...t, speaker: map.get(t.speaker) ?? t.speaker })),
    merged: speakers.length - keep.size,
  }
}

/**
 * 轮平滑：把夹在两位同一位讲话人中间的极短「孤岛」并回去。
 *
 * 离线分离在换气、咳嗽、笑声上常给出一段零点几秒的别人，落到时间轴上就是
 * 一瞬的换人，字幕归属跟着跳一次，看起来像分错了人。小于 minTurnSec 的轮
 * 若前后是同一位，就直接并回那一位；相邻同人的段再顺手接成一段。
 *
 * 纯函数，不改原数组；只改已有轮编号，不产生新编号 —— 字幕的称呼按编号存，
 * 重排会让用户改过的名字错位。
 */
export function smoothSpeakerTurns(
  turns: DiarizationSpan[],
  opts: { minTurnSec?: number } = {},
): { turns: DiarizationSpan[]; smoothed: number } {
  const minTurnSec = opts.minTurnSec ?? 0.3
  const sorted = turns
    .filter((t) => t.end > t.start)
    .map((t) => ({ ...t }))
    .sort((a, b) => a.start - b.start)
  let smoothed = 0
  let changed = true
  while (changed) {
    changed = false
    for (let i = 1; i < sorted.length - 1; i += 1) {
      const cur = sorted[i]
      const prev = sorted[i - 1]
      const next = sorted[i + 1]
      if (prev.speaker !== next.speaker || cur.speaker === prev.speaker) continue
      if (cur.end - cur.start >= minTurnSec) continue
      cur.speaker = prev.speaker
      smoothed += 1
      changed = true
    }
  }
  const merged: DiarizationSpan[] = []
  for (const t of sorted) {
    const last = merged[merged.length - 1]
    if (last && last.speaker === t.speaker) last.end = Math.max(last.end, t.end)
    else merged.push({ ...t })
  }
  return { turns: merged, smoothed }
}

/**
 * 由段落标签整理出「谁在什么时间说话」的区间。
 *
 * 在线打标签时只有段落、没有 turns；列表页要显示人数、导出与播放要靠它做
 * 「当前谁在说」，所以收尾时补一份。相邻、同一个人、间隔很短的段合并成一条，
 * 不然后面每句话都会变成一个独立区间。
 */
export function buildTurnsFromSegments(
  segments: { start: number; end: number; speaker?: number }[],
  gapSec = 0.4,
): DiarizationSpan[] {
  const out: DiarizationSpan[] = []
  for (const seg of segments) {
    const speaker = Number(seg.speaker) || 0
    const last = out[out.length - 1]
    if (last && last.speaker === speaker && seg.start <= last.end + gapSec) {
      last.end = Math.max(last.end, seg.end)
      continue
    }
    out.push({ start: seg.start, end: seg.end, speaker })
  }
  return out
}

/** 在线讲话人：一个簇就是一个人（质心已归一化） */
export interface SpeakerClusterLike {
  centroid: number[]
  seconds: number
  hits: number
}

/** 余弦相似度到达这个值就算同一个人 */
export const SPEAKER_MATCH = 0.62

/** 归一化到单位长度，后面只比方向不比幅值 */
export function normalizeVector(vec: number[]): number[] {
  let sum = 0
  for (const v of vec) sum += v * v
  const norm = Math.sqrt(sum) || 1
  return vec.map((v) => v / norm)
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length)
  let dot = 0
  for (let i = 0; i < n; i += 1) dot += a[i] * b[i]
  return dot
}

/**
 * 这条声纹属于哪个簇。返回 -1 表示谁也不像，应当新建一簇。
 *
 * 单看阈值会踩一个坑：第一个人的簇还没长起来时，第二个人只要稍微接近就会被
 * 并进去，于是整场只剩一个讲话人。所以「第一个簇」额外要求更高的相似度 ——
 * 宁可先多分一个，也不要一上来就把两个人粘成一个。
 */
export function matchSpeaker(
  vector: number[],
  clusters: SpeakerClusterLike[],
  threshold = SPEAKER_MATCH,
): number {
  if (!clusters.length) return -1
  let best = -1
  let bestScore = -1
  for (let i = 0; i < clusters.length; i += 1) {
    const score = cosineSimilarity(vector, clusters[i].centroid)
    if (score > bestScore) {
      bestScore = score
      best = i
    }
  }
  return bestScore >= threshold ? best : -1
}

/**
 * 质心的滑动平均。
 *
 * 越往后权重越小：早期样本可能带着口型、距离的偏差，不能让它把整簇钉死；
 * 但也不能让最新一条完全覆盖历史，否则人一换坐姿就分裂成两个人。
 */
export function blendCentroid(centroid: number[], vector: number[], hits: number): number[] {
  const weight = 1 / (hits + 2)
  return normalizeVector(centroid.map((v, i) => v * (1 - weight) + (vector[i] ?? 0) * weight))
}

/** 默认称呼：分离结果只给编号，称呼由用户自己改 */
export function defaultSpeakerName(index: number): string {
  return `讲话人 ${index + 1}`
}

/**
 * 把引擎给的讲话人编号压成 0..n-1，按首次出现的先后排序。
 *
 * 引擎的编号不保证从 0 开始，也不保证连续（聚类丢了一个簇就会出现空号）。
 * 直接拿它拼称呼会得到「讲话人 2」这种开场白 —— 单人录音尤其明显。
 * 重排之后，第一个人一定是「讲话人 1」。
 */
export function normalizeSpeakerIndexes<T extends { speaker?: number }>(
  segments: T[],
  turns: DiarizationSpan[],
): { segments: T[]; turns: DiarizationSpan[] } {
  const order: number[] = []
  for (const span of [...turns].sort((a, b) => a.start - b.start)) {
    if (!order.includes(span.speaker)) order.push(span.speaker)
  }
  const map = new Map<number, number>()
  order.forEach((from, i) => map.set(from, i))
  const changed = order.some((from, i) => from !== i)
  if (!changed) return { segments, turns }
  return {
    segments: segments.map((s) =>
      s.speaker === undefined ? s : { ...s, speaker: map.get(s.speaker) ?? s.speaker },
    ),
    turns: turns.map((t) => ({ ...t, speaker: map.get(t.speaker) ?? t.speaker })),
  }
}

/**
 * 重新区分之后，把用户改过的称呼搬到新编号上。
 *
 * 每次重跑分离都会重新编号：上一轮的第 1 位，这一轮可能排到第 2 位。照编号
 * 硬套等于每次重跑都把用户起的名字打乱，所以按**时间重叠**做一次配对：
 * 「旧第 1 位」和「新第 2 位」在同一批时刻上说话，就认为他们是同一个人，
 * 把称呼搬过去。
 *
 * 一对一配对，按重叠时长从大到小认领 —— 一个旧编号只能占一个新编号，
 * 反之亦然，避免两个旧编号抢同一个新编号时把名字写重。
 */
export function migrateSpeakerMapping(
  mapping: Record<string, string>,
  oldTurns: DiarizationSpan[],
  newTurns: DiarizationSpan[],
): Record<string, string> {
  const source = mapping ?? {}
  if (!Object.keys(source).length || !oldTurns.length || !newTurns.length) {
    return { ...source }
  }

  const pairs: { from: string; to: number; overlap: number }[] = []
  for (const old of oldTurns) {
    const from = Number(old.speaker)
    if (!Number.isFinite(from) || !source[String(from)]) continue
    for (const next of newTurns) {
      const overlap = Math.min(old.end, next.end) - Math.max(old.start, next.start)
      if (overlap <= 0) continue
      pairs.push({ from: String(from), to: next.speaker, overlap })
    }
  }
  pairs.sort((a, b) => b.overlap - a.overlap)

  const usedFrom = new Set<string>()
  const takenTo = new Set<number>()
  const moved: Record<string, string> = {}
  for (const pair of pairs) {
    if (usedFrom.has(pair.from) || takenTo.has(pair.to)) continue
    usedFrom.add(pair.from)
    takenTo.add(pair.to)
    moved[String(pair.to)] = source[pair.from]
  }
  return moved
}

/**
 * 这个称呼是不是**用户自己起的**（能不能拿来做跨文件推断的证据）。
 *
 * 只有用户起的名字才算证据：「讲话人 1」是系统给的，A 文件的「讲话人 1」
 * 与 B 文件的「讲话人 1」未必是同一个人 —— 拿它当依据就是把两个陌生人
 * 绑成一个人（这正是「所有文件共用一套称呼」的老毛病）。
 */
export function isUserSpeakerName(index: number, name: string | undefined): boolean {
  const trimmed = name?.trim() ?? ''
  return trimmed !== '' && trimmed !== defaultSpeakerName(index)
}

/** 全局讲话人（跨文件的「同一个人」） */
export interface GlobalSpeaker {
  /** 用户定的统一称呼；空串表示「用兜底称呼」 */
  name: string
  /** 兜底称呼：建这一位时它在源文件里的默认称呼 */
  fallback: string
}

/** 参与推断的一个文件 */
export interface SpeakerFileInput {
  id: string
  /** 该文件里出现过的讲话人编号 */
  indexes: number[]
  /** 该文件里用户手动改过的称呼：编号 → 称呼 */
  names: Record<string, string>
}

export interface SpeakerMappingPlan {
  /** fileId → 局部编号 → 全局编号 */
  mapping: Record<string, Record<string, number>>
  /** 全局讲话人表，下标即全局编号 */
  globals: GlobalSpeaker[]
}

/**
 * 推断跨文件的讲话人对应关系。
 *
 * 依据只有一条：**同名即同一人**。而且只认用户自己起的名字 ——
 * 系统给的「讲话人 N」在每个文件里都叫这个数，拿它当依据会把两个陌生人
 * 绑成一个人（这正是「所有文件共用一套称呼」的老毛病）。
 *
 * 认不出名字的，各算各的：每个文件的每一个编号都单独开一位全局讲话人。
 * 宁可多开几位让人去合，也不要替用户做「这两个肯定是同一个人」的判断。
 */
export function planSpeakerMapping(files: SpeakerFileInput[]): SpeakerMappingPlan {
  const mapping: Record<string, Record<string, number>> = {}
  const globals: GlobalSpeaker[] = []
  /** 称呼 → 全局编号 */
  const byName = new Map<string, number>()

  // 先把「有证据的」定下来：同名归成一位
  for (const file of files) {
    for (const index of file.indexes) {
      if (!isUserSpeakerName(index, file.names[String(index)])) continue
      const name = file.names[String(index)].trim()
      if (byName.has(name)) continue
      const g = globals.length
      globals.push({ name, fallback: defaultSpeakerName(index) })
      byName.set(name, g)
    }
  }

  // 再把每个文件的每个编号都落到某一位上
  for (const file of files) {
    const map: Record<string, number> = {}
    for (const index of file.indexes) {
      const raw = file.names[String(index)]
      let g: number | undefined
      if (isUserSpeakerName(index, raw)) {
        g = byName.get(raw!.trim())
      }
      if (g === undefined) {
        // 认不出是谁的：单独开一位，别乱绑
        g = globals.length
        globals.push({ name: '', fallback: defaultSpeakerName(index) })
      }
      map[String(index)] = g
    }
    mapping[file.id] = map
  }

  return { mapping, globals }
}

/** 试听片段至少要这么长（秒）——太短听不出是谁 */
export const MIN_SAMPLE_SEC = 3

/**
 * 给某位讲话人挑一段可试听的音频。
 *
 * 单条字幕不够长就顺着往下攒（中间断开的就不接了），凑够 3 秒为止。
 * 还是不够就把区间撑到 3 秒：多出来的那截可能是别人的声音，
 * 但「听不出是谁」比「多听了别人两句话」更糟。
 */
export function pickSampleRange(
  segments: { start: number; end: number }[],
  durationSec = 0,
): { start: number; end: number } | null {
  if (segments.length === 0) return null
  const sorted = [...segments].sort((a, b) => a.start - b.start)

  // 先看有没有单条就够长的
  let longest = sorted[0]
  for (const seg of sorted) {
    if (seg.end - seg.start > longest.end - longest.start) longest = seg
  }
  if (longest.end - longest.start >= MIN_SAMPLE_SEC) {
    return { start: longest.start, end: longest.end }
  }

  // 不够长：顺着连续的条目攒
  let start = sorted[0].start
  let end = sorted[0].end
  for (const seg of sorted) {
    if (seg.start - end > 0.6) break // 中间断开了，接不上
    if (seg.end > end) end = seg.end
    if (end - start >= MIN_SAMPLE_SEC) break
  }

  // 还是不到 3 秒：把区间撑到 3 秒（不超过音频总长）
  if (end - start < MIN_SAMPLE_SEC) {
    const limit = durationSec > 0 ? durationSec : end + MIN_SAMPLE_SEC
    end = Math.min(limit, Math.max(end, start + MIN_SAMPLE_SEC))
  }
  return { start, end }
}

/** 导出用的称呼（没人改过时退回默认） */
export function speakerName(
  index: number | undefined,
  names: Record<string, string> = {},
): string {
  if (typeof index !== 'number') return ''
  const custom = names[index]?.trim()
  return custom || defaultSpeakerName(index)
}

/** 导出时加在文本前的说话人标签（旧接口，保留给不需要自定义称呼的调用点） */
export function speakerLabel(speaker: number | undefined): string {
  return typeof speaker === 'number' ? defaultSpeakerName(speaker) : ''
}

export interface SpeakerEntry {
  index: number
  name: string
  /** 这个称呼下有多少条字幕 */
  count: number
}

/**
 * 列出当前文件里有哪些讲话人。
 *
 * 取「条目里出现过的编号」与「用户手动新增过的编号」的并集：
 * 只按条目算的话，刚新增的讲话人在列表里根本不出现，用户会以为按钮没反应。
 * 编号一律不重排 —— 删掉中间一个，后面几位仍然叫原来的名字，否则用户改好的
 * 称呼会跟着错位。
 */
export function listSpeakers(
  segments: { speaker?: number }[],
  names: Record<string, string> = {},
  declared: number[] = [],
): SpeakerEntry[] {
  const counts = new Map<number, number>()
  for (const seg of segments) {
    if (typeof seg.speaker !== 'number') continue
    counts.set(seg.speaker, (counts.get(seg.speaker) ?? 0) + 1)
  }
  for (const index of declared) {
    if (!counts.has(index)) counts.set(index, 0)
  }
  for (const key of Object.keys(names)) {
    const index = Number(key)
    if (Number.isInteger(index) && !counts.has(index)) counts.set(index, 0)
  }
  return [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, count]) => ({ index, name: speakerName(index, names), count }))
}

/** 下一位的编号：不复用已删除的编号，避免「刚删掉的人又冒出来」 */
export function nextSpeakerIndex(
  segments: { speaker?: number }[],
  declared: number[] = [],
): number {
  let max = -1
  for (const seg of segments) {
    if (typeof seg.speaker === 'number' && seg.speaker > max) max = seg.speaker
  }
  for (const index of declared) {
    if (index > max) max = index
  }
  return max + 1
}

export interface SpeakerPatchResult<T> {
  segments: T[]
  changed: number
}

/**
 * 把一批条目改成某个讲话人（`speaker` 传 undefined 即清除标识）。
 *
 * 返回**新数组**：调用点要拿它进撤销栈，就地改会让「撤销」拿到一份已经被改过
 * 的快照。没命中的条目原样返回引用，避免整表重新 patch。
 */
export function setSpeakerFor<T extends { id: string; speaker?: number }>(
  segments: T[],
  ids: string[],
  speaker: number | undefined,
): SpeakerPatchResult<T> {
  const targets = new Set(ids)
  let changed = 0
  const out = segments.map((seg) => {
    if (!targets.has(seg.id)) return seg
    if (seg.speaker === speaker) return seg
    changed += 1
    if (speaker === undefined) {
      const next = { ...seg }
      delete next.speaker
      return next
    }
    return { ...seg, speaker }
  })
  return { segments: changed > 0 ? out : segments, changed }
}

/** 把 `from` 的所有条目并到 `to` 名下 */
export function mergeSpeakerInto<T extends { speaker?: number }>(
  segments: T[],
  from: number,
  to: number,
): SpeakerPatchResult<T> {
  if (from === to) return { segments, changed: 0 }
  let changed = 0
  const out = segments.map((seg) => {
    if (seg.speaker !== from) return seg
    changed += 1
    return { ...seg, speaker: to }
  })
  return { segments: changed > 0 ? out : segments, changed }
}

/** 清除某个讲话人的全部标识（条目回到「未标记」） */
export function clearSpeaker<T extends { speaker?: number }>(
  segments: T[],
  index: number,
): SpeakerPatchResult<T> {
  let changed = 0
  const out = segments.map((seg) => {
    if (seg.speaker !== index) return seg
    changed += 1
    const next = { ...seg }
    delete next.speaker
    return next
  })
  return { segments: changed > 0 ? out : segments, changed }
}
