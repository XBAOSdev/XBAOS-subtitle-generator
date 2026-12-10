/**
 * 零依赖 .docx 生成。
 *
 * .docx 就是「ZIP + 一组 OOXML 部件」。这里只生成 Word 打开、编辑所必需的
 * 四件：`[Content_Types].xml`、`_rels/.rels`、`word/document.xml`、
 * `word/_rels/document.xml.rels`，再加一份最小 `styles.xml` 承载字体与标题。
 *
 * 三条硬要求（方案 8.3）：
 *   1. 中文字体在 `ascii` / `eastAsia` / `hAnsi` 三处都写，缺一处就会掉回宋体
 *   2. 图片要同时登记扩展名（Content_Types）与关系（document.xml.rels）
 *   3. 只做标题、正文、批注、图片 —— 目录、页眉页脚、公式一律不做
 */

import { buildZip, type ZipEntry } from './zip'

export type MediaExt = 'png' | 'jpeg'

export interface DocxMedia {
  /** 文档内引用的标识，由调用方给 */
  id: string
  /** 落进 word/media/ 的文件名，含扩展名 */
  name: string
  ext: MediaExt
  bytes: Uint8Array
  widthPx: number
  heightPx: number
}

export type DocxBlock =
  | { kind: 'title'; text: string }
  | { kind: 'meta'; text: string }
  | { kind: 'label'; text: string }
  | { kind: 'para'; time?: string; speaker?: string; text: string }
  | { kind: 'note'; text?: string; images?: string[] }
  | { kind: 'image'; media: string }

/** 正文区宽度（A4，左右各 2.54cm 页边距） */
const TEXT_WIDTH_TWIPS = 9026
/** 图片按正文宽度的 60% 排，过长的一行会把整页挤满 */
const IMAGE_RATIO = 0.6
const EMU_PER_TWIP = 635

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const WP_NS = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing'
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const PIC_NS = 'http://schemas.openxmlformats.org/drawingml/2006/picture'

/**
 * 剔掉 XML 1.0 不允许出现的字符。
 *
 * 从 PDF、终端、剪贴板粘来的批注常夹带 0x00-08、0x0B、0x0C、0x0E-1F 这类控制符，
 * 只要有一个混进 document.xml，整份文档就不是 well-formed —— Word 提示「内容有问题」
 * 之后多半直接打不开。孤立代理（半个 UTF-16 代理对）同理。
 *
 * 换行不在这里处理：`run()` 要把它变成 `<w:br/>`，压成空格会把多行批注并成一行。
 */
function stripIllegal(input: string): string {
  let out = ''
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue
    if (code === 0xfffe || code === 0xffff) continue
    // for...of 按码点迭代，未配对的代理会单独出来，码点落在代理区
    if (code >= 0xd800 && code <= 0xdfff) continue
    out += ch
  }
  return out
}

