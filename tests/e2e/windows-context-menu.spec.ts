import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const PLUGIN_URL = 'http://127.0.0.1:15178'

/**
 * 在指定插件视图执行脚本，不与宿主窗口的 DOM 混用。
 * @param app 隔离的源码 Electron 实例。
 * @param code 要在插件视图执行的代码。
 * @returns 页面代码的执行结果。
 */
async function view(app: ElectronApplication, code: string): Promise<any> {
  return app.evaluate(
    async ({ webContents }, { url, script }) => {
      const plugin = webContents.getAllWebContents().find((item) => item.getURL().startsWith(url))
      if (!plugin) throw new Error('插件未启动')
      return plugin.executeJavaScript(script)
    },
    { url: PLUGIN_URL, script: code }
  )
}

/**
 * 等待正文显示稳定的业务内容。
 * @param app 隔离的源码 Electron 实例。
 * @param text 需要等待的正文文字。
 * @returns 等待完成的 Promise。
 */
async function text(app: ElectronApplication, text: string): Promise<void> {
  await expect.poll(() => view(app, 'document.body.innerText')).toContain(text)
}

/**
 * 点击文字匹配且可见的可用按钮，忽略页签尾部的记录计数。
 * @param app 隔离的源码 Electron 实例。
 * @param label 按钮文字。
 * @returns 点击完成的 Promise。
 */
async function click(app: ElectronApplication, label: string): Promise<void> {
  await expect
    .poll(() =>
      view(
        app,
        `(() => {
    const button = Array.from(document.querySelectorAll('button')).find(item => item.offsetParent && !item.disabled && item.textContent.trim().replace(/（\\d+）$/, '') === ${JSON.stringify(label)});
    if (!button) return false; button.click(); return true;
  })()`
      )
    )
    .toBe(true)
}

/**
 * 只操作确认框内的确认或取消按钮。
 * @param app 隔离的源码 Electron 实例。
 * @param accepted 是否确认当前操作。
 * @returns 按钮点击完成的 Promise。
 */
async function answer(app: ElectronApplication, accepted: boolean): Promise<void> {
  await expect
    .poll(() =>
      view(
        app,
        `(() => {
    const modal = document.querySelector('[role="dialog"]');
    const buttons = modal && modal.offsetParent ? Array.from(modal.querySelectorAll('footer button')) : [];
    const button = buttons[${accepted ? 'buttons.length - 1' : '0'}];
    if (!button || button.disabled) return false; button.click(); return true;
  })()`
      )
    )
    .toBe(true)
}

/**
 * 通过用户输入事件搜索真实渲染列表。
 * @param app 隔离的源码 Electron 实例。
 * @param keyword 搜索词。
 * @returns 输入完成的 Promise。
 */
async function search(app: ElectronApplication, keyword: string): Promise<void> {
  await view(
    app,
    `(() => { const input = document.querySelector('[aria-label="搜索菜单"]'); input.value = ${JSON.stringify(keyword)}; input.dispatchEvent(new Event('input', { bubbles: true })); })()`
  )
}

/**
 * 用原生选择器调整草稿，不越过页面调用后端。
 * @param app 隔离的源码 Electron 实例。
 * @param name 菜单名称。
 * @param state 目标状态。
 * @returns 选择完成的 Promise。
 */
async function stage(app: ElectronApplication, name: string, state: string): Promise<void> {
  await view(
    app,
    `(() => {
    const select = Array.from(document.querySelectorAll('select')).find(item => item.getAttribute('aria-label') === ${JSON.stringify(name + ' 的状态')});
    if (!select || select.disabled) throw new Error('指定菜单状态不可修改');
    select.value = ${JSON.stringify(state)}; select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`
  )
}

/**
 * 确认插件挂载于可见测试窗口后，等待绘制并只截插件当前区域。
 * @param app 隔离的源码 Electron 实例。
 * @param file 截图文件路径。
 * @returns 文件写入完成的 Promise。
 * @throws 插件已退出测试窗口、窗口无法恢复可见或截图无法写入时抛错。
 */
