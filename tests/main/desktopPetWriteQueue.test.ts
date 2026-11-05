import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
const { createWriteQueue } = createRequire(import.meta.url)(
  '../../resources/desktop-pet-write-queue.cjs'
)

/**
 * 创建确定性测试屏障。
 * @returns Promise 及完成入口。
 */
function barrier() {
  let release!: () => void
  const promise = new Promise<void>((done) => {
    release = done
  })
  return { promise, release }
}

describe('instance owned write queue', () => {
  it('starts serially and preserves each result', async () => {
    const queue = createWriteQueue(),
      wait = barrier(),
      seen: number[] = []
    const first = queue.run(async () => {
      seen.push(1)
      await wait.promise
      return 'first'
    })
    const second = queue.run(() => {
      seen.push(2)
      return 'second'
    })
    await Promise.resolve()
    expect(seen).toEqual([1])
    wait.release()
    await expect(first).resolves.toBe('first')
    await expect(second).resolves.toBe('second')
    expect(seen).toEqual([1, 2])
  })
  it('commits concurrent saves in submission order so the last write wins', async () => {
    const queue = createWriteQueue(),
      order: string[] = []
    const saves = ['first', 'second', 'third'].map((value) =>
      queue.run(async () => {
        order.push('start:' + value)
        await Promise.resolve()
        order.push('end:' + value)
        return value
      })
    )
    await expect(Promise.all(saves)).resolves.toEqual(['first', 'second', 'third'])
    expect(order).toEqual([
      'start:first',
      'end:first',
      'start:second',
      'end:second',
      'start:third',
      'end:third'
    ])
  })
  it('does not poison the tail with synchronous or asynchronous failures', async () => {
    const queue = createWriteQueue(),
      failure = new Error('original')
    await expect(
      queue.run(() => {
        throw failure
      })
    ).rejects.toBe(failure)
    await expect(
      queue.run(async () => {
        throw failure
      })
    ).rejects.toBe(failure)
    await expect(queue.run(() => 42)).resolves.toBe(42)
    await expect(queue.idle()).resolves.toBeUndefined()
  })
  it('idle waits only submissions before the call and queues are independent', async () => {
    const a = createWriteQueue(),
      b = createWriteQueue(),
      wait = barrier()
    await a.run(() => 1)
    const idle = a.idle(),
      later = a.run(() => wait.promise)
    await idle
    await expect(b.run(() => 2)).resolves.toBe(2)
    wait.release()
    await later
  })
})
