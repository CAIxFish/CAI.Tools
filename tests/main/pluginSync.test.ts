import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    on: vi.fn()
  },
  Notification: class MockNotification {
    public static isSupported(): boolean {
      return true
    }
    public on(): undefined {
      return undefined
    }
    public show(): undefined {
      return undefined
    }
    public close(): undefined {
      return undefined
    }
  },
  powerMonitor: {
    on: vi.fn(),
    removeListener: vi.fn()
  }
}))

import { DEFAULT_PLUGIN_SYNC_INTERVAL_MINUTES } from '../../src/shared/pluginSync'
import {
  computeDiffFingerprint,
  computePeerSyncDiff,
  createLocalPluginManifest,
  deriveSyncCredentials,
  parsePeerAddress,
  verifyAuthToken,
  type SyncableLocalPlugin
} from '../../src/main/core/pluginSync/manifestCore'
import {
  PluginSyncManager,
  type PluginSyncHostAdapter
} from '../../src/main/core/pluginSync/pluginSyncManager'

const isBundledInternal = (name: string): boolean =>
  name === 'setting' || name === 'system' || name === 'string-tools'

describe('LAN pluginSync manifestCore', () => {
  it('derives distinct groupHash/authToken and validates peer addresses safely', () => {
    const credA = deriveSyncCredentials('team-secret-2026')
    const credB = deriveSyncCredentials('team-secret-2026')
    const credOther = deriveSyncCredentials('other-secret')
    expect(credA).toEqual(credB)
    expect(credA?.groupHash).not.toBe(credOther?.groupHash)
    expect(verifyAuthToken(credA!.authToken, credB!.authToken)).toBe(true)
    expect(verifyAuthToken(credA!.authToken, credOther!.authToken)).toBe(false)

    expect(parsePeerAddress('192.168.1.25')).toEqual({
      host: '192.168.1.25',
      port: 27183,
      normalized: '192.168.1.25:27183'
    })
    expect(parsePeerAddress('http://10.0.0.8:28000')).toEqual({
      host: '10.0.0.8',
      port: 28000,
      normalized: '10.0.0.8:28000'
    })
    expect(parsePeerAddress('192.168.1.25:27183/evil')).toBeNull()
    expect(parsePeerAddress('not valid host')).toBeNull()
  })

  it('only computes install and upgrade diffs and never emits remove items', () => {
    const localPlugins: SyncableLocalPlugin[] = [
      { name: 'setting', version: '1.0.0' },
      { name: 'dev-only__dev', version: '1.0.0', isDevelopment: true },
      { name: 'plugin-shared', title: '共享插件', version: '1.0.0', installedFrom: 'market' },
      { name: 'only-on-b', title: 'B 机独有插件', version: '3.0.0', installedFrom: 'market' }
    ]

    const peerManifest = createLocalPluginManifest(
      {
        deviceId: 'device-a',
        deviceName: 'PC-A',
        revision: 3,
        localPlugins: [
          { name: 'plugin-shared', title: '共享插件', version: '1.4.0', installedFrom: 'market' },
          {
            name: 'plugin-npm',
            title: 'NPM 插件',
            version: '1.0.0',
            installedFrom: 'npm',
            npmPackage: '@scope/plugin-npm',
            useChinaMirror: true
          },
          {
            name: 'plugin-local',
            title: '私有插件',
            version: '2.0.0',
            path: '/a/plugin-local',
            installedFrom: 'local'
          }
        ]
      },
      isBundledInternal
    )

    const diffs = computePeerSyncDiff(
      localPlugins,
      [{ host: '192.168.1.10', port: 27183, manifest: peerManifest }],
      isBundledInternal
    )

    expect(diffs.map((item) => `${item.action}:${item.name}:${item.source}`)).toEqual([
      'install:plugin-local:local',
      'install:plugin-npm:npm',
      'upgrade:plugin-shared:market'
    ])
    // B 电脑独有插件不会被建议卸载。
    expect(diffs.some((item) => item.name === 'only-on-b')).toBe(false)
    expect(computeDiffFingerprint(diffs)).toBeTruthy()
  })
})

