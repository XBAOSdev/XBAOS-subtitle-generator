/**
 * Electron 主进程。
 *
 * 职责边界很窄，只做渲染进程做不到的三类事：
 *   1. 窗口与生命周期
 *   2. 文件系统与系统对话框（渲染进程在 file:// 下拿不到真实路径）
 *   3. 托管识别引擎进程（subprocess 只有主进程能起）
 *
 * 所有业务逻辑都在渲染进程里，主进程只做转发。这样前端仍然可以用浏览器
 * 直接预览（`npm run dev:ui`），不依赖 Electron。
 */

import { app, BrowserWindow, dialog, ipcMain, nativeTheme, net, screen, session, shell, clipboard, desktopCapturer } from 'electron'
import { registerAiApi } from './ai-api.js'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { EngineClient, EngineCanceledError, EngineCrashError } from './engine-client.js'
import { PlayableCache, needsSystemDecoder } from './media-cache.js'
import { concatWav } from './wav-export.js'
import {
  createNote as meetingCreate,
  getDiarize as meetingGetDiarize,
  getLanguage as meetingGetLanguage,
  getSpeakers as meetingGetSpeakers,
  getRoot as meetingRoot,
  listNotes as meetingList,
  mergeChunks as meetingMerge,
  notesStats as meetingStats,
  openRoot as meetingOpenRoot,
  readAsset as meetingReadAsset,
  readClipboardImage,
  readNote as meetingRead,
  removeNote as meetingRemove,
  renameNote as meetingRename,
  revealNote as meetingReveal,
  saveAsset as meetingSaveAsset,
  removeFile as meetingRemoveFile,
  saveChunk as meetingSaveChunk,
  saveReport as meetingSaveReport,
  setDiarize as meetingSetDiarize,
  setLanguage as meetingSetLanguage,
  setSpeakers as meetingSetSpeakers,
  setRoot as meetingSetRoot,
  writeNote as meetingWrite,
} from './meeting.js'
import { decodeTextAuto, encodeSubtitle } from './encoding.js'
import {
  PROJECT_EXT,
  deleteProjectFile,
  renameProjectFile,
  withProjectExt,
  writeProjectFile,
} from './project-file.js'
import { ModelDownloader } from './model-download.js'
import {
  ARCH_INFO,
  ARCH_SHERPA,
  ARCH_WHISPER,
  FALLBACK_ORDER,
  archLabel,
  capsOf,
  findCatalog,
  publicCatalog,
} from './model-catalog.js'
import { clearArchCache, listModels, resolveModel } from './models.js'
import { MANIFEST_URL, allowedExternalUrl, checkForUpdate, isAllowedExternalHost } from './update.js'
import {
  DIARIZATION_FILES,
  diarizationModelDir,
  modelSearchDirs,
  resolveEngineExe,
  resolveRendererDist,
  repoRoot,
  userModelsDir,
  writableModelsDir,
} from './paths.js'

/*
 * 数据目录**钉死**，不随产品名走。
 *
 * 默认值是 `%APPDATA%/<app.getName()>`，而 `getName()` 认的是打包后
 * package.json 里的 `productName`。也就是说产品名一改，设置、模型缓存、
 * 主题、日志会一起搬到一个新目录里 —— 用户看到的是「软件像刚装好的」，
 * 那 1.6 GB 模型还得重下。
 *
 * 所以这里显式写死成改名前的目录名。它只是磁盘上的一个文件夹名，界面上
 * 不出现，用户看不见；换来的是**改名对既有数据零影响**。以后产品名再变，
 * 这一行也不动。
 *
 * 例外：命令行带了 `--user-data-dir` 就**不动**。探针靠它起一次性目录
 * 来假装「一台干净的机器」；硬钉死会让探针实例与用户正在跑的实例抢同一把
 * 单实例锁，于是探针刚起来就自我退出（报「调试端口就绪前退出」）。
 */
if (!process.argv.some((arg) => arg.startsWith('--user-data-dir'))) {
  app.setPath('userData', path.join(app.getPath('appData'), 'xbaos-subtitle-generator'))
}

// 同一时刻只允许一个实例：引擎进程和模型都是独占资源，跑两份没有意义
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
}

/** @type {BrowserWindow | null} */
let mainWindow = null

/**
 * 主窗口的关窗闸门。
 *
 * 「有没有未保存的内容」只有渲染进程知道（数据在它那儿），所以关窗是
 * 「主进程问 → 渲染进程裁决 → 回话放行」的两段式。`closeApproved` 就是放行标志：
 * 第一次 close 被拦下，用户在原生确认框里点了「仍要关闭」之后才置真。
 *
 * `closeWatchdog` 是兜底：万一渲染进程卡死（或干脆崩了）没有回话，
 * 4 秒后无条件放行 —— 窗口关不掉只能去杀进程，那更糟。
 */
let closeApproved = false
let closeWatchdog = null

/**
 * 「AI 校对」辅助窗口。
 *
 * 用户要跳出软件去网页版 AI 里操作，复制提示词、粘贴结果、再复制回来，
 * 所以这个窗口必须一直能看见 —— 默认置顶，也因此得是独立窗口而不是模态弹窗
 * （模态会把主窗口按住，用户反而没法对照着看）。
 * @type {BrowserWindow | null}
 */
let assistWindow = null

/**
 * 辅助窗口的数据：提示词全文 + 待校对的条目清单 + 校验用的片长。
 *
 * 主窗口与辅助窗口是两个独立的渲染进程，Pinia store 不共享，
 * 只能从主进程中转一趟。窗口关闭即清空。
 * @type {object | null}
 */
let assistPayload = null

/**
 * 「录制音频」窗口。与辅助窗口同一套形态（独立窗口 + 主界面压暗 + 关窗两段式），
 * 但**置顶、数据中转、关闭保护都是各自独立的一份** —— 两个窗口可能先后开着，
 * 共用一组标志的话，先关的那个会把后开的那个的锁一起解掉。
 * @type {BrowserWindow | null}
 */
let recordWindow = null

/** 录音窗口的关窗闸门。语义与主窗口的 `closeApproved` 完全一致，只是各管各的 */
let recordCloseApproved = false
let recordCloseWatchdog = null

/** @type {EngineClient | null} */
let engine = null

/** 当前正在跑的识别任务，保证同一时刻只有一个 */
let activeTask = null

/**
 * 用户自定义的模型目录。渲染进程启动时同步过来（设置存在 localStorage 里）。
 * 空串表示用默认位置。设了它之后**旧目录不再参与扫描** —— 见 paths.js。
 */
let customModelsDir = ''

/** 模型下载器。注册 IPC 时构造，事件统一转发给渲染进程 */
let modelDownloader = null

/** 渲染进程可见的模型目录条目。下载地址由主进程内部维护，不下发 */
const MODEL_CATALOG_PUBLIC = publicCatalog()

const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL || 'http://localhost:5173'
const isDev = !app.isPackaged

/**
 * 版本清单地址。
 *
 * 允许用环境变量覆盖：Electron 探针会起一个本地 HTTP 服务把它指过去，
 * 否则测「读不到清单」这条分支就只能靠真的断网。
 */
const UPDATE_URL = process.env.XBAOS_UPDATE_URL || MANIFEST_URL

// ---------------------------------------------------------------- 引擎装配

/** 模型查找上下文。集中构造一次，免得各处漏传某个字段导致开发态找不到模型。 */
function modelCtx() {
  return {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    userDataPath: app.getPath('userData'),
    customModelsDir,
  }
}

/**
 * 引擎可执行文件的查找。按架构分：whisper 走 ggml 引擎，其余走 ONNX 引擎。
 *
 * @param {string} [arch] 不传就按 whisper 找 —— 用于「还不知道用哪个模型」的
 *   诊断场景（关于页 / 日志），真正跑识别时调用方一定有架构。
 */
function engineInfo(arch = ARCH_WHISPER) {
  const { exe, source } = resolveEngineExe({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    arch,
  })
  return { exe, source }
}

/**
 * 「可播放音频」缓存（m4a / mp4 / aac 靠它才能试听与画波形）。
 *
 * 懒建：`app.getPath('userData')` 在模块加载阶段还不一定稳（用户可能用
 * `--user-data-dir` 覆盖过），第一次真正用到时再算。
 * 引擎路径每次现取 —— 用户可能刚切换模型架构，换来了另一个引擎。
 */
let playableCache = null
function getPlayableCache() {
  if (!playableCache) {
    playableCache = new PlayableCache({
      cacheDir: path.join(app.getPath('userData'), 'media-cache'),
      engineExe: () => {
        for (const arch of [ARCH_SHERPA, ARCH_WHISPER]) {
          const { exe } = engineInfo(arch)
          if (exe) return exe
        }
        return ''
      },
    })
  }
  return playableCache
}

/**
 * 把「渲染进程给的模型标识」解析成**这次真正要跑的模型**。
 *
 * 三种入参：什么都不传（按兜底顺序挑）、给标识（文件名或目录名）、
 * 给绝对路径（高级用户手动指定）。返回条目里带 arch —— 主进程据此
 * 决定 spawn 哪个引擎，渲染层据此决定哪些功能要灰掉。
 *
 * @returns {{entry: object, fellBack: boolean} | null}
 */
function resolveModelEntry(requested) {
  return resolveModel(typeof requested === 'string' ? requested : '', modelCtx())
}

/**
 * 「这次到底会用哪个模型」的只读查询：不发事件、不产生副作用。
 *
 * 界面的「使用中」标记走这里，判断规则只在主进程存一份 —— 渲染进程
 * 若自己再算一遍（拿设置里的文件名比一比），文件被手动删掉之后就会
 * 留下一个「使用中」的空壳，点「切换使用」又切不过去。
 *
 * 刻意不发 `fallback` 事件：打开模型页看看不该冒出一条警告。
 */
function resolveModelInfo(requested) {
  const hit = resolveModelEntry(requested)
  if (!hit) return null
  const { entry } = hit
  return {
    id: entry.id,
    name: entry.name,
    path: entry.path,
    source: entry.source,
    arch: entry.arch,
    kind: entry.kind,
    fellBack: hit.fellBack,
  }
}

/**
 * 同 resolveModelEntry，但会**通知界面**「选过的模型被删了，已回退」。
 *
 * 用于真正要跑识别的路径（engine:load / engine:transcribe），不用于只读查询 ——
 * 打开模型页看看不该冒出一条警告。
 */
function resolveModelForRun(requested, arch) {
  const hit = resolveModelEntry(requested)
  if (!hit) return null
  if (hit.fellBack && requested) {
    send('engine:stream', {
      taskId: null,
      msg: {
        type: 'fallback',
        from: requested,
        to: hit.entry.id,
        reason: `所选模型 ${requested} 不存在，已回退到 ${hit.entry.name}`,
      },
    })
  }
  return { ...hit, entry: applyArchOverride(hit.entry, arch) }
}

/**
 * 记住「上次用的模型与架构」。
 *
 * 为什么单独存一份：模型页顶端要显示当前架构，而判定架构要看模型文件内容
 * （ONNX 目录要读 tokens.txt）。记下来之后界面上可以先按记录的架构渲染，
 * 只有真的换了模型或文件失效才重判 —— 这就是「不要每次都检查一遍」。
 *
 * 与主题偏好同一个套路：写独立小文件，不动渲染进程的 localStorage，
 * 避免出现两份设置真相源。
 */
function modelStatePath() {
  return path.join(app.getPath('userData'), 'model-state.json')
}

function readModelState() {
  try {
    const raw = JSON.parse(readFileSync(modelStatePath(), 'utf8'))
    if (raw && typeof raw.id === 'string' && typeof raw.arch === 'string') return raw
  } catch {
    /* 没有记录、或文件坏了，按没记录处理 */
  }
  return null
}

async function writeModelState(state) {
  try {
    await fs.writeFile(modelStatePath(), JSON.stringify(state), 'utf8')
  } catch (err) {
    console.warn(`[models] 记录当前架构失败：${err.message}`)
  }
}

/**
 * 自定义模型目录的落地文件。
 *
 * 渲染进程那份设置存在 localStorage 里，主进程读不到；而「模型在哪」必须在
 * 主进程侧就知道（下载落点、扫描范围、打开文件夹）。所以单独记一份副本 ——
 * 与主题偏好同一个套路，不追求两份同步，只记这一个值。
 *
 * 没有它的话，用户换到 D 盘后一重启就回落到默认目录，界面显示「没检测到
 * 模型」，而文件其实好好躺在新目录里。
 */
function modelsDirStatePath() {
  return path.join(app.getPath('userData'), 'models-dir.json')
}

/** 读上次设置的自定义目录。目录已不存在（移动硬盘拔了、被删了）就当没设过 */
function readCustomModelsDir() {
  try {
    const raw = JSON.parse(readFileSync(modelsDirStatePath(), 'utf8'))
    const dir = raw && typeof raw.dir === 'string' ? raw.dir.trim() : ''
    if (!dir) return ''
    return existsSync(dir) ? dir : ''
  } catch {
    return ''
  }
}

function writeCustomModelsDir(dir) {
  void fs
    .writeFile(modelsDirStatePath(), JSON.stringify({ dir }), 'utf8')
    .catch((err) => console.warn(`[models] 记录模型目录失败：${err.message}`))
}

