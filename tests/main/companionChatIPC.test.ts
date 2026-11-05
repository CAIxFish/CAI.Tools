import { beforeEach, describe, expect, it, vi } from 'vitest'
import path from 'node:path'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<unknown>>(),
  listeners: new Map<string, (...args: any[]) => unknown>(),
  getHistory: vi.fn(),
  clearHistory: vi.fn(),
  streamChat: vi.fn()
}))

vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: {
    handle: (name: string, fn: (...args: any[]) => Promise<unknown>) =>
      mocks.handlers.set(name, fn),
    on: (name: string, fn: (...args: any[]) => unknown) => mocks.listeners.set(name, fn),
    removeListener: (name: string) => mocks.listeners.delete(name)
  }
}))

vi.mock('../../src/main/core/floatingBallManager', () => ({
  default: {
    getCompanionChatHistory: mocks.getHistory,
    clearCompanionChatHistory: mocks.clearHistory,
    streamCompanionChat: mocks.streamChat
  }
}))

import { registerCompanionChatIPC } from '../../src/main/api/plugin/companionChat'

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
  const sentEvents: Array<{ channel: string; data: unknown }> = []
  const sender = {
    mainFrame: frame,
    isDestroyed: () => false,
    send: (channel: string, data: unknown) => {
      sentEvents.push({ channel, data })
    }
  }
  const event = { sender, senderFrame: frame, sentEvents }
  registerCompanionChatIPC({
    getPluginInfoByWebContents: vi.fn().mockReturnValue(plugin)
  } as any)
  return event
}

describe('伙伴对话 IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.handlers.clear()
    mocks.listeners.clear()
  })

  it('插件管理器不可用时拒绝调用', async () => {
    registerCompanionChatIPC(null)
    await expect(mocks.handlers.get('companion-chat:history')!({ sender: {} })).rejects.toThrow(
      '仅限内置伙伴插件'
    )
  })

  it.each([
    null,
    { name: 'companion', isBundledInternal: false },
    { name: 'setting', isBundledInternal: true },
    { name: 'companion', isBundledInternal: true, path: '/other' }
  ])('拒绝未经授权的来源 %j', async (plugin) => {
    const event = setup(plugin)
    for (const handler of mocks.handlers.values()) {
      await expect(handler(event, 'req_1', 'text')).rejects.toThrow('仅限内置伙伴插件')
    }
    expect(mocks.getHistory).not.toHaveBeenCalled()
  })

  it('拒绝子框架及失效 frame，只允许正确随包路径的主框架', async () => {
    const event = setup()
    mocks.getHistory.mockResolvedValue([])
    const historyHandler = mocks.handlers.get('companion-chat:history')!
    await expect(historyHandler({ ...event, senderFrame: {} })).rejects.toThrow('仅限内置伙伴插件')
    await expect(historyHandler({ ...event, senderFrame: null })).rejects.toThrow(
      '仅限内置伙伴插件'
    )
    await expect(historyHandler(event)).resolves.toEqual({ ok: true, messages: [] })
  })

  it('读取历史消息并透传轮数与宠物标识', async () => {
    const event = setup()
    mocks.getHistory.mockResolvedValue([{ role: 'user', content: '你好' }])
    const res = await mocks.handlers.get('companion-chat:history')!(event, 'pet_1', 50)
    expect(res).toEqual({ ok: true, messages: [{ role: 'user', content: '你好' }] })
    expect(mocks.getHistory).toHaveBeenCalledWith('pet_1', 50)
  })

  it('流式生成对话并向发送方发送 delta 与 done 事件', async () => {
    const event = setup()
    mocks.streamChat.mockImplementation(
      async (
        options: { requestId: string; text: string; petId?: string },
        signal: AbortSignal,
        onChunk: (chunk: string) => void
      ) => {
        expect(options.requestId).toBe('req_test_1')
        expect(options.text).toBe('想聊聊今天的事情')
        expect(signal.aborted).toBe(false)
        onChunk('今天')
        onChunk('挺充实！')
        return '今天挺充实！'
      }
    )

    const sendHandler = mocks.handlers.get('companion-chat:send')!
    const res = await sendHandler(event, 'req_test_1', '  想聊聊今天的事情  ', 'pet_1')
    expect(res).toEqual({ success: true, text: '今天挺充实！' })
    expect(event.sentEvents).toEqual([
      { channel: 'companion-chat:delta:req_test_1', data: { type: 'delta', delta: '今天' } },
      { channel: 'companion-chat:delta:req_test_1', data: { type: 'delta', delta: '挺充实！' } },
      { channel: 'companion-chat:delta:req_test_1', data: { type: 'done', text: '今天挺充实！' } }
    ])
  })

  it('中断正在处理的生成请求', async () => {
    const event = setup()
    let heldSignal: AbortSignal | null = null
    mocks.streamChat.mockImplementation(async (options: unknown, signal: AbortSignal) => {
      heldSignal = signal
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          reject(new Error('桌宠模型请求已取消'))
        })
      })
    })

    const sendHandler = mocks.handlers.get('companion-chat:send')!
    const abortHandler = mocks.handlers.get('companion-chat:abort')!

    const sendPromise = sendHandler(event, 'req_cancel_1', '需要被取消的消息')
    // 稍等以确认进入处理队列
    await Promise.resolve()
    expect(heldSignal).not.toBeNull()

    const abortRes = await abortHandler(event, 'req_cancel_1')
    expect(abortRes).toEqual({ success: true, aborted: true })

    const sendRes = await sendPromise
    expect(sendRes).toEqual({
      success: false,
      error: '桌宠模型请求已取消',
      aborted: true
    })
    expect(event.sentEvents).toContainEqual({
      channel: 'companion-chat:delta:req_cancel_1',
      data: { type: 'error', error: '桌宠模型请求已取消', aborted: true }
    })
  })

  it('清空指定宠物的历史记录', async () => {
    const event = setup()
    mocks.clearHistory.mockResolvedValue(undefined)
    const res = await mocks.handlers.get('companion-chat:clear')!(event, 'pet_1')
    expect(res).toEqual({ success: true })
    expect(mocks.clearHistory).toHaveBeenCalledWith('pet_1')
  })
  it('取消未结束时保留请求标识并拒绝迟到的成功结果', async () => {
    const event = setup()
    let finish!: (text: string) => void
    mocks.streamChat.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve
        })
    )
    const send = mocks.handlers.get('companion-chat:send')!
    const abort = mocks.handlers.get('companion-chat:abort')!
    const pending = send(event, 'same_id', 'first')
    await abort(event, 'same_id')
    await expect(send(event, 'same_id', 'retry')).resolves.toEqual({
      success: false,
      error: '该请求已在处理中'
    })
    finish('late reply')
    await expect(pending).resolves.toMatchObject({ success: false, aborted: true })
    expect(event.sentEvents.some((item) => (item.data as { type: string }).type === 'done')).toBe(
      false
    )
  })
})
