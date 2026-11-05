import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { normalizeDesktopPetConfig } from '../../src/shared/desktopPetTypes'
import {
  DESKTOP_COMPANION_EDITABLE_LAYER_KEYS,
  DESKTOP_COMPANION_EDITABLE_PET_KEYS
} from '../../src/shared/desktopCompanionEditable'
import {
  DSH_PET_HEAD,
  PetStrokeRecognizer
} from '../../src/main/core/desktopPet/naturalInteraction'

const require = createRequire(import.meta.url)

/** wrapper 暴露给测试的白名单校验签名。 */
type ConfigurationValidator = (
  input: unknown,
  snapshot: unknown,
  editableKeys: { layerKeys: Set<string>; petKeys: Set<string> }
) => void

/**
 * 以最小 Electron 替身执行磁盘上的真实 wrapper，只暴露白名单校验入口。
 * @returns wrapper 导出的校验函数。
 */
function loadConfigurationValidator(): ConfigurationValidator {
  const source = readFileSync(resolve('resources/dsh-pet-cai.cjs'), 'utf8')
  const module = { exports: {} as Record<string, any> }
  /**
   * 仅替换 Electron 与存储构造，其余模块保持真实实现。
   * @param name 模块标识。
   * @returns 测试替身或真实模块。
   */
  const mockRequire = (name: string): unknown => {
    if (name === 'electron')
      return {
        BrowserWindow: class {},
        ipcMain: { on: () => undefined, handle: () => undefined, removeHandler: () => undefined },
        screen: { on: () => undefined, getAllDisplays: () => [] },
        session: { fromPartition: () => ({}) },
        shell: {},
        nativeImage: {},
        Tray: class {},
        Menu: {}
      }
    if (name === './desktop-pet-surface.cjs')
      return require('../../resources/desktop-pet-surface.cjs')
    if (name === './desktop-pet-storage.cjs') return { createPetStorage: () => ({}) }
    if (name === 'node:fs/promises')
      return { mkdir: async () => undefined, writeFile: async () => undefined }
    return require(name)
  }
  new Function('require', 'module', source)(mockRequire, module)
  return module.exports.validateConfigurationDraft as ConfigurationValidator
}

/** 与生产装配一致的集合形式。 */
const editableKeys = {
  layerKeys: new Set(DESKTOP_COMPANION_EDITABLE_LAYER_KEYS),
  petKeys: new Set(DESKTOP_COMPANION_EDITABLE_PET_KEYS)
}

/**
 * 生成用于比较的旧值，值与键名无关，只要求可稳定序列化。
 * @param key 字段名。
 * @returns 旧值。
 */
const oldValue = (key: string): unknown => ({ legacy: key })

/**
 * 构造包含全部共享键原值的 main 层快照，确保“修改”可被校验识别。
 * @returns main 层基准配置。
 */
function baseLayer(): Record<string, any> {
  const pet: Record<string, unknown> = { id: 'first' }
  for (const key of DESKTOP_COMPANION_EDITABLE_PET_KEYS) if (key !== 'id') pet[key] = oldValue(key)
  const layer: Record<string, unknown> = { pets: [pet] }
  for (const key of DESKTOP_COMPANION_EDITABLE_LAYER_KEYS)
    if (key !== 'pets') layer[key] = oldValue(key)
  return layer
}