/**
 * 把用户手动指定的架构盖到模型条目上。
 *
 * 只认 `whisper` / `sherpa` 两个值，其余（含 `auto`、空值、垃圾值）一律不管，
 * 保持主进程按内容判定的结论 —— 界面传什么都不能让引擎跑错，除非它明确指定了
 * 一个存在的架构。
 *
 * 不做「模型与架构是否匹配」的校验：用户自己放的权重只有他知道该交给谁，
 * 匹配与否由引擎加载模型时的报错回答。
 */
function applyArchOverride(entry, arch) {
  if (!entry || typeof arch !== 'string') return entry
  if (!ARCH_INFO[arch] || entry.arch === arch) return entry
  return { ...entry, arch }
}

/**
 * 当前生效模型 + 架构的快照。
 *
 * 先看记录的架构是否仍然成立（同一个标识、架构判定一致），成立就直接用，
 * 省掉读 tokens.txt；不成立才更新记录。
 */
function activeModelSnapshot(requested, arch) {
  const entry = resolveModelEntry(requested)?.entry ?? null
  if (!entry) return { entry: null, arch: '', archLabel: '', caps: capsOf(''), archForced: false }

  const effective = applyArchOverride(entry, arch)
  const saved = readModelState()
  if (!saved || saved.id !== effective.id || saved.arch !== effective.arch) {
    void writeModelState({ id: effective.id, arch: effective.arch, at: Date.now() })
  }

  return {
    entry: {
      id: effective.id,
      name: effective.name,
      path: effective.path,
      kind: effective.kind,
      size: effective.size,
      source: effective.source,
      builtin: effective.builtin,
      catalogKey: effective.catalogKey,
      variant: effective.variant,
    },
    arch: effective.arch,
    archLabel: archLabel(effective.arch),
    caps: capsOf(effective.arch),
    archForced: effective.arch !== entry.arch,
  }
}

// ---------------------------------------------------------------- 引擎诊断
//
// 这一组只在引擎出问题时才有用，但缺了它就没有任何现场可查：
// 之前 stderr 只 send('engine:log') 给渲染层，而 src/ 里没有任何监听方、
// 也不落盘 —— 用户报「点识别就崩」时，连崩溃前最后一行都拿不到。

const execFileAsync = promisify(execFile)

/** 引擎日志、崩溃现场、诊断包都放这里 */
function logsDir() {
  return path.join(app.getPath('userData'), 'logs')
}

function dateStamp(withTime = false) {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  if (!withTime) return day
  return `${day}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

let logsDirReady = false
function ensureLogsDir() {
  if (logsDirReady) return Promise.resolve()
  return fs
    .mkdir(logsDir(), { recursive: true })
    .then(() => {
      logsDirReady = true
    })
    .catch(() => {
      /* 日志目录建不出来不能影响识别 */
    })
}

/** 引擎日志按天落盘 */
function writeEngineLog(level, text) {
  ensureLogsDir()
    .then(() =>
      fs.appendFile(
        path.join(logsDir(), `engine-${dateStamp()}.log`),
        `[${new Date().toISOString()}] [${level}] ${text}\n`,
      ),
    )
    .catch(() => {
      /* 同上，静默 */
    })
}

/**
 * 最近若干条引擎日志的内存副本。
 * 崩溃后进程已经没了，日志文件里的最后一行可能还没 flush，
 * 这份副本用来拼崩溃现场和诊断包。
 */
const engineLogTail = []
const ENGINE_LOG_TAIL_MAX = 300

function rememberEngineLog(level, text) {
  engineLogTail.push({ at: new Date().toISOString(), level, text })
  if (engineLogTail.length > ENGINE_LOG_TAIL_MAX) {
    engineLogTail.splice(0, engineLogTail.length - ENGINE_LOG_TAIL_MAX)
  }
}

/**
 * 为什么要把「Vulkan 是否被禁用」存到磁盘。
 *
 * 用户的机器上只要有一个坏掉的 Vulkan 隐式层，引擎每次加载模型都会
 * 0xC0000005。识别失败后我们确实能自动降级，但如果不记住，用户下次
 * 打开软件又要再崩一次才降 —— 那是能避免的重复伤害。
 */
function engineStatePath() {
  return path.join(app.getPath('userData'), 'engine-state.json')
}

function readVulkanDisabled() {
  try {
    return JSON.parse(readFileSync(engineStatePath(), 'utf8'))?.vulkanDisabled === true
  } catch {
    return false
  }
}

function writeVulkanDisabled(value) {
  fs.mkdir(path.dirname(engineStatePath()), { recursive: true })
    .then(() => fs.writeFile(engineStatePath(), JSON.stringify({ vulkanDisabled: value === true }, null, 2)))
    .catch(() => {
      /* 记不住就算了，下次照常再试 */
    })
}

/**
 * 系统环境变量里是否已经要求禁用 Vulkan。
 *
 * 用户按排查建议手动设过 `GGML_DISABLE_VULKAN` 时会走到这里 —— 注意 ggml 只判断
 * `getenv(...) == nullptr`，所以**空字符串也算禁用**，这里必须跟它保持一致，
 * 否则界面会显示「自动（GPU）」而引擎实际在跑 CPU。
 */
function envDisablesVulkan() {
  return typeof process.env.GGML_DISABLE_VULKAN === 'string'
}

/**
 * 读 Vulkan 全局层的注册表项 —— 这是崩溃的**第一嫌疑清单**。
 *
 * 录屏、帧数、游戏加速、显卡厂商的覆盖层，都是往 ImplicitLayers 里塞一个
 * DLL，而这个 DLL 会在任何 Vulkan 应用创建实例时被无条件加载。它是静态
 * 环境信息，主进程在引擎死掉之后照样能读，不需要崩溃的进程配合。
 *
 * 用 reg.exe 而不是读注册表 API：Electron 没有内置注册表访问，而这里
 * 只在崩溃/导出诊断时跑一次，多进程开销无所谓。
 */
async function readVulkanLayers() {
  const targets = [
    ['HKLM', 'SOFTWARE\\Khronos\\Vulkan\\ImplicitLayers'],
    ['HKCU', 'SOFTWARE\\Khronos\\Vulkan\\ImplicitLayers'],
    ['HKLM', 'SOFTWARE\\Khronos\\Vulkan\\Drivers'],
    ['HKCU', 'SOFTWARE\\Khronos\\Vulkan\\Drivers'],
  ]

  // 并发读：崩溃现场要尽快落盘，四个键串行等下去最坏能拖十几秒
  const entries = await Promise.all(
    targets.map(async ([hive, key]) => {
      const full = `${hive}\\${key}`
      try {
        const { stdout } = await execFileAsync('reg', ['query', full], {
          windowsHide: true,
          timeout: 4000,
        })
        return [
          full,
          stdout
            .trim()
            .split(/\r?\n/)
            .map((s) => s.trimEnd())
            .filter(Boolean),
        ]
      } catch (err) {
        // 键不存在是常态（干净机器上就没有）；某些受限环境里 reg.exe 本身会被拦，
        // 那也只影响这一节内容，不能让整个诊断包失败
        return [full, [`(未找到或读取失败：${err.code ?? err.message})`]]
      }
    }),
  )

  return Object.fromEntries(entries)
}

/** 把 Windows 退出码翻译成人话，省得每次都要去查 */
function describeExitCode(code) {
  if (code === 0) return '正常退出'
  if (code === 3221225477) return '0xC0000005 访问违例（原生崩溃）'
  if (code === 3221225781) return '0xC0000135 缺少依赖 DLL'
  if (code === 3221225595) return '0xC000007B 映像格式不匹配（位数或 DLL 损坏）'
  if (typeof code === 'number') return `0x${(code >>> 0).toString(16).toUpperCase()}`
  return '(无退出码)'
}

function hostSummary() {
  const cpus = os.cpus()
  return [
    `平台：${process.platform} ${os.release()} (${os.arch()})`,
    `CPU：${cpus?.[0]?.model?.trim() ?? '(未知)'} × ${cpus?.length ?? 0}`,
    `内存：${(os.totalmem() / 1024 ** 3).toFixed(1)} GB`,
  ]
}

/** 崩溃时立刻落一份现场，下一次用户再反馈就有据可查 */
async function writeCrashReport(client, info) {
  try {
    await ensureLogsDir()
    const layers = await readVulkanLayers()
    const lines = [
      '小包听幕 引擎崩溃现场',
      `时间：${new Date().toLocaleString()}`,
      `版本：${app.getVersion()}`,
      `退出码：${info?.code ?? '(无)'} —— ${describeExitCode(info?.code)}`,
      `信号：${info?.signal ?? '(无)'}`,
      `引擎：${client?.exe ?? '(未知)'}`,
      `Vulkan 已禁用：${client?.disableVulkan ? '是' : '否'}`,
      ...hostSummary(),
      '',
      '--- Vulkan 全局层（第一嫌疑清单）---',
      ...Object.entries(layers).flatMap(([k, v]) => [k, ...v.map((s) => `  ${s}`), '']),
      '--- 引擎日志尾部 ---',
      ...engineLogTail.map((l) => `${l.at} [${l.level}] ${l.text}`),
      '',
    ]
    const file = path.join(logsDir(), `crash-${dateStamp(true)}.txt`)
    await fs.writeFile(file, lines.join('\n'), 'utf8')
    console.warn(`[engine] 崩溃现场已写入 ${file}`)
    return file
  } catch (err) {
    console.error(`[engine] 写崩溃现场失败：${err.message}`)
    return null
  }
}

/** 当前引擎进程对应的架构。空串表示还没定过。 */
let engineArch = ''

/**
 * 创建 / 复用引擎客户端。
 *
 * 这里**不校验 exe**：两套引擎是两个 exe，用哪个由模型架构决定，
 * 而模型要等渲染进程把设置同步过来之后才知道。真正的校验在
 * ensureEngineFor() 里 —— 那时已经知道该跑哪套了。
 */
function ensureEngine() {
  if (engine) return engine

  engine = new EngineClient('', [], { disableVulkan: readVulkanDisabled() || envDisablesVulkan() })
  engine.on('log', (level, text) => {
    rememberEngineLog(level, text)
    writeEngineLog(level, text)
    if (level === 'error' || level === 'warn') console.error(`[engine:${level}] ${text}`)
    else if (isDev) console.log(`[engine:${level}] ${text}`)
    mainWindow?.webContents.send('engine:log', { level, text })
  })
  engine.on('fallback', (msg) => {
    mainWindow?.webContents.send('engine:stream', { taskId: null, msg })
  })
  engine.on('exit', (info) => {
    mainWindow?.webContents.send('engine:exit', info)
    // 崩溃就立刻留现场：日志尾巴 + Vulkan 层清单，事后不用再求用户配合
    if (info?.crashed) {
      writeCrashReport(engine, info).then((file) => {
        if (file) mainWindow?.webContents.send('engine:crash', { code: info.code, report: file })
      })
    }
  })

  return engine
}

/**
 * 确保引擎实例指向**目标架构**的可执行文件。
 *
 * 换架构必须换进程：运行中的进程不可能改掉自己的可执行文件。
 * 已有进程时会先停掉它（模型也随之卸载），所以这个函数是异步的。
 *
 * @param {string} arch 'whisper' | 'sherpa'
 */
async function ensureEngineFor(arch) {
  const client = ensureEngine()
  const info = ARCH_INFO[arch] ?? ARCH_INFO[ARCH_WHISPER]
  const { exe, source } = engineInfo(info.id)

  if (!exe) {
    throw new Error(
      `找不到 ${archLabel(info.id)} 识别引擎。开发态请先编译（` +
        `whisper: engine/build.sh，ONNX: engine-onnx/build.sh）；` +
        `也可以用环境变量 ${info.envVar} 指定路径。`,
    )
  }

  if (engineArch !== info.id) {
    await client.setExe(exe)
    engineArch = info.id
    console.log(`[engine] 使用 ${archLabel(info.id)} 引擎 ${exe}（来源 ${source}）`)
  }
  return client
}

/**
 * 把界面上的「推理后端」意图落到引擎进程上。
 *
 * ⚠ `backend: 'cpu'` 只传参数是**不够的**。引擎里那个判断只影响 whisper 的
 * `use_gpu`，而 ggml 的 Vulkan 后端是在注册表构造时无条件初始化的
 * （`ggml-backend-reg.cpp` 的 `#ifdef GGML_USE_VULKAN`），跟 use_gpu 无关。
 * 要真正避开 Vulkan，只能在 spawn 时给 `GGML_DISABLE_VULKAN=1`；那是环境
 * 变量，进程跑起来就改不了，所以这里可能需要重启引擎。
 *
 * 显式选 vulkan/gpu 时反过来做：把上次崩溃记下的禁用清掉，给用户一次机会。
 */
async function applyBackendIntent(client, backend, arch = ARCH_WHISPER) {
  /*
   * ONNX 引擎只有 onnxruntime 的 CPU provider，上面那套 Vulkan 环境变量
   * 对它毫无意义 —— 直接按 cpu 回，不去动 whisper 那边记的状态。
   */
  if (arch !== ARCH_WHISPER) return 'cpu'

  if (backend === 'cpu') {
    if (!client.disableVulkan) await client.setDisableVulkan(true)
    return 'cpu'
  }
  if (backend === 'vulkan' || backend === 'gpu') {
    // 系统环境变量是外部强制的全局覆盖，界面改不动它
    if (envDisablesVulkan()) return 'cpu'
    if (client.disableVulkan) {
      await client.setDisableVulkan(false)
      writeVulkanDisabled(false)
    }
    return 'vulkan'
  }
  // auto：尊重上次降级的结果，不主动再撞一次
  return client.disableVulkan ? 'cpu' : 'auto'
}

// ---------------------------------------------------------------- 外观偏好

/**
 * 外观偏好的落地文件。
 *
 * 渲染进程把设置存在 localStorage 里（contextIsolation + file://，主进程读不到），
 * 但**首屏底色必须在窗口创建时就定下来** —— 那是页面还没跑起来之前的事。
 * 所以这里额外记一份极小的副本，只为了回答「下次启动画什么底色」这一个问题。
 *
 * 只存 `auto` / `light` / `dark` 三个值，不存别的设置，避免出现两份设置真相源。
 */
function themeStatePath() {
  return path.join(app.getPath('userData'), 'ui-theme.json')
}

/** 读上次记下的外观偏好。读不到就当 auto（跟随系统） */
function readThemeMode() {
  try {
    const raw = JSON.parse(readFileSync(themeStatePath(), 'utf8'))
    const mode = raw && raw.mode
    return mode === 'light' || mode === 'dark' ? mode : 'auto'
  } catch {
    return 'auto'
  }
}

/**
 * 毛玻璃偏好（标题栏 Acrylic 材质）。与主题同一个副本文件 —— 两者都是
 * 「窗口创建时就要定」的首屏参数，渲染进程的 localStorage 主进程读不到。
 * 缺省视为开启；不支持的环境（Win10 / 非 Windows）会静默回退纯色，无副作用。
 */
function readGlassPref() {
  try {
    const raw = JSON.parse(readFileSync(themeStatePath(), 'utf8'))
    return !(raw && raw.glass === false)
  } catch {
    return true
  }
}

/**
 * 副本文件是主题与毛玻璃两样东西共用的，写哪样都要**先读后并**，
 * 不能整文件覆盖 —— 否则存主题会把毛玻璃偏好抹掉，反之亦然。
 */
async function writeThemeState(patch) {
  let current = {}
  try {
    current = JSON.parse(readFileSync(themeStatePath(), 'utf8')) || {}
  } catch {
    /* 没有旧文件就从空对象开始 */
  }
  await fs.writeFile(themeStatePath(), JSON.stringify({ ...current, ...patch }), 'utf8')
}

/**
 * Windows 11 22H2（build 22621）起才有 Acrylic / Mica 材质。
 * `os.release()` 在 Win10/11 上都报 "10.0.x"，区别只在 build 号。
 */
function isGlassSupported() {
  if (process.platform !== 'win32') return false
  const build = Number(os.release().split('.')[2]) || 0
  return build >= 22621
}

/**
 * 毛玻璃窗口选项。**三个窗口（主窗口 / AI 辅助 / 录音）共用一套判定**，
 * 免得哪天改了一处忘了另一处 —— 它们都要求「系统支持 + 用户没关 + 不是无头模式」。
 *
 * 材质用 Acrylic：它模糊的是窗口**背后的真实画面**，拖动窗口能看到底下内容在动；
 * Mica 的底只是壁纸色调且整体偏不透明，深色下几乎看不出透明（2026-10-11 实测反馈）。
 *
 * 开启材质必须同时把窗口底色给成全透明（#00000000，8 位 RGBA 是 Electron 认的格式）：
 * 页面透明了、下面还垫一层不透明底色的话，材质永远看不见。
 */
const GLASS_MATERIAL = 'acrylic'

function glassWindowOptions(headless) {
  const active = !headless && isGlassSupported() && readGlassPref()
  return {
    active,
    /** 直接摊进 BrowserWindow 的选项里 */
    winOptions: active ? { backgroundMaterial: GLASS_MATERIAL, backgroundColor: '#00000000' } : {},
    /** 带给渲染进程的首屏状态参数（它要在首帧前决定是否透明化自己） */
    arg: `--xbaos-glass=${active ? '1' : '0'}`,
    /** 不开材质时该用的实色底 */
    solidBg: nativeTheme.shouldUseDarkColors ? '#121212' : '#ededed',
  }
}

/*
 * 窗口按钮交给系统画。
 *
 * 自绘三个按钮看着能做得更齐，代价是 Windows 11 的贴靠布局（悬停最大化弹出
 * 六宫格）永远不出现 —— 那个浮窗是系统给**它自己的**标题栏按钮画的，
 * HTML 画出来的按钮系统不认，位置也不会替我们算。改用 Window Controls
 * Overlay 把按钮还回去之后，浮窗、悬停高亮、双击最大化都是原生行为。
 *
 * `color` 给全透明：按钮区的底色由页面（含毛玻璃材质）透上来，系统只负责
 * 符号与悬停状态；`symbolColor` 只有一个值，随主题走，由渲染层报上来。
 */
const NATIVE_WINDOW_CONTROLS = process.platform === 'win32'
/** 必须与 CSS 的 `--titlebar-height` 一致（三个窗口的标题栏都是这一档） */
const TITLEBAR_HEIGHT = 40
/**
 * 按钮区不画底色（全透明），让页面底色与毛玻璃材质直接透上来。
 *
 * 曾为「左上角偶发一块白」改成过不透明同色，代价是按钮区变成一块实心色块 ——
 * 毛玻璃下它与半透明标题栏的色差一眼可见，比那个偶发白块更难看，已回退。
 */
const TITLEBAR_GLASS = '#00000000'

function nativeChromeOptions(theme) {
  if (!NATIVE_WINDOW_CONTROLS) return { frame: false }
  const dark = theme === 'dark'
  return {
    // 注意：不要同时写 `frame: false`。Windows 上这两者一起用会让系统按钮不出现
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: TITLEBAR_GLASS,
      symbolColor: dark ? '#e6e6e6' : '#1f1f1f',
      height: TITLEBAR_HEIGHT,
    },
  }
}

