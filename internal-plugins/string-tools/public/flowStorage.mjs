import {
  FLOW_CONFIG_ID,
  FLOW_FEATURE_PREFIX,
  defaultFlows,
  flowFeatures,
  validateFlowConfig
} from './flowModel.mjs'

/**
 * 创建宿主存储适配器；使用修订号避免覆盖其他窗口刚保存的规则。
 * @param {object} api 当前插件获授权的 ztools API。
 * @returns {object} 读取、保存与指令同步入口。
 */
export function createFlowStorage(api) {
  let revision
  let blocked = false

  /**
   * 保存完整规则，只有数据库确认成功后才推进修订号。
   * @param {object[]} favorites 待保存的常用处理流。
   * @returns {void} 无返回值。
   * @throws {Error} 规则无效、宿主不可用或写入失败。
   */
  function write(favorites) {
    if (blocked) throw new Error('原配置包含不可识别数据，已停止覆盖保存')
    const config = validateFlowConfig({ version: 1, initialized: true, favorites })
    if (!api?.db?.put) throw new Error('处理流存储服务未就绪')
    const doc = { _id: FLOW_CONFIG_ID, data: JSON.stringify(config) }
    if (revision) doc._rev = revision
    const result = api.db.put(doc)
    if (!result?.ok)
      throw new Error(
        result?.message || result?.error || '保存失败，请重试；若其他窗口修改了配置，请重新打开插件'
      )
    revision = result.rev
  }

  /**
   * 读取并验证规则，只有确实不存在文档时才首次初始化。
   * @returns {object[]} 已保存的独立规则。
   * @throws {Error} 读取失败、配置损坏或首次初始化失败。
   */
  function read() {
    if (!api?.db?.get) throw new Error('处理流存储服务未就绪')
    const doc = api.db.get(FLOW_CONFIG_ID)
    if (doc?.error) {
      blocked = true
      throw new Error('读取常用流失败，未覆盖原记录')
    }
    if (doc === null || doc === undefined) {
      blocked = false
      const favorites = defaultFlows()
      write(favorites)
      return favorites
    }
    revision = doc._rev
    let config
    try {
      config = typeof doc.data === 'string' ? JSON.parse(doc.data) : doc.data
    } catch {
      blocked = true
      throw new Error('常用流配置损坏，未覆盖原记录')
    }
    try {
      const checked = validateFlowConfig(config).favorites
      blocked = false
      return checked
    } catch (error) {
      blocked = true
      // 保留整份原记录并锁定写入，但允许用户预览其中仍可理解的独立处理流。
      const usable = []
      if (config?.version === 1 && config.initialized === true && Array.isArray(config.favorites)) {
        for (const flow of config.favorites) {
          try {
            const checked = validateFlowConfig({
              version: 1,
              initialized: true,
              favorites: [...usable, flow]
            })
            usable.push(checked.favorites[checked.favorites.length - 1])
          } catch {
            // 无法识别的项保留在数据库中，不能用跳过后的列表覆盖保存。
          }
        }
      }
      error.usableFavorites = usable
      throw error
    }
  }

  /**
   * 将数据库规则同步为搜索指令，仅触及本模块拥有的功能标识。
   * @param {object[]} favorites 已成功保存的常用流。
   * @returns {void} 无返回值。
   * @throws {Error} 宿主无法读取、注册或撤销指令。
   */
  function syncFeatures(favorites) {
    if (!api?.getFeatures || !api?.setFeature || !api?.removeFeature)
      throw new Error('指令服务未就绪')
    const existing = api.getFeatures()
    if (!Array.isArray(existing)) throw new Error('读取指令失败')
    const desired = flowFeatures(favorites)
    const ids = new Set()
    for (const feature of desired) {
      ids.add(feature.code)
      let previous
      for (const item of existing) if (item.code === feature.code) previous = item
      // 不重复写入未变更指令，避免每次打开都触发宿主搜索刷新。
      if (JSON.stringify(previous) !== JSON.stringify(feature)) {
        const result = api.setFeature(feature)
        if (!result?.success) throw new Error(result?.error || '注册指令失败')
      }
    }
    for (const feature of existing) {
      if (feature.code.startsWith(FLOW_FEATURE_PREFIX) && !ids.has(feature.code)) {
        if (!api.removeFeature(feature.code)) throw new Error('移除旧指令失败')
      }
    }
    // 宿主旧接口可能未传播底层写失败，必须回读投影验证实际保存的内容。
    const confirmed = api.getFeatures()
    if (!Array.isArray(confirmed)) throw new Error('无法确认搜索指令已保存，请重试')
    const managed = new Map()
    for (const feature of confirmed)
      if (feature.code.startsWith(FLOW_FEATURE_PREFIX)) managed.set(feature.code, feature)
    if (managed.size !== desired.length) throw new Error('搜索指令保存回读不一致，请重试')
    for (const feature of desired) {
      if (JSON.stringify(managed.get(feature.code)) !== JSON.stringify(feature))
        throw new Error('搜索指令保存回读不一致，请重试')
    }
  }

  return { read, write, syncFeatures }
}
