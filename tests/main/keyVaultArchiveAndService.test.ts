import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ARCHIVE_FORMAT,
  ARCHIVE_KEY_CHECK_PLAINTEXT,
  buildStandaloneRecoveryScript,
  DEFAULT_ARCHIVE_SCRYPT_PARAMS,
  deriveArchiveKey,
  encryptBlob,
  parseArchiveHeader,
  unlockArchiveWithPassword,
  unlockArchiveWithShares
} from '../../src/main/core/keyVault/archiveCrypto'
import {
  KeyVaultService,
  type KeyVaultLockoutEntry,
  type KeyVaultLockoutStoreAdapter,
  type KeyVaultRecentStoreAdapter
} from '../../src/main/core/keyVault/service'
import { splitShamir, splitXor3 } from '../../src/main/core/keyVault/shamir'
import {
  KeyVaultError,
  type KeyVaultArchiveFile,
  type KeyVaultRecentFile
} from '../../src/main/core/keyVault/types'
import { decryptKvaultArchive } from '../../scripts/decrypt-kvault.mjs'

const execFileAsync = promisify(execFile)
const FAST_TEST_SCRYPT = { N: 1024, r: 8, p: 1, keyLen: 32, maxmem: 16 * 1024 * 1024 }

/**
 * 创建仅驻留内存的最近打开文件存储适配器，用于隔离单元测试磁盘状态。
 * @returns KeyVaultRecentStoreAdapter 实例。
 */
function createMemoryRecentStore(): KeyVaultRecentStoreAdapter {
  let list: KeyVaultRecentFile[] = []
  return {
    getRecent: () => [...list],
    saveRecent: (items) => {
      list = [...items]
    }
  }
}

/**
 * 创建仅驻留内存的退避锁定存储适配器，用于验证跨会话与跨实例持久化锁定。
 * @returns KeyVaultLockoutStoreAdapter 实例。
 */
function createMemoryLockoutStore(): KeyVaultLockoutStoreAdapter {
  let map: Record<string, KeyVaultLockoutEntry> = {}
  return {
    getAll: () => ({ ...map }),
    saveAll: (data) => {
      map = { ...data }
    }
  }
}

