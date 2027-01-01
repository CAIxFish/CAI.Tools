import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { open } from 'lmdb'
import {
  createKeyCheck,
  generateVaultKey,
  wrapVaultKeyWithPassword
} from '../../src/main/core/passwordVault/crypto'
import { HOST_STORAGE_KEYS, toHostDocId } from '../../src/shared/storageKeys'

const projectRoot = path.resolve(__dirname, '../..')
const pluginEntry = '/password-vault/public/index.html'

/**
 * 在密码箱插件 WebContentsView 中执行脚本。
 * @param app 隔离 Electron 实例。
 * @param script 页面脚本。
 * @returns 脚本返回值，视图未就绪时返回 null。
 */
async function inVault<T>(app: ElectronApplication, script: string): Promise<T | null> {
  return app.evaluate(
    async ({ webContents }, { entry, script }) => {
      const view = webContents
        .getAllWebContents()
        .find((item) => !item.isDestroyed() && item.getURL().includes(entry))
      if (!view || view.isLoading()) return null
      return view.executeJavaScript(script)
    },
    { entry: pluginEntry, script }
  )
}

/**
 * 在密码箱插件视图中填写表单控件并派发对应的输入或选择事件。
 * @param app 隔离 Electron 实例。
 * @param selector 输入框选择器。
 * @param value 输入值。
 * @returns 写入完成的 Promise。
 */
