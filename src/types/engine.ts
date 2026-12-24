/**
 * 识别引擎的通信协议类型。
 *
 * 与 `engine/README.md` 描述的行分隔 JSON 协议一一对应。
 * 引擎用 C++ 实现，这边是全手写的镜像 —— 改动协议时两边都要动。
 */

import type { InferenceBackend, PunctuationOptions, SubtitleSegment } from './index'
import type { MeetingDoc, MeetingSummary } from './meeting'

/** 引擎支持的推理后端清单，随编译配置变化 */
export type EngineBackendName = 'cpu' | 'vulkan'

// ------------------------------------------------------------------ 握手

export interface EnginePong {
  id: number
  type: 'pong'
  engine: string
  whisper: string
  backends: EngineBackendName[]
  modelLoaded: boolean
}

/** 引擎实际生效的后端。注意 'gpu' 是引擎侧的叫法，映射到界面统一显示为 Vulkan */
export type EngineActiveBackend = 'cpu' | 'gpu' | 'unknown'

// ---------------------------------------------------------------- 模型加载

export interface EngineLoaded {
  id: number
  type: 'loaded'
  /** 模型文件名，不含目录 */
  model: string
  backend: EngineActiveBackend
  /** 是否复用了已加载的模型（否则是本次新加载） */
  reused: boolean
  loadMs: number
}

/**
 * 后端回退通知。
 * 用户选了 Vulkan 但机器不支持（或驱动异常）时，引擎改走 CPU 并主动上报，
 * 界面必须提示 —— 否则用户会以为在用 GPU 加速。
 */
export interface EngineFallback {
  id: number | null
  type: 'fallback'
  from: string
  to: string
  reason: string
}

// ------------------------------------------------------------------ 识别

export interface EngineProgress {
  type: 'progress'
  /** 0–100 */
  percent: number
}

export interface EngineSegment {
  type: 'segment'
  /** 段序号，从 0 开始 */
  i: number
  /** 起始时间，秒 */
  start: number
  /** 结束时间，秒 */
  end: number
  text: string
  /** 该段是静音的概率，0–1。偏高说明这段可能是幻觉 */
  noSpeech: number
  /**
   * 平均对数概率，越接近 0 置信度越高。
   * 经验值：>-0.3 正常，-0.3 ~ -0.6 建议复核，< -0.6 基本是识别错误。
   * 注意 GPU（fp16）整体比 CPU（fp32）低 0.05–0.1，阈值判断要留余量。
   */
  avgLogprob: number
  /**
   * 逐字时间轴：`[起, 止, 起, 止, …]`（毫秒，绝对时间，与 `text` 逐字符对应）。
   *
   * 只有 ONNX 引擎（SenseVoice 的 CTC 峰值帧）会给；whisper 引擎没有这个
   * 字段，渲染层拿不到时退回「按字数摊派」的老算法。长度不等于
   * `text` 字符数×2 时一律忽略 —— 错位的时间轴比没有更糟。
   */
  charTimes?: number[]
}

export interface EngineDone {
  id: number
  type: 'done'
  /** 共识别出多少段 */
  count: number
  /** 识别耗时，秒 */
  elapsed: number
  /** 音频时长，秒 */
  duration: number
  backend: EngineActiveBackend
  model: string
  /** 实际使用的语言，自动检测时是检测结果 */
  language: string
  /** 原始音频采样率 */
  sourceRate: number
  sourceChannels: number
  threads: number
  /** 静音切分后的识别块数（关掉 VAD 时为 1） */
  chunks?: number
  /** 被跨过的长静音段数 */
  skipped?: number
  /** 检测到的有效语音时长（秒） */
  speechSeconds?: number
  /** 全程平均对数概率，多遍识别打分用 */
  avgLogprob?: number
  /** 无语音段占比 0–1 */
  noSpeechRatio?: number
  /** 本次使用的采样温度 */
  temperature?: number
  /** 引擎给出的提醒（例如整段没人声） */
  warning?: string
}

/** 所有会终结一个请求的响应 */
export type EngineTerminalMessage =
  | EnginePong
  | EngineLoaded
  | EngineDone
  | { id: number; type: 'canceled' }
  | { id: number; type: 'error'; message: string }

/** 识别过程中可能流式收到的消息 */
export type EngineStreamMessage = EngineProgress | EngineSegment | EngineFallback

// ------------------------------------------------------- 渲染进程可见的封装

/** `engine:status` 的返回 */
export interface EngineStatusResult {
  ok: boolean
  backend?: EngineActiveBackend
  modelLoaded?: boolean
  backends?: EngineBackendName[]
  whisper?: string
  error?: string
}

/** `engine:transcribe` 返回 */
export interface TranscribeResult extends Partial<Omit<EngineDone, 'id' | 'type'>> {
  ok: boolean
  taskId: string
  /**
   * 本次识别的**全部段落**，由主进程随返回值一起交回。
   *
   * 流式 `segment` 消息与这个返回值是两路排队的，可能后到；只靠流式收集
   * 会在「返回先到」时丢掉后面几段。界面的入库逻辑以这里为准。
   */
  segments?: EngineSegment[]
  /** 端到端耗时（含进程间往返），秒 */
  wallMs?: number
  canceled?: boolean
  message?: string
}

/** 一个说话人时间段（引擎 `speaker` 消息） */
export interface DiarizationSpan {
  start: number
  end: number
  /** 聚类编号，0 起。编号本身没有语义，同号即同一个人 */
  speaker: number
  /** 多份音频一起分离时是第几份（按 audios 的顺序）；单份恒为 0。时间已换算成本地时间 */
  audio?: number
}

