import { describe, expect, it } from 'vitest'
import {
  convertBase64,
  convertJsonString,
  convertUrl,
  convertUrlQuery,
  timestampToUtc
} from '../../internal-plugins/string-tools/public/codecs.mjs'

describe('developer text actions', () => {
  it('decodes query parameters once and retains repetitions and special keys', () => {
    const text =
      'https://example.test/path?tag=api&tag=web&flag&name=a+b%2Bc&item=%2520%3D%26&__proto__=plain#ignored'
    expect(JSON.parse(convertUrlQuery(text))).toEqual(
      JSON.parse(
        '{"tag":["api","web"],"flag":"","name":"a b+c","item":"%20=&","__proto__":"plain"}'
      )
    )
    expect(convertUrlQuery('a=b=c#fragment')).toBe('{\n  "a": "b=c"\n}')
    expect(convertUrlQuery('https://example.test/#frag')).toBe('{}')
    expect(convertUrlQuery('')).toBe('')
  })

  it('rejects malformed URLs, query strings and UTF-8 escapes', () => {
    expect(() => convertUrlQuery('https://?q=a')).toThrow('网址')
    expect(() => convertUrlQuery('ftp://example.test/?q=a')).toThrow('HTTP(S)')
    expect(() => convertUrlQuery('ordinary text')).toThrow('查询串')
    expect(() => convertUrlQuery('?bad=%C3%28')).toThrow('URL 编码')
  })

  it('converts familiar lengths and explicit units into stable UTC output', () => {
    expect(timestampToUtc('1700000000')).toBe('2023-11-14T22:13:20.000Z')
    expect(timestampToUtc('1700000000123')).toBe('2023-11-14T22:13:20.123Z')
    expect(timestampToUtc('-1', { unit: 'milliseconds' })).toBe('1969-12-31T23:59:59.999Z')
    expect(timestampToUtc('0', { unit: 'seconds' })).toBe('1970-01-01T00:00:00.000Z')
    expect(timestampToUtc('')).toBe('')
    expect(() => timestampToUtc('123')).toThrow('单位')
    expect(() => timestampToUtc('1.1', { unit: 'seconds' })).toThrow('整数')
    expect(() => timestampToUtc('8640000000000001', { unit: 'milliseconds' })).toThrow('范围')
  })
})

