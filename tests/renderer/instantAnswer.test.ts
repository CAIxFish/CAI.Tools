import { describe, expect, it } from 'vitest'
import { evaluateInstantAnswer, formatChineseRmb } from '../../src/shared/instantAnswer'

describe('evaluateInstantAnswer', () => {
  it('evaluates math expressions safely with clean precision, grouping, and Chinese RMB', () => {
    expect(evaluateInstantAnswer('0.1 + 0.2')).toMatchObject({
      category: 'calculator',
      primaryValue: '0.3',
      copyValue: '0.3'
    })

    const calc = evaluateInstantAnswer('(128 * 36 + 512) * 2')
    expect(calc).toMatchObject({
      category: 'calculator',
      primaryValue: '10240',
      copyValue: '10240'
    })
    expect(calc?.chips).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: '千分位', value: '10,240' }),
        expect.objectContaining({ label: 'HEX', value: '0x2800' }),
        expect.objectContaining({ label: '人民币大写', value: '壹万零贰佰肆拾元整' })
      ])
    )

    expect(evaluateInstantAnswer('200 * 15%')?.primaryValue).toBe('30')
    expect(evaluateInstantAnswer('sqrt(144) + 2^3')?.primaryValue).toBe('20')
    expect(formatChineseRmb(12345.67)).toBe('壹万贰仟叁佰肆拾伍元陆角柒分')

    // 防误触发与安全边界：纯数字、应用名、除零、代码注入都必须返回 null。
    expect(evaluateInstantAnswer('360')).toBeNull()
    expect(evaluateInstantAnswer('7z')).toBeNull()
    expect(evaluateInstantAnswer('1 / 0')).toBeNull()
    expect(evaluateInstantAnswer('process.exit(1)')).toBeNull()
    expect(evaluateInstantAnswer('alert(1)')).toBeNull()
  })

  it('converts programmer radices and units across English and Chinese aliases', () => {
    const hex = evaluateInstantAnswer('0xff')
    expect(hex).toMatchObject({
      category: 'radix',
      primaryValue: '255'
    })
    expect(hex?.chips.find((c) => c.label === 'BIN')?.value).toBe('0b11111111')

    expect(evaluateInstantAnswer('255 to hex')).toMatchObject({
      category: 'radix',
      primaryValue: '0xFF'
    })
    expect(evaluateInstantAnswer('1024 mb to gb')).toMatchObject({
      category: 'unit',
      primaryValue: '1 GB',
      copyValue: '1'
    })
    expect(evaluateInstantAnswer('37 c to f')).toMatchObject({
      category: 'unit',
      primaryValue: '98.6 °F'
    })
    expect(evaluateInstantAnswer('24px to rem')).toMatchObject({
      category: 'unit',
      primaryValue: '1.5 rem'
    })
    expect(evaluateInstantAnswer('2.5公斤转斤')).toMatchObject({
      category: 'unit',
      primaryValue: '5 斤'
    })
    // 跨维度单位不转换。
    expect(evaluateInstantAnswer('10 kg to km')).toBeNull()
  })

  it('converts timestamps and date strings bidirectionally', () => {
    const fixedNow = new Date(2026, 11, 25, 10, 0, 0)
    const nowRes = evaluateInstantAnswer('now', { now: fixedNow })
    expect(nowRes).toMatchObject({
      category: 'timestamp',
      primaryValue: String(Math.floor(fixedNow.getTime() / 1000))
    })

    const targetDate = new Date(2026, 11, 25, 9, 30, 0)
    const epochSec = String(Math.floor(targetDate.getTime() / 1000))
    const fromEpoch = evaluateInstantAnswer(epochSec, { now: fixedNow })
    expect(fromEpoch).toMatchObject({
      category: 'timestamp',
      primaryValue: '2026-12-25 09:30:00'
    })
    expect(fromEpoch?.subtitle).toContain('30 分钟前')

    const fromDate = evaluateInstantAnswer('2026-12-25 09:30:00', { now: fixedNow })
    expect(fromDate).toMatchObject({
      category: 'timestamp',
      primaryValue: epochSec
    })

    // 溢出非法日期返回 null。
    expect(evaluateInstantAnswer('2026-02-31', { now: fixedNow })).toBeNull()
  })

  it('parses CSS colors and generates UUID, strong passwords, and Cron schedules', () => {
    const color = evaluateInstantAnswer('#10b981')
    expect(color).toMatchObject({
      category: 'color',
      primaryValue: 'rgb(16, 185, 129)',
      colorSwatch: 'rgb(16, 185, 129)'
    })
    expect(color?.chips.find((c) => c.label === 'HEX')?.value).toBe('#10B981')
    expect(color?.chips.find((c) => c.label === 'HSL')?.value).toBe('hsl(160, 84%, 39%)')

    const uuid = evaluateInstantAnswer('uuid', {
      randomBytes: (len) => new Uint8Array(len).fill(0xab)
    })
    expect(uuid).toMatchObject({
      category: 'generator',
      regenerable: true,
      primaryValue: 'abababab-abab-4bab-abab-abababababab'
    })

    const pwd = evaluateInstantAnswer('pwd 20', {
      randomBytes: (len) => Uint8Array.from({ length: len }, (_, i) => i)
    })
    expect(pwd?.category).toBe('generator')
    expect(pwd?.primaryValue).toHaveLength(20)

    const cron = evaluateInstantAnswer('cron 0 9 * * 1-5', {
      now: new Date(2026, 11, 25, 8, 0, 0)
    })
    expect(cron).toMatchObject({
      category: 'cron',
      primaryValue: '每个工作日（周一至周五）09:00 执行'
    })
    expect(cron?.chips).toHaveLength(3)
    expect(cron?.chips[0].value).toBe('2026-12-25 09:00')

    // 6 段秒级 Cron（含 Spring/Quartz 常见的 ? 占位符、0/N 步进与英文星期缩写）
    const cron6Sec = evaluateInstantAnswer('0/10 * * * * ?', {
      now: new Date(2026, 11, 25, 8, 0, 5)
    })
    expect(cron6Sec).toMatchObject({
      category: 'cron',
      categoryLabel: 'Cron 表达式（6 段）',
      primaryValue: '每隔 10 秒执行一次'
    })
    expect(cron6Sec?.chips.map((c) => c.value)).toEqual([
      '2026-12-25 08:00:10',
      '2026-12-25 08:00:20',
      '2026-12-25 08:00:30'
    ])

    const cron6Workday = evaluateInstantAnswer('30 0 9 ? * MON-FRI', {
      now: new Date(2026, 11, 25, 8, 0, 0)
    })
    expect(cron6Workday).toMatchObject({
      category: 'cron',
      primaryValue: '每个工作日（周一至周五）09:00:30 执行'
    })
    expect(cron6Workday?.chips[0].value).toBe('2026-12-25 09:00:30')
  })
})