/** `engine:diarize` 的入参 */
export interface DiarizeOptions {
  taskId?: string
  /** 音频文件绝对路径（单份） */
  audio?: string
  /**
   * 多份音频一起分离：按顺序解码后首尾相接，只做一次聚类，编号是整个项目共用的。
   * 返回的 spans 带 audio（第几份）与本地时间。给了它就忽略 audio。
   */
  audios?: string[]
  /**
   * 已知的说话人数。>0 时直接按它聚类，比让阈值猜更稳；
   * 不传或 0 表示自动判断。
   */
  numSpeakers?: number
  /**
   * 自动判断时的距离阈值。越大分出来的人越少。
   * 不传时用引擎默认值 0.5 —— 实测偏松，调用方一般应当显式传 0.7。
   */
  threshold?: number
  /** 短于这个秒数的静音不切开同一次发言 */
  minDurationOff?: number
  threads?: number
}

/** `engine:embed` 返回：一条声纹向量 */
export interface EngineEmbedResult {
  ok: boolean
  /** 向量维度（3D-Speaker 通常是 192） */
  dim: number
  /** 参与计算的有效时长，秒 */
  seconds: number
  vector: number[]
}

/** `engine:diarize` 返回 */export interface DiarizeResult {
  ok: boolean
  spans: DiarizationSpan[]
  /** 音频时长，秒 */
  duration: number
  /** 判定出的人数 */
  speakers: number
  /** 分离本身耗时（引擎内部），秒 */
  elapsed: number
  /** 端到端耗时（含进程启动与往返） */
  wallMs: number
}

/** `engine:transcribe` 的入参 */
export interface TranscribeOptions {
  taskId?: string
  /** 音频文件绝对路径 */
  audio: string
  model?: string
  /**
   * 手动指定的识别架构。缺省 / `auto` 时由主进程按模型内容判定 ——
   * 与设置里的「识别架构」是同一个值，只服务自己放置的未知模型。
   */
  arch?: ArchChoice
  backend?: InferenceBackend
  /** 'auto' 或 ISO 639-1 语言码 */
  language?: string
  /** 热词提示（含内置词库拼出的提示词） */
  prompt?: string
  threads?: number
  translate?: boolean
  /**
   * 采样温度。多遍识别时每遍给一个略高的值以获得互补结果；
   * 0 表示默认的贪心解码（完全确定性，多跑几次结果一模一样）。
   */
  temperature?: number
  /** 束搜索宽度，>1 时启用（更准、更慢） */
  beamSize?: number
  /** 贪心采样的候选数，>1 时引擎内部多采样再挑最优 */
  bestOf?: number
  /** 静音检测与长音频切分（默认开） */
  vad?: boolean
  /** 识别前电平归一化（默认开） */
  normalize?: boolean
  /** 识别前高通滤波，切除 80Hz 以下低频噪声（默认开） */
  highPass?: boolean
  /**
   * VAD 切分参数（场景预设用）。只传需要覆盖的字段，
   * 未传的字段用引擎默认值。见 data/vadPresets.ts
   */
  vadOptions?: VadOptionsPayload
  /**
   * 只识别这些时间区间（秒），跳过 VAD。低置信度复核用：
   * 渲染层已经知道哪几秒不可信，直接把区间当刀口。
   */
  ranges?: { start: number; end: number }[]
  /**
   * 单条最多几个中文字（0 / 不传 = 不限）。
   *
   * 交给引擎断句而不是渲染层切，是因为引擎手里有逐 token 的真实时间戳：
   * 在 token 边界上下刀，两半的起止都是真时间；渲染层只有整句的起止，
   * 切一刀只能按字数把这段时间分摊，字幕就会与发音错位。
   * 只对中文主导的句子生效。
   */
  maxCueChars?: number
}

/** VAD 切分参数（与引擎 vad.hpp 的 VadOptions 对应，均为可选字段） */
export interface VadOptionsPayload {  /** 短于此的语音碎片丢弃（秒） */
  minSpeechSec?: number
  /** 短于此的间隔视为句内停顿合并（秒） */
  minSilenceSec?: number
  /** 长于此的静音直接跳过（秒） */
  longSilenceSec?: number
  /** 噪声底取 RMS 的百分位（0-1） */
  noisePercentile?: number
  /** 起判倍数 */
  startFactor?: number
  /** 判停倍数（必须不高于起判倍数） */
  stopFactor?: number
  /** 单块目标时长（秒），8-28 */
  targetSec?: number
  /** 硬切时的重叠时长（秒） */
  overlapSec?: number
}

export interface EngineStreamEvent {
  /** null 表示全局消息（后端回退），不属于任何具体任务 */
  taskId: string | null
  msg: EngineStreamMessage
}

/** 引擎 stderr 日志 */
export interface EngineLogEvent {
  level: 'info' | 'warn' | 'error' | 'engine'
  text: string
}

export interface EngineExitEvent {
  code: number | null
  signal: string | null
  crashed: boolean
}

/** 主进程给出的引擎位置信息，用于「关于」页与故障排查 */
export interface EngineLocation {
  exe: string
  source: 'env' | 'packaged' | 'dev' | 'missing'
  available: boolean
}

/** 模型形态：单个文件，或一个目录 */
export type ModelKind = 'file' | 'dir'

/**
 * 引擎架构标识。取值与主进程 `model-catalog.js` 的两个常量一致：
 * 字符串会存进设置、写进日志，改一处就要连迁移一起想。
 */
export type ArchId = 'whisper' | 'sherpa'

/**
 * 用户可选的识别架构。
 *
 * `auto` 表示由主进程读取模型内容判定。手动值只给「自己放置的模型」用：
 * 自动判定认不出的权重（例如非 SenseVoice 的 ONNX 目录）需要用户自己指定
 * 该交给哪套引擎，否则那个模型在软件里永远用不上。
 */
export type ArchChoice = 'auto' | ArchId

/**
 * 架构能力开关。界面按它决定控件可用与否 —— 不要在组件里各写一套判断，
 * 换一种模型类型就要改三四个地方是上一版的真实教训。
 */
