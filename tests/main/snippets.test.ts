import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  extractTemplateVariables,
  hasInteractiveVariables,
  parseSnippetPackJson,
  renderSnippetTemplate,
  searchSnippets
} from '../../src/shared/snippets'
import {
  convertAihotPromptToSnippet,
  parseAihotPromptsHtml
} from '../../src/main/core/snippets/aihotPromptsImporter'
import { buildInitialBuiltinSnippets } from '../../src/main/core/snippets/builtinPacks'

const { mockStore, mockLmdb } = vi.hoisted(() => {
  const store = new Map<string, any>()
  return {
    mockStore: store,
    mockLmdb: {
      get: vi.fn((id: string) => store.get(id) ?? null),
      put: vi.fn((doc: any) => {
        const nextRev = `1-${Math.random().toString(36).slice(2, 8)}`
        const saved = { ...doc, _rev: nextRev }
        store.set(doc._id, saved)
        return { ok: true, id: doc._id, rev: nextRev }
      })
    }
  }
})

vi.mock('electron', () => ({
  app: { on: vi.fn() },
  clipboard: {
    readText: vi.fn(() => 'mock-clipboard'),
    writeText: vi.fn()
  },
  net: {
    fetch: vi.fn()
  }
}))

vi.mock('../../src/main/core/lmdb/lmdbInstance', () => ({
  default: mockLmdb
}))

vi.mock('../../src/main/core/native/index.js', () => ({
  WindowManager: {
    simulatePaste: vi.fn(() => true),
    simulateKeyboardTap: vi.fn(() => true)
  }
}))

import { SnippetManager } from '../../src/main/core/snippets/snippetManager'

describe('snippets shared template engine & search', () => {
  it('解析系统变量、默认交互变量与 aihot.news 风格填空，并计算光标左移步数', () => {
    const content =
      '日期={{date}} 时间={{datetime}} UUID={{uuid}} 剪贴板={{clipboard}}\n请解释 {{填写概念或问题}}，附带代码：\n{{粘贴报错或代码}}\n行数={{input:行数:200}} 结束{{cursor}}尾缀'
    const vars = extractTemplateVariables(content)
    expect(vars).toEqual([
      {
        key: '填写概念或问题',
        label: '填写概念或问题',
        defaultValue: '',
        preferClipboard: false
      },
      {
        key: '粘贴报错或代码',
        label: '粘贴报错或代码',
        defaultValue: '',
        preferClipboard: true
      },
      {
        key: '行数',
        label: '行数',
        defaultValue: '200',
        preferClipboard: false
      }
    ])

    const rendered = renderSnippetTemplate(
      content,
      {
        填写概念或问题: '索引下推',
        粘贴报错或代码: 'SELECT 1'
      },
      {
        now: new Date(2026, 11, 25, 9, 8, 7),
        clipboardText: 'CLIP',
        uuid: () => '00000000-0000-4000-8000-000000000001'
      }
    )

    expect(rendered.text).toContain('日期=2026-12-25 时间=2026-12-25 09:08:07')
    expect(rendered.text).toContain('UUID=00000000-0000-4000-8000-000000000001 剪贴板=CLIP')
    expect(rendered.text).toContain('请解释 索引下推，附带代码：\nSELECT 1\n行数=200 结束尾缀')
    expect(rendered.cursorOffsetLeft).toBe(2)
  })

  it('忽略 Docker Go template 表达式（{{.Names}} / {{range ...}} / {{end}}）并原样保留', () => {
    const psCmd = 'docker ps -a --format "table {{.Names}}\\t{{.Status}}\\t{{.Ports}}"'
    expect(hasInteractiveVariables(psCmd)).toBe(false)
    expect(extractTemplateVariables(psCmd)).toEqual([])
    expect(renderSnippetTemplate(psCmd).text).toBe(psCmd)

    const inspectCmd =
      'docker inspect -f "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}" {{容器名或ID}}'
    const vars = extractTemplateVariables(inspectCmd)
    expect(vars).toHaveLength(1)
    expect(vars[0].key).toBe('容器名或ID')

    const rendered = renderSnippetTemplate(inspectCmd, { 容器名或ID: 'redis-prod' })
    expect(rendered.text).toBe(
      'docker inspect -f "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}" redis-prod'
    )
  })

  it('搜索排序优先触发词精确命中与高频条目', () => {
    const builtins = buildInitialBuiltinSnippets()
    const byKeyword = searchSnippets(builtins, ';dk-logs', 5)
    expect(byKeyword[0]?.keyword).toBe(';dk-logs')

    const byTitle = searchSnippets(builtins, '打破认知盲区', 5)
    expect(byTitle[0]?.id).toBe('aihot:blind-spots')

    const sqlResults = searchSnippets(builtins, 'sqlserver 阻塞', 5)
    expect(sqlResults.length).toBeGreaterThan(0)
    expect(sqlResults[0]?.category).toBe('sqlserver')
  })
})

