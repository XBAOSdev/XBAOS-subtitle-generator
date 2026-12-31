# 小包听幕

把音频（含视频里的音轨）转成字幕的 Windows 桌面软件。两套识别引擎并列：
**whisper.cpp（GGML）** 与 **sherpa-onnx（ONNX Runtime）**，可换用 Whisper 系列
（含基于 Whisper 微调的中文模型 Belle）与 SenseVoice 等模型。另有实时纪要（beta）：
边开会边记录，会后出一份带讲话人、带批注、可导出 Word 的纪要。
**解码、识别、编辑、导出均在本机完成，音频与字幕不上传。**

官网 <https://subtitle.xbaos.com.cn>　主站 <https://www.xbaos.com.cn>

---

## 特性

- **两套识别引擎**：whisper.cpp 与 sherpa-onnx 各自独立进程，按模型架构自动选用；
  Whisper 侧支持 CPU 与 Vulkan GPU 两个后端。识别设置按架构分列，两种引擎各自有
  对应的选项，不会互相套用；导入未适配的模型时可手动指定架构
- **剪辑式时间轴**：在波形轨道上拖动字幕块，边界可拉伸，最多同时重叠 5 条泳道
- **键盘操作**：空格控制播放与暂停，方向键微调游标（每次 0.1 秒，长按连续移动），
  输入内容时让位于输入框本身
- **多选与项目排序**：`Shift` 连选一段、`Ctrl` 逐个增减，跨子项目也成立；右侧四个
  批处理工具按选中范围生效，执行后把改动的条目选中。侧栏项目可拖动换位
- **录制音频**：麦克风与系统声音可单独录制或混音，录完直接进识别队列
- **实时纪要**（beta）：边开会边录，按静音切段落盘并逐段识别；录音中可切换音源；
  终止后统一做讲话人分离与重新分段，支持批注（文字与图片）与 Word 报告导出。
  识别语言单独指定（默认中文），没有语音的片段会被丢掉，不会留下「(音乐)」这类假条目
- **批量与合并**：多文件批量识别，也可将多个音频合并为一条连续时间轴
- **项目文件与自动草稿**：工程保存为单一 `.xbsgp` 文件，双击打开。未保存的改动每 15 秒
  保存为一份草稿，用于崩溃或断电后恢复
- **导出可带项目音频**：可选按当前项目的顺序把各段音频拼成一条 WAV，与字幕落在同一个目录，
  省掉在剪辑软件里再拼一遍
- **多语言字幕**：译文内嵌第二行，三态视图切换；可导出纯原文、双语、纯译文或按语言分别导出
- **AI 校对与 AI 翻译**（可选）：软件不代发请求，只将提示词写入剪贴板，由用户粘贴至自选的在线 AI
- **免费可商用**：不含需单独授权或付费的组件，不含专有编解码器
- **模型单独获取**：模型不随安装包分发，首次使用前下载一个，或放入已有模型
- **热词本地纠正**：识别后按全量热词做同音纠正，等长且带声调同音才改，不依赖模型提示词能力
- **讲话人分离**（可选，默认关闭）：识别后按音色标注发言人，可改称呼、合并两位；
  导出时按格式带标签（ASS 用 Name 列、VTT 用语音标签）。两个声纹模型随包分发，不联网下载

## 下载

Windows 安装包见官网：<https://subtitle.xbaos.com.cn>

