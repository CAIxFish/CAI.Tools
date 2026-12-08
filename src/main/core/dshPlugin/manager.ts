import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { realpath } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { createAdapter } from '../../api/plugin/aiProtocol/adapters'
import databaseAPI from '../../api/shared/database'
import { HOST_STORAGE_KEYS } from '../../../shared/storageKeys'
import type {
  DshHostCapabilitiesSummary,
  DshPluginRecord,
  DshPluginRuntimeSnapshot
} from '../../../shared/dshPluginTypes'
import { streamSingleAiProtocolChat } from '../aiChatTransport'
import aiProviderService from '../aiProviderService'
import { getZToolsRoot } from '../appData/appDataPaths'
import {
  createDshHostContext,
  type DshCredentialService,
  type DshLlmBridge,
  type DshPluginHostRuntimeContext
} from './context'
import { DshPluginHttpHost } from './httpHost'
import { parseDshPluginManifest, resolveInsidePluginRoot } from './manifest'

/**
 * DSH 插件列表与隔离凭据持久化适配器。
 */
export interface DshPluginStoreAdapter {
  getPlugins(): DshPluginRecord[]
  putPlugins(records: DshPluginRecord[]): boolean
  getCredentialsMap(): Record<string, Record<string, string>>
  putCredentialsMap(map: Record<string, Record<string, string>>): boolean
}

/**
 * 系统安全加密适配器（用于加密 DSH 插件专属凭据）。
 */
export interface DshSafeStorageAdapter {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
  platform?: NodeJS.Platform
}

/**
 * DshPluginManager 构造依赖项（便于单测替换存储、加密与 LLM 桥接）。
 */
export interface DshPluginManagerDeps {
  store?: DshPluginStoreAdapter
  safeStorage?: DshSafeStorageAdapter
  llmBridge?: DshLlmBridge
  dataRoot?: () => string
  now?: () => number
}

interface ActivePluginState {
  status: 'stopped' | 'running' | 'error'
  error?: string
  runtime?: DshPluginHostRuntimeContext
}

/**
 * 惰性获取 Electron 模块，避免纯 Node 单元测试加载时报错。
 * @returns Electron safeStorage 与 BrowserWindow 构造器。
 */
function getElectronApis(): {
  safeStorage: DshSafeStorageAdapter
  BrowserWindow: typeof import('electron').BrowserWindow
} {
  const req = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
  return req('electron') as {
    safeStorage: DshSafeStorageAdapter
    BrowserWindow: typeof import('electron').BrowserWindow
  }
}

/**
 * 检查当前平台是否支持非明文降级的安全密钥封装。
 * @param adapter 系统安全加密适配器。
 * @returns 支持安全加密返回 true。
 */
