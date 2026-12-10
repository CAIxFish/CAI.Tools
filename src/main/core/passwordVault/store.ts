import databaseAPI from '../../api/shared/database'
import { HOST_STORAGE_KEYS } from '../../../shared/storageKeys'
import type { PersistedVaultConfig, PersistedVaultItemsDoc } from './types'

/**
 * 密码箱设备存储适配器抽象（隔离 LMDB 读写，便于单元测试）。
 */
export interface VaultStorageAdapter {
  getConfig(): PersistedVaultConfig | null
  putConfig(config: PersistedVaultConfig): boolean
  removeConfig(): boolean
  getItems(): PersistedVaultItemsDoc | null
  putItems(doc: PersistedVaultItemsDoc): boolean
  removeItems(): boolean
}

/**
 * 创建基于设备本地 LMDB 的密码箱存储适配器。
 * @returns VaultStorageAdapter 实例。
 */
export function createLmdbVaultStorageAdapter(): VaultStorageAdapter {
  return {
    /**
     * 从设备 LMDB 读取密码箱配置文档。
     * @returns 配置文档或 null。
     */
    getConfig(): PersistedVaultConfig | null {
      const raw = databaseAPI.dbGet(HOST_STORAGE_KEYS.passwordVaultConfig)
      return raw && typeof raw === 'object' ? (raw as PersistedVaultConfig) : null
    },
    /**
     * 将密码箱配置文档写入设备 LMDB。
     * @param config 密码箱配置文档。
     * @returns 写入成功返回 true。
     */
    putConfig(config: PersistedVaultConfig): boolean {
      return databaseAPI.dbPut(HOST_STORAGE_KEYS.passwordVaultConfig, config)?.ok === true
    },
    /**
     * 从设备 LMDB 移除密码箱配置文档。
     * @returns 删除成功或不存在时返回 true。
     */
    removeConfig(): boolean {
      const existing = databaseAPI.dbGet(HOST_STORAGE_KEYS.passwordVaultConfig)
      if (!existing) return true
      return databaseAPI.dbRemove(HOST_STORAGE_KEYS.passwordVaultConfig)?.ok === true
    },
    /**
     * 从设备 LMDB 读取加密条目集合文档。
     * @returns 条目集合文档或 null。
     */
    getItems(): PersistedVaultItemsDoc | null {
      const raw = databaseAPI.dbGet(HOST_STORAGE_KEYS.passwordVaultItems)
      return raw && typeof raw === 'object' ? (raw as PersistedVaultItemsDoc) : null
    },
    /**
     * 将加密条目集合文档写入设备 LMDB。
     * @param doc 加密条目集合文档。
     * @returns 写入成功返回 true。
     */
    putItems(doc: PersistedVaultItemsDoc): boolean {
      return databaseAPI.dbPut(HOST_STORAGE_KEYS.passwordVaultItems, doc)?.ok === true
    },
    /**
     * 从设备 LMDB 移除加密条目集合文档。
     * @returns 删除成功或不存在时返回 true。
     */
    removeItems(): boolean {
      const existing = databaseAPI.dbGet(HOST_STORAGE_KEYS.passwordVaultItems)
      if (!existing) return true
      return databaseAPI.dbRemove(HOST_STORAGE_KEYS.passwordVaultItems)?.ok === true
    }
  }
}
