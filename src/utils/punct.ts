/**
 * 纪要的标点层。
 *
 * 只服务实时纪要（普通字幕保持原样，不加标点）。用户要的是「大体能读懂」，
 * 所以走规则、不下载标点模型 —— 模型要多几百 MB，收益只是多几个逗号。
 *
 * 引擎给的是**段落级**结果（`start / end / text`），没有字级时间戳，所以规则
 * 只能落在两种信号上：识别段落自身的末尾，以及相邻段落之间的静音长度。
 *
 * 输出是**幂等**的：已经有标点的段落原样保留，重复跑不会叠加。
 */

/** 与字幕后处理同一份繁转简表，避免两处口径不一致 */
import { hasCJK, toSimplified } from './punctuation'

/** 只依赖这三个字段，便于单测直接用字面量构造 */
export interface CueLike {
  start: number
  end: number
  text: string
}

/** 句末与分句标点。冒号、引号不在判断范围内，规则做不准就不做 */
const TAIL_PUNCT = /[。！？，；]$/

/** 疑问句尾字 */
const QUESTION_TAIL = new Set(['吗', '么', '嘛', '呢', '吧'])

/** 疑问句的段首线索，按长度降序匹配，避免「什么」被「么」抢走 */
const QUESTION_HEAD = [
  '为什么',
  '怎么样',
  '是不是',
  '有没有',
  '对不对',
  '什么',
  '怎么',
  '如何',
  '多少',
  '哪个',
  '哪儿',
  '哪里',
]

/**
 * 长句插逗号的连接词。
 *
 * 顺序按长度降序：先匹配「或者说」再匹配「或者」，否则长词永远命中不了。
 */
const CONNECTORS = [
  '或者说',
  '就是说',
  '要不然',
  '但是',
  '不过',
  '然后',
  '所以',
  '因为',
  '如果',
  '其实',
  '就是',
  '另外',
  '还有',
  '因此',
  '同时',
  '而且',
  '那么',
  '再说',
  '反正',
  '除非',
]

/** 静音到这个长度就断句 */
export const GAP_SENTENCE = 0.55
/** 短于这个静音视作同一次发言，只给逗号 */
export const GAP_COMMA = 0.22
/** 超过这个字数的连续文本才考虑在连接词前插逗号 */
const LONG_CUE_CHARS = 28
/** 逗号两侧至少留这么多字，贴着开头或结尾就不插 */
const COMMA_MARGIN = 6

/** 判断一段文本是不是问句。只用于在「。」与「？」之间二选一 */
export function isQuestion(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  const tail = trimmed[trimmed.length - 1]
  if (QUESTION_TAIL.has(tail)) return true
  const head = trimmed.slice(0, 8)
  return QUESTION_HEAD.some((word) => head.includes(word))
}

/** 纯英文 / 数字的位置不插中文标点：`OK` 中间塞一个逗号会把词切开 */
function isAsciiWordChar(ch: string): boolean {
  return /[A-Za-z0-9]/.test(ch)
}

/**
 * 在连接词前插一个逗号。
 *
 * 一条 cue 最多插一个，且已经存在逗号就跳过 —— 这是幂等的关键：第二次跑
 * 时文本里已经有逗号，不再插入。
 */
function insertConnectorComma(text: string): string {
  if (text.includes('，')) return text
  const limit = text.length - COMMA_MARGIN
  for (let i = COMMA_MARGIN; i < limit; i += 1) {
    const before = text[i - 1]
    const after = text[i]
    if (!before || !after) continue
    // 已经贴着标点的地方不插，避免「，。，」这类叠标点
    if (/[。！？，；、：]/.test(before)) continue
    if (isAsciiWordChar(before) || isAsciiWordChar(after)) continue
    const hit = CONNECTORS.find((word) => text.startsWith(word, i))
    if (!hit) continue
    const afterChar = text[i + hit.length]
    if (afterChar && isAsciiWordChar(afterChar)) continue
    return `${text.slice(0, i)}，${text.slice(i)}`
  }
  return text
}

/**
 * 给一组按时间排序的 cue 加标点。
 *
 * 规则按顺序执行：
 *   0. 中文先繁转简（whisper 常给繁体，纪要正文要直接读）
 *   1. 末尾已有 。！？，； → 原样保留
 *   2. 后面还有 cue，静音 ≥ 0.55s → 末尾加 。或 ？
 *   3. 静音在 0.22~0.55s → 末尾加 ，
 *   4. 静音更短且本条超过 28 字 → 在连接词前插一个逗号
 *   5. 最后一条 → 。或 ？
 *
 * 标点只写进 `text`，不改 `start` / `end`，也不改任何其他字段。
 */
export function punctuateCues<T extends CueLike>(cues: T[]): T[] {
  if (!cues.length) return cues

  return cues.map((cue, i) => {
    const raw = (cue.text ?? '').trim()
    if (!raw) return cue
    const text = hasCJK(raw) ? toSimplified(raw) : raw
    const next = cues[i + 1]
    let out = text

    if (!TAIL_PUNCT.test(text)) {
      if (!next) {
        out = text + (isQuestion(text) ? '？' : '。')
      } else {
        const gap = next.start - cue.end
        if (gap >= GAP_SENTENCE) {
          out = text + (isQuestion(text) ? '？' : '。')
        } else if (gap >= GAP_COMMA) {
          out = `${text}，`
        } else if (text.length > LONG_CUE_CHARS) {
          // 停顿听不出来，只能靠连接词猜一个句读
          out = insertConnectorComma(text)
        }
      }
    }

    return out === cue.text ? cue : { ...cue, text: out }
  })
}