async function fillVaultInput(
  app: ElectronApplication,
  selector: string,
  value: string
): Promise<void> {
  await expect
    .poll(() =>
      inVault(
        app,
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el || el.offsetParent === null) return false;
          el.value = ${JSON.stringify(value)};
          const eventType = el instanceof HTMLSelectElement ? 'change' : 'input';
          el.dispatchEvent(new Event(eventType, { bubbles: true }));
          return true;
        })()`
      )
    )
    .toBe(true)
}

/**
 * 点击密码箱插件视图中可见且可用的按钮。
 * @param app 隔离 Electron 实例。
 * @param selector 按钮选择器。
 * @returns 点击完成的 Promise。
 */
async function clickVault(app: ElectronApplication, selector: string): Promise<void> {
  await expect
    .poll(() =>
      inVault(
        app,
        `(() => {
          const btn = document.querySelector(${JSON.stringify(selector)});
          if (!btn || btn.offsetParent === null || btn.disabled) return false;
          btn.click();
          return true;
        })()`
      )
    )
    .toBe(true)
}

/**
 * 为隔离 Electron 进程提供合成剪贴板读值。
 * @param app 隔离 Electron 实例。
 * @param text 本次导入的测试文本。
 * @returns 读值替身配置完成后的 Promise。
 */
async function setVaultClipboardFixture(app: ElectronApplication, text: string): Promise<void> {
  await app.evaluate(({ clipboard }, fixture) => {
    /**
     * 返回合成输入，避免访问系统剪贴板中的用户数据。
     * @returns 当前测试剪贴板文本。
     */
    const readFixture = (): string => fixture
    clipboard.readText = readFixture
  }, text)
}

/**
 * 关闭本用例启动的 Electron，防止调试连接在失败后阻塞测试进程清理。
 * @param application 使用隔离数据目录的测试应用。
 * @returns 关闭事件或有界清理结束后的 Promise。
 */
async function closeVaultTestApp(application: ElectronApplication): Promise<void> {
  const process = application.process()
  const closed = application.waitForEvent('close', { timeout: 10_000 })
  // 让主进程先返回调试请求，再退出窗口和插件视图。
  void application
    .evaluate(({ app }) => {
      setImmediate(() => app.exit(0))
    })
    .catch(() => {})
  try {
    await closed
  } catch {
    if (process.exitCode === null) process.kill()
  }
}

/**
 * 截取密码箱插件 WebContentsView 当前可见区域截图到 test-results/playwright。
 * @param app 隔离 Electron 实例。
 * @param filePath 输出图片路径。
 * @returns 截图写入完成后的 Promise。
 */
async function captureVaultView(app: ElectronApplication, filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  // 失去前台时 Chromium 会暂停插件视图绘制；先聚焦宿主窗口并等待两帧渲染。
  await app.evaluate(({ BrowserWindow }, entry) => {
    const owner = BrowserWindow.getAllWindows().find((win) =>
      win.contentView.children.some((child) => {
        const candidate = child as typeof child & { webContents?: { getURL: () => string } }
        return candidate.webContents?.getURL().includes(entry)
      })
    )
    if (!owner) throw new Error('密码箱视图已离开测试窗口')
    owner.show()
    owner.focus()
  }, pluginEntry)
  await expect.poll(() => inVault(app, 'document.visibilityState')).toBe('visible')
  await inVault(
    app,
    'Promise.allSettled(document.getAnimations({ subtree: true }).map((a) => a.finished)).then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))'
  )
  const base64 = await app.evaluate(async ({ webContents }, entry) => {
    const view = webContents.getAllWebContents().find((item) => item.getURL().includes(entry))
    if (!view) throw new Error('密码箱视图未挂载')
    const image = await view.capturePage()
    return image.toPNG().toString('base64')
  }, pluginEntry)
  await fs.writeFile(filePath, Buffer.from(base64, 'base64'))
}

test('文件加密与解密使用独立文件密码，并保留原文件' /**
 * 通过密码箱的真实页面和主进程执行一次完整文件往返。
 * @returns 文件校验和测试环境清理后的 Promise。
 */, async () => {
  const info = test.info()
  const root = info.outputPath('isolated-file-encryption')
  const legacy = path.join(root, 'legacy')
  await fs.mkdir(legacy, { recursive: true })
  const source = path.join(root, '测试文件.bin')
  const encrypted = path.join(root, '加密副本.cai-enc')
  const restored = path.join(root, '解密结果.bin')
  const payload = Buffer.from([0, 1, 73, 255, 28, 2])
  await fs.writeFile(source, payload)

  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: {
      ...process.env,
      ZTOOLS_DATA_ROOT: path.join(root, 'data'),
      ZTOOLS_LEGACY_USER_DATA_PATH: legacy,
      ZTOOLS_E2E: '1',
      ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
    }
  })
  try {
    // 由测试替代系统对话框，其余读盘、加解密、校验和保存均走实际应用。
    await app.evaluate(
      /**
       * 为原生文件打开与保存提供测试路径。
       * @param electronApi Electron 主进程 API。
       * @param paths 隔离的输入和输出文件。
       * @returns 无返回值。
       */
      ({ dialog }, paths) => {
        const sources = [paths.source, paths.encrypted]
        const targets = [paths.encrypted, paths.restored, paths.restored]
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [sources.shift()!] })
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: targets.shift()! })
      },
      { source, encrypted, restored }
    )
    const host = await app.firstWindow()
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('密码箱')
    await host.locator('.app-item, .list-item').filter({ hasText: '密码箱' }).first().click()
    await fillVaultInput(app, '#setup-password', 'VaultFixtureMaster1!')
    await fillVaultInput(app, '#setup-confirm', 'VaultFixtureMaster1!')
    await clickVault(app, '#setup-submit')
    await clickVault(app, '#file-encryption-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-dialog").open'))
      .toBe(true)
    await clickVault(app, '#file-encryption-choose')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-name").textContent'))
      .toBe('测试文件.bin')
    await captureVaultView(app, info.outputPath('password-vault-file-encryption.png'))

    const password = '独立的文件密码 Fixture 2026'
    await fillVaultInput(app, '#file-encryption-password', password)
    await fillVaultInput(app, '#file-encryption-confirm', password)
    await clickVault(app, '#file-encryption-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-message").textContent'))
      .toContain('已保存加密副本')
    expect(await fs.readFile(source)).toEqual(payload)
    expect(await fs.readFile(encrypted)).not.toEqual(payload)
    expect(await inVault(app, 'document.querySelector("#file-encryption-password").value')).toBe('')

    await fillVaultInput(app, '#file-encryption-mode', 'decrypt')
    await clickVault(app, '#file-encryption-choose')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-name").textContent'))
      .toBe('加密副本.cai-enc')
    await fillVaultInput(app, '#file-encryption-password', 'wrong-fixture-password')
    await clickVault(app, '#file-encryption-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-message").textContent'))
      .toContain('文件密码不正确')
    await expect(fs.stat(restored)).rejects.toMatchObject({ code: 'ENOENT' })

    await fillVaultInput(app, '#file-encryption-password', password)
    await clickVault(app, '#file-encryption-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-message").textContent'))
      .toContain('已保存解密文件')
    expect(await fs.readFile(restored)).toEqual(payload)
  } finally {
    await closeVaultTestApp(app)
  }
})

test('文件加密支持自动生成密码与自动添加密码项到密码箱', /**
 * 验证自动生成密码、重新生成、自动添加密码项、显式查看并使用该密码解密以及手动模式不自动入库的完整链路。
 * @returns 校验及隔离环境清理后的 Promise。
 */ async () => {
  const info = test.info()
  const root = info.outputPath('isolated-file-encryption-auto')
  const legacy = path.join(root, 'legacy')
  await fs.mkdir(legacy, { recursive: true })
  const source = path.join(root, '自动密钥测试.bin')
  const encryptedAuto = path.join(root, '自动加密副本.cai-enc')
  const restoredAuto = path.join(root, '自动解密结果.bin')
  const encryptedManual = path.join(root, '手动加密副本.cai-enc')
  const payload = Buffer.from([11, 22, 33, 44, 55, 66, 77, 88])
  await fs.writeFile(source, payload)

  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: {
      ...process.env,
      ZTOOLS_DATA_ROOT: path.join(root, 'data'),
      ZTOOLS_LEGACY_USER_DATA_PATH: legacy,
      ZTOOLS_E2E: '1',
      ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
    }
  })
  try {
    await app.evaluate(
      /**
       * 按测试步骤顺序提供隔离文件选择器路径。
       * @param electronApi Electron 主进程 API。
       * @param paths 测试源路径与输出路径集合。
       * @returns 无返回值。
       */
      ({ dialog }, paths) => {
        const sources = [paths.source, paths.encryptedAuto, paths.source]
        const targets = [paths.encryptedAuto, paths.restoredAuto, paths.encryptedManual]
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [sources.shift()!] })
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: targets.shift()! })
      },
      { source, encryptedAuto, restoredAuto, encryptedManual }
    )
    const host = await app.firstWindow()
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('密码箱')
    await host.locator('.app-item, .list-item').filter({ hasText: '密码箱' }).first().click()
    await fillVaultInput(app, '#setup-password', 'VaultFixtureMaster1!')
    await fillVaultInput(app, '#setup-confirm', 'VaultFixtureMaster1!')
    await clickVault(app, '#setup-submit')

    // 打开文件加密弹窗并选择源文件。
    await clickVault(app, '#file-encryption-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-dialog").open'))
      .toBe(true)
    await clickVault(app, '#file-encryption-choose')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-name").textContent'))
      .toBe('自动密钥测试.bin')

    // 切换到自动生成密码：自动填入 >= 12 位随机密码、明文显示并隐藏确认密码框。
    await clickVault(app, '#file-encryption-password-auto')
    await expect
      .poll(() =>
        inVault(app, 'document.querySelector("#file-encryption-password").value.length >= 12')
      )
      .toBe(true)
    expect(await inVault(app, 'document.querySelector("#file-encryption-password").type')).toBe(
      'text'
    )
    expect(
      await inVault(app, 'document.querySelector("#file-encryption-confirm-field").hidden')
    ).toBe(true)
    const firstPassword = await inVault<string>(
      app,
      'document.querySelector("#file-encryption-password").value'
    )

    // 点击重新生成应替换为新的随机密码。
    await clickVault(app, '#file-encryption-regenerate')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-password").value'))
      .not.toBe(firstPassword)
    const generatedPassword = (await inVault<string>(
      app,
      'document.querySelector("#file-encryption-password").value'
    ))!
    expect(Array.from(generatedPassword).length).toBeGreaterThanOrEqual(12)

    // 勾选“加密后自动添加密码项到密码箱”并提交加密。
    await clickVault(app, '#file-encryption-save-item')
    expect(await inVault(app, 'document.querySelector("#file-encryption-save-item").checked')).toBe(
      true
    )
    await captureVaultView(app, info.outputPath('password-vault-file-encryption-auto.png'))
    await clickVault(app, '#file-encryption-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-message").textContent'))
      .toContain('并已自动添加密码项')
    expect(await fs.readFile(encryptedAuto)).not.toEqual(payload)

    // 关闭弹窗后，密码箱列表应已自动包含该条目，且明文密码与生成值一致。
    await clickVault(app, '[data-close-dialog="file-encryption-dialog"]')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#vault-count-badge").textContent'))
      .toBe('1')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#item-list").textContent'))
      .toContain('文件加密：自动加密副本.cai-enc')
    await clickVault(app, '#detail-reveal-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-password").textContent'))
      .toBe(generatedPassword)
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-reveal-hint").textContent'))
      .toContain('后自动隐藏')
    const layoutMetrics = await inVault<{
      fieldsWidth: number
      rowWidth: number
      passwordWidth: number
      passwordHeight: number
      overlapsHint: boolean
      overlapsRevealBtn: boolean
    }>(
      app,
      `(() => {
        const fields = document.querySelector('.detail-fields').getBoundingClientRect();
        const row = document.querySelector('#detail-password-row').getBoundingClientRect();
        const pwd = document.querySelector('#detail-password').getBoundingClientRect();
        const hint = document.querySelector('#detail-reveal-hint').getBoundingClientRect();
        const btn = document.querySelector('#detail-reveal-btn').getBoundingClientRect();
        const overlaps = (a, b) =>
          a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
        return {
          fieldsWidth: fields.width,
          rowWidth: row.width,
          passwordWidth: pwd.width,
          passwordHeight: pwd.height,
          overlapsHint: overlaps(pwd, hint),
          overlapsRevealBtn: overlaps(pwd, btn)
        };
      })()`
    )
    expect(layoutMetrics).not.toBeNull()
    expect(layoutMetrics!.rowWidth).toBeGreaterThanOrEqual(layoutMetrics!.fieldsWidth - 2)
    expect(layoutMetrics!.passwordWidth).toBeGreaterThanOrEqual(150)
    expect(layoutMetrics!.passwordHeight).toBeLessThanOrEqual(60)
    expect(layoutMetrics!.overlapsHint).toBe(false)
    expect(layoutMetrics!.overlapsRevealBtn).toBe(false)
    await captureVaultView(app, info.outputPath('password-vault-detail-revealed.png'))

    // 使用该保存的密码解密刚才生成的加密副本，确认字节完全还原。
    await clickVault(app, '#file-encryption-btn')
    await fillVaultInput(app, '#file-encryption-mode', 'decrypt')
    await clickVault(app, '#file-encryption-choose')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-name").textContent'))
      .toBe('自动加密副本.cai-enc')
    await fillVaultInput(app, '#file-encryption-password', generatedPassword)
    await clickVault(app, '#file-encryption-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-message").textContent'))
      .toContain('已保存解密文件')
    expect(await fs.readFile(restoredAuto)).toEqual(payload)

    // 切回手动加密且不勾选自动添加密码项，应保留原条目总数 1。
    await fillVaultInput(app, '#file-encryption-mode', 'encrypt')
    expect(
      await inVault(app, 'document.querySelector("#file-encryption-password-manual").checked')
    ).toBe(true)
    expect(await inVault(app, 'document.querySelector("#file-encryption-save-item").checked')).toBe(
      false
    )
    await clickVault(app, '#file-encryption-choose')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-name").textContent'))
      .toBe('自动密钥测试.bin')
    const manualPassword = 'ManualFilePassword2026!'
    await fillVaultInput(app, '#file-encryption-password', manualPassword)
    await fillVaultInput(app, '#file-encryption-confirm', manualPassword)
    await clickVault(app, '#file-encryption-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-message").textContent'))
      .toContain('已保存加密副本')
    expect(await fs.readFile(encryptedManual)).not.toEqual(payload)
    expect(await inVault(app, 'document.querySelector("#vault-count-badge").textContent')).toBe('1')
  } finally {
    await closeVaultTestApp(app)
  }
})

test('解密文件支持从密码箱直接导入、最近文件快捷打开与 CodeMirror 内存编辑搜索回写', /**
 * 验证从密码箱直接导入密钥解密、最近加密/解密文件快捷选中与模式恢复、CodeMirror 6 内存模式搜索替换、原位保存及未保存修改放弃确认。
 * @returns 校验及隔离环境清理后的 Promise。
 */ async () => {
  const info = test.info()
  const root = info.outputPath('isolated-file-decrypt-vault-memory')
  const legacy = path.join(root, 'legacy')
  const workDir = path.join(root, 'files')
  await Promise.all([fs.mkdir(legacy, { recursive: true }), fs.mkdir(workDir, { recursive: true })])
  const source = path.join(workDir, 'secrets.json')
  const encrypted = path.join(workDir, 'secrets.json.cai-enc')
  const restored = path.join(workDir, 'secrets-restored.json')
  const initialContent =
    '{\n  "token": "v1-initial",\n  "backupToken": "v1-initial",\n  "note": "本地密钥"\n}\n'
  const replacedContent =
    '{\n  "token": "v2-rotated",\n  "backupToken": "v2-rotated",\n  "note": "本地密钥"\n}\n'
  const editedContent =
    '{\n  "token": "v3-edited-in-memory",\n  "backupToken": "v2-rotated",\n  "note": "已内存修改回写"\n}\n'
  await fs.writeFile(source, initialContent, 'utf8')

  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: {
      ...process.env,
      ZTOOLS_DATA_ROOT: path.join(root, 'data'),
      ZTOOLS_LEGACY_USER_DATA_PATH: legacy,
      ZTOOLS_E2E: '1',
      ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
    }
  })
  try {
    await app.evaluate(
      /**
       * 按步骤提供加密、磁盘解密测试路径，并监听密码箱视图是否存在 CSP 报错。
       * @param electronApi Electron 主进程 API。
       * @param paths 测试源路径与输出路径。
       * @returns 无返回值。
       */
      ({ dialog, app: electronApp }, paths) => {
        const sources = [paths.source, paths.encrypted]
        const targets = [paths.encrypted, paths.restored]
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [sources.shift()!] })
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: targets.shift()! })

        const cspErrors: string[] = []
        ;(globalThis as Record<string, unknown>).__vaultCspErrors = cspErrors
        electronApp.on('web-contents-created', (_event, contents) => {
          contents.on('console-message', (_e, _level, message, line, sourceId) => {
            if (
              contents.getURL().includes('/password-vault/public/index.html') &&
              !sourceId.startsWith('node:electron/') &&
              /Content Security Policy/i.test(message)
            ) {
              cspErrors.push(`${sourceId}:${line} ${message}`)
            }
          })
        })
      },
      { source, encrypted, restored }
    )

    const host = await app.firstWindow()
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('密码箱')
    await host.locator('.app-item, .list-item').filter({ hasText: '密码箱' }).first().click()
    await fillVaultInput(app, '#setup-password', 'VaultFixtureMaster1!')
    await fillVaultInput(app, '#setup-confirm', 'VaultFixtureMaster1!')
    await clickVault(app, '#setup-submit')

    // 1. 先用自动生成密码 + 自动添加密码项生成 secrets.json.cai-enc，再删除明文源文件。
    await clickVault(app, '#file-encryption-btn')
    await clickVault(app, '#file-encryption-choose')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-name").textContent'))
      .toBe('secrets.json')
    await clickVault(app, '#file-encryption-password-auto')
    await expect
      .poll(() =>
        inVault(app, 'document.querySelector("#file-encryption-password").value.length >= 12')
      )
      .toBe(true)
    await clickVault(app, '#file-encryption-save-item')
    await clickVault(app, '#file-encryption-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-message").textContent'))
      .toContain('并已自动添加密码项')
    await fs.rm(source)
    const encryptedBeforeEdit = await fs.readFile(encrypted)

    // 2. 切到解密模式，验证刚加密的新文件已出现在最近文件列表，并测试手动选择解密到磁盘。
    await clickVault(app, '#file-encryption-tab-decrypt')
    await expect
      .poll(() =>
        inVault(
          app,
          'document.querySelector("#file-encryption-recent-list .recent-file-name")?.textContent'
        )
      )
      .toBe('secrets.json.cai-enc')
    await captureVaultView(app, info.outputPath('password-vault-recent-files.png'))

    await clickVault(app, '#file-encryption-choose')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-name").textContent'))
      .toBe('secrets.json.cai-enc')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-vault-suggest").hidden'))
      .toBe(false)
    await clickVault(app, '#file-encryption-vault-suggest-btn')
    expect(
      await inVault(app, 'document.querySelector("#file-encryption-password-field").hidden')
    ).toBe(true)
    expect(
      await inVault(app, 'document.querySelector("#file-encryption-vault-field").hidden')
    ).toBe(false)
    await clickVault(app, '#file-encryption-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-message").textContent'))
      .toContain('已保存解密文件')
    expect(await fs.readFile(restored, 'utf8')).toBe(initialContent)
    await fs.rm(restored)

    // 3. 通过点击最近文件直接装载并切到内存模式（不再弹出系统文件选择器），验证 CodeMirror 6 渲染、搜索替换与原位保存。
    await clickVault(app, '#file-encryption-recent-list .recent-file-item')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-name").textContent'))
      .toBe('secrets.json.cai-enc')
    expect(
      await inVault(app, 'document.querySelector("#file-encryption-decrypt-vault").checked')
    ).toBe(true)
    await clickVault(app, '#file-encryption-decrypt-memory')
    expect(
      await inVault(app, 'document.querySelector("#file-encryption-submit").textContent')
    ).toBe('解密并编辑')
    await clickVault(app, '#file-encryption-submit')

    await expect
      .poll(() => inVault(app, 'document.querySelector("#memory-editor-dialog").open'))
      .toBe(true)
    expect(await inVault(app, 'document.querySelector("#file-encryption-dialog").open')).toBe(false)
    expect(await inVault(app, 'document.querySelector("#memory-editor-lang-select").value')).toBe(
      'json'
    )
    expect(
      await inVault(
        app,
        'document.querySelector("#memory-editor-host").shadowRoot.querySelector(".cm-content").innerText'
      )
    ).toContain('v1-initial')
    // 确认工作目录下仅有原加密文件，没有落盘任何明文或临时文件。
    expect(await fs.readdir(workDir)).toEqual(['secrets.json.cai-enc'])

    // 验证内存编辑器查找与替换功能，并截取带搜索面板的界面。
    await clickVault(app, '#memory-editor-find-btn')
    await expect
      .poll(() =>
        inVault(
          app,
          'Boolean(document.querySelector("#memory-editor-host").shadowRoot.querySelector(".cm-search input[name=\'search\']"))'
        )
      )
      .toBe(true)
    await inVault(
      app,
      `(() => {
        const sr = document.querySelector('#memory-editor-host').shadowRoot;
        const input = sr.querySelector(".cm-search input[name='search']");
        input.value = 'v1-initial';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`
    )
    await expect
      .poll(() => inVault(app, 'document.querySelector("#memory-editor-search-count").textContent'))
      .toContain('2')
    await captureVaultView(app, info.outputPath('password-vault-memory-editor.png'))

    await inVault(
      app,
      `(() => {
        const sr = document.querySelector('#memory-editor-host').shadowRoot;
        const replaceInput = sr.querySelector(".cm-search input[name='replace']");
        replaceInput.value = 'v2-rotated';
        replaceInput.dispatchEvent(new Event('input', { bubbles: true }));
        replaceInput.dispatchEvent(new Event('change', { bubbles: true }));
        sr.querySelector(".cm-search button[name='replaceAll']").click();
      })()`
    )
    await expect
      .poll(() => inVault(app, 'document.querySelector("#memory-editor-dirty").hidden'))
      .toBe(false)

    // 按 Esc 关闭搜索面板不应关闭内存编辑器弹窗。
    await inVault(
      app,
      `(() => {
        const sr = document.querySelector('#memory-editor-host').shadowRoot;
        const input = sr.querySelector(".cm-search input[name='search']");
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      })()`
    )
    expect(await inVault(app, 'document.querySelector("#memory-editor-dialog").open')).toBe(true)
    expect(
      await inVault(app, 'document.querySelector("#memory-editor-host").dataset.searchOpen')
    ).toBe('false')

    // 点击「保存」保持窗口打开并清除脏标记，再继续修改后「保存并退出」。
    await clickVault(app, '#memory-editor-save-keep-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#memory-editor-dirty").hidden'))
      .toBe(true)
    expect(await inVault(app, 'document.querySelector("#memory-editor-dialog").open')).toBe(true)
    expect(
      await inVault(app, 'document.querySelector("#memory-editor-message").textContent')
    ).toContain('已重新加密回写原文件')

    // 通过原生选区与插入命令模拟用户继续编辑并保存退出。
    await app.evaluate(
      async ({ webContents }, { entry, nextText }) => {
        const view = webContents
          .getAllWebContents()
          .find((item) => !item.isDestroyed() && item.getURL().includes(entry))!
        await view.executeJavaScript(
          'document.querySelector("#memory-editor-host").shadowRoot.querySelector(".cm-content").focus()'
        )
        view.selectAll()
        await view.insertText(nextText)
      },
      { entry: pluginEntry, nextText: editedContent }
    )
    await expect
      .poll(() => inVault(app, 'document.querySelector("#memory-editor-dirty").hidden'))
      .toBe(false)
    await clickVault(app, '#memory-editor-save-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#memory-editor-dialog").open'))
      .toBe(false)

    const encryptedAfterEdit = await fs.readFile(encrypted)
    expect(encryptedAfterEdit.equals(encryptedBeforeEdit)).toBe(false)
    expect(await fs.readdir(workDir)).toEqual(['secrets.json.cai-enc'])

    // 4. 再次点击最近文件打开：应自动恢复内存模式与关联密码项，校验已保存内容与未保存取消二次确认。
    await clickVault(app, '#file-encryption-btn')
    await clickVault(app, '#file-encryption-tab-decrypt')
    await clickVault(app, '#file-encryption-recent-list .recent-file-item')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#file-encryption-name").textContent'))
      .toBe('secrets.json.cai-enc')
    expect(
      await inVault(app, 'document.querySelector("#file-encryption-decrypt-memory").checked')
    ).toBe(true)
    expect(
      await inVault(app, 'document.querySelector("#file-encryption-decrypt-vault").checked')
    ).toBe(true)
    await clickVault(app, '#file-encryption-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#memory-editor-dialog").open'))
      .toBe(true)
    const reopenedText = await inVault<string>(
      app,
      'document.querySelector("#memory-editor-host").shadowRoot.querySelector(".cm-content").innerText'
    )
    expect(reopenedText).toContain('v3-edited-in-memory')
    expect(reopenedText).toContain('已内存修改回写')
    expect(reopenedText).not.toContain('v1-initial')
    expect(replacedContent).toContain('v2-rotated')

    await app.evaluate(
      async ({ webContents }, { entry }) => {
        const view = webContents
          .getAllWebContents()
          .find((item) => !item.isDestroyed() && item.getURL().includes(entry))!
        await view.executeJavaScript(
          'document.querySelector("#memory-editor-host").shadowRoot.querySelector(".cm-content").focus()'
        )
        await view.insertText('unsaved-temp-change')
      },
      { entry: pluginEntry }
    )
    await clickVault(app, '#memory-editor-cancel-btn')
    // 第一次点击取消时应拦截关闭并提示「放弃修改」。
    expect(await inVault(app, 'document.querySelector("#memory-editor-dialog").open')).toBe(true)
    expect(await inVault(app, 'document.querySelector("#memory-editor-discard-btn").hidden')).toBe(
      false
    )
    await clickVault(app, '#memory-editor-discard-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#memory-editor-dialog").open'))
      .toBe(false)
    await expect
      .poll(() =>
        inVault(
          app,
          'document.querySelector("#memory-editor-host").shadowRoot.querySelector(".cm-editor") === null'
        )
      )
      .toBe(true)
    expect((await fs.readFile(encrypted)).equals(encryptedAfterEdit)).toBe(true)

    // 确认整个 CodeMirror 6 Shadow DOM 挂载与搜索交互未产生任何 CSP 报错。
    const cspErrors = await app.evaluate(
      () => (globalThis as Record<string, unknown>).__vaultCspErrors as string[]
    )
    expect(cspErrors).toEqual([])
  } finally {
    await closeVaultTestApp(app)
  }
})

test('旧主密码可以解锁，更新达标后移除提醒', /**
 * 验证旧密码箱通过真实页面和设备库完成改密。
 * @returns 迁移场景验证和测试实例清理后的 Promise。
 */ async () => {
  const root = test.info().outputPath('isolated-legacy-master-password')
  const device = path.join(root, 'lmdb', 'device')
  const legacy = path.join(root, 'legacy')
  const oldPassword = 'OldPass#1'
  const newPassword = 'vault fixture new phrase'
  await Promise.all([fs.mkdir(device, { recursive: true }), fs.mkdir(legacy, { recursive: true })])

  // 旧版配置没有密码规则状态，使用真实密钥槽重现升级前的数据。
  const vaultKey = generateVaultKey()
  const db = open({ path: device, maxDbs: 6, encoding: 'binary' })
  try {
    const data = {
      version: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      keyCheck: createKeyCheck(vaultKey),
      passwordSlot: await wrapVaultKeyWithPassword(vaultKey, oldPassword),
      windowsUnlockEnabled: true,
      windowsSlot: 'legacy-fixture-windows-key',
      settings: {
        autoLockMinutes: 5,
        lockOnHide: true,
        clipboardClearSeconds: 30,
        autoPromptWindowsUnlock: true
      }
    }
    const id = toHostDocId(HOST_STORAGE_KEYS.passwordVaultConfig)
    const rev = '1-e2e'
    const main = db.openDB({ name: 'main', encoding: 'string' })
    const meta = db.openDB({ name: 'meta', encoding: 'string' })
    await main.put(id, JSON.stringify({ _id: id, _rev: rev, data }))
    await meta.put(id, rev)
  } finally {
    vaultKey.fill(0)
    await db.close()
  }

  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: {
      ...process.env,
      ZTOOLS_DATA_ROOT: root,
      ZTOOLS_LEGACY_USER_DATA_PATH: legacy,
      ZTOOLS_E2E: '1',
      ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
    }
  })
  try {
    const host = await app.firstWindow()
    await host.locator('.search-input').fill('密码箱')
    await host.locator('.app-item, .list-item').filter({ hasText: '密码箱' }).first().click()
    await fillVaultInput(app, '#unlock-password', oldPassword)
    await clickVault(app, '#unlock-submit')
    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('当前主密码不足 15')

    await clickVault(app, '#master-password-update-btn')
    await expect.poll(() => inVault(app, 'document.activeElement?.id')).toBe('cp-current')
    await fillVaultInput(app, '#cp-current', oldPassword)
    await fillVaultInput(app, '#cp-new', newPassword)
    await fillVaultInput(app, '#cp-confirm', newPassword)
    await clickVault(app, '#change-password-form button[type="submit"]')
    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('主密码已更新')
    await clickVault(app, '#settings-dialog [data-close-dialog="settings-dialog"]')
    await clickVault(app, '#lock-now-btn')
    await fillVaultInput(app, '#unlock-password', newPassword)
    await clickVault(app, '#unlock-submit')
    await expect
      .poll(() => inVault(app, 'document.body.innerText'))
      .toContain('AES-256-GCM 本机加密')
    expect(await inVault(app, 'document.querySelector("#master-password-reminder").hidden')).toBe(
      true
    )
  } finally {
    await closeVaultTestApp(app)
  }

  // 退出后从设备库复核清理结果，确认迁移已写入磁盘。
  const persisted = open({ path: device, maxDbs: 6, encoding: 'binary', readOnly: true })
  try {
    const main = persisted.openDB({ name: 'main', encoding: 'string' })
    const id = toHostDocId(HOST_STORAGE_KEYS.passwordVaultConfig)
    const config = JSON.parse(main.get(id)!).data
    expect(config).not.toHaveProperty('windowsSlot')
    expect(config).not.toHaveProperty('windowsUnlockEnabled')
    expect(config.settings).not.toHaveProperty('autoPromptWindowsUnlock')
  } finally {
    await persisted.close()
  }
})

test('密码箱使用主密码解锁，并隔离未授权调用', async () => {
  const info = test.info()
  const root = info.outputPath('isolated-data')
  await Promise.all([
    fs.mkdir(root, { recursive: true }),
    fs.mkdir(path.join(root, 'legacy'), { recursive: true })
  ])

  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: {
      ...process.env,
      ZTOOLS_DATA_ROOT: root,
      ZTOOLS_LEGACY_USER_DATA_PATH: path.join(root, 'legacy'),
      ZTOOLS_E2E: '1',
      ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
    }
  })

  try {
    const host = await app.firstWindow()
    const mainWindow = await app.browserWindow(host)
    const mainId = await mainWindow.evaluate((win) => win.id)
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()

    // 未授权的渲染进程禁止访问密码箱 IPC 通道。
    const denied = await app.evaluate(async ({ BrowserWindow }) => {
      const unauthorized = new BrowserWindow({
        show: false,
        webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false }
      })
      try {
        await unauthorized.loadURL('about:blank')
        return await unauthorized.webContents.executeJavaScript(
          'require("electron").ipcRenderer.invoke("password-vault:invoke", "status", {}).catch(() => ({ success: false }))'
        )
      } finally {
        unauthorized.destroy()
      }
    })
    expect(denied).toMatchObject({ success: false })

    // 从主搜索栏打开密码箱内置插件。
    await search.fill('密码箱')
    const result = host.locator('.app-item, .list-item').filter({ hasText: '密码箱' }).first()
    await expect(result).toBeVisible()
    await result.click()

    // 等待首次初始化界面稳定渲染。
    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('创建你的密码箱')
    expect(await inVault(app, 'document.querySelector("#setup-enable-windows") === null')).toBe(
      true
    )

    await fillVaultInput(app, '#setup-password', 'TooShort#1')
    await fillVaultInput(app, '#setup-confirm', 'TooShort#1')
    await clickVault(app, '#setup-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#setup-error")?.textContent'))
      .toContain('主密码至少需要 15 个字符')

    await fillVaultInput(app, '#setup-password', 'MasterPass#2026')
    await fillVaultInput(app, '#setup-confirm', 'MasterPass#2026')
    await clickVault(app, '#setup-submit')

    // 进入已解锁工作台并新建一条密码记录。
    await expect
      .poll(() => inVault(app, 'document.body.innerText'))
      .toContain('AES-256-GCM 本机加密')
    await clickVault(app, '#new-item-btn')
    await fillVaultInput(app, '#item-title', 'GitHub 测试账号')
    await fillVaultInput(app, '#item-username', 'vault-tester@example.com')
    await fillVaultInput(app, '#item-password', 'GitHubSecret!888')
    await clickVault(app, '#item-submit-btn')

    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('GitHub 测试账号')
    await expect
      .poll(() => inVault(app, 'document.body.innerText'))
      .toContain('vault-tester@example.com')

    // 验证密码默认遮罩，点击显示后才展露明文，并启动自动隐藏倒计时，再次点击重新遮罩。
    expect(
      await inVault(app, 'document.querySelector("#detail-password")?.textContent')
    ).not.toContain('GitHubSecret!888')
    await clickVault(app, '#detail-reveal-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-password")?.textContent'))
      .toBe('GitHubSecret!888')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-reveal-hint")?.textContent'))
      .toContain('后自动隐藏')
    await clickVault(app, '#detail-reveal-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-password")?.textContent'))
      .toBe('••••••••••••')

    // 打开设置弹窗确认安全审计日志正常渲染。
    await clickVault(app, '#open-settings-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#audit-log-list")?.innerText'))
      .toContain('查看条目明文')
    await clickVault(app, '#settings-dialog [data-close-dialog="settings-dialog"]')

    // 截取已解锁工作台视图（等待正文稳定后只截插件视图）。
    await captureVaultView(
      app,
      path.join(projectRoot, 'test-results/playwright/password-vault-unlocked.png')
    )

    // 锁定密码箱，先校验错误主密码被拦截，再校验正确主密码解锁。
    await clickVault(app, '#lock-now-btn')
    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('输入主密码解锁')
    expect(await inVault(app, 'document.querySelector("#unlock-windows-btn") === null')).toBe(true)

    // 截取锁屏门禁视图。
    await captureVaultView(
      app,
      path.join(projectRoot, 'test-results/playwright/password-vault-locked.png')
    )

    await fillVaultInput(app, '#unlock-password', 'WrongPass!111')
    await clickVault(app, '#unlock-submit')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#unlock-error")?.textContent'))
      .toContain('主密码错误')

    await fillVaultInput(app, '#unlock-password', 'MasterPass#2026')
    await clickVault(app, '#unlock-submit')
    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('GitHub 测试账号')

    if (process.platform === 'win32') {
      // Windows 普通切窗保留会话，但隐藏会清掉刚展开的明文。
      await clickVault(app, '#detail-reveal-btn')
      await expect
        .poll(() => inVault(app, 'document.querySelector("#detail-password").textContent'))
        .toBe('GitHubSecret!888')
      await mainWindow.evaluate((win) => win.hide())
      await expect
        .poll(() => inVault(app, 'document.querySelector("#detail-password").textContent'))
        .toBe('••••••••••••')
      await mainWindow.evaluate((win) => win.show())
      await expect
        .poll(() => inVault(app, 'document.querySelector("#detail-title").textContent'))
        .toBe('GitHub 测试账号')
      expect(await inVault(app, 'window.passwordVault.invoke("status")')).toMatchObject({
        success: true,
        status: { unlocked: true, settings: { lockOnHide: false, autoLockMinutes: 5 } }
      })

      // 走宿主的锁屏事件入口，不锁定正在运行测试的桌面。
      await app.evaluate(({ powerMonitor }) => {
        powerMonitor.emit('lock-screen')
        powerMonitor.emit('unlock-screen')
      })
      await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('输入主密码解锁')
      await fillVaultInput(app, '#unlock-password', 'MasterPass#2026')
      await clickVault(app, '#unlock-submit')
      await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('GitHub 测试账号')

      // 确认用户仍可选择离开即锁定，供下方分离窗口的场景继续验证。
      await clickVault(app, '#open-settings-btn')
      await clickVault(app, '#setting-lock-on-hide')
      await clickVault(app, '#settings-form button[type="submit"]')
      await expect
        .poll(() => inVault(app, 'window.passwordVault.invoke("status")'))
        .toMatchObject({ success: true, status: { settings: { lockOnHide: true } } })
      await expect
        .poll(() => inVault(app, 'document.querySelector("#settings-dialog").open'))
        .toBe(false)
    }

    // 选择离开即锁定后，重新打开主窗口需要重新认证。
    await mainWindow.evaluate((win) => win.hide())
    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('输入主密码解锁')
    await mainWindow.evaluate((win) => win.show())
    await fillVaultInput(app, '#unlock-password', 'MasterPass#2026')
    await clickVault(app, '#unlock-submit')
    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('GitHub 测试账号')

    // 关闭独立窗口后重新进入，验证宿主清理了全局明文会话。
    expect(await host.evaluate(() => window.ztools.detachPlugin())).toMatchObject({ success: true })
    await expect
      .poll(() =>
        app.evaluate(
          ({ BrowserWindow }, { entry, mainId }) =>
            BrowserWindow.getAllWindows().some(
              (win) =>
                win.id !== mainId &&
                win.contentView.children.some(
                  (child) =>
                    'webContents' in child &&
                    (child.webContents as Electron.WebContents).getURL().includes(entry)
                )
            ),
          { entry: pluginEntry, mainId }
        )
      )
      .toBe(true)
    if (await inVault(app, '!document.querySelector("#lock-screen").hidden')) {
      await fillVaultInput(app, '#unlock-password', 'MasterPass#2026')
      await clickVault(app, '#unlock-submit')
    }
    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('GitHub 测试账号')
    const detachedViewId = await app.evaluate(
      async ({ BrowserWindow, WebContentsView }, { entry, mainId }) => {
        const detached = BrowserWindow.getAllWindows().find(
          (win) =>
            win.id !== mainId &&
            win.contentView.children.some(
              (child) =>
                child instanceof WebContentsView && child.webContents.getURL().includes(entry)
            )
        )
        const vaultView = detached?.contentView.children.find(
          (child) => child instanceof WebContentsView && child.webContents.getURL().includes(entry)
        )
        if (!detached || !(vaultView instanceof WebContentsView)) {
          throw new Error('密码箱分离窗口不存在')
        }
        const viewId = vaultView.webContents.id
        // 在关闭前订阅事件，避免窗口销毁时通过调试通道轮询新请求。
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('等待密码箱分离窗口关闭超时')), 15_000)
          detached.once('closed', () => {
            clearTimeout(timer)
            resolve()
          })
          detached.close()
        })
        return viewId
      },
      { entry: pluginEntry, mainId }
    )
    // 从主窗口 WebContents 调用真实启动 IPC，避开分离窗口销毁后的 Playwright 页面交互。
    const reopened = await mainWindow.evaluate(
      async (win, launchOptions) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          return await Promise.race([
            win.webContents.executeJavaScript(
              `window.ztools.launch(${JSON.stringify(launchOptions)})`
            ),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('密码箱重新启动 IPC 超时')), 15_000)
            })
          ])
        } finally {
          clearTimeout(timer)
        }
      },
      {
        path: path.join(projectRoot, 'internal-plugins', 'password-vault', 'public'),
        type: 'plugin',
        featureCode: 'vault',
        name: '密码箱',
        cmdType: 'text',
        param: { payload: '密码箱', type: 'text' },
        launchSource: 'search'
      }
    )
    expect(reopened).toMatchObject({ success: true })

    // 只检查主窗口中新建的密码箱视图，避免旧分离视图的锁屏导致误通过。
    await expect
      .poll(
        () =>
          mainWindow.evaluate(
            async (win, { entry, detachedViewId }) => {
              const view = win.contentView.children.find(
                (child) =>
                  'webContents' in child &&
                  !(child.webContents as Electron.WebContents).isDestroyed() &&
                  (child.webContents as Electron.WebContents).getURL().includes(entry)
              )
              if (!view || !('webContents' in view)) return null
              const contents = view.webContents as Electron.WebContents
              if (contents.id === detachedViewId || contents.isLoading()) return null
              return contents.executeJavaScript('document.body.innerText')
            },
            { entry: pluginEntry, detachedViewId }
          ),
        { message: '重新启动后，主窗口中的新密码箱视图必须显示锁屏', timeout: 15_000 }
      )
      .toContain('输入主密码解锁')
  } finally {
    await closeVaultTestApp(app)
  }
})

test('新建密码条目可自动起名，并从更多分类保存', async () => {
  const root = test.info().outputPath('isolated-new-item-data')
  const legacy = path.join(root, 'legacy')
  await fs.mkdir(legacy, { recursive: true })
  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: {
      ...process.env,
      ZTOOLS_DATA_ROOT: root,
      ZTOOLS_LEGACY_USER_DATA_PATH: legacy,
      ZTOOLS_E2E: '1',
      ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
    }
  })

  try {
    const host = await app.firstWindow()
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('密码箱')
    await host.locator('.app-item, .list-item').filter({ hasText: '密码箱' }).first().click()
    await fillVaultInput(app, '#setup-password', 'NewItemFixtureMaster1!')
    await fillVaultInput(app, '#setup-confirm', 'NewItemFixtureMaster1!')
    await clickVault(app, '#setup-submit')
    await clickVault(app, '#new-item-btn')

    // 信息不足时仍要求输入名称，填入库名后按所选引擎和环境起名。
    await fillVaultInput(app, '#item-password', 'DatabaseFixtureSecret')
    await clickVault(app, '#item-submit-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#item-form-error").textContent'))
      .toBe('请输入条目名称')
    await fillVaultInput(app, '#item-engine', 'mysql')
    await fillVaultInput(app, '#item-env', 'prod')
    await fillVaultInput(app, '#item-database', 'orders')
    await clickVault(app, '#item-submit-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-title").textContent'))
      .toBe('生产 MySQL · orders')

    // 网站类条目只从网址读取域名，网址中附带的凭据和查询参数不进入标题。
    await clickVault(app, '#new-item-btn')
    await fillVaultInput(app, '#item-category', 'login')
    await fillVaultInput(app, '#item-url', 'https://user:secret@login.example/signin?token=fixture')
    await clickVault(app, '#item-submit-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-title").textContent'))
      .toBe('login.example')

    // 更多分类须选中具体分类才可保存，手填名称优先。
    await clickVault(app, '#new-item-btn')
    expect(
      await inVault(
        app,
        `Array.from(document.querySelector('#item-category').options)
          .filter(option => !option.disabled && !option.closest('optgroup[disabled]'))
          .map(option => option.textContent.trim())`
      )
    ).toEqual(['数据库', '中间件', '网站登录', '密钥 / Token', '更多分类'])
    await fillVaultInput(app, '#item-category', 'more')
    await fillVaultInput(app, '#item-title', '手填名称')
    await clickVault(app, '#item-submit-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#item-form-error").textContent'))
      .toBe('请选择具体分类')
    await fillVaultInput(app, '#item-more-category', 'note')
    await fillVaultInput(app, '#item-url', 'https://overridden.example/')
    await clickVault(app, '#item-submit-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-title").textContent'))
      .toBe('手填名称')
    expect(await inVault(app, 'document.querySelector("#detail-category-badge").textContent')).toBe(
      '安全笔记'
    )

    // 编辑表单沿用已有的具体分类，并允许直接改名。
    await clickVault(app, '#detail-edit-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#item-category").value'))
      .toBe('note')
    await fillVaultInput(app, '#item-title', '重命名后的笔记')
    await clickVault(app, '#item-submit-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-title").textContent'))
      .toBe('重命名后的笔记')

    // 密钥切换分类时保留已有备注，并从当前表单结构化连接串。
    await clickVault(app, '#new-item-btn')
    await fillVaultInput(app, '#item-title', '待迁移连接')
    await fillVaultInput(app, '#item-category', 'api-key')
    await fillVaultInput(
      app,
      '#item-password',
      'Server=fixture.example,1433;Database=Orders;User Id=reader;Password=sample-only;'
    )
    await clickVault(app, '#item-submit-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-title").textContent'))
      .toBe('待迁移连接')
    await clickVault(app, '#detail-edit-btn')
    await fillVaultInput(app, '#item-category', 'database')
    await expect
      .poll(() =>
        inVault(
          app,
          "['#item-engine','#item-host','#item-port','#item-database','#item-username'].map(id => document.querySelector(id).value)"
        )
      )
      .toEqual(['sqlserver', 'fixture.example', '1433', 'Orders', 'reader'])

    // 校验编辑器实际走宿主测试 IPC，输入错误无需尝试网络连接。
    await fillVaultInput(app, '#item-host', 'invalid host')
    await clickVault(app, '#item-test-connection-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#item-connection-status").textContent'))
      .toContain('请检查主机')
    await fillVaultInput(app, '#item-host', 'fixture.example')

    // 用隔离的剪贴板替身验证 Ctrl+X 的剪切处理与写入失败边界。
    await fillVaultInput(app, '#item-notes', 'keep cut')
    await inVault(
      app,
      `(() => {
      const vault = window.passwordVault
      window.vaultCutSuccess = false
      window.passwordVault = {
        ...vault,
        invoke(operation, input) {
          if (operation !== 'copySelection') return vault.invoke(operation, input)
          window.vaultCutText = input.text
          return Promise.resolve({ success: window.vaultCutSuccess, copied: window.vaultCutSuccess })
        }
      }
      const field = document.querySelector('#item-notes')
      field.focus()
      field.setSelectionRange(5, 8)
      field.dispatchEvent(new ClipboardEvent('cut', { bubbles: true, cancelable: true }))
    })()`
    )
    await expect.poll(() => inVault(app, 'window.vaultCutText')).toBe('cut')
    expect(await inVault(app, 'document.querySelector("#item-notes").value')).toBe('keep cut')
    await inVault(
      app,
      `window.vaultCutSuccess = true;
      document.querySelector('#item-notes').dispatchEvent(new ClipboardEvent('cut', { bubbles: true, cancelable: true }))`
    )
    await expect
      .poll(() => inVault(app, 'document.querySelector("#item-notes").value'))
      .toBe('keep ')

    // 保存后验证置顶排序，以及列表空间紧张时三行仍在选择边框内。
    await clickVault(app, '#item-submit-btn')
    await clickVault(app, '#detail-pin-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector(".vault-row").textContent'))
      .toContain('待迁移连接')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-pin-btn").textContent'))
      .toBe('取消置顶')
    await expect
      .poll(() =>
        inVault(
          app,
          `(() => {
      const row = document.querySelector('.vault-row[aria-selected="true"]')
      const hint = row?.querySelector('.vault-row-action:not([hidden])')
      if (!hint) return false
      document.querySelector('#item-list').style.maxHeight = '80px'
      return hint.getBoundingClientRect().bottom <= row.getBoundingClientRect().bottom
    })()`
        )
      )
      .toBe(true)
    await inVault(app, 'document.querySelector("#item-list").style.maxHeight = ""')
    await captureVaultView(app, test.info().outputPath('password-vault-database-workflow.png'))
  } finally {
    await closeVaultTestApp(app)
  }
})

test('用键盘复制正确的凭据，粘贴换密只更新确认过的环境', async () => {
  const root = test.info().outputPath('isolated-quick-copy')
  const legacy = path.join(root, 'legacy')
  await fs.mkdir(legacy, { recursive: true })
  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: {
      ...process.env,
      ZTOOLS_DATA_ROOT: root,
      ZTOOLS_LEGACY_USER_DATA_PATH: legacy,
      ZTOOLS_E2E: '1',
      ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
    }
  })

  try {
    const host = await app.firstWindow()
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('密码箱')
    await host.locator('.app-item, .list-item').filter({ hasText: '密码箱' }).first().click()
    await fillVaultInput(app, '#setup-password', 'QuickCopyMaster#2026')
    await fillVaultInput(app, '#setup-confirm', 'QuickCopyMaster#2026')
    await clickVault(app, '#setup-submit')
    await expect
      .poll(() => inVault(app, 'document.body.innerText'))
      .toContain('AES-256-GCM 本机加密')

    const ids = await inVault<string[]>(
      app,
      `(async () => {
        const vault = window.passwordVault
        const create = async fields => {
          const result = await vault.invoke('create', fields)
          if (!result.success) throw new Error(result.reason)
          return result.item.id
        }
        const redis = environment => ({
          title: '订单缓存', category: 'middleware', username: 'orders',
          password: 'RedisFixturePass', notes: '保留这条备注', tags: ['订单'],
          favorite: environment === 'prod', totpSecret: 'JBSWY3DPEHPK3PXP', connection: {
            engine: 'redis', host: 'redis.example', port: '6379', database: '2', environment
          }
        })
        const ids = [
          await create(redis('prod')),
          await create(redis('test')),
          await create({ title: 'GitHub 账号', category: 'login', password: 'LoginFixturePass' })
        ]
        // 记录复制动作，测试不接触当前桌面的系统剪贴板。
        window.vaultCopyCalls = []
        window.passwordVault = {
          ...vault,
          invoke(operation, payload) {
            if (operation === 'copyConnection' || operation === 'copyField') {
              window.vaultCopyCalls.push([operation, payload])
              return Promise.resolve({ success: true, copied: true })
            }
            return vault.invoke(operation, payload)
          }
        }
        return ids
      })()`
    )
    expect(ids).toHaveLength(3)

    // 唤起搜索后用方向键在同名的测试和生产条目间切换。
    await inVault(
      app,
      "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }))"
    )
    expect(await inVault(app, 'document.activeElement.id')).toBe('vault-search')
    await fillVaultInput(app, '#vault-search', 'redis')
    await expect.poll(() => inVault(app, 'document.querySelectorAll(".vault-row").length')).toBe(2)
    await expect
      .poll(() =>
        inVault(app, 'document.querySelector(".vault-row[aria-selected=true]")?.dataset.itemId')
      )
      .toBe(ids?.[0])
    await inVault(
      app,
      `document.querySelector('#vault-search').dispatchEvent(new KeyboardEvent('keydown',
        { key: 'ArrowDown', bubbles: true, cancelable: true }))`
    )
    await expect
      .poll(() =>
        inVault(app, 'document.querySelector(".vault-row[aria-selected=true]")?.dataset.itemId')
      )
      .toBe(ids?.[1])
    await expect
      .poll(() =>
        inVault(app, 'document.querySelector(".vault-row-action:not([hidden])")?.textContent')
      )
      .toContain('回车')

    // 新查询还在等待回包时按回车，不能触发之前高亮结果的复制动作。
    await inVault(
      app,
      `(() => {
        const field = document.querySelector('#vault-search')
        field.value = '生产 redis'
        field.dispatchEvent(new Event('input', { bubbles: true }))
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })()`
    )
    await expect.poll(() => inVault(app, 'document.querySelectorAll(".vault-row").length')).toBe(1)
    expect(await inVault(app, 'window.vaultCopyCalls')).toEqual([])
    await clickVault(app, '.connect-tab[data-conn-format="java-yaml"]')
    await expect
      .poll(() => inVault(app, 'document.querySelector(".vault-row-action")?.textContent'))
      .toContain('Java YAML')
    await inVault(
      app,
      `(() => {
        const field = document.querySelector('#vault-search')
        field.focus()
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      })()`
    )
    await expect
      .poll(() => inVault(app, 'window.vaultCopyCalls'))
      .toEqual([['copyConnection', { id: ids?.[0], format: 'java-yaml' }]])

    // 登录条目的主操作是复制密码，详情继续处于遮罩状态。
    await fillVaultInput(app, '#vault-search', 'GitHub')
    await expect
      .poll(() => inVault(app, 'document.querySelector(".vault-row-action")?.textContent'))
      .toContain('复制密码')
    await inVault(
      app,
      `document.querySelector('#vault-search').dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Enter', bubbles: true, cancelable: true }))`
    )
    await expect
      .poll(() => inVault(app, 'window.vaultCopyCalls'))
      .toEqual([
        ['copyConnection', { id: ids?.[0], format: 'java-yaml' }],
        ['copyField', { id: ids?.[2], field: 'password' }]
      ])
    expect(await inVault(app, 'document.querySelector("#detail-password").textContent')).not.toBe(
      'LoginFixturePass'
    )

    // 地址、账号相同但没有声明环境时，必须由用户选择具体条目。
    await clickVault(app, '#clear-search-btn')
    const redisUri = 'redis://orders:RedisRotatedFixture@redis.example:6379/2'
    await setVaultClipboardFixture(app, redisUri)
    await clickVault(app, '#paste-fill-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#paste-update-dialog").open'))
      .toBe(true)
    expect(
      await inVault(
        app,
        'Array.from(document.querySelectorAll(\'input[name="paste-update-target"]\')).map(el => el.value).sort()'
      )
    ).toEqual([ids?.[0], ids?.[1]].sort())
    expect(
      await inVault(
        app,
        'document.querySelector(\'input[name="paste-update-target"]:checked\') === null'
      )
    ).toBe(true)
    // 关闭旧对话框后立即粘贴，旧关闭事件即使先于新回包送达也不能取消新请求。
    await setVaultClipboardFixture(app, `Redis\n环境: 生产\n连接串: ${redisUri}`)
    await inVault(
      app,
      `(() => {
        const dialog = document.querySelector('#paste-update-dialog')
        const closed = new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }))
        const vault = window.passwordVault
        window.passwordVault = {
          ...vault,
          /**
           * 让新粘贴的结果在旧对话框的关闭事件之后交还页面。
           * @param {string} operation 密码箱操作。
           * @param {object} payload 操作参数。
           * @returns {Promise<object>} 宿主操作结果。
           */
          invoke(operation, payload) {
            const response = vault.invoke(operation, payload)
            if (operation !== 'parseClipboard') return response
            window.passwordVault = vault
            return closed.then(() => response)
          }
        }
        dialog.querySelector('[data-close-dialog]').click()
        document.querySelector('#paste-fill-btn').click()
      })()`
    )

    // 明示生产环境时预选生产条目，确认后只更新密码并保留已有条目资料。
    await expect
      .poll(() =>
        inVault(app, 'document.querySelector(\'input[name="paste-update-target"]:checked\')?.value')
      )
      .toBe(ids?.[0])
    expect(
      await inVault(app, 'document.querySelector("#paste-update-dialog").innerText')
    ).toContain('密码有变化')
    expect(
      await inVault(app, 'document.querySelector("#paste-update-dialog").innerText')
    ).not.toMatch(/RedisFixturePass|RedisRotatedFixture/)
    await clickVault(app, '#paste-update-confirm-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#paste-update-dialog").open'))
      .toBe(false)
    expect(
      await inVault(
        app,
        `(async () => {
          const vault = window.passwordVault
          const list = await vault.invoke('list', {})
          const prod = await vault.invoke('getSecret', { id: ${JSON.stringify(ids?.[0])} })
          const testing = await vault.invoke('getSecret', { id: ${JSON.stringify(ids?.[1])} })
          return {
            total: list.total,
            prod: list.items.find(item => item.id === ${JSON.stringify(ids?.[0])}),
            prodSecret: prod.secret,
            testPassword: testing.secret.password
          }
        })()`
      )
    ).toMatchObject({
      total: 3,
      prod: {
        title: '订单缓存',
        tags: ['订单'],
        favorite: true,
        connection: { environment: 'prod' }
      },
      prodSecret: {
        password: 'RedisRotatedFixture',
        notes: '保留这条备注',
        totpSecret: 'JBSWY3DPEHPK3PXP'
      },
      testPassword: 'RedisFixturePass'
    })
  } finally {
    await closeVaultTestApp(app)
  }
})

