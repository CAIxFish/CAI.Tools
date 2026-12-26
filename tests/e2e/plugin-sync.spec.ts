import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import {
  PLUGIN_SYNC_MANIFEST_FORMAT,
  PLUGIN_SYNC_MANIFEST_SCHEMA_VERSION
} from '../../src/shared/pluginSync'

const projectRoot = path.resolve(__dirname, '../..')

/**
 * 在匹配 URL 的真实插件视图内执行受控脚本。
 * @param application 隔离 Electron 实例。
 * @param fragment 插件 URL 特征。
 * @param script 页面脚本。
 * @returns 页面脚本的执行结果。
 */
async function inPlugin(
  application: ElectronApplication,
  fragment: string,
  script: string
): Promise<any> {
  return application.evaluate(
    async ({ webContents }, input) => {
      const contents = webContents
        .getAllWebContents()
        .find((item) => item.getURL().includes(input.fragment))
      if (!contents) return null
      return contents.executeJavaScript(input.script)
    },
    { fragment, script }
  )
}

/**
 * 启动一个遵循局域网插件互联 HTTP 协议的模拟对端设备（PC-A），用于 E2E 验证鉴权与本地包直传。
 * @param root 当前用例临时目录。
 * @param passphrase 共享同步口令。
 * @returns 启动后的模拟对端端口、插件名与关闭函数。
 */
