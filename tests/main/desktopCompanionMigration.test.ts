import { describe, expect, it } from 'vitest'
import {
  applyCompanionBaseline,
  legacyCompanionGeometry,
  legacyCompanionPosition,
  migrateDesktopCompanionSettings,
  verifyCompanionBaseline
} from '../../src/main/core/desktopPet/companionMigration'
import { anchorPixel } from '../../vendor/dsh-pet/src/shared/motion'

describe('legacy companion configuration migration', () => {
  it('backs up the exact old preferences without enabling display or AI', () => {
    const old = {
      version: 1,
      petId: 'builtin-default',
      size: 'small',
      paused: true,
      custom: { value: 1 }
    }
    const input = {
      desktopPet: old,
      floatingBallEnabled: false,
      floatingBallPosition: { x: -1200, y: 240 },
      unrelated: 'keep'
    }
    const result = migrateDesktopCompanionSettings(input, 123)
    expect(result.changed).toBe(true)
    expect(result.report).toMatchObject({
      reason: 'legacy-host',
      recorded: true,
      reactionsArchived: false
    })
    expect(result.settings).toMatchObject({
      floatingBallEnabled: false,
      unrelated: 'keep',
      desktopPet: { petId: 'dsh-pet', paused: true },
      desktopCompanionMigration: {
        migratedAt: 123,
        previousDesktopPet: old,
        previousPosition: { x: -1200, y: 240 },
        previousFloatingBallEnabled: false,
        geometryStatus: 'pending',
        version: 2,
        reason: 'legacy-host',
        previousReactions: null
      }
    })
    ;(result.settings.desktopCompanionMigration as any).previousDesktopPet.custom.value = 2
    expect(old.custom.value).toBe(1)
    expect(input.desktopPet.petId).toBe('builtin-default')
    // 退役键只留在回滚快照里，活跃配置不得再带 aiReactions。
    expect(result.settings.desktopPet).not.toHaveProperty('aiReactions')
  })

  it('records no-legacy for an empty database instead of fabricating a migration', () => {
    const fresh = { floatingBallEnabled: false }
    const result = migrateDesktopCompanionSettings(fresh, 1)
    expect(result.changed).toBe(true)
    expect(result.report).toMatchObject({ reason: 'no-legacy', recorded: true })
    expect(result.settings.desktopCompanionMigration).toMatchObject({
      version: 2,
      migratedAt: 1,
      previousDesktopPet: null,
      previousPosition: null,
      previousFloatingBallEnabled: false,
      previousReactions: null,
      geometryStatus: 'pending',
      reason: 'no-legacy'
    })
    expect(migrateDesktopCompanionSettings(result.settings, 2).changed).toBe(false)
  })

  it('migrates the old enabled pet even when its petId already equals dsh-pet', () => {
    const current = {
      desktopPet: { petId: 'dsh-pet', size: 'small', paused: true },
      floatingBallEnabled: true
    }
    const result = migrateDesktopCompanionSettings(current, 1)
    expect(result.changed).toBe(true)
    expect(result.report.reason).toBe('legacy-host')
    expect(result.settings.desktopCompanionMigration).toMatchObject({
      previousDesktopPet: current.desktopPet
    })
  })

  it('archives the legacy reactions modelRef without mapping it into models', () => {
    const reactions = { enabled: true, modelRef: 'mimo-v2.6-flash', prompt: 'short review' }
    const result = migrateDesktopCompanionSettings(
      { desktopPet: { petId: 'dsh-pet', paused: true } },
      1,
      { reactions }
    )
    expect(result.report.reactionsArchived).toBe(true)
    expect(result.settings.desktopCompanionMigration).toMatchObject({
      previousReactions: { enabled: true, modelRef: 'mimo-v2.6-flash', retired: true }
    })
    expect(result.settings.desktopPet).toMatchObject({ petId: 'dsh-pet', paused: true })
  })

  it('archives unresolved reactions verbatim without leaving any engine model reference', () => {
    const reactions = {
      enabled: 'legacy-flag',
      modelRef: 'mimo-v2.6-flash',
      prompt: 'short review',
      extras: { tone: 'dry' }
    }
    const result = migrateDesktopCompanionSettings(
      { desktopPet: { petId: 'dsh-pet', paused: true }, floatingBallEnabled: false },
      7,
      { reactions }
    )
    expect(result.report.reactionsArchived).toBe(true)
    // 归档原样保留 enabled 与 modelRef，既不归一化也不替换缺失值。
    expect(result.settings.desktopCompanionMigration).toMatchObject({
      previousReactions: { enabled: 'legacy-flag', modelRef: 'mimo-v2.6-flash', retired: true }
    })
    expect(result.settings).not.toHaveProperty('chatModel')
    expect(result.settings).not.toHaveProperty('whisperModel')
    const baseline = applyCompanionBaseline(
      { pets: [{ id: 'dsh-pet' }] },
      { id: 'dsh-pet', index: 0 },
      { legacySize: 'small', displayEnabled: true }
    )
    // 基线只写空模型选择，已退役的 mimo 引用不得流入引擎层。
    expect(baseline.value.chatModel).toEqual({ provider: '', model: '' })
    expect(baseline.value.whisperModel).toEqual({ provider: '', model: '' })
    expect(JSON.stringify(baseline.value)).not.toContain('mimo-v2.6-flash')
  })

  it('is idempotent and does not replace an existing first backup after an old import', () => {
    const once = migrateDesktopCompanionSettings(
      { desktopPet: { petId: 'builtin-default', paused: true } },
      1
    )
    const second = migrateDesktopCompanionSettings(once.settings, 2)
    expect(second.changed).toBe(false)
    expect(second.report).toMatchObject({ reason: 'legacy-host', recorded: true })
    const imported = migrateDesktopCompanionSettings(
      { ...once.settings, desktopPet: { petId: 'builtin-default', paused: false } },
      3
    )
    expect(imported.changed).toBe(false)
    expect((imported.settings.desktopCompanionMigration as any).migratedAt).toBe(1)
    expect((imported.settings.desktopCompanionMigration as any).previousDesktopPet.paused).toBe(
      true
    )
  })

  it('skips an applied record observably and upgrades an incomplete v1 record once', () => {
    const applied = {
      version: 2,
      migratedAt: 9,
      previousDesktopPet: { petId: 'builtin-default' },
      previousPosition: null,
      previousFloatingBallEnabled: false,
      geometryStatus: 'applied',
      reason: 'legacy-host',
      targetPetId: 'main',
      previousReactions: null
    }
    const settled = migrateDesktopCompanionSettings({ desktopCompanionMigration: applied }, 10)
    expect(settled.changed).toBe(false)
    expect(settled.report).toMatchObject({ reason: 'already-applied', recorded: true })

    const v1 = {
      version: 1,
      migratedAt: 5,
      previousDesktopPet: { petId: 'builtin-default' },
      previousPosition: null,
      previousFloatingBallEnabled: false,
      geometryStatus: 'applied'
    }
    const upgraded = migrateDesktopCompanionSettings(
      { desktopCompanionMigration: v1, desktopPet: { petId: 'dsh-pet' } },
      11,
      { reactions: { enabled: false, modelRef: 'mimo-v2.6-flash' } }
    )
    expect(upgraded.changed).toBe(true)
    expect(upgraded.settings.desktopCompanionMigration).toMatchObject({
      version: 2,
      migratedAt: 5,
      geometryStatus: 'applied',
      reason: 'legacy-host',
      previousReactions: { enabled: false, modelRef: 'mimo-v2.6-flash', retired: true }
    })
    const again = migrateDesktopCompanionSettings(upgraded.settings, 12)
    expect(again.changed).toBe(false)
  })

  it('drops retired aiReactions from the active config when upgrading a legacy record', () => {
    const v1 = {
      version: 1,
      migratedAt: 5,
      previousDesktopPet: { petId: 'builtin-default', aiReactions: true },
      previousPosition: null,
      previousFloatingBallEnabled: false,
      geometryStatus: 'pending'
    }
    const legacyPet = {
      version: 1,
      mode: 'pet',
      petId: 'dsh-pet',
      size: 'medium',
      paused: true,
      aiReactions: true,
      lookEnabled: false
    }
    const result = migrateDesktopCompanionSettings(
      { desktopCompanionMigration: v1, desktopPet: legacyPet },
      13
    )
    expect(result.changed).toBe(true)
    expect(result.settings.desktopPet).toMatchObject({ petId: 'dsh-pet', paused: true })
    // 升级写回只保留仍生效字段，退役键只能存在于回滚快照中。
    expect(result.settings.desktopPet).not.toHaveProperty('aiReactions')
    expect((result.settings.desktopCompanionMigration as any).previousDesktopPet.aiReactions).toBe(
      true
    )
  })

  it('keeps complete-engine preferences but still records the no-legacy baseline', () => {
    const current = { desktopPet: { petId: 'dsh-pet', paused: true }, floatingBallEnabled: true }
    const result = migrateDesktopCompanionSettings(current, 1)
    expect(result.changed).toBe(true)
    expect(result.report).toMatchObject({ reason: 'legacy-host', floatingBallEnabled: true })
  })

  it('rejects invalid documents and timestamps before touching any data', () => {
    for (const document of [null, [], new Date(), 'text'])
      expect(() => migrateDesktopCompanionSettings(document as any, 1)).toThrow()
    for (const time of [-1, NaN, Infinity])
      expect(() => migrateDesktopCompanionSettings({}, time)).toThrow()
  })

  it.each([
    ['small', 96, 128, 228],
    ['medium', 144, 192, 341],
    ['large', 192, 256, 455]
  ])('maps %s using the former frame height', (size, width, height, pixels) => {
    expect(legacyCompanionGeometry({ size })).toEqual({ width, height, size: pixels })
  })

  it.each([
    {
      area: { x: 1920, y: 0, width: 1920, height: 1080 },
      old: { x: 2020, y: 500 },
      expected: { x: 2020, y: 500 }
    },
    {
      area: { x: -1600, y: -100, width: 1600, height: 900 },
      old: { x: -1500, y: -70 },
      expected: { x: -1500, y: -70 }
    },
    {
      area: { x: 1920, y: 0, width: 1920, height: 1080 },
      old: { x: 3830, y: 1070 },
      expected: { x: 3499, y: 888 }
    }
  ])(
    'preserves or clamps global coordinates through the actual upstream anchor: $old.x',
    ({ area, old, expected }) => {
      const primary = { x: 0, y: 40, width: 1920, height: 1040 }
      const geometry = legacyCompanionGeometry({ size: 'medium' })
      const migrated = legacyCompanionPosition(old, geometry, area, primary)
      expect(migrated.corner).toBe('top-left')
      expect(
        anchorPixel({
          ...migrated,
          corner: 'top-left',
          size: geometry.size,
          W: 3840,
          H: 1080,
          area: primary
        })
      ).toEqual(expected)
    }
  )
})