function isSafeStorageReady(adapter: DshSafeStorageAdapter): boolean {
  try {
    const platform = adapter.platform ?? process.platform
    if (!adapter.isEncryptionAvailable()) return false
    if (platform === 'linux') {
      const backend = adapter.getSelectedStorageBackend?.()
      if (!backend || backend === 'basic_text') return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * 创建基于 CAI 设备本地 LMDB 的默认插件存储适配器。
 * @returns DshPluginStoreAdapter 实例。
 */
function createDefaultStoreAdapter(): DshPluginStoreAdapter {
  return {
    getPlugins(): DshPluginRecord[] {
      const raw = databaseAPI.dbGet(HOST_STORAGE_KEYS.dshPlugins)
      return Array.isArray(raw) ? (raw as DshPluginRecord[]) : []
    },
    putPlugins(records: DshPluginRecord[]): boolean {
      return databaseAPI.dbPut(HOST_STORAGE_KEYS.dshPlugins, records)?.ok === true
    },
    getCredentialsMap(): Record<string, Record<string, string>> {
      const raw = databaseAPI.dbGet(HOST_STORAGE_KEYS.dshPluginCredentials)
      return raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, Record<string, string>>)
        : {}
    },
    putCredentialsMap(map: Record<string, Record<string, string>>): boolean {
      return databaseAPI.dbPut(HOST_STORAGE_KEYS.dshPluginCredentials, map)?.ok === true
    }
  }
}

/**
 * 创建基于 CAI AI Provider 服务的标准 DSH LLM 与默认模型桥接。
 * @returns DshLlmBridge 实例。
 */
function createDefaultLlmBridge(): DshLlmBridge {
  return {
    currentSelection(): { provider: string; model: string } {
      const resolved = aiProviderService.resolveModel()
      if (!resolved) return { provider: 'cai', model: '' }
      return {
        provider: resolved.provider.name,
        model: resolved.model.modelId
      }
    },
    isReady(): boolean {
      const resolved = aiProviderService.resolveModel()
      return Boolean(resolved && resolved.provider.apiKey.trim())
    },
    listProviders(): Array<{ id: string; name: string }> {
      return aiProviderService
        .getStore()
        .providers.filter((provider) => provider.enabled)
        .map((provider) => ({ id: provider.id, name: provider.name }))
    },
    listModels(): Array<{
      id: string
      providerId: string
      providerLabel: string
      modelId: string
    }> {
      return aiProviderService.getModelChoices().map((choice) => ({
        id: choice.id,
        providerId: choice.providerId,
        providerLabel: choice.providerLabel,
        modelId: choice.modelId
      }))
    },
    async complete(
      options
    ): Promise<{ content: string; reasoningContent?: string; model: string }> {
      const resolved = aiProviderService.resolveModel(options.model)
      if (!resolved || !resolved.provider.apiKey.trim()) {
        throw new Error('未配置可用的 CAI AI 模型，请先在「提供商」设置中配置')
      }
      const adapter = createAdapter(resolved.provider)
      const controller = new AbortController()
      if (options.signal) {
        if (options.signal.aborted) controller.abort()
        else options.signal.addEventListener('abort', () => controller.abort(), { once: true })
      }
      const result = await streamSingleAiProtocolChat(
        adapter,
        resolved.model.modelId,
        {
          model: resolved.model.modelId,
          messages: options.messages,
          temperature: options.temperature,
          maxTokens: options.maxTokens
        },
        controller.signal,
        () => {}
      )
      return {
        content: result.content || '',
        ...(result.reasoning_content ? { reasoningContent: result.reasoning_content } : {}),
        model: resolved.model.modelId
      }
    },
    async *stream(options): AsyncIterable<{ type: 'text' | 'reasoning'; text: string }> {
      const resolved = aiProviderService.resolveModel(options.model)
      if (!resolved || !resolved.provider.apiKey.trim()) {
        throw new Error('未配置可用的 CAI AI 模型，请先在「提供商」设置中配置')
      }
      const adapter = createAdapter(resolved.provider)
      const controller = new AbortController()
      if (options.signal) {
        if (options.signal.aborted) controller.abort()
        else options.signal.addEventListener('abort', () => controller.abort(), { once: true })
      }
      const events: Array<{ type: 'text' | 'reasoning'; text: string }> = []
      let wake: (() => void) | null = null
      let done = false
      let streamError: unknown = null

      const push = (item: { type: 'text' | 'reasoning'; text: string }): void => {
        events.push(item)
        if (wake) {
          const resolveWake = wake
          wake = null
          resolveWake()
        }
      }

      void streamSingleAiProtocolChat(
        adapter,
        resolved.model.modelId,
        {
          model: resolved.model.modelId,
          messages: options.messages,
          temperature: options.temperature,
          maxTokens: options.maxTokens
        },
        controller.signal,
        (event) => {
          if (event.type === 'content' && event.delta) {
            push({ type: 'text', text: event.delta })
          } else if (event.type === 'reasoning' && event.delta) {
            push({ type: 'reasoning', text: event.delta })
          }
        }
      )
        .catch((error) => {
          streamError = error
        })
        .finally(() => {
          done = true
          if (wake) {
            const resolveWake = wake
            wake = null
            resolveWake()
          }
        })

      while (!done || events.length > 0) {
        if (events.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve
          })
          continue
        }
        yield events.shift()!
      }
      if (streamError) {
        throw streamError
      }
    }
  }
}

