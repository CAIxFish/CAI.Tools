import { createRequire } from 'node:module'
import databaseAPI from '../../api/shared/database'
import { HOST_STORAGE_KEYS } from '../../../shared/storageKeys'
import type { PersistedVaultConfig, PersistedVaultItemsDoc } from './types'

/**
 * 惰性获取 Electron safeStorage，避免纯 Node 单测加载模块时触发 electron 解析失败。
 * @returns Electron safeStorage 实例。
 */
function getElectronSafeStorage(): {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend(): string
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
} {
  const req = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
  const electronMod = req('electron') as {
    safeStorage: {
      isEncryptionAvailable(): boolean
      getSelectedStorageBackend(): string
      encryptString(plainText: string): Buffer
      decryptString(encrypted: Buffer): string
    }
  }
  return electronMod.safeStorage
}

/**
 * 系统安全加密适配器抽象（用于 DPAPI 封装 Windows 解锁密钥槽，并支持单测替身）。
 */
export interface VaultSafeStorageAdapter {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
  platform?: NodeJS.Platform
}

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

export const DEFAULT_VAULT_SAFE_STORAGE: VaultSafeStorageAdapter = {
  /**
   * 检查系统级安全加密能力是否可用。
   * @returns 可用时返回 true。
   */
  isEncryptionAvailable: () => getElectronSafeStorage().isEncryptionAvailable(),
  /**
   * 获取 Linux 下的密钥后端名称。
   * @returns 后端名称。
   */
  getSelectedStorageBackend: () => getElectronSafeStorage().getSelectedStorageBackend(),
  /**
   * 使用系统级安全加密能力加密明文字符串。
   * @param plainText 待加密明文。
   * @returns 加密后的字节缓冲区。
   */
  encryptString: (plainText: string) => getElectronSafeStorage().encryptString(plainText),
  /**
   * 使用系统级安全加密能力解密密文字节缓冲区。
   * @param encrypted 密文字节缓冲区。
   * @returns 解密后的明文字符串。
   */
  decryptString: (encrypted: Buffer) => getElectronSafeStorage().decryptString(encrypted)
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

/**
 * 判断当前系统是否具备拒绝明文降级的安全密钥封装能力。
 * @param adapter 系统安全加密适配器。
 * @returns 可安全持久化 DPAPI/Keychain 密文时返回 true。
 */
export function isSafeStorageSecure(adapter: VaultSafeStorageAdapter): boolean {
  try {
    const platform = adapter.platform ?? process.platform
    if (!adapter.isEncryptionAvailable()) {
      return false
    }
    // Linux 无 keyring 时 safeStorage 会退化为 basic_text 明文后端，必须拒绝保存密钥槽。
    if (platform === 'linux') {
      const backend = adapter.getSelectedStorageBackend?.()
      if (!backend || backend === 'basic_text') {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}
