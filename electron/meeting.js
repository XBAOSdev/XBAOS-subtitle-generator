/**
 * 实时纪要的目录与文件操作。
 *
 * 一个目录 = 一个纪要项目。目录里三样东西：`project.xbsgp`（工程，明文 JSON）、
 * `audio/`（整段音频与录音分段）、`assets/`（批注图片）。
 *
 * 为什么不在安装目录：NSIS 更新会先跑旧卸载并 `RMDir /r $INSTDIR`，装在里面的
 * 纪要会被整目录删掉。默认落在「文档」下，卸载不碰。
 *
 * 目录名与纪要名同步（方案 1.1 第 5 条）：改名要连目录一起改，所以这里的
 * `rename` 不是改一个字段那么简单。
 */

import fs from 'node:fs/promises'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { app, clipboard, dialog, shell } from 'electron'
import { concatWav } from './wav-export.js'

const ROOT_FOLDER = '小包听幕'
const NOTES_FOLDER = '纪要'
const DOC_NAME = 'project.xbsgp'
const SETTINGS_NAME = 'meeting-settings.json'

/** 图片白名单：与界面上的判定一致（SVG 不收，避免把脚本带进工程目录） */
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'])

function settingsPath() {
  return path.join(app.getPath('userData'), SETTINGS_NAME)
}

function readSettings() {
  try {
    const raw = readFileSync(settingsPath(), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed ? parsed : {}
  } catch {
    return {}
  }
}

async function writeSettings(next) {
  const file = settingsPath()
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(next, null, 2), 'utf8')
}

/** 默认根目录：`文档\小包听幕\纪要` */
export function defaultRoot() {
  return path.join(app.getPath('documents'), ROOT_FOLDER, NOTES_FOLDER)
}

export function currentRoot() {
  const settings = readSettings()
  const custom = typeof settings.root === 'string' ? settings.root.trim() : ''
  return custom || defaultRoot()
}

export async function getRoot() {
  return { root: currentRoot(), defaultRoot: defaultRoot() }
}

/**
 * 纪要自己的「结束后区分讲话人」开关。
 *
 * 不复用字幕页那个开关是有原因的：字幕大多是单人视频，关掉能省几分钟；
 * 会议纪要几乎一定要区分，跟着那个默认关闭的开关走，用户录完一场会才发现
 * 全场只有一个「讲话人 1」。所以这里单独存一份，默认打开。
 */
export async function getDiarize() {
  const settings = readSettings()
  return { diarize: settings.diarize !== false }
}

export async function setDiarize(on) {
  const settings = readSettings()
  settings.diarize = Boolean(on)
  await writeSettings(settings)
  return { diarize: settings.diarize }
}

const LANGUAGES = new Set(['zh', 'en', 'auto'])

/**
 * 纪要的识别语言，默认中文。
 *
 * 不复用字幕页那个：会议几乎都是单一语言，而分段识别让语言检测变得不可靠 ——
 * 一段几秒钟的音频里只有百来个字，模型很容易把中文听成日语。锁死一种语言
 * 比让每段各自猜一遍稳得多。
 */
export async function getLanguage() {
  const settings = readSettings()
  const value = typeof settings.language === 'string' ? settings.language : ''
  return { language: LANGUAGES.has(value) ? value : 'zh' }
}

export async function setLanguage(language) {
  const settings = readSettings()
  const next = LANGUAGES.has(String(language)) ? String(language) : 'zh'
  settings.language = next
  await writeSettings(settings)
  return { language: next }
}

/**
 * 预计有几个人讲话。0 表示让聚类自己判。
 *
 * 已知人数时直接告诉聚类器，比让它从阈值里猜稳得多 —— 这是讲话人区分
 * 最有效的一个旋钮，代价是用户要多填一个数字。
 */
export async function getSpeakers() {
  const settings = readSettings()
  const value = Number(settings.speakers)
  const safe = Number.isFinite(value) && value >= 1 && value <= 12 ? Math.round(value) : 0
  return { speakers: safe }
}

export async function setSpeakers(count) {
  const settings = readSettings()
  const value = Number(count)
  settings.speakers = Number.isFinite(value) && value >= 1 && value <= 12 ? Math.round(value) : 0
  await writeSettings(settings)
  return { speakers: settings.speakers }
}

