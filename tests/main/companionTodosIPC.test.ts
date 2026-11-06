import { beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<unknown>>(),
  listeners: new Map<string, (...args: any[]) => unknown>(),
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  subscribe: vi.fn()
}))
vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: {
    handle: (name: string, fn: (...args: any[]) => Promise<unknown>) =>
      mocks.handlers.set(name, fn),
    // 单向通道（unsubscribe）注册，仅记录以便断言，不改变既有 handle 语义。
    on: (name: string, fn: (...args: any[]) => unknown) => mocks.listeners.set(name, fn),
    // Electron 侧真实存在的解绑接口，实现与对话框类 API 会用到；mock 保持同名可调用。
    removeListener: (name: string) => mocks.listeners.delete(name)
  }
}))
vi.mock('../../src/main/core/floatingBallManager', () => ({
  default: {
    listCompanionTodos: mocks.list,
    createCompanionTodo: mocks.create,
    updateCompanionTodo: mocks.update,
    removeCompanionTodo: mocks.remove,
    subscribeCompanionTodos: mocks.subscribe
  }
}))
import { registerCompanionTodosIPC } from '../../src/main/api/plugin/companionTodos'

/**
 * 创建带明确插件信息与主框架的测试事件。
 * @param plugin 请求方插件身份。
 * @returns 可用于模拟 IPC 请求的事件。
 */
function setup(
  plugin: unknown = {
    name: 'companion',
    isBundledInternal: true,
    path: path.resolve('internal-plugins/companion/public')
  }
) {
  const frame = {}
  const event = { sender: { mainFrame: frame }, senderFrame: frame }
  registerCompanionTodosIPC({ getPluginInfoByWebContents: vi.fn().mockReturnValue(plugin) } as any)
  return event
}

describe('伙伴待办 IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.handlers.clear()
    mocks.listeners.clear()
  })
  it('插件管理器不可用时拒绝调用', async () => {
    registerCompanionTodosIPC(null)
    await expect(mocks.handlers.get('companion-todos:list')!({ sender: {} })).rejects.toThrow(
      '仅限内置伙伴插件'
    )
    expect(mocks.list).not.toHaveBeenCalled()
  })
  it.each([
    null,
    { name: 'companion', isBundledInternal: false },
    { name: 'setting', isBundledInternal: true },
    { name: 'companion', isBundledInternal: true, path: '/other' }
  ])('拒绝未经授权的来源 %j', async (plugin) => {
    const event = setup(plugin)
    for (const handler of mocks.handlers.values())
      await expect(handler(event, 'x', {})).rejects.toThrow('仅限内置伙伴插件')
    expect(mocks.list).not.toHaveBeenCalled()
  })
  it('拒绝子框架及失效 frame，只允许正确随包路径的主框架', async () => {
    const event = setup()
    mocks.list.mockResolvedValue({ ok: true, todos: [] })
    const list = mocks.handlers.get('companion-todos:list')!
    await expect(list({ ...event, senderFrame: {} })).rejects.toThrow('仅限内置伙伴插件')
    await expect(list({ ...event, senderFrame: null })).rejects.toThrow('仅限内置伙伴插件')
    await expect(list(event)).resolves.toEqual([])
  })
  it('校验并转发四种固定操作，解包业务结果', async () => {
    const event = setup()
    mocks.list.mockResolvedValue({ ok: true, todos: [{ id: 'x' }] })
    mocks.create.mockResolvedValue({ ok: true, todo: { id: 'x' } })
    mocks.update.mockResolvedValue({ ok: true, todo: { id: 'x', done: true } })
    mocks.remove.mockResolvedValue({ ok: true, removed: true })
    await expect(mocks.handlers.get('companion-todos:list')!(event)).resolves.toEqual([{ id: 'x' }])
    await expect(
      mocks.handlers.get('companion-todos:create')!(event, { text: '  准备报告  ' })
    ).resolves.toEqual({ id: 'x' })
    expect(mocks.create).toHaveBeenCalledWith({ text: '准备报告', dueAt: null })
    await expect(
      mocks.handlers.get('companion-todos:update')!(
        event,
        'x',
        { done: true },
        {
          text: '  原有任务  ',
          dueAt: 1735689600000
        }
      )
    ).resolves.toEqual({ id: 'x', done: true })
    expect(mocks.update).toHaveBeenCalledWith('x', {
      done: true,
      expected: { text: '原有任务', dueAt: 1735689600000 }
    })
    await expect(mocks.handlers.get('companion-todos:remove')!(event, 'x')).resolves.toBe(true)
  })
  it('拒绝非法字段、路径及日期，不触发后台请求', async () => {
    const event = setup()
    const create = mocks.handlers.get('companion-todos:create')!,
      update = mocks.handlers.get('companion-todos:update')!,
      remove = mocks.handlers.get('companion-todos:remove')!
    for (const input of [
      { text: '' },
      { text: 'a'.repeat(201) },
      { text: 'x', extra: true },
      { text: 'x', dueAt: Infinity }
    ])
      await expect(create(event, input)).rejects.toThrow()
    for (const patch of [{}, { done: 'true' }, { text: 'x', id: 'other' }])
      await expect(update(event, 'x', patch)).rejects.toThrow()
    for (const expected of [
      null,
      [],
      {},
      { text: 'x' },
      { dueAt: null },
      { text: 'x', dueAt: null, id: 'other' },
      { text: '', dueAt: null },
      { text: 'x'.repeat(201), dueAt: null },
      { text: 'x', dueAt: Number.NaN },
      { text: 'x', dueAt: Number.POSITIVE_INFINITY },
      { text: 'x', dueAt: '2026-01-01' }
    ])
      await expect(update(event, 'x', { done: true }, expected)).rejects.toThrow()
    await expect(remove(event, '../todos')).rejects.toThrow()
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.update).not.toHaveBeenCalled()
    expect(mocks.remove).not.toHaveBeenCalled()
  })
  it('业务失败及损坏响应均拒绝，不能被页面当成成功', async () => {
    const event = setup()
    mocks.list
      .mockResolvedValueOnce({ ok: false, message: '待办读写失败' })
      .mockResolvedValueOnce({ ok: true, todos: null })
    await expect(mocks.handlers.get('companion-todos:list')!(event)).rejects.toThrow('待办读写失败')
    await expect(mocks.handlers.get('companion-todos:list')!(event)).rejects.toThrow('响应无效')
  })
  it('条件更新冲突作为失败返回页面，不解包为成功', async () => {
    const event = setup()
    mocks.update.mockResolvedValue({
      ok: false,
      message: '待办已发生变化，请刷新后重试。'
    })
    await expect(
      mocks.handlers.get('companion-todos:update')!(
        event,
        'x',
        { text: '新内容' },
        {
          text: '旧内容',
          dueAt: null
        }
      )
    ).rejects.toThrow('待办已发生变化，请刷新后重试。')
    expect(mocks.update).toHaveBeenCalledOnce()
    expect(mocks.update).toHaveBeenCalledWith('x', {
      text: '新内容',
      expected: { text: '旧内容', dueAt: null }
    })
  })
})
