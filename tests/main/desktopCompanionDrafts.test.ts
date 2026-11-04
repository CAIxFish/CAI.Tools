import { describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import { CompanionDrafts, editableConfiguration } from '../../internal-plugins/setting/src/views/DesktopCompanionSetting/companionDrafts'
import type { CompanionConfigurationSnapshot } from '../../src/shared/desktopCompanionContracts'

/**
 * 创建两个种类的独立配置快照。
 * @param revision 快照版本。
 * @returns 测试用的完整配置快照。
 */
function snapshot(revision = 'a'): CompanionConfigurationSnapshot {
  return { revision, config: { main: { pets: [{ id: 'first', name: 'first', size: 200, custom: { keep: 1 } }], notificationsEnabled: true, readonly: { path: 'keep' } }, other: { pets: [{ id: 'second', name: 'second', size: 300 }] } } }
}

describe('per-kind companion drafts', () => {
  it('works with Vue proxies and preserves unknown fields without sharing snapshot references', () => {
    const source = snapshot()
    const editor = reactive(new CompanionDrafts())
    editor.reset(source)
    const projection = editableConfiguration(editor.layers.main, 'main')
    projection.pets![0].name = 'changed'
    delete projection.pets![0].sizePercent
    editor.replaceEditable('main', projection)
    expect(editor.layers.main.pets![0]).toMatchObject({ name: 'changed', custom: { keep: 1 } })
    expect(editor.input('main').value.readonly).toEqual({ path: 'keep' })
    expect(source.config.main.pets![0].name).toBe('first')
  })
  it('saving one kind preserves another dirty draft and advances its version only if unchanged', () => {
    const editor = new CompanionDrafts()
    editor.reset(snapshot())
    editor.layers.other.pets![0].name = 'unsaved'
    const saved = snapshot('b')
    saved.config.main.pets![0].name = 'saved'
    editor.accept('main', saved)
    expect(editor.layers.other.pets![0].name).toBe('unsaved')
    expect(editor.input('other').revision).toBe('b')
    expect(editor.dirty('other')).toBe(true)
    expect(editor.dirty('main')).toBe(false)
  })
  it('blocks a dirty kind changed elsewhere instead of giving its stale draft a fresh revision', () => {
    const editor = new CompanionDrafts()
    editor.reset(snapshot())
    editor.layers.other.pets![0].name = 'unsaved'
    const external = snapshot('b')
    external.config.other.pets![0].name = 'external'
    editor.accept('main', external)
    expect(editor.layers.other.pets![0].name).toBe('unsaved')
    expect(editor.revisions.other).toBe('a')
    expect(() => editor.input('other')).toThrow('其他页面')
  })
  it('keeps a removed dirty kind as a blocked draft until explicit reload', () => {
    const editor = new CompanionDrafts()
    editor.reset(snapshot())
    editor.layers.other.pets![0].name = 'unsaved'
    const removed = snapshot('b')
    delete removed.config.other
    editor.accept('main', removed)
    expect(editor.conflicts.has('other')).toBe(true)
    expect(editor.layers.other.pets![0].name).toBe('unsaved')
    editor.reset(removed)
    expect(editor.layers.other).toBeUndefined()
    expect(editor.conflicts.size).toBe(0)
  })
  it('rejects unsupported or duplicate advanced edits without changing a valid draft', () => {
    const editor = new CompanionDrafts()
    editor.reset(snapshot())
    const duplicate = editableConfiguration(editor.layers.main, 'main')
    duplicate.pets!.push({ ...duplicate.pets![0] })
    expect(() => editor.replaceEditable('main', duplicate)).toThrow('重复')
    const unsupported = editableConfiguration(editor.layers.main, 'main')
    unsupported.hidden = true
    expect(() => editor.replaceEditable('main', unsupported)).toThrow('不支持')
    expect(editor.dirty('main')).toBe(false)
  })
  it('preserves special unknown keys as data without changing draft prototypes', () => {
    const source = snapshot()
    Object.defineProperty(source.config.main.pets![0], '__proto__', { value: { preserved: true }, enumerable: true, writable: true })
    source.config['constructor'] = { pets: [{ id: 'special', name: 'special' }] }
    const editor = new CompanionDrafts()
    editor.reset(source)
    const editable = editableConfiguration(editor.layers.main, 'main')
    editable.pets![0].name = 'updated'
    editor.replaceEditable('main', editable)
    expect(Object.hasOwn(editor.layers.main.pets![0], '__proto__')).toBe(true)
    expect(Object.getPrototypeOf(editor.layers)).toBeNull()
    expect(editor.input('constructor').revision).toBe('a')
  })
})
