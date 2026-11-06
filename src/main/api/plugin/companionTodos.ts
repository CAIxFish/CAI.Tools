import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import path from 'node:path'
import type { PluginManager } from '../../managers/pluginManager'
import { getInternalPluginPath } from '../../core/internalPlugins'
import { isDevelopmentRuntime } from '../../core/runtimeMode'
import floatingBallManager from '../../core/floatingBallManager'
import type { CompanionTodoChange } from '../../../shared/desktopCompanionContracts'

type TodoPatch = { text?: string; dueAt?: number | null; done?: boolean }
type AuthorizedEvent = IpcMainInvokeEvent | IpcMainEvent

/**
 * 校验待办 ID，避免路径注入及非字符串参数。
 * @param value 调用方标识。
 * @returns 安全的待办标识。
 * @throws 标识无效时抛错。
 */
function todoId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value))
    throw new Error('待办标识无效，请刷新列表后重试。')
  return value
}

/**
 * 校验待办字段，并仅复制用户明确提供的允许字段。
 * @param value 调用方输入。
 * @param creating 是否为新增操作。
 * @returns 经过校验和归一化的字段。
 * @throws 字段无效、为空或包含未知项时抛错。
 */
function todoInput(value: unknown, creating: boolean): TodoPatch {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('待办内容无效，请检查后重试。')
  const raw = value as Record<string, unknown>
  const allowed = creating ? ['text', 'dueAt'] : ['text', 'dueAt', 'done']
  const keys = Object.keys(raw)
  if (
    !keys.length ||
    keys.some((key) => !allowed.includes(key)) ||
    (creating && !keys.includes('text'))
  )
    throw new Error('待办字段无效，请检查后重试。')
  const result: TodoPatch = {}
  if (Object.hasOwn(raw, 'text')) {
    if (typeof raw.text !== 'string') throw new Error('待办内容必须是文字。')
    const text = raw.text.trim()
    if (!text || Array.from(text).length > 200) throw new Error('待办内容需为 1 到 200 个字符。')
    result.text = text
  }
  if (Object.hasOwn(raw, 'dueAt')) {
    if (
      raw.dueAt !== null &&
      (typeof raw.dueAt !== 'number' ||
        !Number.isFinite(raw.dueAt) ||
        Math.abs(raw.dueAt) > 8.64e15)
    )
      throw new Error('待办时间无效，请重新选择。')
    result.dueAt = raw.dueAt as number | null
  } else if (creating) result.dueAt = null
  if (Object.hasOwn(raw, 'done')) {
    if (typeof raw.done !== 'boolean') throw new Error('待办状态无效，请刷新列表。')
    result.done = raw.done
  }
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 16 * 1024)
    throw new Error('待办内容过长。')
  return result
}

/**
 * 解包服务结果，业务失败也作为失败交还页面。
 * @param response 上游待办响应。
 * @param field 预期响应字段。
 * @returns 所请求字段。
 * @throws 业务失败或响应格式错误时抛错。
 */
function unwrap(response: unknown, field: 'todos' | 'todo' | 'removed'): unknown {
  if (!response || typeof response !== 'object' || Array.isArray(response))
    throw new Error('待办服务响应无效，请重试。')
  const result = response as Record<string, unknown>
  if (result.ok !== true) {
    const message =
      typeof result.message === 'string' && result.message
        ? result.message
        : '待办操作失败，请重试。'
    throw new Error(message)
  }
  if (
    (field === 'todos' && !Array.isArray(result.todos)) ||
    (field === 'todo' &&
      (!result.todo || typeof result.todo !== 'object' || Array.isArray(result.todo))) ||
    (field === 'removed' && typeof result.removed !== 'boolean')
  )
    throw new Error('待办服务响应无效，请重试。')
  return result[field]
}

/**
 * 注册最小待办接口，仅允许随包伙伴插件的顶层页面调用。
 * @param pluginManager 用于识别请求页面的插件管理器。
 * @returns 无返回值。
 */
