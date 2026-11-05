import { app } from 'electron'
import path from 'node:path'
import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import { getZToolsRoot } from '../appData/appDataPaths'
import { isDevelopmentRuntime } from '../runtimeMode'
import { DshPetSpeechService } from './dshPetSpeechService'
import { createDshPetModelService, type DshPetFallbackAi } from './dshPetModelService'
import type { CompanionIdleAdapter } from './companionIdle'
import type {
  CompanionConfigLayer,
  CompanionConfigurationInput,
  CompanionConfigurationResult,
  CompanionConfigurationSnapshot,
  CompanionTodoChange
} from '../../../shared/desktopCompanionContracts'
import {
  DESKTOP_COMPANION_EDITABLE_LAYER_KEYS,
  DESKTOP_COMPANION_EDITABLE_PET_KEYS
} from '../../../shared/desktopCompanionEditable'

export interface FullPetInstance {
  autoSleep?: CompanionIdleAdapter
  canAutoSleep?(): boolean
  stop(): Promise<void>
  shutdown?(): Promise<void>
  openSettings(): void
  setSurfaceVisible(visible: boolean): void
  setPaused(paused: boolean): void
  setSuppressed(suppressed: boolean): void
  getConfiguration(): Promise<CompanionConfigurationSnapshot>
  saveConfiguration(input: CompanionConfigurationInput): Promise<CompanionConfigurationResult>
  restoreConfiguration(input: CompanionConfigurationInput): Promise<CompanionConfigurationResult>
  request(
    path: string,
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    body?: unknown
  ): Promise<unknown>
}

/** 引擎启动前的离线读取结果；layer 为上游合并后的主配置层。 */
interface OfflineConfigurationSnapshot {
  userPath: string
  userExists: boolean
  revision: string
  layer: CompanionConfigLayer
}

/** 引擎启动前的离线写入结果；冲突时不写盘且不提供新快照。 */
interface OfflineConfigurationWriteResult {
  ok: boolean
  code?: string
  error?: string
  snapshot?: CompanionConfigurationSnapshot
}

/** 启停与启动前配置共用同一运行时模块，后者仅在最新运行时中可用。 */
type RuntimeModule = {
  start(options: Record<string, unknown>): Promise<FullPetInstance>
  readUserConfiguration?(options: {
    root: string
    home: string
  }): Promise<OfflineConfigurationSnapshot>
  writeUserConfiguration?(options: {
    root: string
    home: string
    value: CompanionConfigLayer
    expectedRevision: string
  }): Promise<OfflineConfigurationWriteResult>
}

type RuntimeLoader = () => RuntimeModule

