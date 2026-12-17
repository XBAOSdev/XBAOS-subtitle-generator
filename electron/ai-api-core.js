/**
 * 外部 AI 接口里的纯逻辑：地址校验、载荷解析、错误翻译。
 *
 * 单独成文件是为了能脱离 Electron 跑模拟测试（tools/api-check.mjs）：
 * 这里不 import electron，也不碰磁盘。
 */

/**
 * 接口地址校验：必须 http(s)；明文 http 只允许本机地址 ——
 * 否则 API Key 会带着明文头在网络上裸奔。
 */
export function normalizeBaseUrl(input) {
  const raw = String(input ?? '').trim()
  if (!raw) return { ok: false, message: '请先选择服务商，或填写接口地址。' }
  let url
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, message: '接口地址不是合法的网址，例如 https://api.deepseek.com' }
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, message: '接口地址只支持 https:// 开头。' }
  }
  const host = url.hostname.toLowerCase()
  const local = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
  if (url.protocol === 'http:' && !local) {
    return {
      ok: false,
      message: '为了不把 API Key 明文发到网络上，只有本机地址可以使用 http://，其余请用 https://。',
    }
  }
  url.search = ''
  url.hash = ''
  let out = url.toString()
  out = out.replace(/\/+$/, '')
  return { ok: true, value: out }
}

/** 没填就是没填：不再默认塞一个模型名，选哪家、用哪个模型由用户在设置里定 */
export function normalizeModel(input) {
  return String(input ?? '').trim()
}

/** 拼出实际请求地址：用户可能填到 /v1，也可能填到完整 /chat/completions */
export function endpoints(baseUrl) {
  const base = String(baseUrl ?? '').replace(/\/+$/, '')
  if (/\/chat\/completions$/i.test(base)) {
    return { chat: base, models: base.replace(/\/chat\/completions$/i, '/models') }
  }
  return { chat: `${base}/chat/completions`, models: `${base}/models` }
}

/** 已保存 Key 的尾部指纹。永远不返回完整 Key */
export function maskHint(key) {
  const s = String(key)
  if (s.length <= 6) return '已保存'
  return `…${s.slice(-4)}`
}

export function describeHttpError(status, serverMessage) {
  const msg = (serverMessage ?? '').trim()
  const tail = msg ? `（服务端说明：${msg.slice(0, 200)}）` : ''
  if (status === 401) return `API Key 无效或已过期（401）${tail}。请到设置页检查 Key。`
  if (status === 402) return `账户余额不足（402）${tail}。请到服务商控制台充值。`
  if (status === 403) return `没有调用权限（403）${tail}。请确认 Key 已开通该模型。`
  if (status === 404) return `接口地址或模型名不存在（404）${tail}。请检查设置里的接口地址与模型名。`
  if (status === 429) return `请求过于频繁或额度已用完（429）${tail}。请稍后再试。`
  if (status === 400) return `请求被拒绝（400）${tail}。通常是模型名不对或输入过长。`
  if (status >= 500) return `服务商暂时不可用（${status}）${tail}。请稍后再试。`
  return `请求失败（HTTP ${status}）${tail}`
}

/** 从各家可能不同的错误响应里挖出人能看的那句话 */
export function serverMessageOf(data, text) {
  if (data && typeof data === 'object') {
    const e = data.error
    if (e && typeof e === 'object' && typeof e.message === 'string') return e.message
    if (typeof e === 'string') return e
    if (typeof data.message === 'string') return data.message
  }
  if (typeof text === 'string' && text.trim()) return text.trim().slice(0, 300)
  return ''
}

/**
 * 解析用量。
 *   DeepSeek：prompt_cache_hit_tokens / prompt_cache_miss_tokens
 *   OpenAI：prompt_tokens_details.cached_tokens
 * 没返回的字段一律记 null（界面显示「—」），不编造。
 */
export function readUsage(data) {
  const u = data && typeof data === 'object' ? data.usage : null
  if (!u || typeof u !== 'object') return null
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
  const prompt = num(u.prompt_tokens)
  const completion = num(u.completion_tokens)
  const total = num(u.total_tokens) ?? (prompt ?? 0) + (completion ?? 0)
  let cacheHit = num(u.prompt_cache_hit_tokens)
  let cacheMiss = num(u.prompt_cache_miss_tokens)
  const details = u.prompt_tokens_details
  if (cacheHit === null && details && typeof details === 'object') {
    cacheHit = num(details.cached_tokens)
  }
  if (cacheHit !== null && cacheMiss === null && prompt !== null) {
    cacheMiss = Math.max(0, prompt - cacheHit)
  }
  return { prompt, completion, total, cacheHit, cacheMiss }
}

/** choices[0].message.content；少数兼容服务把它给成内容块数组 */
export function messageText(data) {
  const choice = data?.choices?.[0]
  const content = choice?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}
