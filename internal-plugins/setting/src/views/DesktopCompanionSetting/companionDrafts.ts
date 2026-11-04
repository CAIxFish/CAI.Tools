import type {
  CompanionConfigLayer,
  CompanionConfigurationInput,
  CompanionConfigurationSnapshot,
  CompanionPet
} from '@shared/desktopCompanionContracts'

export const EDITABLE_LAYER_KEYS = new Set([
  'pets',
  'notificationsEnabled',
  'clickSoundEnabled',
  'whisperImageEnabled',
  'chatImageEnabled',
  'chatAnimationEnabled',
  'confineToScreen',
  'voiceEnabled',
  'voiceName',
  'voiceVolume',
  'voiceWhisperEnabled',
  'voiceTodoEnabled',
  'physics',
  'font',
  'whisperModel',
  'chatModel',
  'chatMemoryRounds',
  'chatImageLimit'
])
export const EDITABLE_PET_KEYS = new Set([
  'id',
  'name',
  'size',
  'sizePercent',
  'balanceEnabled',
  'whisperEnabled',
  'workStatusEnabled',
  'fixedEnabled',
  'display',
  'position',
  'whisperPrompt'
])

/**
 * 复制 JSON 配置，允许调用者传入 Vue 的只读或响应式代理。
 * @param value 纯 JSON 配置值。
 * @returns 不共享引用的配置值。
 */
export function copyConfiguration<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value))
}

/**
 * 取出宿主支持保存的偏好，不把来源路径或精调字段伪装成可编辑项。
 * @param layer 完整种类配置。
 * @param entry 种类标识。
 * @returns 可编辑的配置投影。
 */
export function editableConfiguration(
  layer: CompanionConfigLayer,
  entry: string
): CompanionConfigLayer {
  const result: CompanionConfigLayer = {}
  for (const [key, value] of Object.entries(layer)) {
    if (key === 'pets' && Array.isArray(value)) {
      result.pets = []
      for (const pet of value) {
        const editable: Record<string, unknown> = {}
        for (const [field, fieldValue] of Object.entries(pet))
          if (EDITABLE_PET_KEYS.has(field)) editable[field] = copyConfiguration(fieldValue)
        result.pets.push(editable as CompanionPet)
      }
    } else if (entry === 'main' && EDITABLE_LAYER_KEYS.has(key))
      result[key] = copyConfiguration(value)
  }
  return result
}

/** 每层独立保存基线、草稿及版本，其他页面变化不能被静默覆盖。 */
export class CompanionDrafts {
  latest: CompanionConfigurationSnapshot | null = null
  layers: Record<string, CompanionConfigLayer> = Object.create(null)
  bases: Record<string, CompanionConfigLayer> = Object.create(null)
  revisions: Record<string, string> = Object.create(null)
  conflicts = new Set<string>()

  /**
   * 用户明确重新读取后重建全部草稿。
   * @param snapshot 当前权威快照。
   * @returns 无返回值。
   */
  reset(snapshot: CompanionConfigurationSnapshot): void {
    this.latest = copyConfiguration(snapshot)
    this.layers = Object.assign(Object.create(null), copyConfiguration(snapshot.config))
    this.bases = Object.assign(Object.create(null), copyConfiguration(snapshot.config))
    this.conflicts.clear()
    this.revisions = Object.create(null)
    for (const entry of Object.keys(snapshot.config)) this.revisions[entry] = snapshot.revision
  }

  /**
   * 判断某层是否有未保存变更。
   * @param entry 种类标识。
   * @returns 是否有未保存变更。
   */
  dirty(entry: string): boolean {
    return JSON.stringify(this.layers[entry]) !== JSON.stringify(this.bases[entry])
  }

  /**
   * 检查是否有任意未保存草稿。
   * @returns 是否需要离开确认。
   */
  hasChanges(): boolean {
    for (const entry of Object.keys(this.layers)) if (this.dirty(entry)) return true
    return false
  }

