/* eslint-disable @typescript-eslint/explicit-function-return-type -- Node 直接运行 JavaScript，返回契约使用 JSDoc。 */
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

/**
 * 解码非交错 RGBA8 PNG，供美术装配测量使用。
 * @param {string} filename 源图片路径。
 * @returns {{width:number,height:number,pixels:Uint8Array}} 原始像素。
 * @throws {Error} 图片编码不支持时抛错。
 */
export function readPng(filename) {
  const png = readFileSync(filename)
  const width = png.readUInt32BE(16),
    height = png.readUInt32BE(20)
  if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) throw new Error('Expected RGBA8 PNG')
  const chunks = []
  for (let at = 8; at < png.length; ) {
    const size = png.readUInt32BE(at)
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT')
      chunks.push(png.subarray(at + 8, at + 8 + size))
    at += size + 12
  }
  const raw = inflateSync(Buffer.concat(chunks)),
    stride = width * 4
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x
      const a = x >= 4 ? pixels[i - 4] : 0,
        b = y ? pixels[i - stride] : 0
      const c = y && x >= 4 ? pixels[i - stride - 4] : 0
      const p = a + b - c
      const pa = Math.abs(p - a),
        pb = Math.abs(p - b),
        pc = Math.abs(p - c)
      const predictor =
        filter === 1
          ? a
          : filter === 2
            ? b
            : filter === 3
              ? Math.floor((a + b) / 2)
              : filter === 4
                ? pa <= pb && pa <= pc
                  ? a
                  : pb <= pc
                    ? b
                    : c
                : 0
      pixels[i] = (raw[y * (stride + 1) + x + 1] + predictor) & 255
    }
  }
  return { width, height, pixels }
}

/**
 * 测量九宫格各部件的高覆盖率像素边界，不改变生成图。
 * @param {{width:number,height:number,pixels:Uint8Array}} image 源图。
 * @returns {number[][]} 九个部件的 x、y、宽、高。
 */
export function partBounds(image) {
  const result = [],
    size = image.width / 3
  for (let row = 0; row < 3; row++)
    for (let col = 0; col < 3; col++) {
      let largest = [],
        seen = new Set()
      for (let y = Math.ceil(row * size); y < (row + 1) * size; y++)
        for (let x = Math.ceil(col * size); x < (col + 1) * size; x++) {
          const start = y * image.width + x
          if (seen.has(start) || image.pixels[start * 4 + 3] < 220) continue
          const queue = [start],
            region = []
          for (let q = 0; q < queue.length; q++) {
            const index = queue[q],
              px = index % image.width,
              py = Math.floor(index / image.width)
            if (
              seen.has(index) ||
              px < col * size ||
              px >= (col + 1) * size ||
              py < row * size ||
              py >= (row + 1) * size
            )
              continue
            seen.add(index)
            if (image.pixels[index * 4 + 3] < 220) continue
            region.push(index)
            queue.push(index - 1, index + 1, index - image.width, index + image.width)
          }
          if (region.length > largest.length) largest = region
        }
      let left = image.width,
        right = 0,
        top = image.height,
        bottom = 0
      for (const index of largest) {
        const x = index % image.width,
          y = Math.floor(index / image.width)
        left = Math.min(left, x)
        right = Math.max(right, x)
        top = Math.min(top, y)
        bottom = Math.max(bottom, y)
      }
      result.push([left, top, right - left + 1, bottom - top + 1])
    }
  return result
}
