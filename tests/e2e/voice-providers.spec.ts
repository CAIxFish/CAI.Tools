import { expect, test, _electron as electron, type ElectronApplication } from '@playwright/test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const projectRoot = path.resolve(__dirname, '../..')

/**
 * 在匹配 URL 片段的插件 WebContentsView 内执行脚本。
 * @param application 隔离 Electron 实例。
 * @param fragment 插件页面 URL 片段。
 * @param script 需要执行的页面脚本。
 * @returns 页面脚本执行返回值。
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
 * 创建声明 tts 与 stt 提供商的最小开发插件，用于验证 M3 插件生态端到端链路。
 * @param root 当前用例临时插件目录。
 * @returns 插件清单绝对路径。
 */
async function createVoiceProviderPlugin(root: string): Promise<string> {
  await fs.mkdir(root, { recursive: true })
  await fs.copyFile(path.join(projectRoot, 'resources/icons/icon.png'), path.join(root, 'logo.png'))
  await fs.writeFile(
    path.join(root, 'plugin.json'),
    JSON.stringify({
      name: 'voice-provider-e2e',
      title: 'Voice Provider E2E',
      version: '1.0.0',
      main: 'index.html',
      preload: 'preload.js',
      logo: 'logo.png',
      features: [{ code: 'voice-e2e', explain: 'Voice E2E', cmds: ['Voice E2E'] }],
      providers: {
        mockTts: {
          type: 'tts',
          label: 'E2E 模拟语音合成',
          description: '源码 Electron E2E 验证插件 TTS'
        },
        mockStt: {
          type: 'stt',
          label: 'E2E 模拟语音识别',
          description: '源码 Electron E2E 验证插件 STT'
        }
      }
    })
  )
  await fs.writeFile(
    path.join(root, 'preload.js'),
    [
      "'use strict'",
      "window.ztools.registerProvider('mockTts', async (input) => {",
      '  const wav = Buffer.alloc(46)',
      "  wav.write('RIFF', 0)",
      '  wav.writeUInt32LE(38, 4)',
      "  wav.write('WAVEfmt ', 8)",
      '  wav.writeUInt32LE(16, 16)',
      '  wav.writeUInt16LE(1, 20)',
      '  wav.writeUInt16LE(1, 22)',
      '  wav.writeUInt32LE(16000, 24)',
      '  wav.writeUInt32LE(32000, 28)',
      '  wav.writeUInt16LE(2, 32)',
      '  wav.writeUInt16LE(16, 34)',
      "  wav.write('data', 36)",
      '  wav.writeUInt32LE(2, 40)',
      "  return { audioBase64: wav.toString('base64'), mimeType: 'audio/wav', voiceId: input.voice || 'e2e-voice' }",
      '})',
      "window.ztools.registerProvider('mockStt', async (input) => {",
      "  return { text: 'E2E 识别成功:' + (input.language || 'auto') }",
      '})'
    ].join('\n')
  )
  await fs.writeFile(
    path.join(root, 'index.html'),
    '<!doctype html><html><body><main>Voice Provider E2E Ready</main></body></html>'
  )
  return path.join(root, 'plugin.json')
}

