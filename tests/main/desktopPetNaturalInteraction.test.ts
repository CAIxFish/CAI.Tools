import { expect, test } from 'vitest'
import { PetStrokeRecognizer } from '../../src/main/core/desktopPet/naturalInteraction'

type Sample = [x: number, y: number, now: number, eligible?: boolean]

/**
 * 顺序送入源图采样。
 * @param recognizer 待测识别器。
 * @param samples 坐标、时间及透明像素资格。
 * @returns 每次采样的触发结果。
 */
function feed(recognizer: PetStrokeRecognizer, samples: Sample[]): boolean[] {
  const results: boolean[] = []
  for (const [x, y, now, eligible = true] of samples)
    results.push(recognizer.sample(x, y, now, eligible))
  return results
}

/**
 * 生成有效的三段横向轨迹。
 * @param start 开始时间。
 * @returns 持续 600 毫秒的轨迹。
 */
function stroke(start = 0): Sample[] {
  return [
    [70, 130, start],
    [100, 130, start + 200],
    [70, 130, start + 400],
    [100, 130, start + 600]
  ]
}

test('recognizes three legs with two reversals' /**
 * 验证当前场景的识别结果及中断边界。
 * @returns 无返回值。
 */, function success() {
  expect(feed(new PetStrokeRecognizer(), stroke())).toEqual([false, false, false, true])
})

test('accepts inclusive head edges, exact 22px legs, and exact 400ms duration' /**
 * 验证当前场景的识别结果及中断边界。
 * @returns 无返回值。
 */, function boundaries() {
  expect(
    feed(new PetStrokeRecognizer(), [
      [56, 116, 0],
      [78, 155, 150],
      [56, 116, 250],
      [78, 155, 400]
    ])
  ).toEqual([false, false, false, true])
  expect(
    feed(new PetStrokeRecognizer(), [
      [151, 155, 0],
      [129, 116, 150],
      [151, 155, 250],
      [129, 116, 400]
    ])
  ).toEqual([false, false, false, true])
})

const nonStrokes: Sample[][] = [
  [
    [80, 130, 0],
    [80, 130, 200],
    [80, 130, 400],
    [80, 130, 600]
  ],
  [
    [80, 116, 0],
    [80, 155, 200],
    [80, 116, 400],
    [80, 155, 600]
  ],
  [
    [56, 130, 0],
    [80, 130, 200],
    [110, 130, 400],
    [151, 130, 600]
  ],
  [
    [80, 130, 0],
    [101, 130, 200],
    [80, 130, 400],
    [101, 130, 600]
  ]
]
for (const [index, trajectory] of nonStrokes.entries()) {
  test(`rejects stationary, vertical, single-pass or jitter case ${index}` /**
   * 验证当前场景的识别结果及中断边界。
   * @returns 无返回值。
   */, function nonStroke() {
    expect(feed(new PetStrokeRecognizer(), trajectory)).not.toContain(true)
  })
}

test('ignores subthreshold jitter within valid legs' /**
 * 验证当前场景的识别结果及中断边界。
 * @returns 无返回值。
 */, function jitter() {
  expect(
    feed(new PetStrokeRecognizer(), [
      [70, 130, 0],
      [100, 130, 100],
      [98, 130, 150],
      [102, 130, 200],
      [70, 130, 400],
      [72, 130, 450],
      [100, 130, 600]
    ])
  ).toEqual([false, false, false, false, false, false, true])
})

test('rejects too-fast completion without allowing a stationary sample to trigger later' /**
 * 验证当前场景的识别结果及中断边界。
 * @returns 无返回值。
 */, function fast() {
  const recognizer = new PetStrokeRecognizer()
  expect(
    feed(recognizer, [
      [70, 130, 0],
      [100, 130, 100],
      [70, 130, 200],
      [100, 130, 300],
      [100, 130, 400]
    ])
  ).not.toContain(true)
  expect(feed(recognizer, stroke(800))).toEqual([false, false, false, true])
})