describe('LAN PluginSyncManager P2P transport, scheduling, and confirmation', () => {
  let tempDir: string
  const activeManagers: PluginSyncManager[] = []

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cai-lan-plugin-sync-'))
  })

  afterEach(async () => {
    vi.useRealTimers()
    while (activeManagers.length > 0) {
      const manager = activeManagers.pop()
      await manager?.stop()
    }
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  /**
   * 构造绑定本地回环端口的隔离局域网同步节点夹具。
   * @param deviceName 设备名称。
   * @param initialPlugins 初始已安装插件列表。
   * @returns 节点管理器、宿主适配器与状态记录。
   */
  function createNode(
    deviceName: string,
    initialPlugins: SyncableLocalPlugin[]
  ): {
    manager: PluginSyncManager
    adapter: PluginSyncHostAdapter
    localPlugins: SyncableLocalPlugin[]
    notifications: Array<{ title: string; body: string; onClick: () => void }>
    installedLocalPaths: string[]
  } {
    let savedState: any = null
    const localPlugins: SyncableLocalPlugin[] = [...initialPlugins]
    const notifications: Array<{ title: string; body: string; onClick: () => void }> = []
    const installedLocalPaths: string[] = []
    const nodeRoot = path.join(tempDir, deviceName)

    const adapter: PluginSyncHostAdapter = {
      readInstalledPlugins: () => [...localPlugins],
      installFromMarket: vi.fn(async (pluginName: string) => {
        const existingIndex = localPlugins.findIndex((item) => item.name === pluginName)
        const nextRecord: SyncableLocalPlugin = {
          name: pluginName,
          title: pluginName,
          version: '2.0.0',
          path: path.join(nodeRoot, 'plugins', pluginName),
          installedFrom: 'market'
        }
        if (existingIndex >= 0) localPlugins[existingIndex] = nextRecord
        else localPlugins.push(nextRecord)
        return { success: true }
      }),
      installFromNpm: vi.fn(async (packageName: string, useChinaMirror?: boolean) => {
        localPlugins.push({
          name: packageName,
          version: '1.0.0',
          path: path.join(nodeRoot, 'plugins', packageName),
          installedFrom: 'npm',
          npmPackage: packageName,
          useChinaMirror
        })
        return { success: true }
      }),
      installFromPath: vi.fn(async (filePath: string) => {
        // 读取局域网下载来的真实插件包内容，验证完整传输。
        const zip = new AdmZip(filePath)
        const pluginJson = JSON.parse(zip.readAsText('plugin.json')) as {
          name: string
          title?: string
          version: string
        }
        installedLocalPaths.push(filePath)
        const existingIndex = localPlugins.findIndex((item) => item.name === pluginJson.name)
        const nextRecord: SyncableLocalPlugin = {
          name: pluginJson.name,
          title: pluginJson.title,
          version: pluginJson.version,
          path: path.join(nodeRoot, 'plugins', pluginJson.name),
          installedFrom: 'local'
        }
        if (existingIndex >= 0) localPlugins[existingIndex] = nextRecord
        else localPlugins.push(nextRecord)
        return { success: true }
      })
    }

    const manager = new PluginSyncManager({
      getDefaultDeviceName: () => deviceName,
      getPackageCacheDir: () => path.join(nodeRoot, 'cache'),
      getTempRootDir: () => path.join(nodeRoot, 'temp'),
      isBundledInternal,
      loadSavedState: () => savedState,
      saveState: (next) => {
        savedState = next
      },
      showNotification: (title, body, onClick) => {
        notifications.push({ title, body, onClick })
      },
      bindHost: '127.0.0.1',
      allowPortZero: true,
      startupDelayMs: 5_000,
      discoveryWaitMs: 0
    })
    manager.bindHostAdapter(adapter)
    activeManagers.push(manager)

    return { manager, adapter, localPlugins, notifications, installedLocalPaths }
  }

  it('rejects mismatched passphrase and transfers local private plugin packages over LAN on confirmation', async () => {
    const privateZipPath = path.join(tempDir, 'corp-tool.zip')
    const zip = new AdmZip()
    zip.addFile(
      'plugin.json',
      Buffer.from(
        JSON.stringify({
          name: 'corp-tool',
          title: '公司内网小工具',
          version: '1.2.0',
          main: 'index.html',
          features: [{ code: 'corp', explain: 'corp', cmds: ['corp'] }]
        })
      )
    )
    zip.addFile('index.html', Buffer.from('<html><body>corp</body></html>'))
    zip.writeZip(privateZipPath)

    const pcA = createNode('PC-A', [
      {
        name: 'market-tool',
        title: '市场工具',
        version: '2.0.0',
        path: '/a/market-tool',
        installedFrom: 'market'
      }
    ])
    const snapA = await pcA.manager.updateConfig({
      enabled: true,
      syncPassphrase: 'OFFICE-9527',
      port: 0,
      enableDiscovery: false
    })
    expect(snapA.serverRunning).toBe(true)
    expect(snapA.listeningPort).toBeGreaterThan(0)
    expect(snapA.config.intervalMinutes).toBe(DEFAULT_PLUGIN_SYNC_INTERVAL_MINUTES)

    // A 电脑新装一个本地私有插件，应自动更新对外清单并缓存安装包。
    const corpPlugin: SyncableLocalPlugin = {
      name: 'corp-tool',
      title: '公司内网小工具',
      version: '1.2.0',
      path: '/a/corp-tool',
      installedFrom: 'local'
    }
    pcA.localPlugins.push(corpPlugin)
    await pcA.manager.onLocalPluginUpserted(corpPlugin, privateZipPath)
    const snapAAfterAdd = await pcA.manager.getSnapshot()
    expect(snapAAfterAdd.localPluginCount).toBe(2)
    expect(snapAAfterAdd.manifestRevision).toBeGreaterThan(snapA.manifestRevision)

    // 错口令的 PC-Wrong 无法读取 PC-A 的插件清单。
    const pcWrong = createNode('PC-Wrong', [])
    const wrongSnap = await pcWrong.manager.updateConfig({
      enabled: true,
      syncPassphrase: 'WRONG-CODE',
      port: 0,
      enableDiscovery: false,
      manualPeers: [`127.0.0.1:${snapA.listeningPort}`]
    })
    expect(wrongSnap.peers[0]?.online).toBe(false)
    expect(wrongSnap.peers[0]?.lastError).toContain('同步口令不匹配')
    expect(wrongSnap.pendingChanges).toHaveLength(0)

    // 同口令的 PC-B 仅在确认后才同步：市场插件走市场，本地私有插件直接走局域网传输。
    const pcB = createNode('PC-B', [
      {
        name: 'only-b-plugin',
        title: '仅在 B 电脑',
        version: '1.0.0',
        path: '/b/only-b-plugin',
        installedFrom: 'market'
      }
    ])
    const snapB = await pcB.manager.updateConfig({
      enabled: true,
      syncPassphrase: 'OFFICE-9527',
      port: 0,
      enableDiscovery: false,
      manualPeers: [`127.0.0.1:${snapA.listeningPort}`]
    })
    expect(snapB.peers[0]?.online).toBe(true)
    expect(
      snapB.pendingChanges.map((item) => `${item.action}:${item.name}:${item.source}`)
    ).toEqual(['install:corp-tool:local', 'install:market-tool:market'])
    expect(pcB.adapter.installFromMarket).not.toHaveBeenCalled()
    expect(pcB.adapter.installFromPath).not.toHaveBeenCalled()

    // 确认同步所选后：分别通过市场与局域网直传完成安装。
    const applyResult = await pcB.manager.applySelectedChanges({
      installNames: ['corp-tool', 'market-tool'],
      upgradeNames: []
    })
    expect(applyResult.success).toBe(true)
    expect(applyResult.appliedCount).toBe(2)
    expect(pcB.adapter.installFromMarket).toHaveBeenCalledWith('market-tool')
    expect(pcB.adapter.installFromPath).toHaveBeenCalledTimes(1)
    expect(applyResult.snapshot.pendingChanges).toHaveLength(0)
    // B 电脑原本独有的插件完整保留。
    expect(pcB.localPlugins.some((item) => item.name === 'only-b-plugin')).toBe(true)

    // A 电脑移除 market-tool 后自动更新对外清单，B 电脑再次检查不提示卸载。
    pcA.localPlugins.splice(0, 1)
    await pcA.manager.onLocalPluginRemoved('market-tool')
    const snapBAfterARemove = await pcB.manager.checkNow(false)
    expect(snapBAfterARemove.pendingChanges).toHaveLength(0)
  })

  it('polls peers every 15 minutes and notifies once per diff fingerprint without auto-installing', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date']
    })

    const pcA = createNode('PC-A', [
      {
        name: 'alpha',
        title: 'Alpha',
        version: '1.0.0',
        path: '/a/alpha',
        installedFrom: 'market'
      }
    ])
    const snapA = await pcA.manager.updateConfig({
      enabled: true,
      syncPassphrase: 'POLL-15M',
      port: 0,
      enableDiscovery: false
    })

    const pcB = createNode('PC-B', [])
    await pcB.manager.updateConfig({
      enabled: true,
      syncPassphrase: 'POLL-15M',
      port: 0,
      enableDiscovery: false,
      manualPeers: [`127.0.0.1:${snapA.listeningPort}`]
    })

    const openPage = vi.fn()
    pcB.manager.start(openPage)

    // 启动检查触发一次通知，不自动安装。
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => {
      expect(pcB.notifications).toHaveLength(1)
    })
    expect(pcB.adapter.installFromMarket).not.toHaveBeenCalled()

    // 15 分钟定时到达：变更指纹未变，不重复弹窗。
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
    await pcB.manager.getSnapshot()
    expect(pcB.notifications).toHaveLength(1)

    // A 电脑更新 alpha 到 2.0.0 后，下一次 15 分钟检查再次提醒。
    pcA.localPlugins[0] = { ...pcA.localPlugins[0], version: '2.0.0' }
    await pcA.manager.onLocalPluginUpserted(pcA.localPlugins[0])

    await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
    await vi.waitFor(() => {
      expect(pcB.notifications).toHaveLength(2)
    })
    expect(pcB.adapter.installFromMarket).not.toHaveBeenCalled()

    pcB.notifications[1].onClick()
    expect(openPage).toHaveBeenCalledTimes(1)
  })
})