/** 启动前配置门面；只暴露基线需要的读取、主层写入与用户路径查询。 */
export interface CompanionOfflineConfiguration {
  getConfiguration(): Promise<CompanionConfigurationSnapshot>
  saveConfiguration(input: CompanionConfigurationInput): Promise<CompanionConfigurationResult>
  request(requestPath: string): Promise<unknown>
}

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
  private modelService: DshPetFallbackAi | null = null
  /** 跨服务重启保留的待办订阅方；事件只来自已成功落盘的写入。 */
  private readonly todoListeners = new Set<(change: CompanionTodoChange) => void>()

  /**
   * 提供当前服务的睡眠适配器，隐藏时仍可条件唤醒已有睡眠。
   * @returns 当前实例适配器或服务未运行时的 null。
   */
  public getAutoSleepAdapter(): CompanionIdleAdapter | null {
    return this.desired ? (this.instance?.autoSleep ?? null) : null
  }

  /**
   * 判断服务当前是否允许发起新的自动睡眠。
   * @returns 已显示且没有暂停或抑制时为 true。
   */
  public canAutoSleep(): boolean {
    return (
      this.visible &&
      !this.paused &&
      !this.suppressed &&
      !!this.getAutoSleepAdapter() &&
      this.instance?.canAutoSleep?.() === true
    )
  }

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
   * 解析引擎资源目录；开发与打包路径必须与启动链路保持一致。
   * @returns 资源根目录绝对路径。
   */
  private resourcesPath(): string {
    return isDevelopmentRuntime()
      ? path.join(app.getAppPath(), 'resources')
      : path.join(process.resourcesPath, 'app.asar.unpacked', 'resources')
  }

  /**
   * 返回引擎资源根与 CAI 隔离数据根。
   * @returns 启动与启动前配置共用的路径。
   */
  private runtimeLayout(): { root: string; home: string } {
    return {
      root: path.join(this.resourcesPath(), 'dsh-pet'),
      home: path.join(getZToolsRoot(), 'desktop-pet')
    }
  }

  /**
   * 加载 cjs 运行时；测试装配器优先于真实资源。
   * @returns 运行时模块。
   * @throws 资源缺失或模块加载失败时抛错。
   */
  private loadRuntime(): RuntimeModule {
    if (this.loader) return this.loader()
    return createRequire(__filename)(
      path.join(this.resourcesPath(), 'dsh-pet-cai.cjs')
    ) as RuntimeModule
  }

  /**
   * 打开引擎启动前的配置门面；读取与写入复用引擎同一存储队列。
   * 该门面不创建引擎、不启动轮询，只读写显式基线所需的配置层。
   * @returns 支持读取、主层写入与用户路径查询的门面。
   * @throws 运行时缺少离线入口、读取失败或入口参数无效时拒绝。
   */
  public async openOfflineConfiguration(): Promise<CompanionOfflineConfiguration> {
    await this.queue
    const runtime = this.loadRuntime()
    if (
      typeof runtime.readUserConfiguration !== 'function' ||
      typeof runtime.writeUserConfiguration !== 'function'
    )
      throw new Error('桌面伙伴运行时缺少启动前配置入口')
    const layout = this.runtimeLayout()
    const initial = await runtime.readUserConfiguration(layout)
    return {
      /**
       * 重新读取当前合并主层，供 pending 重试时校验。
       * @returns 主层快照与稳定版本。
       * @throws 读取失败时拒绝。
       */
      getConfiguration: async () => {
        const snapshot = await runtime.readUserConfiguration!(layout)
        return { revision: snapshot.revision, config: { main: snapshot.layer } }
      },
      /**
       * 原子写入主层；版本不一致时返回冲突而不覆盖。
       * @param input 完整主层与读取时的版本。
       * @returns 写入成功后的快照或冲突结果。
       * @throws 非主层、运行时写入失败或缺少回读快照时拒绝。
       */
      saveConfiguration: async (input) => {
        if (input.entry !== 'main') throw new Error('启动前只允许写入主配置层')
        const result = await runtime.writeUserConfiguration!({
          ...layout,
          value: input.value,
          expectedRevision: input.revision
        })
        if (!result.ok)
          return {
            ok: false,
            code: result.code ?? 'save-failed',
            error: result.error ?? '伙伴配置保存失败',
            snapshot: result.snapshot
          }
        if (!result.snapshot) throw new Error('伙伴配置写入后缺少快照')
        return { ok: true, snapshot: result.snapshot }
      },
      /**
       * 只回答用户配置文件位置；启动前其他引擎路由不可用。
       * @param requestPath 相对宠物路由路径。
       * @returns /config/meta 的用户配置文件路径。
       * @throws 请求路径不是 /config/meta 时抛错。
       */
      request: async (requestPath: string) => {
        if (requestPath !== '/config/meta') throw new Error(`启动前不支持请求路径：${requestPath}`)
        return { user: initial.userPath }
      }
    }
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
          const runtime = this.loadRuntime()
          const home = this.runtimeLayout().home
          // 旧模型尚未显式迁入时保留原配置，交由上游安全读取并继续使用。
          const instance = await runtime.start({
            root: this.runtimeLayout().root,
            home,
            // cjs 不能直接引用 TS，白名单在此注入，两侧只共用一份定义。
            editableKeys: {
              layerKeys: [...DESKTOP_COMPANION_EDITABLE_LAYER_KEYS],
              petKeys: [...DESKTOP_COMPANION_EDITABLE_PET_KEYS]
            },
            speech: new DshPetSpeechService(),
            initialSurfaceVisible: false,
            createTray: false,
            onDrop: this.onDrop,
            onHide: this.onHide,
            wrapModel: (
              fallback: Parameters<typeof createDshPetModelService>[0]['fallback'],
              imagePath: (id: string) => string | undefined
            ) => {
              const service = createDshPetModelService({ fallback, imagePath })
              this.modelService = service
              return service
            },
            // 上游每次原子落盘后回调；只转发给当前订阅方，不反向触发任何写入。
            onTodosChanged: (change: CompanionTodoChange) => {
              for (const listener of [...this.todoListeners]) {
                try {
                  listener(change)
                } catch {
                  // 单个订阅方失败不能影响桌宠服务或其他订阅方。
                }
              }
            }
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
   * 订阅待办变更；服务尚未启动或之后重启都不会丢失订阅。
   * @param listener 收到完整快照的回调。
   * @returns 取消订阅函数（幂等）。
   */
  public subscribeCompanionTodos(listener: (change: CompanionTodoChange) => void): () => void {
    this.todoListeners.add(listener)
    return () => {
      this.todoListeners.delete(listener)
    }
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
      this.modelService = null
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
   * 用本地快照恢复已读取版本对应的配置层。
   * @param input 恢复层与读取时的版本。
   * @returns 恢复或冲突结果。
   * @throws 服务未启动、参数或不支持恢复时拒绝。
   */
  public async restoreConfiguration(
    input: CompanionConfigurationInput
  ): Promise<CompanionConfigurationResult> {
    await this.queue
    if (!this.instance) throw new Error(this.failure || '请先启动桌宠服务')
    return this.instance.restoreConfiguration(input)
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

  /**
   * 获取运行时绑定的模型服务门面。
   * @returns 活跃模型服务门面，未启动时为 null。
   */
  public getModelService(): DshPetFallbackAi | null {
    return this.modelService
  }

  /**
   * 读取首选伙伴标识；离线配置不可用时回落至默认标识。
   * @returns 伙伴标识。
   */
  public async getDefaultPetId(): Promise<string> {
    try {
      const config = await this.openOfflineConfiguration()
      const snapshot = await config.getConfiguration()
      const pets = snapshot.config.main?.pets
      if (Array.isArray(pets) && pets.length > 0 && typeof pets[0]?.id === 'string' && pets[0].id) {
        return pets[0].id
      }
    } catch {
      // 离线读取失败时回落到默认标识
    }
    return 'dsh-pet-default'
  }

  /**
   * 获取指定伙伴的对话人设提示词。
   * @param petId 伙伴标识。
   * @returns 人设提示词。
   */
  public async getPetPersona(petId?: string): Promise<string> {
    const defaultPrompt =
      '你是桌面伙伴蓝色大肥鱼，温暖、轻松、有一点幽默。使用中文简短回应，通常一到三句话。只根据用户提供的内容交流，不执行工具，不假装操作。'
    try {
      const config = await this.openOfflineConfiguration()
      const snapshot = await config.getConfiguration()
      const main = snapshot.config.main as Record<string, unknown> | undefined
      if (main) {
        const pets = Array.isArray(main.pets) ? (main.pets as Array<Record<string, unknown>>) : []
        const found = petId ? pets.find((p) => p.id === petId) : pets[0]
        if (found && typeof found.whisperPrompt === 'string' && found.whisperPrompt.trim()) {
          return found.whisperPrompt.trim()
        }
        if (typeof main.whisperPrompt === 'string' && main.whisperPrompt.trim()) {
          return main.whisperPrompt.trim()
        }
      }
    } catch {
      // 离线配置读取失败降级到兜底人设
    }
    return defaultPrompt
  }

  /**
   * 将完成的一轮对话持久化追加至该伙伴的历史记忆。
   * @param petId 伙伴标识。
   * @param userText 用户正文。
   * @param assistantText 助手回复正文。
   * @returns 追加写入完成的 Promise。
   */
  public async appendChatTurn(
    petId: string,
    userText: string,
    assistantText: string
  ): Promise<void> {
    const memoryPath = path.join(this.runtimeLayout().home, 'dsh-pet', 'memory.json')
    // 确保父目录存在，防止写入阶段因目录缺失失败
    await fs.mkdir(path.dirname(memoryPath), { recursive: true })
    let mem: Record<
      string,
      Record<string, { messages: Array<{ role: string; content: string; ts: number }> }>
    > = {}
    try {
      const raw = await fs.readFile(memoryPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        mem = parsed as Record<
          string,
          Record<string, { messages: Array<{ role: string; content: string; ts: number }> }>
        >
      }
    } catch {
      mem = {}
    }
    const entry = 'main'
    if (!mem[entry] || typeof mem[entry] !== 'object' || Array.isArray(mem[entry])) {
      mem[entry] = {}
    }
    if (
      !mem[entry][petId] ||
      typeof mem[entry][petId] !== 'object' ||
      Array.isArray(mem[entry][petId])
    ) {
      mem[entry][petId] = { messages: [] }
    }
    if (!Array.isArray(mem[entry][petId].messages)) {
      mem[entry][petId].messages = []
    }
    const now = Date.now()
    mem[entry][petId].messages.push({ role: 'user', content: userText, ts: now })
    mem[entry][petId].messages.push({ role: 'assistant', content: assistantText, ts: now })
    // 保留最多 200 轮（400 条），防止历史无限膨胀
    if (mem[entry][petId].messages.length > 400) {
      mem[entry][petId].messages = mem[entry][petId].messages.slice(-400)
    }
    const tempPath = `${memoryPath}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await fs.writeFile(tempPath, JSON.stringify(mem, null, 2), 'utf8')
    await fs.rename(tempPath, memoryPath)
  }

  /**
   * 读取指定伙伴的最近对话消息。
   * @param petId 伙伴标识。
   * @param rounds 读取轮数（默认 200）。
   * @returns 历史消息数组。
   */
  public async readChatMessages(
    petId: string,
    rounds = 200
  ): Promise<Array<{ role: 'user' | 'assistant'; content: string; ts: number }>> {
    if (this.instance) {
      try {
        const res = (await this.request(
          `/chat?pet=${encodeURIComponent(petId)}&rounds=${rounds}`
        )) as {
          ok?: boolean
          messages?: Array<{ role: 'user' | 'assistant'; content: string; ts: number }>
        }
        if (res && res.ok && Array.isArray(res.messages)) {
          return res.messages
        }
      } catch {
        // 请求失败回落到磁盘文件直读
      }
    }
    const memoryPath = path.join(this.runtimeLayout().home, 'dsh-pet', 'memory.json')
    try {
      const raw = await fs.readFile(memoryPath, 'utf8')
      const mem = JSON.parse(raw)
      const list = mem?.main?.[petId]?.messages
      if (Array.isArray(list)) {
        const sliceCount = rounds > 0 ? rounds * 2 : list.length
        return list.slice(-sliceCount)
      }
    } catch {
      // 记忆文件不存在或损坏返回空数组
    }
    return []
  }

  /**
   * 清空指定伙伴的全部历史对话记录。
   * @param petId 伙伴标识。
   * @returns 清空完成的 Promise。
   */
  public async clearChatMessages(petId: string): Promise<void> {
    if (this.instance) {
      try {
        await this.request(`/chat?pet=${encodeURIComponent(petId)}`, 'DELETE')
        return
      } catch {
        // 请求失败回落到磁盘清空
      }
    }
    const memoryPath = path.join(this.runtimeLayout().home, 'dsh-pet', 'memory.json')
    try {
      const raw = await fs.readFile(memoryPath, 'utf8')
      const mem = JSON.parse(raw)
      if (mem?.main?.[petId]) {
        mem.main[petId].messages = []
        await fs.writeFile(memoryPath, JSON.stringify(mem, null, 2), 'utf8')
      }
    } catch {
      // 记忆文件不存在时无需清理
    }
  }
}