/** 三个窗口一起切材质。窗口可能还没建、可能已销毁，逐个判掉 */
function applyGlassMaterial(active) {
  for (const win of [mainWindow, assistWindow, recordWindow]) {
    if (!win || win.isDestroyed()) continue
    try {
      win.setBackgroundMaterial(active ? GLASS_MATERIAL : 'none')
      win.setBackgroundColor(active ? '#00000000' : nativeTheme.shouldUseDarkColors ? '#121212' : '#ededed')
    } catch {
      /* 不支持的环境上调用可能抛错：保持原样即可，界面本来就走纯色 */
    }
  }
}

/** 广播给所有已存在的窗口（毛玻璃状态变化时三个窗口都要跟着换样式） */
function broadcast(channel, payload) {
  for (const win of [mainWindow, assistWindow, recordWindow]) {
    if (!win || win.isDestroyed()) continue
    win.webContents.send(channel, payload)
  }
}

/**
 * 把这个偏好换算成**首屏实际该用的主题**。
 * `auto` 跟随系统；固定值直接用它 —— 用户选了浅色就不该在深色系统上先闪一下黑。
 */
function resolvedStartupTheme() {
  const mode = readThemeMode()
  if (mode === 'light' || mode === 'dark') return mode
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
}

// ---------------------------------------------------------------- 窗口创建

function createWindow() {
  // 探针（tools/electron-probe.mjs）用这个开关跑无窗口模式，
  // 免得每次自动化验证都在你屏幕上弹一下窗口、抢走焦点
  const headless = process.env.XBAOS_HEADLESS === '1'

  /*
   * 窗口尺寸按屏幕算，不写死。
   *
   * 1360×880 在 1080p 上顺眼，但在 1366×768 的轻薄本上比工作区还高 ——
   * 标题栏和底部状态条会被挤到屏幕外。这里取「工作区的 90%」与理想尺寸中
   * 较小的那个，并留 80px 的余量给任务栏与窗口边距。
   *
   * **刻意不记忆位置**：每次都以系统默认位置开在屏幕中央，用户明确要的。
   */
  const { workAreaSize } = screen.getPrimaryDisplay()
  const width = Math.max(960, Math.min(1360, workAreaSize.width - 80))
  const height = Math.max(640, Math.min(880, workAreaSize.height - 80))
  const startupTheme = resolvedStartupTheme()

  /*
   * 标题栏毛玻璃（Acrylic）。主窗口与两个附属窗口共用 glassWindowOptions：
   * Win10、浏览器预览、探针无窗口模式都走纯色 —— 材质是系统级 DWM 效果，
   * 不支持的环境上这个选项要么报错要么没效果，必须提前判掉。
   *
   * 启用时把玻璃开关从启动参数带给渲染进程，它好在**首帧之前**把自己
   * （html / 应用外壳 / 三处标题栏）改成半透明，同样是为了不给材质垫底色。
   */
  const glass = glassWindowOptions(headless)

  mainWindow = new BrowserWindow({
    width,
    height,
    // 最小尺寸也不能超过屏幕可用高度，否则小屏上窗口永远塞不进工作区
    minWidth: Math.min(1040, width),
    minHeight: Math.min(680, height),
    // 界面自带标题栏，用系统边框会重复一条。Windows 上改为把三个按钮交回系统
    ...nativeChromeOptions(startupTheme),
    // 开发模式的窗口/任务栏图标。打包后 build/ 不进 asar，
    // Windows 会自动取 exe 里嵌的图标资源，无需指定
    ...(app.isPackaged ? {} : { icon: path.join(repoRoot, 'build', 'icon.ico') }),
    // 首屏底色跟随**用户设置的外观**（不是系统主题），避免固定浅色 + 深色系统时闪黑。
    // 毛玻璃开启时是全透明，材质才能透出来
    backgroundColor: glass.active ? '#00000000' : startupTheme === 'dark' ? '#121212' : '#ededed',
    ...(glass.active ? { backgroundMaterial: GLASS_MATERIAL } : {}),
    show: false,
    webPreferences: {
      preload: path.join(repoRoot, 'electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 关掉拼写检查的红色波浪线，字幕文本里全是专有名词，误报很吵
      spellcheck: false,
      // 渲染进程在 file:// 下读不到 package.json，版本号从启动参数带过去
      additionalArguments: [
        `--xbaos-version=${app.getVersion()}`,
        // 首屏主题：渲染进程在首帧前拿它定 data-theme，避免 HTML 里那句
        // 兜底深色底先闪一下（`index.html` 的 inline style）
        `--xbaos-theme=${startupTheme}`,
        // 毛玻璃：渲染进程在首帧前决定要不要把自己透明化
        glass.arg,
      ],
    },
  })

  mainWindow.once('ready-to-show', () => {
    if (!headless) mainWindow?.show()
  })

  loadRenderer(mainWindow, null)

  if (process.env.XBAOS_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  }

  // 站内不许跳转：这是一个纯本地应用，任何导航都说明出了问题
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isDev && url.startsWith(DEV_SERVER_URL)) return
    event.preventDefault()
    console.warn(`[security] 已拦截导航: ${url}`)
  })

  // 外链只放行 XBAOS 官方域名（含子域），且必须在系统浏览器打开。
  // 其余一律拒绝 —— 应用承诺「全过程本地、不联网」，不能留任何静默外联的口子。
  // 判据与「前往官网更新」共用 update.js 里那一份，避免改域名时漏改一处。
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    let host = ''
    try {
      host = new URL(url).hostname
    } catch {
      return { action: 'deny' }
    }
    if (isAllowedExternalHost(host)) {
      shell.openExternal(url)
    } else {
      console.warn(`[security] 已拦截外部链接: ${url}`)
    }
    return { action: 'deny' }
  })

  // 最大化 / 全屏状态回推给渲染进程，标题栏的图标才会跟着变
  attachWindowState(mainWindow)

  /*
   * 关窗闸门。见 `closeApproved` 的注释 —— 每次新建窗口都要复位，
   * 否则第二扇窗口会带着上一扇的放行状态直接关掉。
   */
  closeApproved = false
  mainWindow.on('close', (event) => {
    if (closeApproved) return
    event.preventDefault()
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send('app:close-request')
    if (closeWatchdog) clearTimeout(closeWatchdog)
    closeWatchdog = setTimeout(() => {
      closeWatchdog = null
      closeApproved = true
      mainWindow?.close()
    }, 4000)
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    // 辅助窗口依附于主窗口，主窗口没了它也没有单独存在的意义
    if (assistWindow && !assistWindow.isDestroyed()) assistWindow.close()
    // 录音窗口同理：它保存音频靠的是主窗口的队列，单独留着也接不上
    if (recordWindow && !recordWindow.isDestroyed()) recordWindow.close()
  })

  /*
   * 用户点回窗口就把闪烁停掉。
   *
   * Windows 上 `flashFrame(true)` 会一直闪到窗口获得焦点为止，不主动停会闪得
   * 人心烦 —— 而「用户已经回来了」这件事只有窗口自己知道。
   */
  mainWindow.on('focus', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.flashFrame(false)
  })
}

// ------------------------------------------------------------ 辅助窗口装配

/**
 * 把最大 / 全屏状态回推给某个窗口自己。
 *
 * 必须按窗口分别注册：之前这段是写在 registerIpc() 里的，而 registerIpc()
 * 先于 createWindow() 执行，那时 mainWindow 还是 null —— `mainWindow?.on(...)`
 * 静默什么都没注册，图标从来没更新过。
 */
function attachWindowState(win) {
  const push = () => {
    if (win.isDestroyed()) return
    win.webContents.send('window:state', {
      maximized: win.isMaximized(),
      fullScreen: win.isFullScreen(),
    })
  }
  for (const evt of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) {
    win.on(evt, push)
  }
  return push
}

