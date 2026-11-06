import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTodoController, parseDraft } from '../public/controller.mjs'

/**
 * 创建可独立控制的异步屏障。
 * @returns {{promise: Promise<void>, release: () => void}} 可释放的 Promise。
 */
function barrier() {
  let release
  const promise = new Promise((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/**
 * 建立不触发真实模型或真实磁盘的待办接口。
 * @returns {object} 可观测的本地接口。
 */
function fixture() {
  const items = [{ id: 'one', text: '原始待办', dueAt: null, done: false }]
  return {
    items,
    async list() {
      return items.map((item) => ({ ...item }))
    },
    async create(input) {
      const item = { ...input, id: 'two', done: false }
      items.push(item)
      return { ...item }
    },
    async update(id, patch) {
      const item = items.find((value) => value.id === id)
      Object.assign(item, patch)
      return { ...item }
    },
    async remove(id) {
      const index = items.findIndex((item) => item.id === id)
      if (index < 0) return false
      items.splice(index, 1)
      return true
    }
  }
}

test('draft validates code points and preserves optional time', () => {
  assert.deepEqual(parseDraft('  记录  ', ''), { text: '记录', dueAt: null })
  assert.equal(parseDraft('🐟'.repeat(200), '').text.length, 400)
  assert.throws(() => parseDraft('🐟'.repeat(201), ''), /200/)
  assert.throws(() => parseDraft('  ', ''), /请输入/)
  assert.throws(() => parseDraft('事项', 'not a date'), /时间/)
  assert.equal(parseDraft('事项', '2026-12-03T14:25').dueAt, new Date('2026-12-03T14:25').getTime())
})

test('one shared service handles load, create, toggle and delete', async () => {
  const api = fixture()
  const controller = createTodoController(api, () => {})
  assert.equal(await controller.load(), true)
  assert.equal(await controller.create(' 新事项 ', ''), true)
  assert.equal(api.items[1].text, '新事项')
  assert.equal(await controller.update('one', true), true)
  assert.equal(controller.state.items.find((item) => item.id === 'one').done, true)
  assert.equal(await controller.update('one', false), true)
  assert.equal(api.items[0].done, false)
  assert.equal(await controller.remove('one'), true)
  assert.deepEqual(
    controller.state.items.map((item) => item.id),
    ['two']
  )
})

test('failed load and create preserve existing state and allow retry', async () => {
  const api = fixture()
  const controller = createTodoController(api, () => {})
  await controller.load()
  api.list = async () => {
    throw new Error('读取失败')
  }
  assert.equal(await controller.load(), false)
  assert.equal(controller.state.items[0].text, '原始待办')
  assert.match(controller.state.error, /读取失败/)
  api.create = async () => {
    throw new Error('保存失败')
  }
  assert.equal(await controller.create('保留输入', ''), false)
  assert.equal(controller.state.items.length, 1)
  assert.match(controller.state.error, /保存失败/)
})

test('a failed first read cannot create a misleading partial list', async () => {
  let created = false
  const api = {
    list: async () => {
      throw new Error('读取失败')
    },
    create: async () => {
      created = true
    }
  }
  const controller = createTodoController(api, () => {})
  assert.equal(await controller.create('草稿', ''), false)
  assert.equal(created, false)
  assert.equal(controller.state.loaded, false)
})

test('only one operation is active and UI state releases after completion', async () => {
  const wait = barrier()
  const api = fixture()
  api.list = async () => {
    await wait.promise
    return []
  }
  const controller = createTodoController(api, () => {})
  const loading = controller.load()
  assert.equal(controller.state.busy, true)
  assert.equal(await controller.create('重复提交', ''), false)
  wait.release()
  assert.equal(await loading, true)
  assert.equal(controller.state.busy, false)
})

test('missing record deletion does not report success', async () => {
  const api = fixture()
  const controller = createTodoController(api, () => {})
  await controller.load()
  assert.equal(await controller.remove('missing'), false)
  assert.match(controller.state.error, /不存在/)
  assert.equal(controller.state.items.length, 1)
})

test('editing updates the shared record and leaves the saved value intact on failure', async () => {
  const api = fixture()
  const controller = createTodoController(api, () => {})
  await controller.load()
  assert.equal(await controller.edit('one', '  新名称  ', '2026-12-03T14:25', true), true)
  assert.equal(api.items[0].text, '新名称')
  assert.equal(api.items[0].dueAt, new Date('2026-12-03T14:25').getTime())
  api.items[0].dueAt += 12345
  assert.equal(await controller.edit('one', '只修改正文', '2026-12-03T14:25', false), true)
  assert.equal(api.items[0].dueAt, new Date('2026-12-03T14:25').getTime() + 12345)
  api.update = async () => {
    throw new Error('写入失败')
  }
  assert.equal(await controller.edit('one', '未保存草稿', '', true), false)
  assert.equal(controller.state.items[0].text, '只修改正文')
  assert.match(controller.state.error, /写入失败/)
})

test('broadcast snapshot applies immediately and reload stays consistent', async () => {
  const api = fixture()
  const controller = createTodoController(api, () => {})
  assert.equal(await controller.load(), true)
  // 兼容视图写入后由宿主推送完整快照，无需本地猜测或再次点击刷新。
  api.items.push({ id: 'three', text: '兼容视图新增', dueAt: null, done: false })
  assert.equal(controller.applySnapshot(api.items.map((item) => ({ ...item }))), true)
  assert.equal(
    controller.state.items.some((item) => item.id === 'three'),
    true
  )
  assert.equal(controller.applySnapshot(null), false)
  assert.equal(controller.state.items.length, 2)
  // 重开页面仍从同一存储读取到相同内容。
  await controller.load()
  assert.deepEqual(
    controller.state.items.map((item) => item.id),
    ['one', 'three']
  )
})

test('a broadcast arriving before the create response does not duplicate the row', async () => {
  const api = fixture()
  let controller
  api.create = async (input) => {
    const item = { ...input, id: 'two', done: false }
    api.items.push(item)
    // 模拟广播先于 IPC 响应到达。
    controller.applySnapshot(api.items.map((value) => ({ ...value })))
    return { ...item }
  }
  controller = createTodoController(api, () => {})
  await controller.load()
  assert.equal(await controller.create('新事项', ''), true)
  assert.deepEqual(controller.state.items.map((item) => item.id).sort(), ['one', 'two'])
})

test('a late update response cannot replace a newer broadcast', async () => {
  const api = fixture()
  const wait = barrier()
  api.update = async () => {
    await wait.promise
    return { id: 'one', text: '原始待办', dueAt: null, done: true }
  }
  const controller = createTodoController(api, () => {})
  await controller.load()
  const pending = controller.update('one', true)
  api.items[0] = { id: 'one', text: '其他入口的新正文', dueAt: null, done: true }
  controller.applySnapshot(api.items.map((item) => ({ ...item })))
  wait.release()
  assert.equal(await pending, true)
  assert.equal(controller.state.items[0].text, '其他入口的新正文')
})

test('a delayed list response cannot replace a later broadcast', async () => {
  const api = fixture()
  const wait = barrier()
  api.list = async () => {
    await wait.promise
    return [{ id: 'one', text: '旧正文', dueAt: null, done: false }]
  }
  const controller = createTodoController(api, () => {})
  const pending = controller.load()
  controller.applySnapshot([{ id: 'one', text: '新正文', dueAt: null, done: false }])
  wait.release()
  assert.equal(await pending, true)
  assert.equal(controller.state.items[0].text, '新正文')
})

test('editing rejects a changed record and keeps the user draft', async () => {
  const api = fixture()
  const controller = createTodoController(api, () => {})
  await controller.load()
  const baseline = { text: '原始待办', dueAt: null }
  api.items[0].text = '其他入口的修改'
  assert.equal(await controller.edit('one', '原始待办', '2026-12-03T14:25', true, baseline), false)
  assert.equal(api.items[0].text, '其他入口的修改')
  assert.match(controller.state.error, /其他入口修改/)
})

test('editing only the due time does not write unchanged text', async () => {
  const api = fixture()
  const originalUpdate = api.update
  let savedPatch
  api.update = async (id, patch) => {
    savedPatch = patch
    return originalUpdate(id, patch)
  }
  const controller = createTodoController(api, () => {})
  await controller.load()
  assert.equal(
    await controller.edit('one', '原始待办', '2026-12-03T14:25', true, {
      text: '原始待办',
      dueAt: null
    }),
    true
  )
  assert.deepEqual(savedPatch, { dueAt: new Date('2026-12-03T14:25').getTime() })
})

test('refresh failure after a completed write does not report that the write failed', async () => {
  const api = fixture()
  const controller = createTodoController(api, () => {})
  await controller.load()
  api.create = async (input) => {
    const item = { ...input, id: 'two', done: false }
    controller.applySnapshot([item])
    api.list = async () => {
      throw new Error('offline')
    }
    return item
  }
  assert.equal(await controller.create('已保存', ''), true)
  assert.match(controller.state.error, /已保存.*刷新失败/)
})