describe('aihot.news HTML importer & builtin packs', () => {
  it('内置首包完整包含 28 条 aihot.news 提示词、14 条 Docker 与 14 条 SQL Server 命令', () => {
    const items = buildInitialBuiltinSnippets()
    const aihotItems = items.filter((item) => item.category === 'ai-prompts')
    const dockerItems = items.filter((item) => item.category === 'docker')
    const sqlItems = items.filter((item) => item.category === 'sqlserver')

    expect(aihotItems).toHaveLength(28)
    expect(dockerItems).toHaveLength(14)
    expect(sqlItems).toHaveLength(14)
    expect(new Set(items.map((item) => item.id)).size).toBe(56)

    // 确认无填空 Docker 命令不会被 Go template 误判为交互模板。
    const dkPs = dockerItems.find((item) => item.keyword === ';dk-ps')
    expect(dkPs).toBeDefined()
    expect(hasInteractiveVariables(dkPs!.content)).toBe(false)
  })

  it('解析 React Router turbo-stream 页面中的提示词数组', () => {
    const turboPayload = [
      { _1: 2 },
      'loaderData',
      { _3: 4 },
      'prompts-frame',
      { _5: 6 },
      'prompts',
      [7],
      { _8: 9, _10: 11, _12: 13, _14: 15, _16: 17, _18: 19 },
      'slug',
      'demo-slug',
      'category',
      'coding',
      'title',
      '演示提示词',
      'what',
      '用于验证 turbo-stream 解码',
      'text',
      '请审查以下代码：{{粘贴代码}}',
      'keywords',
      '审查 代码'
    ]
    const html = `<script>window.__reactRouterContext.streamController.enqueue(${JSON.stringify(
      JSON.stringify(turboPayload)
    )});</script>`

    const parsed = parseAihotPromptsHtml(html)
    expect(parsed).toHaveLength(1)
    const converted = convertAihotPromptToSnippet(parsed[0])
    expect(converted).toMatchObject({
      id: 'aihot:demo-slug',
      title: '演示提示词',
      keyword: ';ai-demo-slug',
      category: 'ai-prompts',
      origin: 'aihot',
      sourceUrl: 'https://aihot.news/prompts/demo-slug'
    })
    expect(converted.tags).toContain('Coding')
    expect(converted.tags).toContain('审查')
  })
})