test('粘贴并填充可选择连接、核对明文并只保存确认后的条目字段', async () => {
  const root = test.info().outputPath('isolated-paste-data')
  const legacy = path.join(root, 'legacy')
  await fs.mkdir(legacy, { recursive: true })
  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: {
      ...process.env,
      ZTOOLS_DATA_ROOT: root,
      ZTOOLS_LEGACY_USER_DATA_PATH: legacy,
      ZTOOLS_E2E: '1',
      ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
    }
  })

  try {
    const host = await app.firstWindow()
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('密码箱')
    await host.locator('.app-item, .list-item').filter({ hasText: '密码箱' }).first().click()

    await fillVaultInput(app, '#setup-password', 'PasteFixtureMaster1!')
    await fillVaultInput(app, '#setup-confirm', 'PasteFixtureMaster1!')
    await clickVault(app, '#setup-submit')
    await expect
      .poll(() => inVault(app, 'document.body.innerText'))
      .toContain('AES-256-GCM 本机加密')

    // 依次验证空输入、取消单条草稿与从多条候选中选择。
    const postgres =
      'postgresql://sample:p%40ss%3Aword@primary.example:5432,replica.example:5432/orders?sslmode=require'
    await setVaultClipboardFixture(app, '')
    await clickVault(app, '#paste-fill-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#paste-fill-feedback").textContent'))
      .toContain('剪贴板')
    await setVaultClipboardFixture(
      app,
      'Host=primary.example;Database=orders;Username=sample;Password=single-fixture'
    )
    await clickVault(app, '#paste-fill-btn')
    await expect.poll(() => inVault(app, 'document.querySelector("#item-dialog").open')).toBe(true)
    const suggestedName = await inVault<string>(
      app,
      `(() => {
        const kind = document.querySelector('#item-import-kind')
        kind.value = 'PostgreSQL'
        kind.dispatchEvent(new Event('change', { bubbles: true }))
        return document.querySelector('#item-title').value
      })()`
    )
    expect(suggestedName).toBe('PostgreSQL · orders')
    await clickVault(app, '[data-close-dialog="item-dialog"]')
    await expect.poll(() => inVault(app, 'document.querySelector("#item-password").value')).toBe('')

    await setVaultClipboardFixture(
      app,
      `${postgres}\nredis://:unselected-fixture@cache.example:6379/2`
    )
    await clickVault(app, '#paste-fill-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#paste-fill-dialog").open'))
      .toBe(true)
    const candidates = await inVault<string>(
      app,
      'document.querySelector("#paste-fill-candidate-list").innerText'
    )
    expect(candidates).toContain('primary.example')
    expect(candidates).toContain('cache.example')
    expect(candidates).not.toMatch(/sample|p@ss:word|unselected-fixture/)
    await clickVault(app, '#paste-fill-candidate-list button[data-paste-fill-index="0"]')
    await expect
      .poll(() =>
        inVault(
          app,
          `(() => {
          const password = document.querySelector('#item-password')
          return [password.type, password.value, document.querySelector('#item-url').value]
        })()`
        )
      )
      .toEqual(['text', 'p@ss:word', 'primary.example:5432,replica.example:5432/orders'])
    await fillVaultInput(app, '#item-title', 'Orders fixture')
    await fillVaultInput(app, '#item-password', 'Verified fixture password')
    await clickVault(app, '#item-submit-btn')
    await expect.poll(() => inVault(app, 'document.querySelector("#item-password").value')).toBe('')

    // 锁定时同时撤销尚未选择的候选，重新解锁也不会恢复该对话框。
    await clickVault(app, '#paste-fill-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#paste-fill-dialog").open'))
      .toBe(true)
    expect(await inVault(app, 'window.passwordVault.invoke("lock")')).toMatchObject({
      success: true
    })
    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('输入主密码解锁')
    expect(await inVault(app, 'document.querySelector("#paste-fill-dialog").open')).toBe(false)
    await fillVaultInput(app, '#unlock-password', 'PasteFixtureMaster1!')
    await clickVault(app, '#unlock-submit')
    await expect.poll(() => inVault(app, 'document.body.innerText')).toContain('Orders fixture')
    await clickVault(app, '#detail-reveal-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-password").textContent'))
      .toBe('Verified fixture password')
    expect(await inVault(app, 'document.querySelector("#detail-username").textContent')).toBe(
      'sample'
    )
    expect(await inVault(app, 'document.querySelector("#detail-url").textContent')).toBe(
      'primary.example:5432,replica.example:5432/orders'
    )

    // 服务凭据也从同一入口进入草稿，取消后不得残留密码。
    const services = [
      {
        input: 'ssh -p 2222 dev@ssh.example\n密码：ssh-fixture',
        expected: ['ssh.example:2222', 'dev', 'ssh-fixture']
      },
      {
        input: "docker login -u 'robot$deploy' -p 'harbor-fixture' registry.example",
        expected: ['registry.example', 'robot$deploy', 'harbor-fixture']
      },
      {
        input:
          'endpoint=https://oss.example\nbucket=backups\naccessKeyID=oss-user\naccessKeySecret=oss-fixture',
        expected: ['https://oss.example/backups', 'oss-user', 'oss-fixture']
      }
    ]
    for (const { input, expected } of services) {
      await setVaultClipboardFixture(app, input)
      await clickVault(app, '#paste-fill-btn')
      await expect
        .poll(() =>
          inVault(
            app,
            `['#item-url', '#item-username', '#item-password'].map(id => document.querySelector(id).value)`
          )
        )
        .toEqual(expected)
      await clickVault(app, '[data-close-dialog="item-dialog"]')
      await expect
        .poll(() => inVault(app, 'document.querySelector("#item-password").value'))
        .toBe('')
    }
  } finally {
    await closeVaultTestApp(app)
  }
})