版本变更记录见[更新日志](https://subtitle.xbaos.com.cn/changelog.html)。

安装包**不含**识别模型。首次启动会进入模型管理页：下载一个（最小的约 140 MB），
或放入已有模型。两种形态，软件按目录内容判定引擎：

| 形态 | 放置方式 | 判定依据 |
|---|---|---|
| 单文件（GGML） | `models/ggml-*.bin` | 文件本身 |
| 目录（ONNX） | `models/<任意名字>/` | 目录内同时有 `model.int8.onnx`（或 `model.onnx`）与 `tokens.txt`，且后者含 SenseVoice 词表标记 |

文件名不限。

模型从公开平台下载，按 **ModelScope → hf-mirror → huggingface.co** 顺序尝试，
前一源不可用才换下一个；每个文件带 SHA-256 校验，不符即拒收。模型不属于本软件的一部分：
权利与许可归各自权利人（模型管理页逐条标注），本软件只负责下载、校验与调用。

## 系统要求

| 项目 | 要求 |
|---|---|
| 系统 | Windows 10 1809 及以上 / Windows 11（64 位） |
| 显卡 | 无要求。支持 Vulkan 的显卡会自动走 GPU，否则用 CPU |
| 磁盘 | 安装后约 450 MB。识别模型需另行获取（约 140 MB ~ 1.6 GB，取决于所选档位） |
| 权限 | 不需要管理员权限，安装到用户目录即可 |

毛玻璃标题栏需要 Windows 11 22H2 及以上，其余环境自动退回纯色。

## 隐私

音频解码、语音识别、字幕编辑、纪要记录与导出均在本机完成。**音频、录音与
工程内容不上传**，软件不含统计与埋点组件。

联网仅三处：

1. **检查更新**：启动时读取一份几 KB 的版本清单（由 `subtitle.xbaos.com.cn` 托管），
   **默认开启**，可在设置页关闭
2. **下载模型**：仅在用户主动点击下载时访问模型仓库
3. **API 模式**（默认关闭）：在设置里填好自己的 API Key，并为校对、翻译或实时纪要纠错开启后，
   点「开始校对 / 开始翻译」或录音时，会把该次的提示词、字幕或会议文本发送到你配置的服务地址，
   费用按服务商价目表由你的账户承担。Key 用系统凭据加密存在本机，不写进设置文件与日志。
   不开启时不会发起这类请求

关闭自动检查且模型就位后，可完全离线使用。

**手动模式的 AI 校对与 AI 翻译**不访问网络接口，只把提示词写入剪贴板。内容自粘贴起离开本机，
交由第三方在线 AI 服务处理，适用该服务的协议与隐私政策。

纪要项目保存的音频、工程与批注图片都在你选择的保存目录里（默认
`%USERPROFILE%\Documents\小包听幕\纪要`），只在读入批注图片时访问系统剪贴板一次。

## 项目与草稿

工程存成单个 `.xbsgp` 文件（明文 JSON），放哪里由你决定，双击即可打开。一次导入算一个
项目，下次导入另起一个，不会挂到已有项目后面。

改过但还没保存的内容，每 15 秒自动落一份到运行数据目录
（`%APPDATA%\xbaos-subtitle-generator\autosave\`，**一个项目一份**），用于系统休眠、
崩溃或断电后恢复。它只是应急，不替代「保存项目」：只有内容真的改过才写，保存成功后
那份草稿即被清除，项目被关掉时也清。再打开软件时，这些草稿会作为「有改动但未保存」的
项目恢复回来 —— 保存过的工程连路径一起还原，按一次保存就写回原文件；从没保存过的
停在「另存为之前」。

## 实时纪要（beta）

侧栏「实时纪要」是独立于字幕项目的一条线。它的落点是一个目录一个项目，工程文件
与录音、批注图片一起放在保存目录里：

```
2026-11-16 产品评审/
├── project.xbsgp      纪要工程（明文 JSON，kind 为 meeting）
├── audio/
│   ├── chunk-0001.wav 录音分段（正常结束后合成 full.wav 并清掉）
│   └── full.wav       整段音频（播放与导出用）
└── assets/            批注图片
```

默认保存到 `%USERPROFILE%\Documents\小包听幕\纪要`，可在列表页更改（只影响之后新建的
项目）。不放在安装目录：更新会先跑旧卸载并整目录删除。

录音按静音切段，每段落盘后立即识别，崩溃最多损失最后一段；下次打开会提示恢复。
暂停时，时间轴同步停止。终止后依次拼接整段音频、清掉分段、做讲话人分离、重新分段、
加标点，然后解锁编辑。

纪要不显示逐条时间码，只在段头显示开始时间；标点由规则生成，可手动修改。批注可加文字或
图片（拖入、选择文件、读剪贴板），图片按文件头判定格式，SVG 不接受。报告导出为 `.docx`，
零依赖实现，不引第三方包。

## 支持的格式

**读入音频**

| 格式 | 解码实现 |
|---|---|
| WAV / AIFF | dr_wav |
| MP3 | dr_mp3 |
| FLAC | dr_flac |
| OGG Vorbis | stb_vorbis |
| Opus | libopus |
| M4A / M4B / MP4 / AAC | Windows 自带的解码器（Media Foundation） |
| M4V / MOV / MKV | 同上，只读第一条音轨 |

最后一栏不是本软件自带的库：这类容器里的音轨由 Windows 的媒体组件解码，本软件
不含任何音轨实现，只做「取音轨 → 拿 PCM」的搬运。因此这类格式要求系统具备媒体功能
（Windows N 版或精简系统需安装媒体功能包），且不支持 xHE-AAC。

试听与波形也走同一条路：包内的 `ffmpeg.dll` 是非专有构建，解不了 AAC，所以这类
格式会在本机转出一份单声道 WAV 缓存，再拿它播放和画波形。原始文件不做任何改动。

缓存放在运行数据目录的 `media-cache` 文件夹（默认 `%APPDATA%\xbaos-subtitle-generator\media-cache`），
键是「文件路径 + 大小 + 修改时间」的 sha1，**保留 3 天、按最后一次使用算**。

它是**源采样率**的单声道 16 位 PCM —— 48kHz 一小时 345 MB，是这个软件里唯一会自己
长大的目录。所以有两条边界：3 天过期，以及 **1 GB 总量上限**（超了按最久未用淘汰，
正在用的那份跳过）。过期清理在**软件启动时**做一次，没有常驻定时器，软件不开就不会清；
超出上限的那部分则在转出新缓存的当下就淘汰，不必等下次启动。
底栏右侧常驻显示当前占用，点它进设置；设置 → 识别与性能 → 解码缓存 里能看每一份、
单独删或全部清除。删掉不影响已识别的字幕，只是下次播放这段音频时重新解一遍。

视频容器（MP4 / M4V / MOV / MKV）只读**第一条音轨**，视频轨不解码 —— 也就
不涉及视频编码的许可。能否解出来取决于音轨编码是否为系统内置：AAC / MP3 / PCM /
AC-3 / FLAC 可以，DTS / Opus / xHE-AAC 不行；解不了会明确报错，不会给出错误字幕。

自带的 Opus 解码器（`libopus`）只认 **Ogg 容器**里的 Opus（`.opus`）；Ogg 容器里的
Vorbis（`.ogg` / `.oga`）则由 `stb_vorbis` 解。内置的是「码流解码器」，不是 WebM 容器
（EBML）的解析器：容器拆不开，就取不出里面的音频包，解码器再全也用不上。这是 `.opus`
能支持、而 WebM 不支持的真正原因，与「有没有 Opus 解码能力」无关。

AVI 与 WebM 不在支持之列：前者系统能解析容器，但纯音频 AVI 的取值验不通；后者
的容器不解析、整段交系统解码，而系统通常没装 WebM 的 Opus / Vorbis 组件。

**字幕**：可读入 SRT / WebVTT / ASS / SSA，可导出 SRT / WebVTT / ASS。

**不支持的音频格式**，原因分两类：

| 格式 | 原因 |
|---|---|
| AVI | 系统能解析这种容器，但纯音频 AVI 的兼容性不稳定，暂不接入 |
| WebM | 容器不解析、整段交系统解码，而系统通常没有 WebM 的 Opus / Vorbis 组件；同一段音频封装成 `.opus` 即可导入 |
| WMA | 微软专有编码，尚未接入系统解码器 |
| AMR / AMR-WB | 包含多项专利的语音编码标准 |
| DTS | 专有技术，专利保护期可能持续到 2040 年前后 |
| AC-3 / E-AC-3 | **专利已到期**（AC-3 为 2017 年，E-AC-3 为 2026 年初），**无法律障碍**，只是尚未接入解码器；作为视频容器内的音轨时可以随容器一起导入 |

---

## 从源码构建

### 环境

- **Node.js 22 或以上**
- 构建识别引擎还需要：Visual Studio 2022 Build Tools（含 C++ 桌面开发）、CMake、Ninja、Vulkan SDK

> PowerShell 下如果提示「禁止运行脚本」，是默认执行策略 `Restricted` 拦掉了 `npm.ps1`，与 npm 本身无关。
> 可以只对当前用户放开（不需要管理员），或者用 `npm.cmd run ...` 绕开：
>
> ```powershell
> Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
> ```

### 步骤

```bash
git clone https://github.com/XBAOSdev/XBAOS-subtitle-generator.git
cd subtitle_generator

# 1. 安装前端依赖（只需一次）
npm install

# 2. 获取引擎的第三方源码（只需一次）
bash engine/fetch-deps.sh        # whisper.cpp
# sherpa-onnx 源码放到 engine/third_party/sherpa-onnx/

# 3. 编译识别引擎（只需一次，改了 C++ 才需要重跑）
bash engine/build.sh vulkan      # GGML 引擎，纯 CPU 环境用 bash engine/build.sh cpu
bash engine-onnx/build.sh        # ONNX 引擎

# 4. 启动
npm run dev
```

`npm run dev` 会先自检引擎与模型是否到位并打印结果，然后依次拉起 Vite 和 Electron。

两套引擎需要若干第三方源码与预编译库。体积大（onnxruntime 静态库单个 103 MB），
属构建输入，不入库。ONNX 引擎的依赖包须**预置**在 `engine-onnx/` 下，构建过程不联网；
包名与哈希由 `engine-onnx/CMakeLists.txt` 引用的 `.cmake` 声明，
`node tools/fetch-deps.mjs` 可扫描缺失项并从 codeload 补齐。

模型文件不入库。从源码运行时，把模型放进 `models/` 目录（GGML 单文件或 ONNX 目录均可），
或启动后在模型管理页下载。

### 常用命令

```bash
# 开发
npm run dev           # Vite + Electron，跑真实桌面应用
npm run dev:ui        # 只起浏览器预览，改样式毫秒级热更新（UI 开发主力）
npm run dev:stop      # 清理占用开发端口的残留 node 进程
npm run build:ui      # 构建前端产物到 dist/

# 引擎
npm run engine              # 编译 GGML 引擎（CPU 版）
bash engine/build.sh vulkan # 编译 GGML 引擎（Vulkan GPU 版）
npm run engine:onnx         # 编译 ONNX 引擎

# 验证
npm run typecheck     # 类型检查
npm run unit          # 纯函数与算法语义自检（源码扫描守门）
npm run probe         # UI 探针：真实点击 + 断言 + 截图（需先 npm run dev:ui）
npm run probe:electron # Electron 端到端探针（界面 + preload 桥 + 引擎）

# 打包
npm run dist:dir      # 只生成解包目录，快，用于验证
npm run dist          # 生成 NSIS 安装程序
```

### 预览参数（仅开发模式生效）

| 参数 | 作用 |
|---|---|
| `?demo=1` | 载入演示数据，界面立刻有内容 |
| `?view=editor` | 直接进入指定页面：home / editor / models / settings / about |
| `?theme=light` | 强制主题，值为 `light` 或 `dark`（不带则跟随系统） |

```
http://127.0.0.1:5173/?demo=1&view=editor&theme=dark
```

---

## 项目结构

```
src/
├── main.ts                 入口：字体、Pinia、挂载 App
├── App.vue                 外壳：标题栏 + 侧栏 + 状态条 + 全局弹窗与通知
├── branding.ts             产品名、官网、版本（显示层改名改这里）
├── views/
│   ├── HomeView.vue        导入与识别设置
│   ├── EditorView.vue      字幕工作台
│   ├── ModelView.vue       模型管理
│   ├── SettingsView.vue    设置
│   ├── AboutView.vue       关于、隐私说明与许可清单
│   ├── NotesView.vue       实时纪要（列表与工作台两态）
│   ├── RecordView.vue      独立窗口：录制音频
│   └── AssistView.vue      独立窗口：AI 校对与翻译
├── components/
│   ├── AppTitlebar.vue     标题栏（窗口按钮交给系统绘制）
│   ├── AppSidebar.vue      侧栏导航与折叠
│   ├── AppStatusBar.vue    底栏：进度、缓存占用、推理后端
│   ├── TimelineTrack.vue   波形时间轴与字幕块（最多 5 条泳道）
│   ├── SubtitleTable.vue   字幕表格（多选、就地编辑、右键菜单）
│   ├── AudioPlayer.vue     播放控制与跟播
│   ├── FileTree.vue        项目与子项目树
│   ├── ToolPanel.vue       批处理工具：偏移、重断行、标点、词表替换
│   ├── SpeakerPanel.vue    讲话人称呼与合并
│   ├── MaterialBoard.vue   识别素材区
│   ├── SceneSelect.vue     VAD 场景选择
│   ├── TimecodeInput.vue   时间码输入
│   ├── Icon.vue            内联 SVG 图标集（唯一图标出处）
│   ├── 其余：UiMenu、ToastStack、NoticeCenter、DropOverlay
│   ├── dialogs/            导出、保存、讲话人映射、音频映射、填充空隙、
│   │                       格式说明、不支持格式、词表查看、更新、法务
│   ├── note/               纪要：列表、工作台、图片查看器
│   └── recog/              识别设置：Whisper 与 Sherpa 两套面板
├── stores/                 12 个 Pinia 模块：project 工程与队列、editor 选中与游标、
│                           history 撤销、settings 偏好、speakers 称呼、meeting 纪要、
│                           model 模型、update 更新、logs 日志、downloads 下载、
│                           mediaCache 试听缓存、ui 视图与通知
├── composables/            侧栏菜单、字幕右键菜单、播放头分条、原生标题栏、文案
├── utils/                  纯函数：时间码与格式、字幕序列化与解析、断行与词典、
│                           标点与繁简、段落派生、讲话人归属、导出计划、
│                           AI 提示词与结果解析、Word 导出（docx/）、工程读写
├── data/                   内置词表与查表数据；wrapDict.ts 由 tools/ 生成，勿手改
├── directives/             字幕缩略图等指令
├── legal/                  用户协议与隐私政策正文，安装器许可页也取自这里
├── locales/                界面文案
├── mock/                   浏览器预览用的演示数据
├── styles/                 设计令牌、全局样式、深浅色主题、字体声明
└── types/                  数据模型与 preload 桥的类型

electron/
├── main.js                 窗口、IPC、引擎生命周期、单实例与关窗闸门
├── preload.cjs             渲染进程唯一的桥（window.xbaos）
├── engine-client.js        引擎进程客户端（JSON-RPC over stdio）
├── meeting.js              纪要目录：工程、分段音频、批注图片、Word 报告
├── project-file.js         .xbsgp 读写（原子写、备份、另存拒覆盖）
├── media-cache.js          试听与波形的 WAV 缓存（3 天 / 1GB）
├── models.js               模型查找与架构判定
├── model-catalog.js        模型清单与许可字段
├── model-download.js       模型下载（多源回退、SHA-256 校验）
├── update.js               版本清单检查，只检查不下载
├── wav-export.js           导出时拼接项目音频
├── paths.js                运行数据与模型目录解析
└── encoding.js             UTF-8 路径辅助

engine/                     GGML 引擎（whisper.cpp，C++ 独立进程）
├── src/main.cpp            命令循环与流式识别
├── src/audio.hpp           解码入口与重采样
├── src/vad.hpp             静音检测与长音频分块
├── src/platform.hpp        UTF-8 路径转宽字符
└── src/decoders/           dr_libs、stb_vorbis、libopus、Media Foundation

engine-onnx/                ONNX 引擎（sherpa-onnx，C++ 独立进程）
└── src/main.cpp            流式识别、说话人分离、声纹提取

public/meeting-capture.js   AudioWorklet 采集脚本，必须放在 public/
resources/diarization/      随包分发的两个分离模型
build/                      图标、安装器美术、NSIS 脚本、安装器许可页
licenses/                   第三方许可原文与清单
tools/                      启动器、三个探针、引擎回归、图标与许可页生成
```

## 技术栈

| 层 | 技术 | 许可证 |
|---|---|---|
| 桌面壳 | Electron | MIT |
| 前端 | Vue 3 + TypeScript + Vite | MIT / Apache-2.0 |
| 状态管理 | Pinia | MIT |
| 样式 | 手写 CSS + CSS 变量 | 无第三方依赖 |
| 推理引擎 A | whisper.cpp（GGML，CPU 与 Vulkan 两个后端） | MIT |
| 推理引擎 B | sherpa-onnx（ONNX Runtime） | Apache-2.0 |
| 推理框架 | ONNX Runtime | MIT |
| 音频解码 | dr_libs / stb_vorbis / libopus | MIT-0 / Unlicense / BSD-3-Clause |
| 音轨解码（M4A / MP4 / MOV / MKV 等容器） | Windows Media Foundation（系统组件，不随包分发） | Windows 系统组件 |
| 字体 | 思源黑体（Noto Sans SC 子集，内嵌） | SIL OFL 1.1 |

两套引擎都使用 MSVC `/MT` 静态链接 C 运行时与全部依赖，不依赖任何外部 DLL。

界面字体内嵌**思源黑体（Noto Sans SC）子集**，随安装包分发，不依赖系统已装字体。
子集覆盖常用汉字（U+4E00–9FFF）、拉丁、假名与全角标点，变量字重 100–900；
子集之外的生僻字按回退栈逐字降级。界面图标一律为内联 SVG，不使用 emoji。

## 许可

源代码依 **Apache License 2.0** 授权，全文见 [LICENSE](./LICENSE)。

品牌名称与标志、应用图标与安装器美术资源、项目文档
**不属于**源代码，不在 Apache License 2.0 的授权范围内，权利归 XBAOS 所有。
详见 [NOTICE](./NOTICE)。基于本仓库源代码构建衍生版本时，请替换上述品牌标识与美术资源。

识别模型由使用者自行获取，版权归其各自权利人所有，不在本软件的授权范围内。
各模型的许可由各自权利人单独确定，并非统一一种：

| 模型 | 形态 | 许可证 |
|---|---|---|
| Whisper 官方权重（原始模型源自 OpenAI） | GGML 单文件 | MIT |
| Belle-whisper-large-v3-turbo-zh（BELLE-2 基于 Whisper large-v3-turbo 的中文微调版） | GGML 单文件 | Apache-2.0 |
| SenseVoice-Small（阿里巴巴通义实验室） | ONNX 目录 | FunASR Model License 1.1 |

SenseVoice 的许可允许免费商用，但**要求署名并保留模型名称**。三种许可的原文与
各自的义务说明见 [licenses/THIRD-PARTY.md](./licenses/THIRD-PARTY.md)。

第三方组件的许可原文在 [licenses/](./licenses) 目录，清单见 [licenses/THIRD-PARTY.md](./licenses/THIRD-PARTY.md)。

---

©2026-2027 XBAOS