describe('keyVault archive, service lifecycle & standalone recovery script', () => {
  const tempDirs: string[] = []

  const makeTempDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cai-keyvault-test-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('creates password-protected .kvault with default strong N=131072, zero DPAPI/plaintext on disk, and recovers via standalone script', async () => {
    const dir = makeTempDir()
    const vaultPath = path.join(dir, 'team-prod.kvault')
    const service = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: createMemoryLockoutStore()
    })

    const created = await service.createVault({
      filePath: vaultPath,
      vaultName: '团队生产备库',
      unlockMode: 'password',
      masterPassword: 'TeamVault#StrongPass2026',
      confirmPassword: 'TeamVault#StrongPass2026'
    })
    expect(created.status.unlocked).toBe(true)
    expect(created.custodianShares).toBeUndefined()

    const rec = service.generateSystemRecord({
      systemName: 'order-service',
      env: 'prod',
      scope: 'root-hkdf',
      notes: '核心订单库与缓存密钥'
    })
    const secrets = service.getRecordSecrets(rec.id)
    expect(secrets.shares).toHaveLength(5)

    // 确认磁盘文件使用强 scrypt N=65536、不含 DPAPI 槽位、也不含任何明文分片或系统名。
    const rawDisk = fs.readFileSync(vaultPath, 'utf8')
    const parsedDisk = JSON.parse(rawDisk)
    expect(parsedDisk.kdf.N).toBe(DEFAULT_ARCHIVE_SCRYPT_PARAMS.N)
    expect(parsedDisk.windowsSlot).toBeUndefined()
    expect(rawDisk).not.toContain('order-service')
    expect(rawDisk).not.toContain('核心订单库')
    expect(rawDisk).not.toContain(secrets.shares[0])

    // 加密一条 KV1 密文并完成验真。
    const encrypted = service.encryptWithRecord({
      id: rec.id,
      plaintext: 'redis://10.0.0.12:6379',
      category: 'middleware'
    })
    const verified = service.verifyWithRecord({
      id: rec.id,
      ciphertext: encrypted.ciphertext,
      category: 'middleware'
    })
    expect(verified.plaintext).toBe('redis://10.0.0.12:6379')

    // 锁定后内存已清零，错误密码被拒绝（5 次连续失败持久化退避由专门用例覆盖）。
    service.lock()
    expect(service.isUnlocked()).toBe(false)
    await expect(service.unlockWithPassword('WrongPassword#123')).rejects.toThrow(/主密码错误/)

    // 验证应急脚本导出的独立解密能力（CLI 子进程 + 直接调用）。
    const exportedScriptPath = service.exportRecoveryScript(path.join(dir, 'recover.mjs'))
    expect(buildStandaloneRecoveryScript()).toContain('cai-key-vault-archive')
    const { stdout } = await execFileAsync(process.execPath, [
      exportedScriptPath,
      vaultPath,
      '--password',
      'TeamVault#StrongPass2026'
    ])
    const recovered = JSON.parse(stdout)
    expect(recovered.records).toHaveLength(1)
    expect(recovered.records[0].systemName).toBe('order-service')
    expect(recovered.records[0].shares).toEqual(secrets.shares)

    service.cleanup()
  }, 15_000)

  it('supports 2-of-3 custodian shares vault creation, unlock, rekey, and standalone CLI recovery', async () => {
    const dir = makeTempDir()
    const vaultPath = path.join(dir, 'custodian.kvault')
    const service = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: createMemoryLockoutStore(),
      scryptParams: FAST_TEST_SCRYPT
    })

    const created = await service.createVault({
      filePath: vaultPath,
      vaultName: '三人共管主库',
      unlockMode: 'shamir-2of3'
    })
    expect(created.custodianShares).toHaveLength(3)
    const [s1, s2, s3] = created.custodianShares!

    // 磁盘文件绝不存储任何共管分片。
    const rawDisk = fs.readFileSync(vaultPath, 'utf8')
    expect(rawDisk).not.toContain(s1)
    expect(rawDisk).not.toContain(s2)
    expect(rawDisk).not.toContain(s3)

    service.generateSystemRecord({
      systemName: 'auth-center',
      env: 'prod',
      scope: 'root-hkdf'
    })

    service.lock()
    expect(() => service.unlockWithCustodianShares([s1])).toThrow(/数量不足/)
    const unlocked = service.unlockWithCustodianShares([s1, s3])
    expect(unlocked.unlocked).toBe(true)
    expect(unlocked.recordCount).toBe(1)

    // 验证 scripts/decrypt-kvault.mjs 对 shamir-2of3 也能独立解开。
    const recovered = await decryptKvaultArchive(JSON.parse(fs.readFileSync(vaultPath, 'utf8')), {
      shares: [s2, s3]
    })
    expect(recovered.records[0].systemName).toBe('auth-center')

    // 重封装切换为主密码模式后，新密码可以重新打开。
    const rekeyed = await service.rekeyVault({
      currentShares: [s1, s2],
      nextUnlockMode: 'password',
      newPassword: 'ConvertedMaster#2026',
      confirmPassword: 'ConvertedMaster#2026'
    })
    expect(rekeyed.status.unlockMode).toBe('password')
    service.lock()
    const reopened = await service.unlockWithPassword('ConvertedMaster#2026')
    expect(reopened.unlocked).toBe(true)
    expect(reopened.recordCount).toBe(1)

    service.cleanup()
  })

  it('batch imports 60+ systems, upgrades XOR to Shamir losslessly, and exports only online 3 shares to Azure DevOps', async () => {
    const dir = makeTempDir()
    const vaultPath = path.join(dir, 'enterprise-60.kvault')
    const service = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: createMemoryLockoutStore(),
      scryptParams: FAST_TEST_SCRYPT
    })

    await service.createVault({
      filePath: vaultPath,
      vaultName: '60系统回笼台账',
      unlockMode: 'password',
      masterPassword: 'EnterpriseVault#2026',
      confirmPassword: 'EnterpriseVault#2026'
    })

    // 构造 62 个系统的回笼数据（含 10 个存量 XOR-3of3）。
    const batch = Array.from({ length: 62 }, (_, idx) => {
      const key = crypto.randomBytes(32)
      const shares = splitXor3(key)
      key.fill(0)
      return {
        systemName: `svc-${String(idx + 1).padStart(2, '0')}`,
        env: idx % 2 === 0 ? 'prod' : 'test',
        scope: 'root-hkdf',
        keyVersion: 'v1',
        shares
      }
    })

    const importRes = service.batchImportRecords({
      rawJson: JSON.stringify(batch),
      conflictStrategy: 'skip'
    })
    expect(importRes.imported).toBe(62)
    expect(importRes.errors).toHaveLength(0)

    const listed = service.listRecords({ env: 'prod' })
    expect(listed.total).toBe(62)
    expect(listed.counts.xor).toBe(62)

    const target = listed.records[0]
    const upgraded = service.upgradeRecordToShamir(target.id)
    expect(upgraded.mode).toBe('shamir-3of5')
    expect(upgraded.fingerprint).toBe(target.fingerprint)
    const upgradedSecrets = service.getRecordSecrets(target.id)
    expect(upgradedSecrets.shares).toHaveLength(5)

    // Azure DevOps 导出必须只含前 3 份线上分片，绝不包含离线热备分片 #4 和 #5。
    const ado = service.exportAzureDevOpsVariableGroups({ ids: [target.id] })
    expect(ado.count).toBe(1)
    expect(ado.jsonText).toContain(upgradedSecrets.shares[0])
    expect(ado.jsonText).toContain(upgradedSecrets.shares[1])
    expect(ado.jsonText).toContain(upgradedSecrets.shares[2])
    expect(ado.jsonText).not.toContain(upgradedSecrets.shares[3])
    expect(ado.jsonText).not.toContain(upgradedSecrets.shares[4])

    // 导出独立加密备份副本并检查 tamper 拦截。
    const copyPath = path.join(dir, 'copy.kvault')
    const copyRes = await service.exportVaultCopy({
      targetPath: copyPath,
      unlockMode: 'shamir-2of3'
    })
    expect(copyRes.custodianShares).toHaveLength(3)

    const tampered = JSON.parse(fs.readFileSync(copyPath, 'utf8'))
    const ctBuf = Buffer.from(tampered.payload.ciphertext, 'base64')
    ctBuf[0] ^= 0xff
    tampered.payload.ciphertext = ctBuf.toString('base64')
    fs.writeFileSync(copyPath, JSON.stringify(tampered), 'utf8')

    service.openVaultFile(copyPath)
    expect(() => service.unlockWithCustodianShares(copyRes.custodianShares!.slice(0, 2))).toThrow(
      KeyVaultError
    )

    service.cleanup()
  })

  it('rejects .kvault v2 header tampering (vaultName, kdf.N, hasKeyfile) via AAD authentication', async () => {
    const dir = makeTempDir()
    const vaultPath = path.join(dir, 'v2-aad.kvault')
    const keyfilePath = path.join(dir, 'aad.kvkey')
    const service = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: createMemoryLockoutStore(),
      scryptParams: FAST_TEST_SCRYPT
    })

    service.generateKeyfile(keyfilePath)
    await service.createVault({
      filePath: vaultPath,
      vaultName: 'AAD受保护保险箱',
      unlockMode: 'password',
      masterPassword: 'AadHeaderPass#2026',
      confirmPassword: 'AadHeaderPass#2026',
      keyfilePath
    })
    service.cleanup()

    const baseline = JSON.parse(fs.readFileSync(vaultPath, 'utf8')) as KeyVaultArchiveFile
    expect(baseline.version).toBe(2)
    expect(baseline.hasKeyfile).toBe(true)

    // 1) 篡改 vaultName
    const tamperedName: KeyVaultArchiveFile = { ...baseline, vaultName: '被篡改的名称' }
    await expect(
      unlockArchiveWithPassword(tamperedName, 'AadHeaderPass#2026', keyfilePath)
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof KeyVaultError &&
        ['DECRYPT_FAILED', 'WRONG_PASSWORD'].includes(err.code ?? '')
    )

    // 2) 篡改 kdf.N（保持合法参数范围以绕过格式校验，验证由 AAD 拦截）
    const tamperedN: KeyVaultArchiveFile = {
      ...baseline,
      kdf: { ...baseline.kdf!, N: 2048 }
    }
    await expect(
      unlockArchiveWithPassword(tamperedN, 'AadHeaderPass#2026', keyfilePath)
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof KeyVaultError &&
        ['DECRYPT_FAILED', 'WRONG_PASSWORD'].includes(err.code ?? '')
    )

    // 3) 篡改 hasKeyfile 标志（true -> false 降级尝试绕过 Keyfile 校验）
    const tamperedHasKeyfile: KeyVaultArchiveFile = {
      ...baseline,
      hasKeyfile: false
    }
    await expect(
      unlockArchiveWithPassword(tamperedHasKeyfile, 'AadHeaderPass#2026')
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof KeyVaultError &&
        ['DECRYPT_FAILED', 'WRONG_PASSWORD'].includes(err.code ?? '')
    )

    // 4) shamir-2of3 模式下篡改 vaultName 同样触发 AAD 拒绝（WRONG_SHARES / DECRYPT_FAILED）
    const shamirPath = path.join(dir, 'v2-shamir-aad.kvault')
    const createdShamir = await service.createVault({
      filePath: shamirPath,
      vaultName: '共管AAD测试库',
      unlockMode: 'shamir-2of3'
    })
    const shamirDisk = JSON.parse(fs.readFileSync(shamirPath, 'utf8')) as KeyVaultArchiveFile
    const tamperedShamirName: KeyVaultArchiveFile = { ...shamirDisk, vaultName: '篡改共管名' }
    expect(() =>
      unlockArchiveWithShares(tamperedShamirName, createdShamir.custodianShares!.slice(0, 2))
    ).toThrowError(KeyVaultError)
    try {
      unlockArchiveWithShares(tamperedShamirName, createdShamir.custodianShares!.slice(0, 2))
    } catch (error) {
      expect(['DECRYPT_FAILED', 'WRONG_SHARES']).toContain((error as KeyVaultError).code)
    }

    service.cleanup()
  })

  it('rejects KDF DoS bounds (N=2, non-power-of-2 N=1000, N=2^25, maxmem overflow) in parseArchiveHeader', async () => {
    const dir = makeTempDir()
    const vaultPath = path.join(dir, 'kdf-bounds.kvault')
    const service = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: createMemoryLockoutStore(),
      scryptParams: FAST_TEST_SCRYPT
    })
    await service.createVault({
      filePath: vaultPath,
      vaultName: 'KDF边界测试',
      unlockMode: 'password',
      masterPassword: 'KdfBoundsPass#2026',
      confirmPassword: 'KdfBoundsPass#2026'
    })
    const valid = JSON.parse(fs.readFileSync(vaultPath, 'utf8')) as KeyVaultArchiveFile
    service.cleanup()

    const invalidCases = [
      { ...valid.kdf!, N: 2 },
      { ...valid.kdf!, N: 1000 },
      { ...valid.kdf!, N: 2 ** 25, maxmem: 256 * 1024 * 1024 },
      { ...valid.kdf!, maxmem: 513 * 1024 * 1024 },
      { ...valid.kdf!, N: 131072, r: 8, maxmem: 1024 * 1024 }
    ]

    for (const badKdf of invalidCases) {
      const mutated = JSON.stringify({ ...valid, kdf: badKdf })
      expect(() => parseArchiveHeader(mutated)).toThrowError(KeyVaultError)
      try {
        parseArchiveHeader(mutated)
      } catch (error) {
        expect((error as KeyVaultError).code).toBe('CORRUPTED_VAULT')
      }
    }
  })

  it('supports optional .kvkey Keyfile 2FA end-to-end and recovers via scripts/decrypt-kvault.mjs CLI', async () => {
    const dir = makeTempDir()
    const vaultPath = path.join(dir, 'two-factor.kvault')
    const keyfilePath = path.join(dir, 'primary')
    const wrongKeyfilePath = path.join(dir, 'wrong.kvkey')
    const service = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: createMemoryLockoutStore(),
      scryptParams: FAST_TEST_SCRYPT
    })

    const createdKeyfile = service.generateKeyfile(keyfilePath)
    expect(createdKeyfile.endsWith('.kvkey')).toBe(true)
    const keyfileJson = JSON.parse(fs.readFileSync(createdKeyfile, 'utf8'))
    expect(keyfileJson.format).toBe('cai-key-vault-keyfile')

    const created = await service.createVault({
      filePath: vaultPath,
      vaultName: '双因素保险箱',
      unlockMode: 'password',
      masterPassword: 'TwoFactorPass#2026',
      confirmPassword: 'TwoFactorPass#2026',
      keyfilePath: createdKeyfile
    })
    expect(created.status.hasKeyfile).toBe(true)
    expect(created.status.archiveVersion).toBe(2)

    const rec = service.generateSystemRecord({
      systemName: 'billing-core',
      env: 'prod',
      scope: 'root-hkdf',
      notes: '双因素保护台账备注'
    })
    const secrets = service.getRecordSecrets(rec.id)

    service.lock()
    // 缺少 Keyfile 必须以 KEYFILE_REQUIRED 拒绝
    await expect(service.unlockWithPassword('TwoFactorPass#2026')).rejects.toMatchObject({
      code: 'KEYFILE_REQUIRED'
    })

    // 错误 Keyfile 必须拒绝
    service.generateKeyfile(wrongKeyfilePath)
    await expect(
      service.unlockWithPassword('TwoFactorPass#2026', wrongKeyfilePath)
    ).rejects.toMatchObject({
      code: 'WRONG_PASSWORD'
    })

    // 正确主密码 + 正确 Keyfile 解锁成功
    const unlocked = await service.unlockWithPassword('TwoFactorPass#2026', createdKeyfile)
    expect(unlocked.unlocked).toBe(true)
    expect(unlocked.hasKeyfile).toBe(true)
    expect(service.getRecordSecrets(rec.id).shares).toEqual(secrets.shares)

    // scripts/decrypt-kvault.mjs CLI 使用 --password + --keyfile 独立 100% 恢复
    const cliPath = path.resolve(__dirname, '../../scripts/decrypt-kvault.mjs')
    const { stdout } = await execFileAsync(process.execPath, [
      cliPath,
      vaultPath,
      '--password',
      'TwoFactorPass#2026',
      '--keyfile',
      createdKeyfile
    ])
    const recovered = JSON.parse(stdout)
    expect(recovered.vaultName).toBe('双因素保险箱')
    expect(recovered.records).toHaveLength(1)
    expect(recovered.records[0].systemName).toBe('billing-core')
    expect(recovered.records[0].shares).toEqual(secrets.shares)
    expect(recovered.records[0].notes).toBe('双因素保护台账备注')

    service.cleanup()
  })

  it('persists per-vaultId lockout across closeVault/openVaultFile and across new KeyVaultService instances', async () => {
    const dir = makeTempDir()
    const vaultPath = path.join(dir, 'lockout-persist.kvault')
    const sharedLockoutStore = createMemoryLockoutStore()
    let nowMs = 1_700_000_000_000

    const service1 = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: sharedLockoutStore,
      now: () => nowMs,
      scryptParams: FAST_TEST_SCRYPT
    })
    await service1.createVault({
      filePath: vaultPath,
      vaultName: '持久化退避测试',
      unlockMode: 'password',
      masterPassword: 'LockoutPass#2026',
      confirmPassword: 'LockoutPass#2026'
    })
    service1.lock()

    for (let i = 0; i < 5; i++) {
      await expect(service1.unlockWithPassword('Wrong#Attempt')).rejects.toMatchObject({
        code: 'WRONG_PASSWORD'
      })
    }
    await expect(service1.unlockWithPassword('LockoutPass#2026')).rejects.toMatchObject({
      code: 'LOCKED_OUT'
    })

    // 关闭并重新打开同一文件后，锁定状态仍持续生效
    service1.closeVault()
    const reopenedStatus = service1.openVaultFile(vaultPath)
    expect(reopenedStatus.lockout).toBeDefined()
    expect(reopenedStatus.lockout!.remainingSeconds).toBeGreaterThan(0)
    await expect(service1.unlockWithPassword('LockoutPass#2026')).rejects.toMatchObject({
      code: 'LOCKED_OUT'
    })
    service1.cleanup()

    // 换用共享同一 lockoutStore 的全新 KeyVaultService 实例，锁定状态仍持续生效
    const service2 = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: sharedLockoutStore,
      now: () => nowMs,
      scryptParams: FAST_TEST_SCRYPT
    })
    const status2 = service2.openVaultFile(vaultPath)
    expect(status2.lockout).toBeDefined()
    await expect(service2.unlockWithPassword('LockoutPass#2026')).rejects.toMatchObject({
      code: 'LOCKED_OUT'
    })

    // 推进时钟越过退避期后，正确密码可成功解锁并清理锁定记录
    nowMs += 10_000
    const unlocked = await service2.unlockWithPassword('LockoutPass#2026')
    expect(unlocked.unlocked).toBe(true)
    expect(unlocked.lockout).toBeUndefined()
    service2.cleanup()
  })

  it('rejects mutations with CONFLICT_EXTERNAL_MODIFICATION when .kvault changes on disk externally', async () => {
    const dir = makeTempDir()
    const vaultPath = path.join(dir, 'optimistic-lock.kvault')
    const service = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: createMemoryLockoutStore(),
      scryptParams: FAST_TEST_SCRYPT
    })

    await service.createVault({
      filePath: vaultPath,
      vaultName: '并发冲突检测库',
      unlockMode: 'password',
      masterPassword: 'ConcurrencyPass#2026',
      confirmPassword: 'ConcurrencyPass#2026'
    })

    // 模拟外部进程修改了磁盘上的 .kvault 文件（保持合法 JSON 但改变 SHA-256）
    const originalDisk = fs.readFileSync(vaultPath, 'utf8')
    const externalContent = `${originalDisk}\n`
    fs.writeFileSync(vaultPath, externalContent, 'utf8')

    expect(() =>
      service.generateSystemRecord({
        systemName: 'conflict-svc',
        env: 'prod',
        scope: 'root-hkdf'
      })
    ).toThrowError(KeyVaultError)

    try {
      service.updateSettings({ autoLockMinutes: 15 })
      expect.unreachable('should detect external modification')
    } catch (error) {
      expect(error).toBeInstanceOf(KeyVaultError)
      expect((error as KeyVaultError).code).toBe('CONFLICT_EXTERNAL_MODIFICATION')
    }

    // 外部文件未被覆盖破坏，且回滚了未提交的内存缓存变更
    expect(fs.readFileSync(vaultPath, 'utf8')).toBe(externalContent)
    expect(service.listRecords().total).toBe(0)
    service.cleanup()
  })

  it('rotates DEK completely on rekeyVault so old 2-of-3 shares cannot decrypt rekeyed archive', async () => {
    const dir = makeTempDir()
    const vaultPath = path.join(dir, 'dek-rotation.kvault')
    const service = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: createMemoryLockoutStore(),
      scryptParams: FAST_TEST_SCRYPT
    })

    const created = await service.createVault({
      filePath: vaultPath,
      vaultName: 'DEK轮换验证库',
      unlockMode: 'shamir-2of3'
    })
    const oldShares = created.custodianShares!
    const recA = service.generateSystemRecord({
      systemName: 'gateway-api',
      env: 'prod',
      scope: 'root-hkdf',
      notes: 'DEK轮换后仍需保留'
    })
    const recASecrets = service.getRecordSecrets(recA.id)

    // 先以相同 shamir-2of3 模式重封装一次，验证产生全新 DEK 与全新 2-of-3 分片
    const rekeyedToNewShares = await service.rekeyVault({
      currentShares: oldShares.slice(0, 2),
      nextUnlockMode: 'shamir-2of3'
    })
    const newShares = rekeyedToNewShares.custodianShares!
    expect(newShares).toHaveLength(3)
    expect(newShares).not.toEqual(oldShares)

    const rekeyedDiskArchive = JSON.parse(fs.readFileSync(vaultPath, 'utf8')) as KeyVaultArchiveFile
    expect(() => unlockArchiveWithShares(rekeyedDiskArchive, oldShares.slice(0, 2))).toThrowError(
      KeyVaultError
    )
    try {
      unlockArchiveWithShares(rekeyedDiskArchive, oldShares.slice(0, 2))
    } catch (error) {
      expect((error as KeyVaultError).code).toBe('WRONG_SHARES')
    }

    service.lock()
    // 确认旧 2-of-3 分片无法通过服务解锁重封装后的文件
    expect(() => service.unlockWithCustodianShares(oldShares.slice(1, 3))).toThrowError(
      KeyVaultError
    )
    // 新 2-of-3 分片解锁成功，且全部记录完整保留
    const unlockedNew = service.unlockWithCustodianShares([newShares[0], newShares[2]])
    expect(unlockedNew.unlocked).toBe(true)
    expect(unlockedNew.recordCount).toBe(1)
    expect(service.getRecordSecrets(recA.id).shares).toEqual(recASecrets.shares)
    expect(service.getRecordSecrets(recA.id).notes).toBe('DEK轮换后仍需保留')

    // 再重封装为主密码 + Keyfile 模式，验证跨模式轮换后旧分片同样失效且新凭据可用
    const rekeyKeyfile = service.generateKeyfile(path.join(dir, 'rekeyed.kvkey'))
    await service.rekeyVault({
      currentShares: newShares.slice(0, 2),
      nextUnlockMode: 'password',
      newPassword: 'RotatedMaster#2026',
      confirmPassword: 'RotatedMaster#2026',
      nextKeyfilePath: rekeyKeyfile
    })
    service.lock()
    const finalStatus = await service.unlockWithPassword('RotatedMaster#2026', rekeyKeyfile)
    expect(finalStatus.unlocked).toBe(true)
    expect(finalStatus.recordCount).toBe(1)
    expect(service.getRecordSecrets(recA.id).shares).toEqual(recASecrets.shares)

    service.cleanup()
  })

  it('seals record secrets in memory cache and emits non-secret audit log events', async () => {
    const dir = makeTempDir()
    const vaultPath = path.join(dir, 'sealed-audit.kvault')
    const service = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: createMemoryLockoutStore(),
      scryptParams: FAST_TEST_SCRYPT
    })

    await service.createVault({
      filePath: vaultPath,
      vaultName: '内存密封与审计库',
      unlockMode: 'password',
      masterPassword: 'SealedCachePass#2026',
      confirmPassword: 'SealedCachePass#2026'
    })

    const summary = service.generateSystemRecord({
      systemName: 'ledger-svc',
      env: 'prod',
      scope: 'root-hkdf',
      notes: '机密备注内容-DO-NOT-CACHE-PLAINTEXT'
    })
    const secrets = service.getRecordSecrets(summary.id)

    // 1) listRecords 仅返回脱敏分片，绝不暴露明文分片或明文备注
    const listed = service.listRecords()
    expect(listed.records).toHaveLength(1)
    expect(listed.records[0].maskedShares).toHaveLength(5)
    for (let i = 0; i < 5; i++) {
      expect(listed.records[0].maskedShares[i]).toContain('••••')
      expect(listed.records[0].maskedShares[i]).not.toBe(secrets.shares[i])
      expect(JSON.stringify(listed)).not.toContain(secrets.shares[i])
    }
    expect(JSON.stringify(listed)).not.toContain('机密备注内容-DO-NOT-CACHE-PLAINTEXT')

    // 2) 检查私有 recordsCache 仅存储加密密文载荷，无明文分片与备注
    const rawCache = (service as unknown as { recordsCache: Map<string, Record<string, unknown>> })
      .recordsCache
    expect(rawCache).toBeInstanceOf(Map)
    const cachedEntry = rawCache.get(summary.id)!
    expect(cachedEntry).toBeDefined()
    expect(cachedEntry.encryptedSecrets).toBeDefined()
    expect(cachedEntry).not.toHaveProperty('shares')
    expect(cachedEntry).not.toHaveProperty('notes')
    const serializedEntry = JSON.stringify(cachedEntry)
    for (const share of secrets.shares) {
      expect(serializedEntry).not.toContain(share)
    }
    expect(serializedEntry).not.toContain('机密备注内容-DO-NOT-CACHE-PLAINTEXT')

    // 3) 触发 ado_exported 与 vault_rekeyed 并校验 getAuditLog() 记录且不泄漏明文
    service.exportAzureDevOpsVariableGroups({ ids: [summary.id] })
    await service.rekeyVault({
      currentPassword: 'SealedCachePass#2026',
      nextUnlockMode: 'password',
      newPassword: 'SealedCachePass2#2026',
      confirmPassword: 'SealedCachePass2#2026'
    })

    const auditLog = service.getAuditLog()
    const actions = auditLog.map((e) => e.action)
    expect(actions).toEqual(
      expect.arrayContaining([
        'vault_created',
        'record_generated',
        'secrets_revealed',
        'ado_exported',
        'vault_rekeyed'
      ])
    )
    const serializedAudit = JSON.stringify(auditLog)
    for (const share of secrets.shares) {
      expect(serializedAudit).not.toContain(share)
    }
    expect(serializedAudit).not.toContain('机密备注内容-DO-NOT-CACHE-PLAINTEXT')
    expect(serializedAudit).not.toContain('SealedCachePass')

    service.cleanup()
  })

  it('unlocks legacy v1 .kvault archives encrypted with :v1: AADs and reports archiveVersion === 1', async () => {
    const dir = makeTempDir()
    const v1Path = path.join(dir, 'legacy-v1.kvault')
    const password = 'LegacyV1Password#2026'
    const vaultId = crypto.randomUUID()
    const salt = crypto.randomBytes(16)
    const vaultKey = crypto.randomBytes(32)
    const masterKey = crypto.randomBytes(32)
    const shares = splitShamir(masterKey, 5, 3)

    const kek = await deriveArchiveKey(password, salt, FAST_TEST_SCRYPT)
    try {
      const v1Record = {
        id: crypto.randomUUID(),
        systemName: 'legacy-v1-app',
        env: 'prod',
        mode: 'shamir-3of5' as const,
        scope: 'root-hkdf' as const,
        keyVersion: 'v1',
        fingerprint: crypto.createHash('sha256').update(masterKey).digest('hex').slice(0, 8),
        shares,
        tags: ['v1'],
        notes: 'v1 兼容测试备注',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000
      }

      const v1Archive: KeyVaultArchiveFile = {
        format: ARCHIVE_FORMAT,
        version: 1,
        vaultId,
        vaultName: 'V1历史保险箱',
        unlockMode: 'password',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        cipher: 'aes-256-gcm',
        kdf: {
          algorithm: 'scrypt',
          ...FAST_TEST_SCRYPT,
          salt: salt.toString('base64')
        },
        passwordSlot: encryptBlob(kek, vaultKey, `cai-key-vault:slot:password:v1:${vaultId}`),
        keyCheck: encryptBlob(
          vaultKey,
          Buffer.from(ARCHIVE_KEY_CHECK_PLAINTEXT, 'utf8'),
          `cai-key-vault:key-check:v1:${vaultId}`
        ),
        payload: encryptBlob(
          vaultKey,
          Buffer.from(
            JSON.stringify({
              version: 1,
              settings: { autoLockMinutes: 5, lockOnHide: true, clipboardClearSeconds: 30 },
              records: [v1Record]
            }),
            'utf8'
          ),
          `cai-key-vault:payload:v1:${vaultId}:password`
        )
      }
      fs.writeFileSync(v1Path, JSON.stringify(v1Archive, null, 2), 'utf8')
    } finally {
      kek.fill(0)
      vaultKey.fill(0)
      masterKey.fill(0)
    }

    const service = new KeyVaultService({
      recentStore: createMemoryRecentStore(),
      lockoutStore: createMemoryLockoutStore(),
      scryptParams: FAST_TEST_SCRYPT
    })
    const opened = service.openVaultFile(v1Path)
    expect(opened.archiveVersion).toBe(1)
    expect(opened.hasKeyfile).toBe(false)

    const unlocked = await service.unlockWithPassword(password)
    expect(unlocked.unlocked).toBe(true)
    expect(unlocked.archiveVersion).toBe(1)
    expect(unlocked.recordCount).toBe(1)

    const listed = service.listRecords()
    expect(listed.records[0].systemName).toBe('legacy-v1-app')
    expect(service.getRecordSecrets(listed.records[0].id).shares).toEqual(shares)

    service.cleanup()
  })
})