export interface ArchCaps {
  /** 领域词 / 术语表进入识别提示词 */
  prompt: boolean
  /** 翻译任务 */
  translate: boolean
  /** 温度、束搜索、多遍推理等解码参数 */
  decode: boolean
  /** GPU / Vulkan 后端 */
  gpu: boolean
}

/** `models.active` 的返回：当前生效模型与架构 */
export interface ActiveModelInfo {
  entry: {
    id: string
    name: string
    path: string
    kind: ModelKind
    size: number
    source: ModelSource
    builtin: boolean
    catalogKey: string
    variant: string
  } | null
  /** 'whisper' | 'sherpa'，没有模型时为空串 */
  arch: string
  /** 展示用，如「sherpa-onnx（ONNX Runtime）」 */
  archLabel: string
  caps: ArchCaps
  /**
   * 架构是否来自用户手动指定（设置里没选「自动」）。
   * 手动值与模型内容不一致时界面要说明「按指定架构运行」。
   */
  archForced: boolean
}

/** `models.catalog` 的条目：可下载模型及其公示信息 */
export interface ModelCatalogItem {
  key: string
  id: string
  name: string
  arch: string
  /** 引擎短名（whisper.cpp / sherpa-onnx），表格里用这一栏 */
  engine: string
  archLabel: string
  kind: ModelKind
  publisher: string
  license: string
  licenseUrl: string
  params: string
  langs: string
  sizeLabel: string
  summary: string
  /** 下载总字节数，0 表示未知 */
  bytes: number
}

/**
 * 模型文件的来源。
 *   custom  —— 用户在设置里指定的模型目录
 *   bundled —— 安装目录内的 models/，只读；正式包不放模型，留给用户手动放置
 *   user    —— 默认用户数据目录，用户自己下载或放置的
 *   env     —— 环境变量 XBAOS_MODELS_DIR 指定的调试目录
 *   dev     —— 开发态仓库内的 models/
 */
export type ModelSource = 'env' | 'custom' | 'user' | 'bundled' | 'dev'

export interface ModelFileInfo {
  /**
   * 模型标识：文件型是文件名（ggml-small.bin），目录型是目录名（sensevoice-small）。
   * 设置里记的就是这个值，识别时原样交回主进程。
   */
  id: string
  /** 展示名（去掉扩展名） */
  name: string
  /** 文件型 = 单个 .bin；目录型 = 一个目录（ONNX 权重 + tokens.txt） */
  kind: ModelKind
  /** 跑哪套引擎，由主进程按内容判定 */
  arch: string
  /** 目录型的细分类型：sensevoice 可用；unknown 表示引擎认不了 */
  variant: string
  /** 绝对路径：文件型是文件，目录型是目录 */
  path: string
  /** 所在目录 */
  dir: string
  source: ModelSource
  /** 字节数（目录型为其中所有文件之和） */
  size: number
  /** 是否内置清单里的条目（下载来的） */
  builtin: boolean
  /** 内置条目的 key，用户自放的为空串 */
  catalogKey: string
}

/** `models.onProgress` 推送的下载事件 */
export interface ModelDownloadEvent {
  /** 对应模型管理页的条目 key */
  key: string
  status: 'start' | 'progress' | 'done' | 'error' | 'canceled'
  /** 已接收字节数 */
  received?: number
  /** 总字节数（服务器未给时为 0） */
  total?: number
  /** 0–100，total 未知时为 0 */
  percent?: number
  /** 完成时写入的路径 */
  dest?: string
  /** done 事件附带 already=true 表示该模型本来就存在 */
  already?: boolean
  message?: string
}

/** `app:info` 的返回 */
export interface AppInfo {  version: string
  platform: string
  arch: string
  isPackaged: boolean
  isDev: boolean
  electron: string
  chrome: string
  node: string
  theme: 'dark' | 'light'
  /** 两套引擎各自是否就位，键是架构标识（whisper / sherpa） */
  engines: Record<string, EngineLocation>
  /** 所有能找到的模型。同一标识只保留优先级最高的一份 */
  models: ModelFileInfo[]
  /** 全部模型查找目录（按优先级拼接），诊断「为什么没找到模型」时看这个 */
  modelsDir: string
  /** 兜底优先的模型标识 */
  defaultModel: string
  paths: {
    userData: string
    /** 用户模型目录，将来「下载模型」的落点 */
    downloadDir: string
    downloads: string
    documents: string
    home: string
    temp: string
  }
}

/** 主进程暴露给渲染进程的完整接口 */
export interface XbaosBridge {
  isElectron: true
  platform: string
  appVersion: string

  info: () => Promise<AppInfo>
  onThemeChange: (cb: (payload: { theme: 'dark' | 'light' }) => void) => () => void

  /**
   * 应用级行为。关窗确认走「主进程请求 → 渲染进程裁决」：判断有没有未保存的
   * 内容需要看数据，而数据在渲染进程里。主进程侧有看门狗兜底。
   */
  app: {
    /** 任务栏进度，0–1；-1 清除 */
    setProgress: (value: number) => void
    /** 长任务跑完时请求提醒。闪不闪由主进程判断（窗口在前台就不闪） */
    flash: () => void
    onCloseRequest: (cb: () => void) => () => void
    ackCloseRequest: () => void
    forceClose: () => void
    /** 在系统文件管理器里打开随包的许可原文目录 */
    openLicenses: () => Promise<{ ok: boolean; message?: string }>
  }

  theme: {
    /** 主进程预算的首屏主题，空串表示不确定（按系统走） */
    initial: string
    /** 把外观设置同步给主进程，供下次启动画首屏底色 */
    persist: (mode: 'auto' | 'light' | 'dark') => void
  }

  /** 标题栏毛玻璃（Acrylic，不是 Mica）。浏览器预览模式下整个桥不存在 */
  glass: {
    /** 主进程按「用户偏好 + 系统是否支持」预算出的首屏状态 */
    initial: boolean
    /** 开关变化时同步给主进程：存副本 + 即时切换窗口材质 */
    setEnabled: (enabled: boolean) => void
    /** 主进程回推实际生效状态（不支持的环境上开关开着也是 false） */
    onState: (cb: (state: { active: boolean }) => void) => () => void
  }

