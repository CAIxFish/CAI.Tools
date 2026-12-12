import { describe, expect, it } from 'vitest'
import { findTools, suggestTools } from '../../internal-plugins/string-tools/public/discovery.mjs'
import { FLOW_TOOLS } from '../../internal-plugins/string-tools/public/flowModel.mjs'
import { replaceWithCount } from '../../internal-plugins/string-tools/public/transforms.mjs'

describe('字符串工作台', () => {
  it('将每个动作恰好分入一个分类', () => {
    const all = [...findTools('').values()].flatMap((group) => Object.keys(group))
    expect(all.sort()).toEqual(Object.keys(FLOW_TOOLS).sort())
    expect(findTools('驼峰').get('拼接转换')).toHaveProperty('case')
    expect(findTools(' SQL in ').get('拼接转换')).toHaveProperty('sql')
    expect(findTools('未知动作').size).toBe(0)
  })

  it.each([
    ['  {"x":"%20"}', 'json-format'],
    ['001\n002\n002', 'sql'],
    ['1234567890', 'timestamp-utc'],
    ['https://example.org/?a=%20', 'url-query'],
    ['a，b', 'comma-to-lines'],
    ['普通文本', ''],
    [' '.repeat(65537), '']
  ])('按输入形态推荐 #%#', (value, tool) => {
    expect(suggestTools(value)[0]?.tool ?? '').toBe(tool)
  })

  it('使用次数只调整相近候选，先排除当前动作再补齐两项', () => {
    const ids = '001\n002\n001'
    expect(suggestTools(ids).map((item) => item.tool)).toEqual(['sql', 'unique-lines'])
    expect(
      suggestTools(ids, null, { 'unique-lines': 9, lines: 9999 }).map((item) => item.tool)
    ).toEqual(['unique-lines', 'sql'])
    expect(suggestTools(ids, { tool: 'sql', options: {} }).map((item) => item.tool)).toEqual([
      'unique-lines',
      'lines'
    ])
    expect(suggestTools('https://example.org/?a=%20', null, { url: 999 })[0].tool).toBe('url-query')
  })

  it.each([
    ['{\n  "a": 1\n}', 'json-format', 'compact'],
    ['{\n  "a": }', 'json-format', 'format'],
    [JSON.stringify('{"a":1}'), 'json', 'decode'],
    ['SGVsbG8=', 'base64', 'decode'],
    ['user_name', 'case', 'camel'],
    ['userName', 'case', 'snake'],
    ['1735689600000', 'timestamp-utc', '']
  ])('推荐明确方向 %#', (value, tool, mode) => {
    expect(suggestTools(value)[0]).toMatchObject({ tool, mode })
    expect(suggestTools(value, { tool, options: { mode } })).toEqual([])
  })

  it('排除可疑编号、二进制、错误转义和长输入', () => {
    for (const input of [
      '9999999999',
      '0000000000000',
      '/////w==',
      'AAAAAAAA',
      '%FF',
      'x,'.repeat(33000)
    ])
      expect(suggestTools(input)).toEqual([])
  })

  it('统计实际替换次数，同时保留字面值、捕获组与零宽匹配语义', () => {
    expect(replaceWithCount('aa', { search: 'a', replacement: '$1', all: false })).toEqual({
      output: '$1a',
      count: 1
    })
    expect(replaceWithCount('aa', { search: '(?=(a))', regex: true, replacement: '$1-' })).toEqual({
      output: 'a-aa-a',
      count: 2
    })
  })
})
