import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AiChatEvent, AiChatOption } from '../../src/main/core/aiChatTransport'
import { createDshPetModelService } from '../../src/main/core/desktopPet/dshPetModelService'

const mocks = vi.hoisted(
  /**
   * 隔离主程序模型配置和所有供应商网络请求。
   * @returns 本集成用例的模型替身。
   */
  () => ({ choices: vi.fn(), resolve: vi.fn(), adapter: vi.fn(), stream: vi.fn() })
)
vi.mock(
  '../../src/main/core/aiProviderService',
  /**
   * 提供已启用的测试模型，避免读取真实设备凭据。
   * @returns 模型服务替身。
   */
  () => ({ default: { getModelChoices: mocks.choices, resolveModel: mocks.resolve } })
)
vi.mock(
  '../../src/main/api/plugin/aiProtocol/adapters',
  /**
   * 阻止真实供应商协议初始化。
   * @returns 协议工厂替身。
   */
  () => ({ createAdapter: mocks.adapter })
)
vi.mock(
  '../../src/main/core/aiChatTransport',
  /**
   * 将模型传输固定在进程内，HTTP 仅连接本测试的回环服务。
   * @returns 不访问外网的模型传输替身。
   */
  () => ({ streamSingleAiProtocolChat: mocks.stream })
)

const hostPath = resolve('resources/dsh-pet/lib/host.mjs')
const hostEntry = pathToFileURL(hostPath).href
const cleanups: Array<() => Promise<void>> = []
const originalHome = process.env.CAI_DESKTOP_PET_HOME
const originalInProcess = process.env.DSH_PET_IN_PROCESS

beforeAll(
  /**
   * 要求主构建已提供完整资源；本文件不能覆盖正在用于 E2E 的资源。
   * @returns 资源可读后结束的 Promise。
   * @throws 完整宿主 bundle 缺失时明确失败。
   */
  async () => {
    try {
      await access(hostPath)
    } catch {
      throw new Error('缺少完整桌宠 resources/dsh-pet/lib/host.mjs，请先由主构建生成资源')
    }
  }
)

beforeEach(
  /**
   * 每个用例从无历史、无真实凭据的模型状态开始。
   * @returns 无返回值。
   */
  () => {
    vi.resetAllMocks()
    mocks.choices.mockReturnValue([{ value: 'test-model-ref', label: '隔离测试模型' }])
    mocks.resolve.mockReturnValue({
      provider: { apiKey: 'fixture-only-key' },
      model: { modelId: 'fixture-model', ref: 'test-model-ref', inputModalities: ['text'] }
    })
    mocks.stream.mockImplementation(
      /**
       * 模拟协议正文增量与最终正文，验证中间层不会重复发布回复。
       * @param _adapter 协议替身。
       * @param _model 远端模型标识。
       * @param _option 由 CAI 桥转换的消息。
       * @param _signal 请求中止信号。
       * @param onEvent 正文增量回调。
       * @returns 包含同一完整正文的模拟响应。
       */
      async (
        _adapter: unknown,
        _model: string,
        _option: AiChatOption,
        _signal: AbortSignal,
        onEvent: (event: AiChatEvent) => void
      ) => {
        onEvent({ type: 'content', delta: '收到，' })
        onEvent({ type: 'content', delta: '你好。' })
        return { content: '收到，你好。' }
      }
    )
  }
)

afterEach(
  /**
   * 先释放宿主循环及本机服务，再删除本用例临时目录并恢复环境。
   * @returns 全部隔离资源释放后结束的 Promise。
   */
  async () => {
    try {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    } finally {
      if (originalHome === undefined) delete process.env.CAI_DESKTOP_PET_HOME
      else process.env.CAI_DESKTOP_PET_HOME = originalHome
      if (originalInProcess === undefined) delete process.env.DSH_PET_IN_PROCESS
      else process.env.DSH_PET_IN_PROCESS = originalInProcess
    }
  }
)

/**
 * 运行真实上游宿主与路由，模型传输保持 mock；不创建 Electron 或读取 ~/.dsh。
 * @returns 隔离的数据目录、首只真实宠物和已鉴权 HTTP 请求入口。
 * @throws 配置、宿主初始化或本机监听失败时抛出。
 */
