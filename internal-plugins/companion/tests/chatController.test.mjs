import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createChatController, validateChatInput } from '../public/chatController.mjs'

test('validateChatInput trims whitespace and enforces length limits', () => {
  assert.equal(validateChatInput('  你好伙伴  '), '你好伙伴')
  assert.throws(() => validateChatInput('   '), /请输入/)
  assert.throws(() => validateChatInput(''), /请输入/)
  assert.throws(() => validateChatInput(null), /请输入/)
  assert.equal(validateChatInput('🐟'.repeat(2000)).length, 4000)
  assert.throws(() => validateChatInput('🐟'.repeat(2001)), /2000/)
})

test('load history maps messages correctly and handles failure gracefully', async () => {
  const api = {
    async getHistory() {
      return {
        ok: true,
        messages: [
          { role: 'user', content: '历史问题', ts: 1000 },
          { role: 'assistant', content: '历史回答', ts: 1001 }
        ]
      }
    }
  }
  const controller = createChatController(api, () => {})
  assert.equal(await controller.load(), true)
  assert.equal(controller.state.loaded, true)
  assert.equal(controller.state.messages.length, 2)
  assert.equal(controller.state.messages[0].text, '历史问题')
  assert.equal(controller.state.messages[1].text, '历史回答')

  api.getHistory = async () => {
    throw new Error('网络断开')
  }
  assert.equal(await controller.load(), false)
  assert.match(controller.state.error, /网络断开/)
})

test('send dispatches deltas in real-time and completes full text', async () => {
  let deltaListener = null
  let receivedReqId = null
  let receivedText = null
  const api = {
    onDelta(reqId, cb) {
      deltaListener = cb
      return () => {
        deltaListener = null
      }
    },
    async sendMessage(reqId, text) {
      receivedReqId = reqId
      receivedText = text
      // 模拟流式增量推入
      deltaListener({ type: 'delta', delta: '收到' })
      deltaListener({ type: 'delta', delta: '，你好！' })
      deltaListener({ type: 'done', text: '收到，你好！' })
      return { success: true, text: '收到，你好！' }
    }
  }

  const controller = createChatController(api, () => {})
  const sendPromise = controller.send('今天天气如何')
  assert.equal(controller.state.busy, true)
  assert.equal(controller.state.messages[0].text, '今天天气如何')
  assert.equal(await sendPromise, true)
  assert.equal(controller.state.busy, false)
  assert.equal(receivedText, '今天天气如何')
  assert.match(receivedReqId, /^req_/)
  assert.equal(controller.state.messages.length, 2)
  assert.equal(controller.state.messages[1].text, '收到，你好！')
  assert.equal(controller.state.messages[1].status, 'done')
})

test('busy state rejects concurrent sends', async () => {
  let resolveSend
  const api = {
    onDelta() {
      return () => {}
    },
    async sendMessage() {
      await new Promise((r) => {
        resolveSend = r
      })
      return { success: true, text: 'ok' }
    }
  }

  const controller = createChatController(api, () => {})
  const first = controller.send('第一条')
  assert.equal(controller.state.busy, true)
  const second = await controller.send('并发第二条')
  assert.equal(second, false)
  resolveSend()
  await first
  assert.equal(controller.state.busy, false)
})

test('abort stops ongoing generation without writing fake text', async () => {
  let abortCalled = false
  let deltaListener = null
  const api = {
    onDelta(reqId, cb) {
      deltaListener = cb
      return () => {
        deltaListener = null
      }
    },
    async sendMessage() {
      deltaListener({ type: 'delta', delta: '正在开始' })
      return { success: false, aborted: true }
    },
    async abort() {
      abortCalled = true
      return { success: true, aborted: true }
    }
  }

  const controller = createChatController(api, () => {})
  const pending = controller.send('请长篇大论')
  assert.equal(controller.state.busy, true)
  assert.equal(await controller.abort(), true)
  assert.equal(abortCalled, true)
  assert.equal(controller.state.busy, false)
  assert.equal(controller.state.notice, '已停止回复')
  await pending
})

test('failure does not fabricate success text or corrupt state', async () => {
  const api = {
    onDelta() {
      return () => {}
    },
    async sendMessage() {
      return { success: false, error: '模型服务故障' }
    }
  }

  const controller = createChatController(api, () => {})
  const res = await controller.send('你好')
  assert.equal(res, false)
  assert.equal(controller.state.busy, false)
  assert.match(controller.state.error, /模型服务故障/)
  // 未产生增量时移除空助手占位，仅保留用户消息
  assert.equal(controller.state.messages.length, 1)
  assert.equal(controller.state.messages[0].role, 'user')
})

test('clear empties chat messages and updates notice', async () => {
  let clearCalled = false
  const api = {
    async clearHistory() {
      clearCalled = true
      return { success: true }
    }
  }

  const controller = createChatController(api, () => {})
  controller.state.messages = [{ id: '1', role: 'user', text: 'hi', ts: 1 }]
  assert.equal(await controller.clear(), true)
  assert.equal(clearCalled, true)
  assert.equal(controller.state.messages.length, 0)
  assert.equal(controller.state.notice, '已清空对话记录。')
})

test('late cancelled request cannot reset or publish into a newer request', async () => {
  const resolvers = []
  const listeners = []
  const api = {
    onDelta(_id, callback) {
      listeners.push(callback)
      return () => {}
    },
    sendMessage() {
      return new Promise((resolve) => resolvers.push(resolve))
    },
    async abort() {
      return { success: true, aborted: true }
    }
  }
  const controller = createChatController(api, () => {})
  const first = controller.send('first')
  await controller.abort()
  const second = controller.send('second')
  const secondId = controller.state.currentRequestId
  listeners[0]({ type: 'delta', delta: 'stale' })
  resolvers[0]({ success: false, aborted: true })
  await first
  assert.equal(controller.state.busy, true)
  assert.equal(controller.state.currentRequestId, secondId)
  assert.equal(
    controller.state.messages.some((message) => message.text === 'stale'),
    false
  )
  resolvers[1]({ success: true, text: 'second reply' })
  assert.equal(await second, true)
})
