/**
 * 外部 AI 接口（OpenAI 兼容的 Chat Completions）。
 *
 * 为什么放在主进程：
 *   ① API Key 不能进渲染进程的 localStorage —— 那是明文磁盘文件。这里用 Electron
 *      的 safeStorage（Windows 上是 DPAPI，绑定当前用户账户）加密后再写盘，密文
 *      文件在 userData/ai-api.json；渲染进程只能问「有没有 Key」，永远拿不到明文。
 *   ② 请求由主进程发出，Key 不进网页上下文，也不受渲染进程 CORS 限制。
 *   ③ 出错信息统一在这里整理成可读中文，不带请求头、不带 Key。
 *
 * 只实现 OpenAI 的 /chat/completions 约定（DeepSeek、通义千问兼容模式、Kimi、
 * 智谱、硅基流动等都兼容这一套）。不同厂商的差异交给「接口地址 + 模型名」两个
 * 输入框；计费字段各家不同，能识别多少算多少，不假设。
 */
import { app, ipcMain, safeStorage } from 'electron'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  describeHttpError,
  endpoints,
  maskHint,
  messageText,
  normalizeBaseUrl,
  normalizeModel,
  readUsage,
  serverMessageOf,
} from './ai-api-core.js'

const FILE_NAME = 'ai-api.json'
const MAX_PROMPT_CHARS = 3_000_000
const REQUEST_TIMEOUT_MS = 15 * 60 * 1000

let cache = null
let cachePath = ''
/** 正在跑的请求：ai:abort 时统一中止 */
const inflight = new Set()

function configFile() {
  return path.join(app.getPath('userData'), FILE_NAME)
}

function secureAvailable() {
  try {
    return safeStorage.isEncryptionAvailable()
  } catch {
    return false
  }
}

function emptyState() {
  return {
    // 不预选服务商：填哪家由用户选。旧配置没有 provider 字段，读出空串
    provider: '',
    baseUrl: '',
    model: '',
    enabled: { review: false, translate: false, meeting: false },
    keyCipher: '',
    keyHint: '',
    // 密文属于哪一家服务商：换了服务商要重新填该家的密钥，换回来还能用
    keyProvider: '',
  }
}

/** 读盘。文件不存在或坏了都按空配置处理，不让一个坏文件挡住设置页 */
async function loadState() {
  const file = configFile()
  if (cache && cachePath === file) return cache
  let state = emptyState()
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'))
    if (raw && typeof raw === 'object') {
      state = {
        provider: typeof raw.provider === 'string' ? raw.provider : '',
        baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
        model: typeof raw.model === 'string' ? raw.model : '',
        enabled: {
          review: raw.enabled?.review === true,
          translate: raw.enabled?.translate === true,
          meeting: raw.enabled?.meeting === true,
        },
        keyCipher: typeof raw.keyCipher === 'string' ? raw.keyCipher : '',
        keyHint: typeof raw.keyHint === 'string' ? raw.keyHint : '',
        keyProvider: typeof raw.keyProvider === 'string' ? raw.keyProvider : '',
      }
    }
  } catch {
    /* 不存在或不是 JSON：用空配置 */
  }
  cache = state
  cachePath = file
  return state
}

async function writeState(state) {
  const file = configFile()
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
  await fs.rename(tmp, file)
  cache = state
  cachePath = file
}

/** 给渲染进程的视图：永远没有明文 Key，只有「有没有」与指纹 */
function publicConfig(state) {
  return {
    provider: state.provider,
    baseUrl: state.baseUrl,
    model: state.model,
    enabled: { ...state.enabled },
    hasKey: !!state.keyCipher,
    keyHint: state.keyHint,
    /** 已保存的密钥属于哪一家；与当前服务商不同时渲染进程据此提示重新填写 */
    keyProvider: state.keyProvider,
    secure: secureAvailable(),
  }
}

function decryptKey(state) {
  if (!state.keyCipher) return ''
  if (!secureAvailable()) return ''
  try {
    return safeStorage.decryptString(Buffer.from(state.keyCipher, 'base64'))
  } catch {
    // 换了 Windows 账户 / 系统重装后旧密文解不开：当作没填，让用户重新填
    return ''
  }
}

function encryptKey(plain) {
  return safeStorage.encryptString(plain).toString('base64')
}

async function fetchJson(url, init, timeoutMs = REQUEST_TIMEOUT_MS) {
  const ctrl = new AbortController()
  inflight.add(ctrl)
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal })
    const text = await res.text()
    let data = null
    try {
      data = text ? JSON.parse(text) : null
    } catch {
      /* 不是 JSON：下面按文本处理 */
    }
    return { res, text, data }
  } catch (err) {
    if (ctrl.signal.aborted) return { aborted: true }
    return { error: err }
  } finally {
    clearTimeout(timer)
    inflight.delete(ctrl)
  }
}