async function startSimulatedLanPeer(
  root: string,
  passphrase: string
): Promise<{
  pluginName: string
  port: number
  stop: () => Promise<void>
}> {
  const pluginName = 'lan-demo-plugin'
  const zipPath = path.join(root, `${pluginName}.zip`)
  const zip = new AdmZip()
  zip.addFile(
    'plugin.json',
    Buffer.from(
      JSON.stringify({
        name: pluginName,
        title: '局域网直传插件',
        version: '1.0.0',
        description: '验证局域网互联同步确认与本地安装包直传',
        main: 'index.html',
        logo: 'logo.png',
        features: [{ code: 'lan-demo', explain: '局域网演示', cmds: ['局域网演示'] }]
      })
    )
  )
  zip.addFile(
    'index.html',
    Buffer.from('<!doctype html><html><body><main>LAN Sync Demo</main></body></html>')
  )
  zip.addLocalFile(path.join(projectRoot, 'resources/icons/icon.png'), '', 'logo.png')
  zip.writeZip(zipPath)

  const expectedToken = crypto
    .createHash('sha256')
    .update(`cai-tools-lan-auth:${passphrase.trim()}`)
    .digest('hex')

  const manifestBody = JSON.stringify({
    format: PLUGIN_SYNC_MANIFEST_FORMAT,
    schemaVersion: PLUGIN_SYNC_MANIFEST_SCHEMA_VERSION,
    deviceId: 'simulated-pc-a',
    deviceName: '公司台式机-A',
    revision: 1,
    updatedAt: '2026-12-25T08:00:00.000Z',
    plugins: [
      {
        name: pluginName,
        title: '局域网直传插件',
        version: '1.0.0',
        source: 'local',
        hasLanPackage: true,
        sourceType: 'open_source',
        updatedAt: '2026-12-25T08:00:00.000Z'
      }
    ]
  })

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }

    if (req.url === '/api/plugin-sync/manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(manifestBody)
      return
    }

    if (req.url === `/api/plugin-sync/package/${encodeURIComponent(pluginName)}`) {
      const stat = fsSync.statSync(zipPath)
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(stat.size),
        'X-Plugin-Package-Ext': '.zip'
      })
      fsSync.createReadStream(zipPath).pipe(res)
      return
    }

    res.writeHead(404)
    res.end()
  })

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      const addr = server.address()
      resolve(typeof addr === 'object' && addr ? addr.port : 0)
    })
  })

  return {
    pluginName,
    port,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('局域网插件互联：检测对端新增不自动安装，确认后直传安装且不移除本机插件', async ({
  browserName: _browserName
}, testInfo) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-lan-sync-e2e-'))
  const dataRoot = path.join(root, 'data')
  const legacyRoot = path.join(root, 'legacy')
  await fs.mkdir(legacyRoot, { recursive: true })

  const passphrase = 'LAN-SYNC-E2E'
  const peerA = await startSimulatedLanPeer(root, passphrase)
  let application: ElectronApplication | undefined

  try {
    application = await electron.launch({
      args: [projectRoot],
      cwd: projectRoot,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter((entry): entry is [string, string] =>
            Boolean(entry[1])
          )
        ),
        ZTOOLS_E2E: '1',
        ZTOOLS_DATA_ROOT: dataRoot,
        ZTOOLS_LEGACY_USER_DATA_PATH: legacyRoot,
        ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
      }
    })

    const page = await application.firstWindow()
    await expect(page.locator('.search-input')).toBeVisible()
    await page.locator('.search-input').fill('已安装插件')
    await page.locator('.app-item, .list-item').filter({ hasText: '已安装插件' }).first().click()

    /**
     * 在设置插件视图内执行脚本。
     * @param script 受控脚本。
     * @returns 脚本返回值。
     */
    const settings = (script: string): Promise<any> =>
      inPlugin(application!, '127.0.0.1:15177', script)

    await expect.poll(() => settings('document.body.innerText')).toContain('插件同步')

    // 启用局域网互联并添加模拟的 PC-A 地址（使用空闲端口，不干扰宿主机网络）。
    const configured = await settings(
      `window.ztools.internal.pluginSyncUpdateConfig(${JSON.stringify({
        enabled: true,
        deviceName: '笔记本-B',
        syncPassphrase: passphrase,
        enableDiscovery: false,
        manualPeers: [`127.0.0.1:${peerA.port}`]
      })})`
    )
    expect(configured.config.intervalMinutes).toBe(15)
    expect(configured.serverRunning).toBe(true)
    expect(configured.peers).toHaveLength(1)
    expect(configured.peers[0]).toMatchObject({
      deviceName: '公司台式机-A',
      online: true
    })
    expect(configured.pendingChanges).toHaveLength(1)
    expect(configured.pendingChanges[0]).toMatchObject({
      action: 'install',
      name: peerA.pluginName,
      source: 'local',
      canApply: true
    })

    // 未经用户确认前，绝不自动安装。
    const pluginsBeforeConfirm = await settings('window.ztools.internal.getPlugins()')
    expect(pluginsBeforeConfirm.some((item: any) => item.name === peerA.pluginName)).toBe(false)

    // 页面横幅出现待确认提醒，点击打开局域网同步确认面板。
    await expect
      .poll(() => settings('document.body.innerText'))
      .toContain('检测到局域网设备有 1 项插件可同步')
    await settings(`document.querySelector('.btn-sync')?.click(); true`)
    await expect.poll(() => settings('document.body.innerText')).toContain('局域网插件互联')
    await expect.poll(() => settings('document.body.innerText')).toContain('公司台式机-A')
    await expect.poll(() => settings('document.body.innerText')).toContain('局域网直传插件')
    await expect.poll(() => settings('document.body.innerText')).toContain('确认同步所选 (1)')

    // 等待侧滑面板过渡动画静止后再截取插件视图当前可见区域。
    await expect
      .poll(() =>
        settings(
          `(() => { const el = document.querySelector('.detail-panel'); return el ? getComputedStyle(el).transform : ''; })()`
        )
      )
      .toBe('none')

    const screenshot = await application.evaluate(async ({ webContents }) =>
      (
        await webContents
          .getAllWebContents()
          .find((item) => item.getURL().startsWith('http://127.0.0.1:15177'))!
          .capturePage()
      )
        .toPNG()
        .toString('base64')
    )
    await fs.writeFile(
      testInfo.outputPath('plugin-sync-lan-panel.png'),
      Buffer.from(screenshot, 'base64')
    )

    // 用户点击「确认同步所选 (1)」后，真实通过局域网 HTTP 拉取 .zip 并完成安装。
    await settings(
      `[...document.querySelectorAll('button')].find(btn => btn.textContent?.includes('确认同步所选'))?.click(); true`
    )
    await expect
      .poll(async () => {
        const list = await settings('window.ztools.internal.getPlugins()')
        return list.some((item: any) => item.name === peerA.pluginName)
      })
      .toBe(true)
    await expect
      .poll(() => settings('document.body.innerText'))
      .toContain('当前没有待确认的新增或更新插件')

    // 卸载插件后本机对外清单自动更新（localPluginCount 归零）。
    const installedList = await settings('window.ztools.internal.getPlugins()')
    const installedPlugin = installedList.find((item: any) => item.name === peerA.pluginName)
    expect(installedPlugin?.path).toBeTruthy()
    const deleteResult = await settings(
      `window.ztools.internal.deletePlugin(${JSON.stringify(installedPlugin.path)}, { deleteData: true })`
    )
    expect(deleteResult.success).toBe(true)

    await expect
      .poll(async () => {
        const snap = await settings('window.ztools.internal.pluginSyncGetSnapshot()')
        return snap.localPluginCount
      })
      .toBe(0)
  } finally {
    await application?.close().catch(() => undefined)
    await peerA.stop().catch(() => undefined)
    await fs.rm(root, { recursive: true, force: true })
  }
})
