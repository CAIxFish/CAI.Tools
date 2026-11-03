import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiChatEvent, AiChatMessage } from '../../src/main/core/aiChatTransport'
import {
  DshPetAiAdapter,
  type DshPetAiTransport
} from '../../src/main/core/desktopPet/dshPetAiAdapter'

const mocks = vi.hoisted(
  /**
   * 替代所有供应商入口，测试不读取凭据或发送真实请求。
   * @returns 供应商测试替身。
   */
  () => ({ resolveModel: vi.fn(), createAdapter: vi.fn(), stream: vi.fn() })
)

vi.mock(
  '../../src/main/core/aiProviderService',
  /**
   * 隔离真实模型配置及数据库。
   * @returns 模型服务替身。
   */
  () => ({ default: { resolveModel: mocks.resolveModel } })
)
vi.mock(
  '../../src/main/api/plugin/aiProtocol/adapters',
  /**
   * 阻止真实协议适配器初始化。
   * @returns 协议工厂替身。
   */
  () => ({ createAdapter: mocks.createAdapter })
)
vi.mock(
  '../../src/main/core/aiChatTransport',
  /**
   * 替换真实联网入口。
   * @returns 协议传输替身。
   */
  () => ({ streamSingleAiProtocolChat: mocks.stream })
)

/**
 * 创建故意忽略 abort 的供应商，验证调用方自身的硬取消边界。
 * @returns 传输、请求信息及可手动完成的结果。
 */
function controlled() {
  let resolve!: (value: string | null) => void
  let reject!: (error: Error) => void
  let signal!: AbortSignal
  let messages!: AiChatMessage[]
  const promise = new Promise<string | null>(
    /**
     * 保留供应商完成接口。
     * @param complete 成功完成回调。
     * @param fail 失败回调。
     * @returns 无返回值。
     */
    (complete, fail) => {
      resolve = complete
      reject = fail
    }
  )
  const transport = vi.fn<DshPetAiTransport>(
    /**
     * 捕获受控上下文并返回不会自动取消的请求。
     * @param context 请求消息。
     * @param abortSignal 请求取消信号。
     * @returns 手动完成的供应商结果。
     */
    (context, abortSignal) => {
      messages = context
      signal = abortSignal
      return promise
    }
  )
  return {
    transport,
    resolve,
    reject,
    /**
     * 读取捕获的取消信号。
     * @returns 当前请求信号。
     */
    get signal() {
      return signal
    },
    /**
     * 读取当前请求的有限上下文。
     * @returns 请求消息。
     */
    get messages() {
      return messages
    }
  }
}