function networkMessage(err) {
  const code = err?.cause?.code || err?.code || ''
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '连接不上接口地址：域名解析失败。请检查地址或网络。'
  if (code === 'ECONNREFUSED') return '接口地址拒绝连接。请检查地址是否正确。'
  if (code === 'CERT_HAS_EXPIRED' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'SELF_SIGNED_CERT_IN_CHAIN') {
    return '接口地址的 HTTPS 证书校验失败，请确认地址无误。'
  }
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return '连接接口超时，请检查网络。'
  return `请求没有发出去：${err?.message || '网络错误'}`
}

/** 取服务商的模型列表（GET {base}/models）：设置页的「获取可用模型」用它 */
async function listModels(options = {}) {
  const base = normalizeBaseUrl(options.baseUrl)
  if (!base.ok) return { ok: false, message: base.message, models: [] }
  const key =
    typeof options.apiKey === 'string' && options.apiKey.trim() ? options.apiKey.trim() : decryptKey(await loadState())
  if (!key) return { ok: false, message: '请先填写 API 密钥。', models: [] }
  const { models } = endpoints(base.value)
  const r = await fetchJson(models, {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
  })
  if (r.aborted) return { ok: false, message: '连接超时。', models: [] }
  if (r.error) return { ok: false, message: networkMessage(r.error), models: [] }
  if (!r.res.ok) {
    return { ok: false, message: describeHttpError(r.res.status, serverMessageOf(r.data, r.text)), models: [] }
  }
  const ids = Array.isArray(r.data?.data) ? r.data.data.map((m) => m?.id).filter((x) => typeof x === 'string') : []
  const unique = [...new Set(ids)].sort()
  if (unique.length === 0) return { ok: false, message: '没有取到模型列表，请直接填写模型名。', models: [] }
  return { ok: true, models: unique, message: '' }
}

async function testConnection(options = {}) {
  const state = await loadState()
  const base = normalizeBaseUrl(options.baseUrl ?? state.baseUrl)
  if (!base.ok) return { ok: false, message: base.message }
  const key =
    typeof options.apiKey === 'string' && options.apiKey.trim() ? options.apiKey.trim() : decryptKey(state)
  if (!key) return { ok: false, message: '还没有填写 API Key。' }
  const { models } = endpoints(base.value)
  const r = await fetchJson(models, {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
  })
  if (r.aborted) return { ok: false, message: '连接测试超时。' }
  if (r.error) return { ok: false, message: networkMessage(r.error) }
  if (!r.res.ok) {
    if (r.res.status === 404) {
      return { ok: true, message: '接口地址可访问，但该服务不提供模型列表接口；可以直接保存并使用。' }
    }
    return { ok: false, message: describeHttpError(r.res.status, serverMessageOf(r.data, r.text)) }
  }
  const ids = Array.isArray(r.data?.data) ? r.data.data.map((m) => m?.id).filter(Boolean) : []
  return {
    ok: true,
    message: ids.length ? `连接成功，该 Key 可用模型 ${ids.length} 个。` : '连接成功。',
    models: ids.slice(0, 50),
  }
}

async function chat(options = {}) {
  const task = options.task === 'translate' ? 'translate' : options.task === 'meeting' ? 'meeting' : 'review'
  const prompt = typeof options.prompt === 'string' ? options.prompt : ''
  if (!prompt.trim()) return { ok: false, message: '提示词为空，没有可发送的内容。' }
  if (prompt.length > MAX_PROMPT_CHARS) return { ok: false, message: '内容太长，一次发不完；请缩小处理范围后重试。' }
  const state = await loadState()
  if (!state.enabled[task]) return { ok: false, message: '当前功能没有启用 API 模式，请到设置页开启。' }
  if (!state.keyCipher || state.keyProvider !== state.provider) {
    return { ok: false, message: '请先在设置里填写这个服务商的 API 密钥。' }
  }
  const key = decryptKey(state)
  if (!key) return { ok: false, message: '已保存的 API 密钥无法读取，请重新填写。' }
  const base = normalizeBaseUrl(state.baseUrl)
  if (!base.ok) return { ok: false, message: base.message }
  const model = normalizeModel(state.model)
  if (!model) return { ok: false, message: '请先在设置里选择模型。' }
  const { chat: url } = endpoints(base.value)
  const system = typeof options.system === 'string' && options.system.trim() ? options.system.trim() : ''
  const messages = []
  if (system) messages.push({ role: 'system', content: system })
  messages.push({ role: 'user', content: prompt })
  const body = { model, messages, stream: false }
  if (task === 'meeting') {
    // 实时纠错要快要省：关掉思考（DeepSeek Flash 默认开）、温度压低、输出封顶
    body.temperature = 0.2
    body.max_tokens = Math.min(8192, Math.ceil(prompt.length * 1 + 256))
    if (state.provider === 'deepseek') body.thinking = { type: 'disabled' }
  }
  const started = Date.now()
  const r = await fetchJson(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    },
    // 实时纪要纠错是后台小批任务，不能按整份校对那样等 15 分钟：超时就当这批失败
    task === 'meeting' ? 30_000 : REQUEST_TIMEOUT_MS,
  )
  if (r.aborted) return { ok: false, message: '请求已取消或超时。' }
  if (r.error) return { ok: false, message: networkMessage(r.error) }
  if (!r.res.ok) {
    return { ok: false, status: r.res.status, message: describeHttpError(r.res.status, serverMessageOf(r.data, r.text)) }
  }
  if (!r.data || typeof r.data !== 'object') {
    return { ok: false, message: '服务返回的不是 JSON，请确认接口地址是 OpenAI 兼容的接口。' }
  }
  const content = messageText(r.data)
  if (!content.trim()) {
    const reason = r.data.choices?.[0]?.finish_reason
    return { ok: false, message: `服务没有返回内容${reason ? `（finish_reason: ${reason}）` : ''}。请稍后重试。` }
  }
  return {
    ok: true,
    content,
    usage: readUsage(r.data),
    model: typeof r.data.model === 'string' ? r.data.model : body.model,
    finishReason: typeof r.data.choices?.[0]?.finish_reason === 'string' ? r.data.choices[0].finish_reason : null,
    elapsedMs: Date.now() - started,
  }
}