describe('dsh pet configuration and natural geometry', /**
 * 验证配置迁移与角色独立头部识别边界。
 * @returns 无返回值。
 */ () => {
  it('migrates the original character and drops the retired AI reaction key', /**
   * 旧配置切换到统一角色时不得隐式开启模型调用，也不得保留退役键。
   * @returns 无返回值。
   */ () => {
    const legacy = { size: 'large', paused: true, aiReactions: true }
    expect(normalizeDesktopPetConfig(legacy)).toMatchObject({
      petId: 'dsh-pet',
      size: 'large',
      paused: true
    })
    expect(normalizeDesktopPetConfig(legacy)).not.toHaveProperty('aiReactions')
  })

  it('accepts and ignores retired aiReactions from legacy callers', /**
   * 旧调用方仍可能传任意形状的退役键，读取不得抛错且输出不得保留。
   * @returns 无返回值。
   */ () => {
    for (const aiReactions of [true, false, 'true', null, { enabled: true }]) {
      const normalized = normalizeDesktopPetConfig({ petId: 'dsh-pet', aiReactions })
      expect(normalized).toMatchObject({ petId: 'dsh-pet' })
      expect(normalized).not.toHaveProperty('aiReactions')
    }
  })

  it('projects new and empty configuration without the retired key', /**
   * 新配置与空配置的归一化结果都不得再产出 aiReactions。
   * @returns 无返回值。
   */ () => {
    expect(normalizeDesktopPetConfig(null)).not.toHaveProperty('aiReactions')
    expect(normalizeDesktopPetConfig({ petId: 'builtin-default' })).not.toHaveProperty(
      'aiReactions'
    )
  })

  it('recognizes the dsh head region without accepting the same motion on its body', /**
   * 相同轨迹只在 dsh 头部触发一次，身体运动不能触发。
   * @returns 无返回值。
   */ () => {
    const head = new PetStrokeRecognizer()
    const body = new PetStrokeRecognizer()
    const points = [72, 96, 120, 96, 72, 96, 120]
    const detected: boolean[] = []
    const rejected: boolean[] = []
    for (let index = 0; index < points.length; index += 1) {
      detected.push(head.sample(points[index], 80, index * 100, true, DSH_PET_HEAD))
      rejected.push(body.sample(points[index], 190, index * 100, true, DSH_PET_HEAD))
    }
    expect(detected.filter(Boolean)).toHaveLength(1)
    expect(rejected.some(Boolean)).toBe(false)
  })
})

describe('desktop companion editable whitelist', /**
 * 后端校验只接受共享白名单中的键，并与前端投影保持双向一致。
 * @returns 无返回值。
 */ () => {
  it('accepts every shared layer key and every shared pet key', /**
   * 每个共享可编辑键都必须能通过后端校验。
   * @returns 无返回值。
   */ () => {
    const validate = loadConfigurationValidator()
    for (const key of DESKTOP_COMPANION_EDITABLE_LAYER_KEYS) {
      const layer = baseLayer()
      const value: Record<string, unknown> = { ...layer }
      // pets 必须是数组；其余键修改为与原值不同的可序列化值。
      if (key === 'pets') value.pets = [{ ...layer.pets[0], name: 'changed' }]
      else value[key] = { next: key }
      expect(() =>
        validate({ entry: 'main', value }, { config: { main: layer } }, editableKeys)
      ).not.toThrow()
    }
    for (const key of DESKTOP_COMPANION_EDITABLE_PET_KEYS) {
      const layer = baseLayer()
      const pet: Record<string, unknown> = { ...layer.pets[0] }
      // 改名会按新实例处理，故只改 id；其余键直接改值。
      pet[key] = key === 'id' ? 'renamed' : { next: key }
      expect(() =>
        validate(
          { entry: 'main', value: { pets: [pet] } },
          { config: { main: layer } },
          editableKeys
        )
      ).not.toThrow()
    }
  })

  it('rejects keys outside the shared whitelist', /**
   * 白名单之外的键仍必须被拒绝，避免后端悄悄放行前端不允许的字段。
   * @returns 无返回值。
   */ () => {
    const validate = loadConfigurationValidator()
    const layer = baseLayer()
    for (const key of ['trayEnabled', 'aiReactions', 'hidden']) {
      expect(() =>
        validate(
          { entry: 'main', value: { ...layer, [key]: { next: key } } },
          { config: { main: layer } },
          editableKeys
        )
      ).toThrow('暂不支持')
    }
    expect(() =>
      validate(
        { entry: 'main', value: { pets: [{ ...layer.pets[0], newSecret: true }] } },
        { config: { main: layer } },
        editableKeys
      )
    ).toThrow('暂不支持')
  })
})
