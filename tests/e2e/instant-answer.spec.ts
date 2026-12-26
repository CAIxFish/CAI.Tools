import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const projectRoot = path.resolve(__dirname, '../..')

test('主搜索框万能即时答案：计算器、色块预览、Cron 解析与一键复制', async ({
  browserName: _browserName
}, testInfo) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-instant-answer-e2e-'))
  const dataRoot = path.join(root, 'data')
  const legacyRoot = path.join(root, 'legacy')
  await fs.mkdir(legacyRoot, { recursive: true })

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
    const input = page.locator('.search-input')
    await expect(input).toBeVisible()

    // 1. 数学表达式与人民币大写即时计算
    await input.fill('128 * 36 + 512')
    const card = page.locator('.instant-answer-wrapper')
    await expect(card).toBeVisible()
    await expect(card.locator('.instant-primary')).toHaveText('5120')
    await expect(card).toContainText('伍仟壹佰贰拾元整')

    // 点击人民币大写芯片验证真实写入系统剪贴板
    await card.locator('.instant-chip', { hasText: '人民币大写' }).click()
    const copiedRmb = await application.evaluate(({ clipboard }) => clipboard.readText())
    expect(copiedRmb).toBe('伍仟壹佰贰拾元整')

    // 2. 颜色值色块预览与 HEX / RGB / HSL 互转，并截取当前可见区域用于视觉验收
    await input.fill('#10b981')
    await expect(card.locator('.color-swatch-fill')).toBeVisible()
    await expect(card.locator('.instant-primary')).toHaveText('rgb(16, 185, 129)')
    await expect(card).toContainText('hsl(160, 84%, 39%)')
    await page.screenshot({ path: testInfo.outputPath('instant-answer-color.png') })

    // 3. Cron 5 段与 6 段表达式中文语义解析与未来触发时间
    await input.fill('cron 0 9 * * 1-5')
    await expect(card.locator('.instant-primary')).toHaveText('每个工作日（周一至周五）09:00 执行')
    await expect(card.locator('.instant-chip')).toHaveCount(3)

    await input.fill('0/10 * * * * ?')
    await expect(card.locator('.category-badge')).toHaveText('Cron 表达式（6 段）')
    await expect(card.locator('.instant-primary')).toHaveText('每隔 10 秒执行一次')
    await expect(card.locator('.instant-chip')).toHaveCount(3)
  } finally {
    await application?.close().catch(() => undefined)
    await fs.rm(root, { recursive: true, force: true })
  }
})
