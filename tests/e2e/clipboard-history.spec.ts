import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { open } from 'lmdb'

const projectRoot = path.resolve(__dirname, '../..')
const pluginEntry = '/clipboard-history/public/index.html'
const firstText = '  松林会议室\n下午三点  '
const secondText = '评审议程\n确认剪贴板流程\n'.repeat(1000)

/**
 * 预置隔离的历史文档及图片，以真实 IPC 和存储验证界面。
 * @param root 测试专用数据根目录。
 * @returns 预置完成并关闭数据库后的 Promise。
 */
async function seedHistory(root: string): Promise<void> {
  const accountDir = path.join(root, 'lmdb', 'accounts', 'default')
  const imageDir = path.join(root, 'clipboard', 'images')
  await Promise.all([
    fs.mkdir(accountDir, { recursive: true }),
    fs.mkdir(imageDir, { recursive: true }),
    fs.mkdir(path.join(root, 'legacy'), { recursive: true })
  ])
  const imagePath = path.join(imageDir, 'e2e.png')
  await fs.copyFile(path.join(projectRoot, 'build', 'icon.png'), imagePath)
  const env = open({ path: accountDir, maxDbs: 6, encoding: 'binary' })
  try {
    const main = env.openDB({ name: 'main', encoding: 'string' })
    const meta = env.openDB({ name: 'meta', encoding: 'string' })
    const now = Date.now()
    const records = [
      { id: 'e2e-first', type: 'text', preview: '松林会议室', content: firstText },
      { id: 'e2e-second', type: 'text', preview: '评审议程', content: secondText },
      { id: 'e2e-image', type: 'image', preview: '示例图片', imagePath }
    ]
    // 使用与现有 LMDB 文档相同的命名空间和修订字段。
    for (const [index, { id, ...fields }] of records.entries()) {
      const key = `CLIPBOARD/${id}`
      const rev = '1-e2e'
      await main.put(
        key,
        JSON.stringify({ ...fields, _id: key, _rev: rev, timestamp: now - index * 1000, hash: id })
      )
      await meta.put(key, rev)
    }
  } finally {
    await env.close()
  }
}

/**
 * 在插件 WebContentsView 中执行脚本，等待页面本身完成加载。
 * @param app 隔离 Electron 实例。
 * @param script 页面脚本。
 * @returns 执行结果，页面未就绪时返回 null。
 */
async function inPlugin<T>(app: ElectronApplication, script: string): Promise<T | null> {
  return app.evaluate(
    async ({ webContents }, { entry, script }) => {
      const view = webContents.getAllWebContents().find((item) => item.getURL().includes(entry))
      if (!view || view.isLoading()) return null
      return view.executeJavaScript(script)
    },
    { entry: pluginEntry, script }
  )
}

