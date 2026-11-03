import { app } from 'electron'
import path from 'node:path'
import { createRequire } from 'node:module'
import { getZToolsRoot } from '../appData/appDataPaths'
import { DshPetSpeechService } from './dshPetSpeechService'
import { createDshPetModelService } from './dshPetModelService'
import type {
  CompanionConfigurationInput,
  CompanionConfigurationResult,
  CompanionConfigurationSnapshot
} from '../../../shared/desktopCompanionContracts'

export interface FullPetInstance {
  stop(): Promise<void>
  shutdown?(): Promise<void>
  openSettings(): void
  setSurfaceVisible(visible: boolean): void
  setPaused(paused: boolean): void
  setSuppressed(suppressed: boolean): void
  getConfiguration(): Promise<CompanionConfigurationSnapshot>
  saveConfiguration(input: CompanionConfigurationInput): Promise<CompanionConfigurationResult>
  request(
    path: string,
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    body?: unknown
  ): Promise<unknown>
}

type RuntimeLoader = () => { start(options: Record<string, unknown>): Promise<FullPetInstance> }

/** 管理后台服务与透明显示的独立生命周期。 */
export class DshPetRuntime {
  private instance: FullPetInstance | null = null
  private queue: Promise<void> = Promise.resolve()
  private desired = false
  private visible = false
  private paused = false
  private suppressed = false
  private generation = 0
  private failure: string | null = null

  /**
   * 接收宿主动作与可选的测试装配器。
   * @param onDrop 真实文件路径交付器。
   * @param onHide 保存隐藏偏好的处理器。
   * @param loader 可选运行时装配器。
   * @returns 新的运行时。
   */
  constructor(
    private readonly onDrop?: (files: unknown) => Promise<void>,
    private readonly onHide?: () => Promise<unknown>,
    private readonly loader?: RuntimeLoader
  ) {}

  /**
   * 串行状态切换，前次失败不毒化后续操作。
   * @param operation 当前状态操作。
   * @returns 当前操作完成的 Promise。
   */
  private enqueue(operation: () => Promise<void>): Promise<void> {
    this.queue = this.queue.catch(() => undefined).then(operation)
    return this.queue
  }

  /**
   * 启动后台服务，不隐式修改显示意图。
   * @returns 服务就绪的 Promise。
   * @throws 资源加载或初始化失败时拒绝。
   */
  public startService(): Promise<void> {
    this.desired = true
    const generation = this.generation
    return this.enqueue(async () => {
      if (!this.desired || generation !== this.generation) return
      if (!this.instance) {
        try {
          const resources = app.isPackaged
            ? path.join(process.resourcesPath, 'app.asar.unpacked', 'resources')
            : path.join(app.getAppPath(), 'resources')
          const runtime =
            this.loader?.() ?? createRequire(__filename)(path.join(resources, 'dsh-pet-cai.cjs'))
          const instance = await runtime.start({
            root: path.join(resources, 'dsh-pet'),
            home: path.join(getZToolsRoot(), 'desktop-pet'),
            speech: new DshPetSpeechService(),
            initialSurfaceVisible: false,
            createTray: false,
            onDrop: this.onDrop,
            onHide: this.onHide,
            wrapModel: (
              fallback: Parameters<typeof createDshPetModelService>[0]['fallback'],
              imagePath: (id: string) => string | undefined
            ) => createDshPetModelService({ fallback, imagePath })
          })
          // 关闭立即废止启动代次，后续重启不得接收这个迟到实例。
          if (!this.desired || generation !== this.generation) {
            await (instance.shutdown?.() ?? instance.stop())
            return
          }
          this.instance = instance
          this.failure = null
        } catch (error) {
          this.failure = error instanceof Error ? error.message : String(error)
          throw error
        }
      }
      this.applyState()
    })
  }