describe('SnippetManager persistence, sync, pack IO & execution', () => {
  beforeEach(() => {
    mockStore.clear()
    vi.clearAllMocks()
  })

  it('首次加载自动写入 56 条内置种子并支持增删改与恢复内置包', () => {
    const manager = new SnippetManager()
    const snapshot = manager.getSnapshot()
    expect(snapshot.items).toHaveLength(56)

    const created = manager.upsertSnippet({
      title: '我的常用工单回复',
      keyword: ';reply-ok',
      category: 'custom',
      tags: ['客服'],
      content: '已收到，将于 {{date}} 前处理完成。'
    })
    expect(created.id).toMatch(/^custom:/)
    expect(manager.getSnapshot().items).toHaveLength(57)

    // 删除一条内置 Docker 命令，再通过 restoreBuiltinPacks 补回，不影响自定义条目。
    expect(manager.deleteSnippet('builtin:docker:ps-all')).toBe(true)
    expect(manager.getSnapshot().items).toHaveLength(56)

    const restored = manager.restoreBuiltinPacks(['docker'])
    expect(restored.added).toBe(1)
    expect(manager.getSnapshot().items).toHaveLength(57)
    expect(manager.getSnapshot().items.some((item) => item.id === created.id)).toBe(true)
  })

  it('在线同步 aihot.news 提示词时按稳定 ID 幂等合并并保留使用次数', async () => {
    const manager = new SnippetManager()
    let copiedText = ''
    manager.bindRuntime({
      readClipboardText: () => '',
      writeClipboardText: (text) => {
        copiedText = text
      }
    })

    // 先执行一次让 explain-twice 的 useCount 变为 1。
    manager.executeSnippet('aihot:explain-twice', { 填写概念或问题: '微服务拆分' }, 'copy')
    expect(copiedText).toContain('微服务拆分')

    const result = await manager.syncAihotPrompts(async () => [
      {
        id: 'aihot:explain-twice',
        title: '双层解释法（新版）',
        description: '更新后的说明',
        keyword: ';ai-explain-twice',
        category: 'ai-prompts',
        tags: ['aihot.news', '学习'],
        content: '新版正文 {{填写概念或问题}}',
        origin: 'aihot',
        sourceUrl: 'https://aihot.news/prompts/explain-twice',
        autoExpand: false,
        useCount: 0,
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z'
      },
      {
        id: 'aihot:new-prompt',
        title: '新增提示词',
        description: '新上线',
        keyword: ';ai-new-prompt',
        category: 'ai-prompts',
        tags: ['aihot.news'],
        content: '你好 {{问题}}',
        origin: 'aihot',
        sourceUrl: 'https://aihot.news/prompts/new-prompt',
        autoExpand: false,
        useCount: 0,
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z'
      }
    ])

    expect(result.added).toBe(1)
    expect(result.updated).toBe(1)

    const snapshot = manager.getSnapshot()
    const updatedItem = snapshot.items.find((item) => item.id === 'aihot:explain-twice')
    expect(updatedItem?.title).toBe('双层解释法（新版）')
    expect(updatedItem?.useCount).toBe(1)
    expect(snapshot.settings.lastAihotSyncAt).toBe(result.syncedAt)
  })

  it('支持 JSON 短语包导出、校验与导入，以及安全粘贴与光标回退', () => {
    vi.useFakeTimers()
    try {
      const manager = new SnippetManager()
      const hideWindow = vi.fn()
      const temporaryCancelWatch = vi.fn()
      const simulatePaste = vi.fn(() => true)
      const simulateKeyboardTap = vi.fn(() => true)
      let currentClip = 'OLD_CLIP'

      manager.bindRuntime({
        hideWindow,
        temporaryCancelWatch,
        simulatePaste,
        simulateKeyboardTap,
        readClipboardText: () => currentClip,
        writeClipboardText: (text) => {
          currentClip = text
        }
      })

      const saved = manager.upsertSnippet({
        title: '包裹引号',
        keyword: ';wrap',
        category: 'custom',
        content: '"{{cursor}}"'
      })

      const exported = manager.exportPackJson('custom')
      expect(parseSnippetPackJson(exported)).toHaveLength(1)

      const imported = manager.importPackJson(
        JSON.stringify({
          format: 'cai-tools-snippets-pack',
          schemaVersion: 1,
          items: [
            {
              title: '团队排障脚本',
              keyword: ';team-check',
              category: 'custom',
              content: 'echo ok'
            }
          ]
        })
      )
      expect(imported.added).toBe(1)

      const execRes = manager.executeSnippet(saved.id, {}, 'paste')
      expect(execRes.text).toBe('""')
      expect(execRes.cursorOffsetLeft).toBe(1)
      expect(hideWindow).toHaveBeenCalledWith(true)
      expect(temporaryCancelWatch).toHaveBeenCalledTimes(1)
      expect(currentClip).toBe('""')

      vi.advanceTimersByTime(65)
      expect(simulatePaste).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(50)
      expect(simulateKeyboardTap).toHaveBeenCalledWith('left')

      vi.advanceTimersByTime(350)
      expect(currentClip).toBe('OLD_CLIP')
      expect(temporaryCancelWatch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
