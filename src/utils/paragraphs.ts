/**
 * 把识别段落（cue）派生成纪要的阅读单位（段落）。
 *
 * 段落**不落盘**：它只由 `segments` + `speakerTurns` + 段落字数上限算出来。
 * 这样「重新分段」不是搬字，而是重新分组 —— 一个字都不会丢，也不用做 diff。
 *
 * 两步，与方案 4.2 一致：
 *   ① 切：用说话人换人时刻把跨人的 cue 切开
 *   ② 并：同一人连续、累计字数不超上限、段间静音够短，就并成一段
 *
 * 切开的文本按时间比例分配。引擎没有字级时间戳，比例是唯一能做到的近似；
 * 它只影响「这句话算在谁头上」，不影响任何时间码。
 */

export interface MeetingSegment {
  id: string
  start: number
  end: number
  text: string
  /** 讲话人编号，0 起。未分离时为 0 */
  speaker: number
  /** 用户改过字：整段视为不可再切的一块 */
  edited?: boolean
}

export interface SpeakerTurn {
  start: number
  end: number
  speaker: number
}

export interface Paragraph {
  /** 稳定标识：首条 cue 的 id 加序号，重分段后仍能对上前后的批注 */
  key: string
  start: number
  end: number
  speaker: number
  text: string
  segmentIds: string[]
  /** 这一段里含用户改过的 cue */
  edited: boolean
}

/** 默认段落字数上限。随项目落盘，不暴露给用户，见方案 14.2 */
export const DEFAULT_MAX_CHARS = 90

/** 段间静音超过这个长度就不再并段 */
export const MAX_MERGE_GAP = 1.2

/** 短于这个字数的碎片并进相邻同人段落，避免「嗯。」单独成卡 */
export const MIN_PARA_CHARS = 6

/** 重叠小于这个秒数视作不重叠，避免边界抖动造出一堆 0.01 秒的碎片 */
const MIN_OVERLAP = 0.05

interface Piece {
  start: number
  end: number
  speaker: number
  text: string
  segmentId: string
  edited: boolean
}

/**
 * 句末标点。逗号与顿号不算 —— 口语里它们太密，按逗号切会把一句话剁成三四段，
 * 每段又短到算不出稳定声纹，反而让讲话人更不准。
 */
const CLAUSE_END = /[。！？；!?;]/

/**
 * 按句末标点切成若干短句，标点跟着前一句走。
 *
 * 段落展示用不到它（段落是按讲话人与字数合并的），它服务于讲话人：
 * 一段连续讲话里换了人，往往只有「句号」这个线索能把两半分开。
 */
export function splitByClause(text: string): string[] {
  const value = (text ?? '').trim()
  if (!value) return []
  const out: string[] = []
  let buffer = ''
  for (const ch of value) {
    buffer += ch
    if (CLAUSE_END.test(ch)) {
      const piece = buffer.trim()
      if (piece) out.push(piece)
      buffer = ''
    }
  }
  const tail = buffer.trim()
  if (tail) out.push(tail)
  return out
}

/** 把文本按时间比例切成 n 段，尽量不切在英文单词中间 */
export function splitTextByRatios(text: string, ratios: number[]): string[] {
  if (ratios.length <= 1) return [text]
  const total = ratios.reduce((n, r) => n + r, 0)
  if (total <= 0) return [text]

  const out: string[] = []
  let cursor = 0
  let consumed = 0
  for (let i = 0; i < ratios.length; i += 1) {
    consumed += ratios[i]
    const isLast = i === ratios.length - 1
    let end = isLast ? text.length : Math.round((consumed / total) * text.length)
    end = Math.max(cursor, Math.min(text.length, end))
    // 别把英文单词切成两半：边界落在字母之间就往后挪一两个字
    let guard = 0
    while (
      !isLast &&
      end < text.length &&
      guard < 3 &&
      /[A-Za-z0-9]/.test(text[end - 1] ?? '') &&
      /[A-Za-z0-9]/.test(text[end] ?? '')
    ) {
      end += 1
      guard += 1
    }
    out.push(text.slice(cursor, end))
    cursor = end
  }
  return out
}

function turnSpeakerAt(turns: SpeakerTurn[], at: number, fallback: number): number {
  for (const turn of turns) {
    if (at >= turn.start && at < turn.end) return turn.speaker
  }
  return fallback
}

