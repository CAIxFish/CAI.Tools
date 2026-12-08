import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

const projectRoot = path.resolve(__dirname, '../..')
const pluginEntry = '/key-vault/public/index.html'

/**
 * 在密钥保险箱插件 WebContentsView 中执行脚本。
 * @param app 隔离 Electron 实例。
 * @param script 页面内待执行 JS 脚本。
 * @returns 脚本返回值，视图未就绪时返回 null。
 */
async function inKeyVault<T>(app: ElectronApplication, script: string): Promise<T | null> {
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
 * 向密钥保险箱视图指定输入控件填充文本并派发 input 事件。
 * @param app 隔离 Electron 实例。
 * @param selector CSS 选择器。
 * @param value 填充值。
 * @returns 操作完成的 Promise。
 */
async function fillKeyVaultInput(
  app: ElectronApplication,
  selector: string,
  value: string
): Promise<void> {
  await expect
    .poll(() =>
      inKeyVault(
        app,
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el || el.offsetParent === null) return false;
          el.value = ${JSON.stringify(value)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()`
      )
    )
    .toBe(true)
}

/**
 * 向密钥保险箱视图指定下拉框设置值并派发 change 事件。
 * @param app 隔离 Electron 实例。
 * @param selector CSS 选择器。
 * @param value 目标选项值。
 * @returns 操作完成的 Promise。
 */
async function selectKeyVaultOption(
  app: ElectronApplication,
  selector: string,
  value: string
): Promise<void> {
  await expect
    .poll(() =>
      inKeyVault(
        app,
        `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el || el.offsetParent === null) return false;
          el.value = ${JSON.stringify(value)};
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`
      )
    )
    .toBe(true)
}

/**
 * 点击密钥保险箱视图中可见且可用的按钮或控件。
 * @param app 隔离 Electron 实例。
 * @param selector CSS 选择器。
 * @returns 点击完成的 Promise。
 */
async function clickKeyVault(app: ElectronApplication, selector: string): Promise<void> {
  await expect
    .poll(() =>
      inKeyVault(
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
 * 截取密钥保险箱插件 WebContentsView 当前可见区域截图到 test-results/playwright。
 * @param app 隔离 Electron 实例。
 * @param filePath 输出图片路径。
 * @returns 截图保存完成的 Promise。
 */
async function captureKeyVaultView(app: ElectronApplication, filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await app.evaluate(({ BrowserWindow }, entry) => {
    const owner = BrowserWindow.getAllWindows().find((win) =>
      win.contentView.children.some((child) => {
        const candidate = child as typeof child & { webContents?: { getURL: () => string } }
        return candidate.webContents?.getURL().includes(entry)
      })
    )
    if (!owner) throw new Error('密钥保险箱视图未挂载')
    owner.show()
    owner.focus()
  }, pluginEntry)
  await expect.poll(() => inKeyVault(app, 'document.visibilityState')).toBe('visible')
  await inKeyVault(
    app,
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
  )
  const base64 = await app.evaluate(async ({ webContents }, entry) => {
    const view = webContents.getAllWebContents().find((item) => item.getURL().includes(entry))
    if (!view) throw new Error('密钥保险箱视图未挂载')
    const image = await view.capturePage()
    return image.toPNG().toString('base64')
  }, pluginEntry)
  await fs.writeFile(filePath, Buffer.from(base64, 'base64'))
}

test('密钥保险箱支持独立 .kvault 加密存储、Keyfile 2FA、零明文默认遮罩、审计日志、XOR无损转Shamir及2-of-3多人共管解锁', async () => {
  const info = test.info()
  const root = info.outputPath('isolated-data')
  const vaultsDir = info.outputPath('vaults')
  await Promise.all([
    fs.mkdir(root, { recursive: true }),
    fs.mkdir(path.join(root, 'legacy'), { recursive: true }),
    fs.mkdir(vaultsDir, { recursive: true })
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
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()

    // 1. 验证未授权的渲染进程无法调用 key-vault:invoke。
    const denied = await app.evaluate(async ({ BrowserWindow }) => {
      const unauthorized = new BrowserWindow({
        show: false,
        webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false }
      })
      try {
        await unauthorized.loadURL('about:blank')
        return await unauthorized.webContents.executeJavaScript(
          'require("electron").ipcRenderer.invoke("key-vault:invoke", "status", {}).catch(() => ({ success: false }))'
        )
      } finally {
        unauthorized.destroy()
      }
    })
    expect(denied).toMatchObject({ success: false })

    // 2. 从主搜索框打开「密钥保险箱」。
    await search.fill('密钥保险箱')
    const result = host.locator('.app-item, .list-item').filter({ hasText: '密钥保险箱' }).first()
    await expect(result).toBeVisible()
    await result.click()

    await expect
      .poll(() => inKeyVault(app, 'document.body.innerText'))
      .toContain('团队离线密钥保险箱')

    // 3. Flow A：生成 .kvkey 密钥文件并创建强主密码 + Keyfile 2FA 保护的 .kvault 文件。
    const passwordVaultPath = path.join(vaultsDir, 'team-prod.kvault')
    const rawKeyfileTarget = path.join(vaultsDir, 'team-prod.kvkey')
    const wrongKeyfileTarget = path.join(vaultsDir, 'wrong.kvkey')

    const genKeyfileRes = await inKeyVault<{ success: boolean; filePath?: string }>(
      app,
      `window.keyVault.invoke('generateKeyfile', { filePath: ${JSON.stringify(rawKeyfileTarget)} })`
    )
    expect(genKeyfileRes?.success).toBe(true)
    const teamKeyfilePath = genKeyfileRes!.filePath!

    const genWrongKeyfileRes = await inKeyVault<{ success: boolean; filePath?: string }>(
      app,
      `window.keyVault.invoke('generateKeyfile', { filePath: ${JSON.stringify(wrongKeyfileTarget)} })`
    )
    expect(genWrongKeyfileRes?.success).toBe(true)
    const wrongKeyfilePath = genWrongKeyfileRes!.filePath!

    await clickKeyVault(app, '#landing-create-btn')
    await fillKeyVaultInput(app, '#create-vault-name', '团队生产备库')
    await fillKeyVaultInput(app, '#create-vault-path', passwordVaultPath)
    await fillKeyVaultInput(app, '#create-master-password', 'TeamVault#2026Strong')
    await fillKeyVaultInput(app, '#create-confirm-password', 'TeamVault#2026Strong')
    await fillKeyVaultInput(app, '#create-keyfile-path', teamKeyfilePath)
    await clickKeyVault(app, '#create-vault-submit')

    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#workbench-vault-name")?.textContent'))
      .toBe('团队生产备库')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#workbench-mode-badge")?.textContent'))
      .toBe('主密码 + Keyfile')

    // 4. 一键生成 Shamir 3-of-5 系统密钥记录，验证默认零明文选中、按需显隐切换与倒计时提示。
    await clickKeyVault(app, '#generate-record-btn')
    await fillKeyVaultInput(app, '#gen-system-name', 'order-service')
    await fillKeyVaultInput(app, '#gen-env', 'prod')
    await fillKeyVaultInput(app, '#gen-notes', '订单库核心备注-秘密')
    await clickKeyVault(app, '#generate-record-submit')

    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#detail-system-name")?.textContent'))
      .toBe('order-service')

    // 选中记录后未点击「显示明文」前，不得触发 getSecrets，仅展示脱敏分片与备注遮罩提示。
    const preRevealState = await inKeyVault<{
      shareText: string
      btnText: string
      hintHidden: boolean
      notesText: string
      auditActions: string[]
    }>(
      app,
      `(async () => {
        const audit = await window.keyVault.invoke('getAuditLog');
        return {
          shareText: document.querySelector("[data-share-index='0']")?.textContent || "",
          btnText: document.querySelector("#detail-toggle-shares-btn")?.textContent?.trim() || "",
          hintHidden: Boolean(document.querySelector("#detail-reveal-hint")?.hidden),
          notesText: document.querySelector("#detail-notes-text")?.textContent || "",
          auditActions: (audit.entries || []).map(e => e.action)
        };
      })()`
    )
    expect(preRevealState?.shareText).toContain('••••')
    expect(preRevealState?.shareText).toContain('SHAMIR1:3-5:1:')
    expect(preRevealState?.btnText).toBe('显示明文')
    expect(preRevealState?.hintHidden).toBe(true)
    expect(preRevealState?.notesText).toBe('点击上方「显示明文」查看备注')
    expect(preRevealState?.auditActions).not.toContain('secrets_revealed')

    // 点击「显示明文」后才调用 getSecrets 展示真实分片、备注及自动遮罩倒计时。
    await clickKeyVault(app, '#detail-toggle-shares-btn')
    await expect
      .poll(() =>
        inKeyVault(app, 'document.querySelector("[data-share-index=\'0\']")?.textContent || ""')
      )
      .not.toContain('••••')
    const revealedState = await inKeyVault<{
      btnText: string
      hintHidden: boolean
      hintText: string
      notesText: string
      auditActions: string[]
    }>(
      app,
      `(async () => {
        const audit = await window.keyVault.invoke('getAuditLog');
        return {
          btnText: document.querySelector("#detail-toggle-shares-btn")?.textContent?.trim() || "",
          hintHidden: Boolean(document.querySelector("#detail-reveal-hint")?.hidden),
          hintText: document.querySelector("#detail-reveal-hint")?.textContent || "",
          notesText: document.querySelector("#detail-notes-text")?.textContent || "",
          auditActions: (audit.entries || []).map(e => e.action)
        };
      })()`
    )
    expect(revealedState?.btnText).toContain('隐藏明文')
    expect(revealedState?.hintHidden).toBe(false)
    expect(revealedState?.hintText).toContain('自动遮罩')
    expect(revealedState?.notesText).toBe('订单库核心备注-秘密')
    expect(revealedState?.auditActions).toContain('secrets_revealed')

    // 再次点击按钮应立即重新恢复掩码。
    await clickKeyVault(app, '#detail-toggle-shares-btn')
    await expect
      .poll(() =>
        inKeyVault(app, 'document.querySelector("[data-share-index=\'0\']")?.textContent || ""')
      )
      .toContain('••••')
    expect(
      await inKeyVault(app, 'Boolean(document.querySelector("#detail-reveal-hint")?.hidden)')
    ).toBe(true)

    // 5. 测试结构化 KV1 密文生成与试解密验真。
    await clickKeyVault(app, '#detail-verify-btn')
    await fillKeyVaultInput(app, '#verify-plaintext-input', 'redis://10.0.0.8:6379')
    await clickKeyVault(app, '#verify-run-encrypt-btn')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#verify-ciphertext-output")?.value'))
      .toContain('KV1|order-service|prod|middleware|')
    const generatedCipher = await inKeyVault<string>(
      app,
      'document.querySelector("#verify-ciphertext-output")?.value || ""'
    )

    await clickKeyVault(app, '[data-verify-tab="decrypt"]')
    await fillKeyVaultInput(app, '#verify-ciphertext-input', generatedCipher || '')
    await clickKeyVault(app, '#verify-run-decrypt-btn')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#verify-decrypt-result")?.textContent'))
      .toContain('redis://10.0.0.8:6379')
    await clickKeyVault(app, '#verify-dialog [data-close-dialog="verify-dialog"]')

    // 6. 批量导入存量 XOR-3of3 记录并无损升级为 Shamir 3-of-5（指纹不变）。
    const rawKey = crypto.randomBytes(32)
    const s1 = crypto.randomBytes(32)
    const s2 = crypto.randomBytes(32)
    const s3 = Buffer.alloc(32)
    for (let i = 0; i < 32; i++) s3[i] = rawKey[i] ^ s1[i] ^ s2[i]
    const xorBatchJson = JSON.stringify([
      {
        systemName: 'legacy-pay',
        env: 'prod',
        scope: 'root-hkdf',
        keyVersion: 'v1',
        shares: [s1.toString('base64'), s2.toString('base64'), s3.toString('base64')]
      }
    ])

    await clickKeyVault(app, '#batch-import-btn')
    await fillKeyVaultInput(app, '#batch-import-json', xorBatchJson)
    await clickKeyVault(app, '#batch-import-submit')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#batch-import-result")?.textContent'))
      .toContain('新增 1 条')
    await clickKeyVault(app, '#batch-import-dialog [data-close-dialog="batch-import-dialog"]')

    // 选中 legacy-pay 并升级。
    await expect
      .poll(() =>
        inKeyVault(
          app,
          `(() => {
            const el = Array.from(document.querySelectorAll('.record-item')).find(n => n.textContent.includes('legacy-pay'));
            if (!el) return false;
            el.click();
            return true;
          })()`
        )
      )
      .toBe(true)
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#detail-system-name")?.textContent'))
      .toBe('legacy-pay')
    const fpBeforeUpgrade = await inKeyVault<string>(
      app,
      'document.querySelector("#detail-fingerprint")?.textContent || ""'
    )
    await clickKeyVault(app, '#detail-upgrade-btn')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#detail-mode-badge")?.textContent'))
      .toBe('Shamir 3-of-5')
    const fpAfterUpgrade = await inKeyVault<string>(
      app,
      'document.querySelector("#detail-fingerprint")?.textContent || ""'
    )
    expect(fpAfterUpgrade).toBe(fpBeforeUpgrade)

    // 7. 预览 Azure DevOps 导出 JSON，确认仅包含前 3 片，不包含第 4/5 片。
    await clickKeyVault(app, '#ado-export-btn')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#ado-export-preview")?.value'))
      .toContain('KeyVault_Share3')
    const adoPreview = await inKeyVault<string>(
      app,
      'document.querySelector("#ado-export-preview")?.value || ""'
    )
    expect(adoPreview).not.toContain('KeyVault_Share4')
    expect(adoPreview).not.toContain('KeyVault_Share5')
    await clickKeyVault(app, '#ado-export-dialog [data-close-dialog="ado-export-dialog"]')

    // 8. 打开保险箱管理弹窗，验证 #audit-log-list 渲染「创建保险箱」「生成密钥」等审计记录且无明文泄漏。
    await clickKeyVault(app, '#vault-manage-btn')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#vault-manage-dialog")?.open'))
      .toBe(true)
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#audit-log-list")?.innerText || ""'))
      .toContain('创建保险箱')
    const auditLogText = await inKeyVault<string>(
      app,
      'document.querySelector("#audit-log-list")?.innerText || ""'
    )
    expect(auditLogText).toContain('生成密钥')
    expect(auditLogText).toContain('查看明文')
    expect(auditLogText).toContain('导出 ADO')
    expect(auditLogText).not.toContain('SHAMIR1:')
    expect(auditLogText).not.toContain('订单库核心备注-秘密')
    await clickKeyVault(app, '#vault-manage-dialog [data-close-dialog="vault-manage-dialog"]')

    // 9. 截取工作台视图并验证锁定、Keyfile 2FA 拦截及正确密码+Keyfile重解锁。
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#detail-system-name")?.textContent'))
      .toBe('legacy-pay')
    await captureKeyVaultView(
      app,
      path.join(projectRoot, 'test-results/playwright/key-vault-workbench.png')
    )

    await clickKeyVault(app, '#lock-now-btn')
    await expect
      .poll(() => inKeyVault(app, 'document.body.innerText'))
      .toContain('解锁离线密钥保险箱')
    await expect
      .poll(() =>
        inKeyVault(
          app,
          'Boolean(document.querySelector("#unlock-keyfile-group")?.offsetParent !== null)'
        )
      )
      .toBe(true)
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#unlock-mode-pill")?.textContent'))
      .toBe('主密码 + Keyfile 2FA')

    await captureKeyVaultView(
      app,
      path.join(projectRoot, 'test-results/playwright/key-vault-locked.png')
    )

    // 未提供 .kvkey 时必须触发 KEYFILE_REQUIRED 拒绝。
    await fillKeyVaultInput(app, '#unlock-password', 'TeamVault#2026Strong')
    await clickKeyVault(app, '#unlock-password-submit')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#unlock-error")?.textContent'))
      .toContain('.kvkey')

    // 提供错误 .kvkey 时必须拒绝。
    await fillKeyVaultInput(app, '#unlock-password', 'TeamVault#2026Strong')
    await fillKeyVaultInput(app, '#unlock-keyfile-path', wrongKeyfilePath)
    await clickKeyVault(app, '#unlock-password-submit')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#unlock-error")?.textContent'))
      .toContain('主密码或 Keyfile 密钥文件错误')

    // 正确密码 + 正确 .kvkey 解锁成功。
    await fillKeyVaultInput(app, '#unlock-password', 'TeamVault#2026Strong')
    await fillKeyVaultInput(app, '#unlock-keyfile-path', teamKeyfilePath)
    await clickKeyVault(app, '#unlock-password-submit')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#vault-count-badge")?.textContent'))
      .toBe('2')

    // 10. Flow B：新建 2-of-3 多人共管保险箱并验证任意 2 片可解锁。
    await clickKeyVault(app, '#lock-now-btn')
    await clickKeyVault(app, '#unlock-switch-file-btn')
    await expect
      .poll(() => inKeyVault(app, 'document.body.innerText'))
      .toContain('团队离线密钥保险箱')

    const custodianVaultPath = path.join(vaultsDir, 'custodian.kvault')
    await clickKeyVault(app, '#landing-create-btn')
    await selectKeyVaultOption(app, '#create-unlock-mode', 'shamir-2of3')
    await fillKeyVaultInput(app, '#create-vault-name', '三人共管主库')
    await fillKeyVaultInput(app, '#create-vault-path', custodianVaultPath)
    await clickKeyVault(app, '#create-vault-submit')

    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#custodian-shares-dialog")?.open'))
      .toBe(true)
    const custodianShares = await inKeyVault<string[]>(
      app,
      `Array.from(document.querySelectorAll('[data-custodian-index]')).map(el => el.textContent || '')`
    )
    expect(custodianShares).toHaveLength(3)
    expect(custodianShares?.every((s) => s.startsWith('SHAMIR1:2-3:'))).toBe(true)

    await clickKeyVault(app, '#custodian-ack-checkbox')
    await clickKeyVault(app, '#custodian-confirm-btn')

    await clickKeyVault(app, '#generate-record-btn')
    await fillKeyVaultInput(app, '#gen-system-name', 'auth-gw')
    await fillKeyVaultInput(app, '#gen-env', 'prod')
    await clickKeyVault(app, '#generate-record-submit')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#detail-system-name")?.textContent'))
      .toBe('auth-gw')

    await clickKeyVault(app, '#lock-now-btn')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#unlock-mode-pill")?.textContent'))
      .toBe('2-of-3 多人共管')

    // 使用分片 #1 和 #3（跳过 #2）验证门限还原解锁。
    await fillKeyVaultInput(app, '#unlock-share-1', custodianShares![0])
    await fillKeyVaultInput(app, '#unlock-share-2', custodianShares![2])
    await clickKeyVault(app, '#unlock-shares-submit')
    await expect
      .poll(() => inKeyVault(app, 'document.querySelector("#detail-system-name")?.textContent'))
      .toBe('auth-gw')
  } finally {
    await app.close()
  }
})
