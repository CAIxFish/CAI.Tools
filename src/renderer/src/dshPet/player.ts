export type DshAction =
  | 'idle'
  | 'dragging'
  | 'walking'
  | 'thinking'
  | 'working'
  | 'result'
  | 'waiting'
  | 'success'
  | 'error'
  | 'sleeping'
  | 'waving'

interface PlayerEvents {
  changed(action: DshAction): void
  ended(action: DshAction): void
  failure(message: string): void
}

/** 在两份媒体之间原子切换，旧画面保持到新媒体可解码并准备播放。 */
export class DshPetPlayer {
  private active = -1
  private generation = 0
  private disposed = false
  private paused = false
  private cancelPending: (() => void) | undefined
  private removeActiveListeners: (() => void) | undefined
  private selected: DshAction | null = null
  public action: DshAction | null = null

  /**
   * 创建独立媒体缓冲播放器。
   * @param videos 两个专供本播放器使用的视频节点。
   * @param sources 固定本地素材地址。
   * @param events 状态、结束和失败接收器。
   * @param timeoutMs 单次加载或开始播放的最长时间。
   * @returns 播放器实例。
   */
  public constructor(
    private readonly videos: [HTMLVideoElement, HTMLVideoElement],
    private readonly sources: Record<DshAction, string>,
    private readonly events: PlayerEvents,
    private readonly timeoutMs = 8000
  ) {
    // 静音和内联属性使透明视频无需用户授权即可播放。
    for (const video of videos) {
      video.muted = true
      video.playsInline = true
      video.preload = 'auto'
    }
  }

  /**
   * 读取已经提交的视频；加载中的缓冲不会泄漏给画布。
   * @returns 当前可绘制视频或空值。
   */
  public get video(): HTMLVideoElement | null {
    return this.active < 0 ? null : this.videos[this.active]
  }

  /**
   * 加载动作，失效的异步完成信号不得覆盖较新的请求。
   * @param action 目标动作。
   * @param loop 是否循环播放。
   * @param restart 是否重新播放同名动作。
   * @returns 无返回值。
   */
  public select(action: DshAction, loop = true, restart = false): void {
    if (this.disposed || (!restart && this.selected === action)) return
    this.cancelPending?.()
    const generation = ++this.generation
    this.selected = action
    const index = this.active === 0 ? 1 : 0
    const video = this.videos[index]
    this.release(video)
    video.loop = loop
    let loading = true
    let finished = false
    let timer: ReturnType<typeof setTimeout>

    /**
     * 清理加载监听与期限；取消请求不向宿主误报媒体故障。
     * @returns 无返回值。
     */
    const cleanup = (): void => {
      finished = true
      clearTimeout(timer)
      video.removeEventListener('loadeddata', loaded)
      video.removeEventListener('error', failed)
      this.cancelPending = undefined
    }
    /**
     * 丢弃本次缓冲并公开有界错误，不破坏仍可绘制的旧视频。
     * @returns 无返回值。
     */
    const failed = (): void => {
      if (finished || generation !== this.generation || this.disposed) return
      cleanup()
      this.release(video)
      this.selected = this.action
      this.events.failure(`dsh-pet ${action} 视频加载或播放失败`)
    }
    /**
     * 解码后等待播放就绪，再一次性转交当前缓冲所有权。
     * @returns 完成提交的 Promise。
     */
    const loaded = async (): Promise<void> => {
      if (!loading || finished) return
      loading = false
      try {
        if (!this.paused) await video.play()
        if (finished || this.disposed || generation !== this.generation) return
        // 暂停可能发生在 play Promise 期间，提交前再次冻结。
        if (this.paused) video.pause()
        cleanup()
        this.removeActiveListeners?.()
        if (this.video) this.release(this.video)
        this.active = index
        this.action = action
        /**
         * 只通知当前媒体的真实结束，忽略已切走媒体的迟到事件。
         * @returns 无返回值。
         */
        const ended = (): void => {
          if (
            !this.disposed &&
            this.video === video &&
            !this.cancelPending &&
            this.selected === action &&
            !video.loop &&
            !this.paused
          )
            this.events.ended(action)
        }
        /**
         * 将播放期间的解码故障交给宿主降级处理。
         * @returns 无返回值。
         */
        const playbackFailed = (): void => {
          if (!this.disposed && this.video === video)
            this.events.failure(`dsh-pet ${action} 视频解码失败`)
        }
        video.addEventListener('ended', ended)
        video.addEventListener('error', playbackFailed)
        /**
         * 切换或销毁时解绑当前缓冲的通知。
         * @returns 无返回值。
         */
        this.removeActiveListeners = (): void => {
          video.removeEventListener('ended', ended)
          video.removeEventListener('error', playbackFailed)
        }
        this.events.changed(action)
      } catch {
        failed()
      }
    }
    /**
     * 取消过期加载，同时释放浏览器的媒体资源。
     * @returns 无返回值。
     */
    this.cancelPending = (): void => {
      cleanup()
      this.release(video)
    }
    video.addEventListener('loadeddata', loaded)
    video.addEventListener('error', failed)
    timer = setTimeout(failed, this.timeoutMs)
    video.src = this.sources[action]
    video.load()
  }

  /**
   * 冻结活动与加载中的媒体；恢复失败必须可观察。
   * @param paused 是否暂停。
   * @returns 无返回值。
   */
  public setPaused(paused: boolean): void {
    this.paused = paused
    if (this.disposed) return
    if (paused) {
      // 已有画面时取消未提交切换，暂停不得被迟到首帧替换。
      if (this.active >= 0 && this.cancelPending) {
        this.cancelPending()
        this.generation++
        this.selected = this.action
      }
      for (const video of this.videos) video.pause()
    } else if (this.video) {
      const video = this.video
      /**
       * 仅报告仍属于当前且未被替换媒体的恢复播放失败。
       * @returns 无返回值。
       */
      const failed = (): void => {
        if (!this.disposed && !this.paused && !this.cancelPending && this.video === video)
          this.events.failure('dsh-pet 视频恢复播放失败')
      }
      void video.play().catch(failed)
    }
  }

  /**
   * 清除视频源，终止媒体请求并释放解码资源。
   * @param video 待释放的视频。
   * @returns 无返回值。
   */
  private release(video: HTMLVideoElement): void {
    video.pause()
    video.removeAttribute('src')
    video.load()
  }

  /**
   * 使全部异步操作失效并释放监听与媒体。
   * @returns 无返回值。
   */
  public dispose(): void {
    this.disposed = true
    this.generation++
    this.cancelPending?.()
    this.removeActiveListeners?.()
    for (const video of this.videos) this.release(video)
    this.active = -1
    this.action = null
  }
}
