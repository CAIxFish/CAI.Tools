import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { DshPluginCommandInfo } from '../../../shared/dshPluginTypes'
import type { DshPluginHttpHost } from './httpHost'

/**
 * 宿主向 DeepSeek 插件暴露的日志接口（同时支持直接调用与按子作用域派发）。
 */
export interface DshLogger {
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
  debug(...args: unknown[]): void
}

/**
 * DeepSeek 插件命令注册描述。
 */
export interface DshCommandRegistration {
  name: string
  description?: string
  handler?: (args?: unknown) => unknown | Promise<unknown>
}

/**
 * 宿主提供给插件的默认模型与 LLM 桥接接口。
 */
export interface DshLlmBridge {
  currentSelection(): { provider: string; model: string }
  isReady(): boolean
  listProviders(): Array<{ id: string; name: string }>
  listModels(): Array<{ id: string; providerId: string; providerLabel: string; modelId: string }>
  complete(options: {
    model?: string
    messages: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string }>
    temperature?: number
    maxTokens?: number
    signal?: AbortSignal
  }): Promise<{ content: string; reasoningContent?: string; model: string }>
  stream(options: {
    model?: string
    messages: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string }>
    temperature?: number
    maxTokens?: number
    signal?: AbortSignal
  }): AsyncIterable<{ type: 'text' | 'reasoning'; text: string }>
}

/**
 * 插件隔离凭据服务抽象，密钥仅在设备库加密存储。
 */
export interface DshCredentialService {
  resolve(key: string): Promise<string | undefined>
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<boolean>
}

/**
 * 创建标准 DeepSeek Harness 插件宿主上下文的参数。
 */
export interface CreateDshHostContextOptions {
  pluginId: string
  pluginName: string
  dataRoot: string
  httpHost: DshPluginHttpHost
  llmBridge: DshLlmBridge
  credentials: DshCredentialService
}

/**
 * 已装配好的插件运行时上下文及清理句柄。
 */
export interface DshPluginHostRuntimeContext {
  ctx: Record<string, unknown>
  failures: string[]
  listCommands(): DshPluginCommandInfo[]
  invokeCommand(name: string, args?: unknown): Promise<unknown>
  dispose(): Promise<void>
}

/**
 * 为指定插件创建前缀化控制台日志器，支持 `ctx.logger('sub')` 与 `ctx.logger.info(...)` 两种 Cordis 用法。
 * @param pluginName 插件名称。
 * @returns 可调用且带标准日志方法的日志器函数。
 */
function createScopedLogger(pluginName: string): ((scope?: string) => DshLogger) & DshLogger {
  const make = (scope?: string): DshLogger => {
    const tag = scope ? `[DSH:${pluginName}:${scope}]` : `[DSH:${pluginName}]`
    return {
      info: (...args: unknown[]) => console.info(tag, ...args),
      warn: (...args: unknown[]) => console.warn(tag, ...args),
      error: (...args: unknown[]) => console.error(tag, ...args),
      debug: (...args: unknown[]) => console.debug(tag, ...args)
    }
  }

  const root = make()
  const callable = ((scope?: string) => make(scope)) as ((scope?: string) => DshLogger) & DshLogger
  callable.info = root.info
  callable.warn = root.warn
  callable.error = root.error
  callable.debug = root.debug
  return callable
}

/**
 * 构造兼容标准 DeepSeek Harness (Cordis) 规范的宿主上下文实例。
 * @param options 上下文装配参数。
 * @returns 包含 Cordis `ctx`、命令调度器和 LIFO 释放方法的运行时句柄。
 */
