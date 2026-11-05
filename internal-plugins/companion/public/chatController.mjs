/**
 * 校验用户输入的对话文本。
 * @param {string} inputText 用户输入。
 * @returns {string} 规范化后的正文。
 * @throws 正文为空或超过字数上限时抛错。
 */
export function validateChatInput(inputText) {
  const text = (inputText ?? '').trim()
  if (!text) throw new Error('请输入消息内容。')
  if (Array.from(text).length > 2000) throw new Error('消息内容最多 2000 个字符。')
  return text
}

/**
 * 创建轻量与完整页共享的对话会话控制器。
 * @param {object} api 已授权的具名对话接口。
 * @param {(state: object) => void} changed 状态更新通知。
 * @returns {object} 对话控制器。
 */
export function createChatController(api, changed) {
  const state = {
    messages: [],
    loaded: false,
    busy: false,
    error: '',
    notice: '',
    currentRequestId: null
  }

  /**
   * 发布当前状态更新。
   * @returns {void} 无返回值。
   */
  function render() {
    changed(state)
  }

  return {
    state,

    /**
     * 从宿主读取历史对话，保留当前已展示的未提交草稿。
     * @param {string} [petId] 伙伴标识。
     * @returns {Promise<boolean>} 是否读取成功。
     */
    async load(petId) {
      if (!api) {
        state.error = '对话服务暂不可用。'
        render()
        return false
      }
      try {
        const result = await api.getHistory(petId)
        if (result && Array.isArray(result.messages)) {
          state.messages = result.messages.map((item, index) => ({
            id: `hist_${item.ts || Date.now()}_${index}`,
            role: item.role,
            text: item.content || item.text || '',
            ts: item.ts || Date.now(),
            status: 'done'
          }))
        }
        state.loaded = true
        state.error = ''
        render()
        return true
      } catch (err) {
        state.error = err instanceof Error ? err.message : '读取历史记录失败。'
        render()
        return false
      }
    },

    /**
     * 发送一条消息，建立流式监听并在成功后追加至历史。
     * @param {string} inputText 用户输入的正文。
     * @param {string} [petId] 伙伴标识。
     * @returns {Promise<boolean>} 请求是否成功完成。
     */
    async send(inputText, petId) {
      if (state.busy) return false
      let text
      try {
        text = validateChatInput(inputText)
      } catch (err) {
        state.error = err instanceof Error ? err.message : '消息内容无效。'
        render()
        return false
      }

      if (!api) {
        state.error = '对话服务暂不可用。'
        render()
        return false
      }

      const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
      const now = Date.now()
      const userMsg = {
        id: `msg_u_${now}`,
        role: 'user',
        text,
        ts: now,
        status: 'done'
      }
      const assistantMsg = {
        id: `msg_a_${now + 1}`,
        role: 'assistant',
        text: '',
        ts: now,
        status: 'pending'
      }

      state.messages = [...state.messages, userMsg, assistantMsg]
      state.busy = true
      state.currentRequestId = requestId
      state.error = ''
      state.notice = ''
      render()

      let unsubDelta = null
      if (typeof api.onDelta === 'function') {
        unsubDelta = api.onDelta(requestId, (event) => {
          // 只允许当前请求发布增量，避免取消后的延迟事件污染新会话。
          if (state.currentRequestId !== requestId || !event) return
          if (event.type === 'delta' && typeof event.delta === 'string') {
            assistantMsg.text += event.delta
            assistantMsg.status = 'streaming'
            render()
          } else if (event.type === 'done' && typeof event.text === 'string') {
            assistantMsg.text = event.text
            assistantMsg.status = 'done'
            render()
          } else if (event.type === 'error') {
            if (event.aborted) {
              assistantMsg.status = 'aborted'
              state.notice = '已停止回复'
            } else {
              assistantMsg.status = 'error'
              state.error = event.error || '生成失败'
            }
            render()
          }
        })
      }

      try {
        const response = await api.sendMessage(requestId, text, petId)
        if (state.currentRequestId !== requestId) return false
        if (!response || response.success === false) {
          if (response?.aborted) {
            assistantMsg.status = 'aborted'
            state.notice = '已停止回复'
          } else {
            assistantMsg.status = 'error'
            state.error = response?.error || '模型调用失败'
          }
          // 若未收到任何增量即失败/中断，移除空的占位条目
          if (!assistantMsg.text) {
            state.messages = state.messages.filter((m) => m.id !== assistantMsg.id)
          }
          return false
        }
        if (response.text && !assistantMsg.text) {
          assistantMsg.text = response.text
        }
        assistantMsg.status = 'done'
        return true
      } catch (err) {
        if (state.currentRequestId !== requestId) return false
        state.error = err instanceof Error ? err.message : '发送失败，请重试。'
        assistantMsg.status = 'error'
        if (!assistantMsg.text) {
          state.messages = state.messages.filter((m) => m.id !== assistantMsg.id)
        }
        return false
      } finally {
        if (typeof unsubDelta === 'function') {
          try {
            unsubDelta()
          } catch {
            // 忽略解绑异常
          }
        }
        // 旧请求的清理不得释放后来请求的忙碌状态。
        if (state.currentRequestId === requestId) {
          state.busy = false
          state.currentRequestId = null
          render()
        }
      }
    },

    /**
     * 中断当前正在处理的生成请求。
     * @returns {Promise<boolean>} 中断指令是否已发送。
     */
    async abort() {
      if (!state.busy || !state.currentRequestId || !api) return false
      const reqId = state.currentRequestId
      try {
        await api.abort(reqId)
        if (state.currentRequestId !== reqId) return true
        state.notice = '已停止回复'
        state.busy = false
        state.currentRequestId = null
        // 清理空的正文占位
        state.messages = state.messages.filter(
          (m) => !(m.role === 'assistant' && m.status === 'pending' && !m.text)
        )
        render()
        return true
      } catch {
        return false
      }
    },

    /**
     * 清空指定宠物的全部历史记录。
     * @param {string} [petId] 宠物标识。
     * @returns {Promise<boolean>} 清空是否成功。
     */
    async clear(petId) {
      if (state.busy) await this.abort()
      if (!api) return false
      try {
        await api.clearHistory(petId)
        state.messages = []
        state.notice = '已清空对话记录。'
        state.error = ''
        render()
        return true
      } catch (err) {
        state.error = err instanceof Error ? err.message : '清空历史失败。'
        render()
        return false
      }
    }
  }
}