/**
 * 把前端产物装进窗口。
 *
 * 有 dev server 就用它（热更新最舒服），否则加载构建产物，这样 `npm start`
 * 能在 Electron 里跑真实 dist。query 用来区分窗口用途（辅助窗口带 window=assist）。
 */
function loadRenderer(win, query) {
  const distIndex = path.join(resolveRendererDist(), 'index.html')
  const devUrl = process.env.VITE_DEV_SERVER_URL || ''
  const withQuery = (base) => {
    if (!query) return base
    const url = new URL(base)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
    return url.toString()
  }

  if (devUrl) {
    win.loadURL(withQuery(devUrl))
  } else if (existsSync(distIndex)) {
    win.loadFile(distIndex, query ? { query } : undefined)
  } else {
    console.warn('[dev] 没有 dist 产物，回退到开发服务器地址')
    win.loadURL(withQuery(DEV_SERVER_URL))
  }
}

/**
 * 把主窗口一次性拉到最前。
 *
 * 只做一次恢复 + 聚焦，**不改变置顶状态** —— 用户如果把 AI 窗口设成置顶，
 * 那是他自己要的效果，不能因为关窗就把它一起改掉。
 */
function raiseMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

/**
 * 打开「AI 校对」辅助窗口。
 *
 * 样式与主窗口保持一致（自绘标题栏 + 无边框），可缩放、**默认不置顶**（置顶按钮
 * 保留，用户需要时自己开）。已存在时只刷新数据并聚焦，不重复开窗。
 */
function createAssistWindow(payload) {
  assistPayload = payload

  if (assistWindow && !assistWindow.isDestroyed()) {
    if (assistWindow.isMinimized()) assistWindow.restore()
    assistWindow.show()
    assistWindow.focus()
    // 已在的窗口重新拉一次数据（prompt 可能换了字幕）
    assistWindow.webContents.send('assist:refresh', true)
    return assistWindow
  }

  const headless = process.env.XBAOS_HEADLESS === '1'
  const glass = glassWindowOptions(headless)

  assistWindow = new BrowserWindow({
    width: 720,
    height: 840,
    minWidth: 560,
    minHeight: 520,
    // 可缩放：提示词长短不一，用户会想把它拉大一点看
    resizable: true,
    maximizable: true,
    // 与主窗口一致：Windows 上三个按钮由系统画，贴靠布局才是原生的
    ...nativeChromeOptions(resolvedStartupTheme()),
    // 不默认置顶：两个窗口来回切是这段流程的常态，长期钉在最前反而挡住别的窗口
    alwaysOnTop: false,
    ...(app.isPackaged ? {} : { icon: path.join(repoRoot, 'build', 'icon.ico') }),
    backgroundColor: glass.active ? '#00000000' : glass.solidBg,
    ...glass.winOptions,
    show: false,
    webPreferences: {
      preload: path.join(repoRoot, 'electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      additionalArguments: [`--xbaos-version=${app.getVersion()}`, glass.arg],
    },
  })

  attachWindowState(assistWindow)

  /**
   * 兜底显示。
   *
   * 常规路径是 ready-to-show；但它只在「首帧已绘制」时触发，渲染慢或首帧异常时
   * 可能一直不来 —— 窗口是 show:false 建出来的，那就变成「点了按钮什么都没弹出」的
   * 假死观感。所以 did-finish-load 之后再补一次，两条路谁先到都算数。
   */
  const reveal = () => {
    if (headless) return
    if (assistWindow && !assistWindow.isDestroyed() && !assistWindow.isVisible()) {
      assistWindow.show()
    }
  }
  assistWindow.once('ready-to-show', reveal)
  assistWindow.webContents.once('did-finish-load', () => setTimeout(reveal, 120))

  // 渲染进程起不来时要留痕，否则窗口永远不会出现，外面完全看不出原因
  assistWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[assist] 渲染进程异常退出：', details?.reason)
  })

  // 与主窗口同一条安全策略：不允许任何站内跳转与新窗口
  assistWindow.webContents.on('will-navigate', (event, url) => {
    if (isDev && url.startsWith(DEV_SERVER_URL)) return
    event.preventDefault()
    console.warn(`[security] 已拦截导航(辅助窗口): ${url}`)
  })
  assistWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  loadRenderer(assistWindow, { window: 'assist' })

  assistWindow.on('closed', () => {
    assistWindow = null
    assistPayload = null
    // 通知主窗口解锁（主界面在辅助窗口存在期间是压暗的）
    send('assist:closed', true)
    // 用户常把 AI 助手的网页盖在软件上面，关掉辅助窗口后如果什么都不做，
    // 露出来的是别人的窗口 —— 看起来就像「软件不见了」。把主窗口拉回来。
    raiseMainWindow()
  })

  return assistWindow
}

/**
 * 打开「录制音频」窗口。
 *
 * 形态照搬辅助窗口：自绘标题栏、无边框、**不默认置顶**（用户切去别的窗口时
 * 不该被挡住）、关窗走两段式闸门、关掉之后把主窗口拉回最前。
 */
function createRecordWindow() {
  if (recordWindow && !recordWindow.isDestroyed()) {
    if (recordWindow.isMinimized()) recordWindow.restore()
    recordWindow.show()
    recordWindow.focus()
    return recordWindow
  }

  const headless = process.env.XBAOS_HEADLESS === '1'
  const glass = glassWindowOptions(headless)

  recordWindow = new BrowserWindow({
    width: 880,
    height: 620,
    minWidth: 680,
    minHeight: 480,
    resizable: true,
    maximizable: true,
    ...nativeChromeOptions(resolvedStartupTheme()),
    alwaysOnTop: false,
    ...(app.isPackaged ? {} : { icon: path.join(repoRoot, 'build', 'icon.ico') }),
    backgroundColor: glass.active ? '#00000000' : glass.solidBg,
    ...glass.winOptions,
    show: false,
    webPreferences: {
      preload: path.join(repoRoot, 'electron', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      additionalArguments: [`--xbaos-version=${app.getVersion()}`, glass.arg],
    },
  })

  attachWindowState(recordWindow)

  const reveal = () => {
    if (headless) return
    if (recordWindow && !recordWindow.isDestroyed() && !recordWindow.isVisible()) {
      recordWindow.show()
    }
  }
  recordWindow.once('ready-to-show', reveal)
  recordWindow.webContents.once('did-finish-load', () => setTimeout(reveal, 120))

  recordWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[record] 渲染进程异常退出：', details?.reason)
  })

  recordWindow.webContents.on('will-navigate', (event, url) => {
    if (isDev && url.startsWith(DEV_SERVER_URL)) return
    event.preventDefault()
    console.warn(`[security] 已拦截导航(录音窗口): ${url}`)
  })
  recordWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  loadRenderer(recordWindow, { window: 'record' })

  /*
   * 关窗闸门。**必须单独一份标志**：窗口是新建的，若沿用 `closeApproved`，
   * 主窗口上一次放行留下的 `true` 会让录音窗口第一次点关闭就直接关掉，
   * 录制中的内容一并丢掉。看门狗同理，且每次建窗都要复位。
   */
  recordCloseApproved = false
  if (recordCloseWatchdog) {
    clearTimeout(recordCloseWatchdog)
    recordCloseWatchdog = null
  }
  recordWindow.on('close', (event) => {
    if (recordCloseApproved) return
    event.preventDefault()
    if (!recordWindow || recordWindow.isDestroyed()) return
    recordWindow.webContents.send('record:close-request')
    if (recordCloseWatchdog) clearTimeout(recordCloseWatchdog)
    recordCloseWatchdog = setTimeout(() => {
      recordCloseWatchdog = null
      recordCloseApproved = true
      recordWindow?.close()
    }, 4000)
  })

  recordWindow.on('closed', () => {
    recordWindow = null
    if (recordCloseWatchdog) {
      clearTimeout(recordCloseWatchdog)
      recordCloseWatchdog = null
    }
    recordCloseApproved = false
    // 通知主窗口解锁（录音窗口存在期间主界面是压暗的）
    send('record:closed', true)
    // 同辅助窗口：关掉之后什么都不做的话，露出来的是别人的窗口
    raiseMainWindow()
  })

  return recordWindow
}

/**
 * 系统声音怎么取：**直接给桌面音频，不弹选择框**。
 *
 * Electron 默认会为 `getDisplayMedia()` 弹一个「选择要共享的内容」的窗口 ——
 * 对这个场景是纯噪音（用户要的就是「这台电脑正在播的声音」）。
 * 这里把 handler 挂死：无脑返回主屏 + `audio: 'loopback'`（Windows 上
 * 这是唯一能拿到系统播放音频的方式）。
 *
 * `desktopCapturer.getSources` 是异步的，必须等它回来再 `callback`。
 * 挂在 defaultSession 上，所以「录制音频」窗口与「实时纪要」工作台都能用 ——
 * 两者都只取音频轨，不录屏。
 */
function installDisplayMediaHandler() {
  session.defaultSession.setDisplayMediaRequestHandler(
    (_request, callback) => {
      desktopCapturer
        .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
        .then((sources) => {
          const primary = sources[0]
          if (!primary) {
            console.warn('[record] 没有拿到屏幕源，系统声音不可用')
            callback({})
            return
          }
          callback({ video: primary, audio: 'loopback' })
        })
        .catch((err) => {
          console.error('[record] 取屏幕源失败：', err)
          callback({})
        })
    },
    { useSystemPicker: false },
  )
}

// -------------------------------------------------------------- 事件转发

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

/* -------------------------------------------------- 双击 .xbsgp 打开项目 */

/**
 * 待打开的项目路径（双击文件、把文件拖到快捷方式、或第二个实例被唤起时产生）。
 *
 * 为什么用「主进程存一份 + 渲染进程来取」而不是直接 `send`：
 * 冷启动双击文件时，命令行参数在窗口还没加载完就到了 —— 那一刻 `send`
 * 出去的消息没人收，直接丢掉。存着让人来取，两种时机就都覆盖了：
 *   · 已经在跑 → 收到 `project:open-pending` 通知立刻来取；
 *   · 刚启动   → 渲染进程挂载完成后自己来取。
 */
let pendingProjectPath = null

/**
 * 从命令行参数里挑出项目文件。
 *
 * **按后缀挑，不按位置挑**：开发模式下参数里混着 `.`、`--remote-debugging-port`
 * 之类的东西，按下标取必然取错。同理，用户多选几个文件一起双击时也只能认一个。
 */
function projectPathFromArgv(argv) {
  if (!Array.isArray(argv)) return null
  for (const arg of argv) {
    if (typeof arg !== 'string') continue
    if (arg.startsWith('-')) continue
    if (/\.xbsgp$/i.test(arg)) return arg
  }
  return null
}

/** 记下要打开的项目，并叫渲染进程来取（窗口不在时靠它自己挂载后来取） */
function queueProjectOpen(pathArg) {
  if (!pathArg) return
  pendingProjectPath = pathArg
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('project:open-pending')
  }
}

/**
 * 从一份 `.xbsgp` 里取出它引用的媒体文件路径。
 *
 * 只服务于「启动清理时豁免这个工程的缓存」，所以按最宽松的方式读：
 * 解析失败、字段缺失、版本不认识一律当「没有媒体」。真正的格式校验在
 * 渲染进程（`fromProjectText`），这里多判一次只会让启动多一条报错路径。
 */
async function mediaPathsOfProject(file) {
  try {
    const doc = JSON.parse(await fs.readFile(file, 'utf8'))
    const items = doc?.project?.items
    if (!Array.isArray(items)) return []
    return items.map((it) => it?.media?.path).filter((p) => typeof p === 'string' && p)
  } catch {
    return []
  }
}

// ------------------------------------------------------------------ IPC

