import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
  type TestInfo
} from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const projectRoot = path.resolve(__dirname, '../..')
const pluginUrl = '/string-tools/public/index.html'

/**
 * 在实际插件视图中执行界面验证，不访问真实数据目录。
 * @param app 隔离的 Electron 实例。
 * @param script 需要在插件执行的脚本。
 * @returns 界面脚本结果；尚未加载时返回 null。
 */
async function inPlugin(app: ElectronApplication, script: string): Promise<any> {
  return app.evaluate(
    async ({ webContents }, { fragment, source }) => {
      const view = webContents.getAllWebContents().find((item) => item.getURL().includes(fragment))
      if (!view || view.isLoading()) return null
      return view.executeJavaScript(source)
    },
    { fragment: pluginUrl, source: script }
  )
}

/**
 * 从源码启动携带显式隔离目录的 Electron。
 * @param root 本测试独立拥有的数据目录。
 * @returns 启动后的实例。
 */
async function launch(root: string): Promise<ElectronApplication> {
  await fs.mkdir(path.join(root, 'legacy'), { recursive: true })
  return electron.launch({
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
}

/**
 * 先销毁本测试插件视图和 Worker，再关闭 Electron 的调试上下文。
 * @param app 当前测试拥有的实例，可为空。
 * @returns 视图与进程正常退出后结束的 Promise。
 */
async function closeApp(app: ElectronApplication | null): Promise<void> {
  if (!app) return
  // WebContentsView 在退出搜索前仍被调试器跟踪，先走宿主的明确终止插件流程。
  await inPlugin(app, 'window.ztools.outPlugin(true)')
  await app.close()
}

/**
 * 通过真实宿主搜索结果打开指令，并等待插件正文就绪。
 * @param app 隔离实例。
 * @param query 搜索指令。
 * @param leave 是否先退出当前插件。
 * @returns 打开完成后结束的 Promise。
 */
async function openCommand(app: ElectronApplication, query: string, leave = true): Promise<void> {
  if (leave) await inPlugin(app, 'window.ztools.outPlugin()')
  // 点击前先确认是否已有缓存的插件页面：首次加载时宿主会在页面就绪后才异步派发进入事件。
  const hadPage = await app.evaluate(async ({ webContents }, fragment) => {
    const view = webContents.getAllWebContents().find((item) => item.getURL().includes(fragment))
    return Boolean(view && !view.isLoading())
  }, pluginUrl)
  const host = await app.firstWindow()
  const search = host.locator('.search-input')
  await expect(search).toBeVisible()
  await search.fill('')
  await search.press('Backspace')
  await search.fill(query)
  const item = host.locator('.app-item, .list-item').filter({ hasText: query }).first()
  await expect(item).toBeVisible()
  await item.click()
  await expect
    .poll(() =>
      inPlugin(
        app,
        'Boolean(document.querySelector("#quick-actions [aria-pressed]") && document.querySelector("#source"))'
      )
    )
    .toBe(true)
  if (hadPage) return
  // 首次进入时 handlePluginEnter 会读取剪贴板并覆盖原文，完成时同步聚焦原文编辑区。
  // 等这一轮进入处理结束后再允许测试输入，避免预填内容在输入之后覆盖测试数据。
  await expect.poll(() => inPlugin(app, 'document.activeElement?.id === "source"')).toBe(true)
}

/**
 * 使用原生文本输入更新原文，确保实际 input 事件触发预览。
 * @param app 隔离实例。
 * @param value 原文。
 * @returns 输入完成后结束的 Promise。
 */
async function enterText(app: ElectronApplication, value: string): Promise<void> {
  await app.evaluate(
    async ({ webContents }, { fragment, text }) => {
      const view = webContents.getAllWebContents().find((item) => item.getURL().includes(fragment))
      if (!view) throw new Error('未找到插件正文')
      // 先聚焦插件视图本身，确保原生输入落到该编辑区而不是被宿主窗口吞掉。
      view.focus()
      await view.executeJavaScript(
        'document.querySelector("#source").focus(); document.querySelector("#source").select()'
      )
      await view.insertText(text)
    },
    { fragment: pluginUrl, text: value }
  )
  // 输入后立即校验原文，避免焦点或预填问题被后续断言误读为产品缺陷。
  await expect.poll(() => inPlugin(app, 'document.querySelector("#source").value')).toBe(value)
}

/**
 * 从完整动作列表点选当前步骤工具。
 * @param app 隔离实例。
 * @param tool 工具标识。
 * @returns 切换完成后结束的 Promise。
 */
async function selectTool(app: ElectronApplication, tool: string): Promise<void> {
  await inPlugin(
    app,
    `(() => {document.querySelector('[data-action=toggle-tools]').click();document.querySelector('#tool-choices [data-tool="'+${JSON.stringify(tool)}+'"]').click()})()`
  )
  // 单项测试单独检查规则保护，其余用例明确放弃可能存在的草稿。
  await inPlugin(app, 'document.querySelector("[data-action=guard-discard]")?.click()')
}

/**
 * 通过工具控件改变选项，兼容分段按钮和表单字段。
 * @param app 隔离实例。
 * @param options 选项值。
 * @returns 变更完成后结束的 Promise。
 */
async function setOptions(
  app: ElectronApplication,
  options: Record<string, string | boolean>
): Promise<void> {
  await inPlugin(
    app,
    `(() => { for(const [key,value] of Object.entries(${JSON.stringify(options)})) {
    const field=document.querySelector('#options [data-option="'+key+'"]');
    if(field){ if(field.type==='checkbox')field.checked=value;else field.value=value;field.dispatchEvent(new Event(field.tagName==='SELECT'||field.type==='checkbox'?'change':'input',{bubbles:true})); }
    else {const button=document.querySelector('#options [data-action="option-mode"][data-key="'+key+'"][data-value="'+value+'"]'); if(!button)throw new Error('缺少选项:'+key);button.click();}
  } })()`
  )
}

/**
 * 等待当前预览完成并检查完整结果。
 * @param app 隔离实例。
 * @param value 预期文本。
 * @returns 校验完成后结束的 Promise。
 */
async function outputIs(app: ElectronApplication, value: string): Promise<void> {
  await expect.poll(() => inPlugin(app, 'document.querySelector("#output").value')).toBe(value)
}

/**
 * 截取插件视图当前区域，截图前必须已验证稳定正文。
 * @param app 隔离实例。
 * @param info 当前测试输出上下文。
 * @param name 图片名称。
 * @returns 截图保存完成后结束的 Promise。
 */
async function capture(app: ElectronApplication, info: TestInfo, name: string): Promise<void> {
  // 先等模态退出与合成帧完成，防止正文已更新而截图仍是上一帧的命名表单。
  await expect.poll(() => inPlugin(app, 'document.querySelector("#modal").open')).toBe(false)
  await inPlugin(
    app,
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
  )
  const data = await app.evaluate(async ({ webContents }, fragment) => {
    const view = webContents.getAllWebContents().find((item) => item.getURL().includes(fragment))
    if (!view) throw new Error('未找到插件视图')
    return (await view.capturePage()).toPNG().toString('base64')
  }, pluginUrl)
  const body = Buffer.from(data, 'base64')
  await fs.writeFile(info.outputPath(`${name}.png`), body)
  await info.attach(name, { body, contentType: 'image/png' })
}

/**
 * 保存当前草稿为常用流，检验命名后真实界面状态。
 * @param app 隔离实例。
 * @param name 常用流名称。
 * @returns 保存完成后结束的 Promise。
 */
async function saveFlow(app: ElectronApplication, name: string): Promise<void> {
  await inPlugin(
    app,
    'document.querySelector("#workspace-menu summary").click();document.querySelector("[data-action=save-as]")?.hidden===false?document.querySelector("[data-action=save-as]").click():document.querySelector("[data-action=save]").click()'
  )
  await expect
    .poll(() => inPlugin(app, 'Boolean(document.querySelector("#preset-name"))'))
    .toBe(true)
  await inPlugin(
    app,
    `document.querySelector('#preset-name').value=${JSON.stringify(name)};document.querySelector('#name-form').requestSubmit()`
  )
  await expect
    .poll(() => inPlugin(app, 'document.querySelector("#chain-name").textContent'))
    .toBe(name)
}

test('快捷动作、上下布局和连续处理，并保护已保存的规则', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-string-ux-'))
  let app: ElectronApplication | null = null
  try {
    app = await launch(root)
    await openCommand(app, '字符串处理', false)
    // 推荐不自动改变动作，用户点选后才执行转换。
    await enterText(app, '001\n001\n002')
    await outputIs(app, '001\n001\n002')
    expect(await inPlugin(app, 'document.querySelector("#suggestion").dataset.tool')).toBe('sql')
    expect(
      await inPlugin(app, 'document.querySelector("#suggestions button:last-child").dataset.tool')
    ).toBe('unique-lines')
    await capture(app, test.info(), 'string-tools-suggestion')
    await inPlugin(app, 'document.querySelector("#suggestions button:last-child").click()')
    await outputIs(app, '001\n002')
    await inPlugin(app, 'document.querySelector("#suggestion").click()')
    await outputIs(app, "'001','002'")
    expect(await inPlugin(app, 'document.querySelector("#run-summary").textContent')).toContain(
      '去重 1 项'
    )
    await inPlugin(app, 'document.querySelector("[data-action=toggle-tools]").click()')
    await capture(app, test.info(), 'string-tools-picker')
    await inPlugin(
      app,
      `const search = document.querySelector('#tool-search')
      search.value = '逗号转多行'
      search.dispatchEvent(new Event('input', {bubbles: true}))
      search.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}))`
    )
    await enterText(app, 'alpha，beta,alpha')
    await outputIs(app, 'alpha\nbeta\nalpha')
    expect(
      await inPlugin(
        app,
        'document.querySelector("#quick-actions [aria-pressed=true]").dataset.tool'
      )
    ).toBe('comma-to-lines')
    expect(await inPlugin(app, 'document.querySelector(".step-rail").hidden')).toBe(true)
    expect(await inPlugin(app, 'document.querySelector("#intermediate").hidden')).toBe(true)
    expect(
      await inPlugin(
        app,
        'document.querySelector("#source").getBoundingClientRect().bottom < document.querySelector("#output").getBoundingClientRect().top'
      )
    ).toBe(true)
    await capture(app, test.info(), 'string-tools-quick-actions')
    await inPlugin(app, 'document.querySelector("[data-action=toggle-add]").click()')
    expect(await inPlugin(app, 'document.querySelector(".step-rail").hidden')).toBe(true)
    await outputIs(app, 'alpha\nbeta\nalpha')
    await inPlugin(
      app,
      'document.querySelector("[data-action=add-tool][data-tool=unique-lines]").click()'
    )
    await outputIs(app, 'alpha\nbeta')
    expect(await inPlugin(app, 'document.querySelector(".step-rail").hidden')).toBe(false)
    expect(await inPlugin(app, 'document.querySelector("#suggestions").hidden')).toBe(true)
    await capture(app, test.info(), 'string-tools-quick-chain')
    await inPlugin(app, 'document.querySelector("#delete-step").click()')
    await outputIs(app, 'alpha\nbeta\nalpha')
    await inPlugin(
      app,
      'document.querySelector("#workspace-menu summary").click();document.querySelector("#favorites button").click()'
    )
    await enterText(app, 'alpha\nbeta')
    await outputIs(app, "'alpha','beta'")
    expect(await inPlugin(app, 'document.querySelector("#intermediate").hidden')).toBe(true)

    // 改动规则后取消切换，原文、工具和配置都必须保留。
    await setOptions(app, { wrap: true })
    await inPlugin(
      app,
      `(() => {document.querySelector('[data-action=toggle-tools]').click();document.querySelector('#tool-choices [data-tool=lines]').click()})()`
    )
    expect(await inPlugin(app, 'document.querySelector("#modal").open')).toBe(true)
    await inPlugin(app, 'document.querySelector("[data-action=close-modal]").click()')
    expect(await inPlugin(app, 'document.querySelector("#current-tool").dataset.tool')).toBe('sql')
    expect(await inPlugin(app, 'document.querySelector("#source").value')).toBe('alpha\nbeta')
    await outputIs(app, "('alpha','beta')")

    await selectTool(app, 'lines')
    await outputIs(app, 'alpha\nbeta')
    await inPlugin(
      app,
      'document.querySelector("[data-action=toggle-add]").click();document.querySelector("[data-action=add-tool][data-tool=case]").click()'
    )
    expect(await inPlugin(app, 'document.querySelector(".step-rail").hidden')).toBe(false)
    expect(await inPlugin(app, 'document.querySelector("#intermediate").hidden')).toBe(false)
    await inPlugin(app, 'document.querySelector("#delete-step").click()')
    expect(await inPlugin(app, 'document.querySelector("#intermediate").hidden')).toBe(true)
    await outputIs(app, 'alpha\nbeta')
    // 用启动器指令读取本次剪贴板输入，覆盖 LF 和 CRLF。
    await inPlugin(app, '(() => { window.stringTools.readClipboard = () => "x\\r\\ny\\nz" })()')
    await openCommand(app, '删除换行')
    await outputIs(app, 'xyz')
    expect(
      await inPlugin(
        app,
        'document.querySelector("#quick-actions [aria-pressed=true]").dataset.tool'
      )
    ).toBe('remove-newlines')
  } finally {
    await closeApp(app)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('快捷动作按实际选用排序，固定和计数在重启后保留', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-string-quick-actions-'))
  const buttons =
    'Array.from(document.querySelectorAll("#quick-actions button"), item => item.dataset.tool)'
  const openManage =
    'document.querySelector("#workspace-menu summary").click();document.querySelector("[data-action=manage-quick-actions]").click()'
  let app: ElectronApplication | null = null
  try {
    app = await launch(root)
    await openCommand(app, '字符串处理', false)
    expect(await inPlugin(app, buttons)).toEqual([
      'comma-to-lines',
      'lines-to-comma',
      'remove-newlines',
      'unique-lines'
    ])

    // 从完整列表点选动作，频率达到后它可以进入顶部快捷区。
    await selectTool(app, 'replace')
    await selectTool(app, 'json-format')
    await selectTool(app, 'replace')
    await enterText(app, '第一次预览')
    await enterText(app, '第二次预览')
    expect(await inPlugin(app, buttons)).toEqual([
      'replace',
      'json-format',
      'comma-to-lines',
      'lines-to-comma'
    ])
    await inPlugin(app, openManage)
    expect(
      await inPlugin(
        app,
        'document.querySelector("[data-action=toggle-pin][data-tool=replace]").parentElement.querySelector("small").textContent'
      )
    ).toBe('使用 2 次')
    await inPlugin(
      app,
      'document.querySelector("[data-action=toggle-pin][data-tool=case]").click()'
    )
    expect(await inPlugin(app, buttons)).toEqual([
      'case',
      'replace',
      'json-format',
      'comma-to-lines'
    ])
    await inPlugin(app, 'document.querySelector("[data-action=close-modal]").click()')
    await closeApp(app)
    app = null

    app = await launch(root)
    await openCommand(app, '字符串处理', false)
    expect(await inPlugin(app, buttons)).toEqual([
      'case',
      'replace',
      'json-format',
      'comma-to-lines'
    ])
    await inPlugin(app, openManage)
    expect(
      await inPlugin(
        app,
        'document.querySelector("[data-action=toggle-pin][data-tool=case]").textContent'
      )
    ).toBe('取消固定')
    await inPlugin(
      app,
      'document.querySelector("[data-action=toggle-pin][data-tool=case]").click()'
    )
    expect(await inPlugin(app, buttons)).toEqual([
      'replace',
      'json-format',
      'comma-to-lines',
      'lines-to-comma'
    ])
  } finally {
    await closeApp(app)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('统一工作台支持现有转换和新增编解码，错误不发布旧结果', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-string-codecs-'))
  let app: ElectronApplication | null = null
  try {
    app = await launch(root)
    await openCommand(app, '字符串处理', false)
    expect(await inPlugin(app, 'document.querySelectorAll("#favorites button").length')).toBe(3)
    await selectTool(app, 'sql')
    await enterText(app, "42\nO'Reilly\n00123\n90071992547409931234\n42")
    await outputIs(app, "42,'O''Reilly','00123',90071992547409931234")
    await setOptions(app, { wrap: true })
    await outputIs(app, "(42,'O''Reilly','00123',90071992547409931234)")
    await setOptions(app, { mode: 'number' })
    await expect.poll(() => inPlugin(app!, 'document.querySelector("#copy").disabled')).toBe(true)
    await outputIs(app, '')

    await selectTool(app, 'case')
    await setOptions(app, { mode: 'camel' })
    await enterText(app, 'HTTPResponse user_id\nsecond-name')
    await outputIs(app, 'httpResponseUserId\nsecondName')
    await selectTool(app, 'unicode')
    await enterText(app, String.raw`\u4e2d\u6587\uD83D\uDE00`)
    await outputIs(app, '中文😀')
    await enterText(app, String.raw`\uD800`)
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
      .toContain('未配对')

    await selectTool(app, 'lines')
    await setOptions(app, { sort: 'natural', keyword: 'item' })
    await enterText(app, 'item10\nother\nitem2\nitem2')
    await outputIs(app, 'item2\nitem10')
    await setOptions(app, { sort: 'number', keyword: '' })
    await enterText(app, '9007199254740993\n9007199254740992\n-2')
    await outputIs(app, '-2\n9007199254740992\n9007199254740993')
    await selectTool(app, 'replace')
    await inPlugin(app, 'document.querySelector("#options .advanced summary").click()')
    await setOptions(app, { search: ',', replacement: '\\n', interpretNewlines: true })
    await enterText(app, 'item-12,thing-34')
    await outputIs(app, 'item-12\nthing-34')
    await setOptions(app, { interpretNewlines: false })
    await outputIs(app, 'item-12\\nthing-34')
    // 预览框会规范化 CRLF，复制交给宿主的仍是实际结果。
    await setOptions(app, { replacement: '\\r\\n', interpretNewlines: true })
    await outputIs(app, 'item-12\nthing-34')
    expect(
      await inPlugin(
        app,
        '(() => { let copied; const copy = window.ztools.copyText; window.ztools.copyText = (text) => { copied = text; return true }; try { document.querySelector("#copy").click(); return copied } finally { window.ztools.copyText = copy } })()'
      )
    ).toBe('item-12\r\nthing-34')
    await setOptions(app, { search: '(\\w+)-(\\d+)', replacement: '$2:$1', regex: true })
    await enterText(app, 'item-12 thing-34')
    await outputIs(app, '12:item 34:thing')
    await setOptions(app, { search: '(a+)+$' })
    await enterText(app, 'a'.repeat(60) + '!')
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
      .toContain('超时')
    await enterText(app, 'a'.repeat(60) + '!')
    // 普通退出缓存页面而不销毁；跨过单步超时边界，确认退出通知确实取消了旧 Worker。
    await inPlugin(app, 'window.ztools.outPlugin()')
    await new Promise<void>((resolve) => setTimeout(resolve, 1300))
    expect(await inPlugin(app, 'document.querySelector("#status").textContent')).not.toContain(
      '超时'
    )
    await openCommand(app, 'URL解码', false)
    // 缓存页重入的进入事件异步派发，必须等脏链拦截弹窗真正打开后再取消，否则点击空转。
    await expect.poll(() => inPlugin(app!, 'document.querySelector("#modal").open')).toBe(true)
    await inPlugin(app, 'document.querySelector("[data-action=close-modal]").click()')
    await expect.poll(() => inPlugin(app!, 'document.querySelector("#modal").open')).toBe(false)
    // 取消切换保留旧工具与原文，并恢复退出时暂停的预览。
    expect(await inPlugin(app, 'document.querySelector("#current-tool").dataset.tool')).toBe(
      'replace'
    )
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
      .toContain('超时')
    await selectTool(app, 'url')
    await enterText(app, '%E4%B8%AD%E6%96%87%F0%9F%98%80+a')
    await outputIs(app, '中文😀+a')
    await setOptions(app, { plusAsSpace: true })
    await outputIs(app, '中文😀 a')
    await enterText(app, '%2520')
    await outputIs(app, '%20')
    await setOptions(app, { mode: 'encode' })
    await enterText(app, '中文😀 a')
    await outputIs(app, encodeURIComponent('中文😀 a'))

    await selectTool(app, 'base64')
    await enterText(app, Buffer.from('中文😀\n').toString('base64'))
    await outputIs(app, '中文😀\n')
    await enterText(app, '/w==')
    await expect.poll(() => inPlugin(app!, 'document.querySelector("#copy").disabled')).toBe(true)
    await outputIs(app, '')
    await selectTool(app, 'json')
    await enterText(app, JSON.stringify('中文\n"hello"\\'))
    await outputIs(app, '中文\n"hello"\\')
    await enterText(app, '{"a":1}')
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
      .toContain('字符串')
    await setOptions(app, { mode: 'encode' })
    await enterText(app, '中文\n"hello"\\')
    await outputIs(app, JSON.stringify('中文\n"hello"\\'))
    await capture(app, test.info(), 'string-tools-json')
    // 清除测试媒体覆盖后，验证系统主题实际传播到插件样式。
    const pluginPage = app
      .context()
      .pages()
      .find((page) => page.url().includes(pluginUrl))
    expect(pluginPage).toBeTruthy()
    await pluginPage!.emulateMedia({ colorScheme: null })
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = 'dark'
    })
    await expect.poll(() => inPlugin(app!, 'document.documentElement.dataset.theme')).toBe('dark')
    await capture(app, test.info(), 'string-tools-dark')
    await app.evaluate(({ nativeTheme }) => {
      nativeTheme.themeSource = 'light'
    })
    await expect.poll(() => inPlugin(app!, 'document.documentElement.dataset.theme')).toBe('light')

    // 默认窗口和小窗口都检查真实插件几何布局，截图仅包含当前插件可见区域。
    await app.evaluate(({ webContents, BrowserWindow }, fragment) => {
      const contents = webContents
        .getAllWebContents()
        .find((item) => item.getURL().includes(fragment))
      if (!contents) throw new Error('插件尚未加载')
      const owner = BrowserWindow.getAllWindows().find((win) =>
        win.contentView.children.some((view: any) => view.webContents?.id === contents.id)
      )
      const view = owner?.contentView.children.find(
        (view: any) => view.webContents?.id === contents.id
      )
      if (!view) throw new Error('未找到插件 WebContentsView')
      view.setBounds({ ...view.getBounds(), width: 560, height: 440 })
    }, pluginUrl)
    await expect
      .poll(() =>
        inPlugin(
          app!,
          'document.documentElement.scrollWidth <= innerWidth && document.querySelector("#source").getBoundingClientRect().height >= 60'
        )
      )
      .toBe(true)
    await capture(app, test.info(), 'string-tools-small')
  } finally {
    await closeApp(app)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('开发动作支持启动器、固定、连续处理和重启恢复', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-string-dev-actions-'))
  let app: ElectronApplication | null = null
  try {
    app = await launch(root)
    await openCommand(app, '字符串处理', false)
    // 验证启动器读取本次输入，同时避免依赖真实桌面剪贴板的可用性。
    await inPlugin(
      app,
      '(() => { globalThis.devClipboard = "https://example.test/?q=a+b&q=c"; window.stringTools.readClipboard = () => devClipboard })()'
    )
    await openCommand(app, 'URL 参数转 JSON')
    await outputIs(app, JSON.stringify({ q: ['a b', 'c'] }, null, 2))
    await enterText(app, '?q=%FF')
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
      .toContain('URL 编码')
    await outputIs(app, '')
    expect(await inPlugin(app, 'document.querySelector("#copy").disabled')).toBe(true)

    await inPlugin(app, 'globalThis.devClipboard = "1700000000123"')
    await openCommand(app, 'Unix 时间戳转 UTC')
    await outputIs(app, '2023-11-14T22:13:20.123Z')
    await enterText(app, '-1')
    await setOptions(app, { unit: 'milliseconds' })
    await outputIs(app, '1969-12-31T23:59:59.999Z')

    await inPlugin(
      app,
      'document.querySelector("#workspace-menu summary").click();document.querySelector("[data-action=manage-quick-actions]").click()'
    )
    await inPlugin(
      app,
      'document.querySelector("[data-action=toggle-pin][data-tool=timestamp-utc]").click()'
    )
    expect(
      await inPlugin(app, 'document.querySelector("#quick-actions button").dataset.tool')
    ).toBe('timestamp-utc')
    await inPlugin(app, 'document.querySelector("[data-action=close-modal]").click()')

    // URL 参数解析可以继续做 JSON 压缩，保存后从动态指令重新执行。
    await selectTool(app, 'url-query')
    await enterText(app, '?q=a+b&q=c')
    await inPlugin(
      app,
      'document.querySelector("[data-action=toggle-add]").click();document.querySelector("[data-action=add-tool][data-tool=json-format]").click()'
    )
    await setOptions(app, { mode: 'compact' })
    const expected = '{"q":["a b","c"]}'
    await outputIs(app, expected)
    await saveFlow(app, '压缩 URL 参数')
    await closeApp(app)
    app = null

    app = await launch(root)
    await openCommand(app, '字符串流 压缩 URL 参数', false)
    await enterText(app, '?q=a+b&q=c')
    await outputIs(app, expected)
    expect(await inPlugin(app, 'document.querySelectorAll("#steps [role=tab]").length')).toBe(2)
    expect(
      await inPlugin(app, 'document.querySelector("#quick-actions button").dataset.tool')
    ).toBe('timestamp-utc')
  } finally {
    await closeApp(app)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('JSON 搜索入口校验本次剪贴板并可与反转义组成处理流', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-string-json-document-'))
  let app: ElectronApplication | null = null
  try {
    app = await launch(root)
    await openCommand(app, '字符串处理', false)
    const compact = String.raw`{"id":9007199254740993,"id":"\u0061\/"}`
    const formatted = '{\n  "id": 9007199254740993,\n  "id": "\\u0061\\/"\n}'
    // 使用受控剪贴板验证宿主搜索入口，避免覆盖用户桌面剪贴板。
    await inPlugin(
      app,
      `(() => { globalThis.testJsonClipboard = ${JSON.stringify(compact)}; window.stringTools.readClipboard = () => globalThis.testJsonClipboard })()`
    )
    await openCommand(app, 'JSON 格式化')
    await outputIs(app, formatted)
    expect(await inPlugin(app, 'document.querySelector("#source-note").textContent')).toBe(
      '来自剪贴板'
    )
    await capture(app, test.info(), 'string-tools-json-format')

    const invalid = '{\r\n  "id": 1,\r\n}'
    await enterText(app, invalid.replaceAll('\r\n', '\n'))
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
      .toContain('第 3 行，第 1 列')
    await outputIs(app, '')
    expect(await inPlugin(app, 'document.querySelector("#copy").disabled')).toBe(true)

    // 同一个缓存工作台用新剪贴板内容重入，并明确切换成压缩模式。
    await inPlugin(app, `globalThis.testJsonClipboard = ${JSON.stringify(formatted)}`)
    await openCommand(app, 'JSON 压缩')
    await outputIs(app, compact)
    await selectTool(app, 'json')
    await enterText(app, JSON.stringify(compact))
    await outputIs(app, compact)
    await inPlugin(
      app,
      'document.querySelector("[data-action=toggle-add]").click();document.querySelector("[data-action=add-tool][data-tool=json-format]").click()'
    )
    await outputIs(app, formatted)
    await saveFlow(app, '格式化转义 JSON')
    await inPlugin(app, `globalThis.testJsonClipboard = ${JSON.stringify(JSON.stringify(compact))}`)
    await openCommand(app, '字符串流 格式化转义 JSON')
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#source-note").textContent'))
      .toBe('来自剪贴板')
    await outputIs(app, formatted)
  } finally {
    await closeApp(app)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('常用流支持跨步骤、复制编辑、动态指令和实例重启恢复', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-string-flows-'))
  let app: ElectronApplication | null = null
  try {
    app = await launch(root)
    await openCommand(app, '字符串处理', false)
    await selectTool(app, 'case')
    await enterText(app, 'A\na\nB')
    await inPlugin(
      app,
      'document.querySelector("[data-action=toggle-add]").click();document.querySelector("[data-action=add-tool][data-tool=lines]").click();document.querySelector("[data-action=toggle-add]").click();document.querySelector("[data-action=add-tool][data-tool=join]").click()'
    )
    await outputIs(app, 'a,b')
    await saveFlow(app, '编号整理')
    expect(await inPlugin(app, 'document.querySelectorAll("#favorites button").length')).toBe(4)
    await capture(app, test.info(), 'string-tools-flow')

    // 固定剪贴板接口输入，覆盖真实宿主指令和缓存重入，不依赖桌面剪贴板权限。
    await inPlugin(
      app,
      '(() => { globalThis.testFlowClipboard = " C\\r\\nc\\r\\nD "; window.stringTools.readClipboard = () => { if (testFlowClipboard === null) throw new Error("测试读取失败"); return testFlowClipboard } })()'
    )
    await openCommand(app, '字符串流 编号整理')
    await outputIs(app, 'c,d')
    expect(await inPlugin(app, 'document.querySelectorAll("#steps [role=tab]").length')).toBe(3)
    expect(await inPlugin(app, 'document.querySelector("#source").value')).toBe(' C\nc\nD ')
    expect(await inPlugin(app, 'document.querySelector("#source-note").textContent')).toBe(
      '来自剪贴板'
    )
    expect(await inPlugin(app, 'document.querySelector("#source-note").checkVisibility()')).toBe(
      true
    )

    await setOptions(app, { mode: 'upper' })
    await inPlugin(app, 'globalThis.testFlowClipboard = " E\\nF "')
    await openCommand(app, '字符串流 编号整理')
    await expect.poll(() => inPlugin(app!, 'document.querySelector("#modal").open')).toBe(true)
    await inPlugin(app, 'globalThis.testFlowClipboard = "G"')
    await inPlugin(app, 'document.querySelector("[data-action=guard-discard]").click()')
    await outputIs(app, 'e,f')
    expect(await inPlugin(app, 'document.querySelector("#source").value')).toBe(' E\nF ')

    for (const [value, message] of [
      ['', '剪贴板没有可用文本'],
      [null, '读取剪贴板失败']
    ] as const) {
      await inPlugin(app, `globalThis.testFlowClipboard = ${JSON.stringify(value)}`)
      await openCommand(app, '字符串流 编号整理')
      await expect
        .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
        .toContain(message)
      await outputIs(app, '')
      expect(await inPlugin(app, 'document.querySelector("#copy").disabled')).toBe(true)
    }
    await enterText(app, 'A\na\nB')
    await openCommand(app, '字符串处理')
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#current-tool").dataset.tool'))
      .toBe('comma-to-lines')
    expect(await inPlugin(app, 'document.querySelector("#source").value')).toBe('A\na\nB')
    await inPlugin(
      app,
      'document.querySelector("#workspace-menu summary").click();document.querySelector("#favorites button:last-child").click()'
    )
    await outputIs(app, 'a,b')

    // 管理入口复制出独立草稿，编辑副本不更新来源流。
    await inPlugin(
      app,
      'document.querySelector("#workspace-menu summary").click();document.querySelector("[data-action=manage]").click()'
    )
    await expect
      .poll(() => inPlugin(app!, 'Boolean(document.querySelector("[data-action=duplicate-flow]"))'))
      .toBe(true)
    await inPlugin(
      app,
      `(() => {const row=[...document.querySelectorAll('.manage-row')].find(item=>item.querySelector('strong')?.textContent==='编号整理');row.querySelector('[data-action=duplicate-flow]').click()})()`
    )
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#dirty-label").textContent'))
      .toContain('未保存')
    await saveFlow(app, '编号副本')
    await closeApp(app)
    app = await launch(root)
    // 不先打开字符串插件，直接通过持久化动态指令启动完整流。
    await openCommand(app, '字符串流 编号整理', false)
    expect(await inPlugin(app, 'document.querySelectorAll("#steps [role=tab]").length')).toBe(3)
    await enterText(app, 'A\na\nB')
    await outputIs(app, 'a,b')
    expect(
      await inPlugin(
        app,
        '[...document.querySelectorAll("#favorites button")].map(item=>item.textContent).join("|")'
      )
    ).toContain('编号副本')

    // 显式删空后重新打开，不自动重新植入默认项。
    await inPlugin(
      app,
      'document.querySelector("#workspace-menu summary").click();document.querySelector("[data-action=manage]").click()'
    )
    await inPlugin(
      app,
      'while(document.querySelector("[data-action=delete-preset]"))document.querySelector("[data-action=delete-preset]").click()'
    )
    await inPlugin(app, 'document.querySelector("[data-action=close-modal]").click()')
    await closeApp(app)
    app = await launch(root)
    await openCommand(app, '字符串处理', false)
    expect(await inPlugin(app, 'document.querySelectorAll("#favorites button").length')).toBe(0)
  } finally {
    await closeApp(app)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('提取匹配支持示例、计数、错误和去重后拼接 SQL', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-string-extract-'))
  let app: ElectronApplication | null = null
  try {
    app = await launch(root)
    await openCommand(app, '提取匹配', false)
    await enterText(app, '订单 order_id=001\n重试 order_id=001\n订单 order_id=002')
    await setOptions(app, { 'extract-example': 'order' })
    await outputIs(app, '001\n001\n002')
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
      .toContain('提取 3 条')
    await capture(app, test.info(), 'string-tools-extract')

    await setOptions(app, { pattern: '[' })
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
      .toContain('正则表达式无效')
    await outputIs(app, '')
    expect(await inPlugin(app, 'document.querySelector("#copy").disabled')).toBe(true)

    await setOptions(app, { pattern: 'unmatched=(\\d+)' })
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
      .toContain('提取 0 条 · 未找到匹配')
    expect(await inPlugin(app, 'document.querySelector("#copy").disabled')).toBe(true)

    // 先以耗时正则确认 Worker 可以终止，再验证后续预览可恢复。
    await enterText(app, `${'a'.repeat(36)}!`)
    await setOptions(app, { pattern: '^(a+)+$' })
    await expect
      .poll(() => inPlugin(app!, 'document.querySelector("#status").textContent'))
      .toContain('正则处理超时')

    // 用 CRLF 作为匹配的一部分，确认剪贴板原始换行没有被 textarea 提前改写。
    await setOptions(app, { pattern: 'order_id=(\\d+)\\r\\n', capture: true })
    await inPlugin(
      app,
      'document.querySelector("[data-action=toggle-add]").click();document.querySelector("[data-action=add-tool][data-tool=lines]").click();document.querySelector("[data-action=toggle-add]").click();document.querySelector("[data-action=add-tool][data-tool=sql]").click()'
    )
    await saveFlow(app, '日志编号清单')
    await inPlugin(
      app,
      '(() => { window.stringTools.readClipboard = () => "订单 order_id=001\\r\\n重试 order_id=001\\r\\n订单 order_id=002\\r\\n" })()'
    )
    await openCommand(app, '字符串流 日志编号清单')
    await outputIs(app, "'001','002'")
    expect(await inPlugin(app, 'document.querySelector("#status").textContent')).toContain(
      '第 1 步：提取 3 条'
    )
  } finally {
    await closeApp(app)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

/**
 * 通过超级面板使用的真实 IPC 获取指定文本的字符串工具候选。
 * @param app 隔离的 Electron 实例。
 * @param text 模拟超级面板捕获的原文。
 * @returns 保持宿主排序的候选名称。
 */
async function getSuperPanelTextMatches(app: ElectronApplication, text: string): Promise<string[]> {
  return app.evaluate(async ({ BrowserWindow, ipcMain }, text) => {
    const win = BrowserWindow.getAllWindows().find((item) =>
      item.webContents.getURL().includes('/out/renderer/')
    )
    if (!win) throw new Error('未找到宿主窗口')
    return new Promise<string[]>((resolve, reject) => {
      // 超时后撤销监听，避免影响同实例后续的上下文请求。
      const timer = setTimeout(() => {
        ipcMain.removeListener('super-panel-search-result', receive)
        reject(new Error('超级面板搜索未返回结果'))
      }, 10_000)
      /**
       * 收取主渲染进程返回的真实搜索结果，仅提取本插件的文本匹配项。
       * @param _event IPC 事件。
       * @param data 命令与输入上下文。
       * @returns 无返回值。
       */
      function receive(
        _event: unknown,
        data: { results: Array<{ pluginName?: string; cmdType?: string; name: string }> }
      ): void {
        clearTimeout(timer)
        ipcMain.removeListener('super-panel-search-result', receive)
        resolve(
          data.results
            .filter(
              (item) =>
                item.pluginName === 'string-tools' && ['regex', 'over'].includes(item.cmdType ?? '')
            )
            .map((item) => item.name)
        )
      }
      ipcMain.on('super-panel-search-result', receive)
      win.webContents.send('super-panel-search', { text, clipboardContent: { type: 'text', text } })
    })
  }, text)
}

test('字符串上下文推荐保留原文并明确切回 Unicode 解码', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-string-context-'))
  let app: ElectronApplication | null = null
  try {
    app = await launch(root)
    const host = await app.firstWindow()
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()
    const text = String.raw`\u4e2d` + '\n' + String.raw`\u6587`
    // 只替换隔离实例的上下文服务，不触及真实系统剪贴板。
    await app.evaluate(({ ipcMain }, value) => {
      ipcMain.removeHandler('get-last-copied-content')
      ipcMain.handle('get-last-copied-content', () => ({ type: 'text', data: value }))
    }, text)
    await search.dispatchEvent('paste')
    await expect(host.locator('.pasted-text')).toBeVisible()
    const labels = ['Unicode 解码', 'SQL IN 拼接', '行整理', '大小写与命名']
    await expect
      .poll(async () =>
        (await host.locator('.app-name, .item-title').allTextContents()).filter((name) =>
          labels.includes(name)
        )
      )
      .toEqual(['Unicode 解码', 'SQL IN 拼接', '行整理'])
    await host
      .locator('.app-item, .list-item')
      .filter({ has: host.getByText('Unicode 解码', { exact: true }) })
      .first()
      .click()
    await outputIs(app, '中\n文')
    expect(await inPlugin(app, 'document.querySelector("#source").value')).toBe(text)
    expect(
      await inPlugin(
        app,
        'document.querySelector("#options [data-value=decode]").getAttribute("aria-pressed")'
      )
    ).toBe('true')
    await capture(app, test.info(), 'string-tools-context')
    // 直接走超级面板使用的真实 IPC 事件，验证匹配、排序与同 feature 去重后的输出。
    expect(await getSuperPanelTextMatches(app, text)).toEqual([
      'Unicode 解码',
      'SQL IN 拼接',
      '行整理'
    ])
  } finally {
    await closeApp(app)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('打开启动器时自动推荐 URL 解码并预填复制原文', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-string-url-context-'))
  let app: ElectronApplication | null = null
  try {
    app = await launch(root)
    const host = await app.firstWindow()
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()
    const text = '  https%3A%2F%2Fexample.com%2F%3Fq%3D%E4%B8%AD%E6%96%87+%F0%9F%98%80  '
    // 搜索框会先渲染，等指令索引就绪后再发送聚焦事件。
    await search.fill('URL解码')
    await expect(
      host.locator('.app-item, .list-item').filter({ hasText: 'URL解码' }).first()
    ).toBeVisible()
    // 通过窗口打开时使用的 IPC 触发自动粘贴，只模拟最近复制的内容。
    await app.evaluate(({ BrowserWindow, ipcMain }, value) => {
      const win = BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().includes('/out/renderer/')
      )
      if (!win) throw new Error('未找到宿主窗口')
      ipcMain.removeHandler('get-last-copied-content')
      ipcMain.handle('get-last-copied-content', () => ({ type: 'text', data: value }))
      win.webContents.send('focus-search', null)
    }, text)

    await expect(host.locator('.pasted-text')).toBeVisible()
    await expect(search).toHaveValue('')
    const tools = ['URL 解码', '大小写与命名']
    await expect
      .poll(async () =>
        (await host.locator('.app-name, .item-title').allTextContents()).filter((name) =>
          tools.includes(name)
        )
      )
      .toEqual(tools)
    expect((await getSuperPanelTextMatches(app, text))[0]).toBe('URL 解码')
    expect(await getSuperPanelTextMatches(app, 'hello%20world%FF')).not.toContain('URL 解码')

    await host
      .locator('.app-item, .list-item')
      .filter({ has: host.getByText('URL 解码', { exact: true }) })
      .first()
      .click()
    await outputIs(app, '  https://example.com/?q=中文+😀  ')
    expect(await inPlugin(app, 'document.querySelector("#source").value')).toBe(text)
  } finally {
    await closeApp(app)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

test('手动复制和快捷键使用真实宿主剪贴板，输入不自动复制', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-string-clipboard-'))
  let app: ElectronApplication | null = null
  let previous: string | undefined
  try {
    app = await launch(root)
    const host = await app.firstWindow()
    await expect(host.locator('.search-input')).toBeVisible()
    const formats = await app.evaluate(({ clipboard }) => clipboard.availableFormats())
    test.skip(
      formats.some((format) => format !== 'text/plain'),
      '保留当前剪贴板中的非纯文本格式'
    )
    previous = await app.evaluate(({ clipboard }) => clipboard.readText())
    const available = await app.evaluate(({ clipboard }) => {
      clipboard.writeText('a\nb')
      return clipboard.readText() === 'a\nb'
    })
    test.skip(!available, '当前桌面会话真实剪贴板写入回读不可用，不以模拟代替')
    await openCommand(app, '自定义拼接', false)
    await outputIs(app, 'a,b')
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('a\nb')
    await inPlugin(app, 'document.querySelector("#copy").click()')
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('a,b')
    await app.evaluate(({ clipboard }) => clipboard.writeText('c\nd'))
    await inPlugin(app, 'document.querySelector("[data-action=paste]").click()')
    await outputIs(app, 'c,d')
    await inPlugin(
      app,
      'document.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true,cancelable:true}))'
    )
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('c,d')
    await app.evaluate(({ clipboard }) => clipboard.writeText('e\nf'))
    await openCommand(app, '字符串流 多行转逗号')
    await outputIs(app, 'e,f')
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('e\nf')
  } finally {
    if (app && previous !== undefined)
      await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), previous)
    await closeApp(app)
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