  /**
   * 同步交付最新状态，避免 await 间隙重放过期意图。
   * @returns 无返回值。
   * @throws 窗口状态切换失败时抛错。
   */
  private applyState(): void {
    const instance = this.instance
    if (!instance) return
    instance.setPaused(this.paused)
    instance.setSurfaceVisible(this.visible && !this.suppressed && this.desired)
    instance.setSuppressed(this.suppressed)
  }

  /**
   * 保存显示偏好并同步已启动的服务，不隐式启动。
   * @param visible 是否显示透明窗口。
   * @returns 状态交付完成的 Promise。
   */
  public setSurfaceVisible(visible: boolean): Promise<void> {
    this.visible = visible
    return this.enqueue(async () => this.applyState())
  }

  /**
   * 保存动画和自主调度暂停偏好。
   * @param paused 是否暂停。
   * @returns 状态交付完成的 Promise。
   */
  public setPaused(paused: boolean): Promise<void> {
    this.paused = paused
    return this.enqueue(async () => this.applyState())
  }

  /**
   * 保存锁屏或系统挂起抑制状态。
   * @param suppressed 是否抑制。
   * @returns 状态交付完成的 Promise。
   */
  public setSuppressed(suppressed: boolean): Promise<void> {
    this.suppressed = suppressed
    return this.enqueue(async () => this.applyState())
  }

  /**
   * 真正关闭服务，清理一次并使迟到启动失效，允许之后显式重启。
   * @returns 清理完成的 Promise。
   */
  public shutdown(): Promise<void> {
    this.desired = false
    this.visible = false
    this.generation += 1
    return this.enqueue(async () => {
      const instance = this.instance
      this.instance = null
      if (instance) await (instance.shutdown?.() ?? instance.stop())
    })
  }

  /**
   * 兼容旧角色开关；关闭仍代表真正停服。
   * @param enabled 是否启动并显示。
   * @param paused 是否暂停。
   * @returns 状态切换完成的 Promise。
   */
  public update(enabled: boolean, paused = false): Promise<void> {
    this.visible = enabled
    this.paused = paused
    return enabled ? this.startService() : this.shutdown()
  }

  /**
   * 打开兼容功能页，不要求透明窗口可见。
   * @returns 打开安排完成的 Promise。
   * @throws 服务未启动或初始化失败时拒绝。
   */
  public async openSettings(): Promise<void> {
    await this.queue
    if (!this.instance) throw new Error(this.failure || '请先启动桌宠服务')
    this.instance.openSettings()
  }

  /**
   * 读取后台配置门面的原子快照。
   * @returns 配置及稳定版本。
   * @throws 服务未启动或读取失败时拒绝。
   */
  public async getConfiguration(): Promise<CompanionConfigurationSnapshot> {
    await this.queue
    if (!this.instance) throw new Error(this.failure || '请先启动桌宠服务')
    return this.instance.getConfiguration()
  }

  /**
   * 保存版本化草稿，持久化不占用生命周期队列。
   * @param input 当前层完整配置及读取版本。
   * @returns 保存或冲突结果。
   * @throws 服务未启动、参数或存储失败时拒绝。
   */
  public async saveConfiguration(
    input: CompanionConfigurationInput
  ): Promise<CompanionConfigurationResult> {
    await this.queue
    if (!this.instance) throw new Error(this.failure || '请先启动桌宠服务')
    return this.instance.saveConfiguration(input)
  }

  /**
   * 在主进程内使用固定本机服务的已知相对端点。
   * @param requestPath 相对宠物路由的路径。
   * @param method HTTP 方法。
   * @param body 可选 JSON 请求体。
   * @returns 已解码响应。
   * @throws 服务未启动或请求失败时拒绝。
   */
  public async request(
    requestPath: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'GET',
    body?: unknown
  ): Promise<unknown> {
    await this.queue
    if (!this.instance) throw new Error(this.failure || '请先启动桌宠服务')
    return this.instance.request(requestPath, method, body)
  }
}
