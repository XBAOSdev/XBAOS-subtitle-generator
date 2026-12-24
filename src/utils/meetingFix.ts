/**
 * 实时纪要的 API 纠错：拼请求、验回复、累计 Token。纯函数，便于单测。
 *
 * 只做「同一批、同一行数」的小步纠错：模型只改字，不重写、不增删。
 * 编号和文字之间的格式用「编号. 文本」；行数对不上整批不要。
 */
import type { AiApiUsage } from '@/types/engine'
import type { MeetingAiFixTotals } from '@/types/meeting'

/** 固定前缀：每次请求逐字相同，便于服务商命中自动缓存 */
export const MEETING_FIX_SYSTEM_PROMPT = [
  '下面是语音识别出的会议片段，一行一条，格式为「编号. 文本」。',
  '只修正明显的同音字、错别字、专有名词写法，并补上必要的中文标点；不要改写句子，不要增删信息，不要翻译，不要解释。',
  '输出必须与输入行数相同、编号一一对应，每行只写「编号. 修正后的文本」。',
].join('\n')

/** 攒到这么多字就发一批（不逐句发） */
export const MEETING_FIX_BATCH_CHARS = 360
/** 一批最多带这么多字，剩下的留到下一批 */
export const MEETING_FIX_MAX_BATCH_CHARS = 640
/** 不到这么多字不单独成批（等后面的内容） */
export const MEETING_FIX_MIN_CHARS = 12
/** 没有新内容后等这么久再把零头发出去 */
export const MEETING_FIX_IDLE_MS = 15000
/** 连续失败这么多次就本次暂停，不再反复花钱 */
export const MEETING_FIX_MAX_FAILURES = 3

/** 计字：空白不算，跟批大小阈值对齐 */
export function meetingFixChars(text: string): number {
  return text.replace(/\s+/g, '').length
}

export function buildMeetingFixRequest(texts: readonly string[]): { system: string; prompt: string } {
  return {
    system: MEETING_FIX_SYSTEM_PROMPT,
    prompt: texts
      .map((text, i) => `${i + 1}. ${text.replace(/\s*\n\s*/g, ' ').trim()}`)
      .join('\n'),
  }
}

/**
 * 解析回复并与原文逐行对齐。
 *   - 整体格式不对（行数不对、编号重复/缺失、半编号半纯文本）：返回 null，整批放弃。
 *   - 单行不合格（空、过长、过短）或和原文一样：该行返回 null，保留原文。
 */
export function parseMeetingFixReply(raw: string, originals: readonly string[]): (string | null)[] | null {
  const n = originals.length
  if (n === 0) return []
  let text = String(raw ?? '').replace(/\r\n?/g, '\n').trim()
  const fence = text.match(/^```[^\n]*\n([\s\S]*?)```$/)
  if (fence) text = fence[1].trim()
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return null

  const numbered: { num: number; text: string }[] = []
  let plain = 0
  for (const line of lines) {
    const m = line.match(/^(\d{1,4})\s*[.、．:：)）]\s*(.*)$/)
    if (m) numbered.push({ num: Number(m[1]), text: m[2].trim() })
    else plain += 1
  }

  let ordered: string[]
  if (numbered.length === lines.length) {
    if (numbered.length !== n) return null
    const seen = new Set<number>()
    ordered = new Array<string>(n).fill('')
    for (const item of numbered) {
      if (item.num < 1 || item.num > n || seen.has(item.num)) return null
      seen.add(item.num)
      ordered[item.num - 1] = item.text
    }
  } else if (numbered.length === 0) {
    if (plain !== n) return null
    ordered = lines
  } else {
    return null
  }

  return ordered.map((candidate, i) => {
    const orig = originals[i] ?? ''
    const next = candidate.replace(/\s+/g, ' ').trim()
    if (!next) return null
    // 一口气改写太多的行不要：纠错不该把一句话换成另一句
    if (next.length > orig.length * 1.6 + 6) return null
    if (next.length < orig.length * 0.4 - 2) return null
    return next
  })
}

export function emptyMeetingFixTotals(): MeetingAiFixTotals {
  return {
    prompt: 0,
    completion: 0,
    cacheHit: 0,
    cacheMiss: 0,
    total: 0,
    calls: 0,
    failed: 0,
    metered: false,
    cacheKnown: false,
  }
}

/**
 * 一次成功响应后累计用量。服务商没给的字段不参与累加（保持 null 的语义：
 * 界面显示「—」），不凭字数估算。
 */
export function addMeetingFixUsage(totals: MeetingAiFixTotals, usage: AiApiUsage | null): MeetingAiFixTotals {
  const next: MeetingAiFixTotals = { ...totals, calls: totals.calls + 1 }
  if (!usage) return next
  if (usage.prompt !== null || usage.completion !== null) next.metered = true
  if (usage.prompt !== null) next.prompt += usage.prompt
  if (usage.completion !== null) next.completion += usage.completion
  next.total += usage.total ?? 0
  if (usage.cacheHit !== null) {
    next.cacheHit += usage.cacheHit
    next.cacheKnown = true
  }
  if (usage.cacheMiss !== null) {
    next.cacheMiss += usage.cacheMiss
    next.cacheKnown = true
  }
  return next
}

/** 一次失败（网络、HTTP）：记一次调用、一次失败，Token 不计 */
export function addMeetingFixFailure(totals: MeetingAiFixTotals): MeetingAiFixTotals {
  return { ...totals, calls: totals.calls + 1, failed: totals.failed + 1 }
}

/** 已经计过调用与 Token，但回复格式不合要求：只多记一次失败 */
export function markMeetingFixFailed(totals: MeetingAiFixTotals): MeetingAiFixTotals {
  return { ...totals, failed: totals.failed + 1 }
}