export function registerCompanionTodosIPC(
  pluginManager: Pick<PluginManager, 'getPluginInfoByWebContents'> | null
): void {
  const pluginPath = path.join(
    getInternalPluginPath('companion'),
    isDevelopmentRuntime() ? 'public' : ''
  )
  /**
   * 检查插件身份、随包位置和主框架。
   * @param event 当前 IPC 请求。
   * @returns 无返回值。
   * @throws 请求不是伙伴插件主框架时抛错。
   */
  function authorize(event: AuthorizedEvent): void {
    const plugin = pluginManager?.getPluginInfoByWebContents(event.sender)
    if (
      !plugin?.isBundledInternal ||
      plugin.name !== 'companion' ||
      plugin.path !== pluginPath ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame
    )
      throw new Error('待办接口仅限内置伙伴插件主框架调用。')
  }
  /** 已授权的待办页面；销毁或主动退订后不再接收广播。 */
  const subscribers = new Set<WebContents>()
  /**
   * 登记一个已授权页面；同一 WebContents 只登记一次，销毁时自动清理。
   * @param contents 请求订阅的页面。
   * @returns 无返回值。
   */
  function remember(contents: WebContents): void {
    if (subscribers.has(contents)) return
    subscribers.add(contents)
    contents.once('destroyed', () => subscribers.delete(contents))
  }
  /**
   * 把已成功落盘的变更推给仍存活的订阅页面。
   * @param change 上游存储广播的变更与完整快照。
   * @returns 无返回值。
   */
  function broadcast(change: CompanionTodoChange): void {
    for (const contents of [...subscribers]) {
      // 页面已销毁时先摘除，后续广播不再触碰失效 WebContents。
      if (contents.isDestroyed()) {
        subscribers.delete(contents)
        continue
      }
      try {
        contents.send('companion-todos:changed', change)
      } catch {
        // 发送失败视为页面已不可用，只影响该订阅方。
        subscribers.delete(contents)
      }
    }
  }
  ipcMain.handle(
    'companion-todos:subscribe',
    /**
     * 登记页面接收待办变更广播。
     * @param event 当前 IPC 请求。
     * @returns 固定为 true。
     * @throws 来源未经授权时抛错。
     */ async (event) => {
      authorize(event)
      remember(event.sender)
      return true
    }
  )
  ipcMain.on(
    'companion-todos:unsubscribe',
    /**
     * 页面卸载时退订；未授权的请求静默忽略。
     * @param event 当前单向 IPC 事件。
     * @returns 无返回值。
     */ (event) => {
      try {
        authorize(event)
      } catch {
        return
      }
      subscribers.delete(event.sender)
    }
  )
  ipcMain.handle(
    'companion-todos:list',
    /**
     * 读取全局清单。
     * @param event 当前 IPC 请求。
     * @returns 待办数组。
     * @throws 来源未经授权或读取失败时抛错。
     */ async (event) => {
      authorize(event)
      return unwrap(await floatingBallManager.listCompanionTodos(), 'todos')
    }
  )
  ipcMain.handle(
    'companion-todos:create',
    /**
     * 新增全局待办。
     * @param event 当前 IPC 请求。
     * @param input 用户提供的待办内容。
     * @returns 新增的待办。
     * @throws 授权、校验或保存失败时抛错。
     */ async (event, input: unknown) => {
      authorize(event)
      const checked = todoInput(input, true)
      return unwrap(
        await floatingBallManager.createCompanionTodo(
          checked as { text: string; dueAt: number | null }
        ),
        'todo'
      )
    }
  )
  ipcMain.handle(
    'companion-todos:update',
    /**
     * 更新全局待办。
     * @param event 当前 IPC 请求。
     * @param id 待办标识。
     * @param patch 更新字段。
     * @param expected 可选的编辑基线；由存储队列原子比较。
     * @returns 更新后的待办。
     * @throws 授权、校验或保存失败时抛错。
     */ async (event, id: unknown, patch: unknown, expected: unknown) => {
      authorize(event)
      const checked = todoInput(patch, false)
      if (expected !== undefined) {
        if (
          !expected ||
          typeof expected !== 'object' ||
          Array.isArray(expected) ||
          Object.keys(expected).length !== 2 ||
          !Object.hasOwn(expected, 'text') ||
          !Object.hasOwn(expected, 'dueAt')
        )
          throw new Error('待办编辑基线无效，请重新打开。')
        // 复用同一字段校验，禁止通过条件携带额外数据。
        Object.assign(checked, { expected: todoInput(expected, true) })
      }
      return unwrap(await floatingBallManager.updateCompanionTodo(todoId(id), checked), 'todo')
    }
  )
  ipcMain.handle(
    'companion-todos:remove',
    /**
     * 删除全局待办。
     * @param event 当前 IPC 请求。
     * @param id 待办标识。
     * @returns 是否删除。
     * @throws 授权、校验或保存失败时抛错。
     */ async (event, id: unknown) => {
      authorize(event)
      return unwrap(await floatingBallManager.removeCompanionTodo(todoId(id)), 'removed')
    }
  )
  // 单一来源：所有入口（原生页或兼容视图）的写入都由上游存储落盘后广播，这里只做转发。
  floatingBallManager.subscribeCompanionTodos(broadcast)
}