  /**
   * 合回高级偏好投影，未知字段只从原草稿保留。
   * @param entry 当前种类。
   * @param value 已解析的可编辑投影。
   * @returns 无返回值。
   * @throws 非法字段、空列表或重复实例 ID 时抛错，不改原草稿。
   */
  replaceEditable(entry: string, value: unknown): void {
    const layer = this.layers[entry]
    if (!layer || !value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('请输入有效的偏好对象')
    const projection = value as CompanionConfigLayer
    if (!Array.isArray(projection.pets) || !projection.pets.length)
      throw new Error('每个种类至少保留一只伙伴')
    for (const key of Object.keys(projection))
      if (key !== 'pets' && (entry !== 'main' || !EDITABLE_LAYER_KEYS.has(key)))
        throw new Error(`“${key}”不支持在此保存`)
    if (entry === 'main') {
      // 上游遗漏字段表示保留旧值，故明确拒绝以“删除键”表达恢复默认。
      for (const key of Object.keys(editableConfiguration(layer, entry)))
        if (!(key in projection)) throw new Error(`请保留“${key}”字段并修改其值`)
    }
    const ids = new Set<string>()
    const pets: CompanionPet[] = []
    for (const pet of projection.pets) {
      if (
        !pet ||
        typeof pet !== 'object' ||
        typeof pet.id !== 'string' ||
        !pet.id.trim() ||
        ids.has(pet.id.trim())
      )
        throw new Error('伙伴 ID 不能为空或重复')
      ids.add(pet.id.trim())
      for (const key of Object.keys(pet))
        if (!EDITABLE_PET_KEYS.has(key)) throw new Error(`伙伴字段“${key}”不支持在此保存`)
      let previous: CompanionPet | undefined
      for (const item of layer.pets || []) if (item.id === pet.id) previous = item
      const next: Record<string, unknown> = Object.create(null)
      for (const [key, old] of Object.entries(previous || {}))
        if (!EDITABLE_PET_KEYS.has(key)) next[key] = copyConfiguration(old)
      pets.push({ ...next, ...copyConfiguration(pet), id: pet.id.trim() })
    }
    this.layers[entry] = { ...layer, ...copyConfiguration(projection), pets }
  }

  /**
   * 创建不会共享 Vue 引用的保存请求。
   * @param entry 当前种类。
   * @returns 完整配置和该草稿对应的读取版本。
   * @throws 当前层冲突或已经被删除时抛错。
   */
  input(entry: string): CompanionConfigurationInput {
    if (this.conflicts.has(entry)) throw new Error('该种类已被其他页面修改，请重新读取后编辑')
    if (!this.layers[entry] || !this.revisions[entry])
      throw new Error('伙伴种类已不存在，请重新读取')
    return {
      entry,
      revision: this.revisions[entry],
      value: JSON.parse(JSON.stringify(this.layers[entry]))
    }
  }

  /**
   * 接收成功保存的快照，保留其他层草稿；基线发生变化的脏层标记冲突。
   * @param saved 本次实际保存的种类。
   * @param snapshot 保存后的权威快照。
   * @returns 无返回值。
   */
  accept(saved: string, snapshot: CompanionConfigurationSnapshot): void {
    const entries = new Set([...Object.keys(this.layers), ...Object.keys(snapshot.config)])
    for (const entry of entries) {
      const incoming = snapshot.config[entry]
      if (entry !== saved && this.dirty(entry)) {
        if (JSON.stringify(this.bases[entry]) !== JSON.stringify(incoming)) {
          this.conflicts.add(entry)
          continue
        }
        // 同一层没有外部变化才允许旧草稿跟进全局版本。
        if (!this.conflicts.has(entry)) this.revisions[entry] = snapshot.revision
        continue
      }
      if (incoming) {
        this.layers[entry] = copyConfiguration(incoming)
        this.bases[entry] = copyConfiguration(incoming)
        this.revisions[entry] = snapshot.revision
      } else {
        delete this.layers[entry]
        delete this.bases[entry]
        delete this.revisions[entry]
      }
      this.conflicts.delete(entry)
    }
    this.latest = copyConfiguration(snapshot)
  }
}
