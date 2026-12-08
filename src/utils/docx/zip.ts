/**
 * 最小 ZIP 打包器（只给 .docx 用）。
 *
 * 为什么自己写：`docx` 包会把约 1 MB 打进前端产物，而我们只需要「几个固定
 * 部件塞进一个 ZIP」。这里只做 STORE（不压缩）—— 图片本来就是压缩格式，
 * XML 量也小，省掉压缩换来零依赖，比多省几十 KB 值。
 *
 * 渲染进程里没有 `node:zlib`，这也是不能引 zlib 的硬原因。
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

export interface ZipEntry {
  /** ZIP 内的路径，一律用正斜杠 */
  name: string
  data: Uint8Array
}

/** MS-DOS 时间戳：固定成一个不会引起误解的时刻（2026-01-01 00:00） */
const DOS_TIME = 0
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1

export function buildZip(entries: ZipEntry[]): Uint8Array {
  const encoder = new TextEncoder()
  const prepared = entries.map((entry) => {
    const nameBytes = encoder.encode(entry.name)
    return { nameBytes, data: entry.data, crc: crc32(entry.data) }
  })

  let size = 0
  for (const item of prepared) {
    size += 30 + item.nameBytes.length + item.data.length // 本地头 + 数据
    size += 46 + item.nameBytes.length // 中央目录项
  }
  size += 22 // 结束记录

  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  let offset = 0
  const offsets: number[] = []

  for (const item of prepared) {
    offsets.push(offset)
    view.setUint32(offset, 0x04034b50, true)
    view.setUint16(offset + 4, 20, true) // 需要的解压版本
    view.setUint16(offset + 6, 0x0800, true) // 文件名按 UTF-8
    view.setUint16(offset + 8, 0, true) // STORE
    view.setUint16(offset + 10, DOS_TIME, true)
    view.setUint16(offset + 12, DOS_DATE, true)
    view.setUint32(offset + 14, item.crc, true)
    view.setUint32(offset + 18, item.data.length, true)
    view.setUint32(offset + 22, item.data.length, true)
    view.setUint16(offset + 26, item.nameBytes.length, true)
    view.setUint16(offset + 28, 0, true)
    offset += 30
    out.set(item.nameBytes, offset)
    offset += item.nameBytes.length
    out.set(item.data, offset)
    offset += item.data.length
  }

  const cdStart = offset
  prepared.forEach((item, i) => {
    view.setUint32(offset, 0x02014b50, true)
    view.setUint16(offset + 4, 20, true) // 制作版本
    view.setUint16(offset + 6, 20, true) // 需要的版本
    view.setUint16(offset + 8, 0x0800, true)
    view.setUint16(offset + 10, 0, true)
    view.setUint16(offset + 12, DOS_TIME, true)
    view.setUint16(offset + 14, DOS_DATE, true)
    view.setUint32(offset + 16, item.crc, true)
    view.setUint32(offset + 20, item.data.length, true)
    view.setUint32(offset + 24, item.data.length, true)
    view.setUint16(offset + 28, item.nameBytes.length, true)
    view.setUint16(offset + 30, 0, true) // extra
    view.setUint16(offset + 32, 0, true) // comment
    view.setUint16(offset + 34, 0, true) // disk
    view.setUint16(offset + 36, 0, true) // internal attrs
    view.setUint32(offset + 38, 0, true) // external attrs
    view.setUint32(offset + 42, offsets[i], true)
    offset += 46
    out.set(item.nameBytes, offset)
    offset += item.nameBytes.length
  })

  view.setUint32(offset, 0x06054b50, true)
  view.setUint16(offset + 4, 0, true)
  view.setUint16(offset + 6, 0, true)
  view.setUint16(offset + 8, prepared.length, true)
  view.setUint16(offset + 10, prepared.length, true)
  view.setUint32(offset + 12, offset - cdStart, true)
  view.setUint32(offset + 16, cdStart, true)
  view.setUint16(offset + 20, 0, true)

  return out
}
