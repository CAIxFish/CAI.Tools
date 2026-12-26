import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const projectRoot = path.resolve(__dirname, '../..')

/**
 * 在匹配 URL 片段的插件 WebContentsView 中执行受控脚本。
 * @param application 隔离 Electron 实例。
 * @param fragment 页面 URL 片段。
 * @param script 执行脚本。
 * @returns 脚本返回值。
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
 * 截取指定插件 WebContentsView 当前可见区域截图（不与宿主窗口拼接）。
 * @param application 隔离 Electron 实例。
 * @param fragment 页面 URL 片段。
 * @param outputPath 输出 PNG 文件路径。
 * @returns 截图完成后的 Promise。
 */
async function capturePluginView(
  application: ElectronApplication,
  fragment: string,
  outputPath: string
): Promise<void> {
  const base64Png = await application.evaluate(async ({ webContents }, targetFragment) => {
    const contents = webContents
      .getAllWebContents()
      .find((item) => item.getURL().includes(targetFragment))
    if (!contents) return null
    const image = await contents.capturePage()
    return image.toPNG().toString('base64')
  }, fragment)
  expect(base64Png).toBeTruthy()
  await fs.writeFile(outputPath, Buffer.from(base64Png as string, 'base64'))
}

test('快捷短语与提示词库：主搜索框直搜、跳转填参复制与自定义创建', async ({
  browserName: _browserName
}, testInfo) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-snippets-e2e-'))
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

    // 1. 主搜索框检索 Docker 常用命令触发词 ;dk-logs 并验证列表展示
    await input.fill(';dk-logs')
    const snippetList = page.locator('[data-testid="snippet-result-list"]')
    await expect(snippetList).toBeVisible()
    await expect(snippetList).toContainText('Docker 实时查看容器日志')
    await expect(snippetList).toContainText(';dk-logs')
    await page.screenshot({ path: testInfo.outputPath('snippets-search-docker.png') })

    // 2. 主搜索框检索含交互填空的 aihot.news 提示词并点击跳转到设置页「快捷短语」工作区填参
    await input.fill('双层解释法')
    const explainRow = page.locator('[data-snippet-id="aihot:explain-twice"]')
    await expect(explainRow).toBeVisible()
    await explainRow.click()

    // 等待设置插件 WebContentsView 加载并定位到「双层解释法」正文内容
    await expect
      .poll(
        () =>
          inPlugin(
            application!,
            '127.0.0.1:15177',
            `(() => {
              const page = document.querySelector('[data-testid="snippets-page"]')
              const title = document.querySelector('[data-testid="snippet-detail-title"]')?.textContent?.trim()
              const preview = document.querySelector('[data-testid="snippet-rendered-preview"]')?.textContent?.trim()
              const tabs = Array.from(document.querySelectorAll('.category-tab')).map((el) => el.textContent?.replace(/\\s+/g, ' ').trim())
              return page && title && preview ? { title, previewLen: preview.length, tabs } : null
            })()`
          ),
        { timeout: 15000 }
      )
      .toMatchObject({
        title: '双层解释法',
        tabs: expect.arrayContaining(['全部56', 'AI 提示词28', 'Docker14', 'SQL Server14'])
      })

    // 3. 在设置页填写交互变量并验证实时渲染预览更新与「复制结果」写入真实剪贴板
    await inPlugin(
      application,
      '127.0.0.1:15177',
      `(() => {
        const varInput = document.querySelector('[data-testid="snippet-var-input-0"]')
        if (!varInput) return false
        varInput.value = '分布式事务 Saga 模式'
        varInput.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`
    )

    await expect
      .poll(() =>
        inPlugin(
          application!,
          '127.0.0.1:15177',
          `document.querySelector('[data-testid="snippet-rendered-preview"]')?.textContent || ''`
        )
      )
      .toContain('分布式事务 Saga 模式')

    // 截取设置插件可见区域截图用于视觉验收
    await capturePluginView(
      application,
      '127.0.0.1:15177',
      testInfo.outputPath('snippets-setting-aihot.png')
    )

    await inPlugin(
      application,
      '127.0.0.1:15177',
      `(() => {
        document.querySelector('[data-testid="snippet-copy-btn"]')?.click()
        return true
      })()`
    )

    await expect
      .poll(() => application!.evaluate(({ clipboard }) => clipboard.readText()))
      .toContain('分布式事务 Saga 模式')

    // 4. 切换到 SQL Server 分类验证内置 DBA 常用命令可见
    await inPlugin(
      application,
      '127.0.0.1:15177',
      `(() => {
        document.querySelector('[data-testid="snippet-tab-sqlserver"]')?.click()
        return true
      })()`
    )
    await expect
      .poll(() =>
        inPlugin(
          application!,
          '127.0.0.1:15177',
          `Array.from(document.querySelectorAll('[data-testid="snippet-list-item"]')).map((el) => el.textContent?.trim() || '').join('\\n')`
        )
      )
      .toContain('SQL Server 排查阻塞与锁等待链')

    // 5. 新建一条自定义短语并验证保存后出现在列表中
    await inPlugin(
      application,
      '127.0.0.1:15177',
      `(() => {
        document.querySelector('[data-testid="snippet-create-btn"]')?.click()
        return true
      })()`
    )
    await expect
      .poll(() =>
        inPlugin(
          application!,
          '127.0.0.1:15177',
          `Boolean(document.querySelector('[data-testid="snippet-editor-form"]'))`
        )
      )
      .toBe(true)

    await inPlugin(
      application,
      '127.0.0.1:15177',
      `(() => {
        const setVal = (sel, val) => {
          const el = document.querySelector(sel)
          el.value = val
          el.dispatchEvent(new Event('input', { bubbles: true }))
        }
        setVal('[data-testid="snippet-edit-title"]', 'E2E 联调短语')
        setVal('[data-testid="snippet-edit-keyword"]', ';e2e-ping')
        setVal('[data-testid="snippet-edit-content"]', 'Ping {{date}} OK')
        document.querySelector('[data-testid="snippet-save-btn"]')?.click()
        return true
      })()`
    )

    await expect
      .poll(() =>
        inPlugin(
          application!,
          '127.0.0.1:15177',
          `document.querySelector('[data-testid="snippet-detail-title"]')?.textContent?.trim() || ''`
        )
      )
      .toBe('E2E 联调短语')
  } finally {
    await application?.close().catch(() => undefined)
    await fs.rm(root, { recursive: true, force: true })
  }
})