/** 递归统计一个目录的体积。列表页要显示「纪要一共占了多少」 */
async function sizeOf(dir) {
  let bytes = 0
  let files = 0
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop()
    let entries
    try {
      entries = await fs.readdir(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        bytes += (await fs.stat(full)).size
        files += 1
      } catch {
        // 统计不是关键路径，单个文件读不到就跳过
      }
    }
  }
  return { bytes, files }
}

/** 纪要根目录占用的存储 */
export async function notesStats() {
  const root = currentRoot()
  await fs.mkdir(root, { recursive: true })
  const { bytes, files } = await sizeOf(root)
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [])
  const rows = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).length
  return { bytes, files, rows }
}

export async function setRoot(dir) {
  const next = typeof dir === 'string' ? dir.trim() : ''
  const settings = readSettings()
  if (!next) {
    delete settings.root
    await writeSettings(settings)
    return { ok: true, root: defaultRoot() }
  }
  // 真写一个探针文件验证可写，别等用户录完一小时才发现在这里失败
  await fs.mkdir(next, { recursive: true })
  const probe = path.join(next, `.probe-${process.pid}`)
  await fs.writeFile(probe, 'ok', 'utf8')
  await fs.unlink(probe).catch(() => {})
  settings.root = next
  await writeSettings(settings)
  return { ok: true, root: next }
}

/**
 * Windows 不允许直接用作文件名的一串名字。
 *
 * 不只是「带非法字符」，而是**完整名字**就叫 CON、NUL、COM1 这类 ——
 * 它们在 Win32 命名空间里是设备，创建目录会失败。
 */
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

