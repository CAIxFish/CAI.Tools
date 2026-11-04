import { describe, expect, it } from 'vitest'
import { legacyCompanionGeometry, legacyCompanionPosition, migrateDesktopCompanionSettings } from '../../src/main/core/desktopPet/companionMigration'
import { anchorPixel } from '../../vendor/dsh-pet/src/shared/motion'

describe('legacy companion configuration migration', () => {
  it('backs up the exact old preferences without enabling display or AI', () => {
    const old = { version: 1, petId: 'builtin-default', size: 'small', paused: true, custom: { value: 1 } }
    const input = { desktopPet: old, floatingBallEnabled: false, floatingBallPosition: { x: -1200, y: 240 }, unrelated: 'keep' }
    const result = migrateDesktopCompanionSettings(input, 123)
    expect(result.changed).toBe(true)
    expect(result.settings).toMatchObject({ floatingBallEnabled: false, unrelated: 'keep', desktopPet: { petId: 'dsh-pet', paused: true, aiReactions: false }, desktopCompanionMigration: { migratedAt: 123, previousDesktopPet: old, geometryStatus: 'pending' } })
    ;(result.settings.desktopCompanionMigration as any).previousDesktopPet.custom.value = 2
    expect(old.custom.value).toBe(1)
    expect(input.desktopPet.petId).toBe('builtin-default')
  })
  it('recognizes the enabled implicit old default but leaves new hidden users untouched', () => {
    const fresh = { floatingBallEnabled: false }
    expect(migrateDesktopCompanionSettings(fresh, 1)).toEqual({ changed: false, settings: fresh })
    expect(migrateDesktopCompanionSettings({ floatingBallEnabled: true }, 1).settings).toMatchObject({ floatingBallEnabled: true, desktopPet: { petId: 'dsh-pet' }, desktopCompanionMigration: { previousDesktopPet: null } })
  })
  it('is idempotent and does not replace an existing first backup after an old import', () => {
    const once = migrateDesktopCompanionSettings({ desktopPet: { petId: 'builtin-default', paused: true } }, 1)
    expect(migrateDesktopCompanionSettings(once.settings, 2).changed).toBe(false)
    const imported = migrateDesktopCompanionSettings({ ...once.settings, desktopPet: { petId: 'builtin-default', paused: false } }, 3)
    expect((imported.settings.desktopCompanionMigration as any).migratedAt).toBe(1)
    expect((imported.settings.desktopCompanionMigration as any).previousDesktopPet.paused).toBe(true)
  })
  it('leaves explicit complete-engine preferences unchanged', () => {
    const current = { desktopPet: { petId: 'dsh-pet', paused: true }, floatingBallEnabled: true }
    expect(migrateDesktopCompanionSettings(current, 1).settings).toBe(current)
  })
  it('rejects invalid documents and timestamps before touching any data', () => {
    for (const document of [null, [], new Date(), 'text']) expect(() => migrateDesktopCompanionSettings(document as any, 1)).toThrow()
    for (const time of [-1, NaN, Infinity]) expect(() => migrateDesktopCompanionSettings({}, time)).toThrow()
  })
  it.each([['small', 96, 128, 228], ['medium', 144, 192, 341], ['large', 192, 256, 455]])('maps %s using the former frame height', (size, width, height, pixels) => {
    expect(legacyCompanionGeometry({ size })).toEqual({ width, height, size: pixels })
  })
  it.each([
    { area: { x: 1920, y: 0, width: 1920, height: 1080 }, old: { x: 2020, y: 500 }, expected: { x: 2020, y: 500 } },
    { area: { x: -1600, y: -100, width: 1600, height: 900 }, old: { x: -1500, y: -70 }, expected: { x: -1500, y: -70 } },
    { area: { x: 1920, y: 0, width: 1920, height: 1080 }, old: { x: 3830, y: 1070 }, expected: { x: 3499, y: 888 } }
  ])('preserves or clamps global coordinates through the actual upstream anchor: $old.x', ({ area, old, expected }) => {
    const primary = { x: 0, y: 40, width: 1920, height: 1040 }
    const geometry = legacyCompanionGeometry({ size: 'medium' })
    const migrated = legacyCompanionPosition(old, geometry, area, primary)
    expect(migrated.corner).toBe('top-left')
    expect(anchorPixel({ ...migrated, corner: 'top-left', size: geometry.size, W: 3840, H: 1080, area: primary })).toEqual(expected)
  })
})
