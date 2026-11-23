import { describe, expect, it, vi } from 'vitest'
import {
  cloneFlow,
  createFlowStep,
  defaultFlows,
  duplicateFlowName,
  flowFeatures,
  validateFlowConfig
} from '../../internal-plugins/string-tools/public/flowModel.mjs'
import { createFlowStorage } from '../../internal-plugins/string-tools/public/flowStorage.mjs'
import {
  rankQuickActions,
  readQuickActions,
  updateQuickActions
} from '../../internal-plugins/string-tools/public/quickActions.mjs'

/**
 * 构造含修订冲突与动态指令的隔离宿主替身。
 * @returns 可检查数据边界和失败行为的宿主。
 */
function host() {
  let document: any = null
  let version = 0
  const features = new Map<string, any>()
  return {
    db: {
      get: vi.fn(() => document && cloneFlow(document)),
      put: vi.fn((doc: any) => {
        if (document && document._rev !== doc._rev) return { error: 'conflict' }
        document = { ...cloneFlow(doc), _rev: String(++version) }
        return { ok: true, rev: document._rev }
      })
    },
    getFeatures: vi.fn(() => [...features.values()]),
    setFeature: vi.fn((feature: any) => {
      features.set(feature.code, cloneFlow(feature))
      return { success: true }
    }),
    removeFeature: vi.fn((code: string) => features.delete(code))
  }
}

describe('quick actions', () => {
  it('uses the default order to break ties and preserves pin order and usage', () => {
    const { db } = host()
    expect(rankQuickActions(readQuickActions(db).preferences)).toEqual([
      'comma-to-lines',
      'lines-to-comma',
      'remove-newlines',
      'unique-lines'
    ])
    updateQuickActions(db, 'replace', 'use')
    updateQuickActions(db, 'join', 'use')
    updateQuickActions(db, 'join', 'use')
    updateQuickActions(db, 'url', 'pin')
    updateQuickActions(db, 'json-format', 'pin')
    expect(rankQuickActions(readQuickActions(db).preferences)).toEqual([
      'url',
      'json-format',
      'join',
      'replace'
    ])
    updateQuickActions(db, 'sql', 'pin')
    updateQuickActions(db, 'case', 'pin')
    expect(() => updateQuickActions(db, 'lines', 'pin')).toThrow('已固定 4 个')
    updateQuickActions(db, 'json-format', 'unpin')
    expect(rankQuickActions(readQuickActions(db).preferences)).toEqual([
      'url',
      'sql',
      'case',
      'join'
    ])
  })

  it('merges a usage event after a concurrent revision update', () => {
    const { db } = host()
    const write = db.put.getMockImplementation()!
    updateQuickActions(db, 'replace', 'use')
    db.put.mockImplementationOnce(() => {
      const doc = db.get()
      const preferences = JSON.parse(doc.data)
      preferences.pinned.push('url')
      write({ ...doc, data: JSON.stringify(preferences) })
      return { error: 'conflict', name: 'conflict' }
    })
    expect(updateQuickActions(db, 'replace', 'use')).toEqual({
      pinned: ['url'],
      counts: { replace: 2 }
    })
  })
})

