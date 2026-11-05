/**
 * 校验用户输入并转换为宿主支持的本地到期时间。
 * @param {string} inputText 待办正文。
 * @param {string} inputDue datetime-local 值或空字符串。
 * @returns {{text: string, dueAt: number|null}} 规范化后的新增参数。
 * @throws 正文或到期时间无效时抛出可展示的错误。
 */
export function parseDraft(inputText, inputDue) {
  const text = inputText.trim()
  if (!text) throw new Error('请输入待办内容。')
  if (Array.from(text).length > 200) throw new Error('待办内容最多 200 个字符。')
  if (!inputDue) return { text, dueAt: null }
  const dueAt = new Date(inputDue).getTime()
  if (!Number.isFinite(dueAt)) throw new Error('请选择有效的到期时间。')
  return { text, dueAt }
}

/**
 * 创建只通过宿主服务读写的待办页面状态。
 * @param {object} api 已授权的具名待办接口。
 * @param {(state: object) => void} changed 状态更新通知。
 * @returns {{state: object, load: Function, create: Function, update: Function, edit: Function, remove: Function}} 页面控制器。
 */
export function createTodoController(api, changed) {
  const state = { items: [], loaded: false, busy: false, error: '', notice: '' }
  let snapshotVersion = 0
  /**
   * 发布当前状态。
   * @returns {void} 无返回值。
   */
  function render() {
    changed(state)
  }
  /**
   * 读取完整清单；期间若收到广播，保留更新的广播结果。
   * @returns {Promise<void>} 读取完成后的 Promise。
   * @throws 服务返回无效清单或读取失败时抛错。
   */
  async function readItems() {
    const version = snapshotVersion
    const items = await api.list()
    if (!Array.isArray(items)) throw new Error('待办服务返回了无效的清单，请重试。')
    // 列表请求在较新的广播之后返回时不能倒退页面状态。
    if (version === snapshotVersion) state.items = items
    state.loaded = true
  }
  /**
   * 变更已保存后重新读取；读取失败不能把已完成写入误报为失败。
   * @returns {Promise<void>} 刷新尝试结束后的 Promise。
   */
  async function refreshAfterWrite() {
    try {
      await readItems()
    } catch {
      state.error = '操作已保存，但清单刷新失败，请点击刷新。'
    }
  }
  /**
   * 串行执行一次页面操作，失败时保留已有内容。
   * @param {() => Promise<void>} operation 要执行的操作。
   * @returns {Promise<boolean>} 是否成功完成。
   */
  async function run(operation) {
    if (state.busy) return false
    state.busy = true
    state.error = ''
    state.notice = ''
    render()
    try {
      if (!api) throw new Error('待办服务暂不可用，请重新打开应用。')
      await operation()
      return true
    } catch (error) {
      state.error = error instanceof Error && error.message ? error.message : '操作失败，请重试。'
      return false
    } finally {
      state.busy = false
      render()
    }
  }
  return {
    state,
    /**
     * 从唯一服务读取清单，失败时不清除已展示的内容。
     * @returns {Promise<boolean>} 是否读取成功。
     */
    load: () =>
      run(async () => {
        await readItems()
      }),
    /**
     * 校验并创建待办；调用方仅在成功时清空草稿。
     * @param {string} text 用户输入的正文。
     * @param {string} due 用户输入的本地到期时间。
     * @returns {Promise<boolean>} 是否创建成功。
     */
    create: (text, due) =>
      run(async () => {
        const draft = parseDraft(text, due)
        // 首次读取失败时先恢复完整清单，避免新记录被误认为唯一记录。
        if (!state.loaded) {
          await readItems()
        }
        const version = snapshotVersion
        const item = await api.create(draft)
        // 若请求期间已有广播，重新读取而不是覆盖可能更新的记录。
        if (version !== snapshotVersion) await refreshAfterWrite()
        else state.items = [item, ...state.items.filter((current) => current.id !== item.id)]
        state.loaded = true
        state.notice = '已添加待办。'
      }),
    /**
     * 更新指定记录的完成状态。
     * @param {string} id 稳定待办 ID。
     * @param {boolean} done 新的完成状态。
     * @returns {Promise<boolean>} 是否更新成功。
     */
    update: (id, done) =>
      run(async () => {
        const version = snapshotVersion
        const item = await api.update(id, { done })
        if (version !== snapshotVersion) await refreshAfterWrite()
        else state.items = state.items.map((current) => (current.id === id ? item : current))
        state.notice = done ? '已完成待办。' : '已重新打开待办。'
      }),
    /**
     * 保存待办正文和到期时间，失败时由页面保留草稿。
     * @param {string} id 稳定待办 ID。
     * @param {string} text 编辑后的正文。
     * @param {string} due 编辑后的本地到期时间。
     * @param {boolean} dueChanged 用户是否修改过到期时间。
     * @param {object} [baseline] 开始编辑时的原始记录。
     * @returns {Promise<boolean>} 是否保存成功。
     */
    edit: (id, text, due, dueChanged, baseline) =>
      run(async () => {
        const draft = parseDraft(text, dueChanged ? due : '')
        if (baseline) {
          // 保存前主动读取一次，阻止已经观察到的其他入口编辑被旧草稿覆盖。
          await readItems()
          const current = state.items.find((item) => item.id === id)
          if (!current || current.text !== baseline.text || current.dueAt !== baseline.dueAt)
            throw new Error('这条待办已在其他入口修改，请复制草稿后取消编辑并重新打开。')
        }
        // 仅发送用户修改的字段，未编辑时间时保留秒和毫秒。
        const patch = baseline ? {} : { text: draft.text }
        if (!baseline || draft.text !== baseline.text) patch.text = draft.text
        if (dueChanged) patch.dueAt = draft.dueAt
        if (!Object.keys(patch).length) return
        const version = snapshotVersion
        // 同时交给存储队列校验基线，关闭读取与写入之间的竞态。
        const item = await api.update(id, patch, baseline)
        if (version !== snapshotVersion) await refreshAfterWrite()
        else state.items = state.items.map((current) => (current.id === id ? item : current))
        state.notice = '已保存待办。'
      }),
    /**
     * 删除指定待办；不存在时明确提示并保留列表。
     * @param {string} id 稳定待办 ID。
     * @returns {Promise<boolean>} 是否删除成功。
     */
    remove: (id) =>
      run(async () => {
        const version = snapshotVersion
        if (!(await api.remove(id))) throw new Error('这条待办已不存在，请重新读取。')
        if (version !== snapshotVersion) await refreshAfterWrite()
        else state.items = state.items.filter((current) => current.id !== id)
        state.notice = '已删除待办。'
      }),
    /**
     * 应用宿主广播的完整快照，不触碰忙碌标记或页面编辑草稿。
     * @param {Array<object>} items 宿主推送的最新清单。
     * @returns {boolean} 清单有效并已应用时为 true。
     */
    applySnapshot: (items) => {
      if (!Array.isArray(items)) return false
      snapshotVersion += 1
      state.items = items
      state.loaded = true
      render()
      return true
    }
  }
}
