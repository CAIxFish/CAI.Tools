import { createRequire } from 'node:module'
import type {
  DbCredentialStatus,
  DbEncryptedCredentialRecord
} from '../../../../shared/mcp/mcpDbTypes'
import { HOST_STORAGE_KEYS } from '../../../../shared/storageKeys'
import type { McpKeyValueStore } from '../mcpStorageAdapter'

/**
 * 惰性获取 Electron safeStorage，避免纯 Node 单元测试加载模块时触发 electron 解析失败。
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
 * 系统安全加密适配器抽象（便于单测替换 Electron safeStorage）。
 */
export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
  platform?: NodeJS.Platform
}

/**
 * 凭据读取结果联合类型（区分正常、缺失与密文损坏）。
 */
export type DbPasswordLookupResult =
  | { status: 'ok'; password: string }
  | { status: 'missing' }
  | { status: 'corrupted' }

const DEFAULT_SAFE_STORAGE: SafeStorageAdapter = {
  /**
   * 检查系统加密接口是否可用。
   * @returns 可用返回 true。
   */
  isEncryptionAvailable: () => getElectronSafeStorage().isEncryptionAvailable(),
  /**
   * 获取 Linux 下的底层密钥后端名称。
   * @returns 后端名称。
   */
  getSelectedStorageBackend: () => getElectronSafeStorage().getSelectedStorageBackend(),
  /**
   * 使用系统加密能力加密明文字符串。
   * @param plainText 明文密码。
   * @returns 密文 Buffer。
   */
  encryptString: (plainText: string) => getElectronSafeStorage().encryptString(plainText),
  /**
   * 使用系统加密能力解密密文 Buffer。
   * @param encrypted 密文 Buffer。
   * @returns 明文字符串。
   */
  decryptString: (encrypted: Buffer) => getElectronSafeStorage().decryptString(encrypted)
}

/**
 * 管理数据源密码的本机系统级加密持久化（与数据源元信息物理分键存储）。
 */
export class DbCredentialStore {
  private readonly cryptoAdapter: SafeStorageAdapter
  private readonly now: () => number

  /**
   * 构造数据库凭据存储管理器。
   * @param store 底层设备键值存储适配器。
   * @param safeStorageAdapter 可选系统加密适配器（单测可注入桩实现）。
   * @param now 可注入的时间戳函数。
   */
  constructor(
    private readonly store: McpKeyValueStore,
    safeStorageAdapter?: SafeStorageAdapter,
    now: () => number = () => Date.now()
  ) {
    this.cryptoAdapter = safeStorageAdapter ?? DEFAULT_SAFE_STORAGE
    this.now = now
  }

  /**
   * 判断当前系统是否具备安全的密钥持久化能力（拒绝 Linux basic_text 明文降级）。
   * @returns 具备安全系统加密能力时返回 true。
   */
  public isSecureStorageAvailable(): boolean {
    try {
      const platform = this.cryptoAdapter.platform ?? process.platform
      if (!this.cryptoAdapter.isEncryptionAvailable()) {
        return false
      }
      // Linux 无 keyring 时 safeStorage 会退化为 basic_text 明文后端，必须拒绝保存凭据。
      if (platform === 'linux') {
        const backend = this.cryptoAdapter.getSelectedStorageBackend?.()
        if (!backend || backend === 'basic_text') {
          return false
        }
      }
      return true
    } catch {
      return false
    }
  }

  /**
   * 加密并保存指定数据源的数据库密码（系统加密不可用时拒绝保存）。
   * @param datasourceId 数据源唯一标识。
   * @param plainPassword 明文数据库密码。
   * @returns 无返回值。
   * @throws 系统安全加密不可用或密码为空时抛出错误。
   */
  public setPassword(datasourceId: string, plainPassword: string): void {
    if (!datasourceId.trim()) {
      throw new Error('数据源 ID 不能为空')
    }
    if (!plainPassword) {
      throw new Error('数据库密码不能为空')
    }
    // 严格拒绝在无系统安全加密能力或明文降级后端下保存数据库密码。
    if (!this.isSecureStorageAvailable()) {
      throw new Error('当前系统安全加密不可用，已拒绝明文保存数据库密码')
    }

    const encrypted = this.cryptoAdapter.encryptString(plainPassword)
    const all = this.readAllCredentials()
    all[datasourceId] = {
      cipherBase64: encrypted.toString('base64'),
      updatedAt: this.now()
    }
    this.store.put(HOST_STORAGE_KEYS.mcpDbCredentials, all)
  }

  /**
   * 读取并解密指定数据源密码；单个数据源密文损坏时返回 corrupted 而不中断其他库。
   * @param datasourceId 数据源唯一标识。
   * @returns 密码读取状态及明文（仅在 status 为 ok 时存在）。
   */
  public getPassword(datasourceId: string): DbPasswordLookupResult {
    const all = this.readAllCredentials()
    const entry = all[datasourceId]
    if (!entry || typeof entry.cipherBase64 !== 'string' || !entry.cipherBase64) {
      return { status: 'missing' }
    }

    if (!this.isSecureStorageAvailable()) {
      return { status: 'corrupted' }
    }

    try {
      const cipherBuffer = Buffer.from(entry.cipherBase64, 'base64')
      const password = this.cryptoAdapter.decryptString(cipherBuffer)
      if (!password) {
        return { status: 'corrupted' }
      }
      return { status: 'ok', password }
    } catch {
      // 密钥链重置或系统迁移导致单个数据源解密失败时降级隔离，避免影响宿主与其他数据源。
      return { status: 'corrupted' }
    }
  }

  /**
   * 查询指定数据源的凭据可用状态（不暴露明文密码）。
   * @param datasourceId 数据源唯一标识。
   * @returns 凭据状态（ok / missing / corrupted）。
   */
  public getCredentialStatus(datasourceId: string): DbCredentialStatus {
    return this.getPassword(datasourceId).status
  }

  /**
   * 删除指定数据源的已存加密凭据。
   * @param datasourceId 数据源唯一标识。
   * @returns 无返回值。
   */
  public deletePassword(datasourceId: string): void {
    const all = this.readAllCredentials()
    if (!(datasourceId in all)) return
    delete all[datasourceId]
    this.store.put(HOST_STORAGE_KEYS.mcpDbCredentials, all)
  }

  /**
   * 从设备存储读取全量密文映射表并过滤异常条目。
   * @returns 以 datasourceId 为键的密文记录字典。
   */
  private readAllCredentials(): Record<string, DbEncryptedCredentialRecord> {
    const raw = this.store.get<unknown>(HOST_STORAGE_KEYS.mcpDbCredentials)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {}
    }

    const result: Record<string, DbEncryptedCredentialRecord> = {}
    for (const [key, value] of Object.entries(raw)) {
      if (
        value &&
        typeof value === 'object' &&
        typeof (value as DbEncryptedCredentialRecord).cipherBase64 === 'string'
      ) {
        result[key] = value as DbEncryptedCredentialRecord
      }
    }
    return result
  }
}
