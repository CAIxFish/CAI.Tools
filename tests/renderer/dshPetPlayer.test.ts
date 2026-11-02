import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DshPetPlayer, type DshAction } from '../../src/renderer/src/dshPet/player'

/** 使用真实 EventTarget 检查媒体监听的解绑和迟到事件。 */
class Video extends EventTarget {
  public src = ''
  public loop = false
  public muted = false
  public playsInline = false
  public preload = ''
  public playing = false
  public pendingPlay: Promise<void> | undefined
  public play = vi.fn(this.start.bind(this))
  public pause = vi.fn(this.stop.bind(this))
  public load = vi.fn()

  /**
   * 模拟浏览器可延迟完成的开始播放。
   * @returns 播放就绪 Promise。
   */
  private start(): Promise<void> {
    this.playing = true
    return this.pendingPlay ?? Promise.resolve()
  }
  /**
   * 冻结媒体播放标记。
   * @returns 无返回值。
   */
  private stop(): void {
    this.playing = false
  }
  /**
   * 模拟移除媒体源。
   * @param name 待删除属性。
   * @returns 无返回值。
   */
  public removeAttribute(name: string): void {
    if (name === 'src') this.src = ''
  }
  /**
   * 发送浏览器媒体事件。
   * @param name 事件类型。
   * @returns 无返回值。
   */
  public emit(name: string): void {
    this.dispatchEvent(new Event(name))
  }
}

/**
 * 让 loadeddata 内部的 play Promise 完成提交。
 * @returns 微任务完成后的 Promise。
 */
async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

/**
 * 建立无网络播放器与独立事件观察器。
 * @returns 测试所需播放器与媒体缓冲。
 */
function setup() {
  const videos = [new Video(), new Video()] as const
  const events = { changed: vi.fn(), ended: vi.fn(), failure: vi.fn() }
  const sources = Object.fromEntries(
    [
      'idle',
      'dragging',
      'walking',
      'thinking',
      'working',
      'result',
      'waiting',
      'success',
      'error',
      'sleeping',
      'waving'
    ].map(
      /**
       * 为各动作生成本地测试地址。
       * @param action 动作名称。
       * @returns 名称与地址元组。
       */
      (action) => [action, `${action}.webm`]
    )
  ) as Record<DshAction, string>
  const player = new DshPetPlayer(
    videos as unknown as [HTMLVideoElement, HTMLVideoElement],
    sources,
    events,
    1000
  )
  return { videos, events, player }
}

describe('dsh-pet double buffered playback', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('retains the old decoded picture until loadeddata and play both complete', async () => {
    const { player, videos, events } = setup()
    player.select('idle')
    expect(player.video).toBeNull()
    videos[0].emit('loadeddata')
    await flush()
    expect(player.action).toBe('idle')
    let resolvePlay!: () => void
    videos[1].pendingPlay = new Promise<void>((resolve) => {
      resolvePlay = resolve
    })
    player.select('waving', false)
    videos[1].emit('loadeddata')
    await flush()
    expect(player.video).toBe(videos[0])
    expect(videos[0].src).toBe('idle.webm')
    resolvePlay()
    await flush()
    expect(player.video).toBe(videos[1])
    expect(videos[0].src).toBe('')
    expect(events.changed.mock.calls).toEqual([['idle'], ['waving']])
    player.dispose()
  })

  it('ignores a stale play completion after another request reuses the staging buffer', async () => {
    const { player, videos, events } = setup()
    player.select('idle')
    videos[0].emit('loadeddata')
    await flush()
    let finishOld!: () => void
    videos[1].pendingPlay = new Promise<void>((resolve) => {
      finishOld = resolve
    })
    player.select('result', false)
    videos[1].emit('loadeddata')
    player.select('dragging')
    videos[1].pendingPlay = undefined
    videos[1].emit('loadeddata')
    await flush()
    finishOld()
    await flush()
    expect(player.action).toBe('dragging')
    expect(events.changed.mock.calls).toEqual([['idle'], ['dragging']])
    expect(events.failure).not.toHaveBeenCalled()
    player.dispose()
  })

  it('keeps the current frame when paused during a pending switch and permits retry', async () => {
    const { player, videos, events } = setup()
    player.select('idle')
    videos[0].emit('loadeddata')
    await flush()
    let finishPlay!: () => void
    videos[1].pendingPlay = new Promise<void>((resolve) => {
      finishPlay = resolve
    })
    player.select('result', false)
    videos[1].emit('loadeddata')
    player.setPaused(true)
    finishPlay()
    await flush()
    expect(player.action).toBe('idle')
    expect(videos[0].playing).toBe(false)
    expect(videos[1].playing).toBe(false)
    player.setPaused(false)
    videos[1].pendingPlay = undefined
    player.select('result', false)
    videos[1].emit('loadeddata')
    await flush()
    expect(player.action).toBe('result')
    expect(events.failure).not.toHaveBeenCalled()
    player.dispose()
  })

  it('loads an initial paused frame without starting playback', async () => {
    const { player, videos } = setup()
    player.setPaused(true)
    player.select('idle')
    videos[0].emit('loadeddata')
    await flush()
    expect(player.video).toBe(videos[0])
    expect(videos[0].play).not.toHaveBeenCalled()
    player.setPaused(false)
    expect(videos[0].playing).toBe(true)
    player.dispose()
  })

  it('reports decoding, playback rejection and timeout failures while retaining the old picture', async () => {
    const { player, videos, events } = setup()
    player.select('idle')
    videos[0].emit('loadeddata')
    await flush()
    player.select('waving', false)
    videos[1].emit('error')
    expect(player.action).toBe('idle')
    videos[1].pendingPlay = Promise.reject(new Error('decode rejected'))
    player.select('waving', false)
    videos[1].emit('loadeddata')
    await flush()
    videos[1].pendingPlay = undefined
    player.select('result', false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(events.failure).toHaveBeenCalledTimes(3)
    expect(player.video).toBe(videos[0])
    player.dispose()
  })

  it('only delivers current one-shot completion and releases pending work on disposal', async () => {
    const { player, videos, events } = setup()
    player.select('idle')
    videos[0].emit('loadeddata')
    await flush()
    videos[0].emit('ended')
    expect(events.ended).not.toHaveBeenCalled()
    player.select('result', false)
    videos[1].emit('loadeddata')
    await flush()
    videos[0].emit('ended')
    videos[1].emit('ended')
    expect(events.ended.mock.calls).toEqual([['result']])
    let finishPlay!: () => void
    videos[0].pendingPlay = new Promise<void>((resolve) => {
      finishPlay = resolve
    })
    player.select('waving', false)
    // 旧单次视频在新动作加载时结束，不得释放新动作的优先权。
    videos[1].emit('ended')
    expect(events.ended).toHaveBeenCalledTimes(1)
    videos[0].emit('loadeddata')
    player.dispose()
    finishPlay()
    await flush()
    videos[0].emit('loadeddata')
    videos[1].emit('ended')
    videos[1].emit('error')
    await vi.advanceTimersByTimeAsync(2000)
    expect(player.video).toBeNull()
    expect(videos.every((video) => video.src === '' && !video.playing)).toBe(true)
    expect(events.changed).toHaveBeenCalledTimes(2)
    expect(events.ended).toHaveBeenCalledTimes(1)
    expect(events.failure).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