test('从主搜索使用剪贴板历史并在清理后保留收藏', async () => {
  const info = test.info()
  const root = info.outputPath('isolated-data')
  await seedHistory(root)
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
    // 在测试权限隔离所用的辅助窗口创建前，取得真正的宿主窗口。
    const host = await app.firstWindow()
    const search = host.locator('.search-input')
    await expect(search).toBeVisible()
    // 普通渲染器直接伪造通道调用时也无法读取剪贴板历史。
    const denied = await app.evaluate(async ({ BrowserWindow }) => {
      const unauthorized = new BrowserWindow({
        show: false,
        webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false }
      })
      try {
        await unauthorized.loadURL('about:blank')
        return await unauthorized.webContents.executeJavaScript(
          'require("electron").ipcRenderer.invoke("clipboard-history:invoke", "list", {view:"history",type:"all",query:"",offset:0,limit:50}).catch(() => ({success:false}))'
        )
      } finally {
        unauthorized.destroy()
      }
    })
    expect(denied).toMatchObject({ success: false })

    await search.fill('剪贴板')
    const result = host.locator('.app-item, .list-item').filter({ hasText: '剪贴板' }).first()
    await expect(result).toBeVisible()
    await result.click()
    await expect
      .poll(() => inPlugin(app, 'document.querySelectorAll("#list [data-id]").length'))
      .toBe(3)
    expect(await inPlugin(app, 'document.querySelectorAll("#list .check").length')).toBe(0)

    // 固定状态应在退出多选后恢复，取消后普通浏览不再持有失焦保护。
    const pins = await inPlugin(
      app,
      `(async ()=>{
      const pin=document.querySelector('#keep-visible')
      const multi=document.querySelector('#multi-mode')
      const states=[]
      for(const button of [pin,multi,multi,pin]){
        button.click()
        states.push([pin.getAttribute('aria-pressed'),pin.disabled])
      }
      return states
    })()`
    )
    expect(pins).toEqual([
      ['true', false],
      ['true', true],
      ['true', false],
      ['false', false]
    ])

    // 仅模拟 Windows 页面入口，截获 IPC，避免向真实系统发送按键。
    const queue = await inPlugin(
      app,
      `(async () => {
      const bridge = window.clipboardHistory
      const calls = []
      const editing = []
      Object.defineProperty(navigator, 'platform', {value:'Win32', configurable:true})
      window.clipboardHistory = {invoke: async (op, payload) => {
        if (op==='editing') {
          const result=await bridge.invoke(op,payload)
          editing.push([payload.active,result.success])
          return result
        }
        calls.push([op,payload.ids])
        return {success:true}
      }}
      const second = document.querySelector('[data-id=e2e-second]')
      const list = document.querySelector('#list')
      const button = document.querySelector('#dock [data-action=queue]')
      try {
        second.click()
        const visible = button.getBoundingClientRect().width > 0
        list.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true}))
        await new Promise(resolve => setTimeout(resolve,0))
        second.click()
        document.querySelector('#multi-mode').click()
        second.click()
        document.querySelector('[data-id=e2e-first]').click()
        button.click()
        await new Promise(resolve => setTimeout(resolve,0))
        document.querySelector('#dock [data-action=board]').click()
        await new Promise(resolve=>setTimeout(resolve,0))
        const directNoModal = !document.querySelector('dialog.queue-edit[open]')
        document.querySelector('#dock [data-action=edit-board]').click()
        document.querySelector('.queue-edit .primary').click()
        await new Promise(resolve=>setTimeout(resolve,0))
        document.querySelector('#multi-mode').click()
        await new Promise(resolve=>setTimeout(resolve,100))
        return {visible,directNoModal,calls, held:editing.some(([active,ok])=>active&&ok), released:editing.at(-1)}

      } finally {
        window.clipboardHistory = bridge
        delete navigator.platform
      }
    })()`
    )
    expect(queue).toEqual({
      visible: true,
      directNoModal: true,
      held: true,
      released: [false, true],
      calls: [
        ['queue', ['e2e-second', 'e2e-first']],
        ['queue', ['e2e-second', 'e2e-first']],
        ['board', ['e2e-second', 'e2e-first']],
        ['board', ['e2e-second', 'e2e-first']]
      ]
    })

    // 缩短可用高度，让列表裁切第二条记录的图标，复现图标贴住底部操作栏的场景。
    const listBoundary = await inPlugin(
      app,
      `(() => {
        const windowLayout = document.querySelector('.window')
        const list = document.querySelector('#list')
        const dock = document.querySelector('#dock')
        const symbol = document.querySelector('[data-id=e2e-second] .item-symbol')
        const symbolBounds = symbol.getBoundingClientRect()
        const height = windowLayout.clientHeight - list.clientHeight
          + symbolBounds.top - list.getBoundingClientRect().top + symbolBounds.height / 2
        windowLayout.style.height = height + 'px'
        try {
          const scrollBottom = list.getBoundingClientRect().top + list.clientTop + list.clientHeight
          const { top, bottom } = symbol.getBoundingClientRect()
          return {
            symbolClipped: top < scrollBottom && scrollBottom < bottom,
            gapToDock: dock.getBoundingClientRect().top - scrollBottom
          }
        } finally {
          windowLayout.style.removeProperty('height')
        }
      })()`
    )
    expect(listBoundary).toMatchObject({ symbolClipped: true })
    // clientHeight 会取整，允许滚动区边缘与布局坐标之间有不到 1px 的误差。
    expect(listBoundary?.gapToDock).toBeGreaterThan(5)

    // 拦截系统写回，验证主进程收到原文而不接触测试机器的真实剪贴板。
    await app.evaluate(({ clipboard }) => {
      const capture: string[] = []
      Object.assign(globalThis, { clipboardHistoryE2EWrites: capture })
      clipboard.writeText = (text) => {
        capture.push(text)
      }
    })
    await inPlugin(app, 'document.querySelector("[data-id=e2e-first]").click()')
    // 单击预览行只切换选中态，不自动展开详情，且小眼睛按钮位于行尾最后一项。
    const firstRowPreview = await inPlugin(
      app,
      `(() => {
        const row = document.querySelector('[data-id=e2e-first]')
        const copyArea = row.querySelector('.item-copy')
        const tail = row.querySelector('.item-tail')
        const eye = row.querySelector('[data-action=toggle-detail]')
        const detail = document.querySelector('#detail')
        return {
          active: row.classList.contains('active'),
          detailHidden: detail.hidden,
          isLastInTail: tail.lastElementChild === eye,
          eyeRightOfCopy: eye.getBoundingClientRect().left >= copyArea.getBoundingClientRect().right,
          ariaExpanded: eye.getAttribute('aria-expanded')
        }
      })()`
    )
    expect(firstRowPreview).toEqual({
      active: true,
      detailHidden: true,
      isLastInTail: true,
      eyeRightOfCopy: true,
      ariaExpanded: 'false'
    })
    // 未展开详情时点击复制仍应写入完整原文。
    await inPlugin(app, 'document.querySelector("[data-action=copy]").click()')
    await expect
      .poll(() => app.evaluate(() => Reflect.get(globalThis, 'clipboardHistoryE2EWrites')))
      .toEqual([firstText])

    // 点击行尾小眼睛按钮展开详情，再次点击收起，切换到其他行预览时自动收起。
    await inPlugin(
      app,
      'document.querySelector("[data-id=e2e-first] [data-action=toggle-detail]").click()'
    )
    expect(
      await inPlugin(
        app,
        `({
          hidden: document.querySelector('#detail').hidden,
          text: document.querySelector('#detail .content')?.textContent,
          expanded: document.querySelector('[data-id=e2e-first] [data-action=toggle-detail]').getAttribute('aria-expanded')
        })`
      )
    ).toEqual({ hidden: false, text: firstText, expanded: 'true' })
    await inPlugin(
      app,
      'document.querySelector("[data-id=e2e-first] [data-action=toggle-detail]").click()'
    )
    expect(
      await inPlugin(
        app,
        `({
          hidden: document.querySelector('#detail').hidden,
          expanded: document.querySelector('[data-id=e2e-first] [data-action=toggle-detail]').getAttribute('aria-expanded')
        })`
      )
    ).toEqual({ hidden: true, expanded: 'false' })
    await inPlugin(
      app,
      'document.querySelector("[data-id=e2e-first] [data-action=toggle-detail]").click()'
    )
    await inPlugin(app, 'document.querySelector("[data-id=e2e-second]").click()')
    expect(
      await inPlugin(
        app,
        `({
          hidden: document.querySelector('#detail').hidden,
          firstExpanded: document.querySelector('[data-id=e2e-first] [data-action=toggle-detail]').getAttribute('aria-expanded'),
          secondActive: document.querySelector('[data-id=e2e-second]').classList.contains('active')
        })`
      )
    ).toEqual({ hidden: true, firstExpanded: 'false', secondActive: true })

    // 双击小眼睛按钮不应触发粘贴操作。
    const doubleClickEye = await inPlugin(
      app,
      `(async () => {
        const bridge = window.clipboardHistory
        const calls = []
        window.clipboardHistory = {
          invoke: async (op, payload) => {
            calls.push(op)
            return { success: true, pasted: false }
          }
        }
        try {
          const eye = document.querySelector('[data-id=e2e-first] [data-action=toggle-detail]')
          const rect = eye.getBoundingClientRect()
          const init = { bubbles: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }
          eye.dispatchEvent(new MouseEvent('click', { ...init, detail: 1 }))
          eye.dispatchEvent(new MouseEvent('click', { ...init, detail: 2 }))
          eye.dispatchEvent(new MouseEvent('dblclick', { ...init, detail: 2 }))
          await new Promise(resolve => setTimeout(resolve, 0))
          return calls
        } finally {
          window.clipboardHistory = bridge
        }
      })()`
    )
    expect(doubleClickEye).toEqual([])
    await inPlugin(
      app,
      'document.querySelector("[data-id=e2e-first] [data-action=toggle-detail]").click()'
    )

    // 多选模式下按点选顺序编号（1, 2），点击小眼睛查看单条详情不应改变勾选状态。
    await inPlugin(app, 'document.querySelector("#multi-mode").click()')
    await inPlugin(app, 'document.querySelector("[data-id=e2e-second]").click()')
    await inPlugin(app, 'document.querySelector("[data-id=e2e-first]").click()')
    await inPlugin(
      app,
      'document.querySelector("[data-id=e2e-image] [data-action=toggle-detail]").click()'
    )
    expect(
      await inPlugin(
        app,
        `({
          imageSelected: document.querySelector('[data-id=e2e-image]').classList.contains('selected'),
          firstSelected: document.querySelector('[data-id=e2e-first]').classList.contains('selected'),
          secondSelected: document.querySelector('[data-id=e2e-second]').classList.contains('selected'),
          secondBadge: document.querySelector('[data-id=e2e-second] .check')?.textContent,
          firstBadge: document.querySelector('[data-id=e2e-first] .check')?.textContent,
          detailExpanded: document.querySelector('[data-id=e2e-image] [data-action=toggle-detail]').getAttribute('aria-expanded'),
          batchPreview: document.querySelector('#detail').classList.contains('batch-preview')
        })`
      )
    ).toEqual({
      imageSelected: false,
      firstSelected: true,
      secondSelected: true,
      secondBadge: '1',
      firstBadge: '2',
      detailExpanded: 'true',
      batchPreview: false
    })
    await inPlugin(app, 'document.querySelector("[data-action=copy]").click()')
    await expect
      .poll(() => app.evaluate(() => Reflect.get(globalThis, 'clipboardHistoryE2EWrites')))
      .toEqual([firstText, `${secondText}\n${firstText}`])
    await inPlugin(app, 'document.querySelector("#multi-mode").click()')

    // 单击超长文本预览行时不展开详情；点击小眼睛后预览的排版范围有上限，鼠标命中测试留到第二击。
    const longPreview = await inPlugin(
      app,
      `(() => {
        const row = document.querySelector('[data-id=e2e-second]')
        const eye = row.querySelector('[data-action=toggle-detail]')
        const point = row.getBoundingClientRect()
        const eyePoint = eye.getBoundingClientRect()
        const hitTest = document.elementFromPoint
        let hitTests = 0
        document.elementFromPoint = function (...args) {
          hitTests++
          return hitTest.apply(this, args)
        }
        try {
          row.dispatchEvent(new MouseEvent('click', {
            bubbles: true, detail: 1, clientX: point.left + 10, clientY: point.top + 10
          }))
          const hiddenAfterRowClick = document.querySelector('#detail').hidden
          eye.dispatchEvent(new MouseEvent('click', {
            bubbles: true, detail: 1, clientX: eyePoint.left + 5, clientY: eyePoint.top + 5
          }))
          return {
            hiddenAfterRowClick,
            text: row.nextElementSibling.querySelector('.content').textContent,
            note: row.nextElementSibling.querySelector('.detail-info')?.textContent,
            hitTests
          }
        } finally {
          document.elementFromPoint = hitTest
        }
      })()`
    )
    expect(longPreview).toEqual({
      hiddenAfterRowClick: true,
      text: secondText.slice(0, 8192),
      note: '仅显示开头部分，复制或粘贴可获取全文。',
      hitTests: 0
    })

    await inPlugin(app, 'document.querySelector("[data-id=e2e-image]").click()')
    expect(await inPlugin(app, 'document.querySelector("#detail").hidden')).toBe(true)
    await expect
      .poll(() =>
        inPlugin(
          app,
          `(() => {
            const symbol = document.querySelector('[data-id="e2e-image"] .item-symbol')
            const thumbnail = symbol?.querySelector('.thumbnail')
            const placeholder = symbol?.querySelector('svg')
            return Boolean(thumbnail?.naturalWidth && !thumbnail.hidden &&
              placeholder && getComputedStyle(placeholder).display === 'none')
          })()`
        )
      )
      .toBe(true)
    // 先截取仅显示预览与行尾小眼睛按钮的列表视图。
    await inPlugin(
      app,
      'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
    )
    const previewScreenshot = await app.evaluate(async ({ webContents }, entry) => {
      const view = webContents.getAllWebContents().find((item) => item.getURL().includes(entry))
      return (await view!.capturePage()).toPNG().toString('base64')
    }, pluginEntry)
    await fs.writeFile(
      info.outputPath('clipboard-history-preview.png'),
      Buffer.from(previewScreenshot, 'base64')
    )

    // 再点击小眼睛展开图片详情并截取展开视图。
    await inPlugin(
      app,
      'document.querySelector("[data-id=e2e-image] [data-action=toggle-detail]").click()'
    )
    await expect
      .poll(() => inPlugin(app, 'document.querySelector("#detail img")?.naturalWidth ?? 0'))
      .toBeGreaterThan(0)
    // 等图片详情进入画面，再截取插件正文。
    await inPlugin(
      app,
      'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
    )
    // 截图只包含加载完成的插件可见区。
    const screenshot = await app.evaluate(async ({ webContents }, entry) => {
      const view = webContents.getAllWebContents().find((item) => item.getURL().includes(entry))
      return (await view!.capturePage()).toPNG().toString('base64')
    }, pluginEntry)
    await fs.writeFile(info.outputPath('clipboard-history.png'), Buffer.from(screenshot, 'base64'))

    await inPlugin(app, 'document.querySelector("[data-id=e2e-first]").click()')
    await inPlugin(app, 'document.querySelector("[data-action=favorite]").click()')
    await expect
      .poll(() =>
        inPlugin(
          app,
          'document.querySelector("[data-action=favorite]")?.getAttribute("aria-label")'
        )
      )
      .toContain('取消收藏')
    await inPlugin(app, 'document.querySelector("[data-tab=favorites]").click()')
    await expect
      .poll(() => inPlugin(app, 'document.querySelector("#list [data-id]")?.dataset.id'))
      .toBe('e2e-first')

    await inPlugin(app, 'document.querySelector("#settings").click()')
    await expect
      .poll(() => inPlugin(app, 'document.querySelector("#retention")?.textContent'))
      .toBe('7 天')
    await expect
      .poll(() => inPlugin(app, 'document.querySelector("#history-image-usage")?.textContent'))
      .toMatch(/^\d+(?:\.\d+)? (?:KiB|MiB) \/ 500 MiB$/)
    expect(
      await inPlugin(app, 'document.querySelector("#favorite-image-usage")?.textContent')
    ).toBe('0 B')
    await inPlugin(app, 'document.querySelector("#clear-history").click()')
    await inPlugin(
      app,
      'document.querySelector("#confirm button[data-confirm=accept], #accept-confirm").click()'
    )
    await expect
      .poll(() =>
        inPlugin(
          app,
          'window.clipboardHistory.invoke("list", {view:"history",type:"all",query:"",offset:0,limit:50}).then(result => result.items?.map(item => item.id))'
        )
      )
      .toEqual(['e2e-first'])
    await expect
      .poll(() => inPlugin(app, 'document.querySelector("#history-image-usage")?.textContent'))
      .toBe('0 B / 500 MiB')
    // 在隔离 Electron 中加载真实沙箱与 preload，仅将粘贴动作送至测试接收器。
    const clicked = await app.evaluate(
      async ({ BrowserWindow }, files) => {
        const panel = new BrowserWindow({
          show: false,
          focusable: false,
          webPreferences: {
            preload: files.preload,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false
          }
        })
        try {
          const wc = panel.webContents
          const picks: number[] = []
          wc.ipc.handle('board:pick', (event, index) => {
            if (event.senderFrame !== wc.mainFrame) return false
            picks.push(index)
            return true
          })
          await panel.loadFile(files.page)
          const ready = new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('未收到悬浮板就绪回执')), 3000)
            wc.ipc.once('board:ready', () => {
              clearTimeout(timeout)
              resolve()
            })
          })
          wc.send('board:init', ['地址', '3306'])
          await ready
          await wc.executeJavaScript(
            'new Promise(resolve=>{const check=()=>{const b=document.querySelectorAll(".entries button")[1]; if(b){b.click();resolve(true)}else setTimeout(check,20)};check()})'
          )
          await wc.executeJavaScript('new Promise(resolve=>setTimeout(resolve,100))')
          return picks
        } finally {
          panel.destroy()
        }
      },
      {
        page: path.resolve('internal-plugins/clipboard-history/public/board.html'),
        preload: path.resolve('internal-plugins/clipboard-history/public/board-preload.js')
      }
    )
    expect(clicked).toEqual([1])
  } finally {
    await inPlugin(app, 'window.ztools.outPlugin(true)').catch(() => {})
    await app.close()
  }
})