async function capture(app: ElectronApplication, file: string): Promise<void> {
  // 失去前台的 Electron 会暂停动画帧；先恢复自己的窗口，禁止对已退出的缓存视图截图。
  await app.evaluate(({ BrowserWindow }, url) => {
    const owner = BrowserWindow.getAllWindows().find((win) =>
      win.contentView.children.some((child) => {
        const candidate = child as typeof child & { webContents?: { getURL: () => string } }
        return candidate.webContents?.getURL().startsWith(url)
      })
    )
    if (!owner) throw new Error('插件视图已离开测试窗口，不能截图')
    owner.show()
    owner.focus()
  }, PLUGIN_URL)
  await expect.poll(() => view(app, 'document.visibilityState')).toBe('visible')
  await view(
    app,
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
  )
  const png = await app.evaluate(async ({ webContents }, url) => {
    const plugin = webContents.getAllWebContents().find((item) => item.getURL().startsWith(url))
    if (!plugin) throw new Error('插件未启动')
    return (await plugin.capturePage()).toPNG().toString('base64')
  }, PLUGIN_URL)
  await fs.writeFile(file, Buffer.from(png, 'base64'))
}

// 不使用浏览器 fixture，直接使用 Electron 自带 Chromium。
// eslint-disable-next-line no-empty-pattern
test('右键菜单：真实只读入口、草稿、部分失败及批次撤销', async ({}, info) => {
  test.setTimeout(360_000)
  const root = path.resolve(__dirname, '../..')
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-menu-experience-'))
  const legacyRoot = path.join(dataRoot, 'legacy')
  let app: ElectronApplication | undefined
  await fs.mkdir(legacyRoot, { recursive: true })
  try {
    // 用户数据和旧数据均隔离；始终以源码项目启动。
    app = await electron.launch({
      args: [root],
      cwd: root,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter((item): item is [string, string] => Boolean(item[1]))
        ),
        ZTOOLS_DATA_ROOT: dataRoot,
        ZTOOLS_LEGACY_USER_DATA_PATH: legacyRoot,
        ZTOOLS_E2E: '1',
        ZTOOLS_CONTEXT_MENU_DEV_SERVER_URL: PLUGIN_URL,
        ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
      }
    })
    const main = await app.firstWindow()
    await main.locator('.search-input').fill('右键菜单管理')
    await main.locator('.app-item, .list-item').filter({ hasText: '右键菜单管理' }).first().click()
    // 正常启动不会预先打开插件；仅重试视图尚未创建的瞬时状态，其他错误仍立即报告。
    await expect
      .poll(() =>
        view(app!, 'document.body.innerText').catch((cause) => {
          if (String(cause).includes('插件未启动')) return ''
          throw cause
        })
      )
      .toContain(process.platform === 'win32' ? '菜单整理' : '此工具仅支持 Windows')
    if (process.platform === 'win32') {
      await expect
        .poll(() =>
          view(
            app!,
            `(() => { const button = document.querySelector('[aria-label="重新读取菜单"]'); return !!button && !button.disabled && !document.body.innerText.includes('正在读取'); })()`
          )
        )
        .toBe(true)
      const actual = await view(app, 'window.ztools.internal.listWindowsContextMenus()')
      expect(actual.success).toBe(true)
      expect(Array.isArray(actual.entries)).toBe(true)
      await capture(app, info.outputPath('windows-context-menu-readonly.png'))
    } else {
      expect(await view(app, 'window.ztools.internal.listWindowsContextMenus()')).toEqual({
        success: false,
        error: '此工具仅支持 Windows。'
      })
    }

    // 写接口全部替换后才进行交互，以下数据和效果均为示例。
    await view(
      app,
      `
      window.__items = [
        {id:'HKCU\\\\Software\\\\Classes\\\\Directory\\\\shell\\\\ExampleCode',kind:'verb',hive:'HKCU',name:'使用 Code 打开',locations:['*','Directory'],command:'C:/Example/Code.exe',group:'Visual Studio Code',state:'shown',system:false},
        {id:'SHELLEX\\\\{23170F69-40C1-278A-1000-000100020000}',kind:'shellex',name:'7-Zip 扩展',clsid:'{23170F69-40C1-278A-1000-000100020000}',locations:['*','Directory','Directory\\\\Background'],command:'C:/Example/7zip.dll',group:'7-Zip',state:'shown',system:false},
        {id:'PACKAGED\\\\{23170F69-40C1-278A-1000-000100020000}',kind:'packaged',name:'同一扩展的新式入口',clsid:'{23170F69-40C1-278A-1000-000100020000}',locations:['DesktopBackground'],command:'Example.Package',group:'7-Zip',state:'shown',system:false},
        {id:'HKCU\\\\Software\\\\Classes\\\\Directory\\\\shell\\\\ExampleFail',kind:'verb',hive:'HKCU',name:'失败示例',locations:['Directory'],command:'C:/Example/Demo.exe',group:'示例软件',state:'shown',system:false},
        {id:'HKLM\\\\Software\\\\Classes\\\\*\\\\shell\\\\ExampleReadonly',kind:'verb',hive:'HKLM',name:'所有用户示例',locations:['*'],command:'C:/Example/Readonly.exe',group:'示例软件',state:'shown',system:false},
        {id:'HKCU\\\\Software\\\\Classes\\\\Directory\\\\shell\\\\ExampleSystem',kind:'verb',hive:'HKCU',name:'系统组件示例',locations:['Directory'],command:'%SystemRoot%/System32/Example.exe',group:'Windows 系统',state:'shown',system:true}
      ];
      window.__records=[]; window.__calls=[]; window.__writes=0; window.__seq=0; window.__pending=false;
      window.__fail=false; window.__restoreFail=false; window.__historyFail=false; window.__restarts=0;
      window.__errors=[];
      window.addEventListener('error',event=>window.__errors.push(String(event.error||event.message)));
      window.addEventListener('unhandledrejection',event=>window.__errors.push(String(event.reason)));
      const internal=window.ztools.internal;
      internal.getPlatform=()=> 'win32';
      internal.listWindowsContextMenus=async()=>({success:true,environment:{build:26100,win11:true,isAdmin:false,classicMenu:false},entries:structuredClone(window.__items)});
      internal.getWindowsContextMenuBackups=async()=>window.__historyFail?{success:false,error:'模拟记录读取失败'}:{success:true,backups:structuredClone(window.__records),needsRestart:window.__pending};
      internal.applyWindowsContextMenuStates=async changes=>{
        window.__calls.push(structuredClone(changes)); const batchId='batch-'+(++window.__seq);
        const results=changes.map(change=>{
          const entry=window.__items.find(item=>item.id===change.id);
          if(entry.state!==change.expectedState)return {id:change.id,success:false,error:'菜单状态已发生变化，请刷新后重新检查。'};
          if(window.__fail&&entry.name==='失败示例')return {id:change.id,success:false,error:'模拟备份失败'};
          const changed=entry.state!==change.state;
          if(changed){
            window.__writes++;
            window.__records.forEach(record=>{if(record.entryId===entry.id)record.canRestore=false;});
            window.__records.unshift({backupId:'record-'+(++window.__seq),batchId,entryId:entry.id,label:entry.name,op:entry.kind==='verb'?'verb-state':'block',fromState:entry.state,toState:change.state,createdAt:new Date().toISOString(),backupPath:'示例备份.reg',canRestore:true});
            window.__items.forEach(alias=>{if(alias.id===entry.id||(entry.clsid&&entry.clsid===alias.clsid))alias.state=change.state;});
            if(entry.kind!=='verb')window.__pending=true;
          }
          return {id:change.id,success:true,changed};
        });return {success:results.every(item=>item.success),results};
      };
      internal.restoreWindowsContextMenus=async ids=>{
        const results=ids.map(id=>{
          if(window.__restoreFail)return {id,success:false,error:'模拟还原失败，记录保留'};
          const record=window.__records.find(item=>item.backupId===id);const entry=window.__items.find(item=>item.id===record.entryId);
          window.__items.forEach(alias=>{if(alias.id===entry.id||(entry.clsid&&alias.clsid===entry.clsid))alias.state=record.fromState;});
          record.canRestore=false;record.restoredAt=new Date().toISOString();if(record.op==='block')window.__pending=true;
          return {id,success:true};
        });return {success:results.every(item=>item.success),results};
      };
      internal.setWindowsClassicContextMenu=async()=>{throw new Error('测试不允许打开未验证的经典菜单');};
      internal.restartWindowsExplorer=async()=>{window.__restarts++;window.__pending=false;return {success:true};};
      window.dispatchEvent(new Event('focus'));
    `
    )
    await text(app, '使用 Code 打开')
    await text(app, '7-Zip 扩展')
    await view(
      app,
      `(() => { const p=document.createElement('p');p.textContent='交互验收 · 示例数据，未连接真实 Windows 写入';p.style.padding='8px';document.querySelector('.context-menu-page').prepend(p); })()`
    )

    // 调整与取消确认都不能调用写接口。
    await search(app, 'Code')
    await stage(app, '使用 Code 打开', 'disabled')
    await click(app, '检查并应用')
    await answer(app, false)
    expect(await view(app, 'window.__calls.length')).toBe(0)
    await search(app, '7-Zip')
    await stage(app, '7-Zip 扩展', 'disabled')
    await expect
      .poll(() => view(app!, 'document.querySelector("[data-testid=draft-count]").textContent'))
      .toContain('2')
    await click(app, '检查并应用')
    await text(app, '桌面空白处')
    await text(app, '使用 Code 打开')
    await capture(app, info.outputPath('windows-context-menu-review-sample.png'))
    await answer(app, true)
    await expect.poll(() => view(app!, 'window.__writes')).toBe(2)
    expect(await view(app, 'window.__errors')).toEqual([])
    expect(await view(app, 'window.__calls[0].every(item=>item.expectedState==="shown")')).toBe(
      true
    )
    expect(await view(app, 'new Set(window.__records.map(item=>item.batchId)).size')).toBe(1)

    // 一次应用形成一个批次；失败保持记录，重试可恢复两项。
    await click(app, '修改记录')
    await view(app, 'window.__restoreFail=true')
    await click(app, '撤销本次可恢复修改')
    await answer(app, true)
    await text(app, '模拟还原失败')
    expect(await view(app, 'window.__records.every(item=>item.canRestore)')).toBe(true)
    await view(app, 'window.__restoreFail=false')
    await click(app, '撤销本次可恢复修改')
    await answer(app, true)
    await expect
      .poll(() => view(app!, 'window.__items.every(item=>item.state==="shown")'))
      .toBe(true)
    await capture(app, info.outputPath('windows-context-menu-history-sample.png'))

    // 部分失败保留一项，刷新发现外部变化后必须明确重新检查。
    await click(app, '菜单整理')
    await search(app, '')
    await stage(app, '使用 Code 打开', 'disabled')
    await stage(app, '失败示例', 'disabled')
    await view(app, 'window.__fail=true')
    await click(app, '检查并应用')
    await answer(app, true)
    await text(app, '模拟备份失败')
    await expect
      .poll(() => view(app!, 'document.querySelector("[data-testid=draft-count]").textContent'))
      .toContain('1')
    await view(
      app,
      `window.__items.find(item=>item.name==='失败示例').state='extended';document.querySelector('[aria-label="重新读取菜单"]').click();`
    )
    await expect
      .poll(() =>
        view(
          app!,
          `Array.from(document.querySelectorAll('button')).find(item=>item.textContent.trim()==='检查并应用').disabled`
        )
      )
      .toBe(true)
    await click(app, '重新检查')
    await view(app, 'window.__fail=false')
    await click(app, '检查并应用')
    await answer(app, true)
    await expect.poll(() => view(app!, 'window.__writes')).toBe(4)
    expect(await view(app, 'window.__calls.at(-1)[0].expectedState')).toBe('extended')

    // 所有用户项与系统组件的只读保护在界面中可见。
    expect(
      await view(
        app,
        `Array.from(document.querySelectorAll('select')).find(item=>item.getAttribute('aria-label')==='所有用户示例 的状态').disabled`
      )
    ).toBe(true)
    expect(await view(app, `document.body.innerText.includes('系统组件示例')`)).toBe(false)
    await view(
      app,
      `Array.from(document.querySelectorAll('label')).find(item=>item.textContent.includes('查看系统组件')).querySelector('input').click()`
    )
    await text(app, '系统组件示例')
    expect(
      await view(
        app,
        `Array.from(document.querySelectorAll('select')).find(item=>item.getAttribute('aria-label')==='系统组件示例 的状态').disabled`
      )
    ).toBe(true)
    await click(app, '批量整理')
    await text(app, '加入隐藏清单')
    await click(app, '全选当前可修改项')
    await text(app, '已选 3 项')
    await click(app, '加入隐藏清单')
    await expect
      .poll(() => view(app!, 'document.querySelector("[data-testid=draft-count]").textContent'))
      .toContain('1')
    expect(await view(app, 'window.__writes')).toBe(4)
    // 键盘事件来自获得焦点的控件，按真实捕获/冒泡路径传递，不能直接以 window 为事件目标。
    expect(
      await view(
        app,
        `(() => { const event=new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}); (document.activeElement||document.body).dispatchEvent(event); return event.defaultPrevented; })()`
      )
    ).toBe(true)
    await text(app, '放弃全部待应用调整')
    await answer(app, false)
    await click(app, '放弃调整')
    await answer(app, true)
    expect(await view(app, 'window.__writes')).toBe(4)
    await expect
      .poll(() => view(app!, 'document.querySelector("[data-testid=draft-count]").textContent'))
      .toContain('调整状态后')
    await capture(app, info.outputPath('windows-context-menu-organize-sample.png'))

    // 重启只调用测试替身；取消不调用，确认后清除替身的待刷新标记。
    await click(app, '重启资源管理器')
    await answer(app, false)
    expect(await view(app, 'window.__restarts')).toBe(0)
    await click(app, '重启资源管理器')
    await answer(app, true)
    await expect.poll(() => view(app!, 'window.__restarts')).toBe(1)
    await view(
      app,
      `window.__historyFail=true;document.querySelector('[aria-label="重新读取菜单"]').click();`
    )
    await text(app, '模拟记录读取失败')
    expect(
      await view(
        app,
        `Array.from(document.querySelectorAll('select')).find(item=>item.getAttribute('aria-label')==='使用 Code 打开 的状态').disabled`
      )
    ).toBe(true)
    await view(
      app,
      `window.__historyFail=false;document.querySelector('[aria-label="重新读取菜单"]').click();`
    )
    await expect
      .poll(() => view(app!, `document.body.innerText.includes('模拟记录读取失败')`))
      .toBe(false)
    await click(app, '菜单设置')
    await text(app, '未验证')
    // 只调整本测试插件视图宽度，检查 320px 下不横向溢出；截图仍为当前可见区域。
    const originalBounds = await app.evaluate(({ BrowserWindow }, url) => {
      for (const win of BrowserWindow.getAllWindows()) {
        for (const child of win.contentView.children) {
          const candidate = child as typeof child & { webContents?: { getURL: () => string } }
          if (candidate.webContents?.getURL().startsWith(url)) {
            const bounds = child.getBounds()
            child.setBounds({ ...bounds, width: 320 })
            return bounds
          }
        }
      }
      throw new Error('未找到插件视图')
    }, PLUGIN_URL)
    await expect
      .poll(() => view(app!, 'document.documentElement.scrollWidth <= window.innerWidth'))
      .toBe(true)
    await capture(app, info.outputPath('windows-context-menu-settings-narrow-sample.png'))
    await app.evaluate(
      ({ BrowserWindow }, { url, bounds }) => {
        for (const win of BrowserWindow.getAllWindows()) {
          for (const child of win.contentView.children) {
            const candidate = child as typeof child & { webContents?: { getURL: () => string } }
            if (candidate.webContents?.getURL().startsWith(url)) child.setBounds(bounds)
          }
        }
      },
      { url: PLUGIN_URL, bounds: originalBounds }
    )
    expect(await view(app, 'window.__errors')).toEqual([])
  } finally {
    // 本测试只关闭自己的实例，清理自己创建的数据目录。
    await app?.close()
    await fs.rm(dataRoot, { recursive: true, force: true })
  }
})
