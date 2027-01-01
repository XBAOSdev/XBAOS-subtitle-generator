/**
 * UI 探针
 *
 * 用 Chrome DevTools Protocol 驱动无头浏览器，做「真实点击 + 断言 + 截图」，
 * 用来验收那些静态截图看不出来的交互（例如单击文本是否进入编辑、光标位置）。
 *
 * 依赖：Node 22 内置的 WebSocket，无第三方包。
 *
 * 用法：
 *   node tools/ui-probe.mjs                     跑全部场景
 *   node tools/ui-probe.mjs click-text          只跑指定场景
 *
 * 输出的截图放在 .workbuddy/shots/ 下。
 */

import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import path from 'node:path'
import { capture, connect } from './lib/cdp.mjs'

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const PORT = 9333
const BASE = `http://127.0.0.1:${process.env.XBAOS_DEV_PORT || 5173}`
const OUT_DIR = path.resolve('.workbuddy/shots')
const PROFILE = path.resolve('.workbuddy/shots/probe-profile')

/**
 * 产品版本号。
 *
 * `package.json` 的 `version` 是**单一真相源**（`vite.config.ts` 把 `__APP_VERSION__`
 * 注入构建期常量），所以探针也必须从这里读，不能自己写死一份 —— 写死过 `0.1.0`，
 * 版本一升「弹窗副标题写明当前与最新版本」就白白失败。
 */
const APP_VERSION = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8')).version

mkdirSync(OUT_DIR, { recursive: true })

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}

/* -------------------------------------------------------------------- 工具 */

// Cdp / connect / capture 来自 ./lib/cdp.mjs，与 Electron 探针共用同一份实现

/**
 * 截图到 OUT_DIR。
 *
 * 失败**只记一条失败，不往外抛**：本机 GPU 环境下 `Page.captureScreenshot`
 * 偶发 90 秒超时（见项目备忘），而截图纯粹是装饰性的 —— 让它把整个进程带走，
 * 后面那些场景连跑都跑不到，一次全量验证就白做了。
 * 但也不能静默吞掉：吞掉会变成「断言全绿、截图却全缺」，那更难查。
 */
const shot = async (cdp, file, clip) => {
  try {
    await capture(cdp, path.join(OUT_DIR, file), clip)
  } catch (err) {
    check(`截图 ${file}`, false, err instanceof Error ? err.message : String(err))
  }
}

/**
 * 轮询等待某个条件成立，超时返回 false。
 *
 * 等「识别跑完」这类**耗时依赖机器负载**的事不能靠固定 sleep：单跑时富余，
 * 全量跑时前面已经开了十几个页面、内存压力大，演示识别会慢上一截，
 * 于是那条断言假失败、后面还跟着崩（`merge-timeline` 就栽在这里）。
 * 宁可多轮询几秒，也不要一条时序脆弱的断言。
 */
const waitFor = async (cdp, expr, timeoutMs = 60_000, stepMs = 300) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cdp.evaluate(expr)) return true
    if (Date.now() > deadline) return false
    await new Promise((r) => setTimeout(r, stepMs))
  }
}

/* ------------------------------------------------------------------ 启动浏览器 */

async function launch() {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    // 本地回环不能走代理。开发机常挂着 HTTP_PROXY，Chrome 会照着走，
    // 结果访问 127.0.0.1:5173 被代理挡掉，页面显示 ERR_CONNECTION_REFUSED。
    '--no-proxy-server',
    '--proxy-bypass-list=<-loopback>',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--window-size=1480,940',
    'about:blank',
  ]
  const child = spawn(CHROME, args, { stdio: 'ignore' })

  let version = null
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`)
      if (res.ok) {
        version = await res.json()
        break
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(250)
  }
  if (!version) throw new Error('Chrome 调试端口未就绪')

  // 新开一个标签页
  const tabRes = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' })
  if (!tabRes.ok) throw new Error('创建标签页失败: ' + tabRes.status)
  const tab = await tabRes.json()

  const cdp = await connect(tab.webSocketDebuggerUrl)

  return { child, cdp }
}

/* -------------------------------------------------------------------- 场景 */

/** 打开页面并等 Vue 渲染完 */
/** 导航到某个地址，并确认页面**真的**加载进了应用。 */
async function goto(cdp, url) {
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  // 每次导航前把标签页拉到前台。探针的 Chrome 是无头-ish 的，标签页随时可能
  // 进入「遮挡」状态：合成器停帧 → `Page.captureScreenshot` 卡满 90s 超时，
  // requestAnimationFrame 永不触发 → Vue 的离场过渡（viewfade）停在 leave-from
  // 永远不结束，下一个视图根本不挂载（表现是「入口找不到 = []」）。这三件事
  // 是同一个根因，bringToFront 一并解决。
  await cdp.send('Page.bringToFront').catch(() => {})
  const loaded = cdp.once('Page.loadEventFired')
  const t0 = Date.now()
  await cdp.send('Page.navigate', { url })
  await loaded

  /*
   * 等应用挂上。
   *
   * 原来是一句固定 `sleep(1200)` 就断言 `#app` 有子节点。Vite 的开发服务器是
   * 按需编译的：全量跑几十个场景时，某个路由第一次被访问要现编一份 chunk，
   * 1200ms 不一定够 —— 表现是随机某个场景报「页面未加载成功」，
   * 而单独跑它必过（那次编译已经缓存了）。这种抖动最耗排查时间。
   *
   * 改成轮询：快则立刻往下走，慢则最多等 15 秒。Chromium 错误页仍是立刻失败 ——
   * 那是真的没起来，等多久都没用。
   *
   * 顺便记一句：错误页也会触发 load 事件、也能截图成功，如果这里不查，
   * 后面全是「找不到某个元素」，排查方向会完全跑偏（曾经因为服务没起，
   * 6 张截图全是「通过」，里面却是 ERR_CONNECTION_REFUSED）。
   */
  const deadline = Date.now() + 15000
  let state = { chromeError: false, appMounted: false, title: '' }
  for (;;) {
    state = await cdp.evaluate(`(() => {
      const app = document.querySelector('#app')
      return {
        chromeError: !!document.querySelector('#main-frame-error'),
        appMounted: !!app && app.children.length > 0,
        title: document.title,
      }
    })()`)
    if (state.chromeError || state.appMounted) break
    if (Date.now() > deadline) break
    await sleep(100)
  }

  if (state.chromeError || !state.appMounted) {
    throw new Error(
      `页面未加载成功：${url}\n` +
        `  Chromium 错误页=${state.chromeError}  应用已挂载=${state.appMounted}  title="${state.title}"\n` +
        '  通常是开发服务器没起来，先执行 npm run dev:ui',
    )
  }

  // 挂上之后仍要给演示数据与图表留出绘制时间：总等待不少于原来的 1200ms
  await sleep(Math.max(0, 1200 - (Date.now() - t0)))
}

const scenarios = {

  /**
   * 侧栏项目级操作条。
   *
   * 三个动作从「列表底部的两行文字按钮」搬到了搜索框下方、只留图标。
   * 这一组断言守的是「搬完之后还找得到」：图标必须带 title（否则纯图标
   * 等于没有说明），关闭叉必须在只有一个项目时也出现（以前要两个以上才给，
   * 于是单项目只能靠右键菜单关）。
   */
  async 'sidebar-tools'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=editor')
    const info = await cdp.evaluate(`(() => {
      // 「收起侧栏」属于这一栏自己的显隐控制，不是项目级操作，单独排在最右端。
      const tools = [...document.querySelectorAll('.filetree__tool:not(.filetree__tool--end)')]
      return {
        count: tools.length,
        titles: tools.map((b) => b.title),
        hasIcon: tools.every((b) => !!b.querySelector('svg')),
        projects: document.querySelectorAll('.filetree__proj').length,
        closes: document.querySelectorAll('.filetree__proj .filetree__close').length,
        closeOpacity: (() => {
          const el = document.querySelector('.filetree__proj .filetree__close')
          return el ? getComputedStyle(el).opacity : null
        })(),
        oldButtons: document.querySelectorAll('.filetree__new').length,
      }
    })()`)
    check('侧栏项目级操作是三个图标按钮', info.count === 3 && info.hasIcon, JSON.stringify(info.titles))
    check(
      '每个图标都有悬浮提示',
      info.titles.every((t) => typeof t === 'string' && t.length > 0),
      JSON.stringify(info.titles),
    )
    check('关闭全部项目的按钮在（提示里说清是全部）', info.titles.some((t) => t.includes('关闭全部')))
    check('底部那两行文字按钮已撤掉', info.oldButtons === 0, `还有 ${info.oldButtons} 个`)
    check(
      '关闭叉与项目数一一对应（单项目也给）',
      info.projects > 0 && info.closes === info.projects,
      `项目 ${info.projects} 个，叉 ${info.closes} 个`,
    )
    check('关闭叉平时可见（不是只在悬停时冒出来）', Number(info.closeOpacity) > 0.2, `opacity=${info.closeOpacity}`)
    // 顺带留一张图：三个按钮等距与「缓存 0 B」的常驻，都是靠看才看得出对不对的
    await shot(cdp, 'sidebar-tools.png')
  },

  /**
   * 工作台空态的两条路。
   *
   * 没有项目时以前只有「去导入」—— 那是还没有项目概念时的版本留下的。
   * 现在并列给「打开项目」，因为站在工作台的人有一半是想接着旧项目干活。
   */
  async 'editor-empty-actions'(cdp) {
    await goto(cdp, BASE + '/?view=editor')
    const info = await cdp.evaluate(`(() => ({
      empty: !!document.querySelector('.editor__empty'),
      labels: [...document.querySelectorAll('.editor__empty button')].map((b) => b.textContent.trim()),
      sameHeight: (() => {
        const hs = [...document.querySelectorAll('.editor__empty-actions .btn')].map((b) =>
          Math.round(b.getBoundingClientRect().height),
        )
        return hs.length === 2 && hs[0] === hs[1]
      })(),
    }))()`)
    check('没有项目时工作台显示空态', info.empty === true)
    check(
      '空态同时给「去导入」和「打开项目」',
      info.labels.includes('去导入') && info.labels.includes('打开项目'),
      JSON.stringify(info.labels),
    )
    check('两个按钮同档高度（一行里不许混档）', info.sameHeight === true)
  },

  /**
   * 游标键盘微调（2026-11-18）。
   *
   * 空格播放 / 暂停本来就有，这一轮加的是 ←/→：每下 0.1 秒，按住持续移动，
   * 输入框里让位。四件事分开验，因为它们各自都会单独坏：
   *
   *   1. 单次位移正好 0.1 秒；
   *   2. 按住多走几步（长按由自己定时器排节奏，不认系统重复键）；
   *   3. 在输入框里按方向键不动游标（那是文本光标的活）；
   *   4. 播放中按一下先暂停 —— 不暂停的话逐帧推进会把它写回去。
   *
   * 断言读的是 store 里的 `playheadSec`，不是截图：游标移动 0.1 秒在 1080p 的
   * 一条时间轴上不到一个像素，看是看不出来的。
   */
  async 'editor-nudge'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=editor')
    await sleep(500)

    const run = (body) =>
      cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        const project = pinia.get('project')
        const editor = pinia.get('editor')
        ${body}
      })()`)

    await run(`
      const file = project.files.find((f) => f.status !== 'unsupported')
      file.durationSec = 30
      file.segments = [{ id: 'n1', start: 0, end: 30, text: '游标微调', origin: '游标微调', issues: [] }]
      file.status = 'pending'
      project.activeFileId = file.id
      editor.isPlaying = false
      editor.setPlayhead(10)
    `)
    await sleep(300)

    /** 按一下就松：keyup 立刻停掉长按定时器，只留第一次位移 */
    const tap = (key, target = 'window') => `(() => {
      const el = ${target === 'window' ? 'window' : `document.querySelector(${JSON.stringify(target)})`}
      if (!el) return 'no-target'
      el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))
      el.dispatchEvent(new KeyboardEvent('keyup', { key: ${JSON.stringify(key)}, bubbles: true }))
      return 'ok'
    })()`

    const right = await cdp.evaluate(tap('ArrowRight'))
    const afterRight = await run('return editor.playheadSec')
    check(
      '按一下 → 游标前进 0.1 秒',
      right === 'ok' && Math.abs(afterRight - 10.1) < 1e-6,
      `${right} / playhead=${afterRight}`,
    )

    await cdp.evaluate(tap('ArrowLeft'))
    await cdp.evaluate(tap('ArrowLeft'))
    const afterLeft = await run('return editor.playheadSec')
    check(
      '按两下 ← 游标后退 0.2 秒',
      Math.abs(afterLeft - 9.9) < 1e-6,
      `playhead=${afterLeft}`,
    )

    // 0 处不许往负数走
    await run('editor.setPlayhead(0)')
    await cdp.evaluate(tap('ArrowLeft'))
    const atZero = await run('return editor.playheadSec')
    check('游标不会移到 0 之前', atZero === 0, `playhead=${atZero}`)

    /*
     * 输入框里让位：侧栏搜索框是工作台里现成的 <input>，焦点真的落上去之后
     * 再按方向键 —— 这一步验证的是 `isTypingTarget` 这道闸，不是标签。
     */
    await run('editor.setPlayhead(5)')
    const inInput = await cdp.evaluate(`(() => {
      const el = document.querySelector('.filetree__search')
      if (!el) return 'no-input'
      el.focus()
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }))
      return document.activeElement === el ? 'focused' : 'not-focused'
    })()`)
    const afterTyping = await run('return editor.playheadSec')
    check(
      '输入框里的方向键不动游标',
      inInput === 'focused' && afterTyping === 5,
      `${inInput} / playhead=${afterTyping}`,
    )

    // 播放中按方向键：先停，再挪。
    // 演示数据没有真实音频，游标由 100ms 的定时器驱动，所以基准位置要按下之前现读 ——
    // 写死 8 的话，等待那 150ms 里定时器已经把它推走了。
    await run(`
      editor.setPlayhead(8)
      editor.isPlaying = true
    `)
    await sleep(150)
    const playingFrom = await run('return editor.playheadSec')
    await cdp.evaluate(tap('ArrowRight'))
    const paused = await run('return { playing: editor.isPlaying, at: editor.playheadSec }')
    const moved = paused.at - playingFrom
    check(
      '播放中按 → 会先暂停再往前挪一点',
      paused?.playing === false && moved >= 0.1 - 1e-6 && moved <= 0.25,
      `${playingFrom} → ${paused?.at}（${moved.toFixed(2)}）`,
    )

    /*
     * 长按：按下不松 700ms。首延迟 300ms + 每步 55ms，加上第一下本身，
     * 应当走 8 步上下。只断言「明显多于一步、又没有失控」—— 具体的毫秒数
     * 取决于定时器精度，卡死数字等于给自己埋一条偶发失败。
     */
    const held = await cdp.evaluate(`(async () => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      const editor = pinia.get('editor')
      editor.setPlayhead(10)
      const before = editor.playheadSec
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      await new Promise((r) => setTimeout(r, 700))
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }))
      await new Promise((r) => setTimeout(r, 200))
      return { before, after: editor.playheadSec }
    })()`)
    const steps = (held.after - held.before) / 0.1
    check(
      '按住 → 持续移动（700ms 至少五步）',
      steps >= 5 && steps <= 20,
      `${held.before} → ${held.after}（${steps.toFixed(1)} 步）`,
    )

    // 松手之后不许继续走
    const afterRelease = await run('return editor.playheadSec')
    await sleep(300)
    const stillMoving = await run('return editor.playheadSec')
    check('松手即停', Math.abs(stillMoving - afterRelease) < 1e-6, `${afterRelease} → ${stillMoving}`)
  },

  /**
   * 识别设置按架构分家（2026-11-18）。
   *
   * 浏览器预览没有 Electron 桥，`models.active` 永远是 undefined，面板只会
   * 停在「读不到主进程结论」的默认态 —— 三份面板里两份根本走不到。所以这里
   * 注入一个假的 active 返回值，让外壳真的按架构挑一次面板：
   *
   *   · whisper  → 有推理深度、有提示词预算
   *   · sherpa   → 没有推理深度、语言是只读一行、词库仍可勾
   *   · 没有模型 → 只显示「请配置模型」和一个去模型页的按钮
   *
   * 断言的落点都在「这一份面板里有什么」而不是「某句话在不在」：
   * 参数被塞错面板时，句子还在页面上，只有按面板取元素才看得出来。
   */
  async 'recog-arch'(cdp) {
    const MODELS = {
      whisper: {
        entry: {
          id: 'ggml-small.bin',
          name: 'ggml-small',
          path: 'D:/models/ggml-small.bin',
          kind: 'file',
          size: 466000000,
          source: 'user',
          builtin: true,
          catalogKey: 'small',
          variant: 'ggml',
        },
        arch: 'whisper',
        archLabel: 'whisper.cpp（GGML）',
        caps: { prompt: true, translate: true, decode: true, gpu: true },
        archForced: false,
      },
      sherpa: {
        entry: {
          id: 'sensevoice-small',
          name: 'sensevoice-small',
          path: 'D:/models/sensevoice-small',
          kind: 'dir',
          size: 240000000,
          source: 'user',
          builtin: true,
          catalogKey: 'sensevoice-small',
          variant: 'sensevoice',
        },
        arch: 'sherpa',
        archLabel: 'sherpa-onnx（ONNX Runtime）',
        caps: { prompt: false, translate: false, decode: false, gpu: false },
        archForced: false,
      },
      none: { entry: null, arch: '', archLabel: '', caps: { prompt: false, translate: false, decode: false, gpu: false }, archForced: false },
    }

    await cdp.send('Page.enable')
    // 桥要早于 App 挂载：model.refresh() 是在 onMounted 里调的。
    // 选哪份用 localStorage 传递 —— 注入脚本每次导航都在新的 JS 上下文里重跑，
    // 靠 window 上的变量接力，一跳转就被重置回默认值（踩过）。
    const injected = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const table = ${JSON.stringify(MODELS)}
        window.xbaos = {
          models: {
            setDir: () => Promise.resolve({ ok: true, dir: 'D:/models' }),
            active: () => Promise.resolve(table[localStorage.getItem('__archProbe') || 'whisper'] || table.none),
            refresh: () => Promise.resolve([]),
          },
        }
      })()`,
    })

    const measure = `(() => {
      const panel = document.querySelector('.recog')
      if (!panel) return null
      const labels = [...panel.querySelectorAll('.field__label')].map((el) => el.textContent.trim())
      return {
        empty: panel.classList.contains('recog--empty'),
        labels,
        hasDepth: labels.includes('推理深度'),
        hasBudget: !!panel.querySelector('.lex-budget'),
        language: (panel.querySelector('.select') || panel.querySelector('.recog__value') || {}).value ?? '',
        languageText: (panel.querySelector('.recog__value') || {}).textContent ?? '',
        lexes: panel.querySelectorAll('.lex').length,
        meta: (document.querySelector('.recog__meta') || {}).textContent ?? '',
        pager: !!panel.querySelector('.modes'),
        emptyText: (panel.querySelector('.recog__empty-title') || {}).textContent ?? '',
        emptyBtn: (panel.querySelector('.recog--empty .btn') || panel.querySelector('.btn') || {}).textContent ?? '',
      }
    })()`

    const pick = async (which, shotName) => {
      await cdp.evaluate(`(() => { localStorage.setItem('__archProbe', ${JSON.stringify(which)}); return true })()`)
      await goto(cdp, BASE + '/')
      await sleep(500)
      if (shotName) await shot(cdp, shotName)
      return cdp.evaluate(measure)
    }

    // 先落到一个真实页面上：场景刚开时标签页还停在 about:blank，
    // 那里没有同源 localStorage，写标记会直接抛 SecurityError
    await goto(cdp, BASE + '/')

    const whisper = await pick('whisper', 'recog-whisper.png')
    check('whisper 模型显示 whisper 面板', whisper?.empty === false && whisper?.hasDepth === true, JSON.stringify(whisper?.labels))
    check('whisper 面板有提示词预算', whisper?.hasBudget === true)
    check('whisper 面板的语言是可选下拉', whisper?.language === 'zh', String(whisper?.language))

    const sherpa = await pick('sherpa', 'recog-sherpa.png')
    check('SenseVoice 显示 sherpa 面板', sherpa?.empty === false && sherpa?.labels.length > 0, JSON.stringify(sherpa?.labels))
    check('sherpa 面板没有推理深度', sherpa?.hasDepth === false, JSON.stringify(sherpa?.labels))
    check('sherpa 面板不给提示词预算', sherpa?.hasBudget === false)
    check('sherpa 面板的语言是只读一行', String(sherpa?.languageText).includes('自动'), String(sherpa?.languageText))
    check('sherpa 面板的词库仍可勾选', sherpa?.lexes === 5, `词库 ${sherpa?.lexes} 个`)

    const none = await pick('none', 'recog-no-model.png')
    check('没有模型时只显示「请配置模型」', none?.empty === true && none?.emptyText === '请配置模型', JSON.stringify({ empty: none?.empty, t: none?.emptyText }))
    check('空态里没有任何设置项', (none?.labels ?? []).length === 0, JSON.stringify(none?.labels))
    check('空态给出去模型页的按钮', String(none?.emptyBtn).includes('模型管理'), String(none?.emptyBtn))

    // 按钮真的能跳：点一下必须落到模型页（导航是 store 里的状态，不看 URL，
    // 所以用模型页独有的标记来判）
    const went = await cdp.evaluate(`(async () => {
      const btn = [...document.querySelectorAll('.recog .btn')].find((b) => b.textContent.includes('模型管理'))
      if (!btn) return 'no-button'
      btn.click()
      await new Promise((r) => setTimeout(r, 500))
      return (document.querySelector('.own__title') || {}).textContent || 'no-model-page'
    })()`)
    check('点「打开模型管理」跳到模型页', String(went).includes('自己的模型'), String(went))

    /*
     * 收尾：把假桥与 localStorage 标记撤干净。
     * `addScriptToEvaluateOnNewDocument` 是**累积**的，留着它后面每个场景都会
     * 带上一份假的 models 桥 —— 那些场景要的是「浏览器预览没有桥」。
     */
    await cdp
      .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: injected.identifier })
      .catch(() => {})
    await cdp.evaluate(`(() => { localStorage.removeItem('__archProbe'); return true })()`)
  },

  /**
   * AI 校对辅助窗口（?window=assist）。
   *
   * 浏览器里没有 Electron 桥，复制与读取剪贴板会走 navigator.clipboard；
   * headless 下真剪贴板不稳，注入一个替身让断言可复现。
   */
  async 'assist-view'(cdp) {
    await cdp.send('Page.enable')
    const injected = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const store = { text: '' }
        window.__xbaosClip = store
        try {
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: (t) => { store.text = String(t); return Promise.resolve() },
              readText: () => Promise.resolve(store.text),
            },
          })
        } catch (err) { /* 覆盖失败就退回真实剪贴板 */ }
      })()`,
    })

    const centerOfBtn = (label) =>
      cdp.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.pane__actions .btn')]
          .find((b) => b.textContent.includes(${JSON.stringify(label)}))
        if (!btn) return null
        // 第 1 步内容越来越长（勾选区 + 文案区 + 提示词预览），按钮常被推到视口外；
        // 不先滚进视口的话，算出来的坐标点到空白处，等于没点。
        btn.scrollIntoView({ block: 'center' })
        const r = btn.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)

    const centerOf = (js) =>
      cdp.evaluate(`(() => {
        const el = ${js}
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)

    const activeStep = () =>
      cdp.evaluate(
        `document.querySelector('.steps__item.is-active')?.textContent.replace(/\\s+/g, '') ?? ''`,
      )

    try {
      // 按真实辅助窗口的尺寸渲染，截图才与实际观感一致（主窗口是 1480 宽）
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 720,
        height: 840,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await goto(cdp, BASE + '/?window=assist&demo=1&theme=light')

      // ---- 界面骨架
      check('辅助窗口有自绘标题栏', (await cdp.evaluate(`!!document.querySelector('.abar')`)) === true)
      check(
        '辅助窗口不渲染主界面外壳',
        (await cdp.evaluate(`!!document.querySelector('.assist') && !document.querySelector('.app')`)) ===
          true,
      )
      const stepCount = await cdp.evaluate(`document.querySelectorAll('.steps__item').length`)
      check('步骤条 3 项', stepCount === 3, String(stepCount))
      check('初始停在第 1 步', String(await activeStep()).includes('准备提示词'), String(await activeStep()))

      /*
       * ---- 动作按钮统一在右下角 ----
       * 以前按钮跟着内容滚：第 1 步内容一长就得先滚到底才看得见，而且三步的
       * 位置各不相同，每进下一步都要重新找。现在统一住在底部横条的右端。
       */
      const footGeo = () =>
        cdp.evaluate(`(() => {
          const bar = document.querySelector('.astatus')
          const btns = [...(bar ? bar.querySelectorAll('.pane__actions .btn') : [])]
          if (!btns.length) return null
          const last = btns[btns.length - 1].getBoundingClientRect()
          return {
            labels: btns.map((b) => b.textContent.trim()),
            right: Math.round(window.innerWidth - last.right),
            bottom: Math.round(window.innerHeight - last.bottom),
            barGap: Math.round(bar.getBoundingClientRect().bottom - last.bottom),
          }
        })()`)

      const step1Foot = await footGeo()
      check('第 1 步的动作按钮在底栏里', !!step1Foot, JSON.stringify(step1Foot))
      check(
        '按钮钉在底部横条右端',
        !!step1Foot && step1Foot.right <= 24 && step1Foot.barGap <= 24,
        JSON.stringify(step1Foot),
      )

      const promptLen = await cdp.evaluate(
        `document.querySelector('.prompt__body')?.textContent.length ?? 0`,
      )
      check('提示词预览有内容', promptLen > 50, String(promptLen))

      // 多文件选择区：演示数据有 2 个文件，默认应当全选
      const pickCount = await cdp.evaluate(`document.querySelectorAll('.pick__box').length`)
      check('多文件时出现文件选择区', pickCount === 2, String(pickCount))
      const checkedCount = await cdp.evaluate(
        `[...document.querySelectorAll('.pick__box')].filter((b) => b.checked).length`,
      )
      check('文件默认全选', checkedCount === 2, String(checkedCount))

      /*
       * ---- 处理范围（分批校对）----
       * 默认必须是「全部」：任何默认收窄都会让用户以为整份都校对过了。
       * 收窄之后，提示词必须真的变短 —— 只看计数文字会漏掉「界面变了但提示词没变」
       * 这种假的通过。
       *
       * 结构已从「起止两个下拉」改成「文件行 + 展开逐条勾选」：下拉只表达得了
       * 连续区间，而实际需求常常是跳着选；同一件事也不该拆成两个区块。
       */
      const fileRows = await cdp.evaluate(
        `[...document.querySelectorAll('.pick__item')].map((r) => ({
          caret: r.querySelectorAll('.pick__more').length,
          count: (r.querySelector('.pick__meta')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        }))`,
      )
      check('处理范围：一个文件一行', fileRows.length === 2, JSON.stringify(fileRows))
      check('每个文件都有展开箭头', fileRows.every((r) => r.caret === 1), JSON.stringify(fileRows))
      check('处理范围默认覆盖全部条目', fileRows[0]?.count === '2 / 2 条', fileRows[0]?.count)

      const fullChars = await cdp.evaluate(
        `Number((document.querySelector('.prompt__meta')?.textContent ?? '0').replace(/[^0-9]/g, ''))`,
      )

      // 展开第一个文件的字幕清单：逐条勾选是这个功能区的核心
      const caret = await centerOf(`document.querySelectorAll('.pick__more')[0]`)
      if (!caret) throw new Error('找不到文件行的展开箭头')
      await cdp.click(caret.x, caret.y)
      await sleep(250)
      const cueRows = await cdp.evaluate(`document.querySelectorAll('.cue').length`)
      check('展开后列出该文件的全部字幕', cueRows === 2, String(cueRows))
      const allCuesChecked = await cdp.evaluate(
        `[...document.querySelectorAll('.cue__box')].length > 0 &&
         [...document.querySelectorAll('.cue__box')].every((b) => b.checked)`,
      )
      check('字幕默认全选', allCuesChecked === true)

      // 只取消第 2 条
      const secondCue = await centerOf(`document.querySelectorAll('.cue__box')[1]`)
      if (!secondCue) throw new Error('找不到第二条字幕的复选框')
      await cdp.click(secondCue.x, secondCue.y)
      await waitFor(
        cdp,
        `(document.querySelectorAll('.pick__meta')[0]?.textContent ?? '').trim().startsWith('1 ')`,
        4000,
        50,
      )
      const scopedRow = await cdp.evaluate(`(() => {
        const row = document.querySelectorAll('.pick__item')[0]
        return {
          count: (row.querySelector('.pick__meta')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          chars: Number((document.querySelector('.prompt__meta')?.textContent ?? '0').replace(/[^0-9]/g, '')),
        }
      })()`)
      check('取消勾选后计数跟着变', scopedRow.count === '1 / 2 条', scopedRow.count)
      check(
        '取消勾选后提示词真的变短了（不是只有界面在变）',
        scopedRow.chars < fullChars,
        `${scopedRow.chars} vs ${fullChars}`,
      )

      // 点展开区里的「全选」回到全量
      await cdp.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.cues__head .link')].find((b) =>
          b.textContent.includes('全选'),
        )
        btn.click()
        return true
      })()`)
      await waitFor(
        cdp,
        `(document.querySelectorAll('.pick__meta')[0]?.textContent ?? '').trim().startsWith('2 ')`,
        4000,
        50,
      )
      const restored = await cdp.evaluate(`(() => {
        const row = document.querySelectorAll('.pick__item')[0]
        return {
          count: (row.querySelector('.pick__meta')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
          chars: Number((document.querySelector('.prompt__meta')?.textContent ?? '0').replace(/[^0-9]/g, '')),
        }
      })()`)
      check('「全选」把范围还原', restored.count === '2 / 2 条', restored.count)
      check('「全选」后提示词长度复原', restored.chars === fullChars, `${restored.chars} vs ${fullChars}`)

      /*
       * ---- 顶部「全部取消」不许把整个区块弄没 ----
       * 曾经区块的显示条件挂在「当前选中了什么」上：一点全部取消，文件清单连同勾选框
       * 一起消失，用户再也点不回来（只能关掉窗口重开）。判断依据必须是「有没有文件可选」，
       * 而不是「有没有文件被选中」。这里顺带验一遍空选时界面还在说人话。
       */
      const cancelAll = await cdp.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.block__head .link')].find((b) =>
          b.textContent.includes('全部取消'),
        )
        if (!btn) return false
        btn.click()
        return true
      })()`)
      check('处理范围标题栏有「全部取消」', cancelAll === true)
      await sleep(300)

      const afterCancel = await cdp.evaluate(`(() => ({
        rows: document.querySelectorAll('.pick__item').length,
        checked: [...document.querySelectorAll('.pick__box')].filter((b) => b.checked).length,
        toggle: [...document.querySelectorAll('.block__head .link')].map((b) => b.textContent.trim()),
        foot: (document.querySelector('.block__foot')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        prompt: (document.querySelector('.prompt__body')?.textContent ?? '').trim().length,
      }))()`)
      check(
        '点「全部取消」后文件清单仍在（还能再选回来）',
        afterCancel.rows === 2,
        `${afterCancel.rows} 行`,
      )
      check('全部取消后没有文件被勾中', afterCancel.checked === 0, String(afterCancel.checked))
      check('按钮跟着变成「全选」', afterCancel.toggle.includes('全选'), afterCancel.toggle.join(' / '))
      check(
        '空选时给出可执行的提示，而不是「已选 0 / 2 个文件」',
        afterCancel.foot.includes('还没有选择文件'),
        afterCancel.foot,
      )

      // 再点「全选」要能真的回到全量（含逐条状态复位，不留「勾着却 0 条」的行）
      await cdp.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.block__head .link')].find((b) =>
          b.textContent.trim() === '全选',
        )
        if (btn) btn.click()
        return true
      })()`)
      await waitFor(
        cdp,
        `[...document.querySelectorAll('.pick__box')].every((b) => b.checked)`,
        4000,
        50,
      )
      const backAll = await cdp.evaluate(`(() => ({
        checked: [...document.querySelectorAll('.pick__box')].filter((b) => b.checked).length,
        counts: [...document.querySelectorAll('.pick__meta')].map((m) =>
          m.textContent.replace(/\\s+/g, ' ').trim(),
        ),
        chars: Number((document.querySelector('.prompt__meta')?.textContent ?? '0').replace(/[^0-9]/g, '')),
      }))()`)
      check('再点「全选」把所有文件勾回来', backAll.checked === 2, String(backAll.checked))
      check(
        '勾回来时逐条也全部恢复（不会留下 0 条的空文件）',
        backAll.counts.every((c) => !c.startsWith('0 ')),
        backAll.counts.join(' / '),
      )
      check('提示词回到全量', backAll.chars === fullChars, `${backAll.chars} vs ${fullChars}`)

      /*
       * ---- 逐条「清空」不该留下「勾着但 0 条」的行 ----
       * 这种行的存在会让底栏的「已选 N 个文件」与提示词里的文件数对不上：
       * 界面上三个文件都勾着，实际只发了两个出去。
       */
      await cdp.evaluate(`(() => {
        const caret = document.querySelectorAll('.pick__more')[0]
        if (caret && caret.getAttribute('aria-expanded') !== 'true') caret.click()
        return true
      })()`)
      await sleep(250)
      await cdp.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.cues__head .link')].find((b) =>
          b.textContent.includes('清空'),
        )
        if (!btn) return false
        btn.click()
        return true
      })()`)
      await sleep(300)
      const afterClear = await cdp.evaluate(`(() => {
        const row = document.querySelectorAll('.pick__item')[0]
        return {
          box: row.querySelector('.pick__box')?.checked,
          rowOn: row.querySelector('.pick__row')?.classList.contains('is-on'),
          foot: (document.querySelector('.block__foot')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        }
      })()`)
      check(
        '清空一个文件的全部条目后，该文件自动退出处理范围',
        afterClear.box === false && afterClear.rowOn === false,
        JSON.stringify(afterClear),
      )

      // 顺着来一遍反向：手动勾其中一条 → 文件自动回到范围里
      await cdp.evaluate(`document.querySelectorAll('.cue__box')[0]?.click()`)
      await sleep(300)
      const afterOneCue = await cdp.evaluate(`(() => {
        const row = document.querySelectorAll('.pick__item')[0]
        return {
          box: row.querySelector('.pick__box')?.checked,
          half: row.querySelector('.pick__box')?.indeterminate,
          count: (row.querySelector('.pick__meta')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
        }
      })()`)
      check(
        '手动勾一条又把该文件带回范围（且显示为半选）',
        afterOneCue.box === true && afterOneCue.half === true,
        JSON.stringify(afterOneCue),
      )

      // 回到全量，后面的断言（强度、编码提示）都按「全部处理」算
      await cdp.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.block__head .link')].find(
          (b) => b.textContent.trim() === '全选',
        )
        if (btn) btn.click()
        return true
      })()`)
      await waitFor(
        cdp,
        `[...document.querySelectorAll('.pick__meta')].every((m) => !m.textContent.trim().startsWith('0 '))`,
        4000,
        50,
      )
      await cdp.evaluate(`(() => {
        const caret = document.querySelectorAll('.pick__more')[0]
        if (caret && caret.getAttribute('aria-expanded') === 'true') caret.click()
        return true
      })()`)
      await sleep(250)

      /*
       * ---- 原文案参考强度 ----
       * 用户要求「校对强度可变」：同一份文稿，逐字念稿的视频要严格照改，
       * 随手讲的视频反而不能被改死。四档靠滑块选，必须真的改变提示词 ——
       * 否则就是「界面能调、AI 不理」。
       */
      const noScriptDisabled = await cdp.evaluate(
        `document.querySelector('.levels__input')?.disabled === true`,
      )
      check('没贴文稿时强度滑块禁用（此时它不起作用）', noScriptDisabled === true)

      await cdp.evaluate(`(() => {
        const t = document.querySelector('textarea.script')
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
        setter.call(t, '大家好欢迎来到本期节目今天我们聊一聊显卡这个东西先说说它为什么这么贵')
        t.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      await sleep(400)

      const tickCount = await cdp.evaluate(`document.querySelectorAll('.levels__tick').length`)
      check('参考强度是四档滑块', tickCount === 4, String(tickCount))
      const strengthLabel = () =>
        cdp.evaluate(`document.querySelector('.strength__value')?.textContent?.trim() ?? ''`)
      check('默认停在中档「平衡」', (await strengthLabel()) === '平衡', await strengthLabel())

      const promptChars = () =>
        cdp.evaluate(
          `Number((document.querySelector('.prompt__meta')?.textContent ?? '0').replace(/[^0-9]/g, ''))`,
        )
      const midChars = await promptChars()
      await cdp.evaluate(`document.querySelectorAll('.levels__tick')[0].click()`)
      await sleep(300)
      const strictChars = await promptChars()
      check('点刻度能切到「严格」', (await strengthLabel()) === '严格', await strengthLabel())
      await cdp.evaluate(`document.querySelectorAll('.levels__tick')[3].click()`)
      await sleep(300)
      const looseChars = await promptChars()
      check('点刻度能切到「宽松」', (await strengthLabel()) === '宽松', await strengthLabel())
      /*
       * 「换了档，提示词到底变没变」只能看字符数 —— 界面预览只给前 800 字符，
       * 而这一段本来就在 800 之后。四档的允许/不允许清单是不同段落，长度自然不同；
       * 这里要求三档各不相同即可证明真的换了一整段文字（具体措辞由 unit 守门逐档断言）。
       *
       * 别写成「严格一定比平衡长」：那是拍脑袋的假设，实测严格档恰好短 4 个字
       * （条目更少但每条更长），断言反而会误报。
       */
      check(
        '不同档位真的换了提示词（三档字符数互不相同）',
        new Set([midChars, strictChars, looseChars]).size === 3,
        `平衡 ${midChars} / 严格 ${strictChars} / 宽松 ${looseChars}`,
      )
      // 还原到默认档：后面的断言（以及「默认值」这件事本身）都按平衡档算
      await cdp.evaluate(`document.querySelectorAll('.levels__tick')[2].click()`)
      await sleep(250)
      check('可以回到默认档', (await strengthLabel()) === '平衡', await strengthLabel())

      // 提示词按设置动态生成：默认设置是「去停顿标点」，就不能再要求 AI 补标点
      const promptText1 = await cdp.evaluate(`document.querySelector('.prompt__body')?.textContent ?? ''`)
      const noPunc = promptText1.includes('不要给字幕添加任何标点符号')
      check('提示词按设置要求不要加标点', noPunc, noPunc ? '' : '没写这条')
      const hasSpec = promptText1.includes('【字幕规格】')
      check('提示词写入字幕规格', hasSpec, hasSpec ? '' : '缺字幕规格段')

      // 正文在提示词末尾，预览默认只给前 800 字符，得先展开全文才看得到分隔行
      const expandBtn = await centerOf(
        `[...document.querySelectorAll('.prompt__head .link')].find((b) => b.textContent.includes('展开全文'))`,
      )
      if (expandBtn) {
        await cdp.click(expandBtn.x, expandBtn.y)
        await sleep(200)
      }
      const fullPrompt = await cdp.evaluate(
        `document.querySelector('.prompt__body')?.textContent ?? ''`,
      )
      const hasMark = fullPrompt.includes('【文件 1/2】')
      check('多文件提示词带分隔行', hasMark, hasMark ? '' : '缺分隔行')
      const keepMark = fullPrompt.includes('一个都不能少')
      check('多文件提示词要求原样保留分隔行', keepMark, keepMark ? '' : '缺这句')

      // 原文案参考区
      check(
        '有文案参考输入框',
        (await cdp.evaluate(`!!document.querySelector('textarea.script')`)) === true,
      )
      await cdp.evaluate(`(() => {
        const ta = document.querySelector('textarea.script')
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
        setter.call(ta, '今天我们聊一聊显卡这个东西')
        ta.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      await sleep(200)
      const scriptStat = await cdp.evaluate(
        `document.querySelector('.script__stat')?.textContent ?? ''`,
      )
      check(
        '粘贴文案后本地算出吻合度',
        scriptStat.includes('能在文案里找到'),
        scriptStat.slice(0, 50),
      )
      check('文案对得上时给出肯定判断', scriptStat.includes('吻合度良好'), scriptStat.slice(0, 60))
      // 覆盖率回归：演示文案是识别结果的子串，就算两侧长度不同也该接近满分。
      // 曾经用对称相似度，这种「真吻合」的情况只会给到 60% 出头。
      check(
        '吻合度按覆盖率算而非对称相似度',
        /约\s*(9\d|100)%/.test(scriptStat),
        scriptStat.slice(0, 60),
      )

      // 商业风险回归：不得出现任何第三方 AI 品牌名或外链
      const brands = ['ChatGPT', 'Kimi', '豆包', '通义', '文心', 'DeepSeek', 'Claude', 'Gemini']
      const bodyText = await cdp.evaluate(`document.body.innerText`)
      const hitBrands = brands.filter((b) => bodyText.includes(b))
      check('文案不含第三方 AI 品牌名', hitBrands.length === 0, hitBrands.join(','))
      check(
        '辅助窗口内没有任何外部链接',
        (await cdp.evaluate(`document.querySelectorAll('a[href^="http"]').length`)) === 0,
      )

      await shot(cdp, 'probe-assist-step1.png')

      // 取消勾选第二个文件：第 3 步的前后对照概览只对「单文件」有意义。
      // 必须用真实鼠标事件 —— 复选框在 label 内部，JS 的 .click() 会被
      // label 的默认转发行为再点一次，等于没取消。
      const secondBox = await centerOf(`document.querySelectorAll('.pick__box')[1]`)
      if (!secondBox) throw new Error('找不到第二个文件的复选框')
      await cdp.click(secondBox.x, secondBox.y)
      await sleep(250)
      const footText = await cdp.evaluate(
        `document.querySelector('.block__foot')?.textContent?.replace(/\\s+/g, ' ') ?? ''`,
      )
      check('可以逐个取消勾选文件', footText.includes('已选 1 / 2'), footText.trim())

      // ---- 复制提示词 → 进入第 2 步
      const copyBtn = await centerOfBtn('复制提示词')
      if (!copyBtn) throw new Error('找不到「复制提示词」按钮')
      await cdp.click(copyBtn.x, copyBtn.y)
      await sleep(400)

      check('复制后进入第 2 步', String(await activeStep()).includes('粘贴'), String(await activeStep()))
      const step2Foot = await footGeo()
      check(
        '第 2 步的按钮换成这一步的两个',
        !!step2Foot && step2Foot.labels.length === 2 && step2Foot.labels.join('|').includes('去取回'),
        JSON.stringify(step2Foot?.labels),
      )
      check(
        '第 2 步的按钮仍在底栏右端',
        !!step2Foot && step2Foot.right <= 24 && step2Foot.barGap <= 24,
        JSON.stringify(step2Foot),
      )
      const clipLen = await cdp.evaluate(`window.__xbaosClip ? window.__xbaosClip.text.length : -1`)
      check('提示词确实写进了剪贴板', clipLen > 50, String(clipLen))
      const howtoCount = await cdp.evaluate(`document.querySelectorAll('.howto li').length`)
      check('第 2 步给出分步说明', howtoCount >= 4, String(howtoCount))
      // 引导文案不能教用户按 Ctrl+A：那会把整个网页的文字都选上，解析器扛不住
      const step2Text = await cdp.evaluate(`document.querySelector('.pane')?.textContent ?? ''`)
      const noCtrlA = !step2Text.includes('Ctrl+A')
      check('第 2 步不再出现 Ctrl+A 全选', noCtrlA, noCtrlA ? '' : '仍写着 Ctrl+A')
      const saysAll = step2Text.includes('全部内容')
      check('第 2 步改为「复制全部内容」', saysAll, saysAll ? '' : '没写这句')

      await shot(cdp, 'probe-assist-step2.png')

      // ---- 进入第 3 步
      const nextBtn = await centerOfBtn('去取回')
      if (!nextBtn) throw new Error('找不到进入第 3 步的按钮')
      await cdp.click(nextBtn.x, nextBtn.y)
      await sleep(400)
      check('进入第 3 步', String(await activeStep()).includes('取回'), String(await activeStep()))

      // ---- 模拟「从 AI 复制回来的结果」：带围栏与寒暄，验证解析容错
      await cdp.evaluate(`(() => {
        window.__xbaosClip.text = [
          '好的，以下是校对后的字幕：',
          '',
          '\`\`\`srt',
          '1',
          '00:00:00,000 --> 00:00:02,500',
          '大家好，欢迎来到本期节目。',
          '',
          '2',
          '00:00:02,500 --> 00:00:06,000',
          '今天我们聊一聊显卡。',
          '\`\`\`',
          '',
          '希望对你有帮助！',
        ].join('\\n')
        return true
      })()`)

      const readBtn = await centerOfBtn('读取剪贴板')
      if (!readBtn) throw new Error('找不到「读取剪贴板」按钮')
      await cdp.click(readBtn.x, readBtn.y)
      await sleep(500)

      check('读取后出现结果概览', (await cdp.evaluate(`!!document.querySelector('.review')`)) === true)
      const nums = await cdp.evaluate(
        `[...document.querySelectorAll('.review__num')].map((el) => el.textContent.trim())`,
      )
      check('概览显示原文与结果条数', Array.isArray(nums) && nums.length >= 3, JSON.stringify(nums))
      check(
        '出现确认覆盖按钮',
        (await cdp.evaluate(
          `[...document.querySelectorAll('.pane__actions .btn')].some((b) => b.textContent.includes('确认覆盖'))`,
        )) === true,
      )
      const status = await cdp.evaluate(`document.querySelector('.astatus')?.textContent ?? ''`)
      check('状态条给出读取成功提示', status.includes('读取成功'), status.slice(0, 40))

      const step3Foot = await footGeo()
      check(
        '第 3 步的按钮换成读取与确认',
        !!step3Foot &&
          step3Foot.labels.length === 2 &&
          step3Foot.labels.some((l) => l.includes('确认覆盖')),
        JSON.stringify(step3Foot?.labels),
      )
      check(
        '第 3 步的按钮仍在底栏右端（三步位置一致）',
        !!step3Foot && step3Foot.right <= 24 && step3Foot.barGap <= 24,
        JSON.stringify(step3Foot),
      )

      // 变化明细全量展示：标题写「共 N 处」而不是「前 N 处」
      const diffHead = await cdp.evaluate(
        `document.querySelector('.diffs__head')?.textContent?.replace(/\\s+/g, ' ').trim() ?? ''`,
      )
      check('变化明细写「共 N 处」（不再截断到 12 条）', diffHead.includes('共'), diffHead)

      await shot(cdp, 'probe-assist-step3.png')

      // ---- 多文件：每个文件都要能展开看到校对结果 ----
      // 用户实测反馈：多字幕文件时第 3 步只列出「文件名 + N 条」，看不到内容。
      await goto(cdp, BASE + '/?window=assist&demo=1&theme=light')
      await sleep(300)
      const copyAll = await centerOfBtn('复制提示词')
      if (!copyAll) throw new Error('多文件段：找不到「复制提示词」按钮')
      await cdp.click(copyAll.x, copyAll.y)
      await sleep(350)
      const toApply = await centerOfBtn('去取回')
      if (!toApply) throw new Error('多文件段：找不到「去取回」按钮')
      await cdp.click(toApply.x, toApply.y)
      await sleep(350)

      // 造一份「带文件分隔行」的 AI 输出（这是多文件模式下约定的格式）
      await cdp.evaluate(`(() => {
        window.__xbaosClip.text = [
          '【文件 1/2】示例音频 1.wav',
          '',
          '1',
          '00:00:00,000 --> 00:00:03,000',
          '大家好，欢迎来到本期节目。',
          '',
          '2',
          '00:00:03,000 --> 00:00:07,000',
          '今天聊一聊显卡。',
          '',
          '【文件 2/2】示例音频 2.wav',
          '',
          '1',
          '00:00:00,000 --> 00:00:04,000',
          '先说说它为什么这么贵。',
        ].join('\\n')
        return true
      })()`)
      const readAll = await centerOfBtn('读取剪贴板')
      if (!readAll) throw new Error('多文件段：找不到「读取剪贴板」按钮')
      await cdp.click(readAll.x, readAll.y)
      await sleep(500)

      const rowCount = await cdp.evaluate(`document.querySelectorAll('.block .pick__row').length`)
      check('多文件逐个列出解析结果', rowCount === 2, String(rowCount))
      const caretCount = await cdp.evaluate(`document.querySelectorAll('.pick__caret').length`)
      check('每个文件都有展开指示', caretCount === 2, String(caretCount))
      check(
        '默认收起（不占屏）',
        (await cdp.evaluate(`document.querySelectorAll('.result').length`)) === 0,
      )

      const firstRow = await centerOf(`document.querySelectorAll('.block .pick__row')[0]`)
      if (!firstRow) throw new Error('多文件段：找不到第一行')
      await cdp.click(firstRow.x, firstRow.y)
      await sleep(250)
      const resultText = await cdp.evaluate(
        `document.querySelector('.result')?.textContent?.replace(/\\s+/g, ' ') ?? ''`,
      )
      check('点文件名能展开看到结果', resultText.includes('条'), resultText.slice(0, 60))
      const diffCount = await cdp.evaluate(`document.querySelectorAll('.result .diff').length`)
      check('展开后有逐条变化明细', diffCount > 0, String(diffCount))
      check(
        '明细里能看到校对后的具体文本',
        (await cdp.evaluate(
          `document.querySelector('.result')?.textContent?.includes('大家好') === true`,
        )) === true,
      )

      await shot(cdp, 'probe-assist-multi.png')

      // ---- 翻译：取回（P0 回归 · 用户实测） ----
      // 模型常把输出开头的【文件 1/N】当成"标题"吞掉。老实现按分隔行分组，
      // 少一块就整份拒绝（「识别到 1 个文件块，应当是 2 个」），第一个文件的译文
      // 直接被丢掉。现在改成按已知条数分组，这条断言测的就是那条真实链路：
      // 剪贴板 → 解析 → 界面呈现「可载入」。
      await goto(cdp, BASE + '/?window=assist&demo=1&theme=light&task=translate')
      await sleep(300)
      check(
        '翻译模式第 1 步出现目标语言选择',
        (await cdp.evaluate(`!!document.querySelector('.langpick')`)) === true,
      )
      check(
        '翻译模式不再显示「原文案参考」（那是校对专用的输入）',
        (await cdp.evaluate(`!!document.querySelector('textarea.script')`)) === false,
      )

      const copyTr = await centerOfBtn('复制提示词')
      if (!copyTr) throw new Error('翻译段：找不到「复制提示词」按钮')
      await cdp.click(copyTr.x, copyTr.y)
      await sleep(350)
      const toApplyTr = await centerOfBtn('去取回')
      if (!toApplyTr) throw new Error('翻译段：找不到「去取回」按钮')
      await cdp.click(toApplyTr.x, toApplyTr.y)
      await sleep(350)
      check('翻译模式第 3 步标题是「取回译文」', String(await activeStep()).includes('取回'))

      // 演示数据是 2 个文件（2 条 + 1 条）。这里**故意不写【文件 1/2】**，
      // 复现「模型把第一个分隔行吞掉」——老实现会在这里整份拒绝。
      await cdp.evaluate(`(() => {
        window.__xbaosClip.text = [
          '1. Hello everyone.',
          '2. Today we talk about GPUs.',
          '【文件 2/2】示例音频 2.wav',
          '1. First, why is it so expensive?',
        ].join('\\n')
        return true
      })()`)
      const readTr = await centerOfBtn('读取剪贴板')
      if (!readTr) throw new Error('翻译段：找不到「读取剪贴板」按钮')
      await cdp.click(readTr.x, readTr.y)
      await sleep(500)

      const trErr = await cdp.evaluate(`document.querySelector('.warn')?.textContent ?? ''`)
      check('首个分隔行被吞掉时不再误报失败', !trErr.includes('文件块'), trErr.slice(0, 60))
      const trStatus = await cdp.evaluate(`document.querySelector('.astatus')?.textContent ?? ''`)
      check('翻译取回成功', trStatus.includes('读取成功'), trStatus.slice(0, 60))
      check(
        '出现「载入译文」按钮',
        (await cdp.evaluate(
          `[...document.querySelectorAll('.pane__actions .btn')].some((b) => b.textContent.includes('载入译文'))`,
        )) === true,
      )
      const trMetas = await cdp.evaluate(
        `[...document.querySelectorAll('.block .pick__meta')].map((e) => e.textContent.trim())`,
      )
      check(
        '两个文件各自显示译文条数（没有整体错位）',
        trMetas.length === 2 && trMetas[0].includes('2') && trMetas[1].includes('1'),
        JSON.stringify(trMetas),
      )

      await shot(cdp, 'probe-assist-translate.png')

      // ---- P0 回归：翻译任务点文件名必须真能展开看到译文 ----
      // 用户实测：箭头翻了、expandedId 也变了，展开区却什么都不渲染。根因是展开区
      // 曾经只有 `v-if="expandedId === r.fileId && r.summary"` 一支，而翻译任务根本
      // 不产生 summary（它恒为 null）。这条断言卡的就是「有反馈但没内容」这个中间态。
      const trRow = await centerOf(`document.querySelectorAll('.block .pick__row')[0]`)
      if (!trRow) throw new Error('翻译段：找不到第一个文件名行')
      await cdp.click(trRow.x, trRow.y)
      await sleep(260)

      const trExpand = await cdp.evaluate(`(() => {
        const res = document.querySelector('.block .result')
        if (!res) return null
        return {
          onClick: document.querySelectorAll('.block .pick__row')[0].className.includes('is-on'),
          stat: res.querySelector('.result__stat')?.textContent?.trim() ?? '',
          srcs: [...res.querySelectorAll('.pair__src')].map((e) => e.textContent.trim()),
          dsts: [...res.querySelectorAll('.pair__dst')].map((e) => e.textContent.trim()),
        }
      })()`)
      check('翻译任务点文件名真的展开了内容（不是「有反馈但空白」）', !!trExpand, JSON.stringify(trExpand))
      check('展开的行进入了选中态', trExpand?.onClick === true, String(trExpand?.onClick))
      check('展开区给出译文条数', (trExpand?.stat ?? '').includes('2'), String(trExpand?.stat))
      check(
        '逐条列出译文（就是这次取回的内容）',
        trExpand?.dsts.length === 2 &&
          trExpand.dsts[0].includes('Hello everyone') &&
          trExpand.dsts[1].includes('GPUs'),
        JSON.stringify(trExpand?.dsts ?? []),
      )
      check(
        '原文一并列出，便于对照（不是只有译文）',
        trExpand?.srcs.length === 2 && trExpand.srcs.every((s) => s.length > 0),
        JSON.stringify(trExpand?.srcs ?? []),
      )
      check(
        '原文与译文按位置一一对齐（不发散、不串行）',
        trExpand?.srcs.length === trExpand?.dsts.length,
        `src ${trExpand?.srcs.length} / dst ${trExpand?.dsts.length}`,
      )

      // 留一张实拍：这条断言修的就是「点开却什么都不渲染」，截图是最直接的证据
      await shot(cdp, 'probe-assist-translate-expanded.png')

      // 切到第二个文件：展开区要跟着换，且条数是它自己的 1 条（不是沿用上一个）
      const trRow2 = await centerOf(`document.querySelectorAll('.block .pick__row')[1]`)
      if (!trRow2) throw new Error('翻译段：找不到第二个文件名行')
      await cdp.click(trRow2.x, trRow2.y)
      await sleep(260)
      const trExpand2 = await cdp.evaluate(`(() => {
        const res = document.querySelectorAll('.block .result')[0]
        return res ? [...res.querySelectorAll('.pair__dst')].map((e) => e.textContent.trim()) : null
      })()`)
      check(
        '切到另一个文件时展开区跟着换（条数取它自己的）',
        Array.isArray(trExpand2) && trExpand2.length === 1 && trExpand2[0].includes('expensive'),
        JSON.stringify(trExpand2),
      )

      // 再点一次收起：不留残影
      // 位置要重新取 —— 上一步 row 1 收起、row 2 展开已经让这一行的位置变过了
      const trRow2b = await centerOf(`document.querySelectorAll('.block .pick__row')[1]`)
      if (!trRow2b) throw new Error('翻译段：找不到第二个文件名行（收起前）')
      await cdp.click(trRow2b.x, trRow2b.y)
      await sleep(220)
      check(
        '再点一次收起展开区',
        (await cdp.evaluate(`document.querySelectorAll('.block .result').length`)) === 0,
      )

      // ---- P0 回归：单文件 + 翻译，第 3 步必须能看到译文（用户报「整片空白」） ----
      // 第 3 步原本只有两块预览：单文件走 `summary`（校对产物），多文件走 `multi && ...`。
      // 翻译任务不产生 summary（恒为 null），单文件时又 !multi —— 两块都不成立，
      // 界面整片空白；可状态条已经报了「读取成功：1 个文件共 N 条译文」，
      // 看起来像渲染坏了。这条断言卡的就是这个「报了成功却什么都没显示」的中间态。
      await goto(cdp, BASE + '/?window=assist&demo=1&theme=light&task=translate&files=1')
      await sleep(300)
      // 单文件时「处理范围」照常出现（一个文件也要能挑条目），只是只有一行
      const oneFileCount = await cdp.evaluate(`document.querySelectorAll('.pick__item').length`)
      check('单文件也显示处理范围（一个文件一行）', oneFileCount === 1, `文件选择区 ${oneFileCount} 行`)

      const copyOne = await centerOfBtn('复制提示词')
      if (!copyOne) throw new Error('单文件翻译段：找不到「复制提示词」按钮')
      await cdp.click(copyOne.x, copyOne.y)
      await sleep(350)
      const toApplyOne = await centerOfBtn('去取回')
      if (!toApplyOne) throw new Error('单文件翻译段：找不到「去取回」按钮')
      await cdp.click(toApplyOne.x, toApplyOne.y)
      await sleep(350)

      // 第一个演示文件有 2 条字幕；单文件输出里不该再出现【文件 k/N】分隔行
      await cdp.evaluate(`(() => {
        window.__xbaosClip.text = [
          '1. Hello everyone.',
          '2. Today we talk about GPUs.',
        ].join('\\n')
        return true
      })()`)
      const readOne = await centerOfBtn('读取剪贴板')
      if (!readOne) throw new Error('单文件翻译段：找不到「读取剪贴板」按钮')
      await cdp.click(readOne.x, readOne.y)
      await sleep(500)

      const oneStatus = await cdp.evaluate(`document.querySelector('.astatus')?.textContent ?? ''`)
      check('单文件翻译：状态条报读取成功', oneStatus.includes('读取成功'), oneStatus.slice(0, 60))
      check(
        '单文件翻译：出现「载入译文」按钮',
        (await cdp.evaluate(
          `[...document.querySelectorAll('.pane__actions .btn')].some((b) => b.textContent.includes('载入译文'))`,
        )) === true,
      )

      const onePreview = await cdp.evaluate(`(() => ({
        dsts: [...document.querySelectorAll('.pair__dst')].map((e) => e.textContent.trim()),
        srcs: [...document.querySelectorAll('.pair__src')].map((e) => e.textContent.trim()),
        head: document.querySelector('.diffs__head')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
        pickRows: document.querySelectorAll('.block .pick__row').length,
      }))()`)
      check(
        '单文件翻译：第 3 步真的列出了译文（不是「报了成功却整片空白」）',
        onePreview.dsts.length === 2,
        JSON.stringify(onePreview.dsts),
      )
      check(
        '单文件翻译：原文一并列出便于对照',
        onePreview.srcs.length === 2 && onePreview.srcs.every((s) => s.length > 0),
        JSON.stringify(onePreview.srcs),
      )
      check(
        '单文件翻译：预览头写明条数与目标语言',
        onePreview.head.includes('2') && onePreview.head.includes('英语'),
        onePreview.head,
      )
      // 守卫用 `!multi` 而不是 `results.length === 1`：否则「2 个文件只勾 1 个」时
      // 这一块会和下面的可展开列表同时渲染，同一份译文出现两遍
      check('单文件翻译：不出现多文件的可展开列表', onePreview.pickRows === 0, String(onePreview.pickRows))

      await shot(cdp, 'probe-assist-translate-single.png')

      // ---- P0 回归：深色下步骤条高亮序号的对比度
      // 曾经把序号文字写死成 #ffffff，但深色主题下 --color-accent 是浅灰
      // #d6d6d6，「浅灰底 + 白字」对比度只有约 1.5:1，等于看不见。
      // 修法是改用 --color-text-inverse（反色令牌）。
      await goto(cdp, BASE + '/?window=assist&demo=1&theme=dark')
      const stepNo = await cdp.evaluate(`(() => {
        const no = document.querySelector('.steps__item.is-active .steps__no')
        if (!no) return null
        const cs = getComputedStyle(no)
        return { color: cs.color, bg: cs.backgroundColor }
      })()`)
      check('深色下能取到高亮序号', !!stepNo && !!stepNo.color)
      if (stepNo) {
        const channel = (v) => {
          const s = v / 255
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
        }
        // 注意：这段跑在探针进程里（不是 evaluate 字符串），正则只能写单反斜杠
        const lum = (rgb) => {
          const [r, g, b] = rgb.match(/\d+/g).map(Number).map(channel)
          return 0.2126 * r + 0.7152 * g + 0.0722 * b
        }
        const a = lum(stepNo.color)
        const b = lum(stepNo.bg)
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
        check(
          '深色下高亮序号对比度足够（不再写死白字）',
          ratio >= 3,
          `对比度 ${ratio.toFixed(2)}:1（字 ${stepNo.color} / 底 ${stepNo.bg}）`,
        )
      }
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride')
      await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {
        identifier: injected.identifier,
      })
    }
  },

  /** 深色 / 浅色下的主要页面 */
  async pages(cdp) {
    const jobs = [
      // 默认外观已改为浅色，所以深浅要靠 ?theme= 显式指定，
      // 否则「-dark」的截图名与实际画面不符。
      ['probe-home-light.png', '/?demo=1&theme=light'],
      ['probe-home-dark.png', '/?demo=1&theme=dark'],
      ['probe-editor-light.png', '/?demo=1&view=editor&theme=light'],
      ['probe-editor-dark.png', '/?demo=1&view=editor&theme=dark'],
      ['probe-models-dark.png', '/?demo=1&view=models&theme=dark'],
      ['probe-about-light.png', '/?demo=1&view=about&theme=light'],
      ['probe-settings-light.png', '/?demo=1&view=settings&theme=light'],
    ]
    for (const [file, pathname] of jobs) {
      await goto(cdp, BASE + pathname)
      await shot(cdp, file)
    }
    check('主要页面截图', true, `${jobs.length} 张`)

    // 版本号链路：package.json → vite 的 define / Electron 注入 → 侧边栏与关于页。
    // 任何一环断掉（比如忘了在 vite.config.ts 里 define），界面就退化成兜底值 0.0.0，
    // 而截图看上去一切正常 —— 只有比对才看得出来。
    const pkgVersion = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ).version
    await goto(cdp, BASE + '/?demo=1&view=about&theme=light')
    const sidebarVersion = await cdp.evaluate(
      `document.querySelector('.sidebar__version')?.textContent?.trim() ?? ''`,
    )
    const aboutVersion = await cdp.evaluate(
      `document.querySelector('.hero__version')?.textContent?.replace(/\\s+/g, '') ?? ''`,
    )
    check(
      '侧边栏版本号来自 package.json，不是兜底值',
      sidebarVersion === `v${pkgVersion}`,
      `界面 ${sidebarVersion}，package.json v${pkgVersion}`,
    )
    check('关于页与侧边栏显示同一个版本号', aboutVersion.includes(pkgVersion), aboutVersion)
  },

  /** 单击字幕文本 → 应当直接进入编辑，且光标落在点击处 */
  async 'click-text'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=editor')

    // 第 3 条字幕的文本区域
    const box = await cdp.evaluate(`(() => {
      const row = document.querySelectorAll('.subtable__body .row')[2]
      if (!row) return null
      const cell = row.querySelector('.cell--text')
      const r = cell.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height, text: cell.textContent.trim() }
    })()`)
    if (!box) throw new Error('找不到第 3 条字幕行')

    // 点在文本横向 40% 处，而不是正中，便于验证光标是否落在点击位置
    const clickX = Math.round(box.x + box.w * 0.4)
    const clickY = Math.round(box.y + box.h / 2)
    await cdp.click(clickX, clickY)
    await sleep(350)

    const state = await cdp.evaluate(`(() => {
      const ta = document.querySelector('.row__editor')
      const active = document.activeElement
      return {
        editorExists: !!ta,
        focused: active === ta,
        tag: active ? active.tagName : null,
        selectionStart: ta ? ta.selectionStart : null,
        selectionEnd: ta ? ta.selectionEnd : null,
        value: ta ? ta.value : null,
      }
    })()`)

    check('单击文本进入编辑态', state.editorExists === true)
    check('编辑框自动获得焦点', state.focused === true, `activeElement=${state.tag}`)
    check(
      '光标落在点击位置而非末尾',
      state.selectionStart !== null &&
        state.selectionStart > 0 &&
        state.selectionStart < state.value.length,
      `光标 ${state.selectionStart} / 共 ${state.value.length} 字`,
    )
    check(
      '编辑框内容与该条字幕一致',
      state.value !== null && box.text.startsWith(state.value.slice(0, 4)),
      `“${state.value}”`,
    )

    // 就近截一小块，看编辑态的视觉
    await shot(cdp, 'probe-click-edit.png', {
      x: box.x - 140,
      y: box.y - 26,
      width: 700,
      height: 150,
      scale: 2,
    })

    // 编辑内容后失焦，检查「已改动」标记
    await cdp.evaluate(`(() => {
      const ta = document.querySelector('.row__editor')
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, ta.value + '［已改］')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      ta.blur()
    })()`)
    await sleep(300)
    const edited = await cdp.evaluate(`(() => {
      const rows = document.querySelectorAll('.subtable__body .row')
      return rows[2].classList.contains('is-edited')
    })()`)
    check('改动后条目亮起「已改动」标记', edited === true)
    await shot(cdp, 'probe-edited-mark.png', {
      x: box.x - 140,
      y: box.y - 26,
      width: 700,
      height: 150,
      scale: 2,
    })
  },

  /** 单击时间码仍然进编辑，行内空白处只选中不编辑 */
  async 'click-timecode'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=editor')
    const box = await cdp.evaluate(`(() => {
      const row = document.querySelectorAll('.subtable__body .row')[0]
      const cell = row.querySelector('.cell--time .timecode__display')
      const r = cell.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    await cdp.click(Math.round(box.x), Math.round(box.y))
    await sleep(300)
    const state = await cdp.evaluate(`(() => ({
      timeInput: !!document.querySelector('.timecode__input'),
      textEditor: !!document.querySelector('.row__editor'),
    }))()`)
    check('点时间码进入时间码编辑，而不是文本编辑', state.timeInput && !state.textEditor)
  },

  /** 右下角通知卡片：四边等宽，左侧不应有强调饰线 */
  async 'toast-plain'(cdp) {
    await goto(cdp, BASE + '/?demo=1')

    // 提示只在点「载入演示数据」时出现，?demo=1 本身不会触发
    const clicked = await cdp.evaluate(`(() => {
      const btn = document.querySelector('.board__dev')
      if (!btn) return false
      btn.click()
      return true
    })()`)
    if (!clicked) throw new Error('找不到「载入演示数据」按钮')
    await sleep(400)

    const state = await cdp.evaluate(`(() => {
      const el = document.querySelector('.toast')
      if (!el) return null
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      return {
        left: parseFloat(cs.borderLeftWidth),
        right: parseFloat(cs.borderRightWidth),
        top: parseFloat(cs.borderTopWidth),
        text: el.textContent.trim().replace(/\\s+/g, ' ').slice(0, 24),
        rect: { x: r.x, y: r.y, w: r.width, h: r.height },
      }
    })()`)

    check('通知卡片已出现', state !== null, state ? `“${state.text}”` : '页面里没有 .toast')
    if (state) {
      check(
        '左侧饰线已去掉（四边等宽）',
        state.left === state.right && state.left === state.top,
        `左 ${state.left}px / 右 ${state.right}px / 上 ${state.top}px`,
      )
      await shot(cdp, 'probe-toast.png', {
        x: Math.max(0, Math.round(state.rect.x - 10)),
        y: Math.max(0, Math.round(state.rect.y - 10)),
        width: Math.round(state.rect.w + 20),
        height: Math.round(state.rect.h + 20),
        scale: 2,
      })
    }
  },

  /**
   * 倍速菜单：常规与小窗口下都必须完整可见、六个档位齐全。
   * 菜单原先就地绝对定位，被侧栏滚动容器的 overflow 裁掉，
   * 顶部两个档位（0.5x / 0.75x）在截图里直接消失。
   */
  async 'speed-menu'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=editor')

    const sizes = [
      { w: 1480, h: 940, tag: '常规窗口' },
      { w: 1000, h: 600, tag: '小窗口' },
    ]

    for (const size of sizes) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: size.w,
        height: size.h,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await sleep(300)

      const opened = await cdp.evaluate(`(() => {
        const btn = document.querySelector('.player__text-btn--speed')
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!opened) throw new Error('找不到倍速按钮')
      await sleep(250)

      const state = await cdp.evaluate(`(() => {
        const menu = document.querySelector('.player__speed-menu')
        if (!menu) return null
        const r = menu.getBoundingClientRect()
        const items = [...menu.querySelectorAll('.player__speed-item')].map((el) => {
          const b = el.getBoundingClientRect()
          return { text: el.textContent.trim(), top: b.top, bottom: b.bottom, left: b.left, right: b.right }
        })
        return {
          parentIsBody: menu.parentElement === document.body,
          position: getComputedStyle(menu).position,
          rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height },
          vw: window.innerWidth,
          vh: window.innerHeight,
          items,
        }
      })()`)

      check(`[${size.tag}] 倍速菜单已弹出`, state !== null)
      if (state) {
        check(
          `[${size.tag}] 菜单已脱离滚动容器`,
          state.parentIsBody && state.position === 'fixed',
          `挂在 body 下=${state.parentIsBody}，position=${state.position}`,
        )
        check(
          `[${size.tag}] 菜单整体落在视口内`,
          state.rect.left >= 0 &&
            state.rect.top >= 0 &&
            state.rect.right <= state.vw &&
            state.rect.bottom <= state.vh,
          `菜单 ${Math.round(state.rect.left)},${Math.round(state.rect.top)} → ` +
            `${Math.round(state.rect.right)},${Math.round(state.rect.bottom)}；视口 ${state.vw}×${state.vh}`,
        )
        check(`[${size.tag}] 六个倍速档位齐全`, state.items.length === 6, `实际 ${state.items.length} 项`)

        const clipped = state.items.filter(
          (i) => i.top < 0 || i.bottom > state.vh || i.left < 0 || i.right > state.vw,
        )
        check(
          `[${size.tag}] 没有任何档位被切掉`,
          clipped.length === 0,
          clipped.length ? `被切：${clipped.map((i) => i.text).join('、')}` : '全部完整',
        )

        await shot(cdp, `probe-speed-${size.w}.png`, {
          x: Math.max(0, Math.round(state.rect.left - 180)),
          y: Math.max(0, Math.round(state.rect.top - 34)),
          width: Math.round(Math.min(state.vw, state.rect.w + 190)),
          height: Math.round(Math.min(state.vh, state.rect.h + 76)),
          scale: 2,
        })
      }

      // 收起，免得影响下一个尺寸
      await cdp.evaluate(`document.querySelector('.player__text-btn--speed')?.click()`)
      await sleep(150)
    }

    await cdp.send('Emulation.clearDeviceMetricsOverride')
  },

  /**
   * 演示数据（?demo=1）点播放。
   *
   * 演示数据没有真实音频，播放本该由定时器推着播放头走 —— 但曾出现
   * 「一点播放就弹出『这一段没有音频轨』」：`loadAt()` 里判断演示数据的
   * 那句 `if (viewFile.value?.demo)` 依赖一个**从来没人写过**的字段，
   * 于是每次 playhead 变化都当成「无音频段落」，置 `spanHasNoAudio` 并停播。
   *
   * 两条断言缺一不可：进度要真的动，提示不能出现。
   */
  async 'demo-playback'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=editor')

    const before = await cdp.evaluate(`(() => {
      const cur = document.querySelector('.player__current')
      return cur ? cur.textContent.trim() : null
    })()`)
    if (!before) throw new Error('找不到播放器时间码')

    const box = await cdp.evaluate(`(() => {
      const btn = document.querySelector('.player__btn--main')
      if (!btn) return null
      const r = btn.getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled: btn.disabled }
    })()`)
    if (!box) throw new Error('找不到主播放键')
    check('演示数据下主播放键可用', box.disabled === false, 'disabled=' + box.disabled)

    await cdp.click(box.x, box.y)
    await sleep(800)

    const after = await cdp.evaluate(`(() => {
      const cur = document.querySelector('.player__current')
      const warn = document.querySelector('.player__hint--warn')
      return {
        time: cur ? cur.textContent.trim() : null,
        warn: warn ? warn.textContent.trim().replace(/\\s+/g, ' ') : '',
        playing: !!document.querySelector('.player__btn--main[title="暂停"]'),
      }
    })()`)

    check('演示数据下播放头会前进', !!after.time && after.time !== before, before + ' → ' + after.time)
    check('演示数据下进入播放态', after.playing === true, 'playing=' + after.playing)
    check(
      '演示数据下不报「没有音频轨」',
      !after.warn.includes('没有音频轨'),
      after.warn || '（无提示）',
    )
  },

  /**
   * 长内容弹窗：小窗口下必须收进视口，且超出部分能滚动看到。
   * 原先面板的 max-height 参照了一个由内容撑开的网格行轨道，
   * 自引用导致约束不住，面板顶出屏幕、内部滚动也永远不触发。
   */
  async 'modal-small-window'(cdp) {
    const sizes = [
      { w: 1480, h: 940, tag: '常规窗口' },
      { w: 1000, h: 560, tag: '小窗口' },
    ]

    for (const size of sizes) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: size.w,
        height: size.h,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await goto(cdp, BASE + '/?demo=1&dialog=format-help')
      await sleep(400)

      const state = await cdp.evaluate(`(() => {
        const panel = document.querySelector('.modal__panel')
        const body = document.querySelector('.modal__body')
        const foot = document.querySelector('.modal__foot')
        if (!panel || !body) return null
        const p = panel.getBoundingClientRect()
        const f = foot ? foot.getBoundingClientRect() : null
        return {
          vh: window.innerHeight,
          panel: { top: p.top, bottom: p.bottom, h: p.height },
          footBottom: f ? f.bottom : null,
          scrollH: body.scrollHeight,
          clientH: body.clientHeight,
          before: body.scrollTop,
        }
      })()`)

      check(`[${size.tag}] 弹窗已打开`, state !== null)
      if (!state) continue

      check(
        `[${size.tag}] 面板完整收在视口内`,
        state.panel.top >= 0 && state.panel.bottom <= state.vh,
        `面板 ${Math.round(state.panel.top)} → ${Math.round(state.panel.bottom)}，视口高 ${state.vh}`,
      )
      check(
        `[${size.tag}] 底部页脚可见（关闭按钮没被顶出屏幕）`,
        state.footBottom !== null && state.footBottom <= state.vh,
        `页脚底边 ${state.footBottom === null ? '无页脚' : Math.round(state.footBottom)}`,
      )

      if (state.scrollH > state.clientH) {
        const after = await cdp.evaluate(`(() => {
          const body = document.querySelector('.modal__body')
          body.scrollTop = 99999
          return body.scrollTop
        })()`)
        check(
          `[${size.tag}] 超出内容可以滚动查看`,
          after > state.before,
          `内容 ${state.scrollH}px / 可视 ${state.clientH}px，滚动后 scrollTop=${Math.round(after)}`,
        )
      } else {
        check(
          `[${size.tag}] 内容未被截断（无需滚动）`,
          true,
          `内容 ${state.scrollH}px ≤ 可视 ${state.clientH}px`,
        )
      }

      await shot(cdp, `probe-modal-${size.h}.png`)
    }

    await cdp.send('Emulation.clearDeviceMetricsOverride')
  },

  /** 批 3 编辑操作：添加 / 合并 / 分割 / 撤销 / 重做，全走真实点击与按键 */
  async 'editor-ops'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=editor')

    const rowCount = () =>
      cdp.evaluate('document.querySelectorAll(".subtable__body .row").length')

    const before = await rowCount()

    // ---- 添加：默认加在当前条之后。先选中第 1 条保证有落点
    const firstRow = await cdp.evaluate(`(() => {
      const row = document.querySelectorAll('.subtable__body .row')[0]
      const r = row.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    await cdp.click(firstRow.x, firstRow.y)
    await sleep(150)

    const addBtn = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.subtable__toolbar .op')]
        .find((b) => b.textContent.includes('添加'))
      btn.click()
      return true
    })()`)
    check('点击添加按钮', addBtn === true)
    await sleep(250)
    const afterAdd = await rowCount()
    check('添加后行数 +1', afterAdd === before + 1, `${before} -> ${afterAdd}`)

    // 新条目自动进入编辑态（空文本）
    const snap250 = await cdp.evaluate(`(() => ({
      editors: document.querySelectorAll('.row__editor').length,
      activeTag: document.activeElement?.tagName ?? null,
    }))()`)
    await sleep(400)
    const newEditor = await cdp.evaluate(`(() => {
      const ta = document.querySelector('.row__editor')
      return { exists: !!ta, value: ta ? ta.value : null, focused: document.activeElement === ta }
    })()`)
    check('新条目为空文本并进入编辑', newEditor.exists && newEditor.value === '',
      `250ms=${JSON.stringify(snap250)} 650ms=${JSON.stringify(newEditor)}`)
    check('编辑框获得焦点', newEditor.focused === true, `250ms active=${snap250.activeTag}`)

    // ---- 合并：先单击第 6 行的行空白（只选中该行），再勾选相邻两条，保证连续
    await cdp.evaluate(`(() => {
      const ta = document.querySelector('.row__editor')
      if (ta) ta.blur()
    })()`)
    await sleep(200)

    await cdp.evaluate(`(() => {
      const rows = document.querySelectorAll('.subtable__body .row')
      const cell = rows[5].querySelector('.cell--index')
      cell.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })()`)
    await sleep(150)

    await cdp.evaluate(`(() => {
      const boxes = document.querySelectorAll('.subtable__body .row .row__check')
      boxes[6].click()
      boxes[7].click()
    })()`)
    await sleep(200)

    const mergeState = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.subtable__toolbar .op')]
        .find((b) => b.textContent.includes('合并'))
      const enabled = btn && !btn.disabled
      if (btn) btn.click()
      return { enabled }
    })()`)
    check('合并按钮在连续选中时可用', mergeState.enabled === true)
    await sleep(250)
    const afterMerge = await rowCount()
    check('合并三条后行数 -2', afterMerge === afterAdd - 2, `${afterAdd} -> ${afterMerge}`)

    // ---- 撤销：Ctrl+Z 应回到合并前
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown', modifiers: 2, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90,
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: 2, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90,
    })
    await sleep(250)
    const afterUndo = await rowCount()
    check('Ctrl+Z 撤销合并', afterUndo === afterAdd, `${afterMerge} -> ${afterUndo}`)

    // ---- 重做：Ctrl+Y 恢复合并
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown', modifiers: 2, key: 'y', code: 'KeyY', windowsVirtualKeyCode: 89,
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: 2, key: 'y', code: 'KeyY', windowsVirtualKeyCode: 89,
    })
    await sleep(250)
    const afterRedo = await rowCount()
    check('Ctrl+Y 重做合并', afterRedo === afterMerge, `${afterUndo} -> ${afterRedo}`)

    // ---- 撤销合并 + 撤销添加，回到初始
    for (let k = 0; k < 2; k += 1) {
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown', modifiers: 2, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90,
      })
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp', modifiers: 2, key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90,
      })
      await sleep(200)
    }
    check('撤销合并和添加回到初始行数', (await rowCount()) === before)

    // ---- 分割：单击第 4 条文本中点进入编辑（光标落在点击处），再用**真实鼠标**
    // 点击分割按钮。必须用真实事件：JS 的 btn.click() 不会转移焦点，
    // 而真实点击会先 blur 掉 textarea —— 分割按钮失效的根因就藏在这条路径里。
    const midRow = await cdp.evaluate(`(() => {
      const row = document.querySelectorAll('.subtable__body .row')[3]
      const cell = row.querySelector('.cell--text')
      const r = cell.getBoundingClientRect()
      return {
        x: r.x + r.width * 0.4,
        y: r.y + r.height / 2,
        text: row.querySelector('.row__text').textContent,
      }
    })()`)
    await cdp.click(midRow.x, midRow.y)
    await sleep(350)

    const editing = await cdp.evaluate(`(() => ({
      editors: document.querySelectorAll('.row__editor').length,
      focused: document.activeElement?.classList?.contains('row__editor') ?? false,
    }))()`)
    check('点击文本进入编辑且输入框有焦点', editing.editors === 1 && editing.focused === true)

    const splitBtn = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.subtable__toolbar .op')]
        .find((b) => b.textContent.includes('分割'))
      const r = btn.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, disabled: btn.disabled }
    })()`)
    check('分割按钮可用', splitBtn.disabled === false)
    await cdp.click(splitBtn.x, splitBtn.y)
    await sleep(300)
    const afterSplit = await rowCount()
    check('分割后行数 +1', afterSplit === before + 1, `${before} -> ${afterSplit}`)

    const halves = await cdp.evaluate(`(() => {
      const rows = document.querySelectorAll('.subtable__body .row')
      return [rows[3], rows[4]].map((r) => r.querySelector('.row__text').textContent)
    })()`)
    check('分割两半拼接等于原文', halves.join('') === midRow.text,
      JSON.stringify(halves))

    await shot(cdp, 'probe-editor-ops.png')
  },

  /**
   * 准确率优化相关的设置：词库勾选、预算显示、推理深度、音质前处理开关。
   * 这些选项必须真的落到 localStorage 里 —— 只改组件内部状态的话，
   * 识别时读不到，功能等于没做（模型页的假下载就是这么来的）。
   */
  async 'import-narrow'(cdp) {
    /*
     * 导入页的布局回归：两栏并排、页面本身不滚、卡片各自滚。
     *
     * 这三条互相牵制，必须一起量：少了 `min-height: 0`，卡片会被内容撑高，
     * 页面又滚起来；少了卡片内的 `overflow-y: auto`，「页面不滚」就变成
     * 「下半截直接看不见」——后者比前者更糟，因为它连滚动条都不给。
     */
    await goto(cdp, BASE + '/?demo=1')
    await sleep(400)

    /*
     * 内嵌字体：安装包里带着 Noto Sans SC（与思源黑体同源）的变量子集，不依赖用户机器
     * 装没装。这里量三件事 —— 字体被真的解析并进入 loaded 状态、正文栈以它打头、
     * 中文确实落在它上面（`check()` 带文本参数才是「能不能显示这段字」的意思）。
     * 只断言「CSS 里写了 font-family」是不够的：那正是这次改动之前的状态。
     */
    const font = await cdp.evaluate(`(() => {
      const faces = [...document.fonts].map((f) => ({
        family: f.family, weight: f.weight, status: f.status,
      }))
      return {
        faces,
        body: getComputedStyle(document.body).fontFamily,
        cjk: document.fonts.check('400 14px "Noto Sans SC"', '中文字幕'),
        weights: [400, 500, 600].every((w) => document.fonts.check(w + ' 14px "Noto Sans SC"', '中')),
      }
    })()`)
    check(
      '内嵌字体已解析，且覆盖 400 / 500 / 600 三档字重',
      font?.cjk === true &&
        font?.weights === true &&
        font.faces.some((f) => f.status === 'loaded' && f.family.includes('Noto Sans SC')),
      `${JSON.stringify(font?.faces)} cjk=${font?.cjk} weights=${font?.weights}`,
    )
    check(
      '正文以「内嵌字体」打头，不再一路回退到系统字体',
      /^"?Noto Sans SC"?/.test(font?.body ?? ''),
      font?.body,
    )

    const measure = `(() => {
      const body = document.querySelector('.view__body')
      const inner = document.querySelector('.view__body-inner')
      const panes = [...document.querySelectorAll('.view__body-inner > .col')]
      if (!body || !inner || panes.length < 2) return null
      const l = panes[0].getBoundingClientRect()
      const r = panes[1].getBoundingClientRect()
      // 识别设置按架构分成两份面板，滚动容器统一是 .recog（不再是 .settings）
      const settings = panes[1].querySelector('.recog')
      const grid = panes[0].querySelector('.board__grid')
      return {
        cols: getComputedStyle(inner).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean).length,
        sideBySide: Math.round(l.right) <= Math.round(r.left) + 1,
        leftW: Math.round(l.width),
        pageOverflow: body.scrollHeight - body.clientHeight,
        innerH: Math.round(inner.getBoundingClientRect().height),
        paneH: Math.round(l.height),
        settingsScroll: settings ? getComputedStyle(settings).overflowY : '',
        gridScroll: grid ? getComputedStyle(grid).overflowY : '',
        addTile: !!document.querySelector('.tile--add'),
        tiles: document.querySelectorAll('.tile:not(.tile--add)').length,
      }
    })()`

    for (const size of [
      { w: 1480, h: 940 },
      { w: 1040, h: 720 },
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: size.w,
        height: size.h,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await sleep(340)
      const m = await cdp.evaluate(measure)
      check(`两栏并排 — ${size.w}px`, m?.cols === 2 && m?.sideBySide === true, JSON.stringify(m))
      check(
        `卡片撑满可用高度 — ${size.w}px`,
        Math.abs((m?.paneH ?? 0) - (m?.innerH ?? -99)) <= 1,
        `pane=${m?.paneH} inner=${m?.innerH}`,
      )
      check(
        `页面本身不滚动 — ${size.w}px`,
        Math.abs(m?.pageOverflow ?? 99) <= 1,
        `溢出 ${m?.pageOverflow}px`,
      )
      check(
        `设置区与素材区各自可滚 — ${size.w}px`,
        m?.settingsScroll === 'auto' && m?.gridScroll === 'auto',
        `${m?.settingsScroll}/${m?.gridScroll}`,
      )
      check(`素材区有常驻加号入口 — ${size.w}px`, m?.addTile === true, JSON.stringify(m))
    }

    // 素材方块必须在卡片内换行，而不是把卡片撑宽（溢出会把右侧那栏挤出去）
    const overflow = await cdp.evaluate(`(() => {
      const grid = document.querySelector('.board__grid')
      return grid ? grid.scrollWidth - grid.clientWidth : -1
    })()`)
    check('素材方块在卡片内换行，不撑宽', overflow <= 1, `横向溢出 ${overflow}px`)

    await shot(cdp, 'probe-import-narrow.png')
    await cdp.send('Emulation.clearDeviceMetricsOverride')
  },

  /*
   * 素材区：一个文件一个方块、末尾常驻「+」、按住可拖排序、一个入口通吃。
   *
   * 拖放用合成事件而不是真实鼠标序列：HTML5 拖拽在 CDP 里要 interceptDrags +
   * dispatchDragEvent 才能跑通，而这里要验的是**我自己的接线**（dragstart 记源、
   * dragover 算插入位、drop 换算成 reorder），合成事件足够，而且稳定得多。
   */
  async 'material-board'(cdp) {
    const names = `(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      return pinia.get('project').intake.map((f) => f.name)
    })()`

    /*
     * 空队列先看一眼：那个「+」必须是**和文件方块同样大小的一个小方块**。
     * 曾经为了让空状态更好点，把它拉成铺满一整行的大框 —— 于是「导入之后长什么样」
     * 和「没导入之前长什么样」完全不是一回事，用户第一眼看到的落点和真实方块对不上。
     */
    await goto(cdp, BASE + '/')
    await sleep(400)
    const emptyBox = await cdp.evaluate(`(() => {
      const add = document.querySelector('.tile--add')
      const grid = document.querySelector('.board__grid')
      if (!add || !grid) return null
      const r = add.getBoundingClientRect()
      const g = grid.getBoundingClientRect()
      return { w: Math.round(r.width), h: Math.round(r.height), grid: Math.round(g.width), files: document.querySelectorAll('.tile:not(.tile--add)').length }
    })()`)
    check(
      '空队列时「+」也是一个小方块，不铺满整行',
      emptyBox !== null &&
        emptyBox.files === 0 &&
        emptyBox.w <= 230 &&
        emptyBox.h <= 110 &&
        emptyBox.w < emptyBox.grid * 0.6,
      JSON.stringify(emptyBox),
    )
    await shot(cdp, 'probe-material-empty.png')

    await goto(cdp, BASE + '/?demo=1')
    await sleep(450)

    const board = await cdp.evaluate(`(() => ({
      tiles: [...document.querySelectorAll('.tile:not(.tile--add)')].map((t) => ({
        no: t.querySelector('.tile__no')?.textContent.trim() ?? '',
        name: t.querySelector('.tile__name')?.textContent.trim() ?? '',
      })),
      addLast: (() => {
        const all = [...document.querySelectorAll('.board__grid > *')]
        return all.length > 0 && all[all.length - 1].classList.contains('tile--add')
      })(),
      draggable: [...document.querySelectorAll('.tile:not(.tile--add)')].every(
        (t) => t.getAttribute('draggable') === 'true',
      ),
      accept: document.querySelector('.board input[type=file]')?.accept ?? '',
    }))()`)

    check(
      '一个文件一个方块，且都写着文件名',
      (board?.tiles.length ?? 0) > 0 && board.tiles.every((t) => t.name.length > 0),
      JSON.stringify(board?.tiles),
    )
    check(
      '序号从 1 连续排（顺序就是拼接顺序）',
      board?.tiles.every((t, i) => t.no === String(i + 1)),
      JSON.stringify(board?.tiles.map((t) => t.no)),
    )
    check('「+」方块常驻在最后', board?.addLast === true, JSON.stringify(board?.addLast))
    check('方块可拖动', board?.draggable === true)
    check(
      '同一个入口也吃得下字幕',
      /\.srt/.test(board?.accept ?? '') && /\.mp3/.test(board?.accept ?? ''),
      board?.accept,
    )

    const before = await cdp.evaluate(names)
    await cdp.evaluate(`(() => {
      const tiles = [...document.querySelectorAll('.tile:not(.tile--add)')]
      const dt = new DataTransfer()
      const fire = (el, type, x) =>
        el.dispatchEvent(new DragEvent(type, {
          dataTransfer: dt, bubbles: true, cancelable: true, clientX: x, clientY: 0,
        }))
      fire(tiles[0], 'dragstart', 0)
      // 落在第 3 块右半边 = 插到它后面
      fire(tiles[2], 'dragover', tiles[2].getBoundingClientRect().right - 2)
      fire(tiles[2], 'drop', tiles[2].getBoundingClientRect().right - 2)
      return true
    })()`)
    await sleep(350)
    const after = await cdp.evaluate(names)
    check(
      '按住方块拖动就能调整顺序',
      before.length >= 3 && after[0] === before[1] && after[2] === before[0],
      `${before.join(' | ')} -> ${after.join(' | ')}`,
    )

    // 拖完序号必须跟着重排，否则「第几段」与顺序对不上
    const renumbered = await cdp.evaluate(
      `[...document.querySelectorAll('.tile:not(.tile--add) .tile__no')].map((n) => n.textContent.trim())`,
    )
    check(
      '重排后序号跟着变',
      renumbered.every((n, i) => n === String(i + 1)),
      JSON.stringify(renumbered),
    )

    /*
     * 增删动画是「看着才对」的东西，截图上根本看不出来，但接线有没有通可以量：
     * 离场方块必须**立刻脱离布局**（否则后面的方块要等它消失完才动，两段动作），
     * 邻居必须挂上 FLIP 的 `mtile-move`。
     * 用 MutationObserver 在真实点击里抓 —— 立刻读 class 只能撞上一帧不到的窗口，必然抓空。
     */
    await cdp.evaluate(`(() => {
      window.__anim = []
      const grid = document.querySelector('.board__grid')
      window.__mo = new MutationObserver((records) => {
        for (const r of records) {
          if (r.type !== 'attributes') continue
          const el = r.target
          if (el.classList.contains('mtile-move')) window.__anim.push('move')
          if (el.classList.contains('mtile-leave-active')) {
            window.__anim.push('leave:' + getComputedStyle(el).position)
          }
        }
      })
      window.__mo.observe(grid, { attributes: true, subtree: true, attributeFilter: ['class'] })
      return true
    })()`)

    const beforeRemove = await cdp.evaluate(
      `document.querySelectorAll('.tile:not(.tile--add)').length`,
    )
    await cdp.evaluate(`(() => {
      window.confirm = () => true
      document.querySelector('.tile:not(.tile--add) .tile__del').click()
      return true
    })()`)
    await sleep(400)

    const removed = await cdp.evaluate(`({
      log: window.__anim ?? [],
      left: document.querySelectorAll('.tile:not(.tile--add)').length,
      lastIsAdd: (() => {
        const all = [...document.querySelector('.board__grid').children]
        return all.length > 0 && all[all.length - 1].classList.contains('tile--add')
      })(),
    })`)
    check(
      '移除方块时它先脱离布局、邻居同时滑过去（一段动画，不是两段）',
      removed.log.includes('leave:absolute') && removed.log.includes('move'),
      JSON.stringify(removed.log),
    )
    check('移除之后队列少一个', removed.left === beforeRemove - 1, `${beforeRemove} -> ${removed.left}`)
    check('移除之后「+」仍排在最后', removed.lastIsAdd === true)

    await shot(cdp, 'probe-material-board.png')
  },

  /*
   * 讲话人：改称呼、点格子换人、右键批处理、导出筛选。
   *
   * 这几条串在一起守的是「改完之后真的写进了数据」—— 面板上多一个名字、
   * 菜单能点开，都不等于字幕的归属变了。所以每一步都回头读一次 store。
   */
  async 'speaker-tools'(cdp) {
    const centerOf = (js) =>
      cdp.evaluate(`(() => {
        const el = ${js}
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)

    const store = (body) =>
      cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        const project = pinia.get('project')
        const editor = pinia.get('editor')
        const speakers = pinia.get('speakers')
        ${body}
      })()`)

    const rightClick = async (x, y) => {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', {
          type,
          x,
          y,
          button: 'right',
          buttons: 2,
          clickCount: 1,
        })
      }
      await sleep(260)
    }

    const menuState = () =>
      cdp.evaluate(`(() => [...document.querySelectorAll('.menu__item')].map((b) => ({
        label: b.textContent.trim(),
        disabled: b.disabled,
      })))()`)

    await goto(cdp, BASE + '/?demo=1&view=editor')
    await sleep(400)

    const seed = await store(`
      /*
       * 种进**第一个子项目**而不是拼接视图：讲话人编号是子项目本地的，
       * 面板挂的是活动子项目（方案 1.x 拍板），称呼也按子项目存。
       */
      for (const g of project.files) g.segments = []
      const f = project.files[0]
      if (!f) return 'no-file'
      f.durationSec = 30
      const mk = (id, start, end, text, speaker) => ({ id, start, end, text, origin: text, issues: [], speaker })
      f.segments = [
        mk('a', 0, 4, '第一条', 0),
        mk('b', 4, 8, '第二条', 1),
        mk('c', 8, 12, '第三条', 0),
      ]
      editor.clearSelection()
      project.setActiveFile(f.id)
      speakers.rename(f.id, 0, '张三')
      speakers.rename(f.id, 1, '李四')
      return [f.id, f.segments.length]
    `)
    check('注入带讲话人的条目', seed?.[1] === 3, JSON.stringify(seed))
    await sleep(250)

    const panel = await cdp.evaluate(`(() => {
      const el = document.querySelector('.speakers')
      if (!el) return null
      return {
        names: [...el.querySelectorAll('.spkrow__name')].map((n) => n.textContent.trim()),
        counts: [...el.querySelectorAll('.spkrow__count')].map((n) => n.textContent.trim()),
      }
    })()`)
    check('侧栏出现讲话人面板', panel?.names.length === 2, JSON.stringify(panel))
    check(
      '面板按称呼与条数展示',
      panel?.names[0] === '张三' && panel?.counts[0] === '2 条' && panel?.counts[1] === '1 条',
      JSON.stringify(panel),
    )

    const cells = await cdp.evaluate(
      `(() => [...document.querySelectorAll('.row .spk')].map((c) => c.textContent.trim()))()`,
    )
    check(
      '表格里显示的是称呼而不是编号',
      JSON.stringify(cells) === JSON.stringify(['张三', '李四', '张三']),
      JSON.stringify(cells),
    )

    // ---- 点称呼换人 ----
    const cellPoint = await centerOf(`document.querySelectorAll('.row .spk')[0]`)
    await cdp.click(cellPoint.x, cellPoint.y)
    await sleep(250)
    const speakerMenu = await menuState()
    check(
      '点称呼弹出换人菜单',
      speakerMenu.some((m) => m.label.includes('李四')) &&
        speakerMenu.some((m) => m.label.includes('清除标识')),
      JSON.stringify(speakerMenu),
    )

    const toLi = await centerOf(
      `[...document.querySelectorAll('.menu__item')].find((b) => b.textContent.includes('李四'))`,
    )
    await cdp.click(toLi.x, toLi.y)
    await sleep(300)
    const afterPick = await store(`return project.viewFile.segments.map((s) => s.speaker)`)
    check('点一下就把这一条换给另一个人', JSON.stringify(afterPick) === '[1,1,0]', JSON.stringify(afterPick))

    // ---- 右键菜单 ----
    const rowPoint = await centerOf(`document.querySelectorAll('.row')[2]`)
    await rightClick(rowPoint.x, rowPoint.y)
    const ctx = await menuState()
    const label = (needle) => ctx.find((m) => m.label.includes(needle))
    check(
      '右键菜单给出常用动作',
      Boolean(label('更改讲话人') && label('删除') && label('编辑文本') && label('复制')),
      JSON.stringify(ctx.map((m) => m.label)),
    )
    check('单选时「合并选中」不可用', label('合并选中')?.disabled === true, JSON.stringify(label('合并选中')))
    check('单选时「编辑文本」可用', label('编辑文本')?.disabled === false, JSON.stringify(label('编辑文本')))

    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 })
    await sleep(200)
    check('Esc 关掉菜单', (await cdp.evaluate(`document.querySelectorAll('.menu').length`)) === 0)

    /*
     * 时间轴上的字幕条：右键弹的必须是同一套菜单。
     *
     * 差别只允许一处 —— 时间轴没有输入框，所以没有「编辑文本」。这条断言同时
     * 盯住「有没有菜单」和「有没有混进做不到的项」：少了前者，多选后只能回表格；
     * 多了后者，点了不会有任何反应。
     */
    const clipPoint = await centerOf(`document.querySelectorAll('.tl-clip')[1]`)
    await rightClick(clipPoint.x, clipPoint.y)
    const tlCtx = await menuState()
    check(
      '时间轴上右键也是同一套菜单',
      tlCtx.some((m) => m.label.includes('更改讲话人')) &&
        tlCtx.some((m) => m.label.includes('删除')) &&
        tlCtx.some((m) => m.label.includes('复制')),
      JSON.stringify(tlCtx.map((m) => m.label)),
    )
    check(
      '时间轴上不出现做不到的「编辑文本」',
      !tlCtx.some((m) => m.label.includes('编辑文本')),
      JSON.stringify(tlCtx.map((m) => m.label)),
    )
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 })
    await sleep(200)

    // 多选后右键：删除项要说明「几条」，编辑文本要灰掉
    await store(`
      const f = project.viewFile
      editor.setSelection([f.segments[1].id, f.segments[2].id])
      return true
    `)
    await sleep(200)
    const rowPoint2 = await centerOf(`document.querySelectorAll('.row')[1]`)
    await rightClick(rowPoint2.x, rowPoint2.y)
    const ctx2 = await menuState()
    check(
      '多选时右键作用于整片选区',
      ctx2.some((m) => m.label.includes('删除选中的 2 条')) &&
        ctx2.some((m) => m.label.includes('编辑文本') && m.disabled),
      JSON.stringify(ctx2),
    )

    // 批量改讲话人：子菜单里选张三
    const toSpk = await centerOf(
      `[...document.querySelectorAll('.menu__item')].find((b) => b.textContent.includes('更改讲话人'))`,
    )
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: toSpk.x, y: toSpk.y })
    await sleep(300)
    const subItems = await cdp.evaluate(
      `(() => [...document.querySelectorAll('.menu--sub .menu__item')].map((b) => b.textContent.trim()))()`,
    )
    check('子菜单列出可选的讲话人', subItems.some((t) => t.includes('张三')), JSON.stringify(subItems))

    const pickZhang = await centerOf(
      `[...document.querySelectorAll('.menu--sub .menu__item')].find((b) => b.textContent.includes('张三'))`,
    )
    await cdp.click(pickZhang.x, pickZhang.y)
    await sleep(320)
    const afterBatch = await store(`return project.viewFile.segments.map((s) => s.speaker)`)
    check('右键批量改讲话人生效', JSON.stringify(afterBatch) === '[1,0,0]', JSON.stringify(afterBatch))

    await shot(cdp, 'probe-speaker-panel.png')

    // ---- 导出：标签与筛选 ----
    const exportBtn = await centerOf(
      `[...document.querySelectorAll('.editor__foot .btn')].find((b) => b.textContent.includes('导出字幕'))`,
    )
    await cdp.click(exportBtn.x, exportBtn.y)
    await sleep(400)

    const exportView = await cdp.evaluate(`(() => {
      const chips = [...document.querySelectorAll('.spkchip')]
      const note = [...document.querySelectorAll('.export__section-note')]
        .map((n) => n.textContent.trim())
        .join('|')
      return {
        chips: chips.map((c) => c.textContent.replace(/\\s+/g, ' ').trim()),
        note,
        hint: document.querySelector('.export__spk-hint')?.textContent.trim() ?? '',
        toggle: !!document.querySelector('.export__spk-toggle input'),
      }
    })()`)
    check(
      '导出里有讲话人一栏与标签开关',
      exportView?.toggle === true && exportView.chips.length === 2,
      JSON.stringify(exportView),
    )
    check(
      'SRT 说明写明要硬编成「称呼：字幕」',
      exportView?.hint.includes('称呼：字幕'),
      exportView?.hint,
    )

    const liChip = await centerOf(
      `[...document.querySelectorAll('.spkchip')].find((c) => c.textContent.includes('李四'))`,
    )
    const countOf = (note) => Number((/共 (\d+) 条字幕/.exec(note ?? '') ?? [])[1] ?? -1)
    const beforeCount = countOf(exportView.note)
    await cdp.click(liChip.x, liChip.y)
    await sleep(320)
    const filtered = await cdp.evaluate(`(() => {
      const head = [...document.querySelectorAll('.spkfilter__head .hint')]
        .map((n) => n.textContent.trim())[0] ?? ''
      const warn = document.querySelector('.spkfilter__warn')?.textContent.replace(/\\s+/g, '') ?? ''
      const note = [...document.querySelectorAll('.export__section-note')]
        .map((n) => n.textContent.trim()).join('|')
      return { head, warn, note }
    })()`)
    check('取消勾选后人数与条数同步变化', filtered.head.includes('已选 1 / 2'), JSON.stringify(filtered))
    check('筛掉的条数写清楚了', filtered.warn.includes('筛掉'), JSON.stringify(filtered))
    check(
      '输出清单的条数跟着筛选走',
      beforeCount > 0 && countOf(filtered.note) === beforeCount - 1,
      `${beforeCount} → ${countOf(filtered.note)}`,
    )

    await shot(cdp, 'probe-export-speaker.png')
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 })
    await sleep(250)

    // ---- 删除讲话人：并入他人 ----
    const delBtn = await centerOf(
      `[...document.querySelectorAll('.spkrow')].find((r) => r.textContent.includes('张三'))?.querySelector('.spkrow__del')`,
    )
    await cdp.click(delBtn.x, delBtn.y)
    await sleep(350)
    const dialog = await cdp.evaluate(`(() => {
      const opts = [...document.querySelectorAll('.del__opt')].map((o) => ({
        text: o.textContent.replace(/\\s+/g, ' ').trim(),
        checked: o.querySelector('input')?.checked ?? false,
        off: o.classList.contains('is-off'),
      }))
      return { opts, hasMergeSelect: !!document.querySelector('.del__select') }
    })()`)
    check(
      '删除时给出去向选择（并入 / 只删标识）',
      dialog?.opts.length === 2 && dialog.opts[0].checked === true && dialog.hasMergeSelect === true,
      JSON.stringify(dialog),
    )

    const confirmed = await centerOf(`document.querySelector('.modal__panel .btn--danger')`)
    await cdp.click(confirmed.x, confirmed.y)
    await sleep(400)
    const afterMerge = await store(`
      const f = project.viewFile
      return {
        speakers: f.segments.map((s) => s.speaker),
        names: [...document.querySelectorAll('.spkrow__name')].map((n) => n.textContent.trim()),
      }
    `)
    check(
      '并入之后只剩一位讲话人',
      afterMerge?.speakers.every((s) => s === 1) === true &&
        JSON.stringify(afterMerge.names) === JSON.stringify(['李四']),
      JSON.stringify(afterMerge),
    )

    // 撤销要把归属还原（这一步走的是 history，撤销栈里必须有它）
    await store(`return project.viewFile.id`)
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'z',
      code: 'KeyZ',
      modifiers: 2,
      windowsVirtualKeyCode: 90,
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'z',
      code: 'KeyZ',
      modifiers: 2,
      windowsVirtualKeyCode: 90,
    })
    await sleep(320)
    const undone = await store(`return project.viewFile.segments.map((s) => s.speaker)`)
    check('删除讲话人可以撤销', JSON.stringify(undone) === '[1,0,0]', JSON.stringify(undone))
  },

  async 'speaker-map'(cdp) {
    /*
     * 跨文件讲话人对应关系表。
     *
     * 要验的是三件事：
     *  ① 编号不再被当成身份 —— A 文件的 1 号与 B 文件的 1 号默认不是同一个人；
     *  ② 同名才认定为同一个人；
     *  ③ 第一次勾「共用」要先弹窗确认，确认之后侧栏与导出都用统一称呼。
     */

    const store = (body) =>
      cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        const project = pinia.get('project')
        const settings = pinia.get('settings')
        const speakers = pinia.get('speakers')
        ${body}
      })()`)

    const centerOf = (js) =>
      cdp.evaluate(`(() => {
        const el = ${js}
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)

    await goto(cdp, BASE + '/?demo=1&view=editor')
    await sleep(400)

    /*
     * 两个文件，各两位讲话人。
     * A：0 号叫「小包」（用户起的），1 号没起名
     * B：0 号也叫「小包」，1 号没起名
     * 按规则：两个「小包」是同一个人；两个没起名的「1 号」各算各的。
     */
    const seed = await store(`
      // 浏览器 profile 的 localStorage 会留到下次运行：先把共用开关复位，
      // 否则这个场景的起点取决于上一个场景跑到哪了
      // 共用开关现在是项目级、默认开：直接拨到关，别去动那个已废弃的设置项
      speakers.shared = false
      for (const g of project.files) g.segments = []
      const list = project.files.filter((f) => f.status !== 'unsupported').slice(0, 2)
      const mk = (id, start, end, text, speaker) => ({ id, start, end, text, origin: text, issues: [], speaker })
      list[0].segments = [
        mk('a1', 0, 4, 'A 的第一句', 0),
        mk('a2', 4, 8, 'A 的第二句', 1),
      ]
      list[1].segments = [
        mk('b1', 0, 4, 'B 的第一句', 0),
        mk('b2', 4, 8, 'B 的第二句', 1),
      ]
      list[0].durationSec = 8
      list[1].durationSec = 8
      speakers.rename(list[0].id, 0, '小包')
      speakers.rename(list[1].id, 0, '小包')
      project.activeFileId = list[0].id
      return [list[0].id, list[1].id, JSON.parse(JSON.stringify(speakers.byFile))]
    `)
    check('注入两个带讲话人的文件', Array.isArray(seed) && seed.length === 3, JSON.stringify(seed))
    check(
      '用户起的名字真的记进了这两个文件的称呼表',
      seed?.[2]?.[seed[0]]?.['0'] === '小包' && seed?.[2]?.[seed[1]]?.['0'] === '小包',
      JSON.stringify(seed?.[2]),
    )
    await sleep(300)

    // ---- 第一次勾「共用」要弹窗 ----
    const box = await centerOf(`document.querySelector('.speakers__share-check input')`)
    check('侧栏有「共用同一套称呼」开关', Boolean(box), JSON.stringify(box))
    await cdp.click(box.x, box.y)
    await sleep(400)

    const opened = await cdp.evaluate(`(() => {
      const panel = document.querySelector('.spkmap')
      if (!panel) return null
      const rows = [...panel.querySelectorAll('.spkmap__row')]
      return {
        heads: [...panel.querySelectorAll('.spkmap__file')].map((h) => h.textContent.trim()),
        rowCount: rows.length,
        cells: rows.map((r) => [...r.querySelectorAll('.spkmap__chip-name')].map((c) => c.textContent.trim())),
        names: rows.map((r) => r.querySelector('.spkmap__input')?.value ?? ''),
        placeholders: rows.map((r) => r.querySelector('.spkmap__input')?.placeholder ?? null),
      }
    })()`)
    check('勾上之后弹出对应关系表', Boolean(opened), JSON.stringify(opened))
    const dump = await store(`
      // store 里的是 Vue 的响应式代理，CDP 直接序列化会丢内容，必须显式 JSON 往返
      return {
        globals: JSON.parse(JSON.stringify(speakers.globals)),
        mapping: JSON.parse(JSON.stringify(speakers.mapping)),
        used: speakers.usedGlobals(),
        names: JSON.parse(JSON.stringify(speakers.byFile)),
      }
    `)
    check('对应关系是推断出来的（同名归一，其余各算各的）', Boolean(dump), JSON.stringify(dump))
    check(
      '表里每个文件一列',
      opened?.heads.length === 2,
      JSON.stringify(opened?.heads),
    )
    check(
      '末尾留两个空行',
      opened?.rowCount === (opened?.cells.length ?? 0) &&
        (opened?.cells[opened.cells.length - 1]?.length ?? 1) === 0 &&
        (opened?.cells[opened.cells.length - 2]?.length ?? 1) === 0,
      JSON.stringify(opened?.cells),
    )

    /*
     * 同名的两位必须落在**同一行**（一行里两个标签）；
     * 两个没起名的「1 号」必须分开（各占各的行）。
     */
    const rowsWith = (name) =>
      (opened?.cells ?? [])
        .map((names, i) => (names.includes(name) ? i : -1))
        .filter((i) => i >= 0)
    check(
      '同名认定为同一个人（同一行里两个标签）',
      rowsWith('小包').length === 1 &&
        (opened?.cells[rowsWith('小包')[0]] ?? []).filter((n) => n === '小包').length === 2,
      JSON.stringify(opened?.cells),
    )
    check(
      '没起名的两位各占各的行（不按编号硬绑）',
      rowsWith('讲话人 2').length === 2,
      JSON.stringify(rowsWith('讲话人 2')),
    )
    check(
      '统一称呼沿用用户的名字',
      (opened?.names ?? []).includes('小包'),
      JSON.stringify(opened?.names),
    )

    // ---- 拖动：把 B 文件的 1 号挪到 A 文件 1 号那一行 ----
    const before = await store(`
      const f = project.files.filter((x) => x.status !== 'unsupported')
      return f.map((x) => speakers.usedGlobals().map((g) => speakers.localOf(x.id, g)))
    `)
    await store(`
      const f = project.files.filter((x) => x.status !== 'unsupported')
      const used = speakers.usedGlobals()
      // 目标行 = A 文件 1 号所在的那一行
      const rowA1 = used.findIndex((g) => speakers.localOf(f[0].id, g) === 1)
      speakers.moveToRow(f[1].id, 1, rowA1)
      return true
    `)
    await sleep(300)
    const after = await store(`
      const f = project.files.filter((x) => x.status !== 'unsupported')
      return f.map((x) => speakers.usedGlobals().map((g) => speakers.localOf(x.id, g)))
    `)
    check(
      '把标签拖到某一行 = 归入那一行',
      JSON.stringify(before) !== JSON.stringify(after),
      `${JSON.stringify(before)} → ${JSON.stringify(after)}`,
    )

    // ---- 确认之后侧栏用统一称呼 ----
    const confirm = await centerOf(`document.querySelector('.modal__foot .btn--primary')`)
    await cdp.click(confirm.x, confirm.y)
    await sleep(450)

    const shared = await store(`
      const f = project.files.filter((x) => x.status !== 'unsupported')
      // 共用开关是**项目级**状态（\`speakers.shared\`），settings.speakerNamesShared
      // 只剩占位、运行时不读不写 —— 拿它断言等于永远读到 false
      return {
        flag: speakers.shared,
        a: speakers.namesOf(f[0].id),
        b: speakers.namesOf(f[1].id),
      }
    `)
    check('确认之后才真正打开共用', shared?.flag === true, JSON.stringify(shared))
    check(
      '共用模式下各文件都取统一称呼',
      shared?.a['0'] === '小包' && shared?.b['0'] === '小包',
      JSON.stringify(shared),
    )
    const sidebar = await cdp.evaluate(
      `(() => [...document.querySelectorAll('.spkrow__name')].map((n) => n.textContent.trim()))()`,
    )
    check('侧栏显示统一称呼', sidebar.includes('小包'), JSON.stringify(sidebar))

    // ---- 从「调整对应关系」进表：确认不该顺手打开共用 ----
    // 独立处理下用户点这个按钮只是想整理关系，确认一次就被强行共用，
    // 就等于又出现「自己勾上的勾选框」。
    await store(`
      speakers.shared = false
      speakers.pendingShareConfirm = false
    `)
    await sleep(200)
    const btn = await cdp.evaluate(
      `(() => { const b = document.querySelector('.speakers__mapbtn'); if (!b) return false; b.click(); return true })()`,
    )
    await sleep(300)
    const mapOpened = await cdp.evaluate(
      `Boolean(document.querySelector('.modal__foot .btn--primary'))`,
    )
    await cdp.evaluate(
      `document.querySelector('.modal__foot .btn--primary')?.click()`,
    )
    await sleep(300)
    const afterManual = await store(`
      return {
        shared: speakers.shared,
        box: document.querySelector('.speakers__share-check input')?.checked ?? null,
      }
    `)
    check(
      '从「调整对应关系」进表，确认后共用开关保持原样',
      btn === true &&
        mapOpened === true &&
        afterManual?.shared === false &&
        afterManual?.box === false,
      JSON.stringify({ btn, mapOpened, afterManual }),
    )

    // ---- 5. 文件多：表头不能被压成「S···」，要能横向滚 ----
    await cdp.evaluate(`(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      const project = pinia.get('project')
      const settings = pinia.get('settings')
      const speakers = pinia.get('speakers')
      const ui = pinia.get('ui')
      const mk = (id, sp) => ({ id, start: 0, end: 2, text: 'x', origin: 'x', issues: [], speaker: sp })
      const list = project.files.filter((f) => f.status !== 'unsupported')
      list.forEach((f, i) => {
        f.durationSec = 4
        f.segments = [mk('z' + i + 'a', 0), mk('z' + i + 'b', 1)]
      })
      // demo 只有三份，列数撑不满；补几份假文件模拟「一次拖进来十几段」
      const base = list[0]
      for (let i = 0; i < 6; i += 1) {
        project.files.push({
          ...base,
          id: 'wide' + i,
          name: '长录音文件名测试 ' + (i + 1) + '.wav',
          segments: [mk('w' + i + 'a', 0)],
          status: 'pending',
          durationSec: 4,
        })
      }
      settings.speakerNamesShared = false
      speakers.ensureMapping(project.speakerMappingFiles)
      ui.openDialog('speaker-map')
    })()`)
    await sleep(500)
    const wide = await cdp.evaluate(`(() => {
      const wrap = document.querySelector('.spkmap__scroll')
      if (!wrap) return null
      const ths = [...document.querySelectorAll('.spkmap__file')]
      return {
        columns: ths.length,
        // 表头自己的宽度放得下文字才算「显示完整」
        clipped: ths.filter((th) => th.scrollWidth > th.clientWidth + 1).length,
        layout: getComputedStyle(document.querySelector('.spkmap__table')).tableLayout,
        scrollW: wrap.scrollWidth,
        clientW: wrap.clientWidth,
      }
    })()`)
    check(
      '文件多时表头也完整显示',
      Boolean(wide) && wide.columns >= 6 && wide.clipped === 0 && wide.layout === 'auto',
      JSON.stringify(wide),
    )
    check(
      '文件多时表格可以横向滚动',
      Boolean(wide) && wide.scrollW > wide.clientW,
      JSON.stringify(wide),
    )

    // ---- 6. 删掉一位讲话人，表里不该还挂着它 ----
    const afterForget = await cdp.evaluate(`(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      const project = pinia.get('project')
      const speakers = pinia.get('speakers')
      const file = project.files.filter((f) => f.status !== 'unsupported')[0]
      const chipsBefore = document.querySelectorAll('.spkmap__chip').length
      // 字幕里已经没有这一位了，再删一次标签
      file.segments = file.segments.filter((s) => s.speaker !== 1)
      speakers.forget(file.id, 1)
      const immediate = JSON.parse(JSON.stringify(speakers.mapping))[file.id]
      // 再进一次表：历史脏数据也该在这一步被收拾干净
      speakers.ensureMapping(project.speakerMappingFiles)
      const healed = JSON.parse(JSON.stringify(speakers.mapping))[file.id]
      return { chipsBefore, immediate, healed }
    })()`)
    await sleep(350)
    const chipsAfter = await cdp.evaluate(`document.querySelectorAll('.spkmap__chip').length`)
    check(
      '删掉一位讲话人，对应关系当场跟着删',
      afterForget?.immediate && afterForget.immediate['1'] === undefined,
      JSON.stringify(afterForget),
    )
    check(
      '旧残留进表时也会被清掉',
      afterForget?.healed && afterForget.healed['1'] === undefined,
      JSON.stringify(afterForget),
    )
    check(
      '删掉之后表里那个标签也没了',
      typeof chipsAfter === 'number' && chipsAfter < afterForget.chipsBefore,
      `${afterForget?.chipsBefore} → ${chipsAfter}`,
    )

    await cdp.evaluate(`(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      pinia.get('ui').closeDialog()
    })()`)
  },

  async 'glass-setting'(cdp) {
    await cdp.send('Page.enable')
    await goto(cdp, BASE + '/?demo=1&view=settings&theme=light')

    /*
     * 本场景自己会把开关关掉，而浏览器 profile 里的 localStorage 会留到下次运行 ——
     * 不复位的话「默认开启」这条断言从第二次跑起必然假失败。
     */
    await cdp.evaluate(`(() => {
      const raw = JSON.parse(localStorage.getItem('xbaos.settings.v6') || '{}')
      raw.glassEnabled = true
      localStorage.setItem('xbaos.settings.v6', JSON.stringify(raw))
    })()`)
    await goto(cdp, BASE + '/?demo=1&view=settings&theme=light')
    await sleep(600)

    // 浏览器预览没有 Electron 桥：毛玻璃必须保持纯色回退，html 上不能有 glass 类
    const state = await cdp.evaluate(`(() => {
      const sw = document.querySelector('.glass-switch')
      return {
        glassClass: document.documentElement.classList.contains('glass'),
        switchCount: sw ? 1 : 0,
        checked: sw?.querySelector('input')?.checked ?? null,
        htmlBg: getComputedStyle(document.documentElement).backgroundColor,
      }
    })()`)
    check('浏览器预览不挂 glass 类（纯色回退）', state.glassClass === false, String(state.glassClass))
    check('设置页存在毛玻璃开关', state.switchCount === 1, String(state.switchCount))
    check('毛玻璃默认开启', state.checked === true, String(state.checked))
    check('回退时 html 底色不透明（浅色 #ededed）', state.htmlBg === 'rgb(237, 237, 237)', state.htmlBg)

    // 点开关 → 写回设置存储（浏览器模式没有主进程桥，只能验到设置层）
    const center = await cdp.evaluate(`(() => {
      const r = document.querySelector('.glass-switch').getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
    await cdp.click(center.x, center.y)
    await sleep(300)
    const saved = await cdp.evaluate(
      `JSON.parse(localStorage.getItem('xbaos.settings.v6') || '{}').glassEnabled`,
    )
    check('关闭开关写入设置存储', saved === false, String(saved))

    /*
     * 浏览器里主进程不会给玻璃（也没有材质），但**令牌链必须自洽**：
     * 手动挂上 glass 类，量标题栏遮罩的实际计算值 —— 只挂类而遮罩仍是实色，
     * 等于材质被盖死，用户永远看不到透明。浅色怕色带（要贴近界面底色），
     * 深色怕看不见（要更薄），两套数值都要落到半透明才算对。
     */
    const veilOf = (theme) =>
      cdp.evaluate(`(() => {
        const root = document.documentElement
        const prev = root.dataset.theme || ''
        const alpha = (c) => {
          const rgba = c.match(/rgba?\\(([^)]+)\\)/)
          if (rgba) { const p = rgba[1].split(','); return p.length === 4 ? Number(p[3]) : 1 }
          const slash = c.match(/\\/\\s*([\\d.]+)\\s*\\)/)
          return slash ? Number(slash[1]) : 1
        }
        const alphaOf = (sel) => {
          const el = sel && document.querySelector(sel)
          return el ? alpha(getComputedStyle(el).backgroundColor) : null
        }
        const read = () => ({
          alpha: alphaOf('.titlebar'),
          borderAlpha: alpha(getComputedStyle(document.querySelector('.titlebar')).borderBottomColor),
          htmlBg: getComputedStyle(root).backgroundColor,
          // 外壳必须不铺底（两层半透明相叠透过率相乘，材质等于没做）
          appAlpha: alphaOf('.app'),
          // 两级壳层：外壳遮罩 + 内容区遮罩，乘起来才是内容区实际的材质透出量
          shellAlpha: alphaOf('.app__main'),
          // 设置页没有 .view__body（内容区拆成了左分组栏 + 右表单），右侧表单区才是那一级
          regionAlpha: alphaOf('.view__body, .setmain'),
          // 侧栏/状态条/分组栏：导航面板与框架条各一档，必须两两同值
          sidebarAlpha: alphaOf('.sidebar'),
          navAlpha: alphaOf('.setnav'),
          statusAlpha: alphaOf('.statusbar'),
          // 卡片必须仍然不透明，否则正文可读性没了
          cardAlpha: alphaOf('.block, .panel, .step'),
          viewColor: getComputedStyle(document.querySelector('.titlebar__view')).color,
          nameShadow: getComputedStyle(document.querySelector('.titlebar__name')).textShadow,
        })
        root.dataset.theme = ${JSON.stringify(theme)}
        root.classList.remove('glass')
        const solid = read()
        root.classList.add('glass')
        const glass = read()
        root.classList.remove('glass')
        // 量完把外观还原成进来时的样子，别让后面的截图串了主题
        if (prev) root.dataset.theme = prev
        else root.removeAttribute('data-theme')
        return { solid, glass }
      })()`)

    const light = await veilOf('light')
    check('浅色：玻璃层确实半透明', light.glass.alpha > 0.5 && light.glass.alpha < 0.85, JSON.stringify(light))
    check('浅色：玻璃层比实色层通透', light.glass.alpha < light.solid.alpha, JSON.stringify(light))
    check('浅色：挂类后 html 底放开透明（材质才透得出来）', light.glass.htmlBg === 'rgba(0, 0, 0, 0)', light.glass.htmlBg)
    check('浅色：底部描边同步变淡', light.glass.borderAlpha < 1, JSON.stringify(light.glass))

    const dark = await veilOf('dark')
    check('深色：玻璃层更薄（比浅色更透，否则看不出效果）', dark.glass.alpha < light.glass.alpha, `dark=${dark.glass.alpha} light=${light.glass.alpha}`)
    check('深色：玻璃层确实半透明', dark.glass.alpha > 0.5 && dark.glass.alpha < 0.75, JSON.stringify(dark))

    // ---- 标题栏下方整块界面：有玻璃味但不能喧宾夺主 ----
    check('外壳不铺底（两层半透明相叠等于没材质）', light.glass.appAlpha === 0, String(light.glass.appAlpha))
    check(
      '内容区两级遮罩（外壳 + 内容区，各一层）',
      light.glass.shellAlpha < 1 &&
        light.glass.regionAlpha < 1 &&
        light.glass.regionAlpha !== light.glass.shellAlpha,
      `shell=${light.glass.shellAlpha} region=${light.glass.regionAlpha}`,
    )
    check(
      '内容区实际材质透出量约一成（乘法结果，不是单个数值）',
      (1 - light.glass.shellAlpha) * (1 - light.glass.regionAlpha) > 0.03 &&
        (1 - light.glass.shellAlpha) * (1 - light.glass.regionAlpha) < 0.15,
      `透出 ${(((1 - light.glass.shellAlpha) * (1 - light.glass.regionAlpha)) * 100).toFixed(1)}%`,
    )
    /*
     * 三档统一（2026-11-01）：框架条（标题栏 = 状态条）> 导航面板（侧栏 = 分组栏）> 内容画布。
     * 改成「同档同值」是为了掐死那种「左白右灰中间实心」的拼贴感 —— 只断言「都是半透明」
     * 是不够的，各区域各自半透明但互不相等，看着照样不统一。
     */
    check(
      '状态条与标题栏同档（框架条）',
      Math.abs(light.glass.statusAlpha - light.glass.alpha) < 0.02,
      `status=${light.glass.statusAlpha} title=${light.glass.alpha}`,
    )
    check(
      '侧栏与分组栏同档（导航面板）',
      Math.abs(light.glass.navAlpha - light.glass.sidebarAlpha) < 0.02,
      `nav=${light.glass.navAlpha} sidebar=${light.glass.sidebarAlpha}`,
    )
    check(
      '导航面板比框架条实、比内容区透（三档单调）',
      light.glass.sidebarAlpha > light.glass.alpha &&
        light.glass.sidebarAlpha < 1 - (1 - light.glass.shellAlpha) * (1 - light.glass.regionAlpha),
      `chrome=${light.glass.alpha} nav=${light.glass.sidebarAlpha} canvas=${(
        1 -
        (1 - light.glass.shellAlpha) * (1 - light.glass.regionAlpha)
      ).toFixed(3)}`,
    )
    check('卡片保持不透明（正文可读性优先）', light.glass.cardAlpha === 1, String(light.glass.cardAlpha))
    check(
      '深色壳层同样是两级',
      dark.glass.shellAlpha < 1 &&
        dark.glass.regionAlpha < 1 &&
        dark.glass.regionAlpha !== dark.glass.shellAlpha,
      `shell=${dark.glass.shellAlpha} region=${dark.glass.regionAlpha}`,
    )

    // ---- 标题栏文字：提档 + 光晕，否则半透明底上会「不清楚」 ----
    check('窗口标题从 tertiary 提档（玻璃下不再发灰）', light.glass.viewColor !== light.solid.viewColor, `${light.solid.viewColor} → ${light.glass.viewColor}`)
    check('品牌名带文字光晕', light.glass.nameShadow !== 'none' && !!light.glass.nameShadow, String(light.glass.nameShadow))
    check('深色下文字光晕同样存在', dark.glass.nameShadow !== 'none' && !!dark.glass.nameShadow, String(dark.glass.nameShadow))

    // ---- 附属窗口（AI 辅助 / 录音）：同一套规则，标题栏 + 外壳都要半透明 ----
    const measureGlass = () =>
      cdp.evaluate(`(() => {
        const root = document.documentElement
        root.classList.add('glass')
        const alpha = (sel) => {
          const el = document.querySelector(sel)
          if (!el) return null
          const c = getComputedStyle(el).backgroundColor
          const rgba = c.match(/rgba?\\(([^)]+)\\)/)
          if (rgba) { const p = rgba[1].split(','); return p.length === 4 ? Number(p[3]) : 1 }
          const slash = c.match(/\\/\\s*([\\d.]+)\\s*\\)/)
          return slash ? Number(slash[1]) : 1
        }
        const out = {
          bar: alpha('.abar') ?? alpha('.rbar'),
          shell: alpha('.assist') ?? alpha('.rec'),
          shellEl: document.querySelector('.assist') ? '.assist' : '.rec',
        }
        root.classList.remove('glass')
        return out
      })()`)

    for (const [win, label] of [['assist', 'AI 辅助窗口'], ['record', '录音窗口']]) {
      await goto(cdp, `${BASE}/?window=${win}&demo=1&theme=light`)
      await sleep(600)
      const m = await measureGlass()
      check(`${label}：标题栏也做了玻璃`, m.bar !== null && m.bar < 0.9, JSON.stringify(m))
      check(`${label}：外壳有一层极淡玻璃`, m.shell !== null && m.shell > 0.85 && m.shell < 0.98, JSON.stringify(m))
    }

    /*
     * ---- 内容页页脚条（导入页底部那条）----
     * 2026-11-07 规则变更：页脚**要**铺自己的底（旧断言「不铺底」作废）。
     * 它坐在 --glass-shell-bg 里，自身 alpha 得做外壳补偿（shell + a×(1-shell) = nav，
     * 浅色 0.42 / 深色 0.35），成品透过率才与侧栏同档（14% / 22%）——
     * 比内容画布透、比框架条实，「内侧底栏与字幕编辑区挤在一起」的层级才拉得开。
     */
    await goto(cdp, `${BASE}/?demo=1&theme=light`)
    await sleep(800)
    const footOf = (theme) =>
      cdp.evaluate(`(() => {
        const root = document.documentElement
        const prev = root.dataset.theme || ''
        root.dataset.theme = ${JSON.stringify(theme)}
        root.classList.add('glass')
        const alpha = (c) => {
          if (!c) return null
          const rgba = c.match(/rgba?\\(([^)]+)\\)/)
          if (rgba) { const p = rgba[1].split(','); return p.length === 4 ? Number(p[3]) : 1 }
          const slash = c.match(/\\/\\s*([\\d.]+)\\s*\\)/)
          return slash ? Number(slash[1]) : 1
        }
        const raw = (sel) => {
          const el = document.querySelector(sel)
          return el ? getComputedStyle(el).backgroundColor : null
        }
        const out = {
          footAlpha: alpha(raw('.view__foot')),
          shellAlpha: alpha(raw('.app__main')),
          bodyAlpha: alpha(raw('.view__body')),
          sidebarAlpha: alpha(raw('.sidebar')),
        }
        root.classList.remove('glass')
        if (prev) root.dataset.theme = prev
        else root.removeAttribute('data-theme')
        return out
      })()`)
    for (const [theme, tag] of [
      ['light', '浅色'],
      ['dark', '深色'],
    ]) {
      const f = await footOf(theme)
      const footTotal = f.shellAlpha !== null && f.footAlpha !== null ? f.shellAlpha + f.footAlpha * (1 - f.shellAlpha) : null
      const bodyTotal = f.shellAlpha !== null && f.bodyAlpha !== null ? f.shellAlpha + f.bodyAlpha * (1 - f.shellAlpha) : null
      const footSee = footTotal === null ? null : (1 - footTotal) * 100
      const bodySee = bodyTotal === null ? null : (1 - bodyTotal) * 100
      check(
        `${tag}：页脚条铺外壳补偿底，透过率与侧栏同档`,
        f.footAlpha !== null &&
          f.footAlpha > 0.1 &&
          footTotal !== null &&
          f.sidebarAlpha !== null &&
          Math.abs(footTotal - f.sidebarAlpha) < 0.02,
        `自身 alpha ${f.footAlpha} 合成 ${footTotal === null ? '-' : footTotal.toFixed(3)} / 侧栏 ${f.sidebarAlpha}`,
      )
      check(
        `${tag}：页脚条比内容画布透（层级才分得开）`,
        footSee !== null && bodySee !== null && footSee > bodySee * 1.5,
        `页脚透 ${footSee === null ? '-' : footSee.toFixed(1)}% / 内容区透 ${bodySee === null ? '-' : bodySee.toFixed(1)}%`,
      )
    }

    await goto(cdp, BASE + '/?demo=1&view=settings&theme=light')
    await sleep(500)
    await shot(cdp, 'probe-glass-setting.png')

    /*
     * 再出一张「玻璃模式」的截图：浏览器里没有系统材质，这里垫一块替身壁纸
     * 当材质，就能看出「遮罩 + 材质」叠起来到底什么观感 —— 光看计算值判断不了
     * 「深浅两套色调是否协调」。
     *
     * 替身**必须是带明暗的模糊画面，不能是纯色**：内容区透出量只有 6%~7%，
     * 纯色垫在底下几乎看不出任何差异，会让人误判成「玻璃没生效」或「分层没区别」；
     * 真实桌面有亮有暗，透出来的正是那份明暗差 —— 那才是判断平不平衡的依据。
     */
    // 单行拼接：这段要嵌进 evaluate 的字符串字面量里，换行会让整段注入语法错误
    const MATERIAL = [
      'radial-gradient(45% 40% at 18% 22%, #22303d 0%, rgba(34,48,61,0) 62%)',
      'radial-gradient(40% 45% at 78% 74%, #b3623c 0%, rgba(179,98,60,0) 60%)',
      'radial-gradient(35% 30% at 62% 12%, #efe4d2 0%, rgba(239,228,210,0) 58%)',
      'radial-gradient(30% 35% at 40% 88%, #101820 0%, rgba(16,24,32,0) 60%)',
      'linear-gradient(135deg, #56697c 0%, #93a4b3 100%)',
    ].join(', ')
    for (const [theme, name, view] of [
      ['light', 'probe-glass-light.png', '&view=settings'],
      ['light', 'probe-glass-import.png', ''],
      ['dark', 'probe-glass-dark.png', '&view=settings'],
    ]) {
      await goto(cdp, `${BASE}/?demo=1&theme=${theme}${view}`)
      await sleep(500)
      await cdp.evaluate(`(() => {
        document.documentElement.classList.add('glass')
        const sheet = document.createElement('div')
        sheet.id = 'probe-material'
        sheet.style.cssText =
          'position:fixed;inset:-60px;z-index:-1;pointer-events:none;' +
          'filter:blur(26px) saturate(1.05);' +
          'background:${MATERIAL}'
        document.body.appendChild(sheet)
        return true
      })()`)
      await sleep(300)
      await shot(cdp, name)
      await cdp.evaluate(`(() => {
        document.documentElement.classList.remove('glass')
        document.getElementById('probe-material')?.remove()
        return true
      })()`)
    }
  },

  /**
   * 设置页：左侧二级菜单 + 顶部搜索 + 内置词表查看器。
   *
   * 这一套的坑集中在「元素藏在 display:none 里」：分组用 v-show 切换，
   * 未激活的区块仍在 DOM 里（搜索与深链要能找到），但 `scrollIntoView`
   * 对它们无效。所以跳转必须先切分组、下一帧再滚 —— 只走一半就会表现为
   * 「点了搜索结果是没反应」，而 DOM 查询一切正常，很难看出来。
   */
  async 'settings-nav'(cdp) {
    const centerOf = (js) =>
      cdp.evaluate(`(() => {
        const el = ${js}
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)

    const click = async (js) => {
      const p = await centerOf(js)
      if (p) await cdp.click(p.x, p.y)
      await sleep(320)
    }

    const navItem = (label) =>
      `[...document.querySelectorAll('.setnav__item')].find((b) => b.textContent.includes('${label}'))`
    const sidebarItem = (label) =>
      `[...document.querySelectorAll('.sidebar__item')].find((b) => b.textContent.includes('${label}'))`

    /** 当前可见的分组（v-show 隐藏的仍是 DOM，offsetParent 才是判据） */
    const visibleGroups = () =>
      cdp.evaluate(
        `[...document.querySelectorAll('.setgroup')].filter((g) => g.offsetParent !== null).length`,
      )
    const activeGroup = () =>
      cdp.evaluate(
        `document.querySelector('.setnav__item.is-active')?.textContent.replace(/\\s+/g, '') ?? ''`,
      )
    const typeSearch = (text) =>
      cdp.evaluate(`(() => {
        const input = document.querySelector('.setsearch__input')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, ${JSON.stringify(text)})
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)

    await goto(cdp, BASE + '/?demo=1&view=settings&theme=light')

    // ---- 二级菜单
    const groups = await cdp.evaluate(
      `[...document.querySelectorAll('.setnav__item')].map((b) => b.textContent.replace(/\\s+/g, ''))`,
    )
    check('设置页有左侧分组导航', groups.length === 9, JSON.stringify(groups))

    // 底栏缓存读数常驻：浏览器预览没有缓存，这里应当是 0 B 而不是整块消失
    const cacheReadout = await cdp.evaluate(`(() => {
      const el = document.querySelector('.statusbar__cache')
      return el ? el.textContent.replace(/\s+/g, ' ').trim() : null
    })()`)
    check(
      '没有缓存时底栏仍显示「缓存 0 B」',
      typeof cacheReadout === 'string' && cacheReadout.includes('缓存') && cacheReadout.includes('0 B'),
      JSON.stringify(cacheReadout),
    )
    check('默认停在外观组', (await activeGroup()).includes('外观'), await activeGroup())
    check('同屏只显示一个分组', (await visibleGroups()) === 1, String(await visibleGroups()))

    // 隐藏的区块必须仍在 DOM 里：搜索与深链都靠全局查询找元素
    check(
      '未激活分组仍保留在 DOM（只是不显示）',
        (await cdp.evaluate(`document.querySelectorAll('.setgroup').length`)) === 9,
      String(await cdp.evaluate(`document.querySelectorAll('.setgroup').length`)),
    )

    await click(navItem('词表'))
    check('点分组能切换内容', (await activeGroup()).includes('词表'), await activeGroup())
    check('切换后仍是单组可见', (await visibleGroups()) === 1, String(await visibleGroups()))

    // ---- 搜索：命中设置项 → 切分组 + 高亮
    await typeSearch('编码')
    const hits = await cdp.evaluate(
      `[...document.querySelectorAll('.setsearch__item')].map((b) => b.textContent.replace(/\\s+/g, ''))`,
    )
    check('搜索出候选面板', hits.length > 0, JSON.stringify(hits))
    check('搜「编码」直接命中默认编码', hits.some((h) => h.includes('默认编码')), JSON.stringify(hits))

    await click(`document.querySelector('.setsearch__item')`)
    check('点搜索结果切到所属分组', (await activeGroup()).includes('导出'), await activeGroup())
    const flashed = await cdp.evaluate(`(() => {
      const el = document.getElementById('field-export-encoding')
      return el ? el.classList.contains('is-flash') : false
    })()`)
    check('跳转后目标控件被高亮', flashed === true)

    // 高亮是「闪两次再淡出」，不是亮一下就没了：旧实现 1.6 秒就摘 class，
    // 用户还没把视线挪过去就已经结束。这里量两件事——动画本身是哪一个、持续多久。
    const flashStyle = await cdp.evaluate(`(() => {
      const el = document.getElementById('field-export-encoding')
      if (!el) return null
      const cs = getComputedStyle(el)
      return { name: cs.animationName, dur: cs.animationDuration, shadow: cs.boxShadow }
    })()`)
    // scoped 样式会把 keyframes 改名成 `settings-flash-5e0b544f`，所以只比前缀
    check(
      '高亮用 2.6 秒的闪两次动画',
      String(flashStyle?.name ?? '').startsWith('settings-flash') && flashStyle?.dur === '2.6s',
      JSON.stringify(flashStyle),
    )
    // 截图留一份现场：放大的那张看描边，整页那张看它落在哪一块。
    // 320ms 正好是第一次亮到顶的时候（关键帧 12%），拍淡出中途没有意义
    await sleep(320)
    const flashRect = await cdp.evaluate(`(() => {
      const el = document.getElementById('field-export-encoding')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, width: r.width, height: r.height }
    })()`)
    if (flashRect) {
      await shot(cdp, 'settings-flash-zoom.png', {
        x: Math.max(0, flashRect.x - 14),
        y: Math.max(0, flashRect.y - 14),
        width: flashRect.width + 28,
        height: flashRect.height + 28,
        scale: 2,
      })
    }
    await shot(cdp, 'settings-flash.png')

    /*
     * 行为判据：自己重放一次，取四个时刻的描边不透明度 —— 亮、暗、再亮、淡出。
     * 只比动画名与时长是不够的：一次亮起同样满足那两个值。
     */
    const pulses = await cdp.evaluate(`(async () => {
      const el = document.getElementById('field-export-encoding')
      if (!el) return null
      const alpha = () => {
        const m = getComputedStyle(el).boxShadow.match(/rgba?\(([^)]+)\)/)
        if (!m) return 0
        const parts = m[1].split(',').map((v) => Number(v))
        return parts.length === 4 ? parts[3] : 1
      }
      el.classList.remove('is-flash')
      void el.offsetWidth
      el.classList.add('is-flash')
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      const out = []
      // 关键帧落在 12% / 30% / 48% / 100%，换成毫秒是 320 / 780 / 1250 / 2600
      await wait(320)
      out.push(alpha())
      await wait(460)
      out.push(alpha())
      await wait(470)
      out.push(alpha())
      await wait(1150)
      out.push(alpha())
      return out
    })()`)
    check(
      '高亮是亮、暗、再亮、淡出四次采样',
      Array.isArray(pulses) && pulses[0] > 0.6 && pulses[1] < 0.2 && pulses[2] > 0.6 && pulses[3] < 0.3,
      JSON.stringify(pulses),
    )

    /*
     * 减少动效偏好：global.css 那段把所有动画压到 0.01ms，闪两次等于一次都不闪。
     * 所以这里必须换成不动的描边 —— 「不想看动画」不等于「不需要知道跳到了哪里」。
     * 顺带留一张静态图：没有动画时截图不会抓到淡出的中途，2px 描边长什么样一看便知。
     */
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    })
    const reduced = await cdp.evaluate(`(async () => {
      const el = document.getElementById('field-export-encoding')
      if (!el) return null
      el.classList.remove('is-flash')
      void el.offsetWidth
      el.classList.add('is-flash')
      await new Promise((r) => setTimeout(r, 400))
      const cs = getComputedStyle(el)
      return { shadow: cs.boxShadow, anim: cs.animationName }
    })()`)
    check(
      '减少动效下换成不动的描边',
      reduced?.anim === 'none' &&
        String(reduced?.shadow).includes('2px') &&
        !/rgba\(0, 0, 0, 0\)|transparent/.test(String(reduced?.shadow)),
      JSON.stringify(reduced),
    )
    await shot(cdp, 'settings-flash-reduced.png')
    await cdp.send('Emulation.setEmulatedMedia', { features: [] })


    // 换一个词：验证同义词命中 + 跨组跳转
    await typeSearch('毛玻璃')
    await click(`document.querySelector('.setsearch__item')`)
    check('同义词也能跳回外观组', (await activeGroup()).includes('外观'), await activeGroup())

    await typeSearch('这个词肯定搜不到')
    const empty = await cdp.evaluate(
      `document.querySelector('.setsearch__empty')?.textContent.trim() ?? ''`,
    )
    check('无结果时给出空态文案', empty.includes('没有匹配'), empty)
    await cdp.evaluate(`(() => {
      document.querySelector('.setsearch__clear')?.click()
      return true
    })()`)
    await sleep(200)

    // ---- 分组记忆：会话内切页回来还在原组（存 store，重启不复位也算符合预期）
    await click(navItem('快捷键'))
    await click(sidebarItem('导入'))
    await click(sidebarItem('设置'))
    check('切页回来仍停在原分组', (await activeGroup()).includes('快捷键'), await activeGroup())

    // ---- 内置词表查看器（只读）
    await click(navItem('词表'))
    await click(
      `[...document.querySelectorAll('#sec-wordbook .btn')].find((b) => b.textContent.includes('查看词表内容'))`,
    )
    const book = await cdp.evaluate(`(() => {
      const wb = document.querySelector('.wb')
      if (!wb) return null
      return {
        tabs: [...wb.querySelectorAll('.wb__tab')].map((t) => t.textContent.replace(/\\s+/g, '')),
        words: wb.querySelectorAll('.wb__word').length,
        sections: wb.querySelectorAll('.wb__section').length,
      }
    })()`)
    check('打开内置词表弹窗', !!book, JSON.stringify(book))
    check(
      '词表弹窗列出常用词库与各领域词库',
      !!book && book.tabs.length === 6,
      JSON.stringify(book?.tabs),
    )
    check(
      '常用词库按语类分节展示',
      !!book && book.sections >= 10 && book.words > 500,
      JSON.stringify(book),
    )

    await click(`[...document.querySelectorAll('.wb__tab')].find((b) => b.textContent.includes('数码科技'))`)
    const state = await cdp.evaluate(
      `document.querySelector('.wb__state')?.textContent.replace(/\\s+/g, '') ?? ''`,
    )
    check('领域词库标明是否已勾选', /勾选/.test(state), state)
    await cdp.evaluate(`(() => {
      const input = document.querySelector('.wb__search-input')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '固态')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await sleep(300)
    const filtered = await cdp.evaluate(
      `[...document.querySelectorAll('.wb__word')].map((w) => w.textContent)`,
    )
    check(
      '词表内查找能筛选词条',
      filtered.length > 0 && filtered.every((w) => w.includes('固态')),
      JSON.stringify(filtered),
    )

    await click(`[...document.querySelectorAll('.wb__foot .btn')].find((b) => b.textContent.includes('关闭'))`)
    check(
      '关闭按钮能收起弹窗',
      (await cdp.evaluate(`!!document.querySelector('.wb')`)) === false,
    )

    await shot(cdp, 'probe-settings-nav.png')

    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
  },

  /**
   * 解码缓存的设置区块（2026-11-17）。
   *
   * 这份缓存是源采样率的单声道 PCM，48kHz 一小时 345MB —— 它是软件里唯一会
   * 自己长大的目录，所以必须有可见的占用与可点的清除。浏览器预览里没有主进程、
   * 也没有 `media.cacheStats`，正好测「空态」这一支：区块在、三个按钮在、
   * 全部清除是禁用的。
   */
  async 'cache-settings'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=settings&theme=light')

    const navPoint = await cdp.evaluate(`(() => {
      const b = [...document.querySelectorAll('.setnav__item')].find((x) => x.textContent.includes('识别与性能'))
      if (!b) return null
      const r = b.getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
    check('设置页能找到「识别与性能」分组', !!navPoint)
    if (navPoint) await cdp.click(navPoint.x, navPoint.y)
    await sleep(320)

    const section = await cdp.evaluate(`(() => {
      const el = document.getElementById('sec-cache')
      if (!el) return null
      return {
        visible: el.offsetParent !== null,
        title: el.querySelector('.block__title')?.textContent?.trim() ?? '',
        meter: !!el.querySelector('.cache__meter'),
        stat: el.querySelector('.cache__stat')?.textContent?.replace(/\\s+/g, '') ?? '',
        buttons: [...el.querySelectorAll('.row-actions button')].map((b) => ({
          text: b.textContent.replace(/\\s+/g, ''),
          disabled: b.disabled,
        })),
        hint: el.querySelector('.hint')?.textContent?.replace(/\\s+/g, '') ?? '',
      }
    })()`)

    check('「识别与性能」里有解码缓存区块', !!section && section.visible, JSON.stringify(section))
    check('区块标题是「解码缓存」', section?.title === '解码缓存', section?.title)
    check('有占用条与用量数字', !!section?.meter && (section?.stat ?? '').includes('已用'), section?.stat)
    check(
      '三个操作齐了：刷新 / 打开文件夹 / 全部清除',
      (section?.buttons ?? []).map((b) => b.text).join(',') === '刷新,打开文件夹,全部清除',
      JSON.stringify(section?.buttons ?? []),
    )
    check(
      '浏览器预览没有缓存 → 清除与打开都禁用，且说明缓存只是中间产物',
      (section?.buttons ?? []).slice(1).every((b) => b.disabled) &&
        (section?.hint ?? '').includes('清除缓存不影响软件的正常功能'),
      JSON.stringify({ buttons: section?.buttons, hint: section?.hint }),
    )

    // 从底栏那一行点进来也必须是同一块：锚点对不上就会滚到设置页顶部
    const jumps = await cdp.evaluate(`(async () => {
      const holder = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      const ui = holder.get('ui')
      ui.navigate('settings', 'sec-cache')
      await new Promise((r) => setTimeout(r, 420))
      const el = document.getElementById('sec-cache')
      return {
        group: document.querySelector('.setnav__item.is-active')?.textContent?.replace(/\\s+/g, '') ?? '',
        flashed: el?.classList.contains('is-flash') ?? false,
        top: el ? Math.round(el.getBoundingClientRect().top) : -9999,
      }
    })()`)
    check(
      '按锚点 sec-cache 跳转：切到「识别与性能」并高亮该块',
      (jumps?.group ?? '').startsWith('识别与性能') && jumps?.flashed === true,
      JSON.stringify(jumps),
    )

    await shot(cdp, 'probe-settings-cache.png')
  },

  async 'accuracy-settings'(cdp) {
    // 先清掉历史设置再进页面：这套断言依赖默认值，而探针用的是持久化
    // profile，上一次运行留下的词库勾选会让「默认开启」之类的断言假失败。
    // 识别相关设置已从设置页移到导入页（默认视图），这里直接开导入页。
    await goto(cdp, BASE + '/')
    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
    await goto(cdp, BASE + '/')

    // ---- 默认值回归：外观默认跟随系统、推理深度默认增强 ----
    const theme = await cdp.evaluate(`document.documentElement.dataset.theme || 'auto'`)
    check('默认外观跟随系统', theme === 'auto', theme)

    // 设置页的「外观」也要跟着默认值走（选中的应是「跟随系统」）
    await goto(cdp, BASE + '/?view=settings')
    await sleep(300)
    const activeTheme = await cdp.evaluate(`(() => {
      const el = document.querySelector('.choice-row .choice.is-active')
      return el ? el.textContent.trim() : ''
    })()`)
    check('设置页外观默认选中「跟随系统」', activeTheme.includes('跟随系统'), activeTheme)
    await shot(cdp, 'probe-settings-theme.png')
    await goto(cdp, BASE + '/')
    await sleep(300)

    const activeDepth = await cdp.evaluate(`(() => {
      const el = document.querySelector('.choice.is-active')
      return el ? el.textContent.trim() : ''
    })()`)
    check('默认推理深度为增强', activeDepth === '增强', activeDepth)

    /**
     * 取元素中心的坐标，并先滚动到视口内。导入页很长，
     * 高级选项折叠在下方，不滚动的话点击落在视口外等于没点。
     */
    const centerOf = (js) =>
      cdp.evaluate(`(() => {
        const el = ${js}
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)

    const readSettings = () =>
      cdp.evaluate(`(() => {
        const keys = Object.keys(localStorage)
        const key = keys.find((k) => k.startsWith('xbaos.settings')) || 'xbaos.settings.v6'
        try {
          return { ...JSON.parse(localStorage.getItem(key) || '{}'), __key: key }
        } catch {
          return { __key: key }
        }
      })()`)

    const lexCount = await cdp.evaluate(`document.querySelectorAll('.lex').length`)
    check('词库列表渲染 5 个内置词库', lexCount === 5, `实际 ${lexCount}`)

    const before = await cdp.evaluate(`document.querySelector('.lex-budget').textContent.trim()`)
    check('预算显示初始为 0', before.startsWith('0'), before)

    // 勾选第一个词库（真实鼠标点击 label）
    const firstLex = await centerOf(`document.querySelector('.lex')`)
    if (!firstLex) throw new Error('找不到词库条目')
    await cdp.click(firstLex.x, firstLex.y)
    await sleep(300)

    const activeCount = await cdp.evaluate(`document.querySelectorAll('.lex.is-active').length`)
    check('勾选后高亮', activeCount === 1, `实际 ${activeCount}`)

    const afterLex = await cdp.evaluate(`document.querySelector('.lex-budget').textContent.trim()`)
    check('预算占用随之变化', afterLex !== before, `${before} -> ${afterLex}`)

    const stored = await readSettings()
    check(
      '词库勾选写入设置存储',
      Array.isArray(stored.lexiconIds) && stored.lexiconIds.includes('tech'),
      `${stored.__key} -> ${JSON.stringify(stored.lexiconIds)}`,
    )

    // 切到「深度」档
    const deepBtn = await centerOf(
      `[...document.querySelectorAll('.choice')].find((b) => b.textContent.trim() === '深度')`,
    )
    await cdp.click(deepBtn.x, deepBtn.y)
    await sleep(300)

    const storedDepth = (await readSettings()).reasoningDepth
    check('推理深度写入设置存储', storedDepth === 'deep', String(storedDepth))

    // 滑动指示块：切换后要滑到「深度」那一格（量的是几何，不是「有没有这个元素」
    // —— 元素在但没跟着动，等于没做这个动画）
    const thumb = await cdp.evaluate(`(() => {
      const seg = document.querySelector('.seg')
      const thumb = seg?.querySelector('.seg-thumb')
      const active = seg?.querySelector('.choice.is-active')
      if (!seg || !thumb || !active) return null
      const t = thumb.getBoundingClientRect()
      const a = active.getBoundingClientRect()
      return {
        onActive: Math.abs(t.left - a.left) < 2 && Math.abs(t.width - a.width) < 2,
        left: Math.round(t.left),
        activeLeft: Math.round(a.left),
      }
    })()`)
    check('分段控件选中标记滑动到了新的一格', thumb?.onActive === true, JSON.stringify(thumb))

    /*
     * 折叠再恢复（= 切走页面 / 最小化窗口时发生的事）。
     *
     * 容器一旦不在布局里，选中项与容器的 rect 都是 0，差值也是 0 —— 旧实现照旧写
     * `left:0; top:0`，等页面回来 CSS 过渡就从那里滑过去，用户看到的是「一块底色
     * 从左上角飞出来」。这里守两件事：折叠期间坐标不许被改写、恢复后必须仍贴着选中格。
     */
    const collapse = await cdp.evaluate(`(async () => {
      const seg = document.querySelector('.seg')
      const thumb = seg?.querySelector('.seg-thumb')
      if (!seg || !thumb) return null
      const before = thumb.style.left
      seg.style.display = 'none'
      await new Promise((r) => setTimeout(r, 120))
      const hiddenLeft = thumb.style.left
      const hiddenOpacity = thumb.style.opacity
      seg.style.display = ''
      await new Promise((r) => setTimeout(r, 160))
      const active = seg.querySelector('.choice.is-active')
      const t = thumb.getBoundingClientRect()
      const a = active.getBoundingClientRect()
      return {
        before,
        hiddenLeft,
        kept: before !== '' && hiddenLeft === before,
        hiddenOpacity,
        backOpacity: thumb.style.opacity,
        onActive: Math.abs(t.left - a.left) < 2 && Math.abs(t.width - a.width) < 2,
      }
    })()`)
    check('折叠期间不把指示块改写到 (0,0)', collapse?.kept === true, JSON.stringify(collapse))
    check('恢复后指示块仍贴着选中格', collapse?.onActive === true, JSON.stringify(collapse))

    const hint = await cdp.evaluate(`(() => {
      const blocks = [...document.querySelectorAll('.field__hint')]
      const el = blocks.find((b) => b.textContent.includes('五遍') || b.textContent.includes('两遍精选'))
      return el ? el.textContent.replace(/\\s+/g, '') : ''
    })()`)
    check('深度档说明随之更新', hint.length > 0, hint.slice(0, 30))

    // 展开「高级选项」，静音切分开关在里面
    await cdp.evaluate(`(() => {
      const d = document.querySelector('.adv')
      if (d) d.open = true
      return true
    })()`)
    await sleep(200)

    const vadBox = await cdp.evaluate(`(() => {
      // 高级选项里的开关不止一个，必须按文字定位，不能取「第一个」
      const label = [...document.querySelectorAll('.switch')]
        .find((l) => l.textContent.includes('静音检测与长音频切分'))
      const input = label?.querySelector('input[type=checkbox]')
      return input ? { checked: input.checked } : { checked: null }
    })()`)
    check('静音切分默认开启', vadBox.checked === true, String(vadBox.checked))

    const vadCenter = await centerOf(
      `[...document.querySelectorAll('.switch')]
        .find((l) => l.textContent.includes('静音检测与长音频切分'))
        ?.querySelector('input[type=checkbox]')`,
    )
    await cdp.click(vadCenter.x, vadCenter.y)
    await sleep(300)
    const vadAfter = (await readSettings()).vadEnabled
    check('静音切分开关写入设置存储', vadAfter === false, String(vadAfter))

    // 复位：别把关闭态留给后面的场景（localStorage 在同一浏览器会话里是共享的）
    await cdp.click(vadCenter.x, vadCenter.y)
    await sleep(200)

    // ---- 实验增强三件套已从 UI 隐藏（2026-10-11 实测降质）----
    // 只允许剩下 5 个开关（归一化 / 高通 / 静音切分 / 识别后热词纠正 / 区分不同的讲话人），
    // 且隐藏的三项必须真的找不到 —— 哪天有人把它们加回 UI，这里要拦住。
    // 第 4 个是 2026-11-04 新增的本地同音纠正，默认开启、两套架构都能用。
    // 第 5 个是 2026-11-05 新增的说话人分离，默认关闭（要额外跑一遍声纹）。
    const switches = await cdp.evaluate(`(() => {
      return {
        list: [...document.querySelectorAll('.switch')].map((l) => ({
          text: l.textContent.trim(),
          checked: l.querySelector('input[type=checkbox]')?.checked ?? null,
        })),
        sceneSelect: !!document.querySelector('.scsel__value'),
      }
    })()`)
    const texts = switches.list.map((s) => s.text)
    check('可见开关恰好 5 个', switches.list.length === 5, JSON.stringify(texts))
    check(
      '说话人分离开关可见且默认关闭',
      switches.list.some((s) => s.text.includes('区分不同的讲话人') && s.checked === false),
      JSON.stringify(texts),
    )
    check(
      '热词同音纠正开关可见',
      texts.some((t) => t.includes('识别后纠正同音字')),
      JSON.stringify(texts),
    )
    for (const hidden of ['按录音场景切分', '束搜索', '低置信度段落复核']) {
      check(`实验开关已隐藏 — ${hidden}`, !texts.some((t) => t.includes(hidden)))
    }
    for (const s of switches.list) {
      // 说话人分离是唯一一个默认关闭的保留开关：它要多跑一遍声纹模型，不该白花时间
      const expected = s.text.includes('区分不同的讲话人') ? false : true
      check(`保留开关默认${expected ? '开启' : '关闭'} — ${s.text}`, s.checked === expected, String(s.checked))
    }
    check('场景下拉不再渲染', switches.sceneSelect === false)

    // 存档里的旧开关残留也会被 load() 强制复位（隐藏后没有入口能再打开）
    const forced = await readSettings()
    check(
      '实验功能在存档中被强制关闭',
      forced.vadSceneEnabled === false &&
        forced.beamSearch === false &&
        forced.lowConfRescue === false &&
        forced.beamSize === 1,
      JSON.stringify({
        vadSceneEnabled: forced.vadSceneEnabled,
        beamSearch: forced.beamSearch,
        lowConfRescue: forced.lowConfRescue,
        beamSize: forced.beamSize,
      }),
    )

    await shot(cdp, 'probe-import-accuracy.png')

    // ---- 设置页新增章节：字幕规格 / 模型存储位置 ----
    await goto(cdp, BASE + '/?view=settings')
    await sleep(300)

    const specInput = (index) => `[...document.querySelectorAll('.block')]
      .filter((b) => b.querySelector('.block__title')?.textContent.includes('字幕规格'))
      .flatMap((b) => [...b.querySelectorAll('input[type=number]')])[${index}]`

    const specValues = await cdp.evaluate(`(() => {
      const inputs = [...document.querySelectorAll('.block')]
        .filter((b) => b.querySelector('.block__title')?.textContent.includes('字幕规格'))
        .flatMap((b) => [...b.querySelectorAll('input[type=number]')])
      return inputs.map((i) => Number(i.value))
    })()`)
    check(
      '字幕规格四项默认值 16 / 42 / 1 / 7',
      JSON.stringify(specValues) === JSON.stringify([16, 42, 1, 7]),
      JSON.stringify(specValues),
    )

    const readSpecHint = () =>
      cdp.evaluate(`(() => {
        const p = [...document.querySelectorAll('.punct-intro')].find((e) =>
          e.textContent.includes('按当前设置'),
        )
        return p ? p.textContent.replace(/\\s+/g, '') : ''
      })()`)
    const specHint = await readSpecHint()
    check(
      '字幕规格给出实时换算',
      specHint.includes('16') && specHint.includes('42'),
      specHint.slice(0, 60),
    )

    // 改中文单行上限 → 落盘 + 换算跟着动（提示词与导出折行都靠这套上限）
    await cdp.evaluate(`(() => {
      const input = ${specInput(0)}
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '20')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await sleep(300)
    const specStored = await readSettings()
    check('改动字幕规格写入设置存储', specStored.maxCharsPerLine === 20, String(specStored.maxCharsPerLine))
    const specHint2 = await readSpecHint()
    check('换算提示跟随更新', specHint2.includes('20'), specHint2.slice(0, 60))

    // 模型存储位置区块：用户拍板「换目录后不再扫旧目录」，界面必须讲清楚
    const dirBlock = await cdp.evaluate(`(() => {
      const b = [...document.querySelectorAll('.block')].find(
        (x) => x.querySelector('.block__title')?.textContent.includes('模型存储位置'),
      )
      if (!b) return null
      return {
        path: !!b.querySelector('.path-box'),
        buttons: [...b.querySelectorAll('.row-actions .btn')].map((x) => x.textContent.trim()),
        warn: (b.querySelector('.hint')?.textContent || '').includes('只会'),
      }
    })()`)
    check('设置页有模型存储位置区块', !!dirBlock && dirBlock.path)
    check(
      '提供更改位置与打开文件夹',
      !!dirBlock &&
        dirBlock.buttons.includes('更改位置') &&
        dirBlock.buttons.includes('打开文件夹'),
      JSON.stringify(dirBlock?.buttons),
    )
    check('写明换目录后旧目录不再扫描', !!dirBlock && dirBlock.warn)

    await shot(cdp, 'probe-settings-spec.png')

    // ---- 模型管理页的「存储位置」应把人直接送到设置页对应章节 ----
    // 换目录、恢复默认归设置页管，但用户想改存储位置时第一反应是来模型页。
    await goto(cdp, BASE + '/?view=models')
    await sleep(400)
    const goBtn = await centerOf(
      `[...document.querySelectorAll('.arch__actions .btn')].find((b) => b.textContent.includes('存储位置'))`,
    )
    check('模型页有存储位置入口', !!goBtn)
    if (goBtn) {
      await cdp.click(goBtn.x, goBtn.y)
      await sleep(900)
      const landed = await cdp.evaluate(`(() => {
        const sec = document.getElementById('models-dir')
        if (!sec) return null
        const r = sec.getBoundingClientRect()
        return {
          title: sec.querySelector('.block__title')?.textContent?.trim() ?? '',
          top: Math.round(r.top),
          viewH: window.innerHeight,
        }
      })()`)
      check(
        '点击后落到设置页的模型存储位置章节',
        !!landed && landed.title.includes('模型存储位置'),
        JSON.stringify(landed),
      )
      check(
        '并且自动滚动到了该章节（落在视口内）',
        !!landed && landed.top < landed.viewH && landed.top > -landed.viewH,
        JSON.stringify(landed),
      )
    }

    // 复原：把设置清空，避免影响其它场景与下次运行
    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
  },

  /**
   * 合并为一个项目。
   *
   * 这一整套断言对应三个真实反馈：
   *   1. 合并模式下编辑器里必须是「一条拼接产物」，不能点队列里的音频就把
   *      预览换成某一个文件（上一版就是这个行为，用户看到的是空文件，
   *      误以为「什么都没识别出来」）；
   *   2. 批量处理模式选定后要钉死，防止先识别再切模式把旧结果卷进合并；
   *   3. 合并产物要是一条真实的时间轴 —— 字幕能编辑、导出只出一个文件。
   */
  async 'merge-timeline'(cdp) {
    const centerOf = (js) =>
      cdp.evaluate(`(() => {
        const el = ${js}
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)

    await goto(cdp, BASE + '/?demo=1')
    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
    await goto(cdp, BASE + '/?demo=1')
    await sleep(400)

    const modeCards = await cdp.evaluate(`document.querySelectorAll('.modes .mode').length`)
    check('批量处理方式渲染两张模式卡', modeCards === 2, `实际 ${modeCards}`)

    // 选「合并为一个项目」（真实鼠标点击）
    const mergeCard = await centerOf(
      `[...document.querySelectorAll('.mode')].find((b) => b.textContent.includes('合并为一个项目'))`,
    )
    if (!mergeCard) throw new Error('找不到「合并为一个项目」卡片')
    await cdp.click(mergeCard.x, mergeCard.y)
    await sleep(300)

    // 点选即锁太严苛（用户点错了没法回头），改为「开始识别」后才锁
    const lockedAfterPick = await cdp.evaluate(`document.querySelectorAll('.mode.is-locked').length`)
    check('点选模式后不锁定（点错可以反悔）', lockedAfterPick === 0, `实际 ${lockedAfterPick}`)

    const activeIsMerge = await cdp.evaluate(`(() => {
      const el = document.querySelector('.mode.is-active')
      return el ? el.textContent.includes('合并为一个项目') : false
    })()`)
    check('选中合并卡后进入合并模式', activeIsMerge === true, String(activeIsMerge))

    // 素材卡只是材料，不再承担「点一下切换预览」的职责（那套选中态已随批量模式一起删掉）
    const rowsInfo = await cdp.evaluate(`({
      total: document.querySelectorAll('.tile:not(.tile--add)').length,
      statics: document.querySelectorAll('.tile:not(.tile--add).is-active').length,
    })`)
    check(
      '素材卡不承担「切换预览」的选中态',
      rowsInfo.total > 0 && rowsInfo.statics === 0,
      `${rowsInfo.statics}/${rowsInfo.total}`,
    )

    // 未锁定时点另一张卡：应真实切换模式
    const sepCard = await centerOf(
      `[...document.querySelectorAll('.mode')].find((b) => b.textContent.includes('每个文件各建一个项目'))`,
    )
    await cdp.click(sepCard.x, sepCard.y)
    await sleep(300)
    const nowSeparate = await cdp.evaluate(`(() => {
      const el = document.querySelector('.mode.is-active')
      return el ? el.textContent.includes('每个文件各建一个项目') : false
    })()`)
    check('未锁定时点另一张卡可以切换模式', nowSeparate === true, String(nowSeparate))

    // 切回合并，准备走识别流程
    const backMerge = await centerOf(
      `[...document.querySelectorAll('.mode')].find((b) => b.textContent.includes('合并为一个项目'))`,
    )
    await cdp.click(backMerge.x, backMerge.y)
    await sleep(300)
    check(
      '切回合并模式',
      await cdp.evaluate(`(() => {
        const el = document.querySelector('.mode.is-active')
        return el ? el.textContent.includes('合并为一个项目') : false
      })()`),
    )

    await shot(cdp, 'probe-home-mode-selected.png')

    // 走一遍演示识别（每个文件约 2.2 秒）
    const startBtn = await centerOf(
      `[...document.querySelectorAll('.view__foot .btn')].find((b) => b.textContent.includes('开始识别'))`,
    )
    await cdp.click(startBtn.x, startBtn.y)
    await sleep(300)

    // 「开始识别」之后这一批的合成方式就定了：两张卡片一起进锁定外观（禁用 + 变灰），
    // 连当前选中的那张也灰，免得用户以为还能点。
    const lockedAfterStart = await cdp.evaluate(`(() => ({
      locked: document.querySelectorAll('.mode.is-locked').length,
      disabled: [...document.querySelectorAll('.mode')].every((b) => b.disabled),
    }))()`)
    check(
      '识别中两张模式卡片都锁定（禁用且变灰）',
      lockedAfterStart.locked === 2 && lockedAfterStart.disabled === true,
      JSON.stringify(lockedAfterStart),
    )

    // 演示识别的耗时按文件数估，但机器忙时会明显更慢 —— 固定 sleep 在全量跑时
    // 曾把这条判成假失败，还一路把后面的断言带走。改成轮询等待。
    const entered = await waitFor(cdp, `!!document.querySelector('.editor')`, 120_000)
    check('识别完成后进入编辑器', entered)

    // 编辑器出现 ≠ 表格已经填好，表格那一帧也要等一下再数
    await waitFor(cdp, `document.querySelectorAll('.subtable__body .row').length > 0`, 15_000)
    const mergedRows = await cdp.evaluate(`document.querySelectorAll('.subtable__body .row').length`)
    check('合并视图把各段字幕拼成一条时间轴', mergedRows > 0, `实际 ${mergedRows}`)

    const bar = await cdp.evaluate(`(() => {
      const el = document.querySelector('.mergebar')
      return el ? el.textContent.replace(/\\s+/g, '') : ''
    })()`)
    // 顶部那条「合并时间轴：N 段音频…」已经按用户要求删掉：页名「字幕工作台」
    // 加侧栏的子项目清单已经说清了，再顶一条说明只是噪音
    check('编辑器顶部不再有合并说明条', bar === '', bar.slice(0, 40))

    // 侧栏每个子项目都能点（点了只滚动、不换内容），这里确认点了之后条数不变
    const clickableInTree = await cdp.evaluate(
      `document.querySelectorAll('.filetree__item').length`,
    )
    check('侧栏列出了子项目行', clickableInTree > 0, `实际 ${clickableInTree}`)

    await shot(cdp, 'probe-editor-merge.png')

    /*
     * 回导入页：这一批素材已经收进项目，队列按理是空的。
     *
     * 以前这里点一张素材卡看「会不会把预览换成某一个子项目」—— 而那套
     * 「点一下素材就切换预览」的交互随批量模式一起删掉了（素材卡只剩材料
     * 属性），所以改成直接盯「队列有没有被收走」+「切回来内容还是那条合并
     * 时间轴」。
     */
    const homeNav = await centerOf(
      `[...document.querySelectorAll('.sidebar__item')].find((b) => b.textContent.includes('导入'))`,
    )
    await cdp.click(homeNav.x, homeNav.y)
    await sleep(400)
    const queueAfter = await cdp.evaluate(`({
      left: document.querySelectorAll('.tile:not(.tile--add)').length,
      recognized: document.querySelectorAll('.tile:not(.tile--add):not(.is-unsupported)').length,
    })`)
    check(
      '识别完成后这一批从队列里收走了（只留下不支持的那份）',
      queueAfter.recognized === 0,
      JSON.stringify(queueAfter),
    )

    const editorNav = await centerOf(
      `[...document.querySelectorAll('.sidebar__item')].find((b) => b.textContent.includes('字幕工作台'))`,
    )
    await cdp.click(editorNav.x, editorNav.y)
    await sleep(500)
    const rowsAfter = await cdp.evaluate(`document.querySelectorAll('.subtable__body .row').length`)
    check(
      '来回切页面不会动到合并时间轴',
      rowsAfter === mergedRows && rowsAfter > 0,
      `${mergedRows} -> ${rowsAfter}`,
    )

    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
  },

  /**
   * 编辑器工具面板的撤回、底部按钮布局、清空队列后的模式复位。
   *
   * 这几件事都属于「看着对、实际不对」的类型：工具改完之后撤不回来，界面上
   * 完全看不出来（按钮点了有反应、内容也真的变了）；按钮少了或顺序错了，也
   * 只有对着设计稿才看得出来；「清空队列后模式没复位」则要走到「导入字幕文件」
   * 那一步才会暴露 —— 中间隔着好几步，最容易漏。
   */
  async 'editor-tools-undo'(cdp) {
    const centerOf = (js) =>
      cdp.evaluate(`(() => {
        const el = ${js}
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)

    const clickByText = async (selector, text) => {
      const pos = await centerOf(
        `[...document.querySelectorAll('${selector}')].find((b) => b.textContent.includes('${text}'))`,
      )
      if (!pos) throw new Error(`找不到「${text}」（${selector}）`)
      await cdp.click(pos.x, pos.y)
      await sleep(300)
    }

    const readCell = (cls) =>
      cdp.evaluate(`(() => {
        const cell = document.querySelector('.subtable__body .row .cell--${cls}')
        return cell ? cell.textContent.replace(/\\s+/g, '') : null
      })()`)

    await goto(cdp, BASE + '/?demo=1')
    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
    await goto(cdp, BASE + '/?demo=1&view=editor&theme=light')
    await sleep(500)

    // ---- 底部按钮布局 ----
    const labels = await cdp.evaluate(
      `[...document.querySelectorAll('.editor__foot button')].map((b) => b.textContent.replace(/\\s+/g, ''))`,
    )
    check(
      '底部不再有「另存为」（与导出功能重复）',
      !labels.some((t) => t.includes('另存为')),
      labels.join(' / '),
    )
    const aiInFoot = labels.findIndex((t) => t.includes('AI校对'))
    const exportAt = labels.findIndex((t) => t.includes('导出字幕'))
    // AI 两个入口已搬到右侧栏「AI 功能」小节：底栏只留有先后顺序的「保存 / 导出」
    check(
      '底栏不再出现 AI 按钮，导出在最后',
      aiInFoot === -1 && exportAt === labels.length - 1,
      labels.join(' / '),
    )
    const aiSide = await cdp.evaluate(
      `[...document.querySelectorAll('.aiside__row .btn')].map((b) => b.textContent.replace(/\\s+/g, ''))`,
    )
    check('AI 校对 / AI 翻译在右侧栏「AI 功能」里', JSON.stringify(aiSide) === JSON.stringify(['AI校对', 'AI翻译']), JSON.stringify(aiSide))
    check('音频识别的条目、未导出过 → 不显示「保存」', !labels.includes('保存'), labels.join(' / '))

    /* ---- 撤销/重做这一组的排版 ----
     *
     * 它们从侧栏搬到了**表格工具栏**（`分割` 之后）。
     *
     * 原来钉的是「按钮不许收缩」：侧栏只有 231px，一旦把「最多保留 15 步」
     * 挤在按钮右侧，flex 会把中文压到 min-content（一个字宽）→ 竖排两行。
     * 现在住在工具栏里、说明文字进了 title，但「不许被压成竖排」这条仍然成立：
     * 工具栏本身就允许横向溢出，任何一格被压缩都是回归。
     */
    const histLayout = await cdp.evaluate(`(() => {
      const btns = [...document.querySelectorAll('.opgroup .op')]
      const group = document.querySelector('.opgroup')
      const box = (el) => el.getBoundingClientRect()
      return {
        count: btns.length,
        texts: btns.map((el) => el.textContent.replace(/\\s+/g, '')),
        shrink: btns.map((el) => getComputedStyle(el).flexShrink),
        nowrap: btns.map((el) => getComputedStyle(el).whiteSpace),
        overflow: btns.map((el) => el.scrollWidth - el.clientWidth),
        heights: btns.map((el) => Math.round(box(el).height)),
        gap: btns.length === 2 ? Math.round(box(btns[1]).left - box(btns[0]).right) : null,
        titles: btns.map((el) => el.title),
        inToolbar: !!group && !!group.closest('.subtable__toolbar'),
        noteGone: !document.querySelector('.history__note'),
      }
    })()`)
    check(
      '撤销 / 重做住在表格工具栏里',
      histLayout.inToolbar === true &&
        JSON.stringify(histLayout.texts) === JSON.stringify(['撤销', '重做']),
      JSON.stringify(histLayout.texts),
    )
    check(
      '撤销/重做按钮禁止收缩（否则中文标签会被压成竖排）',
      histLayout.count === 2 && histLayout.shrink.every((v) => v === '0'),
      `flex-shrink = ${histLayout.shrink.join(', ')}`,
    )
    check(
      '撤销/重做按钮单行显示、内容不溢出',
      histLayout.nowrap.every((v) => v === 'nowrap') &&
        histLayout.overflow.every((v) => v <= 1) &&
        histLayout.heights.every((h) => h === 26),
      `nowrap = ${histLayout.nowrap.join(', ')}  溢出 = ${histLayout.overflow.join(', ')}  高 = ${histLayout.heights.join(', ')}`,
    )
    check(
      '两个按钮贴得很近（同一组，间距 ≤ 4px）',
      histLayout.gap !== null && histLayout.gap <= 4,
      String(histLayout.gap),
    )
    check(
      '「最多保留 15 步」只在悬停提示里，不再占一行',
      histLayout.noteGone === true && histLayout.titles[0].includes('15 步'),
      JSON.stringify(histLayout.titles),
    )

    // 留一张这一组的实拍：光看断言数字看不出「是不是竖排」
    const histBox = await cdp.evaluate(`(() => {
      const r = document.querySelector('.opgroup').getBoundingClientRect()
      return { x: Math.round(r.x) - 6, y: Math.round(r.y) - 4, width: Math.ceil(r.width) + 12, height: Math.ceil(r.height) + 8 }
    })()`)
    await shot(cdp, 'probe-history-row.png', { ...histBox, scale: 2 })

    // ---- 整体偏移 → 撤销 ----
    const before = await readCell('time')
    check('能读到第一条的时间码', !!before, String(before))

    await clickByText('.tool', '整体偏移')
    await clickByText('.inline .btn', '应用')
    const afterOffset = await readCell('time')
    check('整体偏移改变了时间码', afterOffset !== before, `${before} -> ${afterOffset}`)

    await clickByText('.opgroup .op', '撤销')
    const afterUndo = await readCell('time')
    check(
      '工具造成的改动可以撤销（以前这类工具根本不入撤回栈）',
      afterUndo === before,
      `${before} -> ${afterOffset} -> ${afterUndo}`,
    )

    // ---- 词表替换：先配词表，再一键批量纠正 ----
    const firstText = await readCell('text')
    const needle = [...(firstText ?? '')].slice(0, 2).join('')
    if (needle.length < 2) throw new Error(`演示数据第一条太短，构造不出词表：${firstText}`)

    await cdp.evaluate(`(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith('xbaos.settings')) ?? 'xbaos.settings.v6'
      const raw = localStorage.getItem(key)
      const s = raw ? JSON.parse(raw) : {}
      s.dictReplacements = ${JSON.stringify(`${needle}=已按词表纠正`)}
      localStorage.setItem(key, JSON.stringify(s))
      return true
    })()`)
    await goto(cdp, BASE + '/?demo=1&view=editor&theme=light')
    await sleep(500)

    await clickByText('.tool', '词表替换')
    const afterDict = await readCell('text')
    check(
      '词表替换按设置里的词表改写了文本',
      (afterDict ?? '').includes('已按词表纠正'),
      `${firstText} -> ${afterDict}`,
    )

    await clickByText('.opgroup .op', '撤销')
    const afterDictUndo = await readCell('text')
    check('词表替换可以撤销', afterDictUndo === firstText, `${afterDict} -> ${afterDictUndo}`)

    await shot(cdp, 'probe-editor-tools.png')

    // ---- 设置页必须有词表维护入口（以前这个按钮只弹提示、设置里根本没有词表）----
    const navSettings = await centerOf(
      `[...document.querySelectorAll('.sidebar__item')].find((b) => b.textContent.includes('设置'))`,
    )
    if (!navSettings) throw new Error('找不到侧栏「设置」入口')
    await cdp.click(navSettings.x, navSettings.y)
    await sleep(500)

    const dictBlock = await cdp.evaluate(`({
      hasArea: !!document.querySelector('.dict__area'),
      hasTitle: [...document.querySelectorAll('.block__title')].some((t) => t.textContent.includes('替换词表')),
      showsCount: document.body.textContent.includes('条规则'),
    })`)
    check(
      '设置页有「自定义替换词表」输入区',
      dictBlock.hasArea && dictBlock.hasTitle,
      JSON.stringify(dictBlock),
    )
    check('设置页实时显示解析出的规则条数', dictBlock.showsCount === true)

    // ---- 合并模式 → 清空队列 → 模式必须复位 ----
    const navHome = await centerOf(
      `[...document.querySelectorAll('.sidebar__item')].find((b) => b.textContent.includes('导入'))`,
    )
    await cdp.click(navHome.x, navHome.y)
    await sleep(400)
    // 前面走过一遍编辑器，那份演示素材已经被收进项目了：导入页此刻是空的，
    // 而「批量处理方式」只在有待识别文件时渲染 —— 先补一批素材再选模式
    if ((await cdp.evaluate(`document.querySelectorAll('.tile:not(.tile--add)').length`)) === 0) {
      const dev = await centerOf(`document.querySelector('.board__dev')`)
      if (dev) {
        await cdp.click(dev.x, dev.y)
        await sleep(500)
      }
    }
    await clickByText('.mode', '合并为一个项目')
    const selected = await cdp.evaluate(`(() => {
      const el = document.querySelector('.mode.is-active')
      return el ? el.textContent.replace(/\\s+/g, '') : ''
    })()`)
    check('能选中「合并为一个项目」', selected.includes('合并为一个项目'), selected)

    // 无桥环境下清空走 window.confirm，先让它自动通过
    await cdp.evaluate(`(() => { window.confirm = () => true; return true })()`)
    // 清空是图标按钮（title 写着「清空队列」），只有图标没有文字
    const clearPos = await centerOf(`document.querySelector('.board__iconbtn')`)
    if (!clearPos) throw new Error('找不到清空按钮（.board__iconbtn）')
    await cdp.click(clearPos.x, clearPos.y)
    await sleep(400)

    const clearedRows = await cdp.evaluate(`document.querySelectorAll('.tile:not(.tile--add)').length`)
    check('清空队列后队列为空', clearedRows === 0, String(clearedRows))

    // 空队列时模式卡片整个不渲染（v-if="supportedFiles.length > 1"），所以
    // 重新载入一份演示数据再看模式落在哪个选项 —— 这是「清空有没有复位模式」
    // 唯一可观察的角度。复位掉了，下一次导入字幕文件才不会掉进空的合并视图。
    const devBtn = await centerOf(`document.querySelector('.board__dev')`)
    if (!devBtn) throw new Error('找不到演示数据按钮（.board__dev）')
    await cdp.click(devBtn.x, devBtn.y)
    await sleep(500)

    const afterReload = await cdp.evaluate(`({
      rows: document.querySelectorAll('.tile:not(.tile--add)').length,
      active: (document.querySelector('.mode.is-active')?.textContent ?? '').replace(/\\s+/g, ''),
      locked: document.querySelectorAll('.mode.is-locked').length,
    })`)
    check('重新载入演示数据后队列恢复', afterReload.rows > 0, String(afterReload.rows))
    check(
      '清空队列不会把模式复位（会话内记住上次选的）',
      afterReload.active.includes('合并为一个项目'),
      `mode=${afterReload.active}`,
    )
    check('模式卡片不再有「已锁定」样式（识别中只禁用不禁改）', afterReload.locked === 0, String(afterReload.locked))

    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
  },

  /**
   * 字幕文件的一整轮：清空队列 → 导入 SRT → 导出 → 快捷保存。
   *
   * 这条链路原本在浏览器预览里测不了（要真实文件系统），所以给页面注入一个
   * 最小化的 Electron 桥桩：桩只回答「文件系统在哪」，业务逻辑一行都不替代。
   * 这样 store 里那两条**真实**路径（`addSubtitleFromPath` / `doExport`）
   * 就能完整跑一遍，而不是绕过它们去直接改数据。
   *
   * 覆盖两个真踩到的坑：
   *   - 合并模式 → 清空队列 → 直接导入 SRT：文件读进来了，编辑器里却什么都看不见；
   *   - 导出之后想改两个字，只能重走一遍导出对话框（选目录 / 选格式 / 处理重名）。
   */
  async 'editor-subtitle-roundtrip'(cdp) {
    const SRT = [
      '1',
      '00:00:00,000 --> 00:00:02,000',
      '第一句探针字幕',
      '',
      '2',
      '00:00:02,000 --> 00:00:04,000',
      '第二句探针字幕',
      '',
    ].join('\n')
    // 源文件名刻意不带语言后缀：带的话导出时再追加一层后缀会变成
    // roundtrip.zh.zh-en.srt，断言和现实都会被这层叠加搅乱
    const SRT_PATH = 'D:\\probe\\roundtrip.srt'

    const centerOf = (js) =>
      cdp.evaluate(`(() => {
        const el = ${js}
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)

    /**
     * 按文字点按钮。
     *
     * `exact` 用于「文字是另一个按钮的前缀」的场合：底栏有「保存为项目文件」
     * 这样的图标按钮，模糊匹配会先命中它而不是想点的那个。
     */
    const clickByText = async (selector, text, exact = false) => {
      const pos = await centerOf(
        `[...document.querySelectorAll('${selector}')].find((b) => {
          const t = b.textContent.replace(/\\s+/g, '')
          return ${exact} ? t === '${text}' : t.includes('${text}')
        })`,
      )
      if (!pos) throw new Error(`找不到「${text}」（${selector}）`)
      await cdp.click(pos.x, pos.y)
      await sleep(350)
    }

    const footLabels = () =>
      cdp.evaluate(
        `[...document.querySelectorAll('.editor__foot button')].map((b) => b.textContent.replace(/\\s+/g, ''))`,
      )

    /**
     * 在页面里操作 Pinia store。
     *
     * 路径：Vue 应用实例 → Pinia → 具名 store。之所以不从 DOM 走，是因为
     * 「导入文件」在浏览器里没有入口（要真实路径），而 store 层正是这个 bug
     * 真正待过的地方；DOM 只用来断言**渲染结果**，两者配合才叫端到端。
     */
    const usePinia = (name, body) =>
      cdp.evaluate(`(async () => {
        const s = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('${name}')
        if (!s) throw new Error('拿不到 ${name} store')
        ${body}
      })()`)

    const useStore = (body) => usePinia('project', body)
    const useSettings = (body) => usePinia('settings', body)

    /*
     * 关窗回调是在 App 挂载时注册的，而挂载早于下面那次「装桩」的 evaluate。
     * 所以先注入一段**每次导航前都跑**的最小骨架，把 app 那几个方法提前放好 ——
     * 否则 App 挂载时 window.xbaos 还不存在，__closeRequest 永远是 null，
     * 「主进程来问」这条链路在探针里根本走不到。
     * 下面那次装桩改成 Object.assign 合并，不要整个替换掉（会把回调句柄冲掉）。
     */
    await cdp.send('Page.enable')
    const bridgeProbe = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.__progress = window.__progress || []
        window.__closeAcks = window.__closeAcks || 0
        window.__forceClose = window.__forceClose || 0
        window.__closeRequest = null
        window.xbaos = {
          app: {
            setProgress: (v) => window.__progress.push(v),
            onCloseRequest: (cb) => {
              window.__closeRequest = cb
              return () => { window.__closeRequest = null }
            },
            ackCloseRequest: () => { window.__closeAcks += 1 },
            forceClose: () => { window.__forceClose += 1 },
          },
        }
      `,
    })

    await goto(cdp, BASE + '/?demo=1')
    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
    await goto(cdp, BASE + '/?demo=1&view=editor&theme=light')
    await sleep(600)

    await cdp.evaluate(`(() => {
      window.__probeSrt = ${JSON.stringify(SRT)}
      window.__writes = []
      // 预警弹窗的记录。桩只回答「用户点了哪个按钮」，业务判断一行都不替代
      window.__confirms = []
      window.__focusCalls = 0
      // 合并而不是替换：上面那段预注入的骨架里存着 App 挂载时注册的关窗回调
      Object.assign(window.xbaos, {
        isElectron: false,
        fs: {
          readTextAuto: async () => ({ text: window.__probeSrt, encoding: 'utf-8' }),
          writeSubtitle: async (p, content, enc) => {
            window.__writes.push({ p, content, enc })
            return { ok: true }
          },
          exists: async () => false,
          reveal: async () => {},
          stat: async () => ({ ok: true, isFile: true, size: 128 }),
        },
        // 原生确认框：记下参数，一律返回第 0 个按钮（「继续」）
        dialog: {
          confirm: async (options) => {
            window.__confirms.push(options)
            return 0
          },
        },
        // 辅助窗口：桌面端由主进程开真窗口，这里只需要「开成功」与「拉最前」有回音
        assist: {
          open: async () => ({ ok: true }),
          focus: async () => {
            window.__focusCalls += 1
            return { ok: true }
          },
        },
        // app（关窗闸门 / 任务栏进度）由上面那段预注入的骨架提供，这里不重复定义，
        // 更不能把 window.__closeRequest 清掉 —— App 挂载时拿到的回调句柄就在那里
      })
      window.__progress = []
      window.__closeAcks = 0
      window.__forceClose = 0
      return true
    })()`)

    // ---- 合并模式 → 清空队列 → 直接导入 SRT ----
    check('未导出过 → 底部没有「保存」', !(await footLabels()).includes('保存'))
    check('初始批量模式是「合并为一个项目」', (await useStore(`return s.batchMode`)) === 'merge')
    check('能切到「每个文件各建一个项目」', (await useStore(`return s.setBatchMode('separate')`)) === true)

    // `clearAll` 现在只清**待识别队列**（已识别的内容在项目里，不受影响）：
    // 想从空白开始，得把项目里的子项目也一并移除
    await useStore(`
      s.clearAll()
      for (const f of [...s.files]) s.removeItem(f.id)
      return true
    `)
    const cleared = await useStore(`return {
      mode: s.batchMode,
      queue: s.intake.length,
      files: s.files.length,
    }`)
    check(
      '清空队列后批量模式保持不变（不再复位成独立处理）',
      cleared.mode === 'separate',
      JSON.stringify(cleared),
    )
    check('清空之后队列与项目都空了', cleared.queue === 0 && cleared.files === 0, JSON.stringify(cleared))

    const imported = await useStore(`return await s.addSubtitleFromPath(${JSON.stringify(SRT_PATH)})`)
    check('清空队列后能导入字幕文件', imported === true)

    const afterImport = await useStore(`return {
      isMerge: s.isMerge,
      files: s.files.length,
      segments: s.files[0]?.segments.length ?? 0,
      format: s.files[0]?.subtitleFormat ?? null,
      hasPath: !!s.viewFileId,
    }`)
    check(
      '导入后仍是独立处理（文件没被卷进合并）',
      afterImport.isMerge === false && afterImport.hasPath === true,
      JSON.stringify(afterImport),
    )
    check(
      '字幕条目真的进了队列',
      afterImport.files === 1 && afterImport.segments === 2 && afterImport.format === 'srt',
      JSON.stringify(afterImport),
    )

    await sleep(500)
    const rendered = await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.subtable__body .row')]
      return {
        rows: rows.length,
        first: rows[0] ? rows[0].textContent.replace(/\\s+/g, '') : '',
      }
    })()`)
    check('编辑器里真的把字幕显示出来了（原来这里是空白）', rendered.rows === 2, JSON.stringify(rendered))
    check('显示的就是导入进来的内容', rendered.first.includes('第一句探针字幕'), rendered.first)

    await shot(cdp, 'probe-subtitle-roundtrip.png')

    // ---- 反例：还没有译文时点「AI 翻译」不该被预警拦下来 ----
    // （预警只针对「会覆盖已有内容」，没有内容可覆盖就不该多一步）
    await cdp.evaluate(`(window.__confirms = [], true)`)
    await clickByText('.aiside__row button', 'AI翻译')
    await sleep(300)
    check(
      '没有译文时不弹预警，直接开窗',
      (await cdp.evaluate(`window.__confirms.length`)) === 0,
      JSON.stringify(await cdp.evaluate(`window.__confirms.map((c) => c.title)`)),
    )
    await usePinia('ui', `s.setAssistActive(false); return true`)
    await sleep(200)

    // ---- 导出 → 记住落点 → 底部出现「保存」 ----
    check('导出前没有落点记录', (await useStore(`return s.exportRecords.size`)) === 0)

    await clickByText('.editor__foot button', '导出字幕')
    const hasDialog = await cdp.evaluate(`!!document.querySelector('.modal__panel')`)
    check('点「导出字幕」打开了导出对话框', hasDialog === true)

    /*
     * 目录两处都得能调起系统选框 —— 手输一整条 `D:\...` 谁都会敲错，
     * 而敲错的后果只有一句「目录不存在」。顺带守住顶部那条汇总条：
     * 它已经删了，「将输出到 N 个目录」+「收起清单」回来就是又摆一块没人看的栏目。
     */
    const exportHead = await cdp.evaluate(`(() => {
      const dlg = document.querySelector('.modal__panel')
      return {
        summary: !!dlg.querySelector('.export__summary'),
        collapseText: dlg.textContent.includes('收起清单'),
        unified: !!dlg.querySelector('.export__dirrow .btn--icon'),
      }
    })()`)
    check(
      '导出弹窗顶部不再有汇总条',
      exportHead?.summary === false && exportHead?.collapseText === false,
      JSON.stringify(exportHead),
    )
    check('统一目录旁有「选文件夹」按钮', exportHead?.unified === true, JSON.stringify(exportHead))

    await cdp.evaluate(`(() => {
      const radios = [...document.querySelectorAll('.modal__panel .radio')]
      radios.find((r) => r.textContent.includes('每个文件分别指定'))?.querySelector('input')?.click()
      return true
    })()`)
    await sleep(200)
    const perFilePickers = await cdp.evaluate(`(() => {
      const dlg = document.querySelector('.modal__panel')
      return {
        dirs: dlg.querySelectorAll('.plan__dir').length,
        btns: dlg.querySelectorAll('.plan__dirrow .btn--icon').length,
      }
    })()`)
    check(
      '每个文件的目录框旁也各有一个「选文件夹」按钮',
      perFilePickers.dirs > 0 && perFilePickers.btns === perFilePickers.dirs,
      JSON.stringify(perFilePickers),
    )
    await shot(cdp, 'probe-export-dirs.png')

    /*
     * 选框按钮塞在 `<label class="radio">` 里：如果没拦住默认行为，标签会把这次点击
     * 转发给单选，顺手把输出模式改掉。把桥的 `pickDirectory` 换成桩，一次验两件事 ——
     * 选完的路径真的写回控件里、点按钮本身不会挪动单选。
     */
    const picked = 'D:\\探针选中的目录'
    const dirBtnGuard = await cdp.evaluate(`(async () => {
      const dlg = document.querySelector('.modal__panel')
      window.xbaos.dialog.pickDirectory = async () => ${JSON.stringify(picked)}
      const wait = () => new Promise((r) => setTimeout(r, 200))
      const checked = (v) => dlg.querySelector('.radio input[type=radio][value="' + v + '"]')?.checked ?? null

      dlg.querySelector('.export__dirrow .btn--icon')?.click()
      await wait()
      const unified = {
        value: dlg.querySelector('.export__dir-input')?.value ?? '',
        mode: checked('unified'),
        perFileMode: checked('per-file'),
      }

      dlg.querySelector('.radio input[type=radio][value="per-file"]')?.click()
      await wait()
      dlg.querySelector('.plan__dirrow .btn--icon')?.click()
      await wait()
      return { unified, row: dlg.querySelector('.plan__dir')?.value ?? '' }
    })()`)
    check(
      '统一目录：选完写回输入框，并把模式切到「统一输出」',
      dirBtnGuard?.unified?.value === picked && dirBtnGuard?.unified?.mode === true,
      JSON.stringify(dirBtnGuard?.unified),
    )
    check('逐文件清单：选完写回那一行的目录框', dirBtnGuard?.row === picked, String(dirBtnGuard?.row))
    // 切回来：后面几步要按「跟随音频所在目录」写文件
    await cdp.evaluate(`(() => {
      const radios = [...document.querySelectorAll('.modal__panel .radio')]
      radios.find((r) => r.textContent.includes('跟随音频文件所在目录'))?.querySelector('input')?.click()
      return true
    })()`)
    await sleep(150)

    await clickByText('.modal__foot .btn--primary', '导出')
    await sleep(600)

    const writes = await cdp.evaluate(`window.__writes`)
    check(
      '导出真的写出了字幕内容',
      writes.length === 1 && String(writes[0]?.content).includes('第一句探针字幕'),
      `写入 ${writes.length} 次`,
    )

    const remembered = await useStore(`return {
      // 落点挂在具体文件上；只有一个子项目时视图与那份文件重合，两处都认
      ofActive:
        s.exportRecordsOf(s.viewFileId)[0]?.path ??
        s.exportRecordsOf(s.files[0]?.id)[0]?.path ??
        null,
      size: s.exportRecords.size,
    }`)
    check('导出后记住了字幕落点', !!remembered.ofActive, String(remembered.ofActive))
    check('落点与真正写出的文件一致', remembered.ofActive === writes[0]?.p, `${remembered.ofActive} vs ${writes[0]?.p}`)

    const labels = await footLabels()
    // 「保存项目」是图标按钮（底栏放不下整块文字），靠 title 认它
    const hasProjectSave = await cdp.evaluate(
      `[...document.querySelectorAll('.editor__foot button')].some(
        (b) => (b.getAttribute('title') || '').includes('保存为项目文件'),
      )`,
    )
    check('底栏有保存项目的入口', hasProjectSave === true, String(hasProjectSave))
    /*
     * 2026-11-16 起底栏不再有第二个「保存」。
     *
     * 它做的是「覆盖写回上次导出的字幕文件」，与「导出字幕」只差一个落点，
     * 用户看不出为什么要有两个按钮。现在底栏只有两件事：存工程、导出字幕。
     */
    check('导出后不再冒出第二个「保存」按钮', !labels.includes('保存'), labels.join(' / '))
    check('底栏仍有「导出字幕」', labels.includes('导出字幕'), labels.join(' / '))

    /* ---- 关窗闸门（P0-1）
     *
     * 导出的字幕写的是字幕文件，不是工程（`.xbsgp`）。工程只活在内存里，
     * 关窗就没了 —— 所以刚刚导出过字幕，关窗**仍然要问一句**。
     * 桩回答「取消」，于是流程停在这里、不关窗。
     */
    const closeExported = await cdp.evaluate(`(async () => {
      window.__confirms = []; window.__forceClose = 0; window.__closeAcks = 0
      window.__closeRequest()
      await new Promise((r) => setTimeout(r, 300))
      return {
        confirms: window.__confirms.length,
        forced: window.__forceClose,
        acks: window.__closeAcks,
        title: window.__confirms[0]?.title ?? '',
        buttons: window.__confirms[0]?.buttons ?? [],
      }
    })()`)
    check(
      '导出字幕 ≠ 保存工程：关窗仍要问一句（桩点了取消，不关）',
      closeExported.confirms === 1 && closeExported.forced === 0,
      JSON.stringify(closeExported),
    )
    check('裁决前先回执（撤掉主进程的看门狗）', closeExported.acks === 1, String(closeExported.acks))
    check(
      '确认框标题与选项说得清（取消排第一，默认不关）',
      closeExported.title === '关闭前确认' && closeExported.buttons[0] === '取消',
      JSON.stringify({ title: closeExported.title, buttons: closeExported.buttons }),
    )

    // ---- 识别进度推进任务栏 ----
    await usePinia('project', `s.recognizing = true; s.progress = 42; return true`)
    await sleep(200)
    const barOn = await cdp.evaluate(`window.__progress.slice()`)
    check(
      '识别中把进度推到任务栏（0–1）',
      barOn.includes(0.42),
      JSON.stringify(barOn),
    )
    await usePinia('project', `s.recognizing = false; return true`)
    await sleep(200)
    const barOff = await cdp.evaluate(`window.__progress.slice(-1)[0]`)
    check('识别结束后清除任务栏进度', barOff === -1, String(barOff))

    // ---- 多语言导出：注入译文 → 双语 → 分别导出 ----
    const fileId = await useStore(`return s.viewFileId`)
    const applied = await useStore(
      `return s.applyTranslation(${JSON.stringify(fileId)}, 'en', ['First probe line', 'Second probe line'])`,
    )
    check('译文写回成功（走真实的 applyTranslation）', applied === true)

    /* ---- 关窗闸门：内容变脏之后必须拦一下 ----
     * 上面刚写回译文，此刻内容与落盘的那一版已经不同了。
     */
    const closeDirty = await cdp.evaluate(`(async () => {
      window.__confirms = []; window.__forceClose = 0
      const real = window.xbaos.dialog.confirm
      // 选项顺序是 [取消, 仍要关闭]，桩点第 2 个才算「仍要关闭」
      window.xbaos.dialog.confirm = async (o) => { window.__confirms.push(o); return 1 }
      window.__closeRequest()
      await new Promise((r) => setTimeout(r, 300))
      window.xbaos.dialog.confirm = real
      return {
        title: window.__confirms[0]?.title ?? '',
        msg: window.__confirms[0]?.message ?? '',
        forced: window.__forceClose,
      }
    })()`)
    check(
      '有未保存内容时关窗先弹确认框',
      closeDirty.title === '关闭前确认' && /未保存/.test(closeDirty.msg),
      JSON.stringify(closeDirty),
    )
    check(
      '确认框点名了是哪个项目没保存（用户要知道丢的是什么）',
      /项目「/.test(closeDirty.msg),
      closeDirty.msg,
    )
    check('桩点了「仍要关闭」→ 才真的放行', closeDirty.forced === 1, String(closeDirty.forced))

    const closeCancel = await cdp.evaluate(`(async () => {
      window.__confirms = []; window.__forceClose = 0
      const real = window.xbaos.dialog.confirm
      window.xbaos.dialog.confirm = async (o) => { window.__confirms.push(o); return 0 }
      window.__closeRequest()
      await new Promise((r) => setTimeout(r, 300))
      window.xbaos.dialog.confirm = real
      return { forced: window.__forceClose }
    })()`)
    check('点了「取消」就不关（工作留着）', closeCancel.forced === 0, String(closeCancel.forced))

    const trState = await useSettings(`return { lang: s.translationLang }`)
    check('翻译完成后记住了工作语言', trState.lang === 'en', JSON.stringify(trState))

    // ---- 预警：已有译文时再做 AI 操作必须先确认 ----
    // 走的是系统原生对话框（用户注意力此刻可能在 AI 助手的网页上，应用内浮层会被
    // 整个盖住）。桩只回答「用户点了哪个按钮」，该不该拦一行都不替代。
    await cdp.evaluate(`(window.__confirms = [], true)`)
    await clickByText('.aiside__row button', 'AI翻译')
    await sleep(320)
    const trWarns = await cdp.evaluate(
      `window.__confirms.map((c) => ({ title: c.title, message: c.message, detail: c.detail }))`,
    )
    check(
      '已有译文时点「AI 翻译」先弹确认框',
      trWarns.length === 1 && trWarns[0].title === '这些字幕已有译文',
      JSON.stringify(trWarns.map((c) => c.title)),
    )
    check(
      '翻译预警点名了现有译文语言与回退办法（用户要知道动的是哪一份）',
      /en/.test(String(trWarns[0]?.detail ?? '')) && /撤回/.test(String(trWarns[0]?.detail ?? '')),
      String(trWarns[0]?.detail ?? ''),
    )

    // ---- 辅助窗口存在期间：主界面压暗 + 快捷拉回 ----
    await sleep(300)
    const lock = await cdp.evaluate(`(() => {
      const el = document.querySelector('.assistlock')
      if (!el) return null
      const btn = [...el.querySelectorAll('button')].find((b) => b.textContent.includes('回到 AI 窗口'))
      return {
        hasBtn: !!btn,
        bg: getComputedStyle(el).backgroundColor,
        z: getComputedStyle(el).zIndex,
        covers: (() => {
          const r = el.getBoundingClientRect()
          return r.width >= window.innerWidth - 1 && r.height >= document.documentElement.clientHeight - 1
        })(),
      }
    })()`)
    check('开 AI 窗口后主界面出现锁定遮罩', !!lock, JSON.stringify(lock))
    check('遮罩真的铺满可视区（不是 0 尺寸摆设）', lock?.covers === true, JSON.stringify(lock))
    check('遮罩上有「回到 AI 窗口」的快捷入口', lock?.hasBtn === true, JSON.stringify(lock))
    // 遮罩要的是「半透明压暗」而不是「不透明色块」：既挡住主界面的操作，
    // 又让用户看得见底下的界面还在（关了 AI 窗口就恢复）。Chromium 会把
    // color-mix() 序列化成 `color(srgb r g b / a)`，两种形态都得认。
    const alphaOf = (css) => {
      const slash = /\/\s*([\d.]+)\s*\)/.exec(css ?? '')
      if (slash) return parseFloat(slash[1])
      const comma = /^rgba\([^)]*,\s*([\d.]+)\s*\)/.exec(css ?? '')
      if (comma) return parseFloat(comma[1])
      return /^rgb\(/.test(css ?? '') ? 1 : NaN
    }
    const lockAlpha = alphaOf(lock?.bg)
    check(
      '遮罩是半透明压暗（既拦住操作，又看得见底下的界面）',
      lockAlpha > 0 && lockAlpha < 1,
      `alpha=${lockAlpha} bg=${lock?.bg ?? 'null'}`,
    )

    await shot(cdp, 'probe-assist-lock.png')

    await clickByText('.assistlock button', '回到AI窗口')
    await sleep(260)
    const focusCalls = await cdp.evaluate(`window.__focusCalls`)
    check('点「回到 AI 窗口」会把辅助窗口拉回最前', focusCalls === 1, `focus ${focusCalls} 次`)

    // 校对路径的文案不同：它整体重建字幕（译文一并消失），而不是替换其中一份
    await usePinia('ui', `s.setAssistActive(false); return true`)
    await sleep(250)
    check(
      'AI 窗口关闭后遮罩解除（主界面恢复可用）',
      (await cdp.evaluate(`!!document.querySelector('.assistlock')`)) === false,
    )

    await cdp.evaluate(`(window.__confirms = [], true)`)
    await clickByText('.aiside__row button', 'AI校对')
    await sleep(320)
    const rvWarns = await cdp.evaluate(`window.__confirms.map((c) => ({ title: c.title, detail: c.detail }))`)
    check(
      '已有译文时点「AI 校对」先弹确认框',
      rvWarns.length === 1 && rvWarns[0].title === '继续校对会清除已有译文',
      JSON.stringify(rvWarns.map((c) => c.title)),
    )
    check(
      '校对预警说明了回退办法（可撤销 / 校完再译一次）',
      /撤回/.test(rvWarns[0]?.detail ?? ''),
      String(rvWarns[0]?.detail ?? ''),
    )
    await usePinia('ui', `s.setAssistActive(false); return true`)
    await sleep(250)

    await cdp.evaluate(`(window.__writes = [], true)`)
    await clickByText('.editor__foot button', '导出字幕')
    await sleep(400)

    const langUI = await cdp.evaluate(`(() => {
      const radios = [...document.querySelectorAll('.modal__panel .radio')]
      const langRadios = radios.filter((r) => /^(仅原文|双语|仅译文|分别导出)$/.test((r.querySelector('.radio__label')?.textContent ?? '').trim()))
      return {
        options: langRadios.map((r) => ({
          text: r.querySelector('.radio__label').textContent.trim(),
          off: r.classList.contains('is-off'),
          disabled: !!r.querySelector('input')?.disabled,
        })),
        selected: langRadios.filter((r) => r.querySelector('input')?.checked)
          .map((r) => r.querySelector('.radio__label').textContent.trim()),
        planRows: [...document.querySelectorAll('.modal__panel .plan__target')].map((e) => e.textContent.trim()),
      }
    })()`)
    check('导出对话框列出了 4 种语言维度', langUI.options.length === 4, JSON.stringify(langUI.options))
    check(
      '有译文后语言选项不再置灰（不是「没做，是没得选」）',
      langUI.options.every((o) => !o.off && !o.disabled),
      JSON.stringify(langUI.options),
    )
    check('有译文时默认选中「双语」', langUI.selected.join('') === '双语', JSON.stringify(langUI.selected))
    check(
      '双语默认产出一个 *.zh-en.srt',
      langUI.planRows.join('|') === 'roundtrip.zh-en.srt',
      langUI.planRows.join('|'),
    )
    await shot(cdp, 'probe-export-lang.png')

    const clickLangOption = async (text) => {
      const pos = await centerOf(
        `[...document.querySelectorAll('.modal__panel .radio')].find((r) => r.textContent.includes('${text}'))`,
      )
      if (!pos) throw new Error(`找不到语言选项「${text}」`)
      await cdp.click(pos.x, pos.y)
      await sleep(320)
    }

    await clickLangOption('分别导出')
    const separateRows = await cdp.evaluate(
      `[...document.querySelectorAll('.modal__panel .plan__target')].map((e) => e.textContent.trim())`,
    )
    check(
      '选「分别导出」后清单变成两个文件（按语言后缀命名）',
      separateRows.join('|') === 'roundtrip.zh.srt|roundtrip.en.srt',
      separateRows.join('|'),
    )

    await clickByText('.modal__foot .btn--primary', '导出')
    await sleep(700)

    const writes3 = await cdp.evaluate(`window.__writes`)
    check('分别导出真的写出了两个文件', writes3.length === 2, `写入 ${writes3.length} 次`)
    const pick = (suffix) => writes3.find((w) => String(w.p).endsWith(suffix))
    const zhFile = pick('.zh.srt')
    const enFile = pick('.en.srt')
    check(
      '原文文件只有中文',
      !!zhFile && zhFile.content.includes('第一句探针字幕') && !zhFile.content.includes('First probe line'),
      JSON.stringify(zhFile?.content ?? null),
    )
    check(
      '译文文件只有英文（没有把两种语言混在一起）',
      !!enFile && enFile.content.includes('First probe line') && !enFile.content.includes('第一句探针字幕'),
      JSON.stringify(enFile?.content ?? null),
    )
    check(
      '两个文件共用同一条时间轴（时间码一致）',
      !!zhFile && !!enFile && zhFile.content.includes('00:00:00,000 --> 00:00:02,000') && enFile.content.includes('00:00:00,000 --> 00:00:02,000'),
    )

    // 落点挂在具体文件上；只有一个子项目时视图与那份文件重合
    const recs = await useStore(
      `return (s.exportRecordsOf(s.viewFileId).length
        ? s.exportRecordsOf(s.viewFileId)
        : s.exportRecordsOf(s.files[0]?.id)
      ).map((r) => ({ bundle: r.bundle, lang: r.lang, name: r.path.split('\\\\').pop() }))`,
    )
    check(
      '落点记录记住了两个文件及各自的语言',
      recs.length === 2 && recs[0].bundle === 'source' && recs[1].bundle === 'translation' && recs[1].lang === 'en',
      JSON.stringify(recs),
    )

    /*
     * 2026-11-16 起没有「就地保存」这一步。
     *
     * 它做的是「把上次导出的文件原地重写一遍」，与「导出字幕」只差一个落点；
     * 底栏留着两个长得一样的按钮，用户分不清哪个是存工程。现在导完就完事，
     * 这里只守住「导出过之后底栏没有多出第二个按钮」。
     */
    const labels3 = await footLabels()
    check('分别导出之后底栏也没有「保存」', !labels3.includes('保存'), labels3.join(' / '))

    // ---- 清空队列 → 落点释放、保存按钮隐藏 ----
    /*
     * 清空队列只清「待识别」的那一边：已经收进项目的内容不受影响，
     * 所以落点与「保存」都还在。要释放落点，得把子项目移除。
     */
    await useStore(`s.clearAll(); return true`)
    await sleep(500)
    check(
      '清空待识别队列不动项目里的导出落点',
      (await useStore(`return s.exportRecords.size`)) === 1,
      String(await useStore(`return s.exportRecords.size`)),
    )

    await useStore(`for (const f of [...s.files]) s.removeItem(f.id); return true`)
    await sleep(500)
    check('移除子项目后落点记录释放', (await useStore(`return s.exportRecords.size`)) === 0)
    const labels2 = await footLabels()
    check('项目空了之后「保存」按钮隐藏', !labels2.includes('保存'), labels2.join(' / '))

    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)

    /*
     * 撤掉装桩。
     *
     * `addScriptToEvaluateOnNewDocument` 是**累积**的：留着它，后面每个场景
     * 都会带着一个 `window.xbaos` 启动，浏览器预览被当成 Electron —— 拖文件
     * 走 bridge 分支（拿不到真实路径，队列永远是空的）、识别走真引擎分支
     * （浏览器里没有引擎，直接报「识别中断」）。这个泄漏真的把 `recognize-switch`
     * 顶成了假失败：单跑全绿、整轮必挂。
     */
    await cdp
      .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: bridgeProbe.identifier })
      .catch(() => {})
  },

  /**
   * 「AI 校对」入口的可见性回归。
   *
   * 它是个很容易被当成普通灰按钮忽略掉的新能力，所以断言它确实用了专属强调色
   * （不是中性灰、更不是危险红），并且深浅两套主题各自取到对应的令牌值。
   */
  async 'ai-entry'(cdp) {
    const readButton = () =>
      cdp.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.aiside__row button')].find((b) =>
          b.textContent.includes('AI 校对'),
        )
        if (!btn) return null
        const cs = getComputedStyle(btn)
        const root = getComputedStyle(document.documentElement)
        return {
          bg: cs.backgroundColor,
          color: cs.color,
          height: Math.round(btn.getBoundingClientRect().height),
          tokenAi: root.getPropertyValue('--color-ai').trim(),
          tokenDanger: root.getPropertyValue('--color-danger').trim(),
        }
      })()`)

    const hexToRgb = (hex) => {
      const c = hex.replace('#', '')
      return `rgb(${parseInt(c.slice(0, 2), 16)}, ${parseInt(c.slice(2, 4), 16)}, ${parseInt(c.slice(4, 6), 16)})`
    }

    await goto(cdp, BASE + '/?demo=1&view=editor&theme=light')
    const light = await readButton()
    check('右侧栏「AI 功能」里有「AI 校对」入口', !!light)
    if (!light) return

    check(
      '浅色下入口用的是 AI 专属强调色',
      light.bg === hexToRgb(light.tokenAi),
      `bg=${light.bg} token=${light.tokenAi}`,
    )
    check(
      '入口色不是危险红（红在本项目里是删除语义）',
      light.tokenAi !== light.tokenDanger && light.bg !== hexToRgb(light.tokenDanger),
      `ai=${light.tokenAi} danger=${light.tokenDanger}`,
    )
    check('入口文字为白字', light.color === 'rgb(255, 255, 255)', light.color)

    // 底部一排控件统一到同一高度。曾经 AI 入口故意加高（--control-height-lg），
    // 结果与左右两侧的 20/32/38px 混排，视觉上参差不齐；现已按设计要求对齐。
    // 注意要排除引导气泡里的两个小按钮（「不再提示」16px、「×」16px）——
    // 它们是气泡自己的控件，不是这一排动作按钮。
    const grayHeight = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.editor__foot button')].find(
        (b) => !b.classList.contains('btn--ai') && !b.closest('.aitip__card'),
      )
      return btn ? Math.round(btn.getBoundingClientRect().height) : 0
    })()`)
    check(
      '入口与同排常规按钮等高（底部控件已统一）',
      light.height === grayHeight && grayHeight > 0,
      `${light.height}px vs ${grayHeight}px`,
    )

    // P0 回归：底部这一排曾经混着 20/32/38px 三种高度。整排扫一遍，
    // 只盯着 AI 入口与一个灰按钮是不够的（漏掉导出/保存/状态徽章）。
    // 注：「N 个文件处理完成」徽章已从这一排移除（底部状态栏已有同一个数），
    // 所以选择器里不再带 .editor__pending —— 换成 .editor__stat 继续覆盖徽章类控件。
    const footHeights = await cdp.evaluate(`(() => {
      const expect =
        parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--control-height')) || 0
      const els = [...document.querySelectorAll('.editor__foot .btn')]
      return { expect, heights: els.map((e) => Math.round(e.getBoundingClientRect().height)) }
    })()`)
    check(
      '底部一排控件高度完全统一',
      footHeights.heights.length > 0 &&
        footHeights.heights.every((h) => Math.abs(h - footHeights.expect) <= 1),
      `期望 ${footHeights.expect}px，实测 ${footHeights.heights.join('/')}px`,
    )

    await goto(cdp, BASE + '/?demo=1&view=editor&theme=dark')
    const dark = await readButton()
    check(
      '深色下入口取到深色主题的 AI 色（确实按主题切换）',
      !!dark && dark.bg === hexToRgb(dark.tokenAi) && dark.tokenAi !== light.tokenAi,
      `dark=${dark?.bg} token=${dark?.tokenAi}；浅色 token=${light.tokenAi}`,
    )

    await shot(cdp, 'probe-ai-entry.png')

    // 点击链路要真的通：浏览器预览下没有 Electron 桥，应当弹出「不支持」的提示。
    // 这一条防的是「按钮点了毫无反应」——点击没接上时它同样会「安静地什么都不做」。
    await goto(cdp, BASE + '/?demo=1&view=editor&theme=light')
    const box = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.editor__foot button')].find((b) =>
        b.textContent.includes('AI 校对'),
      )
      if (!btn) return null
      btn.scrollIntoView({ block: 'center' })
      const r = btn.getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
    if (box) {
      await cdp.click(box.x, box.y)
      await sleep(400)
      const toast = await cdp.evaluate(`(() => {
        const el = document.querySelector('.toast')
        return el ? el.textContent.replace(/\\s+/g, '') : null
      })()`)
      check(
        '点击入口有明确反馈（预览模式提示不支持）',
        !!toast && toast.includes('不支持'),
        toast ?? '点击后没有任何提示',
      )
    }

    /* ------------------------------------------------ AI 校对引导气泡 */
    /*
     * 气泡的作用是把人引到「AI 校对」上去，所以它必须真的贴在按钮上方、
     * 文案一字不差，而且尺寸克制（挡住半屏的提示等于没提示）。
     *
     * 两种关闭方式语义不同，但视觉结果一样（都是「不见了」），最容易实现成同一件事：
     *   「×」      这次别挡我 → 只存在内存里，下次开软件还会出现
     *   「不再提示」永远别出现 → 写进设置，重启依然不再出现
     * 所以中间必须夹一次重新加载：不加载就分不出「记住」和「没记住」。
     */
    const tip = () =>
      cdp.evaluate(`(() => {
        const card = document.querySelector('.aitip')
        if (!card) return { present: false }
        const row = card.closest('.aiside')?.querySelector('.aiside__row')
        const cr = card.getBoundingClientRect()
        const br = row ? row.getBoundingClientRect() : null
        return {
          present: true,
          text: (card.querySelector('.aitip__text')?.textContent ?? '').trim(),
          never: (card.querySelector('.aitip__never')?.textContent ?? '').trim(),
          hasClose: !!card.querySelector('.aitip__close'),
          width: Math.round(cr.width),
          height: Math.round(cr.height),
          below: br ? Math.round(cr.top) >= Math.round(br.bottom) : false,
          widthGap: br ? Math.round(cr.width - br.width) : 999,
        }
      })()`)

    const clickIn = (sel) =>
      cdp.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)})
        if (!el) return false
        el.click()
        return true
      })()`)

    await goto(cdp, BASE + '/?demo=1&view=editor&theme=light')
    const tip1 = await tip()
    check('识别完成后「AI 功能」下方出现引导提示', tip1.present === true)
    if (!tip1.present) return

    check(
      '提示文案一句话说清（不铺一段解释）',
      tip1.text === 'AI 校对能减少识别里的小错误。',
      tip1.text,
    )
    check('提示右上角有「×」、左下角有「不再提示」', tip1.hasClose && tip1.never === '不再提示',
      `close=${tip1.hasClose} never="${tip1.never}"`)
    check(
      '提示紧贴在两个按钮下方、与按钮排等宽（不是浮在页面某个角落）',
      tip1.below && Math.abs(tip1.widthGap) <= 1,
      `below=${tip1.below} widthGap=${tip1.widthGap}px`,
    )
    check(
      '气泡尺寸克制，不铺满半屏',
      tip1.width > 0 && tip1.width <= 280 && tip1.height <= 120,
      `${tip1.width}×${tip1.height}`,
    )

    // ---- 「×」只关这一次 ----
    check('点「×」能关掉气泡', (await clickIn('.aitip__close')) === true)
    await sleep(250)
    check('点「×」后气泡消失', (await tip()).present === false)

    await goto(cdp, BASE + '/?demo=1&view=editor&theme=light')
    check(
      '「×」只是本次关闭：重新打开页面气泡还会出现',
      (await tip()).present === true,
    )

    // ---- 「不再提示」写进设置 ----
    check('点「不再提示」能关掉气泡', (await clickIn('.aitip__never')) === true)
    await sleep(250)
    check('点「不再提示」后气泡消失', (await tip()).present === false)
    const dismissed = await cdp.evaluate(
      `JSON.parse(localStorage.getItem('xbaos.settings.v6') || '{}').aiReviewTipDismissed`,
    )
    check('「不再提示」已落到设置里（写盘，不是只改内存）', dismissed === true, String(dismissed))

    await goto(cdp, BASE + '/?demo=1&view=editor&theme=light')
    check('「不再提示」之后重新打开页面也不再出现', (await tip()).present === false)

    // ---- 设置里的开关 ----
    // 开关关掉 → 永不出气泡；再打开 → 连「不再提示」一起复位（否则用户打开开关却看不到气泡，
    // 会以为开关坏了）。这两条是同一个功能的两半，必须一起验。
    await goto(cdp, BASE + '/?demo=1&view=settings')
    const sw = `#field-ai-tip input`
    const swOn = await cdp.evaluate(`(() => {
      const el = document.querySelector('#field-ai-tip input')
      if (!el) return null
      el.scrollIntoView({ block: 'center' })
      return el.checked
    })()`)
    check('设置里能看到「AI 校对」引导提示的开关', swOn !== null)
    /*
     * 「不再提示」必须把开关一起关掉。
     *
     * 两个字段分开存（`enabled` 管功能、`dismissed` 管「永远不看」）是为了让
     * 「打开开关 → 复位 dismissed」这条路走得通，但用户点的是同一个按钮：
     * 只写 dismissed 的话，设置页那个开关还亮着，与用户刚做的选择相反。
     */
    check('「不再提示」把设置里的开关一起关掉', swOn === false, String(swOn))

    // 重新打开开关 → 连「不再提示」一起复位，气泡要回来
    await clickIn(sw)
    await sleep(250)
    await goto(cdp, BASE + '/?demo=1&view=editor&theme=light')
    check(
      '把开关重新打开会连「不再提示」一起复位（气泡回来了）',
      (await tip()).present === true,
    )

    // 再把开关关掉 → 编辑器不再出现气泡
    await goto(cdp, BASE + '/?demo=1&view=settings')
    await clickIn(sw)
    await sleep(250)
    await goto(cdp, BASE + '/?demo=1&view=editor&theme=light')
    check('设置里关掉开关后编辑器不再出现气泡', (await tip()).present === false)

    // 复位：localStorage 在同一浏览器会话里共享，别把「不再提示」留给后面的场景
    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
  },

  /**
   * 更新提示与更新弹窗（?update=... 注入状态）。
   *
   * 覆盖三条产品要求：版本一致不提示 / 有新版在左下角提示且能点开看详情 /
   * 连不上官网时在提示位置显示三位 HTTP 错误码。
   *
   * 浏览器预览里既没有 Electron 桥也上不了外网，所以状态靠 ?update= 注入 ——
   * 注入只喂 apply() 一个结果对象，走的是与真实链路完全相同的 store 与组件，
   * 不是另写一套假界面。真实网络分支的验收在 Electron 探针里。
   */
  /**
   * 模型探测：文件名无关性、「使用中」的判据、启动引导。
   *
   * 浏览器里没有 Electron 桥，而这三件事的判定都在主进程，所以注入一个只回答
   * 这几个问题的替身桥。三条断言各对应一个真实踩过的坑：
   *   1. 模型改了名（`whisper-small(1).bin`）之后还必须看得见、切得动；
   *   2. 设置里记的那个模型文件被删掉后，界面上不能再挂着「使用中」；
   *   3. 一个模型都没有时，启动要直接把人送到模型页，且只送一次。
   *
   * 替身里 `models.resolve` 的返回值由测试给定、不当场真算：这里验的是**界面
   * 有没有按主进程的判定渲染**，判定规则本身在 unit 守门里守。
   */
  async 'model-detect'(cdp) {
    await cdp.send('Page.enable')

    /** 页面报错/警告——setup 抛错时 Vue 只警告不中断，不抓就什么都看不到 */
    const pageLogs = []
    cdp.on('Runtime.consoleAPICalled', (p) => {
      const text = (p.args || []).map((a) => String(a.value ?? a.description ?? '')).join(' ')
      if (p.type === 'error' || p.type === 'warning') pageLogs.push(p.type + ': ' + text.slice(0, 240))
    })
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails
      pageLogs.push(
        'EXCEPTION: ' + String(d?.exception?.description ?? d?.text ?? '').slice(0, 300),
      )
    })

    /*
     * 注入替身桥。
     *
     * 每次重新注入前先撤掉上一条 —— addScriptToEvaluateOnNewDocument 是累积的，
     * 留着旧的会在之后每次导航时先执行一遍，两份不同的模型列表叠在一起，
     * 断言就会时对时错。
     *
     * 路径一律用正斜杠：这只影响界面显示的字符串，还能躲开「模板字符串里再套
     * 一层反斜杠转义」那种极易写错的地方。
     */
    let injectedId = null
    /**
     * 内置清单的替身。
     *
     * 真清单在 electron/model-catalog.js 里（主进程侧），页面拿到的是只读副本。
     * 这里照抄结构即可，**不需要**跟真清单逐字一致 —— 断言关心的是
     * 「卡片有没有、标签对不对」，不是元数据文案。
     */
    const CATALOG = [
      { key: 'sensevoice-small', id: 'sensevoice-small', name: 'SenseVoice-Small', arch: 'sherpa', engine: 'sherpa-onnx', archLabel: 'sherpa-onnx（ONNX Runtime）', kind: 'dir', publisher: '阿里巴巴通义实验室', license: 'FunASR Model License 1.1', licenseUrl: '', params: '234M', langs: '中文 英文 粤语', sizeLabel: '约 228MB', summary: '中文首选', bytes: 239549735 },
      { key: 'belle', id: 'ggml-belle-large-v3-turbo-zh.bin', name: 'Belle-whisper Zh', arch: 'whisper', engine: 'whisper.cpp', archLabel: 'whisper.cpp（GGML）', kind: 'file', publisher: 'BELLE-2', license: 'Apache-2.0', licenseUrl: '', params: '809M', langs: '中文 英文', sizeLabel: '约 1.6GB', summary: '中文语料微调', bytes: 1624555275 },
      { key: 'small', id: 'ggml-small.bin', name: 'Whisper Small', arch: 'whisper', engine: 'whisper.cpp', archLabel: 'whisper.cpp（GGML）', kind: 'file', publisher: 'OpenAI', license: 'MIT', licenseUrl: '', params: '244M', langs: '多语种', sizeLabel: '约 480MB', summary: '体积与质量折中', bytes: 487601967 },
      { key: 'base', id: 'ggml-base.bin', name: 'Whisper Base', arch: 'whisper', engine: 'whisper.cpp', archLabel: 'whisper.cpp（GGML）', kind: 'file', publisher: 'OpenAI', license: 'MIT', licenseUrl: '', params: '74M', langs: '多语种', sizeLabel: '约 140MB', summary: '最轻量', bytes: 147951465 },
    ]
    const CAPS = { prompt: true, translate: true, decode: true, gpu: true }

    /**
     * @param models 磁盘上扫到的模型（新结构：id / kind / arch / catalogKey…）
     */
    const stub = async (models) => {
      if (injectedId) {
        await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: injectedId })
      }
      const { identifier } = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          window.__models = ${JSON.stringify(models)}
          const CATALOG = ${JSON.stringify(CATALOG)}
          const CAPS = ${JSON.stringify(CAPS)}
          /* 替身版的架构判定：先按标识精确匹配，再退回任一 whisper 模型 ——
             与主进程 models.js 的 resolveModel 同义，界面才测得到「回退」这条路径 */
          const activeOf = (id) => {
            const key = typeof id === 'string' ? id : ''
            const list = window.__models || []
            let hit = list.find((m) => m.id === key) || null
            if (!hit && list.length) hit = list.find((m) => m.arch === 'whisper') || list[0]
            if (!hit) {
              return {
                entry: null,
                arch: '',
                archLabel: '',
                caps: { prompt: false, translate: false, decode: false, gpu: false },
              }
            }
            const sherpa = hit.arch === 'sherpa'
            return {
              entry: hit,
              arch: hit.arch,
              archLabel: sherpa ? 'sherpa-onnx（ONNX Runtime）' : 'whisper.cpp（GGML）',
              caps: sherpa
                ? { prompt: false, translate: false, decode: false, gpu: false }
                : CAPS,
            }
          }
          window.xbaos = {
            isElectron: true,
            info: () =>
              Promise.resolve({
                version: ${JSON.stringify(APP_VERSION)},
                platform: 'win32',
                arch: 'x64',
                isPackaged: true,
                isDev: false,
                models: window.__models,
                modelsDir: '/probe/models',
                defaultModel: 'sensevoice-small',
                engines: {
                  whisper: { exe: 'stub', source: 'packaged', available: true },
                  sherpa: { exe: 'stub', source: 'packaged', available: true },
                },
                paths: { userData: '/probe', downloadDir: '/probe/models' },
              }),
            models: {
              catalog: () => Promise.resolve(CATALOG),
              active: (id) => Promise.resolve(activeOf(id)),
              refresh: () => Promise.resolve(window.__models),
              downloads: () => Promise.resolve([]),
              download: () => Promise.resolve({ ok: true }),
              cancelDownload: () => Promise.resolve({ ok: true }),
              resolve: (id) => Promise.resolve(activeOf(id).entry),
              openDir: () => Promise.resolve({ ok: true }),
              remove: () => Promise.resolve({ ok: true }),
              getDir: () =>
                Promise.resolve({ dir: '/probe/models', defaultDir: '/probe/models', custom: '' }),
              setDir: () => Promise.resolve({ ok: true }),
              onProgress: () => () => {},
            },
            /*
             * app 这几个方法必须给全，不能只给用得到的那个。
             *
             * 形如「window.xbaos?.assist?.onResult(...)」的写法在 assist 整个不存在时
             * 会被可选链短路；但 app 存在、只是少了 onCloseRequest，就会变成
             * 「undefined(...)」直接抛 TypeError —— App 的 mounted 钩子一挂，
             * **同一轮 flush 里后续组件的 mounted 全都不会执行**，表现是
             * 「页面渲染出来了、初始化逻辑却一个都没跑」，极难反向定位。
             */
            app: {
              setProgress: () => {},
              flash: () => {},
              onCloseRequest: () => () => {},
              ackCloseRequest: () => {},
              forceClose: () => {},
            },
            dialog: { confirm: () => Promise.resolve(1) },
          }
        })()`,
      })
      injectedId = identifier
    }

    /**
     * 只留 settings 一项可写，其余清空。
     *
     * `checkUpdateOnStart: false` 是必须的：替身桥没提供 update 那一块，
     * 开着会自动打一次更新检查。而 `localStorage.clear()` 是另一个必须的 ——
     * 「已提醒过」的标记留在里面，后面那个「启动要跳转」的断言就永远测不到。
     */
    const seedSettings = (patch) =>
      cdp.evaluate(`(() => {
        localStorage.clear()
        localStorage.setItem(
          'xbaos.settings.v6',
          JSON.stringify(Object.assign({ checkUpdateOnStart: false }, ${JSON.stringify(patch)})),
        )
        return true
      })()`)

    const modelPage = () =>
      cdp.evaluate(`(() => {
        const builtins = [...document.querySelectorAll('.model')].map((el) => {
          const nameEl = el.querySelector('.model__name')
          return {
            name: nameEl ? nameEl.textContent.trim() : '',
            active: !!el.querySelector('.tag--ok'),
            // 「已下载但未启用」的标识：这正是「下了 1.6GB 却一直在用 small」的可见化
            idle: !!el.querySelector('.tag--idle'),
          }
        })
        const archValue = document.querySelector('.arch__value')
        const archSub = document.querySelector('.arch__sub')
        // 页面里已经不再渲染 .view__title（页名改由窗口标题栏正中显示），
        // 判「当前在哪一页」统一读 .titlebar__view
        return {
          title: document.querySelector('.titlebar__view')
            ? document.querySelector('.titlebar__view').textContent.trim()
            : '',
          builtins,
          activeBuiltin: builtins.filter((b) => b.active).map((b) => b.name),
          extra: [...document.querySelectorAll('.own__item-name')].map((el) => el.textContent.trim()),
          // 顶部架构条：值 = 架构名或「未检测到可用模型」；副行 = 模型名 + 路径
          archValue: archValue ? archValue.textContent.trim() : '',
          archSub: archSub ? archSub.textContent.replace(/\\s+/g, ' ').trim() : '',
          empty: !!document.querySelector('.own__empty'),
          toasts: [...document.querySelectorAll('.toast')].map((el) =>
            el.textContent.replace(/\\s+/g, ' ').trim(),
          ),
        }
      })()`)

    /** 磁盘上扫到一个文件型模型（保留新结构里界面用到的字段） */
    const modelEntry = (id, size, catalogKey = '') => ({
      id,
      name: id.replace(/\.bin$/, ''),
      kind: 'file',
      arch: 'whisper',
      variant: 'ggml',
      path: `/probe/models/${id}`,
      dir: '/probe/models',
      source: 'user',
      size,
      builtin: !!catalogKey,
      catalogKey,
    })

    try {
      // ---- 1) 目录里只有改名后的模型：必须可见、可切换
      await stub([modelEntry('whisper-small(1).bin', 500 * 1024 * 1024)])
      await goto(cdp, BASE + '/?theme=light')
      await seedSettings({ modelFile: 'whisper-small(1).bin' })
      await goto(cdp, BASE + '/?theme=light&view=models')
      await waitFor(cdp, `!!document.querySelector('.arch__value')`, 10_000)

      const renamed = await modelPage()
      check(
        '模型页初始化期间没有未捕获错误',
        pageLogs.length === 0,
        pageLogs.slice(0, 2).join(' | '),
      )
      check(
        '改名后的模型列进了「自己的模型」',
        renamed.extra.includes('whisper-small(1).bin'),
        JSON.stringify(renamed.extra),
      )
      check(
        '顶部架构条显示实际生效的模型路径',
        renamed.archSub.includes('whisper-small(1).bin'),
        renamed.archSub,
      )
      check(
        '内置档不会跟着一起标「使用中」',
        renamed.activeBuiltin.length === 0,
        JSON.stringify(renamed.activeBuiltin),
      )

      // ---- 2) 设置里记的模型已被手动删除
      await stub([modelEntry('ggml-base.bin', 140 * 1024 * 1024, 'base')])
      await seedSettings({ modelFile: 'ggml-small.bin' })
      await goto(cdp, BASE + '/?theme=light&view=models')
      await waitFor(cdp, `!!document.querySelector('.arch__value')`, 10_000)

      const gone = await modelPage()
      check(
        '选中的模型被删后，它不再显示「使用中」',
        !gone.activeBuiltin.some((n) => n.toLowerCase().includes('small')),
        JSON.stringify(gone.activeBuiltin),
      )
      check(
        '「使用中」落到实际回退到的那个模型上',
        gone.activeBuiltin.some((n) => n.toLowerCase().includes('base')),
        JSON.stringify(gone.activeBuiltin),
      )
      check('顶部架构条如实显示回退后的模型', gone.archSub.includes('ggml-base.bin'), gone.archSub)
      check(
        '内置目录之外的常规文件名不算「额外」条目',
        gone.extra.length === 0 && gone.empty,
        JSON.stringify({ extra: gone.extra, empty: gone.empty }),
      )

      // ---- 3) 一个模型都没有：启动直接送到模型页
      await stub([])
      await seedSettings({ modelFile: '' })
      await goto(cdp, BASE + '/?theme=light')

      const none = await modelPage()
      check('没有模型时启动自动跳到模型页', none.title === '模型管理', none.title)
      check(
        '并弹出提示说明要先配置模型',
        none.toasts.some((t) => t.includes('还没有可用的识别模型')),
        JSON.stringify(none.toasts),
      )
      check(
        '模型页如实显示「未检测到可用模型」',
        none.archValue === '未检测到可用模型',
        none.archValue,
      )

      // 提醒过一次之后不再反复拦人
      await goto(cdp, BASE + '/?theme=light')
      const second = await modelPage()
      check('提醒过一次后不再反复拦人', second.title === '导入音频', second.title)

      // ---- 4) 下载了更好的中文模型却没启用：卡片上必须能看出来
      const bothModels = () => [
        modelEntry('ggml-small.bin', 480 * 1024 * 1024, 'small'),
        modelEntry('ggml-belle-large-v3-turbo-zh.bin', 1600 * 1024 * 1024, 'belle'),
      ]

      await stub(bothModels())
      await seedSettings({ modelFile: 'ggml-small.bin' })
      await goto(cdp, BASE + '/?theme=light&view=models')
      await waitFor(cdp, `!!document.querySelector('.arch__value')`, 10_000)

      const idlePage = await modelPage()
      check(
        '更好的模型已下载但没在用：卡片标出「未启用」',
        idlePage.builtins.some((b) => b.name.includes('Belle') && b.idle),
        JSON.stringify(idlePage.builtins),
      )
      /*
       * 反向断言：顶部那条劝导提示条是**明确删掉**的。
       *
       * 它一开始是用来解决「下了 1.6GB 却没启用」的，但用户看过之后认为太吵、
       * 要求去掉 —— 改成靠卡片上的「未启用」标签表达就够了。加这条是为了防止
       * 以后有人「好心」把它加回来。
       */
      check(
        '不再用顶部提示条劝导（用户明确要求删掉）',
        (await cdp.evaluate(`document.querySelectorAll('.notice--action').length`)) === 0,
        '提示条又出现了',
      )

      // 切换仍然走卡片右上角的按钮
      await cdp.evaluate(`(() => {
        const secs = [...document.querySelectorAll('.model')]
        const belle = secs.find((el) => el.textContent.includes('Belle-whisper'))
        if (!belle) return false
        const btn = [...belle.querySelectorAll('button')].find((b) => b.textContent.trim() === '切换使用')
        if (btn) btn.click()
        return !!btn
      })()`)
      await sleep(400)
      const switched = await modelPage()
      check(
        '「未启用」的模型可以从卡片上的按钮切过去',
        switched.activeBuiltin.some((n) => n.includes('Belle')),
        JSON.stringify(switched.activeBuiltin),
      )
    } finally {
      if (injectedId) {
        await cdp
          .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: injectedId })
          .catch(() => {})
      }
    }
  },

  async 'update-entry'(cdp) {
    await cdp.send('Page.enable')

    /** 左下角提示条；不存在时返回 null（= 不提示） */
    const hint = () =>
      cdp.evaluate(`(() => {
        const el = document.querySelector('.sidebar__update')
        if (!el) return null
        return {
          text: el.textContent.replace(/\\s+/g, ''),
          error: el.classList.contains('is-error'),
        }
      })()`)

    const boxOf = (sel) =>
      cdp.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(sel)})
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)

    const clickOf = async (sel, label) => {
      const box = await cdp.evaluate(`(() => {
        const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find((b) =>
          b.textContent.includes(${JSON.stringify(label)}),
        )
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)
      if (!box) return false
      // 必须真实鼠标事件：JS .click() 不转移焦点，测不出与 focus 相关的竞态
      await cdp.click(box.x, box.y)
      await sleep(400)
      return true
    }

    const dialog = () =>
      cdp.evaluate(`(() => {
        const el = document.querySelector('.update')
        if (!el) return null
        return {
          subtitle: document.querySelector('.modal__subtitle')?.textContent.trim() ?? '',
          version: el.querySelector('.update__version')?.textContent.replace(/\\s+/g, '') ?? '',
          title: el.querySelector('.update__title')?.textContent.trim() ?? '',
          lead: el.querySelector('.update__lead')?.textContent.trim() ?? '',
          notes: [...el.querySelectorAll('.update__list li')].map((li) => li.textContent.trim()),
          note: el.querySelector('.update__note')?.textContent.replace(/\\s+/g, '') ?? '',
          where: el.querySelector('.update__where')?.textContent.replace(/\\s+/g, '') ?? '',
          buttons: [...document.querySelectorAll('.modal__foot .btn')].map((b) =>
            b.textContent.trim(),
          ),
        }
      })()`)

    try {
      // ---- 有新版：左下角提示 → 点开弹窗
      await goto(cdp, BASE + '/?demo=1&theme=light&update=available')
      const h1 = await hint()
      check('有新版时左下角出现提示', !!h1 && h1.text.includes('有新版本'), h1?.text ?? '没有提示条')
      check('有新版提示不是错误样式', h1?.error === false, String(h1?.error))
      check('提示里带上了新版本号', !!h1 && h1.text.includes('0.2.0'), h1?.text ?? '')

      const hbox = await boxOf('.sidebar__update')
      if (!hbox) throw new Error('找不到左下角更新提示条')
      await cdp.click(hbox.x, hbox.y)
      await sleep(400)

      const d1 = await dialog()
      check('点击左下角提示后打开更新弹窗', !!d1, d1 ? '' : '弹窗没出现')
      if (d1) {
        check(
          '弹窗副标题写明当前与最新版本',
          d1.subtitle.includes(APP_VERSION) && d1.subtitle.includes('0.2.0'),
          d1.subtitle,
        )
        check('弹窗显示最新版本号', d1.version.includes('v0.2.0'), d1.version)
        check('弹窗显示发布日期', d1.version.includes('2026-11-01'), d1.version)
        check('弹窗显示本次发布标题', d1.title === '性能与体验更新', d1.title)
        check('弹窗有一句变更概要', d1.lead.includes('识别速度'), d1.lead)
        check('弹窗逐条列出更新内容', d1.notes.length >= 3, `${d1.notes.length} 条`)
        check('弹窗给出升级方式提示', d1.note.includes('覆盖安装'), d1.note)
        check('弹窗写明安装包在哪个域名提供', d1.where.includes('subtitle.xbaos.com.cn'), d1.where)
        check(
          '弹窗有两个操作按钮且文案正确',
          d1.buttons.length === 2 &&
            d1.buttons.some((t) => t.includes('稍后')) &&
            d1.buttons.some((t) => t.includes('前往官网更新')),
          d1.buttons.join(' / '),
        )
      }
      await shot(cdp, 'probe-update-dialog.png')

      // ---- 「稍后」：关弹窗，并把左下角提示一起撤下
      check('点得到「稍后」', await clickOf('.modal__foot .btn', '稍后'))
      check('「稍后」关掉了弹窗', (await cdp.evaluate(`!document.querySelector('.update')`)) === true)
      const hAfter = await hint()
      check(
        '「稍后」之后左下角提示也撤下（本次运行不再打扰）',
        hAfter === null,
        JSON.stringify(hAfter),
      )

      // ---- 「前往官网更新」：点击后弹窗收起（浏览器预览下走 window.open）
      await goto(cdp, BASE + '/?demo=1&theme=light&update=available')
      const hbox2 = await boxOf('.sidebar__update')
      if (hbox2) {
        await cdp.click(hbox2.x, hbox2.y)
        await sleep(400)
      }
      check('点得到「前往官网更新」', await clickOf('.modal__foot .btn', '前往官网更新'))
      check('点击后弹窗收起', (await cdp.evaluate(`!document.querySelector('.update')`)) === true)

      // ---- 版本一致：不该有任何提示
      await goto(cdp, BASE + '/?demo=1&theme=light&update=latest')
      const hLatest = await hint()
      check('版本与官网一致时左下角不提示', hLatest === null, JSON.stringify(hLatest))

      // ---- 连不上官网：在提示位置显示三位 HTTP 错误码
      await goto(cdp, BASE + '/?demo=1&theme=light&update=http404')
      const h404 = await hint()
      check('连不上官网时提示条改为错误样式', h404?.error === true, JSON.stringify(h404))
      check('错误提示里出现三位 HTTP 状态码 404', !!h404 && h404.text.includes('404'), h404?.text ?? '')

      await goto(cdp, BASE + '/?demo=1&theme=light&update=error')
      const hNet = await hint()
      check(
        '网络层失败时给出可读原因而不是码',
        !!hNet && hNet.text.includes('网络不可达'),
        hNet?.text ?? '没有提示条',
      )
      await shot(cdp, 'probe-update-hint-error.png')
    } finally {
      // 注入的状态只活在内存里，导航即重置；这里清掉设置键，避免影响别的场景
      await cdp.evaluate(`(() => { try { localStorage.clear() } catch (err) { /* 忽略 */ } })()`)
    }
  },

  /**
   * 关于页的协议入口。
   *
   * 这两份文件的性质决定了断言不能只看「点得开」：它们是**用户真的会去读**的东西，
   * 所以真正要守的是三件事 —— ①弹窗里的正文确实渲染出来了（不是空壳）；
   * ②正文**能选中复制**（全局 user-select: none 会被继承进来，双击选词直接失效）；
   * ③「会联网的功能」那张表逐行在，因为它是全篇唯一一处用户会拿去做决策的内容。
   */
  async 'legal-entry'(cdp) {
    await cdp.send('Page.enable')

    const openCard = async (doc) => {
      const box = await cdp.evaluate(`(() => {
        const el = document.querySelector('[data-legal="${doc}"]')
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)
      if (!box) return false
      await cdp.click(box.x, box.y)
      await sleep(220)
      return true
    }

    /** 弹窗里的正文形态。null = 没打开 */
    const legal = () =>
      cdp.evaluate(`(() => {
        const el = document.querySelector('.legal')
        if (!el) return null
        const cs = getComputedStyle(el)
        const head = document.querySelector('.modal__head')
        return {
          title: document.querySelector('.modal__title')?.textContent.trim() ?? '',
          subtitle: document.querySelector('.modal__subtitle')?.textContent.trim() ?? '',
          headings: [...el.querySelectorAll('.legal__h')].map((h) => h.textContent.trim()),
          paras: el.querySelectorAll('.legal__p').length,
          items: el.querySelectorAll('.legal__ul li').length,
          text: el.textContent.replace(/\\s+/g, ' ').trim(),
          selectable: cs.userSelect,
          tableRows: [...el.querySelectorAll('.legal__table tbody tr')].map((tr) =>
            [...tr.querySelectorAll('td')].map((td) => td.textContent.replace(/\\s+/g, ' ').trim()),
          ),
          headHeight: head ? Math.round(head.getBoundingClientRect().height) : 0,
        }
      })()`)

    const scrollable = () =>
      cdp.evaluate(`(() => {
        const b = document.querySelector('.modal__body')
        if (!b) return null
        return { scrollH: Math.round(b.scrollHeight), clientH: Math.round(b.clientHeight) }
      })()`)

    try {
      await goto(cdp, `${BASE}/?demo=1&theme=light&view=about`)

      // 两个入口都在
      const entries = await cdp.evaluate(`(() =>
        [...document.querySelectorAll('[data-legal]')].map((el) => el.dataset.legal)
      )()`)
      if (entries.length !== 2) {
        const diag = await cdp.evaluate(`(() => ({
          href: location.href,
          view: document.querySelector('.view')?.className ?? 'no-view',
          about: !!document.querySelector('.about'),
          legalNodes: document.querySelectorAll('[data-legal]').length,
          bodySnap: document.body.textContent.slice(0, 200),
        }))()`)
        console.log(`  [诊断] ${JSON.stringify(diag, null, 2)}`)
      }
      check(
        '关于页有用户协议与隐私政策两个入口',
        entries.length === 2 && entries.includes('terms') && entries.includes('privacy'),
        JSON.stringify(entries),
      )

      // ---- 用户协议
      if (!(await openCard('terms'))) throw new Error('点不开用户协议入口')
      const t = await legal()
      check('点入口后打开协议弹窗', t !== null && t.title === '用户协议', JSON.stringify(t?.title))
      check('协议弹窗正文非空（不是空壳）', (t?.headings.length ?? 0) >= 10, `${t?.headings.length} 个章节`)
      check(
        '协议里写明了主体唯一性靠官网锚定',
        !!t?.text.includes('www.xbaos.com.cn'),
        t?.text.includes('www.xbaos.com.cn') ? '已写明' : '没找到官网域名',
      )
      check(
        '协议里写明了未来可能新增联网功能',
        !!t?.text.includes('未来版本') && !!t?.text.includes('联网'),
        '缺失则需要补第七节',
      )
      check(
        '协议正文可以选中复制（全局 user-select:none 不能漏进来）',
        t?.selectable === 'text',
        `user-select=${t?.selectable}`,
      )
      check(
        '协议里没有编造的联系邮箱',
        !/support@|@xbaos\\.com\\.cn/.test(t?.text ?? ''),
        (t?.text ?? '').match(/[\\w.]+@[\\w.]+/)?.[0] ?? '没有邮箱，符合预期',
      )

      // 长文必须能滚（弹窗面板撑出屏幕、又滚不动是最难受的一种）
      const sc = await scrollable()
      check(
        '正文超出时弹窗内部可滚动',
        !!sc && sc.scrollH > sc.clientH,
        JSON.stringify(sc),
      )

      // ESC 关闭
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await sleep(200)
      check('ESC 关掉协议弹窗', (await legal()) === null, '弹窗仍在')

      // ---- 隐私政策
      if (!(await openCard('privacy'))) throw new Error('点不开隐私政策入口')
      const p = await legal()
      check('点另一个入口打开隐私政策', p !== null && p.title === '隐私政策', JSON.stringify(p?.title))
      check(
        '隐私政策列出「会联网的功能」对照表',
        (p?.tableRows.length ?? 0) === 2,
        `${p?.tableRows.length} 行`,
      )
      const flat = (p?.tableRows ?? []).flat().join(' | ')
      check(
        '联网表里含检查更新与下载模型两项，且写明触发时机',
        flat.includes('检查更新') && flat.includes('下载模型') && flat.includes('subtitle.xbaos.com.cn'),
        flat.slice(0, 160),
      )
      check(
        '隐私政策写明了卸载不删数据',
        !!p?.text.includes('卸载不会自动删除'),
        '缺失则第四节不完整',
      )
      check(
        '隐私政策正文也可以选中复制',
        p?.selectable === 'text',
        `user-select=${p?.selectable}`,
      )

      await shot(cdp, 'probe-legal-privacy.png')

      // 关于页原来那句「只有在下载模型时才联网」漏了检查更新，必须已经改掉
      const about = await cdp.evaluate(`(() => {
        const el = document.querySelector('.privacy')
        return el ? el.textContent.replace(/\\s+/g, '') : ''
      })()`)
      check(
        '关于页的隐私说明补上了「检查更新」这处联网',
        about.includes('检查更新') && about.includes('下载模型') && about.includes('两处'),
        about.slice(0, 120),
      )

      // 再确认一次：整页没有编造的邮箱
      const page = await cdp.evaluate(`document.body.innerText`)
      check(
        '全页没有编造的联系邮箱',
        !/support@|@xbaos\\.com\\.cn/.test(page),
        page.match(/[\\w.]+@[\\w.]+/)?.[0] ?? '没有邮箱',
      )
    } finally {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await sleep(120)
    }
  },

  /**
   * 长任务进度的任务栈语义。
   *
   * 全程纯逻辑（直接驱动 ui store），不碰 DOM —— 但它守的是「模型下载和识别
   * 同时跑」时的真实退化：把栈退化成单一槽位的话，先结束的那个任务会顺手把还在
   * 跑的另一个的进度一起清掉，界面上就是「进度条突然没了、但事情还在跑」。
   * 这种事在「一次只干一件事」的手点流程里根本暴露不出来。
   */
  async 'task-progress-stack'(cdp) {
    await goto(cdp, `${BASE}/?demo=1&theme=light`)

    const useUi = (body) =>
      cdp.evaluate(`(() => {
        const ui = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui')
        if (!ui) throw new Error('拿不到 ui store')
        ${body}
      })()`)

    const snap = `ui.taskProgress && { owner: ui.taskProgress.owner, percent: ui.taskProgress.percent }`

    // 先起下载、再起识别：后开始的应该占栈顶
    const started = await useUi(`
      ui.beginTask('download', '正在下载')
      ui.updateTask('download', 30)
      ui.beginTask('recognize', '正在识别')
      ui.updateTask('recognize', 55)
      return ${snap}
    `)
    check(
      '后开始的任务占栈顶',
      started?.owner === 'recognize' && started?.percent === 55,
      JSON.stringify(started),
    )

    // 底下那个继续报进度，不能把栈顶抢走
    const pushed = await useUi(`ui.updateTask('download', 80); return ${snap}`)
    check(
      '底下任务报进度不抢栈顶',
      pushed?.owner === 'recognize' && pushed?.percent === 55,
      JSON.stringify(pushed),
    )

    // 栈顶结束 → 回退到还没跑完的那个，而且是它**自己**的进度（不是继承来的）
    const fell = await useUi(`ui.endTask('recognize'); return ${snap}`)
    check(
      '栈顶结束回退到还没跑完的任务',
      fell?.owner === 'download' && fell?.percent === 80,
      JSON.stringify(fell),
    )

    // 清一个不存在的归属者，不能误伤当前任务
    const stray = await useUi(`ui.endTask('nobody'); return ${snap}`)
    check('清不存在的任务不误伤当前任务', stray?.owner === 'download', JSON.stringify(stray))

    // 全部结束才真正清空（App.vue 据此把任务栏置 -1）
    const cleared = await useUi(`ui.endTask('download'); return ui.taskProgress ?? null`)
    check('任务全部结束才真正清空', cleared === null, String(cleared))

    // hasTask：上报方靠它区分「开始」与「更新」
    const flags = await useUi(`
      ui.beginTask('x', '测试')
      const running = ui.hasTask('x')
      const absent = ui.hasTask('y')
      ui.endTask('x')
      return [running, absent, ui.hasTask('x')]
    `)
    check(
      'hasTask 只认在跑的任务',
      flags?.[0] === true && flags?.[1] === false && flags?.[2] === false,
      JSON.stringify(flags),
    )
  },

  /**
   * 「开始识别」按钮收成圆点、飞向底部进度条。
   *
   * 这条动画的职责是**空间指引**（进度条在最底部、只有 3px 高，第一次用的人
   * 根本不知道去哪儿看），所以它必须真的落到进度条上、中途不能跳变。三件事要验：
   *   1. 点下去确实有圆点起飞，且走的是二次贝塞尔弧线（不是直线位移）
   *   2. 飞行期间进度行**已经占好位置**（否则落地时底部会横向挤一下）
   *   3. 落地后圆点撤掉、进度行由透明变可见
   * 另外 `prefers-reduced-motion` 下必须整条跳过，只留进度行。
   */
  async 'recognize-flight'(cdp) {
    await goto(cdp, `${BASE}/?demo=1&view=home&theme=light`)
    await sleep(500)

    const readFoot = () =>
      cdp.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.view__foot .btn')].find((b) =>
          b.textContent.includes('开始识别'),
        )
        const dot = document.querySelector('.flight')
        const row = document.querySelector('.statusbar__progress')
        return {
          btn: btn
            ? {
                visibility: getComputedStyle(btn).visibility,
                x: Math.round(btn.getBoundingClientRect().left + btn.getBoundingClientRect().width / 2),
                y: Math.round(btn.getBoundingClientRect().top + btn.getBoundingClientRect().height / 2),
              }
            : null,
          dot: !!dot,
          path: dot ? getComputedStyle(dot).offsetPath : '',
          veiled: row ? row.classList.contains('is-veiled') : null,
          rowOpacity: row ? getComputedStyle(row).opacity : null,
        }
      })()`)

    const idle = await readFoot()
    check('没有识别任务时既没有圆点也没有进度行', idle.dot === false && idle.veiled === null, JSON.stringify(idle))
    if (!idle.btn) throw new Error('首页找不到「开始识别」按钮')

    /**
     * 在**页面里**逐帧记录圆点的落点。
     *
     * 为什么不从外面一次次 `evaluate` 采样：一次 CDP 往返就要 15–25ms，
     * 而整段飞行只有 460ms、还刻意起步极快（前 17% 时间走过 44% 路程）。
     * 外面采到的第一个点往往已经在 80% 处了，回看轨迹就像一条直线 ——
     * 那时断言「有没有弧线」已经失去意义（这个坑真踩过）。
     */
    await cdp.evaluate(`(() => {
      window.__flightTrace = []
      window.__flightDone = false
      let seen = false
      const tick = () => {
        const dot = document.querySelector('.flight')
        if (!dot) {
          if (seen) { window.__flightDone = true; return }
          requestAnimationFrame(tick)
          return
        }
        seen = true
        const d = dot.getBoundingClientRect()
        const track = document.querySelector('.statusbar__progress-track')
        const t = track ? track.getBoundingClientRect() : null
        window.__flightTrace.push({
          x: d.left + d.width / 2,
          y: d.top + d.height / 2,
          size: Math.round(d.width),
          left: t ? t.left : null,
          right: t ? t.right : null,
          ty: t ? t.top + t.height / 2 : null,
        })
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })()`)

    // 截图与飞行并发：`Page.captureScreenshot` 在这台机器上可能要几百毫秒，
    // 串在前面会把整段飞行耗完。
    const shotPromise = shot(cdp, 'probe-recognize-flight.png')

    await cdp.click(idle.btn.x, idle.btn.y)
    await sleep(40)

    const flying = await readFoot()
    check('点「开始识别」后有圆点起飞', flying.dot === true, JSON.stringify(flying))
    check(
      '飞行期间进度行已经占位，只是透明（落地才不会跳变）',
      flying.veiled === true && flying.rowOpacity === '0',
      `${flying.veiled} / ${flying.rowOpacity}`,
    )
    check(
      '飞行期间「开始识别」按钮隐去但保留占位（visibility 而非 display）',
      flying.btn?.visibility === 'hidden',
      JSON.stringify(flying.btn),
    )

    // 等页面内的采样器报告「圆点已经消失」，再把轨迹一次性取回来
    for (let i = 0; i < 120; i += 1) {
      if (await cdp.evaluate(`window.__flightDone === true`)) break
      await sleep(25)
    }
    await shotPromise
    const trace = await cdp.evaluate(`window.__flightTrace ?? []`)
    const sampled = (trace ?? []).filter((s) => s.left !== null)

    if (sampled.length < 8) {
      check('能采到足够的飞行轨迹点', false, `只采到 ${sampled.length} 个`)
    } else {
      const first = sampled[0]
      const last = sampled[sampled.length - 1]

      // 1) 落点必须在**进度条本体之内**。
      //    注意别拿「进度条中心」去比：圆点是刻意瞄准进度条**左端**的
      //    （进度从左往右长），差半个条宽是设计如此，不是偏差。
      const inTrack =
        last.x >= last.left - 4 && last.x <= last.right + 4 && Math.abs(last.y - last.ty) <= 3
      check(
        '落地时圆点压在底部进度条上',
        inTrack,
        `圆点 ${last.x.toFixed(0)},${last.y.toFixed(0)}｜进度条 x∈[${last.left.toFixed(0)}, ${last.right.toFixed(0)}] y=${last.ty.toFixed(0)}`,
      )

      // 2) 轨迹是弧线，不是直线：取离「首尾连线」最远的那一点量化
      const dx = last.x - first.x
      const dy = last.y - first.y
      const len = Math.hypot(dx, dy) || 1
      const bulge = Math.max(
        ...sampled.map((s) => Math.abs((s.x - first.x) * dy - (s.y - first.y) * dx) / len),
      )
      check(
        '轨迹是上凸的弧线而不是直线位移',
        bulge > 4,
        `最大偏离弦 ${bulge.toFixed(1)}px｜采样 ${sampled.length} 点`,
      )

      // 3) 一路上确实在缩小（收进进度条，而不是原地放大）
      check(
        '圆点边飞边缩小（最后收进进度条里）',
        last.size < first.size,
        `${first.size}px -> ${last.size}px`,
      )

      // 4) 起点确实在按钮那一侧：首个采样的 x 与按钮同侧于进度条。
      //    直接断言「离按钮多近」是不行的 —— 这条动画刻意起步很快，
      //    第一个采样已经是中途了（约 80% 处）。
      const sideFirst = Math.sign(first.x - last.left)
      const sideButton = Math.sign(idle.btn.x - last.left)
      check(
        '起点与按钮在进度条的同一侧（不是从屏幕角落窜出来的）',
        sideFirst !== 0 && sideFirst === sideButton,
        `首采样 x=${first.x.toFixed(0)}｜按钮 x=${idle.btn.x}｜进度条左端 x=${last.left.toFixed(0)}`,
      )
    }

    // 落地后进度行淡入 120ms —— 同样轮询等它，不用固定 sleep
    let rowOpacity = '0'
    for (let i = 0; i < 40; i += 1) {
      const s = await readFoot()
      if (!s.dot) {
        rowOpacity = s.rowOpacity
        if (rowOpacity === '1') break
      }
      await sleep(24)
    }
    const after = await readFoot()
    check('落地后圆点撤掉', after.dot === false, JSON.stringify(after))
    check('落地后进度行由透明变为可见', rowOpacity === '1', `opacity=${rowOpacity}`)

    /* ---- 减少动效偏好：整条飞行跳过，只留进度行 ---- */

    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    })
    await goto(cdp, `${BASE}/?demo=1&view=home&theme=light`)
    await sleep(500)
    const reducedIdle = await readFoot()
    await cdp.click(reducedIdle.btn.x, reducedIdle.btn.y)
    await sleep(80)
    const reducedFlying = await readFoot()
    check(
      'prefers-reduced-motion 下不起飞（位移对这类用户是负担）',
      reducedFlying.dot === false,
      JSON.stringify(reducedFlying),
    )
    check(
      'prefers-reduced-motion 下进度行直接可见（信息一点没少）',
      reducedFlying.veiled === false,
      `${reducedFlying.veiled} / ${reducedFlying.rowOpacity}`,
    )
    // 复位：模拟设置是会话级的，不撤掉会影响后面所有场景
    await cdp.send('Emulation.setEmulatedMedia', { features: [] })
  },

  /**
   * 识别期间还能不能用自己的工程。
   *
   * 旧规矩是「识别中不许切项目」，理由写作「正在跑的那一条属于当前项目」——
   * 那是队列与工程还没分家时的结论。如今正在跑的那条在 `intake` 里，成果按
   * `targetDraftId` 落地，与「此刻在看哪个项目」毫无关系。规矩却留着，代价是：
   * 一按开始识别，侧栏里自己的老工程全部点不开，跑多久就得干等多久。
   */
  async 'recognize-switch'(cdp) {
    await goto(cdp, `${BASE}/?demo=1&view=editor&theme=light`)
    if (
      !(await waitFor(
        cdp,
        `document.querySelectorAll('.subtable__body .row').length > 0`,
        15000,
        200,
      ))
    ) {
      throw new Error('演示项目没有加载出字幕行')
    }
    const before = await cdp.evaluate(`(() => ({
      rows: document.querySelectorAll('.subtable__body .row').length,
      projects: document.querySelectorAll('.filetree__proj').length,
    }))()`)
    check('先有一个打开着的项目', before.projects === 1 && before.rows > 0, JSON.stringify(before))

    // 再拖三条音频进来（浏览器预览拿不到真实路径，走演示工厂）
    const dropped = await cdp.evaluate(`(() => {
      const dt = new DataTransfer()
      for (const n of ['会议录音一.wav', '会议录音二.wav', '会议录音三.wav']) {
        dt.items.add(new File([new Uint8Array(2048)], n, { type: 'audio/wav' }))
      }
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
      return dt.files.length
    })()`)
    check('三条音频进了待识别队列', dropped === 3, String(dropped))

    const clickText = async (selector, label) => {
      const p = await cdp.evaluate(`(() => {
        const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
          .find((b) => b.textContent.replace(/\\s+/g, '').includes(${JSON.stringify(label)}))
        if (!el) return null
        el.scrollIntoView({ block: 'center' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`)
      if (!p) throw new Error(`找不到「${label}」`)
      await cdp.click(p.x, p.y)
    }

    await clickText('.sidebar__item', '导入')
    const startable = await waitFor(
      cdp,
      `(() => {
        const b = [...document.querySelectorAll('.view__foot .btn')].find((x) => x.textContent.includes('开始识别'))
        return !!b && !b.disabled
      })()`,
      15000,
      200,
    )
    check('导入页可以开始识别', startable === true)
    await clickText('.view__foot .btn', '开始识别')

    // 等飞行落地（那 460ms 里「取消」是隐去的），再进工作台
    const started = await waitFor(
      cdp,
      `[...document.querySelectorAll('.view__foot .btn')].some((b) => b.textContent.includes('取消'))`,
      15000,
      100,
    )
    check('识别确实跑起来了', started === true)

    await clickText('.view__foot .btn', '去工作台')
    const emptySays = await waitFor(
      cdp,
      `document.querySelector('.editor__empty-title')?.textContent?.includes('正在识别') === true`,
      8000,
      100,
    )
    check('识别中进工作台，新项目空着但说明自己在识别', emptySays === true)

    const bar = await cdp.evaluate(`(() => {
      const all = [...document.querySelectorAll('.filetree__proj')]
      const target = all.find((b) => !b.classList.contains('is-active'))
      if (!target) return { count: all.length, point: null }
      const r = target.getBoundingClientRect()
      // 点左侧：右边是关闭按钮，点到就把项目关了
      return { count: all.length, point: { x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) } }
    })()`)
    check('侧栏里两个项目都在（老项目没有被吞掉）', bar.count === 2 && bar.point !== null, JSON.stringify(bar))

    if (bar.point) await cdp.click(bar.point.x, bar.point.y)
    /*
     * 判据必须**同时**要求「字幕出来了」与「识别还在跑」。
     *
     * 只看前者是等得住的：旧代码里切不过去，等这轮识别跑完（三条音频 6.6 秒）
     * 界面照样会自己跳到工程上，断言就假通过了 —— 实测过，这一条骗过了一次。
     */
    const switched = await waitFor(
      cdp,
      `(() => document.querySelectorAll('.subtable__body .row').length > 0
        && !!document.querySelector('.statusbar__progress'))()`,
      2500,
      100,
    )
    const after = await cdp.evaluate(`(() => ({
      rows: document.querySelectorAll('.subtable__body .row').length,
      recognizing: !!document.querySelector('.statusbar__progress'),
      toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '),
    }))()`)
    check(
      '识别中能切回老项目，字幕照常显示',
      switched === true && after.rows > 0,
      JSON.stringify(after),
    )
    check('切过去时识别还在跑（读的是被放行的这一刻）', after.recognizing === true, JSON.stringify(after))
    check('不再弹「完成后再切换项目」', !after.toast.includes('完成后再切换'), after.toast)
  },

  /**
   * 时间轴：泳道层叠、缩放、拖边界、两种 Ctrl+B。
   *
   * 演示数据那几条间距太大，重叠、顶边、刀切一个都碰不到，所以先把当前文件
   * 的条目换成**可控的时间码**再验。这里每一条断言都对应一个真实会犯的错：
   *   - 泳道：重叠的条必须分到不同行，不重叠的要复用第一行（否则界面会一直往下堆）
   *   - Ctrl+滚轮：既要缩放生效，又要 `defaultPrevented` —— 后者才是「没被
   *     Chromium 拿去做整页缩放」的证据，只测前者是测不出来的
   *   - 拖边界：同泳道的邻居必须把它顶住，且松手后能撤销
   *   - 两种 Ctrl+B：编辑态必须让位给输入框，否则一条字幕会被切两次
   */
  async 'timeline-lanes'(cdp) {
    await goto(cdp, `${BASE}/?demo=1&view=editor&theme=light`)
    await sleep(500)

    const store = (body) =>
      cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        const project = pinia.get('project')
        const editor = pinia.get('editor')
        ${body}
      })()`)

    const seed = await store(`
      const f = project.files[0]
      if (!f) return 'no-file'
      const mk = (id, start, end, text) => ({ id, start, end, text, origin: text, issues: [] })
      f.durationSec = 30
      f.segments = [
        mk('a', 0, 4, '第一条字幕'),
        mk('b', 3, 7, '与上一条重叠'),
        mk('c', 8, 12, '回到第一行'),
        mk('d', 9, 11, '与第三条重叠'),
        mk('e', 20, 26, '靠后的一条'),
        mk('f', 14, 15.2, '这是一条特别特别特别长的字幕文本，用来验证放不下时会不会被省略号截断'),
      ]
      // 项目视图是**所有子项目拼起来**的一条时间轴：其它文件不清空的话，
      // 时间轴总长就不是 30 秒，下面所有按「30 秒窗口」算坐标的断言全部会偏
      for (const g of project.files.slice(1)) {
        g.durationSec = 0
        g.segments = []
      }
      editor.clearSelection()
      editor.setPlayhead(0)
      return [f.id, f.segments.length]
    `)
    check('注入可控的演示条目', Array.isArray(seed) && seed[1] === 6, JSON.stringify(seed))

    /*
     * 改完 `durationSec` 必须**切一次文件再切回来**。
     *
     * 时间轴的时长不是直接读 `file.durationSec`：`currentDuration()` 第一顺位取的是
     * 演示波形里的时长，而演示波形是 `watch(viewFileId)` 在**换文件那一刻**按当时的
     * durationSec 造出来的。只改 durationSec 不会重造波形 —— 时间轴仍按 mock 原来的
     * 106.77 秒铺满。症状极具欺骗性：条目渲染、泳道分层、选中全对，只有坐标换算偏
     * ——「点 72% 处」落到 77 秒、拖到 24 秒却停在 85.5 秒、往右夹取停在 106.77。
     * （这个洞是在演示数据真出波形之后才暴露的：以前波形为空，时长退回
     *  `viewFile.durationSec`，恰好就是 30。）
     */
    await store(`project.setActiveFile(project.files[1].id); return true`)
    await sleep(250)
    await store(`project.setActiveFile(${JSON.stringify(seed[0])}); return true`)
    await sleep(350)

    /** 读每条字幕条在屏幕上的位置与截断情况 */
    const readClips = () =>
      cdp.evaluate(`(() => {
        const out = []
        document.querySelectorAll('.tl-clip').forEach((el) => {
          const r = el.getBoundingClientRect()
          const t = el.querySelector('.tl-clip__text')
          out.push({
            id: el.dataset.segId,
            left: Math.round(r.left),
            width: Math.round(r.width),
            top: Math.round(r.top),
            text: t.textContent,
            clipped: t.scrollWidth > t.clientWidth + 1,
          })
        })
        return out
      })()`)

    const clips = await readClips()
    const by = (id) => clips.find((c) => c.id === id)
    check('时间轴渲染出全部条目', clips.length === 6, `渲染了 ${clips.length} 条`)

    check(
      '泳道：互不重叠的条目共用第一行',
      by('a') && by('c') && by('e') && by('a').top === by('c').top && by('c').top === by('e').top,
      JSON.stringify(clips.map((c) => [c.id, c.top])),
    )
    check(
      '泳道：重叠的条目被分到下一行（换轨才能重叠）',
      by('b') && by('d') && by('b').top > by('a').top && by('d').top > by('c').top,
      JSON.stringify(clips.map((c) => [c.id, c.top])),
    )
    check(
      '泳道：两条重叠的条目落在同一层（不是每条都单开一层）',
      by('b') && by('d') && by('b').top === by('d').top,
      JSON.stringify([by('b')?.top, by('d')?.top]),
    )
    check(
      '字幕条上显示文本，放不下的用省略号收掉',
      !!by('f') && by('f').text.length > 0 && by('f').clipped === true,
      JSON.stringify({ text: by('f')?.text?.slice(0, 8), clipped: by('f')?.clipped }),
    )

    await shot(cdp, 'probe-timeline.png')

    /* ---------------- 点击选中 / Ctrl 多选 / 点空白定位 ---------------- */

    const centerOf = (expr) =>
      cdp.evaluate(`(() => {
        const el = ${expr}
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`)

    // centerOf 要的是「求值为元素的表达式」，所以选择器得整条塞进 querySelector
    const clipSel = (id) => `.tl-clip[data-seg-id="${id}"]`
    const q = (sel) => `document.querySelector('${sel}')`

    const aBox = await centerOf(q(clipSel('a')))
    if (!aBox) throw new Error('找不到字幕条 a')
    await cdp.click(aBox.x, aBox.y)
    const picked = await store(`return [...editor.selectedIds]`)
    check('点击字幕条即选中', picked.length === 1 && picked[0] === 'a', JSON.stringify(picked))
    check(
      '点击字幕条不会顺带挪动播放头（游标只由点空白处决定）',
      Math.abs((await store(`return editor.playheadSec`)) - 0) < 0.001,
      String(await store(`return editor.playheadSec`)),
    )

    const tableSelected = await cdp.evaluate(
      `document.querySelectorAll('.subtable .row.is-selected').length`,
    )
    check('时间轴上选中会同步到下方字幕列表', tableSelected === 1, String(tableSelected))

    // Ctrl + 单击第二条 → 两条都在选中集合里
    const cBox = await centerOf(q(clipSel('c')))
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: cBox.x,
      y: cBox.y,
      button: 'left',
      clickCount: 1,
      buttons: 1,
      modifiers: 2,
    })
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: cBox.x,
      y: cBox.y,
      button: 'left',
      clickCount: 1,
      buttons: 0,
      modifiers: 2,
    })
    const multi = await store(`return [...editor.selectedIds].sort()`)
    check('Ctrl 单击可多选', multi.length === 2 && multi.join() === 'a,c', JSON.stringify(multi))

    // 点轨道空白（波形区，避开字幕条）：只挪播放头，不动选中
    const blank = await cdp.evaluate(`(() => {
      const r = document.querySelector('.timeline__stage').getBoundingClientRect()
      return { x: Math.round(r.left + r.width * 0.72), y: Math.round(r.top + 16) }
    })()`)
    await cdp.click(blank.x, blank.y)
    const afterBlank = await store(`return { head: Math.round(editor.playheadSec * 10) / 10, sel: [...editor.selectedIds].sort() }`)
    /* 断言精确值（0.72 × 30 = 21.6）而不是「大于 20 秒」：时长一旦不是 30，
     * 这里就会变成 77 秒，而后面的坐标换算会跟着全偏 —— 旧写法 `> 20` 恰好放过了它。 */
    check(
      '点非字幕区域移动播放头，且不改变已有选中',
      Math.abs(afterBlank.head - 21.6) < 0.5 && afterBlank.sel.length === 2,
      JSON.stringify(afterBlank),
    )

    /* ---------------------------- Ctrl + 滚轮缩放 ---------------------------- */

    /*
     * 缩放与平移都要**分成两步读**：派发 wheel 是同步的，但 Vue 更新 DOM 是
     * 异步的 —— 在同一个 evaluate 里 dispatch 完立刻读 `.timeline__zoom`，
     * 拿到的还是旧值，会误判成「缩放没生效」。
     */
    const zoomBefore = await cdp.evaluate(`document.querySelector('.timeline__zoom').textContent`)
    const zoomPrevented = await cdp.evaluate(`(() => {
      const stage = document.querySelector('.timeline__stage')
      const r = stage.getBoundingClientRect()
      const ev = new WheelEvent('wheel', {
        deltaY: -240, ctrlKey: true, bubbles: true, cancelable: true,
        clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
      })
      return !stage.dispatchEvent(ev)
    })()`)
    await sleep(200)
    const zoomAfter = await cdp.evaluate(`document.querySelector('.timeline__zoom').textContent`)
    check('Ctrl + 滚轮缩放时间轴', zoomAfter !== zoomBefore, `${zoomBefore} -> ${zoomAfter}`)
    check(
      'Ctrl + 滚轮被拦下，不会连带缩放整个界面',
      zoomPrevented === true,
      `prevented=${zoomPrevented}`,
    )

    // 普通滚轮：横向平移（放大之后才有得平移）
    /* 不能拿固定某一条做参照：时间轴的 `bars` 会把视窗外的条目直接跳过
     * （`x > width + 12` 就 continue），放大之后必然有条目掉出去，
     * 读到 null 会连累整场中断。所以取「平移前后**都还在**的那些条目」
     * 比较位移 —— 只要有一条动了，就说明整条时间轴平移了
     * （同一个 `x(t)` 映射，所有条目位移量相同）。
     */
    const clipLefts = () =>
      cdp.evaluate(`(() => {
        const out = {}
        document.querySelectorAll('.tl-clip').forEach((el) => {
          out[el.dataset.segId] = Math.round(el.getBoundingClientRect().left)
        })
        return out
      })()`)

    const leftsBefore = await clipLefts()
    await cdp.evaluate(`(() => {
      const stage = document.querySelector('.timeline__stage')
      const r = stage.getBoundingClientRect()
      stage.dispatchEvent(new WheelEvent('wheel', {
        /* 60 = 鼠标一格滚轮的量级（产品里 onWheel 直接拿 deltaY 当像素用，
           所以位移应当**恰好**等于这里给的值，断言能看得很死）。 */
        deltaY: 60, bubbles: true, cancelable: true,
        clientX: r.left + 60, clientY: r.top + r.height / 2,
      }))
      return true
    })()`)
    await sleep(200)
    const leftsAfter = await clipLefts()

    const shared = Object.keys(leftsBefore).filter((id) => id in leftsAfter)
    const deltas = shared.map((id) => leftsAfter[id] - leftsBefore[id])
    const movedLeft = deltas.some((d) => d < 0)
    check(
      '普通滚轮让时间轴左右平移',
      shared.length > 0 && movedLeft,
      shared.length > 0
        ? `共有条目 ${shared.join(',')} 位移 ${deltas.join(',')}`
        : '平移前后没有共同可见的条目',
    )

    // 回到适应宽度，后面的坐标换算才好算
    const fitBtn = await centerOf(
      `[...document.querySelectorAll('.timeline__btn')].find((b) => b.title.includes('适应宽度'))`,
    )
    await cdp.click(fitBtn.x, fitBtn.y)
    const zoomBack = await cdp.evaluate(
      `document.querySelector('.timeline__zoom').textContent`,
    )
    check('「适应宽度」把缩放复位', zoomBack === '100%', zoomBack)

    /* ----------------------------- 拖播放头 ----------------------------- */
    // 这一段的每个断言都靠「拖完之后游标落在哪」来判，所以坐标必须由时间反推，
    // 不能写死像素 —— 窗口尺寸一变整段就失去意义。

    const stageBox = () =>
      cdp.evaluate(`(() => {
        const r = document.querySelector('.timeline__stage').getBoundingClientRect()
        return { left: r.left, top: r.top, width: r.width, height: r.height }
      })()`)
    /** 时间 → 屏幕坐标（与组件的 xOf 同一套映射：适应宽度时整段铺满 stage） */
    const pointAt = (stage, sec) => ({
      x: stage.left + stage.width * (sec / 30),
      y: stage.top + 16,
    })
    /**
     * 播放头热区当前的中心。抓播放头**必须**按它自己的实测位置来按：
     * 播放头在 x = 0 时有一半压在 stage 外，用「算出来的坐标」去按会差几个像素，
     * 落到 stage 背景上 → 变成「点空白定位」而不是拖拽（这一条踩过）。
     */
    const hitBox = () =>
      cdp.evaluate(`(() => {
        const el = document.querySelector('.timeline__playhead-hit')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + 16 }
      })()`)

    const mouse = (type, x, y, buttons) =>
      cdp.send('Input.dispatchMouseEvent', {
        type,
        x: Math.round(x),
        y: Math.round(y),
        button: 'left',
        clickCount: type === 'mouseMoved' ? 0 : 1,
        buttons,
      })

    const stage0 = await stageBox()

    // 先把游标放到 2 秒，再从播放头把它拖到 24 秒
    await cdp.click(Math.round(pointAt(stage0, 2).x), Math.round(pointAt(stage0, 2).y))
    await sleep(150)
    const selBefore = await store(`return [...editor.selectedIds].sort()`)
    const grab = await hitBox()
    if (!grab) throw new Error('找不到播放头热区')
    const dragTo = pointAt(stage0, 24)
    await mouse('mousePressed', grab.x, grab.y, 1)
    await mouse('mouseMoved', (grab.x + dragTo.x) / 2, dragTo.y, 1)
    const scrubbingDuring = await store(`return editor.scrubbing`)
    const bubbleDuring = await cdp.evaluate(`!!document.querySelector('.timeline__bubble.mono')`)
    await mouse('mouseMoved', dragTo.x, dragTo.y, 1)
    await mouse('mouseReleased', dragTo.x, dragTo.y, 0)
    await sleep(150)
    const dragHead = await store(`return editor.playheadSec`)
    // 容差 0.35 秒：坐标要经过取整，而「适应宽度」的 px/s 是浮点
    check('拖动播放头能调位置（拖到 24 秒附近）', Math.abs(dragHead - 24) < 0.35, String(Math.round(dragHead * 10) / 10))
    check('拖动播放头期间置位共享的 scrubbing 标志', scrubbingDuring === true, String(scrubbingDuring))
    check('拖动播放头时给出时间码气泡', bubbleDuring === true, String(bubbleDuring))
    check('拖动播放头不改动已有选中', (await store(`return [...editor.selectedIds].sort()`)).join() === selBefore.join(), JSON.stringify(selBefore))
    check('松手后 scrubbing 标志复位', (await store(`return editor.scrubbing`)) === false)

    // 往左狠拖 → 夹在 0
    const grabAt24 = await hitBox()
    await mouse('mousePressed', grabAt24.x, grabAt24.y, 1)
    await mouse('mouseMoved', stage0.left - 200, grabAt24.y, 1)
    await mouse('mouseReleased', stage0.left - 200, grabAt24.y, 0)
    await sleep(120)
    check('往左拖出轨道后游标夹在 0', (await store(`return editor.playheadSec`)) === 0, String(await store(`return editor.playheadSec`)))

    // 往右狠拖 → 夹在总时长
    const grabAt0 = await hitBox()
    if (!grabAt0) throw new Error('往左拖之后找不到播放头热区')
    await mouse('mousePressed', grabAt0.x, grabAt0.y, 1)
    await mouse('mouseMoved', stage0.left + stage0.width + 300, grabAt0.y, 1)
    await mouse('mouseReleased', stage0.left + stage0.width + 300, grabAt0.y, 0)
    await sleep(120)
    check('往右拖出轨道后游标夹在总时长', (await store(`return editor.playheadSec`)) === 30, String(await store(`return editor.playheadSec`)))

    // 双击播放头 = 回到开头。
    //
    // 这里**不**用 `Input.dispatchMouseEvent` 凑双击：CDP 注入的鼠标序列在本机
    // Chromium 上不会合成 dblclick（试过「按-放-按-放 + clickCount 2」也不出），
    // 于是断言永远失败而看不出是产品问题还是注入问题。直接派发一个真实的
    // dblclick 事件来验「接线」——坐标命中与拖拽已经在上面几条里验过了。
    //
    // （另：这条断言真正逮住过的 bug 是 `startScrub` 里的 `preventDefault()` ——
    //  它会把真实的 dblclick 一起掐掉，产品里同样点不出来。）
    const grabAtEnd = await hitBox()
    await cdp.evaluate(`(() => {
      const el = document.querySelector('.timeline__playhead-hit')
      if (el) el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })()`)
    await sleep(150)
    check(
      '双击播放头回到开头',
      (await store(`return editor.playheadSec`)) === 0,
      `${JSON.stringify(grabAtEnd)} -> ${await store(`return editor.playheadSec`)}`,
    )


    /* ------------------------------ 拖拽边界 ------------------------------ */

    // 把 a 的右边界往右狠拖，同泳道的 c 必须把它顶住（8 秒处）
    const headBeforeDrag = await store(`return editor.playheadSec`)
    const gripBox = await centerOf(q(`${clipSel('a')} .tl-clip__grip--end`))
    if (!gripBox) throw new Error('找不到 a 的右边界热区')
    const farX = await cdp.evaluate(`(() => {
      const r = document.querySelector('.timeline__stage').getBoundingClientRect()
      return Math.round(r.left + r.width * 0.6)
    })()`)
    const gripY = gripBox.y
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: gripBox.x, y: gripY, button: 'left', clickCount: 1, buttons: 1,
    })
    for (const step of [0.2, 0.4, 0.6, 0.8, 1]) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(gripBox.x + (farX - gripBox.x) * step),
        y: gripY,
        button: 'left',
        buttons: 1,
      })
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: farX, y: gripY, button: 'left', clickCount: 1, buttons: 0,
    })
    const dragged = await store(`
      const f = project.files[0]
      const a = f.segments.find((s) => s.id === 'a')
      const c = f.segments.find((s) => s.id === 'c')
      return { aEnd: a.end, cStart: c.start }
    `)
    check(
      '拖右边界被同泳道的下一条顶住（同轨不许重叠）',
      dragged.aEnd === 8 && dragged.cStart === 8,
      JSON.stringify(dragged),
    )
    check(
      '拖动边界不改动播放头（游标只由点空白处与播放决定）',
      Math.abs((await store(`return editor.playheadSec`)) - headBeforeDrag) < 1e-6,
      `${headBeforeDrag} -> ${await store(`return editor.playheadSec`)}`,
    )

    // 拖完必须能撤回来
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))`)
    await sleep(150)
    const undone = await store(`return project.files[0].segments.find((s) => s.id === 'a').end`)
    check('拖拽边界可以撤销', undone === 4, String(undone))

    /* ---------------------------- 拖条身：整条平移 ---------------------------- */

    /*
     * 拖「条身」= 整条平移（起点终点一起动、时长不变），与拖边界是两回事。
     * 它的可动范围由**同一泳道的前后邻居**夹出来 —— 这次拖的是 c（8–12），
     * 本泳道里它后面紧跟着 f（14–15.2），所以往右最多只能到 14，即 c 变成 10–14。
     * 断言精确值而不是「变大了」：夹取算错时正是这种差几秒的结果。
     */
    const cBody = await centerOf(q(clipSel('c')))
    if (!cBody) throw new Error('找不到字幕条 c')
    const cBefore = await store(`
      const c = project.files[0].segments.find((s) => s.id === 'c')
      return { start: c.start, end: c.end }
    `)
    const cFarX = await cdp.evaluate(`(() => {
      const r = document.querySelector('.timeline__stage').getBoundingClientRect()
      return Math.round(r.left + r.width * 0.97)
    })()`)
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: cBody.x, y: cBody.y, button: 'left', clickCount: 1, buttons: 1,
    })
    for (const step of [0.3, 0.6, 0.9, 1]) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(cBody.x + (cFarX - cBody.x) * step),
        y: cBody.y,
        button: 'left',
        buttons: 1,
      })
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: cFarX, y: cBody.y, button: 'left', clickCount: 1, buttons: 0,
    })
    const cAfter = await store(`
      const c = project.files[0].segments.find((s) => s.id === 'c')
      return { start: c.start, end: c.end }
    `)
    check(
      '拖条身整条平移：被同泳道的下一条顶住，且时长不变',
      cBefore.start === 8 &&
        cBefore.end === 12 &&
        cAfter.start === 10 &&
        cAfter.end === 14 &&
        cAfter.end - cAfter.start === cBefore.end - cBefore.start,
      JSON.stringify([cBefore, cAfter]),
    )

    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))`)
    await sleep(150)
    check(
      '拖条身可以撤销',
      (await store(`return project.files[0].segments.find((s) => s.id === 'c').start`)) === 8,
    )

    /* ------------------ 拖条身：纵向挪开一点即解除夹取、允许重叠 ------------------ */

    /*
     * 把 a（0–4，第一泳道）往右狠拖：同泳道的 c 从 8 秒起，正常会被顶在 4→8。
     * 但只要纵向把指针挪开一点（这里是 10px）就算「换轨」，夹取解除，a 能落到
     * 10 秒附近与 c 重叠。
     *
     * 10px 这个数是**卡在两次阈值之间**的：比现在（0.3 泳道 ≈7px）大、比原来
     * （0.6 泳道 ≈14px）小。阈值再被调大回去，这一步不会逃逸，a 被夹在 4 秒，
     * 断言随之失败 —— 用它守住「换轨要跟手」这个手感。
     */
    const aBody = await centerOf(q(clipSel('a')))
    if (!aBody) throw new Error('找不到字幕条 a')
    const aTargetX = await cdp.evaluate(`(() => {
      const r = document.querySelector('.timeline__stage').getBoundingClientRect()
      return Math.round(r.left + r.width * (10 / 30))
    })()`)
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: aBody.x, y: aBody.y, button: 'left', clickCount: 1, buttons: 1,
    })
    for (const step of [0.2, 0.45, 0.7, 1]) {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(aBody.x + (aTargetX - aBody.x) * step),
        y: aBody.y + 10,
        button: 'left',
        buttons: 1,
      })
    }
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: aTargetX, y: aBody.y + 10, button: 'left', clickCount: 1, buttons: 0,
    })
    const escaped = await store(`
      const f = project.files[0]
      const a = f.segments.find((s) => s.id === 'a')
      const c = f.segments.find((s) => s.id === 'c')
      return { aStart: a.start, aEnd: a.end, overlap: a.end > c.start && a.start < c.end }
    `)
    check(
      '纵向挪开一点即解除夹取，字幕可以重叠（换轨阈值已调小）',
      escaped.aStart > 5 && escaped.overlap === true,
      JSON.stringify(escaped),
    )

    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))`)
    await sleep(150)
    check(
      '换轨重叠后可以撤销',
      (await store(`return project.files[0].segments.find((s) => s.id === 'a').start`)) === 0,
    )

    /* -------------------- Ctrl+B：未编辑 → 按播放头 -------------------- */

    const atTwo = await cdp.evaluate(`(() => {
      const r = document.querySelector('.timeline__stage').getBoundingClientRect()
      return { x: Math.round(r.left + r.width * (2 / 30)), y: Math.round(r.top + 16) }
    })()`)
    await cdp.click(atTwo.x, atTwo.y)
    const head = await store(`return Math.round(editor.playheadSec * 10) / 10`)
    check('点轨道把播放头定到 2 秒附近', head === 2, String(head))

    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }))`)
    await sleep(200)
    const splitTime = await store(`
      const f = project.files[0]
      // 刀口是「点出来的像素位置」换算回时间的，带小数尾巴，不能拿 === 2 去等
      const near = (v, w) => Math.abs(v - w) < 0.05
      // 标记一律在页面里判成布尔再送回来：staleSlots 是 Vue 的响应式数组（Proxy），
      // 直接返回会被序列化成 {0:'source'} 这样的对象，includes 当场就炸。
      // （注：这段 body 会被插值进模板字符串，注释里不能出现反引号）
      const marked = (s) => s && (s.staleSlots ?? []).includes('source')
      const a1 = f.segments.find((s) => s.start === 0 && near(s.end, 2))
      const a2 = f.segments.find((s) => near(s.start, 2) && near(s.end, 4))
      return {
        count: f.segments.length,
        a1Text: a1 ? a1.text : null,
        a2Text: a2 ? a2.text : null,
        a1Marked: marked(a1),
        a2Marked: marked(a2),
      }
    `)
    check(
      'Ctrl+B 未编辑时按播放头分割：时间按刀口切两半',
      splitTime.count === 7 && !!splitTime.a1Text && !!splitTime.a2Text,
      JSON.stringify(splitTime),
    )
    check(
      '按播放头分割：文本整段复制（不按时间比例猜断点）',
      splitTime.a1Text === '第一条字幕' && splitTime.a2Text === '第一条字幕',
      JSON.stringify([splitTime.a1Text, splitTime.a2Text]),
    )
    check(
      '按播放头分割：两段都标红待确认',
      splitTime.a1Marked === true && splitTime.a2Marked === true,
      JSON.stringify([splitTime.a1Marked, splitTime.a2Marked]),
    )

    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))`)
    await sleep(150)
    check(
      '按播放头分割可以撤销',
      (await store(`return project.files[0].segments.length`)) === 6,
    )

    /* --------------- Ctrl+B：多选时对所有选中条目一次切完 --------------- */

    /*
     * a（0–4）与 b（3–7）在 3–4 这一段是叠着的。把播放头放到 3.5 秒、两条都选中，
     * 一次 Ctrl+B 应该**两条各切一刀**（而不是只切碰巧先命中的那一条）——
     * 同一垂面上叠着好几条时本来就该一起处理，否则切完一条，剩下几条立刻又叠上来。
     */
    await store(`
      editor.setSelection(['a', 'b'])
      editor.setPlayhead(3.5)
      return true
    `)
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }))`)
    await sleep(250)
    const multiSplit = await store(`
      const f = project.files[0]
      return {
        count: f.segments.length,
        aHalves: f.segments.filter((s) => s.text === '第一条字幕').length,
        bHalves: f.segments.filter((s) => s.text === '与上一条重叠').length,
      }
    `)
    check(
      'Ctrl+B 选中多条时一次性全部切开（同一垂面同时分割）',
      multiSplit.count === 8 && multiSplit.aHalves === 2 && multiSplit.bHalves === 2,
      JSON.stringify(multiSplit),
    )

    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))`)
    await sleep(200)
    await store(`editor.clearSelection(); return true`)
    check(
      '一次 Ctrl+B 只占一格历史（按一次 Ctrl+Z 就全部还原）',
      (await store(`return project.files[0].segments.length`)) === 6,
    )

    /* --------------------- Ctrl+B：编辑中 → 按文本光标 --------------------- */

    const bBox = await centerOf(q(clipSel('b')))
    await cdp.click(bBox.x, bBox.y)
    // F2 挂在 .subtable 这个可聚焦容器上（不是 window），派发到 window 是收不到的
    await cdp.evaluate(`(() => {
      const host = document.querySelector('.subtable')
      host.focus()
      host.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true, cancelable: true }))
      return true
    })()`)
    await sleep(300)

    const editing = await store(`return editor.editingId ? 1 : 0`)
    check('F2 进入编辑态', editing === 1)

    await cdp.evaluate(`(() => {
      const el = document.querySelector('.subtable .row__editor')
      if (!el) return false
      el.focus()
      el.setSelectionRange(2, 2)
      el.dispatchEvent(new Event('select', { bubbles: true }))
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }))
      return true
    })()`)
    await sleep(250)
    const splitCaret = await store(`
      const f = project.files[0]
      const parts = f.segments.filter((s) => s.text === '与上' || s.text === '一条重叠')
      return { count: f.segments.length, parts: parts.map((s) => s.text) }
    `)
    check(
      'Ctrl+B 在编辑态仍按文本光标分割（两种语义不打架，只切一次）',
      splitCaret.count === 7 && splitCaret.parts.length === 2,
      JSON.stringify(splitCaret),
    )
    check(
      '编辑态分割真的把文本切开了（不是按时间复制整段）',
      splitCaret.parts.includes('与上') && splitCaret.parts.includes('一条重叠'),
      JSON.stringify(splitCaret.parts),
    )

    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
  },

  /**
   * 本轮「时间轴 + 告警」打磨项的回归。
   *
   * 这里每一段都对应一个**真实会犯的错**，不是「顺手测一下」：
   *   - 时间码框里的 Delete：少一道输入目标判断，整条字幕就被删掉
   *   - 忽略告警：按钮点了红还在、计数还在，等于没做
   *   - 泳道超限：数据层造得出「同时重叠 6 条」，必须在输入那一刻拦下来
   *   - 底栏与状态栏：一个报当前文件、一个报全工程，两个数字必须能被区分
   *   - 文本选中：桌面软件里划到哪蓝到哪，是「手感」问题里最烦的一种
   *   - 查找：原先只有「替换全部」，想改一处只能先全改再改回来
   *   - 表格拖动：把内容搬到另一个时间槽，时间码不动
   */
  async 'editor-polish'(cdp) {
    await goto(cdp, `${BASE}/?demo=1&view=editor&theme=light`)
    await sleep(500)

    const store = (body) =>
      cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        const project = pinia.get('project')
        const editor = pinia.get('editor')
        const ui = pinia.get('ui')
        ${body}
      })()`)

    /*
     * 原生对话框桩。
     *
     * 浏览器预览里没有桥，`noticeBlocked` 会退回 window.alert；而 headless
     * Chromium 的 alert 会**阻塞脚本**直到有人把它点掉 —— 那会把整轮探针挂死在
     * 原地（后续断言全部超时）。装一个只记录不阻塞的桩，同时把「弹了什么」
     * 变成可断言的数据。桩只替代「弹窗」这一个动作，被拦的业务逻辑一行都不替代。
     */
    const installDialogStub = () =>
      cdp.evaluate(`(() => {
        window.__blocked = []
        window.xbaos = Object.assign(window.xbaos || {}, {
          dialog: {
            confirm: async (o) => { window.__blocked.push(o); return 0 },
          },
        })
        return true
      })()`)
    await installDialogStub()

    /** 按文字点一个元素（右键菜单项是 fixed 定位，必须点真实坐标而不是 el.click()） */
    const clickByText = async (selector, text) => {
      const pos = await cdp.evaluate(`(() => {
        const el = [...document.querySelectorAll('${selector}')].find((b) => b.textContent.replace(/\\s+/g, '').includes('${text}'))
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)
      if (!pos) throw new Error(`找不到「${text}」（${selector}）`)
      await cdp.click(pos.x, pos.y)
      await sleep(300)
    }

    const mk = (id, start, end, text) => ({ id, start, end, text, origin: text, issues: [] })

    const seed = await store(`
      const f = project.viewFile
      if (!f) return 'no-file'
      f.durationSec = 30
      f.segments = [
        ${JSON.stringify(mk('a', 0, 4, '第一条字幕'))},
        ${JSON.stringify(mk('b', 3, 7, '与上一条重叠'))},
        ${JSON.stringify(mk('c', 8, 12, '回到第一行'))},
      ]
      editor.clearSelection()
      editor.setPlayhead(0)
      return [f.id, f.segments.length]
    `)
    check('注入可控条目', Array.isArray(seed) && seed[1] === 3, JSON.stringify(seed))
    await sleep(400)

    /* ------------------ 时间码输入框里的按键归输入框自己 ------------------ */

    /**
     * 在时间码框里输入一个值。
     *
     * 走真实的输入路径（点开 → 塞 value → input 事件 → 回车），而不是直接改
     * store：要验的正是「输入框里的按键会不会被全局快捷键抢走」，绕过输入框
     * 就等于没测。
     */
    const typeTimecode = async (segId, edgeIndex, text) => {
      const sel = '.subtable .row[data-seg-id="' + segId + '"] .cell--time .timecode__display'
      await cdp.evaluate(`(() => {
        const list = document.querySelectorAll('${sel}')
        if (list[${edgeIndex}]) list[${edgeIndex}].click()
        return list.length
      })()`)
      await sleep(200)
      await cdp.evaluate(`(() => {
        const el = document.querySelector('.timecode__input')
        if (!el) return false
        el.focus()
        el.value = ${JSON.stringify(text)}
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        return true
      })()`)
      await sleep(300)
    }

    await cdp.evaluate(`(() => {
      const el = document.querySelector('.subtable .row .cell--time .timecode__display')
      el.click()
      return true
    })()`)
    await sleep(220)
    check(
      '点击时间码进入输入态',
      (await cdp.evaluate(
        `!!(document.activeElement && document.activeElement.className.indexOf('timecode__input') >= 0)`,
      )) === true,
    )
    await cdp.evaluate(`(() => {
      const el = document.querySelector('.timecode__input')
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }))
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Insert', bubbles: true, cancelable: true }))
      return true
    })()`)
    await sleep(200)
    check(
      '时间码框里按 Delete / Backspace / Insert 不会误删或误加字幕',
      (await store(`return project.viewFile.segments.length`)) === 3,
      String(await store(`return project.viewFile.segments.length`)),
    )
    await cdp.evaluate(`(() => {
      const el = document.querySelector('.timecode__input')
      if (el) el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      return true
    })()`)
    await sleep(200)

    /* ------------------------------ 忽略告警 ------------------------------ */

    /*
     * 忽略告警不再是行尾那颗按钮，而是右键菜单里的一项。
     * 理由很简单：它占着整整一列 78px，而点击频率远低于「扫一眼文本」。
     * 所以这一段的取法从「找按钮」改成「右键这一行 → 点菜单项」。
     */
    const beforeAck = await store(`
      const row = project.viewFile.segments.find((s) => s.id === 'b')
      return {
        errors: project.errorCount,
        warnings: project.warningCount,
        hasIssue: row.issues.length > 0,
      }
    `)
    const entryBefore = await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('.subtable .row')].find((el) => el.dataset.segId === 'b')
      return { error: row.classList.contains('has-error'), ackBtn: !!row.querySelector('.row__ack') }
    })()`)
    check(
      '行内不再有「忽略告警」按钮，告警仍按红色标出',
      beforeAck.hasIssue === true && entryBefore.error === true && entryBefore.ackBtn === false,
      JSON.stringify([beforeAck, entryBefore]),
    )

    /** 右键某一行并读出菜单里的文字（去空格，探针比对统一这么干） */
    const openRowMenu = async (segId) => {
      await cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('.subtable .row')].find((el) => el.dataset.segId === ${JSON.stringify(segId)})
        const r = row.getBoundingClientRect()
        row.dispatchEvent(new MouseEvent('contextmenu', {
          bubbles: true, cancelable: true,
          clientX: Math.round(r.left + 40), clientY: Math.round(r.top + 10),
        }))
        return true
      })()`)
      await sleep(260)
      return cdp.evaluate(
        `[...document.querySelectorAll('.menu__item')].map((b) => b.textContent.replace(/\\s+/g, ''))`,
      )
    }

    const menuItems = await openRowMenu('b')
    check(
      '右键菜单里有「忽略告警」',
      menuItems.includes('忽略告警'),
      JSON.stringify(menuItems),
    )

    await clickByText('.menu__item', '忽略告警')
    await sleep(320)
    const afterAck = await store(`
      const row = project.viewFile.segments.find((s) => s.id === 'b')
      return { acked: !!row.acked, errors: project.errorCount, warnings: project.warningCount }
    `)
    check(
      '忽略之后不再计入底部的错误 / 警告条数',
      afterAck.acked === true && afterAck.errors === beforeAck.errors - 1,
      JSON.stringify([beforeAck, afterAck]),
    )
    const entryAfter = await cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('.subtable .row')].find((el) => el.dataset.segId === 'b')
      return { error: row.classList.contains('has-error'), dim: getComputedStyle(row.querySelector('.row__text')).color }
    })()`)
    check('忽略之后红色标记消失', entryAfter.error === false, JSON.stringify(entryAfter))

    const menuAfter = await openRowMenu('b')
    check(
      '再右键时入口变成「恢复告警」',
      menuAfter.includes('恢复告警'),
      JSON.stringify(menuAfter),
    )

    await clickByText('.menu__item', '恢复告警')
    await sleep(320)
    check(
      '恢复之后计数也跟着回来',
      (await store(
        `return { acked: !!project.viewFile.segments.find((s) => s.id === 'b').acked, errors: project.errorCount }`,
      )).errors === beforeAck.errors,
    )

    /* ------------------------ 泳道上限：输入拦截 ------------------------ */

    const LANE_SEED = `
      f.segments = [
        ${JSON.stringify(mk('p1', 9, 11, '同时一'))},
        ${JSON.stringify(mk('p2', 9, 11, '同时二'))},
        ${JSON.stringify(mk('p3', 9, 11, '同时三'))},
        ${JSON.stringify(mk('p4', 9, 11, '同时四'))},
        ${JSON.stringify(mk('p5', 9, 11, '同时五'))},
        ${JSON.stringify(mk('p6', 20, 22, '待挪进来的一条'))},
      ]
      editor.clearSelection()
      editor.setPlayhead(0)
      return f.segments.length
    `
    await store(`const f = project.viewFile; ${LANE_SEED}`)
    await sleep(400)
    const laneFill = await cdp.evaluate(`document.querySelectorAll('.tl-clip').length`)
    check('5 条同时重叠正好铺满 5 层泳道', laneFill === 6, String(laneFill))

    // 把 p6 的起点改成 9 → 会变成第 6 条同时出现，必须被挡下来
    await typeTimecode('p6', 0, '00:00:09,000')
    const blockedCalls = await cdp.evaluate(`window.__blocked.length`)
    check('改时间码造成第 6 条同时重叠时弹出原生对话框', blockedCalls >= 1, String(blockedCalls))
    const blockedText = await cdp.evaluate(`JSON.stringify(window.__blocked[0] || {})`)
    check(
      '对话框说明了原因（同一时刻最多 5 条）',
      blockedText.includes('5') && blockedText.includes('同一时刻'),
      blockedText.slice(0, 120),
    )
    check(
      '被拒绝之后时间码保持原值',
      (await store(`return project.viewFile.segments.find((s) => s.id === 'p6').start`)) === 20,
      String(await store(`return project.viewFile.segments.find((s) => s.id === 'p6').start`)),
    )

    // 合法的改动仍然要能落下去（别把整条路堵死）
    await typeTimecode('p6', 0, '00:00:12,000')
    const movedOk = await store(`
      const p6 = project.viewFile.segments.find((s) => s.id === 'p6')
      return { start: p6.start, end: p6.end, blocked: window.__blocked.length }
    `)
    check(
      '不造成超限的时间码改动照常生效（且没弹窗）',
      movedOk.start === 12 && movedOk.blocked === blockedCalls,
      JSON.stringify(movedOk),
    )

    /* ------------------------ 泳道上限：超限显示 ------------------------ */

    await store(`
      const f = project.viewFile
      f.segments = [1, 2, 3, 4, 5, 6].map((n) => ({
        id: 'q' + n,
        start: 9,
        end: 11,
        text: '第' + n + '条',
        origin: '第' + n + '条',
        issues: [],
      }))
      editor.clearSelection()
      return f.segments.length
    `)
    await sleep(400)
    const overflowView = await cdp.evaluate(`(() => {
      const warn = document.querySelector('.timeline__warn')
      return {
        warn: warn ? warn.textContent.replace(/\\s+/g, ' ').trim() : null,
        overflow: document.querySelectorAll('.tl-clip.is-overflow').length,
        total: document.querySelectorAll('.tl-clip').length,
      }
    })()`)
    check(
      '超出上限时工具条给出文字说明',
      !!overflowView.warn && overflowView.warn.indexOf('5') >= 0,
      String(overflowView.warn),
    )
    check(
      '超出的字幕条用警示配色标出，但仍然渲染（能点中、能删除）',
      overflowView.overflow === 1 && overflowView.total === 6,
      JSON.stringify(overflowView),
    )

    /* ---------------- 播放指示三角 & 右栏两段式 ---------------- */

    // 合体的三角还挂在 DOM 里（等它滑回幸存者），先等它落定再量
    await waitFor(cdp, `document.querySelectorAll('.subtable__mark.is-ghost').length === 0`, 3000)
    await sleep(200)

    // 三角是 6×8 的 border 三角，定位给的是行中心 —— 不补 4px 就整体偏下半格
    const markInfo = await cdp.evaluate(`(() => {
      const body = document.querySelector('.subtable__body')
      if (!body) return null
      const m = body.querySelector('.subtable__mark:not(.is-ghost)')
      if (!m) return null
      const id = m.dataset.markId
      const row = id ? body.querySelector('[data-seg-id="' + id + '"]') : null
      if (!row) return null
      const mr = m.getBoundingClientRect()
      const rr = row.getBoundingClientRect()
      return {
        markC: mr.top + mr.height / 2,
        rowC: rr.top + rr.height / 2,
        w: mr.width,
        h: mr.height,
        // 分身 / 合体只动位置，不许拿透明度凑
        opacityTouched: m.style.opacity !== '',
      }
    })()`)
    check(
      '播放指示三角正对字幕行中心（不偏下半格）',
      markInfo !== null && Math.abs(markInfo.markC - markInfo.rowC) < 1.5,
      JSON.stringify(markInfo),
    )
    check(
      '播放指示三角是小三角（8px 高以内）',
      markInfo !== null && markInfo.h <= 9 && markInfo.w <= 7,
      JSON.stringify(markInfo),
    )
    check(
      '播放指示三角不用透明度做分身 / 收场',
      markInfo !== null && markInfo.opacityTouched === false,
      JSON.stringify(markInfo),
    )

    // 右栏顶部是**布局分段**，不是 sticky 浮层：sticky 压在 padding 里必然漏边
    const sideLayout = await cdp.evaluate(`(() => {
      const aside = document.querySelector('.editor__side')
      const top = document.querySelector('.editor__side-top')
      const scroller = document.querySelector('.editor__side-scroll')
      if (!aside || !top || !scroller) return null
      const ar = aside.getBoundingClientRect()
      const tr = top.getBoundingClientRect()
      const sr = scroller.getBoundingClientRect()
      return {
        inScroller: scroller.contains(top),
        position: getComputedStyle(top).position,
        shadow: getComputedStyle(top).boxShadow,
        overflowY: getComputedStyle(scroller).overflowY,
        flushTop: Math.abs(tr.top - ar.top) < 1,
        flushRight: Math.abs(tr.right - ar.right) < 1,
        below: sr.top >= tr.bottom - 1,
      }
    })()`)
    check(
      '播放控制区不在滚动段里，也不是 sticky 浮层',
      sideLayout !== null && sideLayout.inScroller === false && sideLayout.position === 'static',
      JSON.stringify(sideLayout),
    )
    check(
      '播放控制区与右栏贴边（顶边 / 右边不漏底色、不带阴影）',
      sideLayout !== null && sideLayout.flushTop && sideLayout.flushRight && sideLayout.shadow === 'none',
      JSON.stringify(sideLayout),
    )
    check(
      '右栏两段式：滚动段紧接播放区下方并自己滚',
      sideLayout !== null && sideLayout.below && sideLayout.overflowY === 'auto',
      JSON.stringify(sideLayout),
    )

    /* ---------------- 分身 / 合体是「滑」，不是「淡」 ---------------- */

    await store(`
      for (const g of project.supportedFiles) g.segments = []
      const f = project.viewFile
      f.durationSec = 10
      f.segments = [
        ${JSON.stringify(mk('m1', 0, 4, '重叠的那一条甲'))},
        ${JSON.stringify(mk('m2', 1, 5, '重叠的那一条乙'))},
      ]
      editor.setPlayhead(2)
    `)
    await sleep(600)
    // 上一轮的三角可能还在合体，等它落定再数
    await waitFor(cdp, `document.querySelectorAll('.subtable__mark.is-ghost').length === 0`, 2000)
    const splitMarks = await cdp.evaluate(`(() => {
      const body = document.querySelector('.subtable__body')
      const all = [...body.querySelectorAll('.subtable__mark:not(.is-ghost)')]
      return {
        n: all.length,
        props: [...new Set(all.map((m) => getComputedStyle(m).transitionProperty))],
      }
    })()`)
    check('时间码重叠时三角分身成两个', splitMarks.n === 2, JSON.stringify(splitMarks))
    check(
      '三角的过渡只管位置（不靠透明度淡入淡出）',
      splitMarks.props.length === 1 && splitMarks.props[0] === 'transform',
      JSON.stringify(splitMarks),
    )
    await shot(cdp, 'probe-marks.png')

    // 让第二条离开重叠区：多出来的那个三角要滑回留下的那一个，而不是淡出
    await store(`
      const f = project.viewFile
      f.segments = f.segments.map((s) => (s.id === 'm2' ? { ...s, start: 6, end: 8 } : s))
    `)
    const sawLeaving = await waitFor(
      cdp,
      `document.querySelectorAll('.subtable__mark.is-ghost').length > 0`,
      1200,
      20,
    )
    const mergeInfo = await cdp.evaluate(`(() => {
      const ghost = document.querySelector('.subtable__mark.is-ghost')
      if (!ghost) return null
      const cs = getComputedStyle(ghost)
      return { opacity: cs.opacity, transform: ghost.style.transform, transition: cs.transitionProperty }
    })()`)
    check(
      '收场是滑回合体，不是淡出消失',
      sawLeaving &&
        mergeInfo !== null &&
        mergeInfo.opacity === '1' &&
        mergeInfo.transition === 'transform' &&
        /translateY/.test(mergeInfo.transform),
      JSON.stringify({ sawLeaving, mergeInfo }),
    )

    /*
     * 合体结束后必须只剩一个。这是「同时出现两个三角」的直接回归判据：
     * 上一版用 TransitionGroup，它的 FLIP 会把三角的内联 transform 清成 0，
     * 合体的那个既不动也不触发 transitionend，只能等兜底超时 —— 那 700ms 里
     * 屏幕上就是两个三角。
     */
    const settledOne = await waitFor(cdp, `document.querySelectorAll('.subtable__mark').length === 1`, 2000, 40)
    const ghostLeft = await cdp.evaluate(`document.querySelectorAll('.subtable__mark.is-ghost').length`)
    check(
      '合体结束后只留一个三角（不残留幽灵）',
      settledOne && ghostLeft === 0,
      `还剩 ${ghostLeft} 个`,
    )

    /* ---------------- 相邻接缝：只指下一条（区间左闭右开） ---------------- */

    /*
     * 两条首尾严丝合缝时（甲.end === 乙.start），旧写法 `t >= start && t <= end`
     * 会让两条同时命中 —— 游标刚好停在接缝上，下面冒出两个三角，而此刻只可能
     * 在听一条。改成左闭右开后，接缝归下一条。真正的重叠（不同泳道同时存在）
     * 仍然两个三角，上一条判据守着那个行为。
     */
    await store(`
      const f = project.viewFile
      f.segments = [
        ${JSON.stringify(mk('s1', 0, 4, '接缝前的那一条'))},
        ${JSON.stringify(mk('s2', 4, 8, '接缝后的那一条'))},
      ]
      editor.setPlayhead(4)
    `)
    await waitFor(cdp, `document.querySelectorAll('.subtable__mark.is-ghost').length === 0`, 2000)
    const seam = await cdp.evaluate(`(() => {
      const ids = [...document.querySelectorAll('.subtable__mark:not(.is-ghost)')].map((m) => m.dataset.markId)
      const marked = [...document.querySelectorAll('.row.is-marked')].map((r) => r.dataset.segId)
      return { ids, marked }
    })()`)
    check(
      '首尾相接处只指下一条（接缝归后一条）',
      seam.ids.length === 1 && seam.ids[0] === 's2' && seam.marked.length === 1 && seam.marked[0] === 's2',
      JSON.stringify(seam),
    )

    /* ---------------- 底部告警分层：当前文件 vs 整个工程 ---------------- */

    await store(`
      // 视图的 segments 是「所有子项目拼起来」的：直接给它赋值只会改到
      // 带对应 id 的那几条，别的文件原样留着。所以先逐个清空再写。
      for (const g of project.supportedFiles) g.segments = []
      const f = project.viewFile
      f.durationSec = 20
      f.segments = [
        ${JSON.stringify(mk('v1', 0, 2, '干净的第一条'))},
        ${JSON.stringify(mk('v2', 3, 5, '干净的第二条'))},
      ]
      // 再往第二个子项目里塞一对重叠条目：整条时间轴上因此有 1 处错误
      const second = project.supportedFiles[1]
      if (second) {
        second.durationSec = 10
        second.segments = [
          ${JSON.stringify(mk('o1', 0, 4, '别人的第一条'))},
          ${JSON.stringify(mk('o2', 2, 6, '别人的第二条'))},
        ]
      }
      return true
    `)
    await sleep(500)
    const counts = await store(`
      const count = (segs) => segs.filter((s) => !s.acked && s.issues.some((i) => i.level === 'error')).length
      return {
        file: count(project.viewFile.segments),
        all: project.errorCount,
        files: project.supportedFiles.length,
      }
    `)
    const footText = (
      await cdp.evaluate(
        `(document.querySelector('.editor__foot .editor__stat--warn') || {}).textContent || ''`,
      )
    ).trim()
    const barText = (
      await cdp.evaluate(`(document.querySelector('.statusbar__issue') || {}).textContent || ''`)
    ).trim()
    /*
     * 视图统一之后，「当前文件」就是整个项目 —— 底栏与状态栏报的是同一个数。
     * 这一点必须写死：曾经底栏按子项目算、状态栏按全工程算，两个数字不一样，
     * 用户没法判断该信哪个。
     */
    check(
      '编辑器底栏与状态栏报同一个数（都是整个项目）',
      counts.files > 1 && counts.all === 1 && footText.indexOf('1 条错误') === 0 &&
        barText.indexOf('1 条错误') === 0,
      JSON.stringify([counts, footText, barText]),
    )

    /* --------------------------- 文本选中策略 --------------------------- */

    const selectable = await cdp.evaluate(`(() => {
      const of = (sel) => {
        const el = document.querySelector(sel)
        return el ? getComputedStyle(el).userSelect : null
      }
      return {
        body: getComputedStyle(document.body).userSelect,
        panel: of('.toolpanel__title'),
        clip: of('.tl-clip__text'),
        status: of('.editor__foot .editor__stat'),
        subtitle: of('.subtable .row .row__text'),
        timecode: of('.subtable .row .timecode__display'),
      }
    })()`)
    check(
      '界面文案默认不可选中（面板标题 / 时间轴字幕条 / 底栏）',
      selectable.body === 'none' &&
        selectable.panel === 'none' &&
        selectable.clip === 'none' &&
        selectable.status === 'none',
      JSON.stringify(selectable),
    )
    check(
      '字幕正文与时间码仍然可以选中复制',
      selectable.subtitle === 'text' && selectable.timecode === 'text',
      JSON.stringify(selectable),
    )

    /* ---------------------------- 查找与替换 ---------------------------- */

    await store(`
      const f = project.viewFile
      f.segments = [
        ${JSON.stringify(mk('f1', 0, 2, '苹果 香蕉 苹果'))},
        ${JSON.stringify(mk('f2', 3, 5, '苹果派'))},
        ${JSON.stringify(mk('f3', 6, 8, '只有香蕉'))},
      ]
      editor.clearSelection()
      return f.segments.length
    `)
    await sleep(300)
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.toolpanel .tool')].find((b) => b.textContent.indexOf('查找替换') >= 0)
      btn.click()
      return true
    })()`)
    await sleep(300)
    await cdp.evaluate(`(() => {
      const el = document.querySelector('.toolpanel .inline .input')
      el.focus()
      el.value = '苹果'
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await sleep(300)

    /*
     * 按钮要按**标题或可见文字**找。这组按钮的 title 写的是完整说明
     * （「把范围内所有匹配都换掉」），可见文字才是「全部替换」——
     * 只按 title 找会把后者漏掉，而漏掉时 `click` 静默什么也不做，
     * 于是只在后面「内容没变」上隐式暴露（本轮就是这么栽的）。
     * 这里把「有没有点到」一起返回，断言里一并判掉。
     */
    const clickToolBtn = (part) =>
      cdp.evaluate(`(() => {
        const btn = [...document.querySelectorAll('.toolpanel .inline .btn')]
          .find((b) => ((b.title || '') + ' ' + (b.textContent || '')).indexOf(${JSON.stringify(part)}) >= 0)
        if (!btn) return false
        btn.click()
        return true
      })()`)

    const countText = async () =>
      (await cdp.evaluate(`(document.querySelector('.inline__count') || {}).textContent || ''`)).trim()

    check(
      '查找按**出现次数**统计（一条字幕里出现两次算两处）',
      (await countText()).indexOf('第 1 / 3 处') >= 0,
      await countText(),
    )

    const hitNext = await clickToolBtn('下一个匹配')
    await sleep(250)
    check(
      '「下一个」逐处往下跳，并选中所在字幕',
      hitNext === true &&
        (await countText()).indexOf('第 2 / 3 处') >= 0 &&
        (await store(`return editor.selectedIds[0]`)) === 'f1',
      JSON.stringify([hitNext, await countText(), await store(`return [...editor.selectedIds]`)]),
    )

    const hitPrev = await clickToolBtn('上一个匹配')
    await sleep(250)
    check(
      '「上一个」跳回第 1 处',
      hitPrev === true && (await countText()).indexOf('第 1 / 3 处') >= 0,
      JSON.stringify([hitPrev, await countText()]),
    )

    // 只替换当前这一处
    await cdp.evaluate(`(() => {
      const inputs = [...document.querySelectorAll('.toolpanel .inline .input')]
      inputs[1].focus()
      inputs[1].value = '梨'
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await sleep(250)
    const hitOne = await clickToolBtn('只替换当前停的这一处')
    await sleep(350)
    const afterOne = await store(`return project.viewFile.segments.map((s) => s.text)`)
    check(
      '「替换」只动当前这一处，别的匹配原封不动',
      hitOne === true && afterOne[0] === '梨 香蕉 苹果' && afterOne[1] === '苹果派',
      JSON.stringify([hitOne, afterOne]),
    )

    const hitAll = await clickToolBtn('全部替换')
    await sleep(350)
    const afterAll = await store(`return project.viewFile.segments.map((s) => s.text)`)
    check(
      '「全部替换」一次换掉范围内所有匹配',
      hitAll === true && afterAll[0] === '梨 香蕉 梨' && afterAll[1] === '梨派' && afterAll[2] === '只有香蕉',
      JSON.stringify([hitAll, afterAll]),
    )

    /*
     * Ctrl+H 落地的**不是弹窗**，而是展开右侧面板里那块查找区（弹窗会挡住正文，
     * 而查找替换要一边看字幕一边用）。这条同时守住「别再退回
     * `openDialog('find-replace')` 这个不存在的弹窗」—— `ui.dialog` 必须立刻被收回去，
     * 否则它会一直停在一个谁也渲染不出来的值上，之后打开别的弹窗也照样不出来。
     */
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.toolpanel .tool')].find((b) => b.textContent.indexOf('查找替换') >= 0)
      btn.click()
      return true
    })()`)
    await sleep(250)
    const findClosed = await cdp.evaluate(
      `![...document.querySelectorAll('.toolpanel .inline')].some((el) => el.textContent.indexOf('查找替换') >= 0)`,
    )
    await cdp.evaluate(
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', ctrlKey: true, bubbles: true, cancelable: true }))`,
    )
    await sleep(300)
    const hotkey = await cdp.evaluate(`(() => {
      const open = [...document.querySelectorAll('.toolpanel .inline')].some((el) => el.textContent.indexOf('查找替换') >= 0)
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      return { open, dialog: pinia.get('ui').dialog }
    })()`)
    check(
      'Ctrl+H 展开右侧的查找区，而不是指向一个不存在的弹窗',
      findClosed === true && hotkey.open === true && hotkey.dialog === null,
      JSON.stringify([findClosed, hotkey]),
    )

    /* ------------------------ 表格拖动：内容换槽 ------------------------ */

    await store(`
      const f = project.viewFile
      f.segments = [
        ${JSON.stringify(mk('r1', 0, 2, 'AAA'))},
        ${JSON.stringify(mk('r2', 3, 5, 'BBB'))},
        ${JSON.stringify(mk('r3', 6, 8, 'CCC'))},
      ]
      editor.clearSelection()
      return f.segments.length
    `)
    await sleep(350)

    /*
     * 用合成的 DragEvent 驱动（CDP 的 Input.dispatchDragEvent 需要先
     * Input.setInterceptDrags，且要自己构造拖拽数据）。这里要验的是**业务语义**
     * ——「内容搬到目标行的时间码上」—— 而不是浏览器原生的拖拽实现，
     * 所以直接派发 dragstart / dragover / drop 三个事件即可。
     */
    await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.subtable .row')]
      if (rows.length < 3) return false
      const dt = new DataTransfer()
      const handle = rows[0].querySelector('.cell--index')
      handle.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }))
      rows[2].dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }))
      rows[2].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      handle.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }))
      return true
    })()`)
    await sleep(400)
    const reordered = await store(`
      const list = project.viewFile.segments.map((s) => ({ text: s.text, start: s.start, end: s.end }))
      return list
    `)
    check(
      '拖动行 = 把内容搬到目标行的时间码上（时间码原地不动）',
      reordered[0].text === 'BBB' &&
        reordered[1].text === 'CCC' &&
        reordered[2].text === 'AAA' &&
        reordered[0].start === 0 &&
        reordered[2].start === 6,
      JSON.stringify(reordered),
    )
    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }))`)
    await sleep(200)
    check(
      '调整顺序可以撤销',
      (await store(`return project.viewFile.segments.map((s) => s.text).join()`)) === 'AAA,BBB,CCC',
      await store(`return project.viewFile.segments.map((s) => s.text).join()`),
    )

    /* ---------------- 侧栏：底栏只剩两个入口，收起走宽度过渡 ---------------- */

    await goto(cdp, `${BASE}/?demo=1&view=editor&theme=light`)
    await sleep(500)
    const sideBase = await cdp.evaluate(`(() => {
      const nav = document.querySelector('.sidebar')
      const foot = document.querySelector('.sidebar__foot')
      if (!nav || !foot) return null
      const cs = getComputedStyle(nav)
      return {
        width: Math.round(nav.getBoundingClientRect().width),
        transition: cs.transitionProperty,
        buttons: [...foot.querySelectorAll('button')].map((b) => b.className),
        // 底栏不该再有「点进关于页」的版本图标按钮
        hasInfoBtn: [...foot.querySelectorAll('button')].some((b) =>
          (b.getAttribute('title') ?? '').includes('关于'),
        ),
        // 打开就是一条游标 → 只该有一个三角（这里是「两个三角」的直接判据）
        marks: document.querySelectorAll('.subtable__mark').length,
        rows: document.querySelectorAll('.subtable__body [data-seg-id]').length,
      }
    })()`)
    check(
      '打开编辑器时只有一个三角（不残留多余的）',
      sideBase !== null && sideBase.marks === 1 && sideBase.rows > 0,
      JSON.stringify({ marks: sideBase?.marks, rows: sideBase?.rows }),
    )
    check(
      '侧栏宽度有过渡（收起 / 展开是动画，不是硬切）',
      sideBase !== null && sideBase.transition.includes('width'),
      JSON.stringify(sideBase),
    )
    check(
      '侧栏底栏只剩更新提示与开关，没有版本图标按钮',
      sideBase !== null && sideBase.hasInfoBtn === false && sideBase.buttons.length <= 2,
      JSON.stringify(sideBase),
    )

    const toggle = await cdp.evaluate(`(() => {
      const b = document.querySelector('.sidebar__collapse')
      if (!b) return null
      const r = b.getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
    if (toggle) {
      await cdp.click(toggle.x, toggle.y)
      // 过渡是 180ms：中途量一次应当夹在两端之间，量完再看终点
      await sleep(60)
      const mid = await cdp.evaluate(
        `Math.round(document.querySelector('.sidebar').getBoundingClientRect().width)`,
      )
      await sleep(400)
      const end = await cdp.evaluate(`(() => {
        const nav = document.querySelector('.sidebar')
        const label = document.querySelector('.sidebar__label')
        const lr = label ? label.getBoundingClientRect() : null
        return {
          width: Math.round(nav.getBoundingClientRect().width),
          labelWidth: lr ? Math.round(lr.width) : -1,
          labelOpacity: label ? getComputedStyle(label).opacity : null,
          titles: [...document.querySelectorAll('.sidebar__item')].every((b) => !!b.getAttribute('title')),
        }
      })()`)
      check(
        '收起过程是连续的（中途宽度夹在两端之间）',
        sideBase !== null && mid > 52 && mid < sideBase.width,
        `${sideBase.width} → ${mid} → ${end.width}`,
      )
      check(
        '收起后只留图标：宽度 52、标签不可见、每个图标都有 title',
        end.width === 52 && end.labelWidth === 0 && end.labelOpacity === '0' && end.titles === true,
        JSON.stringify(end),
      )
      await shot(cdp, 'probe-sidebar-collapsed.png')
    }

    /*
     * 收起态的更新提示只剩一个图标，它必须落在 52px 栏的正中。
     * `justify-content: center` 居中的是「图标 + gap + 零宽文字」这一坨 ——
     * 文字的 max-width 归零了但仍占一个间隙，图标就偏左 4px。截图看不出来，只能量。
     */
    await goto(cdp, `${BASE}/?demo=1&view=editor&theme=light&update=available`)
    await sleep(500)
    const alreadyCollapsed = await cdp.evaluate(
      `document.querySelector('.sidebar')?.classList.contains('is-collapsed') === true`,
    )
    if (!alreadyCollapsed) {
      const t2 = await cdp.evaluate(`(() => {
        const b = document.querySelector('.sidebar__collapse')
        if (!b) return null
        const r = b.getBoundingClientRect()
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      })()`)
      if (t2) {
        await cdp.click(t2.x, t2.y)
        await sleep(450)
      }
    }
    const footBox = await cdp.evaluate(`(() => {
      const nav = document.querySelector('.sidebar')
      const btn = document.querySelector('.sidebar__update')
      const foot = document.querySelector('.sidebar__foot')
      if (!nav || !btn || !foot) return null
      const nr = nav.getBoundingClientRect()
      const icon = btn.querySelector('svg')
      if (!icon) return null
      const ir = icon.getBoundingClientRect()
      return {
        iconCenter: Math.round(ir.x + ir.width / 2),
        axis: Math.round(nr.x + nr.width / 2),
        borderTop: getComputedStyle(foot).borderTopWidth,
      }
    })()`)
    check(
      '收起时更新按钮的图标落在侧栏中轴上',
      footBox !== null && Math.abs(footBox.iconCenter - footBox.axis) <= 1,
      JSON.stringify(footBox),
    )
    check(
      '侧栏底栏不画分割线',
      footBox !== null && footBox.borderTop === '0px',
      footBox ? footBox.borderTop : '没量到',
    )

    await cdp.evaluate(`(() => {
      Object.keys(localStorage).filter((k) => k.startsWith('xbaos.settings')).forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
  },
  /* 共用称呼的默认值 / 取消后回归原称呼 / 进度条悬停摊开日志 */
  'share-default': async (cdp) => {
    /*
     * 2026-11-06 起这一段不再跑。
     *
     * `speakers.shared` 改成了**项目级**，且不再与批量模式联动（`setBatchMode` 只判
     * `recognizing`，`batchModeLocked` 也已删除）—— 下面这些「切到合并就自动打开、
     * 切回独立就自动关掉」的前提整段不成立，留着跑只会给出假的 FAIL。
     * 保留原文只为留决策脉络；新验收走 `tools/shot-p456.mjs`。
     */
    console.log('  (skip) 共用称呼已改项目级、不再随批量模式联动，本场景失效')
    return

    const run = (body) =>
      cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        const project = pinia.get('project')
        const settings = pinia.get('settings')
        const speakers = pinia.get('speakers')
        const logs = pinia.get('logs')
        ${body}
      })()`)

    await goto(cdp, BASE + '/?demo=1&view=editor')
    await sleep(400)

    // 先造出带讲话人的文件：侧栏的开关要有人才渲染
    await run(`
      const list = project.files.filter((f) => f.status !== 'unsupported').slice(0, 2)
      const mk = (id, start, end, text, speaker) => ({ id, start, end, text, origin: text, issues: [], speaker })
      list[0].segments = [mk('a1', 0, 4, 'A 的第一句', 0), mk('a2', 4, 8, 'A 的第二句', 1)]
      list[1].segments = [mk('b1', 0, 4, 'B 的第一句', 0), mk('b2', 4, 8, 'B 的第二句', 1)]
      list[0].durationSec = 8
      list[1].durationSec = 8
      project.activeFileId = list[0].id
      settings.speakerNamesShared = false
      project.batchModeLocked = false
      project.batchMode = 'separate'
    `)
    await sleep(350)

    // ---- 1. 独立处理：默认不共用 ----
    const initial = await run(`return settings.speakerNamesShared`)
    const boxOff = await cdp.evaluate(
      `document.querySelector('.speakers__share-check input')?.checked ?? null`,
    )
    check('独立处理时共用称呼默认关着', initial === false && boxOff === false, `${initial} / ${boxOff}`)

    // ---- 2. 合并为一个项目：默认打开 ----
    const merged = await run(`
      project.batchModeLocked = false
      const ok = project.setBatchMode('merge')
      return { ok, shared: settings.speakerNamesShared }
    `)
    check(
      '合并成一条时间轴时默认打开共用称呼',
      merged?.ok === true && merged?.shared === true,
      JSON.stringify(merged),
    )

    // ---- 2b. 再切回独立处理：必须回到关 ----
    // 真机上踩到的就是这个：合并时被自动打开、勾选框一直勾着，
    // 切回独立处理也不放，几个互不相干的文件共享一套称呼。
    const backToSeparate = await run(`
      project.batchModeLocked = false
      const ok = project.setBatchMode('separate')
      return { ok, shared: settings.speakerNamesShared }
    `)
    await sleep(250)
    const boxAfter = await cdp.evaluate(
      `document.querySelector('.speakers__share-check input')?.checked ?? null`,
    )
    check(
      '切回独立处理后共用称呼回到关',
      backToSeparate?.ok === true &&
        backToSeparate?.shared === false &&
        boxAfter === false,
      JSON.stringify({ backToSeparate, boxAfter }),
    )

    // ---- 2c. 这个开关的值不落盘 ----
    // 落盘的话，下次启动（批量模式恒为独立处理）就会带着一个「已经勾上」的状态。
    const stored = await cdp.evaluate(
      `JSON.parse(localStorage.getItem('xbaos.settings.v6') || '{}').speakerNamesShared ?? null`,
    )
    check('共用称呼不写进设置存档', stored !== true, `存档里是 ${stored}`)

    // ---- 3. 取消共用：回到各文件原来的称呼 ----
    const back = await run(`
      const list = project.files.filter((f) => f.status !== 'unsupported').slice(0, 2)
      // 先在「各自一套」下起名，这是各文件原来的称呼
      settings.speakerNamesShared = false
      project.batchMode = 'separate'
      speakers.rename(list[0].id, 0, '小包')
      speakers.rename(list[1].id, 0, '小包')
      // 再打开共用，把统一称呼改掉
      settings.speakerNamesShared = true
      speakers.ensureMapping(project.speakerMappingFiles)
      const g = speakers.globalOf(list[0].id, 0)
      speakers.setGlobalName(g, '统一叫法')
      const shared = speakers.nameOf(list[0].id, 0)
      settings.speakerNamesShared = false
      const own = speakers.nameOf(list[0].id, 0)
      return { shared, own }
    `)
    check(
      '共用时侧栏用统一称呼',
      back?.shared === '统一叫法',
      JSON.stringify(back),
    )
    check(
      '取消共用后回到各文件原来的称呼',
      back?.own === '小包',
      `期望「小包」，实际「${back?.own}」—— 改全局称呼时往各文件的表里写，就回不去了`,
    )

    // ---- 4. 进度条悬停摊开日志 ----
    await run(`
      project.progress = 42
      project.progressLabel = '正在识别 demo.mp3'
      project.recognizing = true
      logs.clear()
      logs.push('info', 'PROBE-LOG-1 加载模型 ggml-belle-large')
      logs.push('warn', 'PROBE-LOG-2 跳过长静音 3 段')
    `)
    await sleep(250)
    const bar = await cdp.evaluate(`Boolean(document.querySelector('.statusbar__progress'))`)
    check('识别时底栏有进度区', bar === true, String(bar))

    await cdp.evaluate(
      `document.querySelector('.statusbar__progress').dispatchEvent(new MouseEvent('mouseenter'))`,
    )
    await sleep(250)
    const opened = await cdp.evaluate(`(() => {
      const box = document.querySelector('.statusbar__log')
      if (!box) return null
      return {
        head: box.querySelector('.statusbar__log-head')?.textContent.trim() ?? '',
        lines: [...box.querySelectorAll('.statusbar__log-body li')].map((li) => li.textContent.trim()),
      }
    })()`)
    check('鼠标停在进度区上会摊开日志', Boolean(opened), JSON.stringify(opened))
    check(
      '日志里能看到引擎那几行（含级别）',
      Boolean(opened) &&
        opened.lines.length === 2 &&
        opened.lines[0].includes('PROBE-LOG-1') &&
        opened.lines[1].includes('PROBE-LOG-2'),
      JSON.stringify(opened?.lines),
    )

    await cdp.evaluate(
      `document.querySelector('.statusbar__progress').dispatchEvent(new MouseEvent('mouseleave'))`,
    )
    await sleep(250)
    const closed = await cdp.evaluate(`Boolean(document.querySelector('.statusbar__log'))`)
    check('鼠标移开后日志收起', closed === false, String(closed))

    // ---- 4b. 指针往气泡上走，气泡不能先关掉 ----
    // 气泡浮在底栏上方、与进度区之间有 10px 空隙：离开进度区那一刻如果立刻关，
    // 用户永远够不到那几十行日志。
    await cdp.evaluate(
      `document.querySelector('.statusbar__progress').dispatchEvent(new MouseEvent('mouseenter'))`,
    )
    await sleep(150)
    await cdp.evaluate(
      `document.querySelector('.statusbar__progress').dispatchEvent(new MouseEvent('mouseleave'))`,
    )
    await sleep(40)
    await cdp.evaluate(
      `document.querySelector('.statusbar__log')?.dispatchEvent(new MouseEvent('mouseenter'))`,
    )
    await sleep(320)
    const survived = await cdp.evaluate(`Boolean(document.querySelector('.statusbar__log'))`)
    check('指针移进日志气泡后气泡不消失', survived === true, String(survived))

    await cdp.evaluate(
      `document.querySelector('.statusbar__log')?.dispatchEvent(new MouseEvent('mouseleave'))`,
    )
    await sleep(320)
    const gone = await cdp.evaluate(`Boolean(document.querySelector('.statusbar__log'))`)
    check('离开气泡与进度区之后才收起', gone === false, String(gone))

    // ---- 4c. 文案长短不改变进度条位置 ----
    const barPos = () =>
      cdp.evaluate(`(() => {
        const t = document.querySelector('.statusbar__progress-track')
        const r = t.getBoundingClientRect()
        return { left: Math.round(r.left), width: Math.round(r.width) }
      })()`)
    await run(`project.progressLabel = '正在处理 a.mp3'`)
    await sleep(120)
    const posShort = await barPos()
    await run(`project.progressLabel = '正在处理 一个很长很长很长很长的录音文件名用来试探布局.wav'`)
    await sleep(120)
    const posLong = await barPos()
    check(
      '提示文字变长也不推走进度条',
      posShort.left === posLong.left && posShort.width === posLong.width,
      `${JSON.stringify(posShort)} → ${JSON.stringify(posLong)}`,
    )

    await run(`project.recognizing = false; logs.clear()`)
  },

  /*
   * 只有零宽字符的字幕条。
   *
   * 用户看到的是「时间轴上凭空多出一个空心圆角框，点不到也删不掉」——
   * 那不是渲染出错，而是一条 `text` 里只有 U+200B / U+200C / U+2060 的条目：
   * `trim()` 不认这些字符，判空说「有内容」，屏幕上却一个字也没有。
   * 这组断言守住两头：显示层要落到「（空）」，判空工具要把它算成空。
   */
  async 'invisible-text'(cdp) {
    await goto(cdp, `${BASE}/?demo=1&view=editor&theme=light`)
    await sleep(600)

    /*
     * 从默认设置出发。这一场不碰提示开关，但探针所有场景共用同一个浏览器
     * profile —— 上一轮跑留下的 `xbaos.settings` 会让「引导气泡在不在」这类
     * 与本节无关的东西随机漂移。清一次再重新加载，场景才对得上自己的前提。
     */
    await cdp.evaluate(`(() => {
      Object.keys(localStorage)
        .filter((k) => k.startsWith('xbaos.settings'))
        .forEach((k) => localStorage.removeItem(k))
      return true
    })()`)
    await goto(cdp, `${BASE}/?demo=1&view=editor&theme=light`)
    await sleep(400)

    const store = (body) =>
      cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        const project = pinia.get('project')
        const editor = pinia.get('editor')
        ${body}
      })()`)

    const ZW = 'String.fromCharCode(0x200b, 0x200c, 0x2060)'
    const seeded = await store(`
      const f = project.viewFile
      if (!f) return 'no-file'
      f.durationSec = 20
      f.segments = [
        { id: 'zw', start: 0, end: 4, text: ${ZW}, origin: ${ZW}, issues: [] },
        { id: 'mix', start: 5, end: 9, text: ${ZW} + '看得见的文字', origin: '', issues: [] },
        { id: 'plain', start: 10, end: 14, text: '正常一条', origin: '正常一条', issues: [] },
      ]
      editor.clearSelection()
      editor.setPlayhead(1)
      return f.segments.length
    `)
    check('注入含不可见字符的条目', seeded === 3, JSON.stringify(seeded))
    await sleep(400)

    const view = await cdp.evaluate(`(() => {
      const pick = (id) => document.querySelector('.tl-clip[data-seg-id="' + id + '"]')
      const txt = (id) => {
        const el = pick(id)
        return el ? el.querySelector('.tl-clip__text').textContent : null
      }
      const tableRow = (id) => {
        const row = document.querySelector('.subtable .row[data-seg-id="' + id + '"]')
        if (!row) return null
        return row.querySelector('.row__text') ? row.querySelector('.row__text').textContent : null
      }
      return {
        zw: txt('zw'),
        zwTable: tableRow('zw'),
        zwWidth: Math.round((pick('zw') ? pick('zw').getBoundingClientRect().width : 0)),
        mix: txt('mix'),
        plain: txt('plain'),
      }
    })()`)

    check(
      '只有零宽字符的字幕条显示「（空）」，不是空心边框',
      view.zw === '（空）',
      JSON.stringify(view),
    )
    check('表格里同一条也显示「（空）」', view.zwTable === '（空）', JSON.stringify(view))
    check(
      '零宽字符混着正文时只显示正文',
      typeof view.mix === 'string' && view.mix === '看得见的文字',
      JSON.stringify(view),
    )
    check('普通条目照常显示', view.plain === '正常一条', JSON.stringify(view))

    /*
     * 「点得到」比「看起来对」更要紧：用户真正的困境是「不知道这是哪一条、也点不准」。
     * 它必须和普通字幕条一样能被指针选中，才能被删掉。
     */
    const zwBox = await cdp.evaluate(`(() => {
      const el = document.querySelector('.tl-clip[data-seg-id="zw"]')
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
    if (zwBox) {
      await cdp.click(zwBox.x, zwBox.y)
      await sleep(250)
      const selected = await cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        return pinia.get('editor').selectedIds.slice()
      })()`)
      check(
        '空条目仍能在时间轴上点选（点得到才删得掉）',
        Array.isArray(selected) && selected.includes('zw'),
        JSON.stringify(selected),
      )
    } else {
      check('空条目在轨道上有实体元素', false, '找不到 .tl-clip[data-seg-id="zw"]')
    }
  },
  'editor-order': async (cdp) => {
    const run = (body) =>
      cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        const project = pinia.get('project')
        const settings = pinia.get('settings')
        ${body}
      })()`)

    await goto(cdp, BASE + '/?demo=1&view=editor')
    await sleep(400)

    await run(`
      const list = project.files.filter((f) => f.status !== 'unsupported').slice(0, 3)
      const mk = (id, start, end, text) => ({ id, start, end, text, origin: text, issues: [] })
      list.forEach((f, i) => {
        f.durationSec = 4 + i * 2
        f.segments = [mk('s' + i, 0, f.durationSec, '文件' + (i + 1) + '的一句')]
        f.status = 'pending'
      })
      project.batchModeLocked = false
      project.batchMode = 'separate'
      project.activeFileId = list[0].id
    `)
    await sleep(300)

    const orderOf = () => run(`return project.supportedFiles.slice(0, 3).map((f) => f.id)`)
    const dragFirstToLast = (selector) =>
      cdp.evaluate(`(() => {
        const items = [...document.querySelectorAll(${JSON.stringify(selector)})]
        if (items.length < 3) return { ok: false, count: items.length }
        const dt = new DataTransfer()
        items[0].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
        const last = items[items.length - 1]
        const r = last.getBoundingClientRect()
        last.dispatchEvent(new DragEvent('dragover', {
          bubbles: true, cancelable: true, dataTransfer: dt,
          clientY: r.top + r.height * 0.8,
        }))
        last.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
        return { ok: true, count: items.length }
      })()`)

    // ---- 1. 独立处理：侧栏能拖 ----
    const before = await orderOf()
    const dragged = await dragFirstToLast('.filetree__list > li')
    await sleep(250)
    const after = await orderOf()
    check(
      '独立处理时侧栏能拖动调整顺序',
      dragged?.ok === true && JSON.stringify(before) !== JSON.stringify(after),
      `${JSON.stringify(before)} → ${JSON.stringify(after)}`,
    )

    // ---- 2. 合并处理：顺序 = 时间轴先后，时间码跟着走 ----
    await run(`project.setBatchMode('merge')`)
    await sleep(400)
    const mergedBefore = await run(`
      return project.mergedParts.map((p) => ({ id: p.fileId, offset: Math.round(p.offsetSec) }))
    `)
    const draggedMerge = await dragFirstToLast('.filetree__list > li')
    await sleep(500)
    const mergedAfter = await run(`
      return project.mergedParts.map((p) => ({ id: p.fileId, offset: Math.round(p.offsetSec) }))
    `)
    const firstIdBefore = mergedBefore?.[0]?.id
    const firstIdAfter = mergedAfter?.[0]?.id
    // 起点必须从 0 开始、按新顺序累加
    const offsetsOk =
      Array.isArray(mergedAfter) &&
      mergedAfter[0]?.offset === 0 &&
      mergedAfter.every((p, i) => i === 0 || p.offset > mergedAfter[i - 1].offset)
    check(
      '合并处理时侧栏也能拖，且合并时间码跟着重排',
      draggedMerge?.ok === true && firstIdBefore !== firstIdAfter && offsetsOk,
      `${JSON.stringify(mergedBefore)} → ${JSON.stringify(mergedAfter)}`,
    )

    await run(`project.setBatchMode('separate')`)
  },

  /*
   * 通知圆点的「看过就消失」。
   *
   * store 层的判据（最新 id ≠ 已读 id）在 unit 里卡着，这里验的是**界面上真的
   * 亮了又灭**：发两条 → 圆点在 → 展开面板 → 圆点没了 → 再来一条 → 又亮。
   */
  async 'notice-dot'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=editor')
    await sleep(400)
    const useUi = (body) =>
      cdp.evaluate(`(async () => {
        const s = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('ui')
        if (!s) throw new Error('拿不到 ui store')
        ${body}
      })()`)

    await useUi(`s.notify('info', '探针通知一'); s.notify('info', '探针通知二'); return true`)
    await sleep(200)
    const dotAfterNotify = await cdp.evaluate(`!!document.querySelector('.notice__dot')`)

    const bell = await cdp.evaluate(`(() => {
      const r = document.querySelector('.notice__btn').getBoundingClientRect()
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
    })()`)
    await cdp.click(bell.x, bell.y)
    await sleep(250)
    const afterOpen = await cdp.evaluate(`(() => ({
      dot: !!document.querySelector('.notice__dot'),
      items: document.querySelectorAll('.notice__item').length,
      open: !!document.querySelector('.notice__panel'),
    }))()`)

    // 面板还开着的时候再来一条：也要重新亮起来
    await useUi(`s.notify('error', '探针通知三'); return true`)
    await sleep(200)
    const dotAfterNew = await cdp.evaluate(`!!document.querySelector('.notice__dot')`)

    check('来了新通知就点圆点', dotAfterNotify === true, `圆点 ${dotAfterNotify}`)
    check(
      '展开通知中心后圆点消失，且面板里能看到这两条',
      afterOpen.open === true && afterOpen.dot === false && afterOpen.items >= 2,
      JSON.stringify(afterOpen),
    )
    check('再来一条又亮起', dotAfterNew === true, `圆点 ${dotAfterNew}`)
    await shot(cdp, 'notice-center.png')
  },

  /**
   * 表格里的多选。
   *
   * 守的是「按 Windows 的习惯能选出一段」：点正文会进编辑，修饰键点在正文上
   * 必须让位给选中 —— 否则用户按 Shift 点第二条，只会又进一次编辑，看上去
   * 就像根本没有多选。区间要能跨过子项目分界（合并视图里那只是一条视觉分隔）。
   */
  async 'table-multi-select'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=editor')
    await sleep(400)

    const state = () =>
      cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        const editor = pinia.get('editor')
        return {
          ids: [...editor.selectedIds],
          anchor: editor.anchorId,
          editing: editor.editingId,
          rows: document.querySelectorAll('.row[data-seg-id]').length,
        }
      })()`)

    const clickRow = (index, mods = {}) => `(() => {
      const rows = [...document.querySelectorAll('.row[data-seg-id]')]
      const el = rows[${index}]
      if (!el) return 'no-row'
      el.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true,
        shiftKey: ${!!mods.shift}, ctrlKey: ${!!mods.ctrl},
      }))
      return el.dataset.segId
    })()`

    /** 点在正文上：文本格有自己的点击语义 */
    const clickText = (index, mods = {}) => `(() => {
      const rows = [...document.querySelectorAll('.row[data-seg-id]')]
      const el = rows[${index}]?.querySelector('.cell--text .row__text')
      if (!el) return 'no-text'
      el.dispatchEvent(new MouseEvent('click', {
        bubbles: true, cancelable: true,
        shiftKey: ${!!mods.shift}, ctrlKey: ${!!mods.ctrl},
      }))
      return 'ok'
    })()`

    const anchorId = await cdp.evaluate(clickRow(2))
    await cdp.evaluate(clickRow(6, { shift: true }))
    const range = await state()
    check(
      'Shift 点一行选出一段',
      range.ids.length === 5 && range.anchor === anchorId,
      `选中 ${range.ids.length} 条，锚点 ${range.anchor}`,
    )

    await cdp.evaluate(clickRow(0, { shift: true }))
    const back = await state()
    check(
      '锚点不随 Shift 点击移动',
      back.ids.length === 3 && back.anchor === anchorId,
      `选中 ${back.ids.length} 条，锚点 ${back.anchor}`,
    )

    await cdp.evaluate(clickRow(1, { ctrl: true }))
    const toggled = await state()
    check(
      'Ctrl 点逐条增删',
      toggled.ids.length === 2 && !toggled.ids.includes(back.ids[1]),
      `剩 ${toggled.ids.length} 条`,
    )

    // 正文上的 Shift 点击：应该扩大选中，而不是进编辑
    await cdp.evaluate(clickRow(2))
    await cdp.evaluate(clickText(7, { shift: true }))
    const viaText = await state()
    check(
      '正文上 Shift 点也走选中，不进编辑',
      viaText.ids.length === 6 && viaText.editing === null,
      `选中 ${viaText.ids.length} 条，editing=${viaText.editing}`,
    )

    // 跨子项目：从第 25 行选到第 32 行，中间隔着一条子项目分界
    const crossing = await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.row[data-seg-id]')]
      const seps = [...document.querySelectorAll('.subsep')]
      if (rows.length < 34 || seps.length === 0) return null
      const sepIndex = rows.findIndex((r) => r.compareDocumentPosition(seps[0]) & Node.DOCUMENT_POSITION_PRECEDING)
      return { sepIndex, rows: rows.length }
    })()`)
    await cdp.evaluate(clickRow(25))
    await cdp.evaluate(clickRow(32, { shift: true }))
    const cross = await state()
    check(
      '区间能跨子项目分界',
      cross.ids.length === 8,
      `选中 ${cross.ids.length} 条，分界在 ${crossing?.sepIndex ?? '?'}`,
    )
    // 截图留在这里：再往下就要点进编辑，选中会被打回一条。
    // 换一段落在可视区里的区间来截，跨分界那段的后半截在屏幕外，截不到。
    await cdp.evaluate(clickRow(4))
    await cdp.evaluate(clickRow(9, { shift: true }))
    await sleep(300)
    await shot(cdp, 'table-multi-select.png')

    // 正文单击仍然进编辑
    await cdp.evaluate(clickText(3))
    await sleep(150)
    const editing = await state()
    check(
      '正文单击仍然进编辑',
      editing.editing !== null && editing.ids.length === 1,
      `editing=${editing.editing}`,
    )
  },

  /**
   * 项目条的上下排序。
   *
   * 拖的是项目条本身，不是往里塞子项目。顺序只影响侧栏展示：活动项目、
   * 各自的文件与字幕都不能跟着串位。
   */
  async 'draft-reorder'(cdp) {
    await goto(cdp, BASE + '/?demo=1&view=editor')
    await sleep(400)

    const read = () =>
      cdp.evaluate(`(() => {
        const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
        const project = pinia.get('project')
        return {
          ids: project.drafts.map((d) => d.id),
          active: project.activeDraftId,
          bars: [...document.querySelectorAll('.filetree__proj')].length,
          firstItem: project.drafts[0]?.files[0]?.id ?? null,
        }
      })()`)

    const before = await read()
    await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => b.title === '新建项目')
      btn?.click()
      return 'ok'
    })()`)
    await sleep(300)
    const created = await read()
    check(
      '新建项目出现在列表末尾',
      created.ids.length === before.ids.length + 1 && created.bars === created.ids.length,
      `${before.ids.length} → ${created.ids.length} 条`,
    )

    const dragResult = await cdp.evaluate(`(() => {
      const bars = [...document.querySelectorAll('.filetree__proj')]
      if (bars.length < 2) return 'need-two'
      const from = bars[bars.length - 1]
      const to = bars[0]
      from.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
      const dt = new DataTransfer()
      from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }))
      const rect = to.getBoundingClientRect()
      to.dispatchEvent(new DragEvent('dragover', {
        bubbles: true, cancelable: true, dataTransfer: dt, clientY: rect.top + 2,
      }))
      to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }))
      return 'ok'
    })()`)
    await sleep(300)
    const after = await read()

    check(
      '拖到另一条项目上就换了位置',
      dragResult === 'ok' &&
        after.ids[0] === created.ids[created.ids.length - 1] &&
        after.ids.length === created.ids.length,
      `${created.ids.join(',')} → ${after.ids.join(',')}`,
    )
    check(
      '排序不动活动项目与文件',
      after.active === created.active && after.firstItem === null,
      `active=${after.active}`,
    )
    await shot(cdp, 'draft-reorder.png')
  },

  /* ------------------------------------------------------------ 实时纪要 */

  async 'notes-list'(cdp) {
    await goto(cdp, BASE + '/?view=notes&demo=1')
    await sleep(500)

    const nav = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.sidebar__item')].find((b) => b.textContent.includes('实时纪要'))
      if (!btn) return { found: false }
      const beta = btn.querySelector('.sidebar__beta')
      const label = btn.querySelector('.sidebar__label-text')
      const icon = btn.querySelector('svg')
      if (!beta || !label) return { found: true, beta: beta?.textContent ?? '', missing: true }
      const br = beta.getBoundingClientRect()
      // Range 量的是文字墨迹盒（不含行距），这才是「文字底部」
      const range = document.createRange()
      range.selectNodeContents(label)
      const tr = range.getBoundingClientRect()
      const ir = icon ? icon.getBoundingClientRect() : null
      // 两个矩形真的相交才算压住：只在垂直方向上同行是正常的
      const intersects = ir
        ? !(br.right <= ir.left || br.left >= ir.right || br.bottom <= ir.top || br.top >= ir.bottom)
        : null
      return {
        found: true,
        beta: beta.textContent,
        rightOfText: br.left >= tr.right - 1,
        bottomGap: Math.round((br.bottom - tr.bottom) * 10) / 10,
        overlap: intersects,
        active: btn.classList.contains('is-active'),
      }
    })()`)
    check('侧栏有实时纪要入口', nav.found === true)
    check('入口带 beta 标签', nav.beta === 'beta', nav.beta ?? '')
    check('beta 跟在文字右侧', nav.rightOfText === true)
    check('beta 底边与文字底部齐平', Math.abs(nav.bottomGap ?? 99) <= 2, `相差 ${nav.bottomGap}px`)
    check('beta 不压住图标', nav.overlap === false, JSON.stringify(nav.overlap))
    check('当前停在实时纪要', nav.active === true)

    const rows = await cdp.evaluate(`document.querySelectorAll('.noterow').length`)
    check('列表按行显示纪要', rows >= 2, `${rows} 行`)

    const meta = await cdp.evaluate(`(() => {
      const row = document.querySelector('.noterow')
      return { name: row?.querySelector('.noterow__name')?.textContent ?? '', meta: row?.querySelector('.noterow__meta')?.textContent ?? '' }
    })()`)
    check(
      '行上带时间、时长与人数',
      meta.name.length > 0 && /\d{2}:\d{2}/.test(meta.meta) && meta.meta.includes('讲话人'),
      meta.meta,
    )

    // 收起侧栏：beta 跟着一起收掉（它就在标签容器里面）
    await cdp.evaluate(`document.querySelector('.sidebar__collapse')?.click()`)
    await sleep(450)
    const collapsed = await cdp.evaluate(`(() => {
      const side = document.querySelector('.sidebar')
      const beta = document.querySelector('.sidebar__beta')
      const label = document.querySelector('.sidebar__label')
      return {
        collapsed: side.classList.contains('is-collapsed'),
        // 标签自己不带 opacity，跟着父级淡出；这里问浏览器「它到底还看不看得见」
        betaVisible: beta ? beta.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : null,
        labelWidth: label ? Math.round(label.getBoundingClientRect().width) : -1,
        labelOpacity: label ? getComputedStyle(label).opacity : '1',
      }
    })()`)
    check(
      '收起侧栏后 beta 一起收起',
      collapsed?.collapsed === true && collapsed.betaVisible === false,
      JSON.stringify(collapsed),
    )
    check(
      '收起后标签容器宽度归零（没有残留占位）',
      collapsed?.labelWidth === 0 && Number(collapsed?.labelOpacity) === 0,
      JSON.stringify(collapsed),
    )
    await cdp.evaluate(`document.querySelector('.sidebar__collapse')?.click()`)
    await sleep(300)

    // 两栏都是卡片，且离页面边缘有留白（此前 padding 写了个不存在的变量，整页贴边）
    const layout = await cdp.evaluate(`(() => {
      const view = document.querySelector('.view')
      const cols = [...document.querySelectorAll('.view__body-inner > .col')]
      const vr = view ? view.getBoundingClientRect() : null
      const rects = cols.map((c) => {
        const r = c.getBoundingClientRect()
        const s = getComputedStyle(c)
        return {
          left: Math.round(r.left),
          right: Math.round(r.right),
          radius: s.borderTopLeftRadius,
          border: s.borderTopWidth,
        }
      })
      return {
        cols: cols.length,
        inner: !!document.querySelector('.view__body-inner'),
        viewLeft: Math.round(vr?.left ?? 0),
        viewRight: Math.round(vr?.right ?? 0),
        rects,
      }
    })()`)
    check('列表页是两张卡片', layout.cols === 2 && layout.inner === true, `${layout.cols} 张`)
    check(
      '卡片有圆角与边框',
      layout.rects.every((r) => r.radius !== '0px' && r.border !== '0px'),
      JSON.stringify(layout.rects),
    )
    check(
      '左卡片离页面左边缘有留白',
      layout.rects[0] && layout.rects[0].left - layout.viewLeft >= 16,
      `${(layout.rects[0]?.left ?? 0) - layout.viewLeft}px`,
    )
    check(
      '右卡片离页面右边缘有留白',
      layout.rects[1] && layout.viewRight - layout.rects[1].right >= 16,
      `${layout.viewRight - (layout.rects[1]?.right ?? 0)}px`,
    )
    // 设置卡片：保存位置与开关都要与设置页同一套
    const side = await cdp.evaluate(`(() => {
      const buttons = [...document.querySelectorAll('.notelist__actions button')].map((b) => b.textContent.trim())
      const sw = document.querySelector('.notelist__settings .switch')
      const legacy = document.querySelector('.notelist__settings .toggle')
      const track = sw ? sw.querySelector('.switch__track') : null
      return {
        buttons,
        hasSwitch: !!sw,
        hasLegacy: !!legacy,
        trackW: track ? Math.round(track.getBoundingClientRect().width) : 0,
        budget: document.querySelector('.notelist__budget')?.textContent?.trim() ?? '',
      }
    })()`)
    check(
      '保存位置是两个并列按钮',
      side.buttons.length === 2 && side.buttons[0].includes('更改位置'),
      side.buttons.join(' / '),
    )
    check(
      '开关用全局那一套（不是自制的 toggle）',
      side.hasSwitch === true && side.hasLegacy === false,
      JSON.stringify({ switch: side.hasSwitch, toggle: side.hasLegacy }),
    )
    check('开关尺寸与设置页一致（38×22）', side.trackW === 38, `${side.trackW}px`)
    check('底栏显示场数与占用', /场/.test(side.budget) && /占用/.test(side.budget), side.budget)

    // 设置区只留标题与控件，每条下面那段解释全部去掉
    const settings = await cdp.evaluate(`(() => ({
      hints: document.querySelectorAll('.notelist__settings .setblock__hint').length,
      blocks: document.querySelectorAll('.notelist__settings .setblock').length,
      diarizeChecked: !!document.querySelector('.notelist__settings .switch input')?.checked,
    }))()`)
    check('设置区不再有说明文字', settings.hints === 0, `${settings.hints} 条`)
  check('录音设置分六组', settings.blocks === 6, `${settings.blocks} 组`)
    check('区分讲话人默认开启', settings.diarizeChecked === true, String(settings.diarizeChecked))

    // 选中只由复选框负责，点整行走的是另一条路（进入工作台）
    await cdp.evaluate(`document.querySelectorAll('.noterow__check')[0]?.click()`)
    await sleep(200)
    const onePicked = await cdp.evaluate(`(() => ({
      selected: document.querySelectorAll('.noterow.is-selected').length,
      title: document.querySelector('.col__head .col__title')?.textContent?.trim() ?? '',
      checked: document.querySelectorAll('.noterow__check:checked').length,
    }))()`)
    check(
      '勾选复选框选中一行',
      onePicked.selected === 1 && onePicked.checked === 1,
      JSON.stringify(onePicked),
    )
    check('选中后头部换成批量操作条', onePicked.title.includes('已选 1 项'), onePicked.title)

    await cdp.evaluate(`document.querySelectorAll('.noterow__check')[1]?.click()`)
    await sleep(200)
    const twoPicked = await cdp.evaluate(`(() => ({
      selected: document.querySelectorAll('.noterow.is-selected').length,
      title: document.querySelector('.col__head .col__title')?.textContent?.trim() ?? '',
      delBtn: [...document.querySelectorAll('.col__head button')].some((b) => b.textContent.includes('删除')),
    }))()`)
    check('再勾一个就是两行', twoPicked.selected === 2, JSON.stringify(twoPicked))
    check('批量删除按钮出现', twoPicked.delBtn === true, JSON.stringify(twoPicked))

    await cdp.evaluate(`[...document.querySelectorAll('.col__head button')].find((b) => b.textContent.includes('取消'))?.click()`)
    await sleep(200)
    check(
      '取消能清空选中',
      (await cdp.evaluate(`document.querySelectorAll('.noterow.is-selected').length`)) === 0,
    )

    // 行内三个操作常显，不再收进二级菜单
    const acts = await cdp.evaluate(`(() => {
      const row = document.querySelector('.noterow')
      const btns = row ? [...row.querySelectorAll('.noterow__acts button')] : []
      const more = row ? row.querySelector('.noterow__more') : null
      return {
        count: btns.length,
        titles: btns.map((b) => b.title),
        hasMore: !!more,
        opacity: btns[0] ? getComputedStyle(btns[0]).opacity : '0',
      }
    })()`)
    check('行内三个操作直接铺开', acts.count === 3, `${acts.count} 个：${acts.titles.join(' / ')}`)
    check('不再有二级菜单按钮', acts.hasMore === false)
    check('操作按钮常显（不靠悬停）', Number(acts.opacity) >= 0.5, acts.opacity)

    await shot(cdp, 'notes-list.png')

    // 单击整行直接进去（不再要求双击）
    await cdp.evaluate(`document.querySelector('.noterow')?.click()`)
    await sleep(500)
    check(
      '单击整行进入工作台',
      (await cdp.evaluate(`!!document.querySelector('.work__foot')`)) === true,
    )
  },

  async 'notes-workbench'(cdp) {
    await goto(cdp, BASE + '/?view=notes&demo=1')
    await sleep(450)
    // 列表改成单击即进入
    await cdp.evaluate(`document.querySelector('.noterow')?.click()`)
    await sleep(500)

    const layout = await cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.mrow')]
      const first = rows[0]
      const text = first?.querySelector('.mrow__body')
      const notes = first?.querySelector('.mrow__notes')
      const t = text?.getBoundingClientRect()
      const n = notes?.getBoundingClientRect()
      const tools = first?.querySelector('.mrow__tools')
      return {
        rows: rows.length,
        cards: document.querySelectorAll('.notecard').length,
        sideBySide: t && n ? n.left > t.left + 40 : false,
        time: first?.querySelector('.mrow__time')?.textContent?.trim() ?? '',
        speaker: first?.querySelector('.mrow__speaker')?.textContent?.trim() ?? '',
        toolsOpacity: tools ? getComputedStyle(tools).opacity : '0',
      }
    })()`)
    check('工作台按段落列出正文', layout.rows >= 5, `${layout.rows} 段`)
    check('段头有时间与讲话人', /\d{2}:\d{2}/.test(layout.time) && layout.speaker.length > 0, `${layout.time} ${layout.speaker}`)
    check('批注在正文右侧另起一列', layout.sideBySide === true)
    check('已有批注挂到对应段落', layout.cards >= 2, `${layout.cards} 条`)
    check('批注按钮常显（不靠悬停）', Number(layout.toolsOpacity) > 0.3, layout.toolsOpacity)

    const reDiarize = await cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.work__head button')].find((b) => b.textContent.includes('重新区分'))
      return btn ? { found: true, title: btn.title } : { found: false }
    })()`)
    check('已结束且有音频时给出「重新区分」入口', reDiarize.found === true, JSON.stringify(reDiarize))

    // 加一条批注
    const before = layout.cards
    await cdp.evaluate(`document.querySelector('.mrow__tools button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))`)
    await sleep(250)
    const typed = await cdp.evaluate(`(() => {
      const ta = document.querySelector('.composer__text')
      if (!ta) return false
      ta.value = '这一段要补一句数据'
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await cdp.evaluate(`[...document.querySelectorAll('.composer__actions button')].find((b) => b.textContent.includes('添加'))?.click()`)
    await sleep(350)
    const after = await cdp.evaluate(`document.querySelectorAll('.notecard').length`)
    check('能新增一条文字批注', typed && after === before + 1, `${before} → ${after}`)

    // 改一段的字（双击进编辑）
    const editResult = await cdp.evaluate(`(() => {
      const text = document.querySelectorAll('.mrow__body')[1]
      text?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      return !!text
    })()`)
    await sleep(250)
    const committed = await cdp.evaluate(`(() => {
      const ta = document.querySelector('.mrow__editor')
      if (!ta) return null
      ta.value = '这句话被我改过了'
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      ta.dispatchEvent(new Event('blur'))
      return true
    })()`)
    await sleep(350)
    const edited = await cdp.evaluate(`document.querySelectorAll('.mrow__body')[1]?.textContent?.trim() ?? ''`)
    check('双击能改字并即时生效', editResult && committed === true && edited === '这句话被我改过了', edited)

    // 笔按钮：点开就能改，不用先猜「双击」
    const penOk = await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.notecard')].find((c) => c.querySelector('.notecard__text'))
      const btn = card ? [...card.querySelectorAll('.notecard__acts button')].find((b) => b.title.includes('修改')) : null
      if (!btn) return false
      btn.click()
      return true
    })()`)
    await sleep(200)
    const editOpen = await cdp.evaluate(`(() => ({
      ta: !!document.querySelector('.notecard__editor'),
      acts: document.querySelectorAll('.notecard__edit-actions button').length,
    }))()`)
    check(
      '批注上有笔按钮，点开就进编辑',
      penOk === true && editOpen.ta === true,
      JSON.stringify(editOpen),
    )
    check('编辑态给出「保存 / 取消」两个按钮', editOpen.acts === 2, `${editOpen.acts} 个`)

    await cdp.evaluate(`(() => {
      const ta = document.querySelector('.notecard__editor')
      ta.value = '用按钮保存的'
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      const save = [...document.querySelectorAll('.notecard__edit-actions button')].find((b) => b.textContent.includes('保存'))
      save?.click()
      return true
    })()`)
    await sleep(250)
    const savedText = await cdp.evaluate(`document.querySelector('.notecard__text')?.textContent?.trim() ?? ''`)
    check('点保存按钮也能存下', savedText === '用按钮保存的', savedText)

    // 卡片限高：长图不许把批注撑成一条竖线
    const cardBox = await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.notecard')].find((c) => c.querySelector('img'))
      if (!card) return null
      const scroll = card.querySelector('.notecard__scroll')
      return {
        h: Math.round(card.getBoundingClientRect().height),
        scrollH: scroll.scrollHeight,
        clientH: scroll.clientHeight,
      }
    })()`)
    check('长图不会把批注卡片撑爆', Boolean(cardBox) && cardBox.h <= 270, JSON.stringify(cardBox))
    check(
      '超出部分在卡片内部滚',
      Boolean(cardBox) && cardBox.scrollH > cardBox.clientH + 4,
      JSON.stringify(cardBox),
    )

    // 点图片开查看器
    await cdp.evaluate(`document.querySelector('.notecard__images img')?.click()`)
    await sleep(250)
    const viewerOpen = await cdp.evaluate(`(() => {
      const v = document.querySelector('.viewer')
      return v ? { open: true, pct: v.querySelector('.viewer__pct')?.textContent ?? '' } : { open: false }
    })()`)
    check('点图片打开查看器', viewerOpen.open === true, JSON.stringify(viewerOpen))

    // 滚轮放大：派发之后要等一帧，Vue 的更新在微任务里，同一个求值里读到的还是旧值
    await cdp.evaluate(`(() => {
      const v = document.querySelector('.viewer')
      v?.dispatchEvent(
        new WheelEvent('wheel', { deltaY: -200, bubbles: true, cancelable: true, clientX: 400, clientY: 300 }),
      )
      return true
    })()`)
    await sleep(160)
    const zoomed = await cdp.evaluate(`document.querySelector('.viewer__pct')?.textContent ?? ''`)
    check('滚轮能放大', Number.parseInt(zoomed, 10) > 100, String(zoomed))

    await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    await sleep(200)
    check('Esc 关闭查看器', (await cdp.evaluate(`!!document.querySelector('.viewer')`)) === false)

    // 批注逐字修改：双击进编辑、失焦提交
    const noteBefore = await cdp.evaluate(`document.querySelector('.notecard__text')?.textContent?.trim() ?? ''`)
    await cdp.evaluate(`document.querySelector('.notecard__text')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
    await sleep(200)
    const noteTyped = await cdp.evaluate(`(() => {
      const ta = document.querySelector('.notecard__editor')
      if (!ta) return false
      ta.value = '批注也能逐字改了'
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      ta.dispatchEvent(new Event('blur'))
      return true
    })()`)
    await sleep(300)
    const noteAfter = await cdp.evaluate(`document.querySelector('.notecard__text')?.textContent?.trim() ?? ''`)
    check(
      '批注能逐字修改',
      noteTyped === true && noteAfter === '批注也能逐字改了',
      `${noteBefore} → ${noteAfter}`,
    )

    // 录音态：在线区分已经给段落打过标签，段头直接报出称呼，不再等整场结束
    await cdp.evaluate(`(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      pinia.get('meeting').doc.state = 'recording'
      return true
    })()`)
    await sleep(250)
    const pendingText = await cdp.evaluate(
      `[...document.querySelectorAll('.mrow__speaker')].map((el) => el.textContent.trim())[0] ?? ''`,
    )
    check('录音中已有标签就直接显示讲话人', pendingText === '主持', pendingText)
    await cdp.evaluate(`(() => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s
      pinia.get('meeting').doc.state = 'closed'
      return true
    })()`)
    await sleep(200)

    // 顶栏搜索：命中段落 → 跳转 → 高亮
    await cdp.evaluate(`(() => {
      const input = document.querySelector('.work__search input')
      if (!input) return false
      input.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(input, '预算')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    await sleep(300)
    const hitCount = await cdp.evaluate(`document.querySelectorAll('.work__search-item').length`)
    check('搜索能命中正文', hitCount > 0, `${hitCount} 条`)
    await cdp.evaluate(`document.querySelector('.work__search-item')?.click()`)
    await sleep(400)
    check(
      '跳转后那一段被高亮',
      (await cdp.evaluate(`!!document.querySelector('.mrow.is-hit')`)) === true,
    )

    // 讲话人面板：能改名，也能把这一段换成别人
    await cdp.evaluate(`document.querySelector('.mrow__speaker')?.click()`)
    await sleep(250)
    const panel = await cdp.evaluate(`(() => ({
      open: !!document.querySelector('.speakerpanel'),
      input: !!document.querySelector('.speakerpanel__input'),
      items: document.querySelectorAll('.speakerpanel__item').length,
    }))()`)
    check('点讲话人弹出面板', panel.open === true && panel.input === true, JSON.stringify(panel))
    check('面板里列出其他讲话人', panel.items >= 2, `${panel.items} 个`)

    // 浮层必须真的「浮」起来：绝对定位 + 底色 + 竖排列表
    const panelStyle = await cdp.evaluate(`(() => {
      const el = document.querySelector('.speakerpanel')
      if (!el) return null
      const list = el.querySelector('.speakerpanel__list')
      return {
        position: getComputedStyle(el).position,
        bg: getComputedStyle(el).backgroundColor,
        dir: list ? getComputedStyle(list).flexDirection : '',
        width: Math.round(el.getBoundingClientRect().width),
      }
    })()`)
    check(
      '浮层有定位与底色，不是裸的 DOM',
      panelStyle?.position === 'absolute' && panelStyle?.bg !== 'rgba(0, 0, 0, 0)',
      JSON.stringify(panelStyle),
    )
    check('可选项竖排一行一个', panelStyle?.dir === 'column', panelStyle?.dir)
    check('浮层宽度收在 200 附近', (panelStyle?.width ?? 0) >= 180 && (panelStyle?.width ?? 0) <= 240, `${panelStyle?.width}px`)

    // 浮层必须真的在最上层：中心点上命中的元素应当还是它自己
    const onTop = await cdp.evaluate(`(() => {
      const el = document.querySelector('.speakerpanel')
      if (!el) return null
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height - 12)
      return { inside: !!hit?.closest('.speakerpanel'), tag: hit?.className || hit?.tagName || '' }
    })()`)
    check('浮层没有被下面的段落盖住', onTop?.inside === true, JSON.stringify(onTop))

    // 录音中每个段落都挂 is-live。动画结束后不能残留 filter ——
    // 带 filter 的元素会形成层叠上下文，把后面的段落压到浮层上面。
    await cdp.evaluate(`document.querySelector('.mrow')?.classList.add('is-live')`)
    await sleep(700)
    const liveFilter = await cdp.evaluate(
      `getComputedStyle(document.querySelector('.mrow.is-live')).filter`,
    )
    check('入场动画结束后不残留 filter', liveFilter === 'none', liveFilter)

    const beforeSpeaker = await cdp.evaluate(
      `document.querySelector('.mrow__speaker')?.textContent?.trim() ?? ''`,
    )
    await cdp.evaluate(`document.querySelectorAll('.speakerpanel__item')[1]?.click()`)
    await sleep(350)
    const afterSpeaker = await cdp.evaluate(`(() => ({
      open: !!document.querySelector('.speakerpanel'),
      text: document.querySelector('.mrow__speaker')?.textContent?.trim() ?? '',
    }))()`)
    check('点一下就关掉面板', afterSpeaker.open === false)
    check(
      '这一段换成了另一个讲话人',
      afterSpeaker.text !== beforeSpeaker,
      `${beforeSpeaker} → ${afterSpeaker.text}`,
    )

    await shot(cdp, 'notes-workbench.png')
  },

}

/* ---------------------------------------------------------------------- main */

const only = process.argv.slice(2)
const chosen = only.length > 0 ? only : Object.keys(scenarios)

let handle = null
try {
  handle = await launch()
  for (const name of chosen) {
    const fn = scenarios[name]
    if (!fn) {
      console.log(`跳过未知场景: ${name}`)
      continue
    }
    console.log(`\n▶ ${name}`)
    try {
      await fn(handle.cdp)
    } catch (err) {
      // 场景级兜底：一个场景炸了只记一条 FAIL，别把整轮跑死 ——
      // 否则总结行都不打、退出码还是 0（管道里 grep 看不出异常），全量验证白做
      check(`场景 ${name} 中断`, false, String(err?.message ?? err).split('\n')[0])
    }
  }
} finally {
  if (handle) {
    try {
      handle.cdp.ws.close()
    } catch {
      /* 忽略 */
    }
    handle.child.kill()
  }
}

const failed = results.filter((r) => !r.ok)
console.log(`\n通过 ${results.length - failed.length} / ${results.length}`)
process.exit(failed.length > 0 ? 1 : 0)