  window: {
    control: (action: 'minimize' | 'maximize' | 'close') => void
    /** 标题栏按钮由系统绘制（Windows 的 Window Controls Overlay），界面不再自绘 */
    nativeChrome: boolean
    /** 系统按钮的符号色；主题变化时把算好的颜色报给主进程 */
    setOverlay: (colors: { symbolColor: string }) => void
    onStateChange: (cb: (state: { maximized: boolean; fullScreen: boolean }) => void) => () => void
  }

  /** 拖放文件取真实路径；浏览器环境下恒返回空串 */
  pathForFile: (file: File) => string

  dialog: {
    pickAudio: () => Promise<string[]>
    pickSubtitle: () => Promise<string[]>
    pickDirectory: (options?: { title?: string; defaultPath?: string }) => Promise<string | null>
    saveSubtitle: (options?: {
      defaultPath?: string
      filters?: { name: string; extensions: string[] }[]
    }) => Promise<string | null>
    /** 返回被点按钮的索引 */
    confirm: (options?: {
      type?: 'none' | 'info' | 'error' | 'question' | 'warning'
      title?: string
      message?: string
      detail?: string
      buttons?: string[]
      defaultId?: number
      cancelId?: number
    }) => Promise<number>
    /**
     * 带勾选项的确认框：返回按钮下标与勾选状态。
     *
     * 与 `confirm` 并存而不是替换它 —— 十几处调用只关心「点没点确定」，
     * 多返回一个对象会让每一处都要跟着解构。
     */
    confirmOption: (options?: {
      type?: 'none' | 'info' | 'error' | 'question' | 'warning'
      title?: string
      message?: string
      detail?: string
      buttons?: string[]
      defaultId?: number
      cancelId?: number
      checkboxLabel?: string
      checkboxChecked?: boolean
    }) => Promise<{ index: number; checked: boolean }>
  }

  media: {
    /**
     * 取一份 Chromium 能播的音频。
     *
     * m4a / mp4 / aac 这类格式包内 ffmpeg 解不了，主进程会调引擎（系统解码器）
     * 生成 WAV 缓存并返回它的路径；其余格式返回 `path: null`，表示直接读源文件。
     * 失败时 `ok:false` 且带可读的 `message`，调用方据此提示而不是统一报「没有音轨」。
     */
    playable: (
      p: string,
      ext: string,
    ) => Promise<
      | { ok: true; path: string | null; cached: boolean }
      | { ok: false; message: string }
    >
    /**
     * 解码缓存的占用情况。
     *
     * 这份缓存是**源采样率**的单声道 PCM（48kHz 一小时 345MB），所以它能长到
     * 用户看得见的程度。`limit` 是主进程里那道硬上限（512MB），
     * `files` 按时间倒序，只带删文件与显示所需的最小信息。
     */
    cacheStats: () => Promise<MediaCacheStats>
    /** 不给名字 = 全部清除；给数组 = 只删这几个。返回删掉几份与最新统计 */
    clearCache: (names?: string[]) => Promise<{
      removed: number
      stats: MediaCacheStats
    }>
  }

  /**
   * 实时纪要。
   *
   * 一个目录一个项目，路径由主进程拼；渲染进程只传项目 id、相对路径与字节。
   * 保存位置可改，所以这里没有「目录」入口 —— 列表页要显示时走 `root()`。
   */
  meeting: {
    root: () => Promise<{ root: string; defaultRoot: string }>
    setRoot: (dir: string) => Promise<{ ok: boolean; root: string }>
    /** 纪要自己的「结束后区分讲话人」开关，与字幕页那个解耦 */
    getDiarize: () => Promise<{ diarize: boolean }>
    setDiarize: (on: boolean) => Promise<{ diarize: boolean }>
    /** 纪要的识别语言：zh / en / auto */
    getLanguage: () => Promise<{ language: string }>
    setLanguage: (language: string) => Promise<{ language: string }>
    /** 预计讲话人数，0 表示自动 */
    getSpeakers: () => Promise<{ speakers: number }>
    setSpeakers: (count: number) => Promise<{ speakers: number }>
    /** 纪要根目录占用 */
    stats: () => Promise<{ bytes: number; files: number; rows: number }>
    openRoot: () => Promise<{ ok: boolean }>
    list: () => Promise<{ root: string; rows: MeetingSummary[] }>
    create: (opts?: {
      name?: string
      source?: 'mic' | 'system' | 'mix'
    }) => Promise<{ id: string; dir: string; doc: MeetingDoc }>
    read: (id: string) => Promise<{ id: string; dir: string; doc: MeetingDoc }>
    write: (id: string, doc: MeetingDoc) => Promise<{ ok: boolean }>
    /** 录音分段落盘。data 为 16kHz 单声道 16 位 WAV 的字节 */
    /** temp 为真时写到 tmp/：剪过尾部静音、送去识别的那一份，用完即删 */
    saveChunk: (
      id: string,
      index: number,
      data: Uint8Array,
      temp?: boolean,
    ) => Promise<{ rel: string; bytes: number }>
    /** 删项目内的一个文件（临时副本用） */
    removeFile: (id: string, rel: string) => Promise<{ ok: boolean }>
    /** 拼整段并清掉分段。files 按顺序给出相对路径 */
    mergeChunks: (id: string, files: string[]) => Promise<{ audio: string; seconds: number; bytes: number }>
    saveAsset: (id: string, data: Uint8Array, ext: string) => Promise<{ rel: string; bytes: number }>
    /** 返回 data URL，界面直接塞给 img */
    readAsset: (id: string, rel: string) => Promise<string>
    remove: (id: string) => Promise<{ ok: boolean }>
    rename: (id: string, name: string) => Promise<{ id: string }>
    reveal: (id: string) => Promise<{ ok: boolean }>
    clipboardImage: () => Promise<{ bytes: Uint8Array; width: number; height: number } | null>
    saveReport: (report: {
      name: string
      data: Uint8Array
    }) => Promise<{ ok: boolean; path?: string; canceled?: boolean }>
  }

