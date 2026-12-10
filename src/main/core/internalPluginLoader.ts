import fsSync from 'fs'
import path from 'path'
import { pathToFileURL } from 'url'
import api from '../api/index'
import { BUNDLED_INTERNAL_PLUGIN_NAMES, getInternalPluginPath } from './internalPlugins'
import { isDevelopmentRuntime } from './runtimeMode'

const RETIRED_BUNDLED_PLUGINS = new Set(['companion', 'windows-context-menu', 'key-vault'])

/**
 * 加载所有内置插件，并在应用启动时将插件信息写入数据库。
 * @returns 无返回值
 */
export function loadInternalPlugins(): void {
  console.log('[InternalPlugin] 开始加载内置插件...')

  const isDev = isDevelopmentRuntime()
  const existingPlugins = api.dbGet('plugins') || []

  // 旧版记录可能仍指向随包内置的已下线插件。仅移除这类注册记录，保留用户安装项和数据。
  const filteredPlugins = existingPlugins.filter((plugin: { name: string; path?: string }) => {
    if (BUNDLED_INTERNAL_PLUGIN_NAMES.includes(plugin.name)) return false
    if (!RETIRED_BUNDLED_PLUGINS.has(plugin.name) || typeof plugin.path !== 'string') return true

    const normalizedPath = plugin.path.replaceAll('\\', '/').replace(/\/+$/, '')
    return !(
      normalizedPath.endsWith(`/app.asar.unpacked/internal-plugins/${plugin.name}`) ||
      normalizedPath.endsWith(`/internal-plugins/${plugin.name}/public`)
    )
  })

  // 重新加载所有内置插件
  for (const pluginName of BUNDLED_INTERNAL_PLUGIN_NAMES) {
    try {
      const pluginPath = getInternalPluginPath(pluginName)

      // 开发模式：插件路径直接指向 public 目录
      // 生产模式：插件路径指向插件根目录（打包时已将 dist 构建产物复制到此目录）
      const effectivePluginPath = isDev ? path.join(pluginPath, 'public') : pluginPath

      // 读取 plugin.json
      const pluginJsonPath = path.join(effectivePluginPath, 'plugin.json')

      if (!fsSync.existsSync(pluginJsonPath)) {
        console.error(
          `[InternalPlugin] 内置插件 ${pluginName} 的 plugin.json 不存在:`,
          pluginJsonPath
        )
        continue
      }

      const pluginConfig = JSON.parse(fsSync.readFileSync(pluginJsonPath, 'utf-8'))

      // 构建插件信息
      const logoPath = pluginConfig.logo ? path.join(effectivePluginPath, pluginConfig.logo) : ''

      const mainPath = pluginConfig.main
        ? path.join(effectivePluginPath, pluginConfig.main)
        : undefined

      const pluginInfo = {
        name: pluginConfig.name,
        title: pluginConfig.title,
        version: pluginConfig.version,
        description: pluginConfig.description || '',
        logo: logoPath ? pathToFileURL(logoPath).href : '',
        path: effectivePluginPath, // 保存有效路径（开发模式下是 public 目录）
        features: pluginConfig.features || [],
        isDevelopment: isDev,
        main: mainPath
      }

      filteredPlugins.push(pluginInfo)
      console.log(`[InternalPlugin] 已加载内置插件: ${pluginName}`)
    } catch (error) {
      console.error(`[InternalPlugin] 加载内置插件 ${pluginName} 失败:`, error)
    }
  }

  // 保存到数据库
  api.dbPut('plugins', filteredPlugins)
  console.log('[InternalPlugin] 内置插件加载完成')
}