/**
 * 管理外部标准 DeepSeek Harness (Cordis) 插件的安装、隔离运行与生命周期。
 */
export class DshPluginManager {
  private storeOverride: DshPluginStoreAdapter | null
  private safeStorageOverride: DshSafeStorageAdapter | null
  private llmBridgeOverride: DshLlmBridge | null
  private readonly getDataRoot: () => string
  private readonly now: () => number
  private readonly httpHost = new DshPluginHttpHost()
  private readonly activeStates = new Map<string, ActivePluginState>()
  private readonly clientWindows = new Map<string, import('electron').BrowserWindow>()

  /**
   * 构造 DeepSeek 插件兼容宿主管理器。
   * @param deps 可选的存储、安全加密与 LLM 桥接依赖。
   * @returns DshPluginManager 实例。
   */
  constructor(deps: DshPluginManagerDeps = {}) {
    this.storeOverride = deps.store ?? null
    this.safeStorageOverride = deps.safeStorage ?? null
    this.llmBridgeOverride = deps.llmBridge ?? null
    this.getDataRoot = deps.dataRoot ?? (() => getZToolsRoot())
    this.now = deps.now ?? (() => Date.now())
  }

  /**
   * 返回 CAI.Tools 支持的标准 DeepSeek Harness 宿主能力清单。
   * @returns 兼容协议版本与支持的服务描述。
   */
  public getHostCapabilities(): DshHostCapabilitiesSummary {
    return {
      protocol: 'dsh-cordis-v1',
      services: [
        {
          name: 'cordis',
          peerPackage: '@deepseek-ai/cordis',
          description: '标准 Cordis 插件生命周期：effect / provide / get / inject / on / logger'
        },
        {
          name: 'webServer',
          peerPackage: '@deepseek-ai/dsh-host-webserver',
          description: '本机回环 HTTP 路由注册与客户端模块承载（127.0.0.1 + 会话令牌鉴权）'
        },
        {
          name: 'connection',
          peerPackage: '@deepseek-ai/dsh-client-connection',
          description: '为前端客户端页面或子路由生成带鉴权令牌的本地访问 URL'
        },
        {
          name: 'homePaths',
          peerPackage: '@deepseek-ai/dsh-home-paths',
          description: '按插件隔离的 data / cache / config 目录（位于 CAI 数据根下）'
        },
        {
          name: 'commands',
          peerPackage: '@deepseek-ai/dsh-commands',
          description: '斜杠命令与指令处理器注册及测试调用接口'
        },
        {
          name: 'agentDefaultModel',
          peerPackage: '@deepseek-ai/dsh-agent-default-model',
          description: '映射 CAI.Tools 当前激活的默认 AI 供应商与模型'
        },
        {
          name: 'llm',
          peerPackage: '@deepseek-ai/dsh-llm',
          description: '通过 CAI.Tools 主进程安全调用已配置的 AI 对话与流式接口'
        },
        {
          name: 'credentials',
          peerPackage: '@deepseek-ai/dsh-credentials',
          description: '基于系统 safeStorage 加密的插件专属本机凭据存储'
        }
      ]
    }
  }

  /**
   * 在宿主启动时自动拉起已启用的外部 DeepSeek 插件；单个插件异常不影响宿主启动。
   * @returns 初始化完成后的 Promise。
   */
  public async init(): Promise<void> {
    const records = this.getStore().getPlugins()
    for (const record of records) {
      if (!record.enabled) continue
      try {
        await this.startPlugin(record.id)
      } catch (error) {
        console.error(`[DshPlugin] 启动插件 ${record.manifest.name} 失败:`, error)
      }
    }
  }