test('支持批量导入数据库与中间件配置，并生成脱敏预览与完整 .NET / Java YAML 连接复制', async () => {
  const root = test.info().outputPath('isolated-db-workflow')
  const legacy = path.join(root, 'legacy')
  await fs.mkdir(legacy, { recursive: true })
  const app = await electron.launch({
    args: [projectRoot],
    cwd: projectRoot,
    env: {
      ...process.env,
      ZTOOLS_DATA_ROOT: root,
      ZTOOLS_LEGACY_USER_DATA_PATH: legacy,
      ZTOOLS_E2E: '1',
      ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
    }
  })

  try {
    const host = await app.firstWindow()
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()
    await search.fill('密码箱')
    await host.locator('.app-item, .list-item').filter({ hasText: '密码箱' }).first().click()

    await fillVaultInput(app, '#setup-password', 'DbWorkflowMaster#1')
    await fillVaultInput(app, '#setup-confirm', 'DbWorkflowMaster#1')
    await clickVault(app, '#setup-submit')
    await expect
      .poll(() => inVault(app, 'document.body.innerText'))
      .toContain('AES-256-GCM 本机加密')

    // 打开批量导入弹窗，填入 Spring Boot YAML（含 MySQL 生产库 + Redis + RabbitMQ）。
    await clickVault(app, '#import-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#import-dialog").open'))
      .toBe(true)

    const yamlFixture = [
      'spring:',
      '  config:',
      '    activate:',
      '      on-profile: prod',
      '  datasource:',
      '    url: jdbc:mysql://10.0.1.12:3306/orders_prod?useSSL=true',
      '    username: order_rw',
      '    password: "Db#Pass;2026"',
      '  data:',
      '    redis:',
      '      host: 10.0.1.20',
      '      port: 6379',
      '      database: 2',
      '      password: Redis#Secret2026',
      '  rabbitmq:',
      '    host: 10.0.1.30',
      '    port: 5672',
      '    username: mq_app',
      '    password: Mq#Secret2026',
      '    virtual-host: /orders'
    ].join('\n')

    await fillVaultInput(app, '#import-text-input', yamlFixture)
    await clickVault(app, '#import-parse-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#import-selected-count")?.textContent'))
      .toBe('3')

    // 候选清单绝不暴露明文密码。
    const candidateText = await inVault<string>(
      app,
      'document.querySelector("#import-candidate-list")?.innerText'
    )
    expect(candidateText).toContain('MySQL')
    expect(candidateText).toContain('Redis')
    expect(candidateText).toContain('RabbitMQ')
    expect(candidateText).not.toMatch(/Db#Pass;2026|Redis#Secret2026|Mq#Secret2026/)

    // 批量加密导入 3 条连接。
    await clickVault(app, '#import-commit-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#import-dialog").open'))
      .toBe(false)
    await expect
      .poll(() => inVault(app, 'document.querySelector("#vault-count-badge")?.textContent'))
      .toBe('3')

    // 筛选数据库分类并选中 MySQL 条目。
    await clickVault(app, '.cat-btn[data-category="database"]')
    await expect.poll(() => inVault(app, 'document.querySelectorAll(".vault-row").length')).toBe(1)

    // 详情区展示结构化端点及脱敏连接配置卡片。
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-host")?.textContent'))
      .toBe('10.0.1.12')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-database")?.textContent'))
      .toBe('orders_prod')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-connect-preview")?.textContent'))
      .toContain('Pwd=••••••••')
    expect(
      await inVault(app, 'document.querySelector("#detail-connect-preview")?.textContent')
    ).not.toContain('Db#Pass;2026')

    // 切换 Java YAML 页签验证结构与脱敏，并截取数据库详情界面供视觉验收。
    await clickVault(app, '.connect-tab[data-conn-format="java-yaml"]')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-connect-preview")?.textContent'))
      .toContain('jdbc:mysql://10.0.1.12:3306/orders_prod')

    await captureVaultView(
      app,
      path.join(projectRoot, 'test-results/playwright/password-vault-db-detail.png')
    )

    // 切回 .NET JSON 并验证 JSON 结构与脱敏预览。
    await clickVault(app, '.connect-tab[data-conn-format="dotnet-json"]')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-connect-preview")?.textContent'))
      .toContain('"ConnectionStrings"')
    expect(
      await inVault(app, 'document.querySelector("#detail-connect-preview")?.textContent')
    ).not.toContain('Db#Pass;2026')

    // 点击“显示”后，连接预览同步展露完整明文密码；再次隐藏后恢复遮罩。
    await clickVault(app, '#detail-reveal-btn')
    await clickVault(app, '.connect-tab[data-conn-format="java-yaml"]')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-connect-preview")?.textContent'))
      .toContain("password: 'Db#Pass;2026'")
    await clickVault(app, '.connect-tab[data-conn-format="dotnet"]')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-connect-preview")?.textContent'))
      .toContain('Pwd="Db#Pass;2026"')
    await clickVault(app, '#detail-reveal-btn')
    await expect
      .poll(() => inVault(app, 'document.querySelector("#detail-connect-preview")?.textContent'))
      .toContain('Pwd=••••••••')
    expect(
      await inVault(app, 'document.querySelector("#detail-connect-preview")?.textContent')
    ).not.toContain('Db#Pass;2026')
  } finally {
    await closeVaultTestApp(app)
  }
})
