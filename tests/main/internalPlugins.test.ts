import { describe, expect, it, vi } from 'vitest'
import {
  BUNDLED_INTERNAL_PLUGIN_NAMES,
  INTERNAL_API_PLUGIN_NAMES,
  canPluginUseInternalApi,
  isBundledInternalPlugin,
  normalizeCustomInternalApiPluginNames
} from '../../src/main/core/internalPlugins'
import { loadInternalPlugins } from '../../src/main/core/internalPluginLoader'

const db = vi.hoisted(() => ({ dbGet: vi.fn(), dbPut: vi.fn() }))
vi.mock('../../src/main/api/index', () => ({ default: db }))
vi.mock('../../src/main/core/runtimeMode', () => ({ isDevelopmentRuntime: () => true }))

describe('internal plugin privilege split', () => {
  it('将字符串工具随包内置，但不授予内部管理 API 权限', () => {
    expect(isBundledInternalPlugin('string-tools')).toBe(true)
    expect(canPluginUseInternalApi('string-tools')).toBe(false)
    expect(canPluginUseInternalApi('setting')).toBe(true)
    expect(canPluginUseInternalApi('system')).toBe(true)
  })

  it('应将开发者插件识别为仅拥有内部 API 权限', () => {
    expect(INTERNAL_API_PLUGIN_NAMES).toContain('ztools-developer-plugin')
    expect(BUNDLED_INTERNAL_PLUGIN_NAMES).not.toContain('ztools-developer-plugin')
    expect(canPluginUseInternalApi('ztools-developer-plugin')).toBe(true)
    expect(isBundledInternalPlugin('ztools-developer-plugin')).toBe(false)
  })

  it('随包内置剪贴板历史并使用专用接口', () => {
    expect(isBundledInternalPlugin('clipboard-history')).toBe(true)
    expect(canPluginUseInternalApi('clipboard-history')).toBe(false)
  })

  it('随包内置密码箱并使用专用接口且不授予内部管理 API 权限', () => {
    expect(isBundledInternalPlugin('password-vault')).toBe(true)
    expect(canPluginUseInternalApi('password-vault')).toBe(false)
  })

  it.each(['companion', 'windows-context-menu'])('升级时清理内置 %s，保留同名用户插件', (name) => {
    const userPlugin = { name, path: `/home/user/.cai-tools/plugins/${name}` }
    db.dbGet.mockReturnValueOnce([
      {
        name,
        path: `C:\\CAI\\resources\\app.asar.unpacked\\internal-plugins\\${name}`
      },
      { name, path: `/repo/internal-plugins/${name}/public` },
      userPlugin
    ])

    loadInternalPlugins()

    const [key, plugins] = db.dbPut.mock.lastCall!
    expect(key).toBe('plugins')
    expect(plugins.filter((plugin: { name: string }) => plugin.name === name)).toEqual([userPlugin])
    expect(canPluginUseInternalApi(name)).toBe(false)
  })

  it('随包内置离线密钥保险箱并使用专用接口且不授予内部管理 API 权限', () => {
    expect(isBundledInternalPlugin('key-vault')).toBe(true)
    expect(canPluginUseInternalApi('key-vault')).toBe(false)
  })

  it('应归一化用户自定义内部 API 授权插件名称', () => {
    expect(
      normalizeCustomInternalApiPluginNames([
        ' custom-plugin ',
        '',
        'custom-plugin',
        null,
        'another-plugin'
      ])
    ).toEqual(['custom-plugin', 'another-plugin'])
  })

  it('应支持通过用户授权名单授予内部 API 权限', () => {
    expect(canPluginUseInternalApi('custom-plugin')).toBe(false)
    expect(canPluginUseInternalApi('custom-plugin', ['custom-plugin'])).toBe(true)
  })
})