describe('DshPetAiAdapter' /**
 * 验证模型复用、正文限制及取消生命周期。
 * @returns 无返回值。
 */, () => {
  beforeEach(
    /**
     * 为每个用例重置隔离的供应商与虚拟时钟。
     * @returns 无返回值。
     */
    () => {
      vi.useFakeTimers()
      vi.setSystemTime(0)
      vi.resetAllMocks()
      mocks.resolveModel.mockReturnValue(null)
    }
  )
  afterEach(
    /**
     * 验证定时器均已释放并恢复真实时钟。
     * @returns 无返回值。
     */
    () => {
      expect(vi.getTimerCount()).toBe(0)
      vi.useRealTimers()
    }
  )

  it('没有模型时返回 null，不创建协议请求' /**
   * 验证未配置模型完全保留本地反馈。
   * @returns 测试完成的 Promise。
   */, async () => {
    const adapter = new DshPetAiAdapter()
    await expect(adapter.react('stroke')).resolves.toBeNull()
    expect(mocks.resolveModel).toHaveBeenCalledWith(undefined)
    expect(mocks.createAdapter).not.toHaveBeenCalled()
    expect(mocks.stream).not.toHaveBeenCalled()
  })

  it.each([
    { reasoning: false, maxTokens: 512 },
    {
      reasoning: {
        protocol: 'passthrough',
        efforts: { low: '1024' },
        defaultEffort: 'low',
        responseField: 'auto'
      },
      maxTokens: 2048
    },
    {
      reasoning: {
        protocol: 'passthrough',
        efforts: { off: null, low: '1024' },
        defaultEffort: 'off',
        responseField: 'auto'
      },
      maxTokens: 512
    }
  ])(
    '输出预算兼容已配置的推理能力：$maxTokens',
    /**
     * 验证普通短句降低预算而启用 thinking 的模型满足最低总预算。
     * @param scenario 模型推理配置与预期预算。
     * @returns 测试完成的 Promise。
     */
    async (scenario) => {
      mocks.resolveModel.mockReturnValue({
        provider: { apiKey: 'test', apiFormat: 'anthropic-messages' },
        model: { modelId: 'claude-test', reasoning: scenario.reasoning }
      })
      mocks.stream.mockResolvedValue({ content: '陪你慢慢来。' })
      await expect(new DshPetAiAdapter().react('stroke')).resolves.toMatchObject({ source: 'ai' })
      expect(mocks.stream.mock.calls[0][2].maxTokens).toBe(scenario.maxTokens)
    }
  )

  it('生产传输复用默认模型，只采集 content 并保持受控动作' /**
   * 验证现有协议能力被复用，推理和工具不会进入台词。
   * @returns 测试完成的 Promise。
   */, async () => {
    const provider = { apiKey: 'main-process-only', enabled: true }
    mocks.resolveModel.mockReturnValue({ provider, model: { modelId: 'enabled-model' } })
    mocks.createAdapter.mockReturnValue('mock-protocol')
    mocks.stream.mockImplementation(
      /**
       * 模拟混合的推理、正文与工具事件。
       * @param _adapter 协议实例。
       * @param _model 远端模型。
       * @param _option 请求选项。
       * @param _signal 请求信号。
       * @param onEvent 协议事件接收器。
       * @returns 只有推理的最终对象，正文由流式事件补足。
       */
      async (_adapter, _model, _option, _signal, onEvent: (event: AiChatEvent) => void) => {
        onEvent({ type: 'reasoning', delta: '秘密推理' })
        onEvent({ type: 'content', delta: '刚醒来，' })
        onEvent({ type: 'content', delta: '继续陪你。' })
        onEvent({ type: 'tool_call', index: 0, id: 'tool', name: '任意工具', argumentsDelta: '{}' })
        return { content: null, reasoning_content: '秘密推理' }
      }
    )
    const result = await new DshPetAiAdapter().react('wake')
    expect(result).toMatchObject({
      source: 'ai',
      text: '刚醒来，继续陪你。',
      action: 'waving',
      emotion: 'warm'
    })
    expect(result?.id).toEqual(expect.any(String))
    expect(mocks.createAdapter).toHaveBeenCalledWith(provider)
    const args = mocks.stream.mock.calls[0]
    expect(args[0]).toBe('mock-protocol')
    expect(args[1]).toBe('enabled-model')
    expect(args[2]).toMatchObject({ maxTokens: 512, timeout: 8000 })
    expect(args[2].messages).toHaveLength(2)
    expect(args[2].messages[1].content).toBe('你刚刚从休息状态醒来。')
    expect(JSON.stringify(args[2])).not.toContain('main-process-only')
    expect(JSON.stringify(result)).not.toContain('秘密推理')
  })

  it('纯推理响应及模型读取失败均返回 null' /**
   * 验证错误与空正文不能成为 AI 成功反馈。
   * @returns 测试完成的 Promise。
   */, async () => {
    mocks.resolveModel.mockReturnValue({ provider: { apiKey: 'test' }, model: { modelId: 'm' } })
    mocks.stream.mockResolvedValue({ content: null, reasoning_content: '不能显示' })
    await expect(new DshPetAiAdapter().react('stroke')).resolves.toBeNull()
    mocks.resolveModel.mockImplementation(
      /**
       * 模拟配置读取异常。
       * @returns 无返回值。
       * @throws 固定测试错误。
       */
      () => {
        throw new Error('private-key')
      }
    )
    await expect(new DshPetAiAdapter().react('wake')).resolves.toBeNull()
  })

  it.each([
    '',
    ' \n\t ',
    '<think>不能显示</think>',
    '<analysis>未结束推理',
    '<b></b>',
    '<script>不能执行或显示</script><style>不能显示</style>',
    '<!-- 不能显示 -->'
  ])(
    '无有效正文返回 null：%s',
    /**
     * 验证空正文及混入正文的思考区段不会发布。
     * @param text 供应商正文。
     * @returns 测试完成的 Promise。
     */
    async (text) => {
      const transport = vi.fn<DshPetAiTransport>().mockResolvedValue(text)
      await expect(new DshPetAiAdapter({ transport }).react('settle')).resolves.toBeNull()
    }
  )

  it.each([
    ['<b>放稳啦</b>', '放稳啦'],
    ['<p>慢慢来<br>我会<strong>陪着你</strong>。</p><p>加油！</p>', '慢慢来 我会陪着你。 加油！'],
    [
      '<span title="1 > 0">好呀</span><img src="https://invalid.test/pet" onerror="alert(1)">',
      '好呀'
    ],
    ['陪你&nbsp;&amp;&nbsp;一起 &#x1F431;&#128062; &copy;', '陪你 & 一起 🐱🐾 ©'],
    ['&lt;b&gt;放稳啦&lt;/b&gt;', '放稳啦'],
    ['<script>坏内容</script>你好<style>坏样式</style><!-- 注释 -->', '你好'],
    ['<span>2 < 3，5 > 4，*继续*</span>', '2 < 3，5 > 4，*继续*']
  ])(
    'HTML 回复转换为可读正文：%s',
    /**
     * 验证格式标签、实体、不可见内容及普通符号不会泄漏或破坏台词。
     * @param html 供应商返回的 HTML 正文。
     * @param expected 预期的单行纯文本。
     * @returns 测试完成的 Promise。
     */
    async (html, expected) => {
      const transport = vi.fn<DshPetAiTransport>().mockResolvedValue(html)
      await expect(new DshPetAiAdapter({ transport }).react('settle')).resolves.toMatchObject({
        text: expected
      })
    }
  )

  it('先提取 HTML 正文再限制60字，标签及实体不占正文额度', /**
   * 验证长属性与字符实体不会消耗可见台词预算。
   * @returns 测试完成的 Promise。
   */ async () => {
    const transport = vi
      .fn<DshPetAiTransport>()
      .mockResolvedValue(`<span title="${'属性'.repeat(60)}">${'&#x1F431;'.repeat(80)}</span>`)
    await expect(new DshPetAiAdapter({ transport }).react('settle')).resolves.toMatchObject({
      text: '🐱'.repeat(60)
    })
  })

  it('过滤思考与控制字符，以 Unicode 字符截断单行正文至60字' /**
   * 验证长正文限制不截断代理对，动作不会来自模型输出。
   * @returns 测试完成的 Promise。
   */, async () => {
    const transport = vi
      .fn<DshPetAiTransport>()
      .mockResolvedValue(`<think>私有推理</think>  好\n\t呀\u0000 ${'🐬'.repeat(80)}`)
    const result = await new DshPetAiAdapter({ transport }).react('settle')
    expect(result).toMatchObject({ source: 'ai', action: 'idle', emotion: 'warm' })
    expect(result?.text).toBe(`好 呀 ${'🐬'.repeat(56)}`)
    expect(Array.from(result!.text)).toHaveLength(60)
  })

  it('传输拒绝或同步抛错均返回 null' /**
   * 验证供应商敏感错误不会进入返回值。
   * @returns 测试完成的 Promise。
   */, async () => {
    const transport = vi.fn<DshPetAiTransport>().mockRejectedValue(new Error('secret-key'))
    await expect(new DshPetAiAdapter({ transport }).react('stroke')).resolves.toBeNull()
    transport.mockImplementation(
      /**
       * 模拟传输启动时立即失败。
       * @returns 无返回值。
       * @throws 固定测试错误。
       */
      () => {
        throw new Error('secret-endpoint')
      }
    )
    await expect(new DshPetAiAdapter({ transport }).react('stroke')).resolves.toBeNull()
  })

  it('首个请求可立即执行，15秒冷却限制后续请求' /**
   * 验证注入时钟与默认冷却边界。
   * @returns 测试完成的 Promise。
   */, async () => {
    let now = 0
    const transport = vi.fn<DshPetAiTransport>().mockResolvedValue('陪着你。')
    const adapter = new DshPetAiAdapter({
      transport,
      /**
       * 提供与计时器无关的受控时间。
       * @returns 当前虚拟毫秒数。
       */
      now: () => now
    })
    expect(await adapter.react('stroke')).not.toBeNull()
    now = 14_999
    await expect(adapter.react('wake')).resolves.toBeNull()
    expect(transport).toHaveBeenCalledTimes(1)
    now = 15_000
    expect(await adapter.react('settle')).not.toBeNull()
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('新事件即使处于冷却也会取消旧反馈' /**
   * 验证旧事件台词不会在更新的本地反馈之后迟到。
   * @returns 测试完成的 Promise。
   */, async () => {
    const request = controlled()
    const adapter = new DshPetAiAdapter({ transport: request.transport })
    const pending = adapter.react('stroke')
    await expect(adapter.react('settle')).resolves.toBeNull()
    await expect(pending).resolves.toBeNull()
    expect(request.signal.aborted).toBe(true)
    expect(request.transport).toHaveBeenCalledTimes(1)
    request.resolve('旧事件')
    await Promise.resolve()
  })

  it('新请求取消旧请求，旧完成回调不会清理新请求' /**
   * 验证并发替换与迟到完成结果隔离。
   * @returns 测试完成的 Promise。
   */, async () => {
    const first = controlled()
    const second = controlled()
    const transport = vi
      .fn<DshPetAiTransport>()
      .mockImplementationOnce(first.transport)
      .mockImplementationOnce(second.transport)
    const adapter = new DshPetAiAdapter({ transport, cooldownMs: 0 })
    const oldResult = adapter.react('stroke')
    const newResult = adapter.react('settle')
    await expect(oldResult).resolves.toBeNull()
    expect(first.signal.aborted).toBe(true)
    expect(second.signal.aborted).toBe(false)
    first.resolve('旧结果')
    await Promise.resolve()
    second.resolve('新结果')
    await expect(newResult).resolves.toMatchObject({ text: '新结果', action: 'idle' })
    expect(second.messages).toHaveLength(2)
    expect(second.messages[1].content).toBe('用户刚刚把你放稳在桌面上。')
  })

  it('cancel及时结束不合作的请求，实例之后可重新使用' /**
   * 验证主动取消和迟到失败不会泄漏请求或阻止后续事件。
   * @returns 测试完成的 Promise。
   */, async () => {
    const request = controlled()
    const transport = vi
      .fn<DshPetAiTransport>()
      .mockImplementationOnce(request.transport)
      .mockResolvedValue('又见面啦。')
    const adapter = new DshPetAiAdapter({ transport, cooldownMs: 0 })
    const pending = adapter.react('wake')
    adapter.cancel()
    await expect(pending).resolves.toBeNull()
    expect(request.signal.aborted).toBe(true)
    request.reject(new Error('迟到失败'))
    await expect(adapter.react('stroke')).resolves.toMatchObject({ text: '又见面啦。' })
  })

  it('cleanup后迟到成功与后续事件均不能发布' /**
   * 验证永久关闭的适配器不再启动供应商请求。
   * @returns 测试完成的 Promise。
   */, async () => {
    const request = controlled()
    const adapter = new DshPetAiAdapter({ transport: request.transport, cooldownMs: 0 })
    const pending = adapter.react('wake')
    adapter.cleanup()
    adapter.cleanup()
    await expect(pending).resolves.toBeNull()
    expect(request.signal.aborted).toBe(true)
    request.resolve('退出后迟到')
    await expect(adapter.react('stroke')).resolves.toBeNull()
    expect(request.transport).toHaveBeenCalledTimes(1)
  })

  it('8秒硬超时及时返回null并abort，即使供应商永远不响应' /**
   * 验证真实超时边界与迟到结果、定时器清理。
   * @returns 测试完成的 Promise。
   */, async () => {
    const request = controlled()
    const adapter = new DshPetAiAdapter({ transport: request.transport })
    const pending = adapter.react('wake')
    await vi.advanceTimersByTimeAsync(7999)
    expect(request.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toBeNull()
    expect(request.signal.aborted).toBe(true)
    request.resolve('超时后迟到')
    await Promise.resolve()
  })
})
