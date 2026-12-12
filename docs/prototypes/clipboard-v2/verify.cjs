const { chromium, expect } = require('@playwright/test')
const fs = require('node:fs')
const path = require('node:path')
/**
 * 在隔离页面检查队列顺序、异常停止和格式化，不访问真实剪贴板。
 * @returns {Promise<void>} 检查完成后关闭浏览器。
 * @throws 断言失败时报告差异。
 */
async function verify() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined })
  try {
    const page = await browser.newPage({ viewport: { width: 1030, height: 730 } })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.setContent(fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8'))
    const l = (x) => page.locator(x)
    await expect(l('.row')).toHaveCount(4)
    if (process.env.PREVIEW) await page.screenshot({ path: process.env.PREVIEW })
    await l('#reverse').click()
    await expect(l('.value').first()).toHaveText('report_reader')
    await l('#undo').click()
    await l('.value').first().click()
    await l('#entry').fill('test')
    await l('#yes').click()
    await expect(l('.field').first()).toHaveText('test')
    await l('#go').click()
    await l('#yes').click()
    await expect(l('.done')).toHaveCount(1)
    await l('#lost').click()
    await page.waitForTimeout(950)
    await expect(l('.done')).toHaveCount(1)
    await l('#go').click()
    await l('#go').click()
    await l('#yes').click()
    await expect(l('.done')).toHaveCount(4)
    await l('#scene').selectOption({ index: 1 })
    await l('#trim').check()
    await l('#unique').check()
    await expect(l('#out')).toHaveText("IN ('00128', '00136', '00187')")
    await page.getByText('JSON 数组', { exact: true }).click()
    await expect(l('#out')).toHaveText('["00128","00136","00187"]')
    await l('#history').click()
    await l('.row').nth(0).click()
    await l('.row').nth(2).click()
    await l('#go').click()
    await expect(l('.value').first()).toHaveText('00136')
    await page.setViewportSize({ width: 360, height: 780 })
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
    expect(errors).toEqual([])
    console.log('PASS')
  } finally {
    await browser.close()
  }
}
verify()
