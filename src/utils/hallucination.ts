/**
 * 丢弃「不像人话」的识别结果。
 *
 * 模型的输出里有一类段落不是听错，而是**没有语音可听**时自己编出来的：
 * 纯音乐、掌声、空调噪声、静音，whisper 会统一给出「(音乐)」「[Applause]」
 * 这种带括号的标注，有时干脆是一整句日语。会议录音里这种片段很多 ——
 * 每次停顿只要被 VAD 当成一段，就会多出一条假字幕。
 *
 * 三条判据都刻意保守，宁可漏掉几条，也不能把真正说过的话删掉：
 *   1. 整段就是一对括号包起来的内容
 *   2. 去掉标点与符号之后什么都不剩
 *   3. 指定了中文，假名却占了相当比例
 *
 * 第三条按**比例**而不是「有没有假名」：日语里「視聴」这类词本身就是汉字，
 * 只看有没有汉字会把整句日语当成中文留下。中文里假名占比几乎是 0，
 * 门限取 0.3 已经足够松。这一条只在语言明确是中文时生效。
 */

/** 整段被一对括号包住，允许后面再跟标点（模型常写「(音乐)。」） */
const WRAPPED = /^\s*[(（\[【〔][\s\S]*[)）\]】〕][\s\p{P}\p{S}]*$/u

const KANA_ALL = /[\u3040-\u309f\u30a0-\u30ff]/g
const ALNUM = /[A-Za-z0-9]/

export function isLikelyHallucination(text: string, language: string): boolean {
  const value = (text ?? '').trim()
  if (!value) return true
  if (WRAPPED.test(value)) return true

  // 去掉空白、标点、符号后还有没有内容
  const stripped = value.replace(/[\s\p{P}\p{S}]/gu, '')
  if (!stripped) return true

  if (language.startsWith('zh')) {
    const kana = (value.match(KANA_ALL) ?? []).length
    const total = value.replace(/\s/g, '').length
    if (total > 0 && kana / total >= 0.3 && !ALNUM.test(value)) return true
  }
  return false
}