async function startHost() {
  const host = await import(/* @vite-ignore */ hostEntry)
  const home = await mkdtemp(join(tmpdir(), 'cai-pet-chat-integration-'))
  cleanups.push(
    /**
     * 删除本用例刚创建的临时目录，目标不来自用户输入或配置。
     * @returns 临时文件清理完成的 Promise。
     */
    () => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  )
  process.env.CAI_DESKTOP_PET_HOME = home
  process.env.DSH_PET_IN_PROCESS = '1'
  const paths = host.configPathsFor(host.PACKAGE_ROOT, home)
  const defaults = host.readAllConfig(paths)
  const pets = defaults.main.pets.map(
    /**
     * 关闭所有后台生成与余额查询，仅保留主动对话的真实路径。
     * @param pet 上游默认宠物配置。
     * @returns 无后台外部请求的宠物配置。
     */
    (pet: Record<string, unknown>) => ({
      ...pet,
      display: 'desktop',
      whisperEnabled: false,
      balanceEnabled: false,
      workStatusEnabled: false
    })
  )
  await mkdir(join(home, 'dsh-pet'), { recursive: true })
  await writeFile(
    paths.userFile,
    JSON.stringify({
      pets,
      voiceEnabled: false,
      voiceTodoEnabled: false,
      voiceWhisperEnabled: false,
      notificationsEnabled: false,
      chatImageEnabled: false,
      chatAnimationEnabled: false
    }),
    'utf8'
  )
  const logger = {
    /**
     * 接收测试宿主的普通日志，避免打印路径及令牌。
     * @returns 无返回值。
     */
    info() {},
    /**
     * 接收测试宿主的警告。
     * @returns 无返回值。
     */
    warn() {},
    /**
     * 接收测试宿主的错误，初始化失败另以 failures 断言。
     * @returns 无返回值。
     */
    error() {},
    /**
     * 接收调试日志。
     * @returns 无返回值。
     */
    debug() {}
  }
  const fallback = host.createStandaloneAi(home, logger)
  const ai = createDshPetModelService({ fallback })
  const security = host.createRequestSecurity()
  let port = 0
  const context = host.createStandaloneContext({
    /**
     * 服务监听后提供真实随机端口，不允许回落到 DSH 默认地址。
     * @returns 本测试监听端口。
     */
    port: () => port,
    logger,
    ai,
    authenticatedUrl: security.authenticatedUrl
  })
  const transcribe = vi.fn(
    /**
     * 仅返回合成录音的测试文本，不调用语音供应商或麦克风。
     * @param _spec 合成音频与语言。
     * @param signal 本次识别的中止信号。
     * @returns 固定转写正文。
     */
    async (_spec: unknown, signal: AbortSignal) => {
      expect(signal).toBeInstanceOf(AbortSignal)
      expect(signal.aborted).toBe(false)
      return { text: '隔离录音转写' }
    }
  )
  context.ctx.provide('speechToText', {
    /**
     * 只登记本用例的内存识别器。
     * @returns 测试识别器列表。
     */
    listProviders: () => [{ id: 'fixture-speech' }],
    /**
     * 保留录音字节供后续断言，不接触外部音频设备。
     * @param input 合成音频。
     * @returns 原始合成识别请求。
     */
    resolve: (input: unknown) => input,
    transcribe
  })
  const server = await host.startRouter(context.routes, {
    security,
    ai,
    /**
     * 不输出随机端口等环境信息。
     * @returns 无返回值。
     */
    log() {},
    /**
     * 提供测试状态页。
     * @returns 当前初始化状态。
     */
    status: () => ({ ready: true }),
    /**
     * 提供无脚本的测试落地页。
     * @returns 测试页面正文。
     */
    landingPage: () => 'isolated integration'
  })
  port = server.port
  cleanups.push(
    /**
     * 关闭仅监听本机的随机端口。
     * @returns HTTP 服务关闭完成的 Promise。
     */
    () => server.close()
  )
  cleanups.push(
    /**
     * 停止上游周期任务与模型服务，优先于删除数据目录。
     * @returns 宿主释放完成的 Promise。
     */
    () => context.dispose()
  )
  host.apply(context.ctx)
  expect(context.failures).toEqual([])
  const endpoint = `http://127.0.0.1:${port}/dsh-pet-7340`
  const petId = pets[0].id as string
  return {
    home,
    endpoint,
    petId,
    transcribe,
    /**
     * 访问真实路由并附加仅本测试持有的随机令牌。
     * @param rest 宠物路由及查询串。
     * @param body 可选 JSON 请求体；缺省为 GET。
     * @returns 真实 HTTP 响应。
     */
    request(rest: string, body?: unknown) {
      return fetch(`${endpoint}/${rest}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', 'X-DSH-Pet-Token': security.token },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })
    }
  }
}

describe('完整桌宠 host 到 CAI 模型与记忆的集成' /**
 * 验证路由、模型选择、传输、落盘和错误之间的真实连接。
 * @returns 无返回值。
 */, () => {
  it(
    '真实 POST /chat 返回正文并将一问一答持久化，下一轮带入历史',
    { timeout: 30_000 },
    /**
     * 通过真实 HTTP 边界验证密钥隔离、正文去重与历史回放。
     * @returns 断言完成的 Promise。
     */
    async () => {
      const fixture = await startHost()
      const rest = `chat?pet=${encodeURIComponent(fixture.petId)}&surface=desktop`
      const rejected = await fetch(`${fixture.endpoint}/${rest}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '未授权消息' })
      })
      expect(rejected.status).toBe(403)
      expect(mocks.stream).not.toHaveBeenCalled()
      const response = await fixture.request(rest, { text: '你好，记住这次问候' })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true, text: '收到，你好。' })
      expect(mocks.stream).toHaveBeenCalledOnce()
      const memoryFile = join(fixture.home, 'dsh-pet/memory.json')
      const saved = await readFile(memoryFile, 'utf8')
      expect(saved).not.toContain('fixture-only-key')
      expect(JSON.parse(saved).main[fixture.petId].messages).toEqual([
        { role: 'user', content: '你好，记住这次问候', ts: expect.any(Number) },
        { role: 'assistant', content: '收到，你好。', ts: expect.any(Number) }
      ])
      const history = await fixture.request(rest)
      expect((await history.json()).messages).toHaveLength(2)
      const second = await fixture.request(rest, { text: '刚才说了什么？' })
      expect((await second.json()).ok).toBe(true)
      const options = mocks.stream.mock.calls[1][2] as AiChatOption
      expect(options.messages).toContainEqual({
        role: 'user',
        content: [{ type: 'text', text: '你好，记住这次问候' }]
      })
      expect(options.messages).toContainEqual({
        role: 'assistant',
        content: [{ type: 'text', text: '收到，你好。' }]
      })
      expect(
        JSON.parse(await readFile(memoryFile, 'utf8')).main[fixture.petId].messages
      ).toHaveLength(4)
    }
  )

  it(
    '供应商失败不追加记忆，也不伪造成功回复',
    { timeout: 30_000 },
    /**
     * 已有一轮历史时模拟供应商失败，磁盘内容必须保持原样。
     * @returns 断言完成的 Promise。
     */
    async () => {
      const fixture = await startHost()
      const rest = `chat?pet=${encodeURIComponent(fixture.petId)}&surface=desktop`
      await fixture.request(rest, { text: '成功的一轮' })
      const memoryFile = join(fixture.home, 'dsh-pet/memory.json')
      const before = await readFile(memoryFile, 'utf8')
      mocks.stream.mockRejectedValue(new Error('fixture-only-key should never reach renderer'))
      const result = await (await fixture.request(rest, { text: '失败的一轮' })).json()
      expect(result.ok).toBe(false)
      expect(result.reason).toBe('generate-error')
      expect(result.text).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain('fixture-only-key')
      expect(await readFile(memoryFile, 'utf8')).toBe(before)
    }
  )

  it(
    '无模型时明确返回 provider-missing，磁盘不存在伪成功记忆',
    { timeout: 30_000 },
    /**
     * 验证未配置 CAI 或独立模型时不会走真实供应商请求。
     * @returns 断言完成的 Promise。
     */
    async () => {
      mocks.choices.mockReturnValue([])
      mocks.resolve.mockReturnValue(null)
      const fixture = await startHost()
      const rest = `chat?pet=${encodeURIComponent(fixture.petId)}&surface=desktop`
      const result = await (await fixture.request(rest, { text: '没有模型的消息' })).json()
      expect(result).toMatchObject({ ok: false, reason: 'provider-missing' })
      expect(result.text).toBeUndefined()
      expect(mocks.stream).not.toHaveBeenCalled()
      await expect(
        readFile(join(fixture.home, 'dsh-pet/memory.json'), 'utf8')
      ).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await (await fixture.request(rest)).json()).messages).toEqual([])
    }
  )

  it(
    '真实 /voice/hear 将主动提交的合成音频交给注入识别器',
    { timeout: 30_000 },
    /**
     * 验证语音路由连接，不调用外网、不打开麦克风或音频硬件。
     * @returns 断言完成的 Promise。
     */
    async () => {
      const fixture = await startHost()
      const bytes = Buffer.from('synthetic-audio-fixture')
      const response = await fixture.request('voice/hear', {
        audio: bytes.toString('base64'),
        language: 'zh'
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true, text: '隔离录音转写' })
      expect(fixture.transcribe).toHaveBeenCalledOnce()
      const spec = fixture.transcribe.mock.calls[0][0] as { audio: Uint8Array; language: string }
      expect(Buffer.from(spec.audio)).toEqual(bytes)
      expect(spec.language).toBe('zh')
      expect(mocks.stream).not.toHaveBeenCalled()
    }
  )
})