describe('string tool codecs' /**
 * 验证文本编解码规则与拒绝损坏输入的边界。
 * @returns 无返回值。
 */, () => {
  it.each([convertUrl, convertBase64, convertJsonString])(
    'preserves empty input in either direction',
    /**
     * 校验每个编解码器的空输入及模式验证。
     * @param convert 待测编解码器。
     * @returns 无返回值。
     */
    (convert) => {
      expect(convert('')).toBe('')
      expect(convert('', { mode: 'encode' })).toBe('')
      expect(() => convert('', { mode: 'unknown' })).toThrow('转换方向')
    }
  )

  it('uses URL component semantics and decodes exactly once' /**
   * 验证 URL 编码及单次解码语义。
   * @returns 无返回值。
   */, () => {
    const source = '中文 😀\n/a?x=1&b=two words+'
    const encoded = convertUrl(source, { mode: 'encode' })
    expect(encoded).toBe(encodeURIComponent(source))
    expect(encoded).toContain('%2F')
    expect(convertUrl(encoded)).toBe(source)
    expect(convertUrl('%2520')).toBe('%20')
    expect(convertUrl('a+b%2Bc')).toBe('a+b+c')
    expect(convertUrl('a+b%2Bc', { plusAsSpace: true })).toBe('a b+c')
    expect(convertUrl('+', { mode: 'encode', plusAsSpace: true })).toBe('%2B')
  })

  it.each(['%', '%2', '%GG', '%C3%28', '%FF', '%ED%A0%80', '\ud800', '\udc00'])(
    'rejects malformed URL text %j',
    /**
     * 校验 URL 的百分号、UTF-8 与代理项边界。
     * @param source 损坏的 URL 文本。
     * @returns 无返回值。
     */
    (source) => {
      expect(() => convertUrl(source)).toThrow(/URL|Unicode/)
    }
  )

  it('rejects unpaired surrogates before encoding' /**
   * 确保 UTF-8 编码不会静默替换原字符。
   * @returns 无返回值。
   */, () => {
    for (const source of ['\ud800', '\udc00', 'ok\ud800bad', '\ud800\ud800']) {
      expect(() => convertUrl(source, { mode: 'encode' })).toThrow('Unicode')
      expect(() => convertBase64(source, { mode: 'encode' })).toThrow('Unicode')
    }
  })

  it.each([
    ['f', 'Zg=='],
    ['fo', 'Zm8='],
    ['foo', 'Zm9v'],
    ['foob', 'Zm9vYg=='],
    ['fooba', 'Zm9vYmE='],
    ['foobar', 'Zm9vYmFy'],
    ['中文😀\n', '5Lit5paH8J+YgAo='],
    ['\ufefftext', '77u/dGV4dA==']
  ])(
    'round trips UTF-8 %j with canonical Base64',
    /**
     * 验证 RFC 4648 向量及中文、表情和 BOM 的无损转换。
     * @param source 原始 UTF-8 文本。
     * @param encoded 预期标准 Base64。
     * @returns 无返回值。
     */
    (source, encoded) => {
      expect(convertBase64(source, { mode: 'encode' })).toBe(encoded)
      expect(convertBase64(encoded)).toBe(source)
      expect(convertBase64(encoded.replace(/=+$/, ''))).toBe(source)
    }
  )

  it('ignores only ASCII whitespace in wrapped Base64' /**
   * 验证折行输入和纯空白输入，以及非 ASCII 空白的拒绝行为。
   * @returns 无返回值。
   */, () => {
    expect(convertBase64(' \t5Lit\r\n5paH\v8J+Y\fgAo= ')).toBe('中文😀\n')
    expect(convertBase64(' \t\r\n\v\f')).toBe('')
    expect(() => convertBase64('Zg==\u00a0')).toThrow('Base64')
  })

  it.each([
    'A',
    'Zg=',
    'Zg===',
    'Zg====',
    'Zg==A',
    '=Zg=',
    '====',
    '=',
    'Zm9v=',
    'Zm9v==',
    'Zg$=',
    '_w==',
    '-w==',
    'Zg--',
    'Zh==',
    'Zh',
    'Zm9=',
    'Zm9'
  ])(
    'rejects invalid or noncanonical Base64 %j',
    /**
     * 校验非法字母表、填充位置、长度和尾部位。
     * @param source 无效的 Base64 输入。
     * @returns 无返回值。
     */
    (source) => {
      expect(() => convertBase64(source)).toThrow('Base64')
    }
  )

  it.each(['/w==', 'wK8=', '7aCA', '4oI=', '9JCAgA=='])(
    'rejects non-UTF-8 Base64 %s',
    /**
     * 拒绝二进制、过长序列、代理项和截断 UTF-8。
     * @param source 编码了无效 UTF-8 的规范 Base64。
     * @returns 无返回值。
     */
    (source) => {
      expect(() => convertBase64(source)).toThrow('UTF-8')
    }
  )

  it('handles large UTF-8 input without spreading bytes onto the stack' /**
   * 用较大文本覆盖分块边界与调用栈安全性。
   * @returns 无返回值。
   */, () => {
    const source = '中文😀\n'.repeat(100000)
    const encoded = convertBase64(source, { mode: 'encode' })
    expect(encoded).toBe(Buffer.from(source, 'utf8').toString('base64'))
    expect(convertBase64(encoded)).toBe(source)
  })

  it('encodes complete JSON quotes and preserves escape semantics' /**
   * 验证完整字符串字面量及 JSON 原生 Unicode 转义语义。
   * @returns 无返回值。
   */, () => {
    const source = '中文 😀\n\t"quoted" \\path\r\u0000'
    const encoded = convertJsonString(source, { mode: 'encode' })
    expect(encoded).toBe(JSON.stringify(source))
    expect(encoded.startsWith('"')).toBe(true)
    expect(encoded.endsWith('"')).toBe(true)
    expect(convertJsonString(encoded)).toBe(source)
    expect(convertJsonString('"\\u4e2d\\u6587\\ud83d\\ude00"')).toBe('中文😀')
    expect(convertJsonString('"\\ud800"')).toBe('\ud800')
    expect(convertJsonString('  "ok" \n')).toBe('ok')
    expect(convertJsonString('""')).toBe('')
  })

  it.each([
    '{}',
    '[]',
    '42',
    'null',
    'true',
    '"unterminated',
    '"\\x41"',
    'plain',
    '"a" "b"',
    '"line\nbreak"',
    '   '
  ])(
    'rejects non-string or malformed JSON %j',
    /**
     * 限制 JSON 解码结果类型并拒绝无效转义和额外内容。
     * @param source 不符合字符串字面量规则的输入。
     * @returns 无返回值。
     */
    (source) => {
      expect(() => convertJsonString(source)).toThrow('JSON')
    }
  )
})