test('移除智能合并、支持跨搜索连续点选且长列表顶部隐藏加载更多', async () => {
  const info = test.info()
  const root = info.outputPath('isolated-data-search-and-more')
  await seedHistory(root)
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
    await search.fill('剪贴板')
    await host.locator('.app-item, .list-item').filter({ hasText: '剪贴板' }).first().click()
    await expect
      .poll(() => inPlugin(app, 'document.querySelectorAll("#list [data-id]").length'))
      .toBe(3)

    // 1. 跨搜索连续点选：先选第一条（1），搜索第二条并勾选（2），验证点选顺序、无智能合并整理框与角标编号。
    const crossSearch = await inPlugin(
      app,
      `(async () => {
        const bridge = window.clipboardHistory
        Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true })
        try {
          document.querySelector('#multi-mode').click()
          document.querySelector('[data-id=e2e-first]').click()
          const input = document.querySelector('#search')
          input.value = '评审'
          input.dispatchEvent(new Event('input', { bubbles: true }))
          await new Promise((r) => setTimeout(r, 300))
          const secondRow = document.querySelector('[data-id=e2e-second]')
          secondRow?.click()
          const noteAfterSecond = document.querySelector('#library-note')?.textContent || ''
          const queueText = document.querySelector('#dock [data-action=queue]')?.textContent || ''
          document.querySelector('#dock [data-action=edit-board]').click()
          const dialog = document.querySelector('dialog.queue-edit')
          const editorText = dialog?.textContent || ''
          const editorValues = Array.from(dialog?.querySelectorAll('textarea') || []).map((el) => el.value)
          const hasDetails = Boolean(dialog?.querySelector('details'))
          dialog?.close()
          // 清除搜索后两项仍保持勾选与点选顺序角标（1、2）。
          document.querySelector('#clear-search').click()
          await new Promise((r) => setTimeout(r, 250))
          const selectedEntries = Array.from(document.querySelectorAll('#list [data-id].selected')).map((el) => [
            el.dataset.id,
            el.querySelector('.check')?.textContent || ''
          ])
          return { noteAfterSecond, queueText, editorHasSmartMerge: editorText.includes('智能合并'), hasDetails, editorCount: editorValues.length, editorStarts: editorValues.map((v) => v.slice(0, 4)), selectedEntries }
        } finally {
          window.clipboardHistory = bridge
          delete navigator.platform
        }
      })()`
    )
    expect(crossSearch).toEqual({
      noteAfterSecond: expect.stringContaining('已选 2 条'),
      queueText: '连续粘贴 · 2',
      editorHasSmartMerge: false,
      hasDetails: false,
      editorCount: 2,
      editorStarts: ['  松林', '评审议程'],
      selectedEntries: [
        ['e2e-first', '1'],
        ['e2e-second', '2']
      ]
    })

    // 截取多选点选编号与底部操作栏的插件可见区域用于视觉验收。
    const multiShot = await app.evaluate(async ({ webContents }, entry) => {
      const view = webContents.getAllWebContents().find((item) => item.getURL().includes(entry))
      return (await view!.capturePage()).toPNG().toString('base64')
    }, pluginEntry)
    await fs.writeFile(
      info.outputPath('clipboard-multiselect-numbered.png'),
      Buffer.from(multiShot, 'base64')
    )

    // 2. 长列表（total=120，首屏 50 条）处于顶部时，底部「加载更多」应保持隐藏；滚到底部后触发加载。
    const loadMoreBehavior = await inPlugin(
      app,
      `(async () => {
        const bridge = window.clipboardHistory
        const makeItems = (offset, limit) => Array.from({ length: Math.min(limit, Math.max(0, 120 - offset)) }, (_, idx) => ({
          id: 'bulk-' + (offset + idx),
          type: 'text',
          preview: '长列表条目 ' + (offset + idx),
          content: '长列表条目 ' + (offset + idx),
          timestamp: Date.now() - (offset + idx) * 1000,
          available: true,
          favorite: false
        }))
        window.clipboardHistory = {
          invoke: async (op, payload) => {
            if (op === 'list') {
              return { success: true, items: makeItems(payload.offset, payload.limit), total: 120 }
            }
            return bridge.invoke(op, payload)
          }
        }
        try {
          document.querySelector('#multi-mode').click()
          document.querySelector('#type-filter').value = 'text'
          document.querySelector('#type-filter').dispatchEvent(new Event('change'))
          await new Promise((r) => setTimeout(r, 150))
          const list = document.querySelector('#list')
          const more = document.querySelector('#load-more')
          const hiddenAtTop = more.hidden
          const countAfterFirst = list.querySelectorAll('[data-id]').length
          list.scrollTop = list.scrollHeight
          list.dispatchEvent(new Event('scroll'))
          await new Promise((r) => setTimeout(r, 150))
          const countAfterScroll = list.querySelectorAll('[data-id]').length
          const hiddenAfterSecondPage = more.hidden
          return { hiddenAtTop, countAfterFirst, countAfterScroll, hiddenAfterSecondPage }
        } finally {
          window.clipboardHistory = bridge
        }
      })()`
    )
    expect(loadMoreBehavior).toEqual({
      hiddenAtTop: true,
      countAfterFirst: 50,
      countAfterScroll: 100,
      hiddenAfterSecondPage: true
    })
  } finally {
    await inPlugin(app, 'window.ztools.outPlugin(true)').catch(() => {})
    await app.close()
  }
})