test('accepts 1800ms and rejects longer patterns without a sample gap' /**
 * 验证当前场景的识别结果及中断边界。
 * @returns 无返回值。
 */, function duration() {
  for (const end of [1800, 2000]) {
    const samples: Sample[] = [
      [70, 130, 0],
      [100, 130, 200]
    ]
    for (let now = 400; now < end - 200; now += 200) samples.push([100, 130, now])
    samples.push([70, 130, end - 200], [100, 130, end])
    expect(feed(new PetStrokeRecognizer(), samples).at(-1)).toBe(end === 1800)
  }
})

test('allows 250ms sample gap but clears on 251ms' /**
 * 验证当前场景的识别结果及中断边界。
 * @returns 无返回值。
 */, function gap() {
  expect(
    feed(new PetStrokeRecognizer(), [
      [70, 130, 0],
      [100, 130, 250],
      [70, 130, 500],
      [100, 130, 750]
    ]).at(-1)
  ).toBe(true)
  expect(
    feed(new PetStrokeRecognizer(), [
      [70, 130, 0],
      [100, 130, 200],
      [70, 130, 451],
      [100, 130, 600]
    ])
  ).not.toContain(true)
})

const interruptions: Sample[] = [
  [55, 130, 300],
  [152, 130, 300],
  [80, 115, 300],
  [80, 156, 300],
  [80, 130, 300, false],
  [NaN, 130, 300],
  [80, Infinity, 300],
  [80, 130, NaN],
  [80, 130, Infinity],
  [80, 130, 199]
]
for (const interruption of interruptions) {
  test(`clears unfinished pattern after ${String(interruption)}` /**
   * 验证当前场景的识别结果及中断边界。
   * @returns 无返回值。
   */, function interrupted() {
    const recognizer = new PetStrokeRecognizer()
    feed(recognizer, [
      [70, 130, 0],
      [100, 130, 200]
    ])
    expect(feed(recognizer, [interruption, [70, 130, 400], [100, 130, 600]])).not.toContain(true)
    expect(feed(recognizer, stroke(1000))).toEqual([false, false, false, true])
  })
}

test('keeps cooldown after invalid input and discards patterns started during cooldown' /**
 * 验证当前场景的识别结果及中断边界。
 * @returns 无返回值。
 */, function cooldown() {
  const recognizer = new PetStrokeRecognizer()
  expect(feed(recognizer, stroke()).at(-1)).toBe(true)
  expect(recognizer.sample(80, 130, 700, false)).toBe(false)
  expect(recognizer.sample(NaN, 130, 800, true)).toBe(false)
  expect(feed(recognizer, stroke(1000))).not.toContain(true)
  expect(
    feed(recognizer, [
      [70, 130, 8200],
      [100, 130, 8400],
      [70, 130, 8600],
      [100, 130, 8800]
    ])
  ).not.toContain(true)
  expect(feed(recognizer, stroke(9200))).toEqual([false, false, false, true])
})

test('reset clears unfinished state and cooldown for teardown' /**
 * 验证当前场景的识别结果及中断边界。
 * @returns 无返回值。
 */, function reset() {
  const recognizer = new PetStrokeRecognizer()
  feed(recognizer, [
    [70, 130, 0],
    [100, 130, 200]
  ])
  recognizer.reset()
  expect(
    feed(recognizer, [
      [70, 130, 400],
      [100, 130, 600]
    ])
  ).not.toContain(true)
  recognizer.reset()
  expect(feed(recognizer, stroke(1000)).at(-1)).toBe(true)
  recognizer.reset()
  expect(feed(recognizer, stroke(1800)).at(-1)).toBe(true)
})

test('requires callers to normalize displayed coordinates before sampling' /**
 * 验证当前场景的识别结果及中断边界。
 * @returns 无返回值。
 */, function scalingContract() {
  for (const scale of [0.5, 1, 1.75, 2]) {
    const recognizer = new PetStrokeRecognizer()
    const results: boolean[] = []
    for (const [x, y, now] of stroke()) {
      // 调用方负责源图坐标换算及 alpha 检查。
      const displayedX = x * scale
      const displayedY = y * scale
      results.push(recognizer.sample(displayedX / scale, displayedY / scale, now, true))
    }
    expect(results).toEqual([false, false, false, true])
  }
})
