const { chromium, expect } = require('@playwright/test')
const path = require('node:path')
const fs = require('node:fs')
/**
 * 将正式插件的样式和逻辑嵌入本地演示，便于离线交付。
 * @returns 单页 HTML。
 */
function bundle() {
  const read = (file) => fs.readFileSync(path.resolve(__dirname, file), 'utf8')
  return read('floating.html')
    .replace(
      /<link rel="stylesheet" href="([^"]+)"\s*\/?>/g,
      (_, file) => '<style>' + read(file) + '</style>'
    )
    .replace(
      /<script src="([^"]+)"><\/script>/g,
      (_, file) => '<script>' + read(file) + '</script>'
    )
}
/**
 * 验证跳过字段、重复点选、编辑与合并，检查焦点及既有值。
 * @returns 测试浏览器关闭后结束的 Promise。
 * @throws 断言失败时报告具体差异。
 */
async function verify() {
  const html = bundle()
  if (process.env.DEMO_HTML) fs.writeFileSync(process.env.DEMO_HTML, html)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined })
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 735 } })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.setContent(html)
    const fields = page.locator('.form input:disabled')
    const items = page.locator('.entries button')
    await expect(items).toHaveCount(4, { timeout: 2000 })
    for (const [field, i, value] of [
      ['#user', 3, 'report_reader'],
      ['#host', 0, '192.0.2.18'],
      ['#db', 2, 'OrderDB'],
      ['#port', 1, '3306']
    ]) {
      await page.locator(field).focus()
      if (i === 2 && process.env.PREVIEW) await page.screenshot({ path: process.env.PREVIEW })
      await items.nth(i).click()
      await expect(page.locator(field)).toBeFocused()
      await expect(page.locator(field)).toHaveValue(value)
    }
    await expect(fields.first()).toHaveValue('财务报表 · 只读')
    await expect(fields.last()).toHaveValue('utf8mb4')
    await items.nth(1).click()
    await expect(page.locator('#port')).toHaveValue('33063306')
    await expect(page.locator('.paste-board small')).toHaveText('已用 4 / 4')
    await page.getByText('重置进度').click()
    await page.getByText('按顺序').click()
    await expect(items.nth(1)).toBeDisabled()
    await page.locator('#edit').click()
    await page.locator('summary').click()
    await page.locator('.queue-edit select').selectOption({ index: 5 })
    await page.locator('textarea').first().fill("A'B")
    await expect(page.locator('pre')).toHaveText("IN ('A''B', '3306', 'OrderDB', 'report_reader')")
    await page.getByText('将合并结果加入队尾').click()
    await page.locator('.queue-edit .primary').click()
    await expect(items).toHaveCount(5)
    await page.setViewportSize({ width: 360, height: 740 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
    expect(errors).toEqual([])
    console.log('PASS')
  } finally {
    await browser.close()
  }
}
verify()