  /**
   * 列出所有已登记的 DeepSeek 插件及其最新运行时状态快照。
   * @returns 插件运行时状态数组。
   */
  public listPlugins(): DshPluginRuntimeSnapshot[] {
    const records = this.getStore().getPlugins()
    return records.map((record) => this.toSnapshot(record))
  }

  /**
   * 从本地目录导入并校验标准 DeepSeek Harness 插件，支持就地刷新已同路径登记的插件。
   * @param dirPath 插件根目录路径。
   * @param options 导入后是否自动启动，默认 true。
   * @returns 导入后的插件运行时状态快照。
   * @throws 当目录不符合 DSH 规范、与其他路径同名冲突或保存失败时抛错。
   */
  public async importFromDirectory(
    dirPath: string,
    options: { autoStart?: boolean } = {}
  ): Promise<DshPluginRuntimeSnapshot> {
    const normalizedDir = await realpath(path.resolve(dirPath))
    const manifest = await parseDshPluginManifest(normalizedDir)
    const store = this.getStore()
    const records = [...store.getPlugins()]
    const nowMs = this.now()

    const samePathIndex = records.findIndex((item) => item.dirPath === normalizedDir)
    const sameNameOther = records.find(
      (item, index) => index !== samePathIndex && item.manifest.name === manifest.name
    )
    if (sameNameOther) {
      throw new Error(
        `已存在同名 DeepSeek 插件「${manifest.name}」（位于 ${sameNameOther.dirPath}）`
      )
    }

    let targetId: string
    if (samePathIndex >= 0) {
      targetId = records[samePathIndex].id
      await this.stopPlugin(targetId)
      records[samePathIndex] = {
        ...records[samePathIndex],
        dirPath: normalizedDir,
        updatedAt: nowMs,
        enabled: options.autoStart === false ? records[samePathIndex].enabled : true,
        manifest
      }
    } else {
      targetId = crypto.randomUUID()
      records.push({
        id: targetId,
        dirPath: normalizedDir,
        enabled: options.autoStart !== false,
        installedAt: nowMs,
        updatedAt: nowMs,
        manifest
      })
    }

    if (!store.putPlugins(records)) {
      throw new Error('保存 DeepSeek 插件清单失败')
    }

    if (options.autoStart !== false) {
      return this.startPlugin(targetId)
    }
    const saved = this.requireRecord(targetId)
    return this.toSnapshot(saved)
  }

  /**
   * 启动指定 DeepSeek 插件：加载入口模块，装配 Cordis 上下文并执行 `apply(ctx)`。
   * @param id 插件记录 ID。
   * @returns 启动后的插件状态快照。
   * @throws 当插件不存在或加载/执行失败时记录错误状态并抛错。
   */
  public async startPlugin(id: string): Promise<DshPluginRuntimeSnapshot> {
    const record = this.requireRecord(id)
    const existing = this.activeStates.get(id)
    if (existing?.status === 'running' && existing.runtime) {
      return this.toSnapshot(record)
    }

    await this.stopPlugin(id)

    try {
      const rootReal = await realpath(record.dirPath)
      const manifest = await parseDshPluginManifest(rootReal)
      const entryResolved = await resolveInsidePluginRoot(
        rootReal,
        manifest.entryRelative,
        '主入口'
      )

      // 只要插件存在路由或客户端资源能力，即按需启动本机回环 HTTP 宿主。
      await this.httpHost.ensureStarted()
      if (manifest.clientRelative) {
        this.httpHost.setClientAsset(id, rootReal, manifest.clientRelative)
      }

      const runtime = createDshHostContext({
        pluginId: id,
        pluginName: manifest.name,
        dataRoot: this.getDataRoot(),
        httpHost: this.httpHost,
        llmBridge: this.getLlmBridge(),
        credentials: this.createPluginCredentials(id)
      })

      // 附加版本查询参数绕过 Node ESM 模块缓存，使重装或重启用最新磁盘代码。
      const entryUrl = `${pathToFileURL(entryResolved.absPath).href}?t=${this.now()}`
      const loadedModule = (await import(/* @vite-ignore */ entryUrl)) as Record<string, unknown>
      const applyFn = this.resolveApplyFunction(loadedModule)
      if (!applyFn) {
        await runtime.dispose()
        this.httpHost.unregisterPlugin(id)
        throw new Error('入口模块未导出标准的 Cordis apply(ctx) 函数')
      }

      await applyFn(runtime.ctx, {})
      this.activeStates.set(id, { status: 'running', runtime })

      // 若磁盘上的清单版本/描述有更新，顺带同步记录。
      this.updateRecordManifest(id, manifest)
      return this.toSnapshot(this.requireRecord(id))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.httpHost.unregisterPlugin(id)
      this.activeStates.set(id, { status: 'error', error: message })
      throw error
    }
  }

