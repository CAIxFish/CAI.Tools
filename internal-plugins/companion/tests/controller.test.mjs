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
