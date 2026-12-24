/**
 * 实时纪要的数据模型。
 *
 * 工程仍是 `.xbsgp` 的结构（明文 JSON），只是 `kind` 为 `meeting`，并多了
 * 录音、批注与段落上限三样。字幕那条链路看到 `kind: meeting` 会拒绝打开，
 * 反之纪要也不读普通工程 —— 两边共用外壳，不共用语义。
 */

import type { MeetingSegment, SpeakerTurn } from '@/utils/paragraphs'

export interface MeetingChunk {
  /** 相对项目目录的路径，如 `audio/chunk-0001.wav` */
  file: string
  startSec: number
  endSec: number
  /** done = 已识别；pending = 已落盘但还没识别（崩溃后据此补） */
  state: 'done' | 'pending'
}

export interface MeetingNoteImage {
  /** 相对项目目录的路径，如 `assets/note-xxx.png` */
  file: string
  w: number
  h: number
}

export interface MeetingNote {
  /** 创建顺序编号，只增不减；界面不显示，用于同一时刻多条批注的排序 */
  seq: number
  /** 锚定的时间点（秒，净录音时长） */
  at: number
  text: string
  images: MeetingNoteImage[]
}

export interface MeetingDoc {
  format: 'xbsgp'
  version: 2
  kind: 'meeting'
  name: string
  /** 开始录音的时刻（毫秒） */
  recordedAt: number
  /** 净录音时长（不含暂停） */
  durationSec: number
  source: 'mic' | 'system' | 'mix'
  state: 'recording' | 'closed'
  /** 整段音频的相对路径，录音结束前为空串 */
  audio: string
  chunks: MeetingChunk[]
  segments: MeetingSegment[]
  speakerTurns: SpeakerTurn[]
  /**
   * 是否做过讲话人区分。
   *
   * 没有这个字段时，段落上的 `speaker` 一律是占位的 0；照它显示「1 位讲话人」
   * 等于告诉用户这场会只有一个人说话。旧工程没有这个字段，按 `speakerTurns`
   * 里出现过的编号判断。
   */
  diarized?: boolean
  paragraph: { maxChars: number }
  notes: MeetingNote[]
  summary: string
  speakers: { mapping: Record<string, string> }
  /** 实时纪要 AI 纠错的累计用量。旧纪要没有这个字段 */
  aiFix?: MeetingAiFixMeta
}

/** 实时纪要 AI 纠错累计的 Token。只记 Token，不记金额 */
export interface MeetingAiFixTotals {
  prompt: number
  completion: number
  cacheHit: number
  cacheMiss: number
  total: number
  /** 发出的批次次数（含失败） */
  calls: number
  failed: number
  /** 服务商有没有返回过 usage；false 时界面显示「—」 */
  metered: boolean
  /** 服务商有没有返回过缓存明细；false 时缓存两项显示「—」 */
  cacheKnown: boolean
}

export interface MeetingAiFixMeta {
  version: 1
  totals: MeetingAiFixTotals
  /** 服务商 id（预设里的 id 或 custom）与模型名，只用于悬停浮层的说明 */
  provider: string
  model: string
  updatedAt: number
}

/** 列表页的一行 */
export interface MeetingSummary {
  id: string
  dir: string
  name: string
  recordedAt: number
  durationSec: number
  segments: number
  speakers: number
  /** 是否真的做过讲话人区分。false 时 `speakers` 恒为 1，界面不报人数 */
  diarized: boolean
  notes: number
  chunks: number
  state: 'recording' | 'closed'
  hasAudio: boolean
}