describe('explicit companion baseline', () => {
  const template = () => ({
    pets: [
      {
        id: 'main',
        name: '伙伴',
        size: 462,
        sizePercent: 1.25,
        display: 'both',
        whisperEnabled: true,
        balanceEnabled: true,
        workStatusEnabled: true,
        fixedEnabled: true,
        physics: { followMouse: true },
        position: { corner: 'bottom-right', marginX: 24, marginY: 80 }
      }
    ],
    chatModel: { provider: 'openai', model: 'mimo-v2.6-flash' },
    whisperModel: { provider: 'local', model: 'whisper-1' },
    locale: 'zh-CN'
  })

  it('overrides every conflicting L1 default with the legacy values', () => {
    const { value, expected } = applyCompanionBaseline(
      template(),
      { id: 'main', index: 0 },
      {
        legacySize: 'small',
        displayEnabled: false
      }
    )
    const pet = (value.pets as any[])[0]
    expect(pet).toMatchObject({
      id: 'main',
      size: 228,
      display: 'none',
      whisperEnabled: false,
      balanceEnabled: false,
      workStatusEnabled: true,
      fixedEnabled: true
    })
    expect(pet).not.toHaveProperty('sizePercent')
    expect(pet.position).toEqual({ corner: 'bottom-right', marginX: 24, marginY: 80 })
    expect(value.chatModel).toEqual({ provider: '', model: '' })
    expect(value.whisperModel).toEqual({ provider: '', model: '' })
    expect(value.locale).toBe('zh-CN')
    expect(expected).toMatchObject({
      size: 228,
      display: 'none',
      whisperEnabled: false,
      balanceEnabled: false,
      chatModel: { provider: '', model: '' },
      whisperModel: { provider: '', model: '' }
    })
    expect(verifyCompanionBaseline(value, { index: 0 }, expected)).toEqual([])
  })

  it('uses an explicit top-right default when no legacy position exists', () => {
    const layer = template() as any
    delete layer.pets[0].position
    const { value, expected } = applyCompanionBaseline(
      layer,
      { id: 'main', index: 0 },
      {
        legacySize: undefined,
        displayEnabled: true,
        mappedPosition: undefined
      }
    )
    expect((value.pets as any[])[0].position).toEqual({
      corner: 'top-right',
      marginX: 24,
      marginY: 100
    })
    expect(expected.size).toBe(341)
    expect(expected.display).toBe('desktop')
    expect(expected.position).toEqual({ corner: 'top-right', marginX: 24, marginY: 100 })
    expect(verifyCompanionBaseline(value, { index: 0 }, expected)).toEqual([])
  })

  it('applies a mapped legacy position over the template default', () => {
    const mappedPosition = { corner: 'top-left', marginX: 2020, marginY: 460 }
    const { value, expected } = applyCompanionBaseline(
      template(),
      { id: 'main', index: 0 },
      {
        legacySize: 'medium',
        displayEnabled: true,
        mappedPosition
      }
    )
    expect((value.pets as any[])[0].position).toEqual(mappedPosition)
    expect(verifyCompanionBaseline(value, { index: 0 }, expected)).toEqual([])
  })

  it('reports each field that does not match the baseline', () => {
    const { value, expected } = applyCompanionBaseline(
      template(),
      { id: 'main', index: 0 },
      {
        legacySize: 'small',
        displayEnabled: false
      }
    )
    const drifted = structuredClone(value) as any
    drifted.pets[0].size = 462
    drifted.pets[0].display = 'both'
    drifted.pets[0].whisperEnabled = true
    drifted.pets[0].balanceEnabled = true
    drifted.pets[0].position.marginX = 40
    drifted.chatModel = { provider: 'openai', model: 'mimo-v2.6-flash' }
    drifted.whisperModel = { provider: 'local', model: 'whisper-1' }
    expect(verifyCompanionBaseline(drifted, { index: 0 }, expected)).toEqual([
      'size',
      'display',
      'whisperEnabled',
      'balanceEnabled',
      'position',
      'chatModel',
      'whisperModel'
    ])
    expect(verifyCompanionBaseline(undefined, { index: 0 }, expected)).toEqual(['pets'])
  })

  it('rejects a target that is absent or does not match the requested id', () => {
    expect(() =>
      applyCompanionBaseline(template(), { id: 'other', index: 0 }, { displayEnabled: true })
    ).toThrow()
    expect(() =>
      applyCompanionBaseline({ pets: [] }, { id: 'main', index: 0 }, { displayEnabled: true })
    ).toThrow()
  })
})