  /**
   * 停止正在运行的 DeepSeek 插件并释放其全部 effect、路由、命令和前端窗口。
   * @param id 插件记录 ID。
   * @returns 停止后的插件状态快照。
   */
  public async stopPlugin(id: string): Promise<DshPluginRuntimeSnapshot> {
    const record = this.requireRecord(id)
    const win = this.clientWindows.get(id)
    if (win && !win.isDestroyed()) {
      win.close()
    }
    this.clientWindows.delete(id)

    const current = this.activeStates.get(id)
    if (current?.runtime) {
      await current.runtime.dispose()
    }
    this.httpHost.unregisterPlugin(id)
    this.activeStates.set(id, { status: 'stopped' })
    return this.toSnapshot(record)
  }

  /**
   * 切换 DeepSeek 插件的开机自启开关，并同步执行启动或停止。
   * @param id 插件记录 ID。
   * @param enabled 是否启用。
   * @returns 更新后的插件状态快照。
   */
  public async setEnabled(id: string, enabled: boolean): Promise<DshPluginRuntimeSnapshot> {
    const store = this.getStore()
    const records = [...store.getPlugins()]
    const index = records.findIndex((item) => item.id === id)
    if (index === -1) {
      throw new Error('找不到指定的 DeepSeek 插件')
    }
    records[index] = {
      ...records[index],
      enabled: Boolean(enabled),
      updatedAt: this.now()
    }
    if (!store.putPlugins(records)) {
      throw new Error('保存插件启用状态失败')
    }

    return enabled ? this.startPlugin(id) : this.stopPlugin(id)
  }

  /**
   * 卸载 DeepSeek 插件：停止运行实例、移除登记记录并清除其专属加密凭据。
   * @param id 插件记录 ID。
   * @returns 移除完成后的 Promise。
   */
  public async removePlugin(id: string): Promise<void> {
    const store = this.getStore()
    const records = store.getPlugins()
    if (records.some((item) => item.id === id)) {
      await this.stopPlugin(id)
    }

    const remaining = records.filter((item) => item.id !== id)
    if (!store.putPlugins(remaining)) {
      throw new Error('移除 DeepSeek 插件记录失败')
    }
    this.activeStates.delete(id)

    const credMap = { ...store.getCredentialsMap() }
    if (Object.hasOwn(credMap, id)) {
      delete credMap[id]
      store.putCredentialsMap(credMap)
    }
  }

  /**
   * 调用运行中 DeepSeek 插件通过 `ctx.commands` 注册的指令处理器。
   * @param id 插件记录 ID。
   * @param commandName 命令名称。
   * @param args 可选参数。
   * @returns 命令返回值。
   * @throws 插件未运行或命令失败时抛错。
   */
  public async invokeCommand(id: string, commandName: string, args?: unknown): Promise<unknown> {
    this.requireRecord(id)
    const state = this.activeStates.get(id)
    if (state?.status !== 'running' || !state.runtime) {
      throw new Error('请先启动该 DeepSeek 插件')
    }
    return state.runtime.invokeCommand(commandName, args)
  }

