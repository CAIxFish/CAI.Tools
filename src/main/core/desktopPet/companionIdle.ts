import { randomUUID } from 'node:crypto'

/** 桌宠睡眠唯一状态源提供的同步条件操作。 */
export interface CompanionIdleAdapter {
  listEligibleIds(): string[]
  enter(petId: string, token: string, allowed: () => boolean): boolean
  owns(petId: string, token: string): boolean
  wake(petId: string, token: string): boolean
}

/** 由宿主提供时钟、门控和引擎适配器；控制器本身不创建定时器。 */
export interface CompanionIdleOptions {
  readIdleSeconds: () => number
  nowMs: () => number
  isAllowed: () => boolean
  adapter: CompanionIdleAdapter
  thresholdMs?: number
  createToken?: () => string
}

/** 每个采样时点的系统空闲时长和时钟。 */
interface IdleReading {
  seconds: number
  at: number
}

/** 基于系统输入调度自动睡眠；只唤醒仍属于本控制器的睡眠。 */
export class CompanionIdleController {
  private previous: IdleReading | null = null
  private active = false
  private idleMs = 0
  private disposed = false
  private readonly owned = new Map<string, string>()
  private readonly pendingWake = new Map<string, string>()
  private readonly thresholdMs: number
  private readonly createToken: () => string

  /**
   * 构建只负责采样及条件状态操作的控制器。
   * @param options 注入的系统空闲、时钟、生命周期门控与睡眠适配器。
   * @returns 新控制器。
   * @throws 阈值无效时抛错。
   */
  constructor(private readonly options: CompanionIdleOptions) {
    const threshold = options.thresholdMs ?? 30_000
    if (!Number.isFinite(threshold) || threshold <= 0) throw new Error('空闲阈值无效')
    this.thresholdMs = threshold
    this.createToken = options.createToken ?? randomUUID
  }

  /**
   * 在当前门控下采样输入并控制已启用伙伴；隐藏期间冻结空闲累计。
   * @returns 无返回值。
   */
  public sample(): void {
    if (this.disposed) return
    // 已确认需要唤醒的操作即使当前隐藏，也应在下一次采样时继续重试。
    this.retryPendingWake()
    // 失去可见性时保留先前采样点，恢复时才能识别期间的系统输入。
    if (!this.options.isAllowed()) {
      this.active = false
      return
    }
    const reading = this.read()
    if (!reading) {
      this.active = false
      return
    }
    // 引擎可能因手动交互或第三方取锁提前释放自动归属，不能永久沿用旧 token。
    for (const [petId, token] of this.owned) {
      if (!this.options.adapter.owns(petId, token)) this.owned.delete(petId)
    }
    const previous = this.previous
    const input = previous !== null && this.hasInput(previous, reading)
    if (input) {
      this.idleMs = 0
      this.wakeOwned()
    } else if (previous && this.active) {
      // 系统休眠或时钟倒退不能制造额外空闲时间。
      this.idleMs += Math.max(
        0,
        Math.min(reading.at - previous.at, (reading.seconds - previous.seconds) * 1000)
      )
    }
    this.previous = reading
    this.active = true
    if (input || this.idleMs < this.thresholdMs) return

    // 入睡前和引擎最终提交前都重新校验门控及系统输入。
    for (const petId of this.options.adapter.listEligibleIds()) {
      if (this.owned.has(petId) || this.pendingWake.has(petId)) continue
      const token = this.createToken()
      /**
       * 在引擎提交睡眠的同步时点重新检查门控与输入。
       * @returns 当前采样仍有效时为 true。
       */
      const allowed = (): boolean => {
        if (this.disposed || !this.active || !this.options.isAllowed()) return false
        const current = this.read()
        return !!current && !this.hasInput(reading, current)
      }
      if (allowed() && this.options.adapter.enter(petId, token, allowed))
        this.owned.set(petId, token)
    }
  }

  /**
   * 撤销本控制器的自动睡眠并重置采样，旧 token 不可用于后续代次。
   * @returns 无返回值。
   */
  public reset(): void {
    this.wakeOwned()
    this.previous = null
    this.active = false
    this.idleMs = 0
  }

  /**
   * 撤销已持有的自动睡眠并停止后续采样；重复调用会重试未完成的唤醒。
   * @returns 无返回值。
   */
  public dispose(): void {
    if (this.disposed) {
      this.retryPendingWake()
      return
    }
    this.reset()
    this.disposed = true
  }

  /**
   * 逐只重试失败的条件唤醒；销毁后也可在引擎释放前主动调用。
   * @returns 仍等待重试的伙伴数量。
   */
  public retryPendingWake(): number {
    for (const [petId, token] of this.pendingWake) {
      try {
        // true 表示已唤醒，false 表示引擎已不再持有该 token；两者都无需重试。
        this.options.adapter.wake(petId, token)
        this.pendingWake.delete(petId)
      } catch {
        // 单只失败保留原 token，其他伙伴仍继续处理。
      }
    }
    return this.pendingWake.size
  }

  /**
   * 获取有效的系统空闲与时钟；不可靠的采样不能推进状态。
   * @returns 有效采样或 null。
   */
  private read(): IdleReading | null {
    const seconds = this.options.readIdleSeconds()
    const at = this.options.nowMs()
    return Number.isFinite(seconds) && seconds >= 0 && Number.isFinite(at) ? { seconds, at } : null
  }

  /**
   * 检查输入是否改变空闲起点；允许系统整秒量化误差。
   * @param previous 上一次采样。
   * @param current 当前采样。
   * @returns 是否检测到新的用户输入。
   */
  private hasInput(previous: IdleReading, current: IdleReading): boolean {
    if (current.at < previous.at) return true
    const elapsed = current.at - previous.at
    return (
      current.seconds < previous.seconds ||
      (current.seconds === 0 && previous.seconds > 0) ||
      current.seconds * 1000 < previous.seconds * 1000 + elapsed - 1100
    )
  }

  /**
   * 只请求唤醒 token 仍匹配的自动睡眠，手动接管后的睡眠不会受影响。
   * @returns 无返回值。
   */
  private wakeOwned(): void {
    // 转入待唤醒集合，避免失败时丢失 token，也禁止其用于新的自动入睡。
    for (const [petId, token] of this.owned) this.pendingWake.set(petId, token)
    this.owned.clear()
    this.retryPendingWake()
  }
}