  fs: {
    exists: (p: string) => Promise<boolean>
    stat: (p: string) => Promise<{
      ok: boolean
      size?: number
      mtimeMs?: number
      isFile?: boolean
      isDir?: boolean
      error?: string
    }>
    readText: (p: string) => Promise<string>
    /** 编码自适应读取（BOM / UTF-8 / GBK）。encoding 是实际使用的编码，覆盖保存时应原样写回 */
    readTextAuto: (p: string) => Promise<{ text: string; encoding: 'utf-8' | 'utf-8-bom' | 'gbk' }>
    /** 读取整个文件的二进制内容，用于音频解码与播放 */
    readArrayBuffer: (p: string) => Promise<ArrayBuffer>
    /**
     * 导出音频的中间段：字节落到系统临时目录，返回临时文件路径。
     * 路径由主进程决定，渲染层拿不到 `app.getPath('temp')`。
     */
    writeAudioChunk: (bytes: Uint8Array, seq: number) => Promise<string>
    /**
     * 按顺序拼接若干 WAV。规格（采样率 / 声道 / 位深）必须一致，
     * 不一致会 reject。收尾会删掉 `parts` 里的中间文件。
     */
    concatWav: (
      parts: string[],
      outPath: string,
    ) => Promise<{ path: string; bytes: number; seconds: number }>
    /** 返回真正写入的路径 */
    writeText: (p: string, content: string) => Promise<string>
    /**
     * 写字幕文件，支持编码与 BOM。返回真实写入的路径。
     * encoding 由设置面板选择；GBK 转换在主进程完成。
     */
    writeSubtitle: (
      p: string,
      content: string,
      encoding: 'utf-8' | 'utf-8-bom' | 'gbk',
    ) => Promise<string>
    reveal: (p: string) => Promise<void>
    openPath: (p: string) => Promise<string>
    basename: (p: string) => Promise<string>
    dirname: (p: string) => Promise<string>
  }

  /**
   * 自动草稿（防丢）。
   *
   * 未保存的工程定期写到 `userData/autosave/<项目 id>.xbsgp`，下次启动发现就
   * 恢复。存的是标准 `.xbsgp` 文本，恢复时走正常打开流程，不另立格式。
   *
   * **一个项目一份**：多个项目同时开着、各自有改动时互不影响，也免得每 15 秒
   * 把所有项目全量重写一遍。
   */
  autosave: {
    /** 有哪些草稿可以恢复。`path` 由主进程算，渲染层不拼路径 */
    list: () => Promise<AutosaveDraft[]>
    write: (
      id: string,
      text: string,
      meta: { name: string; savedPath: string },
    ) => Promise<boolean>
    /** 传 id 删这一份（保存成功、项目被关掉）；不传清空全部 */
    clear: (id?: string) => Promise<boolean>
  }

  /**
   * 项目文件（`.xbsgp`）的读写。
   *
   * 与 `fs.*` 分开的原因只有一个：**写盘要能拒绝覆盖别人的工程文件**。
   * `fs.writeText` 是无条件的（导出字幕时就该无条件覆盖），而项目文件一旦
   * 被静默覆盖，丢的是一整部片子的字幕。所以这里单开一个带 `allowOverwrite`
   * 的入口，判定放在主进程，避免「渲染进程判完、写盘之间又被建了一个同名文件」
   * 这种时隙。
   */
  project: {
    /** 保存对话框。只选位置与文件名，`.xbsgp` 后缀由主进程补齐 */
    pickSave: (options?: { defaultName?: string; defaultDir?: string }) => Promise<string | null>
    /** 打开对话框，只列 `.xbsgp` */
    pickOpen: () => Promise<string | null>
    /**
     * 取走「等着被打开」的项目路径（双击 `.xbsgp` 时由主进程暂存）。
     * 取完即清，重复调用拿到 null。
     */
    takePending: () => Promise<string | null>
    /** 有新的待打开项目时收到通知，随后调用 `takePending()` 取走 */
    onPending: (cb: () => void) => () => void
    /**
     * 写盘。
     * `allowOverwrite` 为 false 时，目标已存在直接拒绝（`code: 'exists'`）——
     * 这是「保存到自己的路径」与「另存为」的唯一区别。
     */
    write: (
      p: string,
      content: string,
      allowOverwrite: boolean,
    ) => Promise<{ ok: boolean; code?: 'exists' | 'io'; message?: string }>
    /**
     * 重命名磁盘上的项目文件。
     *
     * 项目名与磁盘文件名必须始终一致 —— 否则用户去文件夹里按侧栏显示的名字
     * 找，什么都找不到。所以改名要走真正的 `rename`，而不是「另存一份再把
     * 旧的删掉」（那中间有一段时间磁盘上有两份，删失败就留下两个废文件）。
     */
    rename: (
      from: string,
      to: string,
    ) => Promise<{ ok: boolean; code?: 'exists' | 'io'; message?: string }>
    /** 删除磁盘上的项目文件（连同 `.bak`）。侧栏「删除项目…」用 */
    delete: (target: string) => Promise<{ ok: boolean; code?: 'io'; message?: string }>
  }

  clipboard: {
    write: (text: string) => Promise<boolean>
    /** 读取剪贴板文本。AI 校对用它接回用户从网页版复制的结果 */
    readText: () => Promise<string>
  }

