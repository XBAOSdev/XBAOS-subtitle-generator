/**
 * API 服务商预设（OpenAI 兼容的 Chat Completions）。
 *
 * 地址只在选中服务商时用来填表单，不要求用户自己抄；模型列表只是该服务商常见
 * 的几项，真正的列表用「获取可用模型」向服务商要。模型名与地址随服务商调整，
 * 用户随时可以改成自己账号下可用的名称。
 */
export interface ApiProviderPreset {
  id: string
  label: string
  baseUrl: string
  models: string[]
}

export const API_PROVIDER_CUSTOM = 'custom'

export const API_PROVIDER_PRESETS: readonly ApiProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  {
    id: 'qwen',
    label: '通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen-plus', 'qwen-turbo', 'qwen-max'],
  },
  {
    id: 'kimi',
    label: 'Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    models: ['kimi-latest', 'moonshot-v1-8k', 'moonshot-v1-32k'],
  },
  {
    id: 'zhipu',
    label: '智谱',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-4-flash', 'glm-4-plus'],
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    models: [],
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4o-mini', 'gpt-4o'],
  },
]

export function providerById(id: string): ApiProviderPreset | undefined {
  return API_PROVIDER_PRESETS.find((p) => p.id === id)
}

/** 旧配置只有接口地址、没有服务商 id：按地址反查是哪一家，认不出就算自定义 */
export function providerIdOf(baseUrl: string): string {
  const norm = (baseUrl ?? '').trim().replace(/\/+$/, '').toLowerCase()
  if (!norm) return ''
  const hit = API_PROVIDER_PRESETS.find((p) => p.baseUrl.replace(/\/+$/, '').toLowerCase() === norm)
  return hit ? hit.id : API_PROVIDER_CUSTOM
}