  /**
   * 在独立沙箱窗口中打开插件声明的前端客户端入口（`exports["./client"]`）。
   * @param id 插件记录 ID。
   * @returns 窗口打开或聚焦完成后的 Promise。
   * @throws 插件未运行或未提供前端入口时抛错。
   */
  public async openClientWindow(id: string): Promise<void> {
    const record = this.requireRecord(id)
    const state = this.activeStates.get(id)
    if (state?.status !== 'running') {
      throw new Error('请先启动该 DeepSeek 插件')
    }
    const clientUrl = this.httpHost.getPluginClientUrl(id)
    if (!clientUrl) {
      throw new Error('该插件未声明前端界面入口（exports["./client"]）')
    }

    const existing = this.clientWindows.get(id)
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore()
      existing.focus()
      return
    }

    const { BrowserWindow } = getElectronApis()
    const win = new BrowserWindow({
      width: 900,
      height: 640,
      title: `${record.manifest.name} · DeepSeek 插件`,
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    })
    win.on('closed', () => {
      if (this.clientWindows.get(id) === win) {
        this.clientWindows.delete(id)
      }
    })
    this.clientWindows.set(id, win)
    await win.loadURL(clientUrl)
  }

  /**
   * 应用退出前停止全部运行中的插件并关闭本机 HTTP 宿主。
   * @returns 全部资源释放完成后的 Promise。
   */
  public async cleanup(): Promise<void> {
    const ids = Array.from(this.activeStates.keys())
    for (const id of ids) {
      try {
        await this.stopPlugin(id)
      } catch (error) {
        console.error(`[DshPlugin] 停用插件 ${id} 失败:`, error)
      }
    }
    await this.httpHost.stop()
  }

  /**
   * 解析导入模块中的 Cordis `apply(ctx, config)` 入口函数。
   * @param mod 动态导入的模块对象。
   * @returns 入口函数；找不到时返回 null。
   */
  private resolveApplyFunction(
    mod: Record<string, unknown>
  ): ((ctx: Record<string, unknown>, config: Record<string, unknown>) => unknown) | null {
    if (typeof mod.apply === 'function') {
      return mod.apply as (ctx: Record<string, unknown>, config: Record<string, unknown>) => unknown
    }
    if (typeof mod.default === 'function') {
      return mod.default as (
        ctx: Record<string, unknown>,
        config: Record<string, unknown>
      ) => unknown
    }
    if (mod.default && typeof mod.default === 'object') {
      const def = mod.default as Record<string, unknown>
      if (typeof def.apply === 'function') {
        return def.apply as (
          ctx: Record<string, unknown>,
          config: Record<string, unknown>
        ) => unknown
      }
    }
    return null
  }

  /**
   * 为指定插件创建按 ID 隔离且经 safeStorage 加密的凭据服务。
   * @param pluginId 插件内部标识。
   * @returns DshCredentialService 实例。
   */
  private createPluginCredentials(pluginId: string): DshCredentialService {
    const store = this.getStore()
    const safeStorage = this.getSafeStorage()

    const decryptValue = (encoded: string): string | undefined => {
      if (!isSafeStorageReady(safeStorage)) return undefined
      try {
        return safeStorage.decryptString(Buffer.from(encoded, 'base64'))
      } catch {
        return undefined
      }
    }

    return {
      async resolve(key: string): Promise<string | undefined> {
        const bucket = store.getCredentialsMap()[pluginId]
        const encoded = bucket?.[key]
        return typeof encoded === 'string' ? decryptValue(encoded) : undefined
      },
      async get(key: string): Promise<string | undefined> {
        const bucket = store.getCredentialsMap()[pluginId]
        const encoded = bucket?.[key]
        return typeof encoded === 'string' ? decryptValue(encoded) : undefined
      },
      async set(key: string, value: string): Promise<void> {
        if (!key || typeof value !== 'string') {
          throw new Error('凭据键和值无效')
        }
        if (!isSafeStorageReady(safeStorage)) {
          throw new Error('当前系统不支持安全凭据加密存储')
        }
        const credMap = { ...store.getCredentialsMap() }
        const bucket = { ...(credMap[pluginId] ?? {}) }
        bucket[key] = safeStorage.encryptString(value).toString('base64')
        credMap[pluginId] = bucket
        if (!store.putCredentialsMap(credMap)) {
          throw new Error('保存插件凭据失败')
        }
      },
      async delete(key: string): Promise<boolean> {
        const credMap = { ...store.getCredentialsMap() }
        const bucket = credMap[pluginId]
        if (!bucket || !Object.hasOwn(bucket, key)) return false
        const nextBucket = { ...bucket }
        delete nextBucket[key]
        credMap[pluginId] = nextBucket
        return store.putCredentialsMap(credMap)
      }
    }
  }

  /**
   * 合并持久清单与运行时状态为页面可读快照。
   * @param record 持久化插件记录。
   * @returns 运行时状态快照。
   */
  private toSnapshot(record: DshPluginRecord): DshPluginRuntimeSnapshot {
    const state = this.activeStates.get(record.id)
    const status = state?.status ?? 'stopped'
    const commands = state?.runtime ? state.runtime.listCommands() : []
    const failures = state?.runtime ? [...state.runtime.failures] : []
    const routes = status === 'running' ? this.httpHost.listRoutesForPlugin(record.id) : []
    const clientUrl = status === 'running' ? this.httpHost.getPluginClientUrl(record.id) : undefined
    const httpPort =
      status === 'running' && this.httpHost.getPort() > 0 ? this.httpHost.getPort() : undefined

    return {
      ...record,
      status,
      ...(state?.error ? { error: state.error } : {}),
      failures,
      commands,
      routes,
      ...(clientUrl ? { clientUrl } : {}),
      ...(httpPort ? { httpPort } : {})
    }
  }

  /**
   * 同步刷新持久化记录中的清单快照字段。
   * @param id 插件内部标识。
   * @param manifest 最新解析的清单。
   * @returns 无返回值。
   */
  private updateRecordManifest(id: string, manifest: DshPluginRecord['manifest']): void {
    const store = this.getStore()
    const records = [...store.getPlugins()]
    const idx = records.findIndex((item) => item.id === id)
    if (idx === -1) return
    records[idx] = {
      ...records[idx],
      updatedAt: this.now(),
      manifest
    }
    store.putPlugins(records)
  }

  /**
   * 查询并校验插件登记记录存在。
   * @param id 插件内部标识。
   * @returns 匹配的插件登记记录。
   * @throws 记录不存在时抛错。
   */
  private requireRecord(id: string): DshPluginRecord {
    const found = this.getStore()
      .getPlugins()
      .find((item) => item.id === id)
    if (!found) {
      throw new Error('找不到指定的 DeepSeek 插件')
    }
    return found
  }

  /**
   * 惰性获取存储适配器。
   * @returns DshPluginStoreAdapter 实例。
   */
  private getStore(): DshPluginStoreAdapter {
    if (!this.storeOverride) {
      this.storeOverride = createDefaultStoreAdapter()
    }
    return this.storeOverride
  }

  /**
   * 惰性获取系统安全加密适配器。
   * @returns DshSafeStorageAdapter 实例。
   */
  private getSafeStorage(): DshSafeStorageAdapter {
    if (!this.safeStorageOverride) {
      this.safeStorageOverride = getElectronApis().safeStorage
    }
    return this.safeStorageOverride
  }

  /**
   * 惰性获取 LLM 桥接实例。
   * @returns DshLlmBridge 实例。
   */
  private getLlmBridge(): DshLlmBridge {
    if (!this.llmBridgeOverride) {
      this.llmBridgeOverride = createDefaultLlmBridge()
    }
    return this.llmBridgeOverride
  }
}

export const dshPluginManager = new DshPluginManager()