/** ① 切：把跨人的 cue 按换人时刻切开 */
function cutByTurns(segments: MeetingSegment[], turns: SpeakerTurn[]): Piece[] {
  const pieces: Piece[] = []

  for (const seg of segments) {
    const text = (seg.text ?? '').trim()
    if (!text) continue
    const fallback = Number.isFinite(seg.speaker) ? seg.speaker : 0
    const start = Number(seg.start) || 0
    const end = Number(seg.end) || start
    const base = { segmentId: seg.id, edited: Boolean(seg.edited) }

    // 改过字的段落整块保留：切它只会把用户改的字拆散
    if (seg.edited || !turns.length || end - start <= 0) {
      pieces.push({ ...base, start, end, speaker: fallback, text })
      continue
    }

    const inside = turns
      .filter((t) => Math.min(t.end, end) - Math.max(t.start, start) > MIN_OVERLAP)
      .slice()
      .sort((a, b) => a.start - b.start)

    if (inside.length === 0) {
      pieces.push({ ...base, start, end, speaker: fallback, text })
      continue
    }

    // 切点：cue 两端 + 落在 cue 内部的换人时刻
    const cuts = new Set<number>([start, end])
    for (const t of inside) {
      if (t.start > start + MIN_OVERLAP && t.start < end - MIN_OVERLAP) cuts.add(t.start)
      if (t.end > start + MIN_OVERLAP && t.end < end - MIN_OVERLAP) cuts.add(t.end)
    }
    const points = [...cuts].sort((a, b) => a - b)
    const spans = points.slice(0, -1).map((p, i) => ({
      start: p,
      end: points[i + 1],
      speaker: turnSpeakerAt(inside, (p + points[i + 1]) / 2, fallback),
    }))

    const parts = splitTextByRatios(
      text,
      spans.map((s) => s.end - s.start),
    )

    spans.forEach((span, i) => {
      const pieceText = (parts[i] ?? '').trim()
      if (!pieceText) return
      pieces.push({ ...base, start: span.start, end: span.end, speaker: span.speaker, text: pieceText })
    })
  }

  return pieces
}

/** 拼接两段文本：中文直接连，英文之间补一个空格 */
function joinText(left: string, right: string): string {
  if (!left) return right
  if (!right) return left
  if (/[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right)) return `${left} ${right}`
  return left + right
}

/** ② 并：同一人、字数不超上限、静音够短 */
function mergePieces(pieces: Piece[], maxChars: number): Paragraph[] {
  const out: Paragraph[] = []
  const limit = Math.max(20, Math.floor(maxChars))

  for (const piece of pieces) {
    const last = out[out.length - 1]
    const gap = last ? piece.start - last.end : Number.POSITIVE_INFINITY
    const fits = last ? last.text.length + piece.text.length <= limit : false
    const mergeable =
      Boolean(last) &&
      last.speaker === piece.speaker &&
      gap >= -0.35 &&
      gap < MAX_MERGE_GAP &&
      fits

    if (mergeable && last) {
      last.text = joinText(last.text, piece.text)
      last.end = Math.max(last.end, piece.end)
      last.segmentIds.push(piece.segmentId)
      last.edited = last.edited || piece.edited
    } else {
      out.push({
        key: `${piece.segmentId}_${out.length}`,
        start: piece.start,
        end: piece.end,
        speaker: piece.speaker,
        text: piece.text,
        segmentIds: [piece.segmentId],
        edited: piece.edited,
      })
    }
  }

  return out
}

/** ③ 碎片归并：不足 6 字且旁边有同一个人，就并过去 */
function absorbFragments(paragraphs: Paragraph[]): Paragraph[] {
  const list = paragraphs.map((p) => ({ ...p, segmentIds: [...p.segmentIds] }))
  let changed = true

  while (changed) {
    changed = false
    for (let i = 0; i < list.length; i += 1) {
      const cur = list[i]
      const bare = cur.text.replace(/[，。！？；、\s]/g, '')
      if (bare.length >= MIN_PARA_CHARS) continue

      const prev = list[i - 1]
      const next = list[i + 1]
      // 优先并进前一段：前一段已经读完了，把「嗯」补在它末尾最自然
      if (prev && prev.speaker === cur.speaker) {
        prev.text = joinText(prev.text, cur.text)
        prev.end = Math.max(prev.end, cur.end)
        prev.segmentIds.push(...cur.segmentIds)
        prev.edited = prev.edited || cur.edited
        list.splice(i, 1)
        changed = true
        break
      }
      if (next && next.speaker === cur.speaker) {
        next.text = joinText(cur.text, next.text)
        next.start = Math.min(next.start, cur.start)
        next.segmentIds = [...cur.segmentIds, ...next.segmentIds]
        next.edited = next.edited || cur.edited
        list.splice(i, 1)
        changed = true
        break
      }
    }
  }

  return list.map((p, i) => ({ ...p, key: `${p.segmentIds[0] ?? 'p'}_${i}` }))
}

/**
 * 派生段落。纯函数：同样的输入一定得到同样的输出（方案 5.3 的稳定性约束）。
 */
export function deriveParagraphs(
  segments: MeetingSegment[],
  turns: SpeakerTurn[] = [],
  maxChars: number = DEFAULT_MAX_CHARS,
): Paragraph[] {
  if (!segments.length) return []
  const ordered = segments
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const pieces = cutByTurns(ordered, turns)
  return absorbFragments(mergePieces(pieces, maxChars))
}

/** 段落总字数（不含标点），导出与统计用 */
export function paragraphChars(paragraphs: Paragraph[]): number {
  return paragraphs.reduce((n, p) => n + p.text.replace(/[\s，。！？；、]/g, '').length, 0)
}
