/**
 * 图片格式判定。
 *
 * 按文件头魔数，不看扩展名 —— 改了后缀的假图、从网页存下来的 webp 都会在
 * 这里露馅。白名单之外（含 SVG）一律不收：SVG 可以内嵌脚本与外链，落进工程
 * 目录再被渲染就是 XSS 面，而纪要不需要矢量图。
 */

export type ImageExt = 'png' | 'jpg' | 'webp' | 'gif' | 'bmp'

export function sniffImage(head: Uint8Array): { ext: ImageExt; mime: string } | null {
  const b = head
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { ext: 'png', mime: 'image/png' }
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' }
  }
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' }
  }
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
    return { ext: 'gif', mime: 'image/gif' }
  }
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) {
    return { ext: 'bmp', mime: 'image/bmp' }
  }
  return null
}