describe('string processing flows', () => {
  it('accepts saved replacement rules both before and after newline support', () => {
    const flows = defaultFlows()
    const step = createFlowStep('replace')
    step.options.replacement = '\\n'
    delete step.options.interpretNewlines
    flows[0].steps[0] = step
    const config = { version: 1, initialized: true, favorites: flows }
    expect(validateFlowConfig(config)).toEqual(config)
    step.options.interpretNewlines = true
    expect(validateFlowConfig(config)).toEqual(config)
    step.options.interpretNewlines = 'true'
    expect(() => validateFlowConfig(config)).toThrow('interpretNewlines')
  })

  it('initializes exactly three independent presets and complete tool options', () => {
    const flows = defaultFlows()
    expect(flows.map((flow: any) => flow.name)).toEqual(['SQL IN', '整理行', '多行转逗号'])
    expect(flows[2].steps[0].options.unique).toBe(false)
    const step = createFlowStep('replace')
    const other = createFlowStep('replace')
    step.options.search = 'changed'
    expect(other.options.search).toBe('')
    expect(
      validateFlowConfig({ version: 1, initialized: true, favorites: flows }).favorites
    ).toEqual(flows)
  })

  it('rejects unknown tools, option values, incomplete options, identities and duplicate names', () => {
    const flows = defaultFlows()
    const config = { version: 1, initialized: true, favorites: flows }
    flows[0].steps[0].tool = 'unknown'
    expect(() => validateFlowConfig(config)).toThrow('未知步骤')
    flows[0].steps[0] = createFlowStep('url')
    flows[0].steps[0].options.mode = 'bad'
    expect(() => validateFlowConfig(config)).toThrow('mode')
    flows[0].steps[0] = createFlowStep('url')
    delete flows[0].steps[0].options.plusAsSpace
    expect(() => validateFlowConfig(config)).toThrow('plusAsSpace')
    flows[0].steps[0] = createFlowStep('url')
    flows[0].id = 'bad/code'
    expect(() => validateFlowConfig(config)).toThrow('身份')
    flows[0].id = 'valid'
    flows[0].name = flows[1].name
    expect(() => validateFlowConfig(config)).toThrow('名称')
  })

  it('creates independent copy drafts and collision-free names', () => {
    const flows = defaultFlows()
    const copy = cloneFlow(flows[0])
    copy.steps[0].options.trim = false
    expect(flows[0].steps[0].options.trim).toBe(true)
    expect(duplicateFlowName('SQL IN', flows)).toBe('SQL IN 副本')
    flows.push({ ...copy, name: 'SQL IN 副本' })
    expect(duplicateFlowName('SQL IN', flows)).toBe('SQL IN 副本 2')
  })

  it('persists empty lists instead of reinitializing and never stores execution text', () => {
    const api = host()
    const storage = createFlowStorage(api)
    const flows = storage.read()
    expect(flows).toHaveLength(3)
    storage.write([])
    expect(createFlowStorage(api).read()).toEqual([])
    const doc = api.db.get()
    expect(Object.keys(JSON.parse(doc.data))).toEqual(['version', 'initialized', 'favorites'])
    expect(doc.data).not.toMatch(/source|output|result|history/)
  })

  it('preserves bad data and rejects write failures without advancing revision', () => {
    const api = host()
    api.db.get.mockReturnValue({ _rev: '1', data: '{bad' })
    expect(() => createFlowStorage(api).read()).toThrow('未覆盖')
    expect(api.db.put).not.toHaveBeenCalled()
    const valid = host()
    const storage = createFlowStorage(valid)
    const flows = storage.read()
    valid.db.put.mockReturnValueOnce({ error: 'disk full' } as any)
    expect(() => storage.write(flows)).toThrow('disk full')
    storage.write(flows)
    expect(createFlowStorage(valid).read()).toEqual(flows)
  })

  it('preserves unknown fields without silently re-saving a reduced configuration', () => {
    const api = host()
    const config = {
      version: 1,
      initialized: true,
      favorites: defaultFlows(),
      future: { value: 1 }
    }
    api.db.get.mockReturnValue({ _rev: '1', data: JSON.stringify(config) })
    let failure: any
    try {
      createFlowStorage(api).read()
    } catch (error) {
      failure = error
    }
    expect(failure.message).toContain('未知配置字段')
    expect(failure.usableFavorites).toHaveLength(3)
    expect(api.db.put).not.toHaveBeenCalled()
    const storage = createFlowStorage(api)
    expect(() => storage.read()).toThrow('未知配置字段')
    expect(() => storage.write(failure.usableFavorites)).toThrow('已停止覆盖')
  })

  it('keeps recognized presets usable when one stored flow contains an unknown step', () => {
    const api = host()
    const favorites = defaultFlows()
    favorites[0].steps[0].tool = 'future-tool'
    api.db.get.mockReturnValue({
      _rev: '1',
      data: JSON.stringify({ version: 1, initialized: true, favorites })
    })
    let failure: any
    try {
      createFlowStorage(api).read()
    } catch (error) {
      failure = error
    }
    expect(failure.usableFavorites.map((flow: any) => flow.name)).toEqual(['整理行', '多行转逗号'])
    expect(api.db.put).not.toHaveBeenCalled()
  })

  it('rejects stale window writes through revision conflicts', () => {
    const api = host()
    const first = createFlowStorage(api)
    const flows = first.read()
    const second = createFlowStorage(api)
    second.read()
    first.write(flows)
    expect(() => second.write([])).toThrow('conflict')
    expect(createFlowStorage(api).read()).toHaveLength(3)
  })

  it('renames commands with stable IDs, removes deleted flows and preserves foreign features', () => {
    const api = host()
    const storage = createFlowStorage(api)
    const flows = storage.read()
    api.setFeature({ code: 'other-feature', cmds: ['unrelated'] })
    storage.syncFeatures(flows)
    const code = flowFeatures(flows)[0].code
    flows[0].name = '新的SQL流'
    storage.syncFeatures(flows)
    expect(api.getFeatures().find((feature: any) => feature.code === code).cmds).toContain(
      '字符串流 新的SQL流'
    )
    storage.syncFeatures([])
    expect(api.getFeatures()).toEqual([{ code: 'other-feature', cmds: ['unrelated'] }])
  })

  it('reports projection failures, keeps rules and permits retry', () => {
    const api = host()
    const storage = createFlowStorage(api)
    const flows = storage.read()
    api.setFeature.mockReturnValueOnce({ success: false, error: 'unavailable' } as any)
    expect(() => storage.syncFeatures(flows)).toThrow('unavailable')
    expect(createFlowStorage(api).read()).toEqual(flows)
    storage.syncFeatures(flows)
    expect(api.getFeatures()).toHaveLength(3)
    const calls = api.setFeature.mock.calls.length
    storage.syncFeatures(flows)
    expect(api.setFeature).toHaveBeenCalledTimes(calls)
  })

  it('detects a host success acknowledgement that failed to persist the projection', () => {
    const api = host()
    const storage = createFlowStorage(api)
    const flows = storage.read()
    api.setFeature.mockImplementation(() => ({ success: true }))
    expect(() => storage.syncFeatures(flows)).toThrow('回读不一致')
    expect(createFlowStorage(api).read()).toEqual(flows)
  })
})