export function registerAiApi() {
  ipcMain.handle('ai:getConfig', async () => publicConfig(await loadState()))

  ipcMain.handle('ai:setConfig', async (_event, patch = {}) => {
    const prev = await loadState()
    const next = {
      provider: prev.provider,
      baseUrl: prev.baseUrl,
      model: prev.model,
      enabled: { ...prev.enabled },
      keyCipher: prev.keyCipher,
      keyHint: prev.keyHint,
      keyProvider: prev.keyProvider,
    }
    if (patch.provider !== undefined) next.provider = String(patch.provider ?? '').trim()
    if (patch.baseUrl !== undefined) {
      const b = normalizeBaseUrl(patch.baseUrl)
      if (!b.ok) return { ok: false, message: b.message, config: publicConfig(prev) }
      next.baseUrl = b.value
    }
    if (patch.model !== undefined) next.model = normalizeModel(patch.model)
    if (patch.clearKey === true) {
      next.keyCipher = ''
      next.keyHint = ''
      next.keyProvider = ''
    }
    const newKey = typeof patch.apiKey === 'string' ? patch.apiKey.trim() : ''
    if (newKey) {
      if (/\s/.test(newKey)) {
        return { ok: false, message: 'API 密钥里有空格或换行，检查一下是否复制多了。', config: publicConfig(prev) }
      }
      if (!secureAvailable()) {
        return {
          ok: false,
          message: '当前系统不支持加密存储，API 密钥未保存。',
          config: publicConfig(prev),
        }
      }
      try {
        next.keyCipher = encryptKey(newKey)
        next.keyHint = maskHint(newKey)
        next.keyProvider = next.provider
      } catch {
        return { ok: false, message: '加密 API 密钥失败，未保存。', config: publicConfig(prev) }
      }
    }
    if (patch.enabled && typeof patch.enabled === 'object') {
      for (const k of ['review', 'translate', 'meeting']) {
        if (typeof patch.enabled[k] === 'boolean') next.enabled[k] = patch.enabled[k]
      }
    }
    if (next.enabled.review || next.enabled.translate || next.enabled.meeting) {
      if (!next.keyCipher) {
        return { ok: false, message: '请先填写 API 密钥。', config: publicConfig(prev) }
      }
      if (next.keyProvider !== next.provider) {
        return { ok: false, message: '请先填写这个服务商的 API 密钥。', config: publicConfig(prev) }
      }
      if (!secureAvailable() || !decryptKey(next)) {
        return {
          ok: false,
          message: '已保存的 API 密钥无法读取，请重新填写。',
          config: publicConfig(prev),
        }
      }
    }
    if ((next.enabled.review || next.enabled.translate || next.enabled.meeting) && !next.model) {
      return { ok: false, message: '请先选择模型。', config: publicConfig(prev) }
    }
    await writeState(next)
    return { ok: true, config: publicConfig(next) }
  })

  ipcMain.handle('ai:test', (_event, options = {}) => testConnection(options))

  ipcMain.handle('ai:listModels', (_event, options = {}) => listModels(options))

  ipcMain.handle('ai:chat', (_event, options = {}) => chat(options))

  ipcMain.handle('ai:abort', () => {
    for (const ctrl of inflight) ctrl.abort()
    return { ok: true }
  })
}
