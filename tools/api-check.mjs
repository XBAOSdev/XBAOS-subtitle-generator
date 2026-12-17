/**
 * 外部 AI 接口的纯逻辑模拟检查（不联网）。
 *
 * 运行：node tools/api-check.mjs
 * 覆盖：接口地址校验、端点拼接、用量解析（DeepSeek / OpenAI 两种字段）、
 * 回复正文提取、错误信息翻译、Key 指纹。
 */
import {
  describeHttpError,
  endpoints,
  maskHint,
  messageText,
  normalizeBaseUrl,
  normalizeModel,
  readUsage,
  serverMessageOf,
} from '../electron/ai-api-core.js'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ---- 接口地址
check('https 地址可用并去掉末尾斜杠', normalizeBaseUrl('https://api.deepseek.com/')?.value === 'https://api.deepseek.com')
check('带 /v1 的地址原样保留', normalizeBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1')?.value === 'https://dashscope.aliyuncs.com/compatible-mode/v1')
check('公网 http 地址被拒绝（不会明文发 Key）', normalizeBaseUrl('http://api.deepseek.com')?.ok === false)
check('本机 http 地址允许（本地模型服务）', normalizeBaseUrl('http://127.0.0.1:11434/v1')?.ok === true)
check('非 http(s) 被拒绝', normalizeBaseUrl('ftp://example.com')?.ok === false)
check('乱填的地址被拒绝', normalizeBaseUrl('api.deepseek.com')?.ok === false)
check('空地址被拒绝', normalizeBaseUrl('   ')?.ok === false)
check('查询串被剥掉', normalizeBaseUrl('https://api.deepseek.com/v1?x=1#y')?.value === 'https://api.deepseek.com/v1')

// ---- 端点拼接
const e1 = endpoints('https://api.deepseek.com')
check('默认补 /chat/completions', e1.chat === 'https://api.deepseek.com/chat/completions')
check('模型列表用 /models', e1.models === 'https://api.deepseek.com/models')
const e2 = endpoints('https://dashscope.aliyuncs.com/compatible-mode/v1')
check('/v1 结尾的地址拼 chat/completions', e2.chat === 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions')
const e3 = endpoints('https://api.moonshot.cn/v1/chat/completions')
check('用户填完整地址时不重复拼接', e3.chat === 'https://api.moonshot.cn/v1/chat/completions' && e3.models === 'https://api.moonshot.cn/v1/models')
check('没填模型名就是空串，不预置默认值', normalizeModel('  ') === '')
check('模型名去掉首尾空格', normalizeModel(' deepseek-chat ') === 'deepseek-chat')

// ---- 用量解析
const ds = readUsage({
  usage: {
    prompt_tokens: 1200,
    completion_tokens: 300,
    total_tokens: 1500,
    prompt_cache_hit_tokens: 512,
    prompt_cache_miss_tokens: 688,
  },
})
check(
  'DeepSeek 用量：输入/命中/未命中/输出/合计',
  ds?.prompt === 1200 && ds?.completion === 300 && ds?.total === 1500 && ds?.cacheHit === 512 && ds?.cacheMiss === 688,
  JSON.stringify(ds),
)
const oa = readUsage({
  usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 300 } },
})
check('OpenAI 用量：cached_tokens 折算为命中，未命中由输入减出来', oa?.cacheHit === 300 && oa?.cacheMiss === 700 && oa?.total === 1050, JSON.stringify(oa))
const bare = readUsage({ usage: { prompt_tokens: 10, completion_tokens: 5 } })
check('没给 total 时加出来', bare?.total === 15)
check('没给缓存字段时记 null 而不是 0', bare?.cacheHit === null && bare?.cacheMiss === null)
check('没有 usage 时返回 null', readUsage({ choices: [] }) === null)

// ---- 回复正文
check('字符串内容原样取出', messageText({ choices: [{ message: { content: '你好' } }] }) === '你好')
check('内容块数组拼成文本', messageText({ choices: [{ message: { content: [{ text: 'A' }, 'B'] } }] }) === 'AB')
check('没有回复时是空串', messageText({ choices: [] }) === '')

// ---- 错误信息
check('401 提示 Key 无效', describeHttpError(401, '').includes('401'))
check('402 提示余额不足', describeHttpError(402, '').includes('余额不足'))
check('429 提示频率/额度', describeHttpError(429, '').includes('429'))
check('服务端说明会带出来', describeHttpError(400, 'model not found').includes('model not found'))
check('错误体里的 message 优先', serverMessageOf({ error: { message: 'bad key' } }, 'junk') === 'bad key')
check('非 JSON 错误体按文本截取', serverMessageOf(null, '  Bad Gateway  ') === 'Bad Gateway')

// ---- Key 指纹
check('Key 指纹只露最后四位', maskHint('sk-1234567890abcd') === '…abcd')
check('短 Key 不露尾巴', maskHint('abc') === '已保存')

console.log(`\n通过 ${passed}，失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)
