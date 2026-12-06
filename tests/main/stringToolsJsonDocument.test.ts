import { describe, expect, it } from 'vitest'
import { formatJsonDocument } from '../../internal-plugins/string-tools/public/jsonDocument.mjs'

describe('JSON document formatting', () => {
  it('changes only layout whitespace in either direction', () => {
    const compact = String.raw`{"2":9007199254740993,"1":-0.0e+02,"2":" \u0061\/\t ","list":[true,null,{},[]],"__proto__":false}`
    const formatted = [
      '{',
      '  "2": 9007199254740993,',
      '  "1": -0.0e+02,',
      String.raw`  "2": " \u0061\/\t ",`,
      '  "list": [',
      '    true,',
      '    null,',
      '    {},',
      '    []',
      '  ],',
      '  "__proto__": false',
      '}'
    ].join('\n')
    expect(formatJsonDocument('\t' + compact + '\r\n')).toBe(formatted)
    expect(formatJsonDocument(formatted, { mode: 'compact' })).toBe(compact)
  })

  it.each(['true', 'false', 'null', '-1e999', '"中文😀"', '{}', '[]'])(
    'accepts a standalone JSON value %s',
    (value) => {
      expect(formatJsonDocument(' \t' + value + '\r\n')).toBe(value)
    }
  )

  it('leaves genuinely empty input empty and checks whitespace-only input', () => {
    expect(formatJsonDocument('')).toBe('')
    expect(() => formatJsonDocument(' \r\n\t')).toThrow('第 2 行，第 2 列')
  })

  it.each([
    ['{\r\n  "x": 1,\r\n}', '第 3 行，第 1 列'],
    ['[\n  1,\n]', '第 3 行，第 1 列'],
    ['{\r  x: 1\r}', '第 2 行，第 3 列'],
    ['{"a" 1}', '第 1 行，第 6 列'],
    ['{"a": [1, 2}', '第 1 行，第 12 列'],
    ['["a\\q"]', '第 1 行，第 4 列'],
    ['["a\tb"]', '第 1 行，第 4 列'],
    ['["a', '第 1 行，第 4 列'],
    ['[01]', '第 1 行，第 3 列'],
    ['[1.]', '第 1 行，第 3 列'],
    ['true false', '第 1 行，第 6 列'],
    ['[\u00a01]', '第 1 行，第 2 列'],
    ['[/*comment*/1]', '第 1 行，第 2 列']
  ])('reports the first syntax error in %j', (source, position) => {
    expect(() => formatJsonDocument(source)).toThrow(position)
    expect(() => formatJsonDocument(source, { mode: 'compact' })).toThrow(position)
  })

  it('compresses deeply nested input without recursion and caps formatting expansion', () => {
    const source = '['.repeat(5000) + '0' + ']'.repeat(5000)
    expect(formatJsonDocument(source, { mode: 'compact' })).toBe(source)
    expect(() => formatJsonDocument(source)).toThrow('展开后的缩进过大')
  })
})