  /**
   * AI 校对辅助窗口。
   *
   * 走「剪贴板中转」：软件不代用户发起请求，提示词由用户手工粘贴到网页版 AI，
   * 结果再复制回来。主窗口与辅助窗口是两个渲染进程，数据只能经主进程中转。
   */
  assist: {
    /** 主窗口侧：带数据打开辅助窗口 */
    open: (payload: AssistReviewPayload) => Promise<{ ok: boolean }>
    /** 辅助窗口侧：取回主窗口交过来的数据 */
    payload: () => Promise<AssistReviewPayload | null>
    setAlwaysOnTop: (value: boolean) => Promise<boolean>
    isAlwaysOnTop: () => Promise<boolean>
    /** 辅助窗口侧：提交校对结果，由主进程转给主窗口执行覆盖 */
    submit: (payload: AssistSubmitPayload) => void
    /** 关闭辅助窗口 */
    close: () => void
    /** 主窗口侧：把被别的窗口盖住的辅助窗口重新拉到最前 */
    focus: () => Promise<{ ok: boolean }>
    /** 主窗口侧：接收校对结果 */
    onResult: (cb: (payload: AssistSubmitPayload) => void) => () => void
    /** 主窗口侧：辅助窗口已关闭（主界面据此解除压暗） */
    onClosed: (cb: (payload: boolean) => void) => () => void
    /** 辅助窗口侧：窗口被重复打开时重新取一次数据 */
    onRefresh: (cb: (payload: boolean) => void) => () => void
    /** 辅助窗口侧：放弃当前进度，关窗并把主窗口带到设置页的 API 管理 */
    gotoSettings: () => Promise<{ ok: boolean }>
  }

  /**
   * 录制音频窗口。
   *
   * 采集（系统声音 / 麦克风 / Web Audio 混音 / WAV 编码）全在渲染进程里做，
   * 主进程只提供三件渲染进程做不到的事：开窗、关窗裁决、把 WAV 写到用户选的位置。
   *
   * **保存好的文件不能由录音窗口自己入队**：主窗口与录音窗口是两个渲染进程，
   * Pinia store 不共享 —— 在录音窗口里 `addFiles` 只会加进它自己那份空工程，
   * 窗口一关就没了。所以走 `submit()` 递给主进程、再由主窗口接收（`onSaved`）。
   */
  record: {
    /** 主窗口侧：打开录音窗口 */
    open: () => Promise<{ ok: boolean }>
    /** 主窗口侧：把被别的窗口盖住的录音窗口重新拉到最前 */
    focus: () => Promise<{ ok: boolean }>
    close: () => void
    /** 录音窗口侧：录制中或有未保存编辑时，让用户在原生确认框里裁决 */
    confirmDiscard: (options: { message?: string; detail?: string }) => Promise<boolean>
    onCloseRequest: (cb: () => void) => () => void
    ackCloseRequest: () => void
    forceClose: () => void
    /** 录音窗口侧：保存 WAV。返回落盘路径，用户取消时返回 null */
    save: (payload: { data: Uint8Array; defaultName?: string }) => Promise<string | null>
    /** 录音窗口侧：把落盘路径交给主进程转发给主窗口入队 */
    submit: (filePath: string) => void
    /** 主窗口侧：收到录音窗口保存的文件，入队 */
    onSaved: (cb: (filePath: string) => void) => () => void
    /** 主窗口侧：录音窗口已关闭（主界面据此解除压暗） */
    onClosed: (cb: (payload: boolean) => void) => () => void
  }

  /** 模型管理：真实下载（断点续传 + 镜像回退）、删除与进度事件 */
  models: {
    /** 可下载模型的目录（含架构 / 发行者 / 协议 / 体积） */
    catalog: () => Promise<ModelCatalogItem[]>
    download: (key: string) => Promise<{ ok: boolean }>
    cancelDownload: (key: string) => Promise<{ ok: boolean }>
    /** 正在下载的 key 列表（界面重开后恢复进度状态用） */
    downloads: () => Promise<string[]>
    /** 删除模型。id 为纯标识名，kind 决定删文件还是删目录 */
    remove: (id: string, kind: ModelKind) => Promise<{ ok: boolean }>
    /** 当前模型存储位置 */
    getDir: () => Promise<{ dir: string; defaultDir: string; custom: string }>
    /** 设置自定义模型目录（主进程会真写一个探针文件验证可写）。传空串恢复默认 */
    setDir: (dir: string) => Promise<{ ok: boolean; dir?: string; message?: string }>
    /** 在系统文件管理器里打开模型文件夹 */
    openDir: () => Promise<{ ok: boolean; message?: string }>
    /**
     * 当前生效模型与架构。传设置里存的标识，主进程负责判定架构并记住 ——
     * 界面不要自己按文件名猜架构。没有可用模型时 entry 为 null。
     */
    active: (id: string, arch?: ArchChoice) => Promise<ActiveModelInfo>
    /** 重新扫一遍模型目录（用户在资源管理器里动了文件之后用） */
    refresh: () => Promise<ModelFileInfo[]>
    /**
     * 这次实际会用哪个模型。传设置里的标识，失效时主进程会回退到
     * 任一已装模型并告诉你是谁 —— 界面据此标「使用中」，不要自己拿名字比。
     */
    resolve: (
      file: string,
    ) => Promise<{
      id: string
      name: string
      path: string
      source: string
      arch: string
      kind: ModelKind
    } | null>
    onProgress: (cb: (payload: ModelDownloadEvent) => void) => () => void
  }

  /**
   * 更新检查。**只检查，不下载不安装** —— 主进程读一份 JSON 清单回来比版本号，
   * 剩下的交给界面提示，用户自己去官网下载。
   */
  update: {
    /** 读清单并比版本。永不 reject，失败信息在返回值里（见 UpdateCheckResult） */
    check: () => Promise<UpdateCheckResult>
    /** 用系统默认浏览器打开外部链接。只放行 https，其余一律拒绝 */
    openUrl: (url: string) => Promise<{ ok: boolean; message?: string }>
  }