/** 目录名要能直接做文件夹名：去掉 Windows 不允许的字符 */
export function sanitizeName(input) {
  const base = String(input ?? '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  const cut = base.slice(0, 80)
  // 保留名前面补一个下划线就合法了，比直接拒绝友好
  const safe = RESERVED_NAMES.test(cut) ? `_${cut}` : cut
  return safe || '未命名纪要'
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function stampName(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}-${pad2(date.getMinutes())} 纪要`
}

/** 目录名去重：`名字 2`、`名字 3`… */
async function uniqueDir(root, name) {
  let candidate = path.join(root, name)
  let n = 2
  while (existsSync(candidate)) {
    candidate = path.join(root, `${name} ${n}`)
    n += 1
    if (n > 999) throw new Error('同名纪要过多，请换一个名字')
  }
  return candidate
}

/** 项目 id 就是目录名。任何带分隔符的输入都要挡掉，避免写到根目录之外 */
function dirOf(id) {
  const name = String(id ?? '')
  if (!name || name !== path.basename(name) || name === '.' || name === '..') {
    throw new Error('纪要标识无效')
  }
  const root = currentRoot()
  const dir = path.join(root, name)
  if (!path.resolve(dir).startsWith(path.resolve(root) + path.sep)) {
    throw new Error('纪要路径越界')
  }
  return dir
}

function readDocFile(dir) {
  const file = path.join(dir, DOC_NAME)
  const raw = readFileSync(file, 'utf8')
  const doc = JSON.parse(raw)
  if (!doc || doc.kind !== 'meeting') throw new Error('不是纪要工程')
  return doc
}

/** 原子写：先写临时文件再 rename，断电时不会留下半个 JSON */
async function writeDocFile(dir, doc) {
  const target = path.join(dir, DOC_NAME)
  const tmp = `${target}.tmp-${process.pid}`
  const bak = `${target}.bak`
  const text = JSON.stringify(doc, null, 2)
  await fs.writeFile(tmp, text, 'utf8')
  /*
   * `.bak` 只在第一次写盘时留一份。
   *
   * 原先每次写都先复制一次「当前的正式文件」，于是一场两小时的会（三百多段、
   * 每段都落盘）会多做三百多次复制；而复制出来的那份永远是上一秒的状态，
   * 也没有任何代码会去读它 —— 既不保护数据也不省空间。
   * 留一份「本次录音开始前的样子」，用途反而明确。
   */
  if (!existsSync(bak) && existsSync(target)) await fs.copyFile(target, bak).catch(() => {})
  await fs.rename(tmp, target)
}

/** 列表用的摘要。不返回音频与完整段落，避免一次读进几百 MB */
function summaryOf(dir, id) {
  const doc = readDocFile(dir)
  const notes = Array.isArray(doc.notes) ? doc.notes : []
  const segments = Array.isArray(doc.segments) ? doc.segments : []
  const turns = Array.isArray(doc.speakerTurns) ? doc.speakerTurns : []
  const speakers = new Set(segments.map((s) => Number(s.speaker) || 0))
  const chunks = Array.isArray(doc.chunks) ? doc.chunks : []
  return {
    id,
    dir,
    name: typeof doc.name === 'string' && doc.name ? doc.name : id,
    recordedAt: Number(doc.recordedAt) || statSync(path.join(dir, DOC_NAME)).mtimeMs,
    durationSec: Number(doc.durationSec) || 0,
    segments: segments.length,
    speakers: speakers.size,
    /**
     * 有没有真正做过讲话人区分。
     *
     * 没做过区分时每条段落的 `speaker` 都是 0，`speakers` 会算出 1 ——
     * 界面上照这个写「1 位讲话人」等于告诉用户「这场会只有一个人说话」，
     * 比不写更糟。工程里记了标志就用标志；旧工程按 speakerTurns 里出现过
     * 不止一个编号判断。
     */
    diarized:
      typeof doc.diarized === 'boolean'
        ? doc.diarized
        : speakers.size > 1 ||
          new Set(turns.map((turn) => Number(turn.speaker) || 0)).size > 1,
    notes: notes.length,
    chunks: chunks.length,
    state: doc.state === 'recording' ? 'recording' : 'closed',
    hasAudio: Boolean(doc.audio && existsSync(path.join(dir, doc.audio))),
  }
}

export async function listNotes() {
  const root = currentRoot()
  await fs.mkdir(root, { recursive: true })
  const entries = await fs.readdir(root, { withFileTypes: true })
  const rows = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const dir = path.join(root, entry.name)
    if (!existsSync(path.join(dir, DOC_NAME))) continue
    try {
      rows.push(summaryOf(dir, entry.name))
    } catch {
      // 半个文件（断电时正好在写）不该让整个列表打不开
    }
  }
  rows.sort((a, b) => b.recordedAt - a.recordedAt)
  return { root, rows }
}

export async function createNote({ name, source } = {}) {
  const root = currentRoot()
  await fs.mkdir(root, { recursive: true })
  const title = sanitizeName(name || stampName())
  const dir = await uniqueDir(root, title)
  await fs.mkdir(path.join(dir, 'audio'), { recursive: true })
  await fs.mkdir(path.join(dir, 'assets'), { recursive: true })

  const now = Date.now()
  const doc = {
    format: 'xbsgp',
    version: 2,
    kind: 'meeting',
    name: path.basename(dir),
    recordedAt: now,
    durationSec: 0,
    source: source === 'mic' || source === 'system' ? source : 'mix',
    state: 'recording',
    audio: '',
    chunks: [],
    segments: [],
    speakerTurns: [],
    paragraph: { maxChars: 90 },
    notes: [],
    summary: '',
    speakers: { mapping: {} },
  }
  await writeDocFile(dir, doc)
  return { id: path.basename(dir), dir, doc }
}

export async function readNote(id) {
  const dir = dirOf(id)
  return { id, dir, doc: readDocFile(dir) }
}

export async function writeNote(id, doc) {
  const dir = dirOf(id)
  if (!doc || doc.kind !== 'meeting') throw new Error('纪要内容无效')
  await writeDocFile(dir, doc)
  return { ok: true }
}

/** 分段落盘。data 是 Uint8Array（preload 收到 ArrayBuffer 后转交） */
/**
 * 写一个分段。
 *
 * `temp` 为真时写到 `tmp/`，那是**送去识别的那份**（剪过尾部静音）。
 * 正式分段在 `audio/`，是未经任何处理的原始录音 —— 原件只此一份，
 * 拼整段、崩溃恢复、以后想重新识别都靠它。
 */
export async function saveChunk(id, index, data, temp = false) {
  const dir = dirOf(id)
  const n = Math.max(1, Math.floor(Number(index) || 1))
  const name = String(n).padStart(4, '0')
  const rel = temp ? `tmp/tmp-${name}.wav` : `audio/chunk-${name}.wav`
  const target = path.join(dir, rel)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, Buffer.from(data))
  return { rel, bytes: statSync(target).size }
}

/** 删掉项目内的一个文件（识别完的临时副本用） */
export async function removeFile(id, rel) {
  const dir = path.resolve(dirOf(id))
  const target = path.resolve(dir, String(rel))
  if (!target.startsWith(dir + path.sep)) return { ok: false }
  await fs.unlink(target).catch(() => {})
  return { ok: true }
}

/**
 * 拼整段并清分段。
 *
 * 顺序不能换：先拼成功再删原始分段。反过来的话，拼接一旦失败，整场录音就没了。
 */
export async function mergeChunks(id, files) {
  const dir = dirOf(id)
  const guarded = path.resolve(dir) + path.sep
  const list = (Array.isArray(files) ? files : [])
    .map((rel) => path.resolve(dir, String(rel)))
    // 这是唯一会删文件的通道：rel 只要带一个 `..` 就能删到项目目录之外去。
    // 调用方是我们自己的 d.chunks，正常不会越界，但这一行的成本几乎为零。
    .filter((p) => p.startsWith(guarded))
    .filter((p) => existsSync(p))
  if (!list.length) throw new Error('没有可拼接的录音分段')

  const out = path.join(dir, 'audio', 'full.wav')
  const result = concatWav(list, out)
  for (const file of list) {
    await fs.unlink(file).catch(() => {})
  }
  return { audio: 'audio/full.wav', seconds: result.seconds, bytes: result.bytes }
}

export async function saveAsset(id, data, ext) {
  const dir = dirOf(id)
  const suffix = String(ext || 'png').toLowerCase()
  if (!IMAGE_EXT.has(suffix)) throw new Error('不支持这种图片格式')
  const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const rel = `assets/note-${stamp}.${suffix}`
  const target = path.join(dir, rel)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, Buffer.from(data))
  return { rel, bytes: statSync(target).size }
}

export async function readAsset(id, rel) {
  const dir = dirOf(id)
  const target = path.join(dir, String(rel))
  if (!path.resolve(target).startsWith(path.resolve(dir) + path.sep)) {
    throw new Error('图片路径越界')
  }
  const ext = path.extname(target).slice(1).toLowerCase()
  // 读取端与写入端用同一份白名单：否则可以借这条通道把工程目录里的任意文件读成 data URL
  if (!IMAGE_EXT.has(ext)) throw new Error('不支持这种图片格式')
  const buf = await fs.readFile(target)
  const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`
  return `data:${mime};base64,${buf.toString('base64')}`
}

export async function removeNote(id) {
  const dir = dirOf(id)
  await shell.trashItem(dir)
  return { ok: true }
}

export async function renameNote(id, name) {
  const dir = dirOf(id)
  const title = sanitizeName(name)
  const current = path.basename(dir)
  if (title === current) {
    const doc = readDocFile(dir)
    doc.name = title
    await writeDocFile(dir, doc)
    return { id: current }
  }
  const root = currentRoot()
  const next = await uniqueDir(root, title)
  await fs.rename(dir, next)
  const nextId = path.basename(next)
  const doc = readDocFile(next)
  doc.name = nextId
  await writeDocFile(next, doc)
  return { id: nextId }
}

export async function revealNote(id) {
  const dir = dirOf(id)
  shell.showItemInFolder(path.join(dir, DOC_NAME))
  return { ok: true }
}

/** 读剪贴板里的图片。空剪贴板返回 null，由界面给一句明确提示 */
export function readClipboardImage() {
  const image = clipboard.readImage()
  if (!image || image.isEmpty()) return null
  const size = image.getSize()
  return {
    bytes: image.toPNG(),
    width: size.width,
    height: size.height,
  }
}

/**
 * 保存导出的报告。
 *
 * 由主进程弹保存框：渲染进程在 file:// 下既拿不到真实路径，也不该自己写盘。
 */
export async function saveReport({ name, data } = {}) {
  const suggested = sanitizeName(name || '纪要').replace(/[\\/]/g, '-')
  const result = await dialog.showSaveDialog({
    title: '导出报告',
    defaultPath: path.join(app.getPath('documents'), `${suggested}.docx`),
    filters: [{ name: 'Word 文档', extensions: ['docx'] }],
  })
  if (result.canceled || !result.filePath) return { ok: false, canceled: true }
  await fs.writeFile(result.filePath, Buffer.from(data))
  return { ok: true, path: result.filePath }
}

/** 打开保存目录（列表页「保存位置」旁的小动作） */
export async function openRoot() {
  const root = currentRoot()
  await fs.mkdir(root, { recursive: true })
  const error = await shell.openPath(root)
  if (error) throw new Error(error)
  return { ok: true }
}