export function createDshHostContext(
  options: CreateDshHostContextOptions
): DshPluginHostRuntimeContext {
  const { pluginId, pluginName, dataRoot, httpHost, llmBridge, credentials } = options
  const logger = createScopedLogger(pluginName)
  const emitter = new EventEmitter()
  const services = new Map<string, unknown>()
  const disposers: Array<() => unknown> = []
  const failures: string[] = []
  const commands = new Map<
    string,
    { description: string; handler?: (args?: unknown) => unknown | Promise<unknown> }
  >()
  let disposed = false

  // 为每个插件分配独立的数据、配置与缓存目录，严禁回退读取 ~/.dsh。
  const safeFolder = pluginId.replace(/[^A-Za-z0-9._-]/g, '_')
  const pluginHomeRoot = path.join(dataRoot, 'dsh-plugins', safeFolder)
  const homePaths = {
    home: pluginHomeRoot,
    dataDir: path.join(pluginHomeRoot, 'data'),
    cacheDir: path.join(pluginHomeRoot, 'cache'),
    configDir: path.join(pluginHomeRoot, 'config')
  }
  for (const dir of Object.values(homePaths)) {
    mkdirSync(dir, { recursive: true })
  }

  const webServer = {
    get port(): number {
      return httpHost.getPort()
    },
    /**
     * 为插件注册受鉴权保护的本机回环 HTTP 路由。
     * @param spec 路由匹配方式、路径与处理回调。
     * @returns 取消该路由注册的清理函数。
     */
    register(spec: {
      kind?: string
      path: string
      handler: (
        req: import('node:http').IncomingMessage,
        res: import('node:http').ServerResponse
      ) => unknown
    }): () => void {
      const unregister = httpHost.registerRoute(pluginId, spec)
      disposers.push(unregister)
      return unregister
    }
  }

  const connection = {
    /**
     * 为本地 HTTP 地址追加当前会话访问令牌。
     * @param baseUrl 原始地址。
     * @returns 带鉴权参数的完整 URL。
     */
    authenticatedUrl(baseUrl: string): string {
      return httpHost.authenticatedUrl(baseUrl)
    }
  }

  const commandRegistry = {
    /**
     * 注册插件斜杠命令，并在插件停用时自动注销。
     * @param spec 命令定义（字符串或对象）。
     * @param handler 可选命令执行函数。
     * @returns 注销该命令的清理函数。
     */
    register(
      spec: string | DshCommandRegistration,
      handler?: (args?: unknown) => unknown | Promise<unknown>
    ): () => void {
      const normalized: DshCommandRegistration =
        typeof spec === 'string' ? { name: spec, handler } : spec
      const cmdName = String(normalized?.name || '').trim()
      if (!cmdName) {
        throw new Error('命令名称不能为空')
      }
      commands.set(cmdName, {
        description: typeof normalized.description === 'string' ? normalized.description : '',
        handler: normalized.handler ?? handler
      })
      const cleanup = () => {
        commands.delete(cmdName)
      }
      disposers.push(cleanup)
      return cleanup
    }
  }

  const agentDefaultModel = {
    /**
     * 返回当前 CAI 默认激活的模型选择信息。
     * @returns 供应商与模型标识。
     */
    currentSelection: () => llmBridge.currentSelection()
  }

  const ctx: Record<string, unknown> = {
    logger,
    webServer,
    connection,
    homePaths,
    commands: commandRegistry,
    agentDefaultModel,
    llm: llmBridge,
    credentials,

    /**
     * 执行副作用并在插件停用时按后进先出顺序清理；单项异常只记录不拖垮其余能力。
     * @param fn 返回可选清理函数的初始化回调。
     * @returns 回调返回的结果或 undefined。
     */
    effect(fn: () => unknown): unknown {
      if (disposed) return undefined
      try {
        const result = fn()
        if (typeof result === 'function') {
          disposers.push(result as () => unknown)
        }
        return result
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failures.push(message)
        logger.error('effect 执行失败（已隔离）:', message)
        return undefined
      }
    },

    /**
     * 向当前插件上下文提供命名服务。
     * @param name 服务名称。
     * @param value 服务实例。
     * @returns 注销该服务的清理函数。
     */
    provide(name: string, value: unknown): () => void {
      services.set(name, value)
      const cleanup = () => {
        if (services.get(name) === value) {
          services.delete(name)
        }
      }
      disposers.push(cleanup)
      return cleanup
    },

    /**
     * 按服务名称解析已提供服务或宿主内置基础能力。
     * @param name 服务名称。
     * @returns 服务实例或 undefined。
     */
    get(name: string): unknown {
      if (services.has(name)) {
        return services.get(name)
      }
      return ctx[name]
    },

    /**
     * 兼容 Cordis `ctx.inject(deps, callback)` 注入语义。
     * @param deps 依赖服务名数组或映射。
     * @param callback 依赖就绪后执行的回调。
     * @returns 清理或回调返回值。
     */
    inject(
      deps: string[] | Record<string, unknown>,
      callback: (ctx: Record<string, unknown>) => unknown
    ): unknown {
      const requiredNames = Array.isArray(deps)
        ? deps
        : Object.entries(deps)
            .filter(
              ([, cfg]) => cfg !== false && (cfg as { required?: boolean })?.required !== false
            )
            .map(([key]) => key)
      const missing = requiredNames.filter(
        (dep) =>
          ctx.get instanceof Function && (ctx.get as (k: string) => unknown)(dep) === undefined
      )
      if (missing.length > 0) {
        const msg = `缺少依赖服务: ${missing.join(', ')}`
        failures.push(msg)
        logger.warn(msg)
        return undefined
      }
      return (ctx.effect as (fn: () => unknown) => unknown)(() => callback(ctx))
    },

    /**
     * 订阅作用域内事件并在上下文销毁时自动退订。
     * @param event 事件名称。
     * @param listener 监听回调。
     * @returns 取消订阅函数。
     */
    on(event: string, listener: (...args: unknown[]) => void): () => void {
      emitter.on(event, listener)
      const off = () => {
        emitter.off(event, listener)
      }
      disposers.push(off)
      return off
    },

    /**
     * 单次订阅作用域内事件。
     * @param event 事件名称。
     * @param listener 监听回调。
     * @returns 取消订阅函数。
     */
    once(event: string, listener: (...args: unknown[]) => void): () => void {
      emitter.once(event, listener)
      const off = () => {
        emitter.off(event, listener)
      }
      disposers.push(off)
      return off
    },

    /**
     * 在插件作用域内派发事件。
     * @param event 事件名称。
     * @param args 事件参数。
     * @returns 是否存在监听器。
     */
    emit(event: string, ...args: unknown[]): boolean {
      return emitter.emit(event, ...args)
    }
  }

  return {
    ctx,
    failures,
    /**
     * 返回当前上下文已注册的命令摘要。
     * @returns 命令列表。
     */
    listCommands(): DshPluginCommandInfo[] {
      return Array.from(commands.entries()).map(([name, info]) => ({
        name,
        description: info.description
      }))
    },
    /**
     * 触发已注册的插件命令处理函数。
     * @param name 命令名称。
     * @param args 可选参数。
     * @returns 命令执行结果。
     * @throws 当命令未注册或缺少处理器时抛错。
     */
    async invokeCommand(name: string, args?: unknown): Promise<unknown> {
      const entry = commands.get(name)
      if (!entry) {
        throw new Error(`命令“${name}”不存在`)
      }
      if (typeof entry.handler !== 'function') {
        throw new Error(`命令“${name}”未提供可执行处理器`)
      }
      return entry.handler(args)
    },
    /**
     * 按后进先出顺序执行全部已登记的释放函数，彻底清理路由、命令和事件。
     * @returns 全部资源释放完成后结束的 Promise。
     */
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          await dispose()
        } catch (error) {
          logger.warn('清理资源失败:', error instanceof Error ? error.message : String(error))
        }
      }
      emitter.removeAllListeners()
      commands.clear()
      services.clear()
    }
  }
}
