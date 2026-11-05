import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import type { PluginManager } from '../../managers/pluginManager'
import { getInternalPluginPath } from '../../core/internalPlugins'
import { isDevelopmentRuntime } from '../../core/runtimeMode'
import floatingBallManager from '../../core/floatingBallManager'

type AuthorizedEvent = IpcMainInvokeEvent | IpcMainEvent

/**
 * 校验请求标识。
 * @param value 请求标识。
 * @returns 规范化的请求标识。
 * @throws 标识无效时抛错。
 */
function validateRequestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new Error('请求标识无效')
  }
  return value
}

/**
 * 校验用户对话输入。
 * @param value 用户输入的文本。
 * @returns 去除首尾空白的正文。
 * @throws 文本为空或超过字数限制时抛错。
 */
function validateChatText(value: unknown): string {
  if (typeof value !== 'string') throw new Error('对话消息必须是文本')
  const text = value.trim()
  if (!text) throw new Error('请输入对话内容')
  if (Array.from(text).length > 2000) throw new Error('对话内容最多 2000 个字符')
  return text
}

/**
 * 校验可选的宠物标识。
 * @param value 宠物标识。
 * @returns 宠物标识或 undefined。
 * @throws 格式非法时抛错。
 */
function validatePetId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new Error('宠物标识格式无效')
  }
  return value
}

/**
 * 注册桌面伙伴对话 API，仅限内置伙伴插件主框架调用。
 * @param pluginManager 插件运行时管理器。
 * @returns 无返回值。
 */
export function registerCompanionChatIPC(
  pluginManager: Pick<PluginManager, 'getPluginInfoByWebContents'> | null
): void {
  const pluginPath = path.join(
    getInternalPluginPath('companion'),
    isDevelopmentRuntime() ? 'public' : ''
  )

  /**
   * 检查调用方身份为伙伴插件主框架。
   * @param event IPC 事件。
   * @returns 无返回值。
   * @throws 未授权调用时抛错。
   */
  function authorize(event: AuthorizedEvent): void {
    const plugin = pluginManager?.getPluginInfoByWebContents(event.sender)
    if (
      !plugin?.isBundledInternal ||
      plugin.name !== 'companion' ||
      plugin.path !== pluginPath ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      throw new Error('对话接口仅限内置伙伴插件主框架调用。')
    }
  }

  /** 活跃请求映射表，用于支持幂等及按 requestId 中断/取消。 */
  const activeControllers = new Map<string, AbortController>()

  ipcMain.handle(
    'companion-chat:history',
    /**
     * 读取指定宠物的对话历史。
     * @param event 当前 IPC 调用事件。
     * @param petId 宠物标识（可选）。
     * @param rounds 读取轮数（可选）。
     * @returns 历史消息数组。
     */
    async (event, petId?: unknown, rounds?: unknown) => {
      authorize(event)
      const targetPet = validatePetId(petId)
      const count = typeof rounds === 'number' && Number.isFinite(rounds) ? rounds : 200
      const messages = await floatingBallManager.getCompanionChatHistory(targetPet, count)
      return { ok: true, messages }
    }
  )

  ipcMain.handle(
    'companion-chat:send',
    /**
     * 发起对话并流式返回正文增量。
     * @param event 当前 IPC 调用事件。
     * @param requestId 幂等请求标识。
     * @param text 用户输入的正文。
     * @param petId 宠物标识（可选）。
     * @returns 包含成功与完整正文的响应对象。
     */
    async (event, requestId: unknown, text: unknown, petId?: unknown) => {
      authorize(event)
      const reqId = validateRequestId(requestId)
      const chatText = validateChatText(text)
      const targetPet = validatePetId(petId)

      // 幂等保护：同一个 requestId 正在处理中时拒绝重复进入
      if (activeControllers.has(reqId)) {
        return { success: false, error: '该请求已在处理中' }
      }

      const controller = new AbortController()
      activeControllers.set(reqId, controller)
      const channel = `companion-chat:delta:${reqId}`

      try {
        const fullText = await floatingBallManager.streamCompanionChat(
          { requestId: reqId, text: chatText, petId: targetPet },
          controller.signal,
          (delta) => {
            if (!controller.signal.aborted && !event.sender.isDestroyed()) {
              event.sender.send(channel, { type: 'delta', delta })
            }
          }
        )
        if (controller.signal.aborted) throw new Error('桌宠模型请求已取消')
        if (!event.sender.isDestroyed()) {
          event.sender.send(channel, { type: 'done', text: fullText })
        }
        return { success: true, text: fullText }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const aborted = controller.signal.aborted
        if (!event.sender.isDestroyed()) {
          event.sender.send(channel, { type: 'error', error: message, aborted })
        }
        return { success: false, error: message, aborted }
      } finally {
        // 完成后才释放标识，防止取消尚未完成时同标识重入。
        if (activeControllers.get(reqId) === controller) activeControllers.delete(reqId)
      }
    }
  )

  ipcMain.handle(
    'companion-chat:abort',
    /**
     * 中断或取消指定 requestId 的生成请求。
     * @param event 当前 IPC 调用事件。
     * @param requestId 要中断的请求标识。
     * @returns 中断结果。
     */
    async (event, requestId: unknown) => {
      authorize(event)
      const reqId = validateRequestId(requestId)
      const controller = activeControllers.get(reqId)
      if (controller) {
        // 此处仅发出取消信号，占用由 send 的 finally 释放。
        controller.abort()
        return { success: true, aborted: true }
      }
      return { success: true, aborted: false }
    }
  )

  ipcMain.handle(
    'companion-chat:clear',
    /**
     * 清空指定宠物的对话历史。
     * @param event 当前 IPC 调用事件。
     * @param petId 宠物标识（可选）。
     * @returns 清空结果。
     */
    async (event, petId?: unknown) => {
      authorize(event)
      const targetPet = validatePetId(petId)
      await floatingBallManager.clearCompanionChatHistory(targetPet)
      return { success: true }
    }
  )
}
