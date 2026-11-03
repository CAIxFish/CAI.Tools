const HEAD_LEFT = 56
const HEAD_RIGHT = 151
const HEAD_TOP = 116
const HEAD_BOTTOM = 155
const MIN_LEG_DISTANCE = 22
const MIN_DURATION_MS = 400
const MAX_DURATION_MS = 1800
const MAX_SAMPLE_GAP_MS = 250
const COOLDOWN_MS = 8000

export interface PetHeadRegion {
  left: number
  right: number
  top: number
  bottom: number
}

const DEFAULT_HEAD: PetHeadRegion = {
  left: HEAD_LEFT,
  right: HEAD_RIGHT,
  top: HEAD_TOP,
  bottom: HEAD_BOTTOM
}

// dsh 完整 16:9 画幅按比例归一到识别器坐标；头部位置独立于内置图集。
export const DSH_PET_HEAD: PetHeadRegion = { left: 68, right: 130, top: 28, bottom: 115 }

/** 识别归一舞台头部区域内的连续横向抚摸；透明像素资格由调用方提供。 */
export class PetStrokeRecognizer {
  private startedAt: number | undefined
  private lastSampleAt: number | undefined
  private extremeX = 0
  private direction = 0
  private legs = 0
  private cooldownUntil = Number.NEGATIVE_INFINITY

  /**
   * 接收一次 192×256 归一舞台坐标采样，完成有效抚摸时仅触发一次。
   * @param x 归一舞台横坐标，不能直接传入缩放后的屏幕坐标。
   * @param y 归一舞台纵坐标。
   * @param now 调用方提供的毫秒时间，同一手势中必须单调不减。
   * @param eligible 调用方完成 alpha 命中及运行状态校验后的资格。
   * @param head 当前角色在同一舞台坐标中的头部区域，省略时使用原内置角色。
   * @returns 当前采样是否完成三段有效横向运动并进入冷却。
   */
  public sample(
    x: number,
    y: number,
    now: number,
    eligible: boolean,
    head: PetHeadRegion = DEFAULT_HEAD
  ): boolean {
    // 非法输入和离开可交互头部只中断手势，不能取消已有冷却。
    if (
      !eligible ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(now) ||
      x < head.left ||
      x > head.right ||
      y < head.top ||
      y > head.bottom ||
      (this.lastSampleAt !== undefined && now < this.lastSampleAt)
    ) {
      this.clearPattern()
      return false
    }

    // 冷却期间不保存任何运动，期限过后必须重新开始完整手势。
    if (now < this.cooldownUntil) {
      this.clearPattern()
      return false
    }

    // 采样中断或手势超时后，以当前合法采样作为下一段新手势的起点。
    if (
      this.startedAt === undefined ||
      this.lastSampleAt === undefined ||
      now - this.lastSampleAt > MAX_SAMPLE_GAP_MS ||
      now - this.startedAt > MAX_DURATION_MS
    ) {
      this.clearPattern()
      this.startedAt = now
      this.lastSampleAt = now
      this.extremeX = x
      return false
    }
    this.lastSampleAt = now

    // 反向移动达到阈值才确认换向，避免把鼠标抖动累计为有效横移。
    const displacement = x - this.extremeX
    if (this.direction === 0) {
      if (Math.abs(displacement) >= MIN_LEG_DISTANCE) {
        this.direction = Math.sign(displacement)
        this.extremeX = x
        this.legs = 1
      }
    } else if (displacement * this.direction > 0) {
      this.extremeX = x
    } else if (Math.abs(displacement) >= MIN_LEG_DISTANCE) {
      this.direction = -this.direction
      this.extremeX = x
      this.legs += 1
    }

    if (this.legs < 3) return false

    // 过快完成也必须丢弃，不能停在终点等待时间满足后触发。
    const duration = now - this.startedAt
    this.clearPattern()
    if (duration < MIN_DURATION_MS) return false

    this.cooldownUntil = now + COOLDOWN_MS
    return true
  }

  /**
   * 在窗口销毁时释放所有识别状态，包括冷却；普通中断应传入无资格采样。
   * @returns 无返回值。
   */
  public reset(): void {
    // 销毁边界允许下一次窗口会话从完整初始状态开始。
    this.clearPattern()
    this.cooldownUntil = Number.NEGATIVE_INFINITY
  }

  /**
   * 丢弃未完成手势，保留已触发的冷却期限。
   * @returns 无返回值。
   */
  private clearPattern(): void {
    // 无采样时间意味着下一次合法采样必须建立新手势起点。
    this.startedAt = undefined
    this.lastSampleAt = undefined
    this.extremeX = 0
    this.direction = 0
    this.legs = 0
  }
}