export function escapeXml(text: string): string {
  return stripIllegal(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 一个文本 run。size 单位是半磅（21 = 10.5pt），与宋体五号近似 */
function run(text: string, opts: { bold?: boolean; color?: string; size?: number } = {}): string {
  if (!text) return ''
  const rPr = [
    opts.bold ? '<w:b/>' : '',
    opts.color ? `<w:color w:val="${opts.color}"/>` : '',
    opts.size ? `<w:sz w:val="${opts.size}"/><w:szCs w:val="${opts.size}"/>` : '',
  ].join('')
  // 换行写成 `<w:br/>`：批注里的多行文本必须保住分行，压成空格等于把结构丢了
  const body = text
    .split(/\r\n|\r|\n/)
    .map((line, i) => `${i > 0 ? '<w:br/>' : ''}<w:t xml:space="preserve">${escapeXml(line)}</w:t>`)
    .join('')
  return `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}${body}</w:r>`
}

/**
 * 段落。
 *
 * `w:pPr` 的子元素**必须按 CT_PPr 的序列排**：shd → spacing → ind → jc。
 * 顺序错了 schema 校验会逐段报错，Word 打开时提示「内容有问题」，修复过程里
 * 静默丢掉批注底色、缩进与居中。
 */
function para(inner: string, opts: { spacingBefore?: number; indent?: number; shade?: string; align?: string } = {}): string {
  const pPr = [
    opts.shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${opts.shade}"/>` : '',
    opts.spacingBefore ? `<w:spacing w:before="${opts.spacingBefore}"/>` : '',
    opts.indent ? `<w:ind w:left="${opts.indent}"/>` : '',
    opts.align ? `<w:jc w:val="${opts.align}"/>` : '',
  ].join('')
  return `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${inner}</w:p>`
}

function imageXml(relId: string, id: number, name: string, widthPx: number, heightPx: number): string {
  const maxWidth = TEXT_WIDTH_TWIPS * IMAGE_RATIO * EMU_PER_TWIP
  const natural = Math.max(1, widthPx) * 9525
  const width = Math.min(maxWidth, natural)
  const height = Math.max(1, Math.round((width / Math.max(1, widthPx)) * Math.max(1, heightPx)))
  const cx = Math.round(width)
  const cy = Math.round(height)
  return (
    '<w:p><w:pPr><w:spacing w:before="80" w:after="80"/><w:jc w:val="center"/></w:pPr><w:r><w:drawing>' +
    `<wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/>` +
    '<wp:effectExtent l="0" t="0" r="0" b="0"/>' +
    `<wp:docPr id="${id}" name="${escapeXml(name)}"/>` +
    '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    `<pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${escapeXml(name)}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
    '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
  )
}

function documentXml(blocks: DocxBlock[], media: DocxMedia[], relOf: Map<string, string>): string {
  const body: string[] = []
  let drawingId = 1

  for (const block of blocks) {
    if (block.kind === 'title') {
      body.push(para(run(block.text, { bold: true, size: 36 }), { spacingBefore: 0 }))
      continue
    }
    if (block.kind === 'meta') {
      body.push(para(run(block.text, { color: '666666', size: 19 }), { spacingBefore: 80 }))
      continue
    }
    if (block.kind === 'label') {
      body.push(para(run(block.text, { bold: true, size: 26 }), { spacingBefore: 320 }))
      continue
    }
    if (block.kind === 'para') {
      const head = [block.time, block.speaker].filter(Boolean).join('    ')
      const inner =
        (head ? run(head, { bold: true, color: '555555', size: 19 }) + '<w:r><w:br/></w:r>' : '') +
        run(block.text, { size: 21 })
      body.push(para(inner, { spacingBefore: 200 }))
      continue
    }
    if (block.kind === 'note') {
      if (block.text) {
        body.push(para(run(block.text, { color: '444444', size: 19 }), { indent: 480, shade: 'F2F2F2', spacingBefore: 80 }))
      }
      for (const mediaId of block.images ?? []) {
        const item = media.find((m) => m.id === mediaId)
        if (!item) continue
        const relId = relOf.get(mediaId)
        if (!relId) continue
        body.push(imageXml(relId, drawingId, item.name, item.widthPx, item.heightPx))
        drawingId += 1
      }
      continue
    }
    if (block.kind === 'image') {
      const item = media.find((m) => m.id === block.media)
      const relId = relOf.get(block.media)
      if (!item || !relId) continue
      body.push(imageXml(relId, drawingId, item.name, item.widthPx, item.heightPx))
      drawingId += 1
    }
  }

  const sect =
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/>' +
    '</w:sectPr>'

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}" xmlns:wp="${WP_NS}" xmlns:a="${A_NS}" xmlns:pic="${PIC_NS}">` +
    `<w:body>${body.join('')}${sect}</w:body></w:document>`
  )
}

const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  `<w:styles xmlns:w="${W_NS}">` +
  '<w:docDefaults><w:rPrDefault><w:rPr>' +
  '<w:rFonts w:ascii="Noto Sans SC" w:eastAsia="Noto Sans SC" w:hAnsi="Noto Sans SC" w:cs="Noto Sans SC"/>' +
  '<w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/>' +
  '</w:rPr></w:rPrDefault>' +
  '<w:pPrDefault><w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
  '</w:styles>'

const CONTENT_TYPES = (hasPng: boolean, hasJpeg: boolean): string =>
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  (hasPng ? '<Default Extension="png" ContentType="image/png"/>' : '') +
  (hasJpeg ? '<Default Extension="jpeg" ContentType="image/jpeg"/>' : '') +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '</Types>'

const ROOT_RELS =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '</Relationships>'

function documentRels(media: DocxMedia[], relOf: Map<string, string>): string {
  const items = media
    .map(
      (m) =>
        `<Relationship Id="${relOf.get(m.id)}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${escapeXml(m.name)}"/>`,
    )
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    items +
    '</Relationships>'
  )
}

/**
 * 组装 .docx 字节。
 *
 * 媒体只登记实际被块引用的那些：一份没插图的纪要不会白白多出几个空关系。
 */
export function buildDocx(blocks: DocxBlock[], media: DocxMedia[] = []): Uint8Array {
  const encoder = new TextEncoder()
  const used = new Set<string>()
  for (const block of blocks) {
    if (block.kind === 'note') for (const id of block.images ?? []) used.add(id)
    if (block.kind === 'image') used.add(block.media)
  }
  const active = media.filter((m) => used.has(m.id))

  const relOf = new Map<string, string>()
  active.forEach((m, i) => relOf.set(m.id, `rIdImg${i + 1}`))

  const entries: ZipEntry[] = [
    { name: '[Content_Types].xml', data: encoder.encode(CONTENT_TYPES(active.some((m) => m.ext === 'png'), active.some((m) => m.ext === 'jpeg'))) },
    { name: '_rels/.rels', data: encoder.encode(ROOT_RELS) },
    { name: 'word/document.xml', data: encoder.encode(documentXml(blocks, active, relOf)) },
    { name: 'word/_rels/document.xml.rels', data: encoder.encode(documentRels(active, relOf)) },
    { name: 'word/styles.xml', data: encoder.encode(STYLES_XML) },
  ]
  for (const m of active) entries.push({ name: `word/media/${m.name}`, data: m.bytes })

  return buildZip(entries)
}