function registerIpc() {
  // ---- 应用信息
  ipcMain.handle('app:info', () => {
    const whisperEngine = engineInfo(ARCH_WHISPER)
    const sherpaEngine = engineInfo(ARCH_SHERPA)
    return {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      isPackaged: app.isPackaged,
      isDev,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
      /** 两套引擎各自是否就位。缺一套不影响另一套 */
      engines: {
        [ARCH_WHISPER]: { ...whisperEngine, available: !!whisperEngine.exe },
        [ARCH_SHERPA]: { ...sherpaEngine, available: !!sherpaEngine.exe },
      },
      /*
       * 模型清单带 source 字段（user / custom / bundled / env / dev）与 arch。
       * 「哪些算已装」由主进程说了算：文件型只看 .bin 后缀，目录型要同时有
       * tokens.txt 与 onnx —— 用户从浏览器重复下载、自己改名都很常见，
       * 名字不能参与判定。
       */
      models: listModels(modelCtx()),
      // 全部模型查找目录（按优先级拼接），诊断「为什么没找到模型」时看这个
      modelsDir: modelSearchDirs(modelCtx())
        .map((d) => d.dir)
        .join(';'),
      defaultModel: FALLBACK_ORDER[0],
      paths: {
        userData: app.getPath('userData'),
        downloadDir: writableModelsDir(app.getPath('userData'), customModelsDir),
        downloads: app.getPath('downloads'),
        documents: app.getPath('documents'),
        home: app.getPath('home'),
        temp: app.getPath('temp'),
      },
    }
  })

  /**
   * 打开随包分发的开源许可原文。
   *
   * Apache-2.0 等许可要求分发时附带许可证副本。副本确实打在
   * resources/licenses 里，但没人会去安装目录翻 —— 给个入口，比在文档里
   * 写一句「见 licenses/ 目录」有用得多。
   */
  ipcMain.handle('app:openLicenses', async () => {
    const dir = app.isPackaged
      ? path.join(process.resourcesPath, 'licenses')
      : path.join(repoRoot, 'licenses')
    const message = await shell.openPath(dir)
    return { ok: !message, message: message || undefined }
  })

  // 主题变化通知渲染进程（渲染进程自己也能监听 prefers-color-scheme，这里只是补一条）
  nativeTheme.on('updated', () => {
    send('app:theme', { theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light' })
  })

  // ---- 关窗确认（两段式，闸门在 createWindow 里）
  ipcMain.on('app:close-ack', () => {
    // 渲染进程已收到请求，正在算有没有未保存内容 —— 撤掉看门狗
    if (closeWatchdog) {
      clearTimeout(closeWatchdog)
      closeWatchdog = null
    }
  })

  ipcMain.on('app:force-close', () => {
    if (closeWatchdog) {
      clearTimeout(closeWatchdog)
      closeWatchdog = null
    }
    closeApproved = true
    mainWindow?.close()
  })

  // ---- 任务栏进度。识别与模型下载都要几分钟，用户切走后得能从任务栏看到进展
  ipcMain.on('app:progress', (_event, value) => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    const n = Number(value)
    // 约定与 Electron 一致：0–1 之间显示进度，负数清除进度条
    mainWindow.setProgressBar(Number.isFinite(n) && n >= 0 ? Math.min(1, n) : -1)
  })

  // ---- 长任务跑完的提醒。
  //      窗口就在用户眼前时不闪 —— 那是噪音，他已经看见了；只有被别的窗口盖住
  //      或最小化时才闪，那才是真的「失联」。停闪交给窗口的 focus 事件。
  ipcMain.on('app:flash', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isFocused() && !mainWindow.isMinimized()) return
    mainWindow.flashFrame(true)
  })

  // ---- 外观偏好副本：只为下次启动画首屏底色（设置真相源仍在渲染进程）
  ipcMain.on('app:set-theme-mode', async (_event, mode) => {
    const value = mode === 'light' || mode === 'dark' ? mode : 'auto'
    try {
      await writeThemeState({ mode: value })
    } catch {
      /* 写不进去也不影响使用，下次启动退回跟随系统 */
    }
  })

  // ---- 标题栏毛玻璃开关。设置真相源在渲染进程，这里只存副本并**即时**应用
  ipcMain.on('app:set-glass', (_event, enabled) => {
    const active = isGlassSupported() && !!enabled
    try {
      writeThemeState({ glass: !!enabled })
    } catch {
      /* 存不下来就只当本次会话有效 */
    }
    // 三个窗口一起切（主窗口 + AI 辅助 + 录音），并广播给每个渲染进程
    applyGlassMaterial(active)
    broadcast('app:glass', { active })
  })

  // ---- 窗口控制
  // 「谁发起的就控制谁」：主窗口与辅助窗口共用这一条通道，
  // 否则辅助窗口点最小化会把主窗口收起来。
  ipcMain.on('window:control', (event, action) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed()) return
    if (action === 'minimize') win.minimize()
    else if (action === 'maximize') {
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    } else if (action === 'close') win.close()
  })

  /*
   * 系统按钮的颜色跟着主题走。
   *
   * 按钮底色恒为全透明（材质与页面底色透上来本身就是对的），只有符号色要在
   * 深浅两套之间切 —— 系统按钮不认识我们的 CSS 变量，只能由渲染层读完计算样式
   * 后报上来。`height` 每次一并给：Windows 要求三个字段同时传。
   */
  ipcMain.on('window:overlay', (event, colors) => {
    if (!NATIVE_WINDOW_CONTROLS) return
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed()) return
    const symbolColor = typeof colors?.symbolColor === 'string' ? colors.symbolColor : '#e6e6e6'
    try {
      win.setTitleBarOverlay({ color: TITLEBAR_GLASS, symbolColor, height: TITLEBAR_HEIGHT })
    } catch {
      // 没有 overlay 的窗口（例如非 Windows）上调用会抛错：忽略即可
    }
  })

  // ---- 系统对话框
  ipcMain.handle('dialog:pickAudio', async () => {
    if (!mainWindow) return []
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择音频或视频文件',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: '音频与视频文件',
          extensions: [
            'wav',
            'mp3',
            'flac',
            'ogg',
            'oga',
            'opus',
            'aif',
            'aiff',
            'm4a',
            'm4b',
            'aac',
            'mp4',
            'm4v',
            'mov',
            'mkv',
          ],
        },
        { name: 'WAV', extensions: ['wav'] },
        { name: 'MP3', extensions: ['mp3'] },
        { name: 'FLAC', extensions: ['flac'] },
        { name: 'OGG / Opus', extensions: ['ogg', 'oga', 'opus'] },
        // 下面两组走 Windows 系统解码器，单独列出来好让用户认出来
        { name: 'M4A / MP4 / AAC', extensions: ['m4a', 'm4b', 'aac', 'mp4', 'm4v'] },
        { name: '视频文件（只取音轨）', extensions: ['mp4', 'm4v', 'mov', 'mkv'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    })
    return result.canceled ? [] : result.filePaths
  })

  ipcMain.handle('dialog:pickDirectory', async (_event, options = {}) => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      title: options.title || '选择文件夹',
      defaultPath: options.defaultPath,
      properties: ['openDirectory', 'createDirectory'],
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })

  ipcMain.handle('dialog:saveSubtitle', async (_event, options = {}) => {
    if (!mainWindow) return null
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出字幕',
      defaultPath: options.defaultPath,
      filters: options.filters || [
        { name: 'SubRip 字幕', extensions: ['srt'] },
        { name: 'WebVTT 字幕', extensions: ['vtt'] },
        { name: '纯文本', extensions: ['txt'] },
      ],
    })
    return result.canceled ? null : result.filePath ?? null
  })

  ipcMain.handle('dialog:pickSubtitle', async () => {
    if (!mainWindow) return []
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择字幕文件',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '字幕文件', extensions: ['srt', 'vtt', 'ass'] },
        { name: 'SubRip 字幕', extensions: ['srt'] },
        { name: 'WebVTT 字幕', extensions: ['vtt'] },
        { name: 'ASS / SSA 字幕', extensions: ['ass', 'ssa'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    })
    return result.canceled ? [] : result.filePaths
  })

  /**
   * 带一个勾选项的确认框（「删除项目」要能顺手改成「只从列表移除」）。
   *
   * 与 `dialog:confirm` 分开而不是改它的返回结构：那个已经被十几处调用，
   * 返回类型从 `number` 变成对象会让每一处都要跟着改。
   */
  ipcMain.handle('dialog:confirm-option', async (_event, options = {}) => {
    if (!mainWindow) return { index: -1, checked: false }
    const result = await dialog.showMessageBox(mainWindow, {
      type: options.type || 'question',
      title: options.title || '确认',
      message: options.message || '',
      detail: options.detail,
      buttons: options.buttons || ['取消', '确定'],
      defaultId: options.defaultId ?? 1,
      cancelId: options.cancelId ?? 0,
      noLink: true,
      checkboxLabel: options.checkboxLabel,
      checkboxChecked: options.checkboxChecked === true,
    })
    return { index: result.response, checked: result.checkboxChecked === true }
  })

  ipcMain.handle('dialog:confirm', async (_event, options = {}) => {
    if (!mainWindow) return false
    const result = await dialog.showMessageBox(mainWindow, {
      type: options.type || 'question',
      title: options.title || '确认',
      message: options.message || '',
      detail: options.detail,
      buttons: options.buttons || ['取消', '确定'],
      defaultId: options.defaultId ?? 1,
      cancelId: options.cancelId ?? 0,
      noLink: true,
    })
    return result.response
  })

  // ---- 文件系统
  ipcMain.handle('fs:exists', async (_event, target) => {
    try {
      await fs.access(target)
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle('fs:stat', async (_event, target) => {
    try {
      const s = await fs.stat(target)
      return { ok: true, size: s.size, mtimeMs: s.mtimeMs, isFile: s.isFile(), isDir: s.isDirectory() }
    } catch (err) {
      return { ok: false, error: err.message }
    }
  })

  ipcMain.handle('fs:readText', async (_event, target) => {
    return fs.readFile(target, 'utf8')
  })

  /**
   * 编码自适应的文本读取，给「导入字幕文件」用。
   *
   * 老播放器导出的 SRT 大量是 GBK，硬按 UTF-8 读会满屏乱码且不可逆。
   * 判定顺序与写回编码都在 `electron/encoding.js`（那里有单测覆盖）。
   * 返回实际使用的编码，「覆盖保存」时原样写回，保证二次保存不换码。
   */
  ipcMain.handle('fs:readTextAuto', async (_event, target) => {
    return decodeTextAuto(await fs.readFile(target))
  })

  /**
   * 读整个音频文件的二进制。渲染进程拿去做两件事：
   * AudioContext 解码出波形峰值 + 交给 <audio> 播放。
   * 结构化克隆直接支持 ArrayBuffer，不需要 base64。
   */
  ipcMain.handle('fs:readArrayBuffer', async (_event, target) => {
    const buf = await fs.readFile(target)
    // 返回副本的 buffer，避开 Electron 对池化 Buffer 的序列化边界问题
    const copy = new ArrayBuffer(buf.byteLength)
    new Uint8Array(copy).set(buf)
    return copy
  })

  /**
   * 取一份「Chromium 能播」的音频。
   *
   * 包内的 ffmpeg.dll 是非专有构建，解不了 AAC，而试听与波形都走 Chromium 的
   * 解码链路 —— 所以 m4a / mp4 / aac 这类格式要先由引擎（经系统解码器）解成
   * WAV 缓存。其余格式原样返回 `path: null`，渲染层继续读源文件，
   * 不为了「统一」把所有文件都多转一遍。
   */
  ipcMain.handle('media:playable', async (_event, srcPath, ext) => {
    if (typeof srcPath !== 'string' || !srcPath) {
      return { ok: false, message: '没有音频路径' }
    }
    if (!needsSystemDecoder(ext)) return { ok: true, path: null, cached: false }
    return getPlayableCache().ensure(srcPath)
  })

  /*
   * 解码缓存的查看与清理。
   *
   * 为什么需要有这两个口子：这份缓存是**源采样率**的单声道 PCM，48kHz 一小时
   * 345MB，光靠 14 天过期管不住体积（上限在 `media-cache.js` 里）。用户至少
   * 得能看见它占了多少、能自己动手删。
   */
  ipcMain.handle('media:cache-stats', async () => getPlayableCache().stats())

  ipcMain.handle('media:cache-clear', async (_event, names) => {
    const cache = getPlayableCache()
    // 不给名字 = 全部清除；给数组 = 只删这几个
    if (Array.isArray(names)) {
      let removed = 0
      for (const name of names) {
        if (await cache.rm(name)) removed += 1
      }
      return { removed, stats: await cache.stats() }
    }
    const removed = await cache.clearAll()
    return { removed, stats: await cache.stats() }
  })

  /**
   * 写字幕文件，带编码选择。目录不存在就建，避免用户手填了一个
   * 还不存在的路径时直接失败。返回真实写入的路径。
   *
   * 编码探测与编码实现都在 `electron/encoding.js`（那里可被单测覆盖）。
   */
  ipcMain.handle('fs:writeSubtitle', async (_event, target, content, encoding) => {
    const dir = path.dirname(target)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(target, encodeSubtitle(content, encoding))
    return target
  })

  /** 通用文本写入（UTF-8 无 BOM）。字幕导出请用 fs:writeSubtitle */
  ipcMain.handle('fs:writeText', async (_event, target, content) => {
    const dir = path.dirname(target)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(target, content, { encoding: 'utf8' })
    return target
  })

  /**
   * 导出音频的中间段。
   *
   * 渲染层逐段解码后把 WAV 字节交过来，这里落到系统临时目录。不让渲染层
   * 自己拼临时路径，是因为它拿不到 `app.getPath('temp')`，硬拼 `%TEMP%`
   * 在改过环境变量的机器上会写到一个不存在的位置。
   *
   * 中间文件由 `audio:concatWav` 收尾时删掉，渲染层不用管。
   */
  ipcMain.handle('audio:writeChunk', async (_event, bytes, seq) => {
    const dir = path.join(app.getPath('temp'), 'xbaos-audio-export')
    await fs.mkdir(dir, { recursive: true })
    const target = path.join(dir, `chunk-${String(seq).padStart(4, '0')}.wav`)
    await fs.writeFile(target, Buffer.from(bytes))
    return target
  })

  /**
   * 按顺序拼接 WAV。
   *
   * 规格校验（采样率 / 声道 / 位深必须一致）放在主进程：渲染层虽然负责把每段
   * 都解成同一规格，但漏一段就会拼出一份时快时慢的音频，这里挡一道更省事。
   * 无论成败都清掉中间文件 —— 一小时 48kHz 立体声有 690MB，留着就是垃圾。
   */
  ipcMain.handle('audio:concatWav', async (_event, parts, outPath) => {
    try {
      return concatWav(parts, outPath)
    } finally {
      for (const p of parts) {
        await fs.rm(p, { force: true }).catch(() => {})
      }
    }
  })

  /* ------------------------------------------------------ 自动草稿（防丢） */

  /*
   * 自动草稿是**保险**，不是保存。它要解决的场景只有一个：识别完、还没保存，
   * 笔记本合盖睡眠 / 断电 / 进程被杀，渲染进程重建后内存里的一切都没了。
   *
   * 因此：
   *   · 一个项目一个文件（`<id>.xbsgp`），另有一份 `index.json` 记元信息。
   *     用户的工程文件再小也是几十上百 KB，多留几份不构成负担；而「一个文件
   *     装下所有项目」意味着每 15 秒全量重写一遍，项目一多就是白写
   *   · 正文用「临时名 + rename」落盘。写一半被杀不会留下半截 JSON 被下次
   *     当成草稿 —— 那比没有草稿更糟：它会让恢复流程走进解析失败的死路
   *   · 索引**最后**写：它指向的正文一定已经就位
   *   · 存在 `userData` 而不是临时目录：临时目录会被系统清理，而这正是要
   *     保命的东西
   */
  const autosaveDir = () => path.join(app.getPath('userData'), 'autosave')
  const autosaveIndex = () => path.join(autosaveDir(), 'index.json')

  /**
   * 草稿文件名。id 来自渲染进程，只放行 `[A-Za-z0-9_-]`：
   * `../../x` 这种拼法如果直接 join 就能写到目录外面去。
   */
  function autosaveFileOf(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null
    return path.join(autosaveDir(), `${id}.xbsgp`)
  }

  async function readAutosaveIndex() {
    try {
      const parsed = JSON.parse(await fs.readFile(autosaveIndex(), 'utf8'))
      const items = Array.isArray(parsed?.items) ? parsed.items : []
      return items.filter(
        (it) => it && typeof it.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(it.id),
      )
    } catch {
      return []
    }
  }

  async function writeAutosaveIndex(items) {
    const target = autosaveIndex()
    const temp = `${target}.${process.pid}.tmp`
    await fs.mkdir(autosaveDir(), { recursive: true })
    await fs.writeFile(temp, JSON.stringify({ version: 1, items }, null, 2), 'utf8')
    await fs.rename(temp, target)
  }

  /**
   * 有哪些草稿可以恢复。
   *
   * 三条来源合起来看，宁多勿漏：索引里记的、目录里实际存在的 `*.xbsgp`。
   * 索引丢了（或写着写着被杀）时，后者还能把数据救回来 —— 丢的只是项目名。
   * 老版本的单个 `draft.xbsgp` 也在这条路上自动变成「id 为 draft 的草稿」，
   * 不需要迁移代码。
   */
  ipcMain.handle('autosave:list', async () => {
    const dir = autosaveDir()
    const recorded = new Map()
    for (const it of await readAutosaveIndex()) recorded.set(it.id, it)

    let names = []
    try {
      names = await fs.readdir(dir)
    } catch {
      return [] // 目录还不存在：没有草稿
    }

    const out = []
    for (const name of names) {
      if (!name.endsWith('.xbsgp')) continue
      const id = name.slice(0, -'.xbsgp'.length)
      const file = autosaveFileOf(id)
      if (!file) continue
      try {
        const st = await fs.stat(file)
        if (!st.isFile() || st.size === 0) continue
        const meta = recorded.get(id)
        out.push({
          id,
          path: file,
          name: typeof meta?.name === 'string' ? meta.name : '',
          savedPath: typeof meta?.savedPath === 'string' ? meta.savedPath : '',
          savedAt: st.mtimeMs,
          bytes: st.size,
        })
      } catch {
        /* 索引里有、文件没了：跳过 */
      }
    }
    // 最近写过的在前：恢复顺序与侧栏顺序都按它排
    out.sort((a, b) => b.savedAt - a.savedAt)
    return out
  })

  ipcMain.handle('autosave:write', async (_event, id, text, meta = {}) => {
    const target = autosaveFileOf(id)
    if (!target || typeof text !== 'string' || !text) return false

    await fs.mkdir(autosaveDir(), { recursive: true })
    const temp = `${target}.${process.pid}.tmp`
    await fs.writeFile(temp, text, 'utf8')
    await fs.rename(temp, target)

    const items = (await readAutosaveIndex()).filter((it) => it.id !== id)
    items.push({
      id,
      name: typeof meta?.name === 'string' ? meta.name : '',
      savedPath: typeof meta?.savedPath === 'string' ? meta.savedPath : '',
      updatedAt: Date.now(),
    })
    await writeAutosaveIndex(items)
    return true
  })

  /** 不给 id 就全清（「打开项目时发现有脏草稿」之类的兜底用） */
  ipcMain.handle('autosave:clear', async (_event, id) => {
    if (id) {
      const file = autosaveFileOf(id)
      if (file) await fs.rm(file, { force: true }).catch(() => {})
      await writeAutosaveIndex((await readAutosaveIndex()).filter((it) => it.id !== id))
      return true
    }
    for (const it of await readAutosaveIndex()) {
      const file = autosaveFileOf(it.id)
      if (file) await fs.rm(file, { force: true }).catch(() => {})
    }
    await writeAutosaveIndex([])
    return true
  })

  ipcMain.handle('fs:reveal', async (_event, target) => {
    shell.showItemInFolder(target)
  })

  ipcMain.handle('fs:openPath', async (_event, target) => {
    return shell.openPath(target)
  })

  /* ------------------------------------------------------ 项目文件 .xbsgp */

  ipcMain.handle('project:pickSave', async (_event, options = {}) => {
    if (!mainWindow) return null
    const name = options.defaultName || '未命名项目'
    const defaultPath = options.defaultDir
      ? path.join(options.defaultDir, withProjectExt(name))
      : withProjectExt(name)
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '保存项目',
      defaultPath,
      filters: [{ name: '字幕项目', extensions: [PROJECT_EXT] }],
    })
    if (result.canceled || !result.filePath) return null
    return withProjectExt(result.filePath)
  })

  ipcMain.handle('project:pickOpen', async () => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '打开项目',
      properties: ['openFile'],
      filters: [{ name: '字幕项目', extensions: [PROJECT_EXT] }],
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })

  /**
   * 取走「等着被打开」的项目路径（取完即清）。
   *
   * 渲染进程挂载后来取一次、收到 `project:open-pending` 时再来取一次，
   * 两条路共用这一个入口，不会重复打开同一个文件。
   */
  ipcMain.handle('project:takePending', () => {
    const picked = pendingProjectPath
    pendingProjectPath = null
    return picked
  })

  /*
   * 写项目文件 / 改项目文件名。
   *
   * 实现在 `electron/project-file.js` —— 那三条性质（不覆盖别人的工程、
   * 不留半截文件、改名后名字与磁盘一致）全在异常路径上，只有能测才敢说
   * 「不会丢东西」。这里只做转发。
   */
  ipcMain.handle('project:write', async (_event, target, content, allowOverwrite) =>
    writeProjectFile(target, content, allowOverwrite),
  )

  ipcMain.handle('project:rename', async (_event, from, to) => renameProjectFile(from, to))

  ipcMain.handle('project:delete', async (_event, target) => deleteProjectFile(target))

  ipcMain.handle('fs:basename', (_event, target) => path.basename(target))
  ipcMain.handle('fs:dirname', (_event, target) => path.dirname(target))

  ipcMain.handle('clipboard:write', (_event, text) => {
    clipboard.writeText(text)
    return true
  })

  /** 读剪贴板。AI 校对靠它把用户从网页版复制的结果接回来 */
  ipcMain.handle('clipboard:readText', () => clipboard.readText())

  // ---- AI 校对辅助窗口
  // 数据经主进程中转：主窗口把提示词与待校对条目交上来，辅助窗口取走；
  // 用户在辅助窗口里确认后，结果再原路送回主窗口执行覆盖。
  ipcMain.handle('assist:open', (_event, payload) => {
    createAssistWindow(payload)
    return { ok: true }
  })

  ipcMain.handle('assist:payload', () => assistPayload)

  ipcMain.handle('assist:setAlwaysOnTop', (event, value) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed()) return false
    win.setAlwaysOnTop(!!value)
    return win.isAlwaysOnTop()
  })

  ipcMain.handle('assist:isAlwaysOnTop', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win && !win.isDestroyed() ? win.isAlwaysOnTop() : false
  })

  /**
   * 辅助窗口提交校对结果 → 转发给主窗口。
   * 覆盖与进撤回栈都在主窗口做：那边才持有 store 与历史记录。
   */
  ipcMain.on('assist:submit', (_event, payload) => {
    send('assist:result', payload)
  })

  /**
   * 关闭辅助窗口。两个方向都走它：辅助窗口自己点关闭、
   * 主窗口应用完结果之后收尾。
   */
  ipcMain.on('assist:close', () => {
    if (assistWindow && !assistWindow.isDestroyed()) assistWindow.close()
  })

  /**
   * 把辅助窗口重新拉到最前。
   *
   * 主界面在辅助窗口存在期间是压暗的，上面那个「回到 AI 窗口」按钮靠它工作 ——
   * 用户被别的窗口盖住、找不到辅助窗口时，不用去任务栏里翻。
   */
  ipcMain.handle('assist:focus', () => {
    if (!assistWindow || assistWindow.isDestroyed()) return { ok: false }
    if (assistWindow.isMinimized()) assistWindow.restore()
    assistWindow.show()
    assistWindow.focus()
    return { ok: true }
  })

  /**
   * 辅助窗口的「去设置里开启 API 模式」。
   *
   * 关掉辅助窗口（它的进度本来就不保存），把主窗口拉到最前并让它跳到设置页的
   * API 管理分组。渲染进程里的 ui store 听 `app:navigate` 一条消息就够了。
   */
  ipcMain.handle('assist:gotoSettings', () => {
    if (assistWindow && !assistWindow.isDestroyed()) assistWindow.close()
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
    mainWindow.webContents.send('app:navigate', { view: 'settings', anchor: 'sec-api' })
    return { ok: true }
  })

  // ---- 录制音频窗口
  // 只**新增**这几条，assist 的三件套（open / submit / close）一个没动。
  ipcMain.handle('record:open', () => {
    createRecordWindow()
    return { ok: true }
  })

  ipcMain.handle('record:focus', () => {
    if (!recordWindow || recordWindow.isDestroyed()) return { ok: false }
    if (recordWindow.isMinimized()) recordWindow.restore()
    recordWindow.show()
    recordWindow.focus()
    return { ok: true }
  })

  ipcMain.on('record:close', () => {
    if (recordWindow && !recordWindow.isDestroyed()) recordWindow.close()
  })

  /**
   * 关窗确认。渲染进程裁决「现在关会不会丢东西」之后调这里。
   *
   * 对话框**父窗口挂在录音窗口上**（不是主窗口）：用户此刻的注意力在录音窗口，
   * 挂到主窗口会让弹窗出现在另一个窗口里，看起来像卡住了。
   * `defaultId` / `cancelId` **都指向「取消」** —— 这是要丢数据的动作。
   */
  ipcMain.handle('record:confirmDiscard', async (_event, options = {}) => {
    const parent = recordWindow && !recordWindow.isDestroyed() ? recordWindow : mainWindow
    if (!parent) return false
    const result = await dialog.showMessageBox(parent, {
      type: 'warning',
      title: '确认放弃录音',
      message: options.message || '现在关闭会丢弃正在录制的内容',
      detail: options.detail,
      buttons: ['取消', '仍要关闭'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    return result.response === 1
  })

  ipcMain.on('record:close-ack', () => {
    if (recordCloseWatchdog) {
      clearTimeout(recordCloseWatchdog)
      recordCloseWatchdog = null
    }
  })

  /**
   * 录音保存好之后，由录音窗口把**路径**递过来，主进程转给主窗口去入队。
   *
   * 为什么不让录音窗口自己入队：两个窗口是两个渲染进程，Pinia store 不共享。
   * 在录音窗口里 addFiles 只会加进它自己那份空工程，窗口一关就没了 ——
   * 用户会看到「保存成功」但队列里什么都没有。
   */
  ipcMain.on('record:submit', (_event, filePath) => {
    if (typeof filePath !== 'string' || !filePath) return
    send('record:saved', filePath)
  })

  ipcMain.on('record:force-close', () => {
    if (recordCloseWatchdog) {
      clearTimeout(recordCloseWatchdog)
      recordCloseWatchdog = null
    }
    recordCloseApproved = true
    recordWindow?.close()
  })

  /**
   * 保存录音。**写盘在主进程**：渲染进程在 file:// 沙箱里拿不到任意写权限。
   *
   * `data` 是渲染层编好的完整 WAV（`Uint8Array`，经结构化克隆过来）。
   * 默认落在「音乐」目录，文件名带时间戳 —— 连录好几条也不会互相覆盖。
   */
  ipcMain.handle('record:save', async (_event, payload = {}) => {
    const parent = recordWindow && !recordWindow.isDestroyed() ? recordWindow : mainWindow
    if (!parent) return null
    const data = payload.data
    if (!data || typeof data.byteLength !== 'number' || data.byteLength === 0) {
      throw new Error('没有可保存的音频数据')
    }
    const ext = 'wav'
    const stamp = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const suggested =
      payload.defaultName ||
      `录音 ${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}-${pad(stamp.getDate())} ` +
        `${pad(stamp.getHours())}-${pad(stamp.getMinutes())}-${pad(stamp.getSeconds())}.${ext}`

    let defaultPath = suggested
    try {
      const music = app.getPath('music')
      if (music) defaultPath = path.join(music, suggested)
    } catch {
      /* 取不到就退回纯文件名，用户自己选目录 */
    }

    const picked = await dialog.showSaveDialog(parent, {
      title: '保存录音',
      defaultPath,
      filters: [{ name: 'WAV 音频', extensions: [ext] }],
    })
    if (picked.canceled || !picked.filePath) return null

    await fs.writeFile(picked.filePath, Buffer.from(data))
    return picked.filePath
  })

  // ---- 模型下载
  // 下载在主进程完成：渲染进程在 file:// 沙箱里既不能发起外联，
  // 也没有可靠的断点续传能力。进度通过 model:download:progress 推送。
  const userModels = () => writableModelsDir(app.getPath('userData'), customModelsDir)
  modelDownloader ??= new ModelDownloader((payload) => send('model:download:progress', payload))

  ipcMain.handle('model:catalog', () => MODEL_CATALOG_PUBLIC)

  ipcMain.handle('model:download', (_event, key) => {
    const started = modelDownloader.start(key, userModels())
    if (!started && modelDownloader.isRunning(key)) {
      throw new Error('该模型正在下载中')
    }
    return { ok: true }
  })

  ipcMain.handle('model:downloadCancel', (_event, key) => {
    return { ok: modelDownloader.cancel(key) }
  })

  ipcMain.handle('model:downloads', () => [...modelDownloader.jobs.keys()])

  ipcMain.handle('model:delete', async (_event, id, kind) => {
    await modelDownloader.remove(id, userModels(), kind === 'dir' ? 'dir' : 'file')
    // 删掉的正是当前生效的模型时，架构缓存与记录都要失效，否则界面还显示旧架构
    clearArchCache()
    return { ok: true }
  })

  /**
   * 「这次实际会用哪个模型」的只读查询。
   *
   * 界面的「使用中」标记必须走这里：判断规则（设置里指定的那个 → 不存在就
   * 回退任一已装模型）只在主进程存一份。渲染进程自己拿名字比一比的话，
   * 文件被手动删掉之后会留下一个「使用中」的空壳。
   */
  ipcMain.handle('models:resolve', (_event, file) => resolveModelInfo(file))

  /**
   * 当前模型与架构的快照，模型页顶端与功能灰化都读它。
   *
   * 顺手做两件事：
   *   1. 把架构写进 model-state.json —— 下次打开界面不必重新探测；
   *   2. 提前把对应引擎拉起来握手，用户点「开始识别」时少等一次进程启动。
   *      这一步失败不影响任何功能，只是少了这点预热。
   */
  ipcMain.handle('models:active', async (_event, id, arch) => {
    const snapshot = activeModelSnapshot(id, arch)
    if (snapshot.entry) {
      const client = ensureEngine()
      if (!client.running) void ensureEngineFor(snapshot.arch).catch(() => {})
    }
    return snapshot
  })

  /** 重新扫一遍模型目录（用户在资源管理器里动了文件之后用） */
  ipcMain.handle('models:refresh', () => {
    clearArchCache()
    return listModels(modelCtx())
  })

  // ---- 模型存储位置
  ipcMain.handle('model:getDir', () => ({
    dir: writableModelsDir(app.getPath('userData'), customModelsDir),
    defaultDir: userModelsDir(app.getPath('userData')),
    custom: customModelsDir,
  }))

  /**
   * 设置自定义模型目录。
   *
   * 必须**真的试着写一次**：路径存在不代表可写（Program Files、只读挂载、
   * 需要管理员权限的位置都会通过「存在」检查，然后在下载时失败）。
   * 传空串表示恢复默认。
   */
  ipcMain.handle('model:setDir', async (_event, dir) => {
    const value = typeof dir === 'string' ? dir.trim() : ''
    if (!value) {
      customModelsDir = ''
      writeCustomModelsDir('')
      return { ok: true, dir: userModelsDir(app.getPath('userData')) }
    }
    try {
      await fs.mkdir(value, { recursive: true })
      const probe = path.join(value, '.xbaos-write-test')
      await fs.writeFile(probe, 'ok')
      await fs.rm(probe, { force: true })
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
    customModelsDir = value
    writeCustomModelsDir(value)
    // 换了目录，之前那份「哪个模型配哪个架构」的缓存作废
    clearArchCache()
    return { ok: true, dir: value }
  })

  /** 在系统文件管理器里打开模型文件夹（不存在就先建出来） */
  ipcMain.handle('model:openDir', async () => {
    const dir = writableModelsDir(app.getPath('userData'), customModelsDir)
    try {
      await fs.mkdir(dir, { recursive: true })
    } catch {
      /* 建不出来也照样交给系统打开，让系统自己报错更清楚 */
    }
    const message = await shell.openPath(dir)
    return { ok: !message, message: message || undefined }
  })

  // ---- 更新检查
  /*
   * 只做「读清单 + 比版本」，不下载安装包、不替换文件。
   *
   * 用 `net.fetch` 而不是 Node 的全局 fetch：它走 Chromium 的网络栈，
   * 会沿用系统代理设置与系统证书链。国内用户很多靠系统代理上网，
   * 用 Node fetch 会绕过代理直接连不上，而错误信息还只说 ENOTFOUND。
   */
  ipcMain.handle('update:check', async () => {
    try {
      return await checkForUpdate({
        currentVersion: app.getVersion(),
        url: UPDATE_URL,
        fetchImpl: (url, init) => net.fetch(url, init),
      })
    } catch (err) {
      // checkForUpdate 自己已经把预期内的失败收成返回值了，走到这里是意料之外的情况
      return {
        ok: false,
        state: 'error',
        reason: 'unknown',
        code: null,
        current: app.getVersion(),
        message: err instanceof Error ? err.message : String(err),
      }
    }
  })

  /**
   * 打开外部链接。
   *
   * 地址来自网上读回来的清单，而 shell.openExternal 对协议几乎是照单全收
   * （`file:`、注册过的自定义协议都会被系统交给对应程序）。所以闸门开在
   * update.js 里：只放行 https + 自家域名。
   */
  ipcMain.handle('update:openUrl', async (_event, target) => {
    const url = allowedExternalUrl(target)
    if (!url) {
      return { ok: false, message: '这个地址不在允许打开的范围内，已拒绝' }
    }
    try {
      await shell.openExternal(url)
      return { ok: true }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })

  // ---- 引擎
  ipcMain.handle('engine:status', async () => {
    try {
      // 还不知道该跑哪套时按当前引擎问，还没起来就报未启动，不擅自拉起 whisper
      const client = engine ?? null
      if (!client || !client.running) {
        return { ok: false, error: '引擎未启动', arch: engineArch, backend: 'unknown' }
      }
      const pong = await client.ping()
      // Vulkan 被禁用时引擎仍可能报 gpu（whisper 对 use_gpu 是静默忽略的），
      // 这里按实际情况纠正，免得界面显示一个用不了的后端
      return {
        ok: true,
        ...pong,
        arch: engineArch,
        backend: client.disableVulkan ? 'cpu' : client.backend,
        modelLoaded: client.modelLoaded,
      }
    } catch (err) {
      return { ok: false, error: err.message, arch: engineArch }
    }
  })

  ipcMain.handle('engine:load', async (_event, opts = {}) => {
    const hit = resolveModelForRun(opts.model, opts.arch)
    if (!hit) {
      // 不写死具体文件名：模型不随包之后，用户目录里可能一个模型都没有，
      // 也可能只有个改了名的。指向「模型管理」页比报一个他根本没见过的名字有用。
      throw new Error('没有可用的识别模型。请在「模型管理」页下载一个，或改用自己放入的模型。')
    }
    const { entry } = hit
    const client = await ensureEngineFor(entry.arch)

    // 后端意图必须在 load 之前落地：whisper 的 Vulkan 初始化就发生在加载模型这一步
    const backend = await applyBackendIntent(client, opts.backend, entry.arch)

    const loadStartedAt = Date.now()
    const result = await client.load({ model: entry.path, backend, threads: opts.threads })
    /*
     * 模型加载是「进度条钉在原地」最常见的一段（几百 MB，十几秒）。
     * 引擎自己一行日志都不打，这里替它说一句 —— 底栏悬停的日志气泡靠这个
     * 才看得出「在等什么」。
     */
    mainWindow?.webContents.send('engine:log', {
      level: 'info',
      text: `模型已加载：${entry.path}（${archLabel(entry.arch)}，后端 ${backend}，用时 ${Date.now() - loadStartedAt} ms）`,
    })
    return {
      ok: true,
      ...result,
      model: entry.path,
      arch: entry.arch,
      archLabel: archLabel(entry.arch),
      backend,
    }
  })

  ipcMain.handle('engine:unload', async () => {
    const client = engine
    if (!client) return { ok: true }
    await client.unload()
    return { ok: true }
  })

  /**
   * 发起识别。结果分两路回渲染进程：
   *   - 流式：engine:stream（progress / segment），带 taskId
   *   - 最终：本 handle 的返回值
   * 这样界面能边跑边出字幕，不用等整段音频跑完。
   */
  ipcMain.handle('engine:transcribe', async (_event, opts = {}) => {
    if (activeTask) {
      throw new Error('已有识别任务在进行中，请先取消')
    }

    const hit = resolveModelForRun(opts.model, opts.arch)
    if (!hit) {
      throw new Error('没有可用的识别模型，请在「模型管理」页先放置一个模型')
    }
    const { entry } = hit
    const client = await ensureEngineFor(entry.arch)
    const taskId = opts.taskId || `t${Date.now()}`

    // 能力不支持的参数在这里就丢掉，不指望界面一定灰得干净
    const caps = capsOf(entry.arch)

    // 后端意图先落地：选「仅 CPU」时这里可能重启引擎（环境变量改不了运行中的进程）
    const backend = await applyBackendIntent(client, opts.backend, entry.arch)

    // 引擎自己不报「在跑什么」，这行给底栏的日志气泡用
    mainWindow?.webContents.send('engine:log', {
      level: 'info',
      text: `开始识别 ${path.basename(opts.audio)}：模型 ${entry.path}，线程 ${opts.threads ?? '自动'}，语言 ${opts.language ?? 'auto'}`,
    })

    /**
     * 跑一遍「必要时加载模型 + 识别」。
     * 抽成函数是为了崩溃降级之后能原样再走一次。
     */
    const runOnce = async (backendForLoad) => {
      // 没加载模型、或者加载的不是这一个，都要重新加载。
      // 只看 modelLoaded 的话，同一架构内换模型不会重载 —— 用旧模型跑完，
      // 界面上却显示新模型的名字。
      if (!client.modelLoaded || client.loadedModel !== entry.path) {
        const loadStartedAt = Date.now()
        await client.load({ model: entry.path, backend: backendForLoad, threads: opts.threads })
        mainWindow?.webContents.send('engine:log', {
          level: 'info',
          text: `模型已加载：${entry.path}（${archLabel(entry.arch)}，后端 ${backendForLoad}，用时 ${Date.now() - loadStartedAt} ms）`,
        })
      }

      /*
       * 段落的**权威副本**在这里攒一份，随返回值一起交回渲染进程。
       *
       * 为什么不只靠 `engine:stream`：那是「边跑边显示」的通道，渲染进程
       * 收到 `done` 之后就会把监听解绑。两路消息是分别排队送进渲染进程的，
       * 实测出现过「`done` 的返回先于后面几段 segment 到达」的次序问题 ——
       * 结果就是一条 15 秒的音频只留下第一句，其余全部静默丢失（用户看到
       * 的「这段音频被漏掉了」）。把段落塞进返回值，正确性就不再依赖时序。
       */
      const segments = []
      const done = await client.transcribe(
        {
          audio: opts.audio,
          language: opts.language,
          prompt: caps.prompt ? opts.prompt : undefined,
          threads: opts.threads,
          translate: caps.translate ? opts.translate : false,
          // 多遍识别的采样温度与解码参数、音质前处理开关
          temperature: caps.decode ? opts.temperature : undefined,
          beamSize: caps.decode ? opts.beamSize : undefined,
          bestOf: caps.decode ? opts.bestOf : undefined,
          vad: opts.vad,
          normalize: opts.normalize,
        },
        (msg) => {
          if (msg.type === 'segment') segments.push(msg)
          if (msg.type === 'progress' || msg.type === 'segment') {
            send('engine:stream', { taskId, msg })
          }
        },
      )
      return { ...done, segments }
    }

    activeTask = { id: taskId, canceled: false }
    const startedAt = Date.now()

    try {
      let done
      try {
        done = await runOnce(backend)
      } catch (err) {
        /*
         * 引擎意外退出时的自动降级重试。
         *
         * 发行版打的是 Vulkan 构建，而 ggml 的后端注册表**在构造时就无条件**
         * 初始化 Vulkan（`ggml-backend-reg.cpp` 的 `#ifdef GGML_USE_VULKAN`）——
         * 机器上任何一个坏掉的隐式层（录屏 / 帧数 / 游戏加速 / 显卡覆盖层）都能让
         * 它在加载模型时直接 0xC0000005。引擎自己那圈 try/catch 只接 C++ 异常、
         * 接不住访问违例，所以 `main.cpp` 里「GPU 失败回退 CPU」的代码永远走不到。
         * 只能由我们在进程外兜：换个环境变量重开一个进程，再试一次。
         *
         * 只降级一次 —— CPU 也崩就是别的问题，无限重试只会把用户困在原地。
         * ONNX 引擎没有 Vulkan 这条路径，崩了就是崩了，不要假装能降级。
         */
        if (entry.arch !== ARCH_WHISPER) throw err
        if (!(err instanceof EngineCrashError) || client.disableVulkan) throw err

        send('engine:stream', {
          taskId,
          msg: {
            type: 'fallback',
            from: 'vulkan',
            to: 'cpu',
            reason: '识别引擎异常退出，已自动改用 CPU 重试',
          },
        })
        await client.setDisableVulkan(true)
        writeVulkanDisabled(true)
        done = await runOnce('cpu')
      }

      return {
        ok: true,
        taskId,
        arch: entry.arch,
        model: entry.id,
        ...done,
        wallMs: Date.now() - startedAt,
      }
    } catch (err) {
      if (err instanceof EngineCanceledError) {
        return { ok: false, canceled: true, taskId, message: err.message }
      }
      throw err
    } finally {
      activeTask = null
    }
  })

  /**
   * 说话人分离。
   *
   * 刻意**不复用**识别用的引擎实例：`ensureEngineFor()` 只维护一个进程，换架构要
   * `setExe()` 重启 —— 用 whisper 识别完再来分离，就会把识别引擎踢掉，下次识别
   * 还得重新 load 模型（几百 MB，十几秒）。分离不加载识别模型、跑完就退，单独
   * 开一个 ONNX 进程最省事，也保证它碰不到 Vulkan 那套降级状态。
   *
   * 分离结果与识别架构无关：whisper 与 SenseVoice 识别的字幕，用的是同一份
   * 「谁在什么时候说话」，所以两套模型都能配。
   */
  ipcMain.handle('engine:diarize', async (_event, opts = {}) => {
    // 传 audios 就一次对多份音频做同一次聚类（整个项目的讲话人）；只传 audio 是单份的老用法
    const audios = Array.isArray(opts.audios)
      ? opts.audios.filter((p) => typeof p === 'string' && p.length > 0)
      : []
    const audio = typeof opts.audio === 'string' ? opts.audio : ''
    const list = audios.length > 0 ? audios : audio ? [audio] : []
    if (list.length === 0) throw new Error('没有指定音频文件')
    for (const p of list) {
      if (!existsSync(p)) throw new Error(`音频文件不存在：${p}`)
    }

    const dir = diarizationModelDir({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
    })
    const segModel = path.join(dir, DIARIZATION_FILES.segmentation)
    const embedModel = path.join(dir, DIARIZATION_FILES.embedding)
    if (!existsSync(segModel) || !existsSync(embedModel)) {
      throw new Error(`缺少说话人分离模型，请确认 ${dir} 下的文件完整`)
    }

    const { exe } = engineInfo(ARCH_SHERPA)
    if (!exe) throw new Error('找不到 ONNX 引擎，无法进行说话人分离')

    const client = new EngineClient(exe, [])
    client.on('log', (level, text) => {
      if (level === 'error' || level === 'warn') console.error(`[diarize:${level}] ${text}`)
      else if (isDev) console.log(`[diarize:${level}] ${text}`)
      // 分离是另一个进程，日志默认到不了界面上；进度条悬停要看的正是它
      mainWindow?.webContents.send('engine:log', { level, text })
    })

    const spans = []
    const startedAt = Date.now()
    try {
      const done = await client.diarize(
        {
          audio: list.length === 1 ? list[0] : undefined,
          audios: list,
          segModel,
          embedModel,
          numSpeakers: opts.numSpeakers,
          threshold: opts.threshold,
          minDurationOff: opts.minDurationOff,
          threads: opts.threads,
        },
        (msg) => {
          if (msg.type === 'speaker') {
            spans.push({ start: msg.start, end: msg.end, speaker: msg.speaker, audio: msg.audio ?? 0 })
          } else if (msg.type === 'progress') {
            send('engine:diarize-progress', { taskId: opts.taskId ?? null, percent: msg.percent })
          }
        },
      )
      return {
        ok: true,
        spans,
        duration: done.duration,
        speakers: done.speakers,
        elapsed: done.elapsed,
        wallMs: Date.now() - startedAt,
      }
    } finally {
      // 一次性任务，跑完就退：不留一个几十 MB 的常驻进程等下次再用
      await client.stop().catch(() => {})
    }
  })

  /*
   * 声纹提取：常驻一个 ONNX 引擎进程。
   *
   * 不能照 diarize 的做法每段新建一次 —— 那条路要加载两个模型再跑完整聚类，
   * 而这里每次只算一个向量，进程启动与模型加载会占掉九成时间。
   * 引擎内部还按模型路径缓存了 extractor，连续调用只剩推理开销。
   */
  let embedClientPromise = null
  const ensureEmbedClient = async () => {
    if (embedClientPromise) return embedClientPromise
    embedClientPromise = (async () => {
      const { exe } = engineInfo(ARCH_SHERPA)
      if (!exe) throw new Error('找不到 ONNX 引擎，无法提取声纹')
      const client = new EngineClient(exe, [])
      client.on('log', (level, text) => {
        if (level === 'error' || level === 'warn') console.error(`[embed:${level}] ${text}`)
        else if (isDev) console.log(`[embed:${level}] ${text}`)
      })
      return client
    })()
    // 起不来就清掉，下次还能重试
    embedClientPromise.catch(() => {
      embedClientPromise = null
    })
    return embedClientPromise
  }

  ipcMain.handle('engine:embed', async (_event, opts = {}) => {
    const audio = typeof opts.audio === 'string' ? opts.audio : ''
    if (!audio) throw new Error('没有指定音频文件')
    if (!existsSync(audio)) throw new Error(`音频文件不存在：${audio}`)

    const dir = diarizationModelDir({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
    })
    const embedModel = path.join(dir, DIARIZATION_FILES.embedding)
    if (!existsSync(embedModel)) {
      throw new Error(`缺少声纹模型，请确认 ${dir} 下的文件完整`)
    }

    const client = await ensureEmbedClient()
    const done = await client.embed({ audio, embedModel, threads: opts.threads })
    return { ok: true, dim: done.dim, seconds: done.seconds, vector: done.vector }
  })

  ipcMain.handle('engine:abort', async () => {
    const client = ensureEngine()
    await client.abort()
    return { ok: true }
  })

  /**
   * 导出诊断信息。
   *
   * 用户是经 B 站私信反馈的，让他自己开事件查看器翻崩溃日志不现实。
   * 这里把能自动收的东西一次性塞进文件：系统与显卡无关的环境摘要、
   * 引擎状态与最近一次退出码、**Vulkan 全局层清单**、引擎日志尾部。
   * 他只要点一下按钮，把生成的文件发过来就行。
   */
  ipcMain.handle('diag:export', async () => {
    const client = engine
    try {
      await ensureLogsDir()
      const layers = await readVulkanLayers()
      const lastExit = client?.lastExit
      const lines = [
        '小包听幕 诊断信息',
        `时间：${new Date().toLocaleString()}`,
        `版本：${app.getVersion()}`,
        ...hostSummary(),
        `引擎：${client?.exe ?? '(未启动)'}`,
        `引擎状态：${client?.running ? '运行中' : '未运行'}`,
        `Vulkan 已禁用：${client?.disableVulkan ? '是' : '否'}`,
        `最近一次退出：${
          lastExit ? `code=${lastExit.code} —— ${describeExitCode(lastExit.code)}` : '(无)'
        }`,
        '',
        '--- Vulkan 全局层（出问题时第一嫌疑清单）---',
        ...Object.entries(layers).flatMap(([k, v]) => [k, ...v.map((s) => `  ${s}`), '']),
        '--- 引擎日志尾部 ---',
        ...engineLogTail.map((l) => `${l.at} [${l.level}] ${l.text}`),
        '',
      ]
      const file = path.join(logsDir(), `diag-${dateStamp(true)}.txt`)
      await fs.writeFile(file, lines.join('\n'), 'utf8')
      shell.showItemInFolder(file)
      return { ok: true, file }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
  // ---- 实时纪要
  /*
   * 纪要自成一套目录结构（一个目录一个项目），与字幕工程的 .xbsgp 读写分开：
   * 字幕那条链路上有合并视图、自动草稿、子项目映射，纪要用不上也不该被牵连。
   *
   * 传字节的几个通道统一在这里转成 Uint8Array —— 渲染进程发过来的是
   * ArrayBuffer 或 Uint8Array，而 Node 的 fs 只认 Buffer / TypedArray。
   */
  ipcMain.handle('meeting:root', () => meetingRoot())
  ipcMain.handle('meeting:setRoot', (_event, dir) => meetingSetRoot(dir))
  ipcMain.handle('meeting:diarize', () => meetingGetDiarize())
  ipcMain.handle('meeting:setDiarize', (_event, on) => meetingSetDiarize(on))
  ipcMain.handle('meeting:language', () => meetingGetLanguage())
  ipcMain.handle('meeting:setLanguage', (_event, language) => meetingSetLanguage(language))
  ipcMain.handle('meeting:speakers', () => meetingGetSpeakers())
  ipcMain.handle('meeting:setSpeakers', (_event, count) => meetingSetSpeakers(count))
  ipcMain.handle('meeting:stats', () => meetingStats())
  ipcMain.handle('meeting:openRoot', () => meetingOpenRoot())
  ipcMain.handle('meeting:list', () => meetingList())
  ipcMain.handle('meeting:create', (_event, opts) => meetingCreate(opts ?? {}))
  ipcMain.handle('meeting:read', (_event, id) => meetingRead(id))
  ipcMain.handle('meeting:write', (_event, id, doc) => meetingWrite(id, doc))
  ipcMain.handle('meeting:saveChunk', (_event, id, index, data, temp) =>
    meetingSaveChunk(id, index, data instanceof Uint8Array ? data : new Uint8Array(data), Boolean(temp)),
  )
  ipcMain.handle('meeting:removeFile', (_event, id, rel) => meetingRemoveFile(id, rel))
  ipcMain.handle('meeting:mergeChunks', (_event, id, files) => meetingMerge(id, files))
  ipcMain.handle('meeting:asset', (_event, id, data, ext) =>
    meetingSaveAsset(id, data instanceof Uint8Array ? data : new Uint8Array(data), ext),
  )
  ipcMain.handle('meeting:assetRead', (_event, id, rel) => meetingReadAsset(id, rel))
  ipcMain.handle('meeting:remove', (_event, id) => meetingRemove(id))
  ipcMain.handle('meeting:rename', (_event, id, name) => meetingRename(id, name))
  ipcMain.handle('meeting:reveal', (_event, id) => meetingReveal(id))
  ipcMain.handle('meeting:clipboardImage', () => {
    const image = readClipboardImage()
    if (!image) return null
    return { bytes: image.bytes, width: image.width, height: image.height }
  })
  ipcMain.handle('meeting:saveReport', (_event, payload = {}) =>
    meetingSaveReport({
      name: payload.name,
      data: payload.data instanceof Uint8Array ? payload.data : new Uint8Array(payload.data),
    }),
  )
}

// -------------------------------------------------------------- 生命周期

app.on('second-instance', (_event, argv) => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
  // 双击第二个 `.xbsgp` 时，Windows 会再起一个进程；它拿不到单实例锁就退出，
  // 参数由这里接住 —— 不接的话现象就是「双击了，软件只是跳到前台，什么都没开」
  queueProjectOpen(projectPathFromArgv(argv))
})

app.whenReady().then(async () => {
  app.setAppUserModelId('com.xbaos.subtitle-generator')

  if (!gotLock) return

  // 自定义模型目录要在注册 IPC 之前读进来：扫描、下载、打开文件夹都依赖它
  customModelsDir = readCustomModelsDir()

  registerIpc()
  registerAiApi()
  createWindow()
  /*
   * 冷启动就是「双击了一个 .xbsgp」：把路径存进待打开槽位。
   * 此刻窗口还没加载完，消息发不出去，等渲染进程挂载后自己来取。
   */
  const argvProject = projectPathFromArgv(process.argv)
  queueProjectOpen(argvProject)
  // 系统声音采集必须先把 handler 挂上：不挂的话 getDisplayMedia() 会弹
  // Electron 自带的「选择要共享的内容」窗口。
  installDisplayMediaHandler()

  /*
   * 顺手清一次试听缓存：过期 3 天没碰过的，以及超过 1 GB 的那部分。
   *
   * 放在启动时而不是「第一次转码时」：后者让「从不导入视频容器」的用户
   * 永远等不到清理，缓存只会越攒越多。这里不阻塞窗口创建，失败也不管。
   * 放在 `gotLock` 之后：多开时只有拿到锁的那个实例动手。
   *
   * **双击打开的工程要豁免自己那份缓存**：它可能刚好过了期，但用户马上
   * 要用 —— 删了就得重新解码，一次打开凭空慢十几秒。豁免的同时会把
   * 使用时间刷新，3 天从这次算起。从「最近打开」列表点进来时拿不到路径，
   * 那种情况仍然会清，代价是重新转一份。
   */
  void (async () => {
    const cache = getPlayableCache()
    const exempt = argvProject
      ? await cache.keysOf(await mediaPathsOfProject(argvProject))
      : undefined
    await cache.prune({ exempt })
  })()

  /*
   * 不在这里预启动引擎。
   *
   * 上一版无条件拉起 whisper 引擎做握手，现在有两套引擎：该起哪一个取决于
   * 用户选了哪个模型，而那要等渲染进程把设置同步过来（models:active）。
   * 那时再预热，起错进程的浪费也就没了。
   */

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  // Windows 上关窗就是退出；macOS 的习惯（留驻 Dock）对这个工具没有意义
  app.quit()
})

app.on('before-quit', async (event) => {
  if (!engine) return
  event.preventDefault()
  const client = engine
  engine = null
  try {
    await client.dispose()
  } catch {
    /* 已经退了 */
  }
  app.quit()
})