  engine: {
    status: () => Promise<EngineStatusResult>
    load: (opts?: { model?: string; backend?: InferenceBackend; arch?: ArchChoice }) => Promise<
      EngineLoaded & { ok: boolean; backend: EngineActiveBackend }
    >
    unload: () => Promise<{ ok: boolean }>
    transcribe: (opts: TranscribeOptions) => Promise<TranscribeResult>
    /** 说话人分离。与当前识别模型无关，两套架构都能用 */
    diarize: (opts: DiarizeOptions) => Promise<DiarizeResult>
    /** 单条声纹向量：实时纪要逐段给讲话人打标签 */
    embed: (opts: { audio: string; threads?: number }) => Promise<EngineEmbedResult>
    onDiarizeProgress: (cb: (payload: { taskId: string | null; percent: number }) => void) => () => void
    abort: () => Promise<{ ok: boolean }>
    onStream: (cb: (payload: EngineStreamEvent) => void) => () => void
    onLog: (cb: (payload: EngineLogEvent) => void) => () => void
    onExit: (cb: (payload: EngineExitEvent) => void) => () => void
  }

  /**
   * 诊断信息导出。
   *
   * 用户经 B 站私信反馈时，没法要求他去翻事件查看器。主进程把环境摘要、
   * 引擎状态、最近退出码、**Vulkan 全局层清单**和引擎日志尾部收成一个文件，
   * 用户只要把文件发过来。
   */
  diag: {
    export: () => Promise<{ ok: boolean; file?: string; message?: string }>
  }

  /**
   * 外部 AI 接口（OpenAI 兼容的 Chat Completions）。
   *
   * API Key 只在主进程里，用 safeStorage 加密后存盘；这里没有任何方法能取回
   * 明文 Key。`getConfig` 只告诉渲染进程「有没有 Key」与指纹。
   */
  api: {
    getConfig: () => Promise<AiApiConfig>
    saveConfig: (patch: AiApiConfigPatch) => Promise<AiApiSaveResult>
    /** 用当前（或传入的）地址、Key 访问 /models，验证连通性与 Key 是否有效 */
    test: (options?: { baseUrl?: string; apiKey?: string }) => Promise<AiApiTestResult>
    /** 取服务商的模型列表（设置页「获取可用模型」） */
    listModels: (options?: { baseUrl?: string; apiKey?: string }) => Promise<AiApiModelsResult>
    /** 发一次非流式的对话请求，返回回复正文、用量与耗时 */
    chat: (options: { task: AiApiTask; prompt: string; system?: string }) => Promise<AiApiChatResult>
    abort: () => Promise<{ ok: boolean }>
  }

  /** 主窗口侧：别的窗口请求它导航（例如去设置页的某一节） */
  onNavigate: (cb: (payload: { view: 'settings'; anchor?: string }) => void) => () => void
}

/* ------------------------------------------------------------------ 外部 AI API */

/** 外部 AI 接口能用于哪些功能：校对、翻译、实时纪要纠错 */
export type AiApiTask = 'review' | 'translate' | 'meeting'

export interface AiApiConfig {
  /** 选中的服务商预设 id（src/data/apiProviders.ts）；自定义为 'custom'，未选为空串 */
  provider: string
  baseUrl: string
  model: string
  enabled: { review: boolean; translate: boolean; meeting: boolean }
  /** 是否已保存 API Key（永远不返回 Key 本身） */
  hasKey: boolean
  /** 已保存 Key 的尾部指纹，例如「…ab12」；没有 Key 时为空串 */
  keyHint: string
  /** 已保存的 Key 属于哪一家服务商；当前选的是别家时需要重新填写 */
  keyProvider: string
  /** 系统凭据加密是否可用（Windows 上是 DPAPI） */
  secure: boolean
}

export interface AiApiConfigPatch {
  provider?: string
  baseUrl?: string
  model?: string
  /** 新密钥；留空表示保持已保存的那份 */
  apiKey?: string
  /** 删除已保存的密钥（同时会关闭所有功能的 API 模式） */
  clearKey?: boolean
  enabled?: Partial<{ review: boolean; translate: boolean; meeting: boolean }>
}

export type AiApiSaveResult =
  | { ok: true; config: AiApiConfig }
  | { ok: false; message: string; config: AiApiConfig }

export interface AiApiTestResult {
  ok: boolean
  message: string
  models?: string[]
}

/** 取模型列表的结果 */
export type AiApiModelsResult =
  | { ok: true; models: string[] }
  | { ok: false; message: string; models: string[] }

/** 一次调用的用量。服务商没返回的字段为 null，不编造 */
export interface AiApiUsage {
  prompt: number | null
  completion: number | null
  total: number
  /** 输入里命中提示词缓存的 Token（DeepSeek 的 prompt_cache_hit_tokens 或 OpenAI 的 cached_tokens） */
  cacheHit: number | null
  /** 输入里未命中缓存的 Token */
  cacheMiss: number | null
}

export type AiApiChatResult =
  | {
      ok: true
      content: string
      usage: AiApiUsage | null
      model: string
      finishReason: string | null
      elapsedMs: number
    }
  | { ok: false; message: string; status?: number }

/** 一个待校对的文件 */
export interface AssistReviewTarget {
  /** 目标条目 id（可能是合并产物） */
  fileId: string
  fileName: string
  /** 时长（秒）：校验模型返回的时间码有没有跑飞，多文件时也用于提示词边界 */
  durationSec: number
  /** 已识别的条数，选择列表里展示 */
  segmentCount: number
  /** 待校对条目 */
  segments: SubtitleSegment[]
}

/**
 * 影响提示词措辞的设置快照。
 *
 * 提示词**不在主窗口构建** —— 用户要在辅助窗口第 1 步挑文件、贴文案，
 * 这些都决定提示词长什么样。所以只把「原料」送过去，现拼。
 */
