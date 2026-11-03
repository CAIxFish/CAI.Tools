import { app } from 'electron'
import path from 'node:path'
import { createRequire } from 'node:module'
import { getZToolsRoot } from '../appData/appDataPaths'
import { DshPetSpeechService } from './dshPetSpeechService'
import { createDshPetModelService } from './dshPetModelService'

interface FullPetInstance {
  stop(): Promise<void>
  openSettings(): void
  setPaused(paused: boolean): void
}

/** 管理完整桌宠的串行生命周期，迟到的启动不能跨越关闭或角色切换。 */
export class DshPetRuntime {
  private instance: FullPetInstance | null = null
  private queue: Promise<void> = Promise.resolve()
  private desired = false
  private paused = false
  private failure: string | null = null

  /**
   * 接收宿主已有的文件投递能力。
   * @param onDrop 经沙箱 preload 提取真实路径后的交付器。
   * @param onHide 关闭桌宠并保存显示开关的处理器。
   * @returns 新的完整桌宠运行时。
   */
  constructor(
    private readonly onDrop?: (files: unknown) => Promise<void>,
    private readonly onHide?: () => Promise<unknown>
  ) {}

  /**
   * 按最新偏好串行启动或关闭完整桌宠。
   * @param enabled 当前角色和可见性是否允许运行。
   * @param paused 是否暂停动画。
   * @returns 状态切换完成的 Promise。
   */
  public update(enabled: boolean, paused = false): Promise<void> {
    this.desired = enabled
    this.paused = paused
    // 上一次失败不能阻断后续重试；每一步均重新读取最新目标状态。
    this.queue = this.queue
      .catch(() => undefined)
      .then(async () => {
        if (!this.desired) {
          const old = this.instance
          this.instance = null
          await old?.stop()
          return
        }
        if (!this.instance) {
          try {
            const resources = app.isPackaged
              ? path.join(process.resourcesPath, 'app.asar.unpacked', 'resources')
              : path.join(app.getAppPath(), 'resources')
            const runtime = createRequire(__filename)(path.join(resources, 'dsh-pet-cai.cjs'))
            this.instance = await runtime.start({
              root: path.join(resources, 'dsh-pet'),
              home: path.join(getZToolsRoot(), 'desktop-pet'),
              speech: new DshPetSpeechService(),
              onDrop: this.onDrop,
              onHide: this.onHide,
              wrapModel: (
                fallback: Parameters<typeof createDshPetModelService>[0]['fallback'],
                imagePath: (id: string) => string | undefined
              ) => createDshPetModelService({ fallback, imagePath })
            })
            this.failure = null
          } catch (error) {
            this.failure = error instanceof Error ? error.message : String(error)
            console.error('[desktop-pet] 完整桌宠启动失败', this.failure)
            throw error
          }
        }
        // 启动期间可能收到关闭；先完成清理，再允许后续队列继续。
        if (!this.desired) {
          const old = this.instance
          this.instance = null
          await old?.stop()
        } else this.instance?.setPaused(this.paused)
      })
    return this.queue
  }

  /**
   * 打开完整配置界面；等待正在进行的启动，失败时向调用方报告。
   * @returns 设置界面打开后的 Promise。
   * @throws 未启用或启动失败时抛错。
   */
  public async openSettings(): Promise<void> {
    await this.queue
    if (!this.instance) throw new Error(this.failure || '请先启用蓝色大肥鱼')
    this.instance.openSettings()
  }
}
