const { chromium } = require('@playwright/test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

/** 在隔离浏览器中验证原型交互，生成供评审使用的可见区域截图。
 * @returns {Promise<void>} 浏览器关闭并报告结果后结束。
 * @throws {Error} 交互断言失败或页面出现异常时抛出。
 */
async function main() {
  const browser = await chromium.launch({
    executablePath:
      process.env.CLIPBOARD_REVIEW_BROWSER ||
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true
  })
  const page = await browser.newPage({
    viewport: { width: 1280, height: 850 },
    deviceScaleFactor: 1
  })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const output = path.resolve('test-results/playwright/clipboard-prototype')
  fs.mkdirSync(output, { recursive: true })
  try {
    await page.goto(
      process.env.CLIPBOARD_REVIEW_URL || pathToFileURL(path.join(__dirname, 'index.html')).href
    )
    const firstRecord = page.locator('[data-id="a"]')
    await firstRecord.waitFor()
    assert.deepEqual(
      await page.locator('.tabs button').evaluateAll((tabs) => tabs.map((tab) => tab.dataset.tab)),
      ['history', 'favorites']
    )
    assert.equal(await page.locator('#list [role=option]').count(), 7)
    assert.equal(await page.locator('#list').getAttribute('aria-multiselectable'), 'false')
    assert.deepEqual(await page.locator('.quick-key').allTextContents(), [
      'Alt+1',
      'Alt+2',
      'Alt+3',
      'Alt+4',
      'Alt+5'
    ])
    assert.equal(await page.locator('.check').count(), 0)
    const toolbar = await page.locator('.titlebar').boundingBox()
    const categories = await page.locator('.navigation').boundingBox()
    assert.ok(toolbar.height + categories.height <= 90)
    assert.equal(await page.getByRole('button', { name: /^粘贴/ }).isVisible(), true)
    const actions = await page.locator('.actions').boundingBox()
    const footer = await page.locator('.footer').boundingBox()
    assert.ok(actions.y + actions.height <= footer.y)
    await page.screenshot({ path: path.join(output, '01-history.png') })
    assert.equal(await page.locator('#detail').isVisible(), false)
    await firstRecord.click()
    await page.locator('[data-id="a"] + #detail').waitFor()
    assert.match(await page.locator('#detail').innerText(), /首页搜索支持按文件名查找/)
    assert.equal(await page.locator('#destination').isVisible(), false)
    await page.screenshot({ path: path.join(output, '10-inline-preview.png') })
    await firstRecord.dblclick()
    await page.locator('#destination').waitFor()
    await page.locator('#back').click()
    await page.keyboard.press('Alt+5')
    assert.match(await page.locator('#pasted').innerText(), /产品需求说明.pdf/)
    await page.locator('#back').click()
    await page.locator('#type-filter').selectOption('image')
    assert.equal(await page.locator('#list [role=option]').count(), 1)
    await page.locator('[data-id="c"]').click()
    const image = page.locator('.image-preview')
    await image.waitFor()
    await image.evaluate((element) => element.decode())
    assert.ok(await image.evaluate((element) => element.naturalWidth > 0))
    await page.screenshot({ path: path.join(output, '11-image-preview.png') })
    await page.keyboard.press('Alt+1')
    assert.match(await page.locator('#pasted').innerText(), /搜索界面草图/)
    await page.locator('#back').click()
    await page.locator('#type-filter').selectOption('all')
    await page.locator('#search').fill('会议室')
    assert.equal(await page.locator('#list [role=option]').count(), 1)
    await page.keyboard.press('Alt+1')
    assert.match(await page.locator('#pasted').innerText(), /会议室：松林/)
    await page.locator('#back').click()
    await page.locator('#search').fill('不存在的示例内容')
    assert.equal(await page.locator('#list [role=option]').count(), 0)
    await page.getByRole('button', { name: '清除搜索', exact: true }).click()
    assert.equal(await page.locator('#list [role=option]').count(), 7)
    await page.locator('#scenario').selectOption('merge')
    await page.getByRole('heading', { name: '合并预览' }).waitFor()
    await page.locator('#dock #detail').waitFor()
    await page.screenshot({ path: path.join(output, '02-merge.png') })
    await page.getByRole('button', { name: /合并粘贴/ }).click()
    assert.match(await page.locator('#pasted').innerText(), /会议室：松林/)
    await page.locator('#scenario').selectOption('normal')
    await page.getByRole('button', { name: '收藏', exact: true }).click()
    await page.locator('[data-tab="favorites"]').click()
    assert.equal(await page.locator('#list [role=option]').count(), 3)
    await page.screenshot({ path: path.join(output, '03-favorites.png') })
    await page.locator('#scenario').selectOption('missing')
    assert.equal(await page.getByRole('button', { name: '复制', exact: true }).isDisabled(), true)
    await page.screenshot({ path: path.join(output, '05-missing-file.png') })
    await page.getByRole('button', { name: '删除记录', exact: true }).click()
    assert.equal(await page.locator('#list [role=option]').count(), 6)
    await page.locator('#undo').click()
    assert.equal(await page.locator('#list [role=option]').count(), 7)
    await page.locator('#scenario').selectOption('failure')
    await page.getByRole('button', { name: /^粘贴/ }).click()
    assert.equal(await page.locator('#destination').isVisible(), false)
    assert.match(await page.locator('#toast').innerText(), /原窗口已关闭/)
    await page.locator('#pause').click()
    await page.locator('#add-demo').click()
    assert.equal(await page.locator('#list [role=option]').count(), 7)
    await page.locator('#resume').click()
    await page.locator('#add-demo').click()
    assert.equal(await page.locator('#list [role=option]').count(), 8)
    await page.locator('#scenario').selectOption('normal')
    await page.locator('[data-id="a"]').click()
    await page.getByRole('button', { name: '多选', exact: true }).click()
    assert.equal(await page.locator('.quick-key').count(), 0)
    await page.locator('[data-id="c"] .check').click()
    await page.locator('[data-id="a"] .check').click()
    assert.equal(
      await page.getByRole('button', { name: '合并复制', exact: true }).isDisabled(),
      true
    )
    await page.locator('#settings').click()
    await page.screenshot({ path: path.join(output, '06-settings.png') })
    await page.locator('#clear-history').click()
    await page.locator('#accept-confirm').click()
    await page.locator('[data-close]').first().click()
    assert.equal(await page.locator('#list [role=option]').count(), 2)
    await page.locator('#scenario').selectOption('empty')
    await page.getByText('下一次复制，从这里找回').waitFor()
    await page.screenshot({ path: path.join(output, '07-empty.png') })
    await page.locator('#scenario').selectOption('normal')
    await page.locator('#list').focus()
    await page.keyboard.press('ArrowDown')
    await page.locator('[data-id="b"].active').waitFor()
    assert.equal(await page.locator('#detail').isVisible(), false)
    await page.keyboard.press('Control+k')
    assert.equal(
      await page.locator('#search').evaluate((element) => element === document.activeElement),
      true
    )
    await page.setViewportSize({ width: 800, height: 720 })
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.screenshot({ path: path.join(output, '08-compact.png') })
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    )
    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    )
    await page.screenshot({ path: path.join(output, '09-mobile.png') })
    assert.deepEqual(errors, [])
    console.log(
      'PASS: history and favorites tabs, Alt+1–5 with filters, decoded image preview, double-click paste, opt-in merge, search, favorites, missing file, delete/undo, failed target, pause/resume, cleanup, keyboard and responsive layout; 10 screenshots.'
    )
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