export interface AssistReviewSettings {
  language: string
  autoDetectLanguage: boolean
  punctuation: PunctuationOptions
  maxCharsPerLine: number
  maxCharsPerLineEn: number
  maxLinesPerSegment: number
  maxSegmentDuration: number
  /** 手填热词（逗号或换行分隔） */
  promptTerms: string
  /** 勾选的词库 id，辅助窗口按字幕内容挑命中项 */
  lexiconIds: string[]
}

/**
 * 辅助窗口的任务类型。
 *
 * 校对与翻译共用同一个辅助窗口，因为两者的交互骨架完全一样（复制提示词 →
 * 粘贴结果 → 校验 → 回写），差别只在提示词措辞、校验规则与回写方式。
 * 再开一个窗口只会让「窗口管理、置顶、剪贴板中转」这些公共部分重复一遍。
 */
export type AssistTask = 'review' | 'translate'

/** 交给辅助窗口的数据（校对与翻译共用） */
export interface AssistReviewPayload {
  /** 可处理的文件。独立模式下可能是多个，合并模式下只有合并产物那一个 */
  targets: AssistReviewTarget[]
  settings: AssistReviewSettings
  /** 任务类型。缺省按 'review' 处理（老调用点不受影响） */
  task?: AssistTask
  /** 翻译的目标语言（自然语言，如「英语」）。task 为 translate 时有值 */
  targetLang?: string
}

/** 辅助窗口确认后回传给主窗口的结果 */
export interface AssistSubmitPayload {
  /** 回传任务类型，主窗口据此分派到「校对写回」还是「翻译写回」 */
  task?: AssistTask
  /** 翻译的目标语言码 */
  lang?: string
  /** 每个文件的结果，顺序与 payload.targets 中「被选中的」一致 */
  results: {
    fileId: string
    /**
     * 本次结果对应的字幕 id（顺序与提示词里的序号一致）。
     *
     * 只在**用户选了部分范围**时才带：主窗口据此只替换这一段，范围外的条目
     * 一条都不动。缺省表示「整份重建」—— 那是范围=全部时的旧语义，保持不变。
     */
    ids?: string[]
    /** 校对结果：整条替换，时间码可重排 */
    cues?: { start: number; end: number; text: string }[]
    /** 翻译结果：按序号的译文，**不含时间码**，按位置贴回 */
    lines?: string[]
  }[]
}

// ---------------------------------------------------------------- 更新检查

/** 失败原因分类。界面按它决定显示 HTTP 三位码还是简短说明 */
export type UpdateFailReason = 'http' | 'network' | 'timeout' | 'format' | 'unknown'

/** 清单里的下载入口 */
export interface UpdateDownload {
  label: string
  url: string
}

/**
 * 更新检查的结果。
 *
 * `ok: false` 表示**没查到**（网络、HTTP、格式问题），不是「没有新版本」——
 * 后者是 `ok: true` 且 `state: 'latest'`。这个区分很重要：
 * 查不到时界面要显示原因，而不是假装「已是最新」。
 */
export interface UpdateCheckResult {
  ok: boolean
  state: 'latest' | 'update' | 'error'
  /** 本机版本 */
  current: string
  /* ---- ok: true ---- */
  /** 清单里的最新版本 */
  latest?: string
  /** 清单日期（优先 updated，退回 latest 那条发布的日期） */
  updated?: string
  /** 软件全名 */
  name?: string
  /** 官网地址。界面「前往官网更新」用它，缺失时退回内置品牌地址 */
  homepage?: string
  download?: UpdateDownload | null
  /* ---- ok: true 且 state: 'update' ---- */
  /** 一条概括 */
  highlight?: string
  /** 升级方式说明 */
  upgradeHint?: string
  /** 本次更新的条目，来自清单里 latest 对应的那条 releases */
  notes?: string[]
  /** 该条发布的标题 */
  releaseTitle?: string
  /* ---- ok: false ---- */
  reason?: UpdateFailReason
  /** HTTP 状态码。网络层失败（连不上、超时）时为 null */
  code?: number | null
  message?: string
}

/**
 * 解码缓存的统计（主进程 `media-cache.js` 的 `stats()`）。
 *
 * 为什么需要它：这份缓存是**源采样率**的单声道 PCM，48kHz 一小时 345MB，
 * 光靠 3 天过期管不住体积 —— 所以有 `limit` 那道硬上限，也要让用户看得见。
 */
export interface MediaCacheStats {
  /** 当前总占用（字节） */
  bytes: number
  /** 缓存文件数 */
  count: number
  /** 总容量上限（字节），超了主进程按最久未用淘汰 */
  limit: number
  /** 缓存目录的绝对路径，设置页显示与「打开文件夹」用 */
  dir: string
  /** 文件列表，按时间**倒序**（最近转的在前） */
  files: MediaCacheFile[]
}

export interface MediaCacheFile {
  /** 文件名（sha1 前 24 位 + .wav） */
  name: string
  bytes: number
  /** 修改时间戳（毫秒）。这就是「最后一次使用」的判据 */
  mtime: number
  /** 源文件名。只在本进程内转过才有值，重启后为空 */
  source: string
  /** 本次运行中用过 —— 自动清理会跳过它 */
  inUse: boolean
}

/**
 * 一份可以恢复的自动草稿。
 *
 * `id` 同时是文件名主干：恢复时沿用它，之后再写草稿就落在同一份文件上，
 * 不会因为重启而留下孤儿文件。
 */
export interface AutosaveDraft {
  id: string
  /** 草稿文件本身的位置（`.xbsgp` 文本，可直接喂给打开项目的流程） */
  path: string
  /** 项目名，只用于提示。索引丢了就是空串 */
  name: string
  /**
   * 这份草稿对应的**用户文件**（用户按过保存的那个 `.xbsgp`）。
   *
   * 恢复时把路径还原成它、状态标成未保存 —— 与记事本一致：内容回来了，
   * 「还没存」这件事没变，按一次保存就覆盖回原文件。
   */
  savedPath: string
  /** 最后一次写盘的时间（毫秒） */
  savedAt: number
  bytes: number
}