test('语音提供商设置、桌面伙伴声音配置与插件语音消费端到端闭环（M1-M3）', async ({
  browserName: _browserName
}, testInfo) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cai-voice-e2e-'))
  const dataRoot = path.join(root, 'data')
  const legacyRoot = path.join(root, 'legacy')
  await fs.mkdir(legacyRoot)
  const pluginConfigPath = await createVoiceProviderPlugin(path.join(root, 'voice-provider-e2e'))

  let application: ElectronApplication | undefined
  try {
    const launchEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[0] !== 'ELECTRON_RUN_AS_NODE' && Boolean(entry[1])
      )
    )
    application = await electron.launch({
      args: [projectRoot],
      cwd: projectRoot,
      env: {
        ...launchEnv,
        ZTOOLS_E2E: '1',
        ZTOOLS_E2E_DESKTOP_PET: '1',
        ZTOOLS_DATA_ROOT: dataRoot,
        ZTOOLS_LEGACY_USER_DATA_PATH: legacyRoot,
        ZTOOLS_SETTING_DEV_SERVER_URL: 'http://127.0.0.1:15177'
      }
    })

    const page = await application.firstWindow()
    await expect(page.locator('.search-input')).toBeVisible()
    await page.locator('.search-input').fill('通用设置')
    await page.locator('.app-item, .list-item').filter({ hasText: '通用设置' }).first().click()

    /**
     * 对隔离设置视图执行脚本。
     * @param script 页面脚本。
     * @returns 脚本返回值。
     */
    const settings = (script: string): Promise<any> =>
      inPlugin(application!, '127.0.0.1:15177', script)

    await expect.poll(() => settings('document.body.innerText')).toContain('开机自动启动')

    // 1. 验证设置 → 提供商 → 语音 Tab 完整渲染内置 TTS/STT 通道与本地模型状态。
    await settings("location.hash = '#/providers?tab=voice'; true")
    await expect.poll(() => settings('document.body.innerText')).toContain('语音合成（朗读 / TTS）')
    await expect.poll(() => settings('document.body.innerText')).toContain('本地神经语音（Kokoro）')
    await expect.poll(() => settings('document.body.innerText')).toContain('系统原生语音（离线）')
    await expect
      .poll(() => settings('document.body.innerText'))
      .toContain('本地离线语音识别（SenseVoice）')
    await expect.poll(() => settings('document.body.innerText')).toContain('OpenAI 兼容语音识别')

    const ttsAll = await settings("window.ztools.internal.providers.getAll('tts')")
    expect(ttsAll.success).toBe(true)
    expect(ttsAll.data.map((item: { id: string }) => item.id)).toEqual(
      expect.arrayContaining(['builtin-system-tts', 'builtin-local-tts', 'builtin-openai-tts'])
    )

    const localStatus = await settings('window.ztools.internal.providers.getLocalVoiceStatus()')
    expect(localStatus.success).toBe(true)
    expect(localStatus.data.tts.installed).toBe(false)
    expect(localStatus.data.stt.installed).toBe(false)

    // 截图保存语音提供商页面（仅截取插件 WebContentsView 可见区域）。
    const screenshot = await application.evaluate(async ({ webContents }) =>
      (
        await webContents
          .getAllWebContents()
          .find((item) => item.getURL().startsWith('http://127.0.0.1:15177'))!
          .capturePage()
      )
        .toPNG()
        .toString('base64')
    )
    await fs.writeFile(
      testInfo.outputPath('voice-providers-tab.png'),
      Buffer.from(screenshot, 'base64')
    )

    // 2. 验证桌面伙伴设置页的声音摘要、音色下拉、音量滑杆和深链跳转。
    await settings("location.hash = '#/desktopCompanion'; true")
    await expect
      .poll(() =>
        settings('document.querySelector("[data-testid=companion-voice-summary]")?.textContent')
      )
      .toContain('当前朗读通道')
    expect(
      await settings('Boolean(document.querySelector("[data-testid=companion-voice-name]"))')
    ).toBe(true)
    expect(
      await settings('Boolean(document.querySelector("[data-testid=companion-voice-volume]"))')
    ).toBe(true)
    await settings(
      'document.querySelector("[data-testid=companion-open-voice-providers]")?.click(); true'
    )
    await expect.poll(() => settings('location.hash')).toBe('#/providers?tab=voice')

    // 3. 验证 M3 插件声明并被消费方通过 ztools.tts / ztools.stt 端到端调用。
    const imported = await settings(
      `window.ztools.internal.importDevPlugin(${JSON.stringify(pluginConfigPath)})`
    )
    expect(imported).toMatchObject({ success: true })
    const installed = await settings(
      `window.ztools.internal.installDevPlugin('voice-provider-e2e')`
    )
    expect(installed).toMatchObject({ success: true })

    const ttsProvidersAfterInstall = await settings(
      "window.ztools.internal.providers.getAll('tts')"
    )
    const sttProvidersAfterInstall = await settings(
      "window.ztools.internal.providers.getAll('stt')"
    )
    const pluginTts = ttsProvidersAfterInstall.data.find(
      (item: { id: string; key?: string }) =>
        item.id.includes('voice-provider-e2e') && item.id.endsWith(':mockTts')
    )
    const pluginStt = sttProvidersAfterInstall.data.find(
      (item: { id: string; key?: string }) =>
        item.id.includes('voice-provider-e2e') && item.id.endsWith(':mockStt')
    )
    expect(pluginTts).toBeTruthy()
    expect(pluginStt).toBeTruthy()

    const pluginTtsId = pluginTts.id
    const pluginSttId = pluginStt.id
    expect(
      await settings(
        `window.ztools.internal.providers.setDefault('tts', ${JSON.stringify(pluginTtsId)})`
      )
    ).toMatchObject({ success: true })
    expect(
      await settings(
        `window.ztools.internal.providers.setDefault('stt', ${JSON.stringify(pluginSttId)})`
      )
    ).toMatchObject({ success: true })

    // 通过设置插件内的 ztools.tts / ztools.stt 验证完整 IPC + preload + providerManager 闭环。
    const ttsRes = await settings("window.ztools.tts('端到端测试', { voice: 'custom-v1' })")
    expect(ttsRes).toMatchObject({ mimeType: 'audio/wav', voiceId: 'custom-v1' })
    expect(typeof ttsRes.audioBase64).toBe('string')
    expect(ttsRes.audioBase64.length).toBeGreaterThan(20)

    const sttRes = await settings(
      `window.ztools.stt(${JSON.stringify(ttsRes.audioBase64)}, { language: 'zh' })`
    )
    expect(sttRes).toEqual({ text: 'E2E 识别成功:zh' })
  } finally {
    if (application) await application.close().catch(() => undefined)
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined)
  }
})
