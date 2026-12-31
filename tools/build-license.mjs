/**
 * 生成安装器的许可页 `build/license.txt`。
 *
 * 安装器要求用户在协议页点「我接受」才能继续，所以这一页必须放**全文**；
 * 此前只放了摘要并让用户去软件「关于」页看全文，而那时软件还没装。
 *
 * 正文取自 `src/legal/index.ts`，与软件内展示的是同一份数据。改协议只改那一处，
 * 然后跑本脚本；`npm run dist` 与 `dist:dir` 已先行调用。
 *
 * NSIS 的 Unicode 安装器按 UTF-8 读，但 builder 只对「按语言分文件」那条路径
 * 自动补 BOM，单文件这条不管 —— 因此这里显式写 BOM，否则中文是乱码。
 */
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LEGAL_DOCS, LEGAL_EFFECTIVE } from '../src/legal/index.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 可选参数：写到别处。受限环境里仓库目录不可写时用它先出文本
const target = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'build', 'license.txt')

const RULE = '─'.repeat(58)

/** 表格按「列名：值」逐行展开，安装器里没有表格的排版能力 */
function renderTable(table) {
  return table.rows
    .map((row) => table.head.map((name, i) => `${name}：${row[i] ?? ''}`).join('\n'))
    .join('\n\n')
}

function renderDoc(doc) {
  const parts = [`${doc.title}`, doc.subtitle, '']
  for (const section of doc.sections) {
    parts.push(section.heading, '')
    for (const text of section.paragraphs ?? []) parts.push(text, '')
    if (section.list) {
      for (const item of section.list) parts.push(`- ${item}`)
      parts.push('')
    }
    if (section.table) parts.push(renderTable(section.table), '')
  }
  return parts.join('\n')
}

/*
 * 第三方组件与模型许可。
 *
 * 这段不进《用户协议》：协议的读者要看的是「我能怎么用」，许可是逐组件的
 * 事实陈述。但安装器这页是用户唯一一次必然读到的机会，所以放在两份协议之后。
 */
const APPENDIX = `附：第三方组件与模型许可

本软件支持两套语音识别架构（whisper.cpp 与 sherpa-onnx），可换用 Whisper 系列
（含基于 Whisper 微调的中文版 Belle）与 SenseVoice 等模型。模型文件不随本软件分发，
由使用者自行获取，其许可由各自的权利人单独确定。

  - Whisper 官方权重采用 MIT 许可。
  - Belle-whisper-large-v3-turbo-zh（基于 Whisper large-v3-turbo 的中文微调版）
    采用 Apache License 2.0。
  - SenseVoice-Small 采用 FunASR Model License 1.1：允许免费商用，但要求署名
    并保留模型名称。

上述模型的版权归其各自权利人所有，不属于本软件的权利范围。使用某个模型前，
请以该模型随附的许可条款为准。

说话人分离所用的两个小模型（pyannote 切分模型、3D-Speaker CAM++ 声纹模型）随本
软件分发，分别采用 MIT 与 Apache License 2.0，版权归 CNRS 与阿里巴巴通义实验室，
本软件保持文件原样、不作修改。原文见安装目录下的 licenses 文件夹。

断句所用的词表由 jieba 分词词典裁剪而来（MIT 许可，版权归原作者 Sun Junyi，
经 cppjieba 再分发），只保留「词」与「词频」两列，并已剔除人名、地名、机构名等
专名。词条仅在字幕折行时用于判断词边界，不参与识别，也不改变识别结果。裁剪规则
与生成脚本随源代码一并提供，许可原文见 licenses 文件夹下的 jieba.LICENSE.txt。

软件另内置两份查表文件：繁简字表取自 OpenCC 的 TSCharacters（Apache License 2.0，
版权归 BYVoid 与 OpenCC 贡献者），用于统一 whisper 部分权重输出的繁体字形；带调拼音表
取自 Unicode Unihan 数据库的 kMandarin 字段，经 mozillazg/pinyin-data 整理（MIT 许可），
Unihan 数据本身适用 Unicode License v3，该表仅在用户填写了热词时用于近音纠正。
两者都只保留映射本身，不参与识别，也不改变没有命中时的识别结果。

本软件随 Electron 分发的 ffmpeg.dll 是 Electron 官方提供的非专有构建，未作修改，
其对应源码可从 Electron 官方发布页获取；详见 licenses 文件夹下的 THIRD-PARTY.md。

界面正文字体内嵌 Noto Sans SC 的子集（与 Adobe 思源黑体 Source Han Sans 同一套设计），
采用 SIL Open Font License 1.1，版权归 Adobe，文件未改动字形设计；裁剪范围见
licenses 文件夹下的 THIRD-PARTY.md，许可原文见同一文件夹下的
Open-Font-License-1.1.txt。

源代码依照 Apache License 2.0（https://www.apache.org/licenses/LICENSE-2.0）开源发布。`

const head = [
  '小包听幕',
  '版权所有 ©2026-2027 XBAOS（https://www.xbaos.com.cn）',
  '',
  `安装器许可页 | ${LEGAL_EFFECTIVE}`,
  '',
  '安装、复制或以其他方式使用本软件，即表示你已阅读并同意以下两份协议的全部内容。',
  '两份协议的全文同时可以在软件「关于」页面查看。',
  '',
  RULE,
  '',
].join('\n')

const text = [head, renderDoc(LEGAL_DOCS.terms), RULE, '', renderDoc(LEGAL_DOCS.privacy), RULE, '', APPENDIX, '']
  .join('\n')
  .replace(/\n{3,}/g, '\n\n')
  .replace(/\r?\n/g, '\r\n')

writeFileSync(target, `\ufeff${text}`, 'utf8')
console.log(`license.txt 已生成：${text.length} 字符`)
