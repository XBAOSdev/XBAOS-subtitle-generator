/**
 * 纪要的 Word 报告。
 *
 * 排法按「文章」，不按「字幕表」：段头只有开始时间与讲话人，正文是完整段落，
 * 批注紧跟在它锚定的那一段之后（与界面上「批注在右侧、与段落平行」同一个语义）。
 *
 * 逐条时间码不出现在报告里 —— 纪要要能直接读，不是给剪辑用的。
 */

import { buildDocx, type DocxBlock, type DocxMedia } from './docx'
import type { Paragraph } from '@/utils/paragraphs'

export interface ReportNote {
  seq: number
  at: number
  text?: string
  images?: { file: string; w: number; h: number }[]
}

export interface ReportInput {
  name: string
  /** 开始录音的时刻（毫秒） */
  recordedAt: number
  durationSec: number
  paragraphs: Paragraph[]
  notes: ReportNote[]
  /** 讲话人编号 → 显示名（没有称呼时由调用方给「讲话人 N」） */
  speakerName: (index: number) => string
  summary?: string
  /** 已读进内存的图片，`id` 与 `note.images[].file` 对应 */
  media: DocxMedia[]
}

function hms(sec: number): string {
  const total = Math.max(0, Math.round(sec))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

function dateText(ms: number): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 批注锚到段落：覆盖该时刻的段优先，否则取起点最近的一段 */
export function anchorNotes(paragraphs: Paragraph[], notes: ReportNote[]): Map<string, ReportNote[]> {
  const map = new Map<string, ReportNote[]>()
  if (!paragraphs.length) return map

  for (const note of [...notes].sort((a, b) => a.at - b.at || a.seq - b.seq)) {
    let hit = paragraphs.find((p) => note.at >= p.start && note.at < p.end)
    if (!hit) {
      let best = paragraphs[0]
      for (const p of paragraphs) {
        if (Math.abs(p.start - note.at) < Math.abs(best.start - note.at)) best = p
      }
      hit = best
    }
    const list = map.get(hit.key) ?? []
    list.push(note)
    map.set(hit.key, list)
  }
  return map
}

export function buildMeetingReport(input: ReportInput): Uint8Array {
  const { paragraphs, notes, media } = input
  const anchors = anchorNotes(paragraphs, notes)
  const blocks: DocxBlock[] = []

  blocks.push({ kind: 'title', text: input.name })

  const speakers = new Set(paragraphs.map((p) => p.speaker))
  const meta = [
    dateText(input.recordedAt),
    `录音时长 ${hms(input.durationSec)}`,
    `${paragraphs.length} 段`,
    `${speakers.size} 位讲话人`,
  ]
    .filter(Boolean)
    .join('    ')
  if (meta) blocks.push({ kind: 'meta', text: meta })

  // 讲话人分段时长：按段落时长累加，够判断「谁说得最多」
  if (speakers.size > 1) {
    const totals = new Map<number, number>()
    for (const p of paragraphs) {
      totals.set(p.speaker, (totals.get(p.speaker) ?? 0) + Math.max(0, p.end - p.start))
    }
    const line = [...totals.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, sec]) => `${input.speakerName(index)} ${hms(sec)}`)
      .join('    ')
    blocks.push({ kind: 'meta', text: line })
  }

  blocks.push({ kind: 'label', text: '正文' })

  for (const p of paragraphs) {
    blocks.push({
      kind: 'para',
      time: hms(p.start),
      speaker: input.speakerName(p.speaker),
      text: p.text,
    })
    for (const note of anchors.get(p.key) ?? []) {
      const images = (note.images ?? []).map((img) => img.file).filter((id) => media.some((m) => m.id === id))
      if (!note.text && images.length === 0) continue
      blocks.push({ kind: 'note', text: note.text || undefined, images })
    }
  }

  const summary = (input.summary ?? '').trim()
  if (summary) {
    blocks.push({ kind: 'label', text: '总结' })
    for (const line of summary.split(/\n+/)) {
      const text = line.trim()
      if (text) blocks.push({ kind: 'para', text })
    }
  }

  return buildDocx(blocks, media)
}
