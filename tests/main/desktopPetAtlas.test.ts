import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { inflateSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import manifest from '../../src/renderer/src/desktopPet/assets/manifest.json'
import { getSpriteFrameLayout } from '../../src/renderer/src/desktopPet/sprites'
import { validatePetManifest } from '../../src/shared/desktopPetManifest'

/**
 * 计算 PNG Paeth 滤波预测值，不依赖安装额外原生解码器。
 * @param a 左邻像素。
 * @param b 上邻像素。
 * @param c 左上邻像素。
 * @returns 最接近预测值的邻像素。
 */
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const da = Math.abs(p - a),
    db = Math.abs(p - b),
    dc = Math.abs(p - c)
  return da <= db && da <= dc ? a : db <= dc ? b : c
}

/**
 * 解码仓库的非交错 8-bit RGBA PNG，保留原始 alpha 以验证素材而非截图。
 * @returns 图像宽高与逐像素 RGBA 缓冲区。
 * @throws PNG 编码不符合本素材契约时抛错。
 */
function decodeAtlas(): { width: number; height: number; pixels: Uint8Array } {
  const png = readFileSync(resolve(__dirname, '../../src/renderer/src/desktopPet/assets/atlas.png'))
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('不是 PNG')
  const width = png.readUInt32BE(16),
    height = png.readUInt32BE(20)
  if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) throw new Error('需要非交错 RGBA8 PNG')
  const chunks: Buffer[] = []
  // 收集 IDAT 并撤销 PNG 的五种标准逐行滤波；无需修改项目安装策略。
  for (let offset = 8; offset < png.length; ) {
    const size = png.readUInt32BE(offset)
    if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT')
      chunks.push(png.subarray(offset + 8, offset + 8 + size))
    offset += size + 12
  }
  const raw = inflateSync(Buffer.concat(chunks)),
    stride = width * 4
  if (raw.length !== (stride + 1) * height) throw new Error('PNG 解码长度不匹配')
  const pixels = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    if (filter > 4) throw new Error('无效 PNG 滤波')
    for (let x = 0; x < stride; x++) {
      const index = y * stride + x
      const a = x >= 4 ? pixels[index - 4] : 0
      const b = y > 0 ? pixels[index - stride] : 0
      const c = y > 0 && x >= 4 ? pixels[index - stride - 4] : 0
      const predicted =
        filter === 1
          ? a
          : filter === 2
            ? b
            : filter === 3
              ? Math.floor((a + b) / 2)
              : filter === 4
                ? paeth(a, b, c)
                : 0
      pixels[index] = (raw[y * (stride + 1) + x + 1] + predicted) & 255
    }
  }
  return { width, height, pixels }
}

const image = decodeAtlas()

describe('小屁豚原画像素契约', /**
 * 验证原始素材完整性、透明边界与跑步落脚位置。
 * @returns 无返回值。
 */ () => {
  it('uses the exact 1536×2288 original extended spritesheet', /**
   * 比较指定源文件的哈希、尺寸与单格布局。
   * @returns 无返回值。
   */ () => {
    const original = readFileSync(
      resolve(__dirname, '../../src/renderer/src/desktopPet/assets/atlas.png')
    )
    expect(createHash('sha256').update(original).digest('hex')).toBe(
      '127f1dafcded0941d293ea7f50575192725ee1305102d65e18687aca0cd9529a'
    )
    expect(image.width).toBe(1536)
    expect(image.height).toBe(2288)
    const checked = validatePetManifest(manifest, image.width, image.height)
    expect(checked.cell).toEqual({ width: 192, height: 208 })
    expect(checked.rows).toBe(11)
  })

  it('keeps all 73 original frames nonempty, transparent and inside their cells', /**
   * 逐格检查有效帧、空格、裁切边界和原始步态基线。
   * @returns 无返回值。
   */ () => {
    let used = 0
    for (let row = 0; row < manifest.rows; row++) {
      for (let col = 0; col < manifest.columns; col++) {
        let occupied = 0,
          edge = 0,
          bottom = -1
        for (let y = 0; y < 208; y++) {
          for (let x = 0; x < 192; x++) {
            const alpha = image.pixels[((row * 208 + y) * image.width + col * 192 + x) * 4 + 3]
            if (alpha > 16) {
              occupied++
              bottom = y
              if (x === 0 || x === 191 || y === 0 || y === 207) edge++
            }
          }
        }
        const required = Object.values(manifest.clips).some(
          /**
           * 检查该单格是否属于原始动作的有效帧。
           * @param clip 清单动作。
           * @returns 是否使用当前单格。
           */
          (clip) =>
            clip.row === row &&
            col >= ('startColumn' in clip ? clip.startColumn : 0) &&
            col < ('startColumn' in clip ? clip.startColumn : 0) + clip.frames
        )
        if (!required) expect(occupied, `blank ${row}:${col}`).toBe(0)
        else {
          used++
          expect(occupied, `visible ${row}:${col}`).toBeGreaterThan(3000)
          expect(occupied, `alpha ${row}:${col}`).toBeLessThan(192 * 208 * 0.8)
          expect(edge, `clipped ${row}:${col}`).toBe(0)
          if (row === 1 || row === 2) {
            expect(bottom, `ground ${row}:${col}`).toBeGreaterThanOrEqual(193)
            expect(bottom, `ground ${row}:${col}`).toBeLessThanOrEqual(196)
          }
        }
      }
    }
    expect(used).toBe(73)
  })

  it('normalizes every upright animation frame to the idle visual area', /**
   * 逐帧验证跨动作尺度校正，并保留失败动画主动蜷缩的形变。
   * @returns 无返回值。
   */ () => {
    const normalizedActions = [
      'idle',
      'running-right',
      'running-left',
      'waving',
      'coffee',
      'sleeping',
      'jumping',
      'waiting',
      'working',
      'review',
      'look-upper',
      'look-lower'
    ] as const
    const checked = new Set<number>()
    for (const action of normalizedActions) {
      const clip = manifest.clips[action]
      for (let frame = 0; frame < clip.frames; frame++) {
        const index = clip.row * manifest.columns + (clip.startColumn ?? 0) + frame
        if (checked.has(index)) continue
        checked.add(index)
        let alphaArea = 0
        // 以 alpha 覆盖面积衡量主体视觉尺度，避免姿势宽高变化被误判为缩放。
        for (let y = 0; y < manifest.cell.height; y++) {
          for (let x = 0; x < manifest.cell.width; x++) {
            const sourceX = (index % manifest.columns) * manifest.cell.width + x
            const sourceY = Math.floor(index / manifest.columns) * manifest.cell.height + y
            const alpha = image.pixels[(sourceY * image.width + sourceX) * 4 + 3]
            if (alpha > 16) alphaArea += alpha / 255
          }
        }
        const { scale } = getSpriteFrameLayout(index)
        expect(alphaArea * scale * scale, `${action} frame ${frame}`).toBeGreaterThan(13_850)
        expect(alphaArea * scale * scale, `${action} frame ${frame}`).toBeLessThan(14_150)
      }
    }
    // 失败序列通过低头和蜷缩表达状态，不能被面积归一化抵消。
    for (let index = 40; index <= 47; index++) expect(getSpriteFrameLayout(index).scale).toBe(1)
    expect(getSpriteFrameLayout(33).anchorY).toBe(167)
    expect(getSpriteFrameLayout(34).anchorY).toBe(130)
    expect(getSpriteFrameLayout(35).anchorY).toBe(168)
  })
})
