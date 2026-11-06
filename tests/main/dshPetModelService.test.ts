import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AiChatEvent, AiChatOption } from '../../src/main/core/aiChatTransport'
import {
  createDshPetModelService,
  type DshPetFallbackAi
} from '../../src/main/core/desktopPet/dshPetModelService'

const mocks = vi.hoisted(
  /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */
  () => ({
    choices: vi.fn(),
    resolve: vi.fn(),
    addProvider: vi.fn(),
    updateProvider: vi.fn(),
    adapter: vi.fn(),
    stream: vi.fn(),
    stat: vi.fn(),
    read: vi.fn()
  })
)
vi.mock(
  '../../src/main/core/aiProviderService' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */,
  () => ({
    default: {
      getModelChoices: mocks.choices,
      resolveModel: mocks.resolve,
      addProvider: mocks.addProvider,
      updateProvider: mocks.updateProvider
    }
  })
)
vi.mock(
  '../../src/main/api/plugin/aiProtocol/adapters' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */,
  () => ({ createAdapter: mocks.adapter })
)
vi.mock(
  '../../src/main/core/aiChatTransport' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */,
  () => ({ streamSingleAiProtocolChat: mocks.stream })
)
vi.mock(
  'node:fs/promises' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */,
  () => ({ stat: mocks.stat, readFile: mocks.read })
)

/**
 * 创建不联网的上游门面，记录所有被代理调用。
 * @returns 符合独立 AI 门面的测试替身。
 */
function fallback() {
  return {
    currentSelection: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      () => ({ provider: 'standalone', model: 'independent-model' })
    ),
    listProviders: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      () => [{ id: 'standalone', name: 'Independent' }]
    ),
    listModels: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      async () => [{ id: 'independent-model', name: 'Independent' }]
    ),
    resolveModelInfo: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      async () => ({ id: 'independent-model' })
    ),
    stream: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      () => ({
        /**
         * 提供隔离测试所需的行为或验证结果。
         * @returns 当前步骤的执行结果。
         */
        async *[Symbol.asyncIterator]() {
          yield { type: 'text' as const, text: 'independent' }
        }
      })
    ),
    getSettings: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      () => ({ hasKey: false, model: '', baseUrl: '' })
    ),
    saveSettings: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @param value 当前步骤使用的参数。
       * @returns 当前步骤的执行结果。
       */
      async (value: unknown) => value
    ),
    testConnection: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      async () => ({ ok: true })
    ),
    discoverModels: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      async () => ({ ok: true, models: [] })
    ),
    queryBalance: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      async () => ({ ok: false, reason: 'unsupported' })
    ),
    balanceAuth: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      () => ({ provider: '', apiKey: '' })
    ),
    isReady: vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      () => false
    ),
    dispose: vi.fn()
  } satisfies DshPetFallbackAi
}

/**
 * 消费有限正文序列，便于核对没有重复发布最终回复。
 * @param source 模型正文序列。
 * @returns 合并后的正文。
 */
async function collect(source: AsyncIterable<{ type: 'text'; text: string }>): Promise<string> {
  let result = ''
  for await (const value of source) result += value.text
  return result
}

const request = {
  provider: 'cai',
  model: 'ref-main',
  system: '角色',
  messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }]
}

describe('完整桌宠的 CAI 模型桥接' /**
 * 提供隔离测试所需的行为或验证结果。
 * @returns 当前步骤的执行结果。
 */, () => {
  beforeEach(
    /**
     * 提供隔离测试所需的行为或验证结果。
     * @returns 当前步骤的执行结果。
     */
    () => {
      vi.resetAllMocks()
      mocks.choices.mockReturnValue([{ value: 'ref-main', label: '本机模型' }])
      mocks.resolve.mockReturnValue({
        provider: {
          id: 'provider-1',
          name: 'DeepSeek',
          apiUrl: 'https://api.deepseek.com/v1',
          apiKey: 'secret-device-key',
          apiFormat: 'openai-chat',
          enabled: true,
          selectedModels: [{ ref: 'ref-main', modelId: 'remote-main' }]
        },
        model: { modelId: 'remote-main', ref: 'ref-main', inputModalities: ['text', 'image'] }
      })
      mocks.stream.mockResolvedValue({ content: '最终正文' })
    }
  )

  it('没有旧配置绑定时使用 CAI 模型' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    const upstream = fallback()
    const service = createDshPetModelService({ fallback: upstream })
    expect(service.currentSelection()).toEqual({ provider: 'cai', model: 'ref-main' })
    // 未显式指定供应商时同样必须走 CAI，否则会静默忽略已配置的 CAI 模型。
    expect(await collect(service.stream({ messages: [{ role: 'user', content: 'ping' }] }))).toBe(
      '最终正文'
    )
    expect(upstream.stream).not.toHaveBeenCalled()
    expect(service.getSettings()).toMatchObject({
      protocol: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'remote-main',
      balanceProvider: 'deepseek-official',
      hasKey: true
    })
    expect(service.getSettings()).not.toHaveProperty('apiKey')
    expect(service.balanceAuth()).toEqual({
      provider: 'deepseek-official',
      apiKey: 'secret-device-key'
    })
    service.dispose()
    service.dispose()
    expect(upstream.dispose).toHaveBeenCalledOnce()
  })

  it('旧模型仍可用时保留默认选择，显式 CAI 选择可独立调用且不暴露旧密钥', async () => {
    const upstream = fallback()
    upstream.isReady.mockReturnValue(true)
    upstream.getSettings.mockReturnValue({
      model: 'independent-model',
      hasKey: true,
      baseUrl: 'https://independent.example',
      apiKey: 'legacy-plain-secret'
    })
    upstream.balanceAuth.mockReturnValue({ provider: 'deepseek-official', apiKey: 'legacy-key' })
    const service = createDshPetModelService({ fallback: upstream })
    expect(service.currentSelection()).toEqual({
      provider: 'standalone',
      model: 'independent-model'
    })
    expect(await service.resolveModelInfo()).toEqual({ id: 'independent-model' })
    expect(await collect(service.stream({ messages: [] }))).toBe('independent')
    expect(
      await collect(service.stream({ provider: 'cai', model: 'ref-main', messages: [] }))
    ).toBe('最终正文')
    expect(service.balanceAuth()).toEqual({ provider: 'deepseek-official', apiKey: 'legacy-key' })
    expect(service.getSettings()).toMatchObject({ model: 'independent-model', hasKey: true })
    expect(JSON.stringify(service.getSettings())).not.toContain('legacy-plain-secret')
    service.dispose()
  })

  it('旧绑定暂停时不静默切换到 CAI，显式 CAI 选择仍可调用', async () => {
    const upstream = fallback()
    upstream.getSettings.mockReturnValue({
      model: 'independent-model',
      hasKey: true,
      baseUrl: 'https://independent.example'
    })
    // 上游暂停时 currentSelection 会清空 model，stream 明确报告不可用。
    upstream.isReady.mockReturnValue(false)
    upstream.currentSelection.mockReturnValue({ provider: 'standalone', model: '' })
    upstream.stream.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        throw new Error('Standalone AI is not ready')
      }
    }))
    upstream.resolveModelInfo.mockResolvedValue(undefined)
    const service = createDshPetModelService({ fallback: upstream })
    expect(service.currentSelection()).toEqual({ provider: 'standalone', model: '' })
    expect(await service.resolveModelInfo()).toBeUndefined()
    await expect(collect(service.stream({ messages: [] }))).rejects.toThrow('not ready')
    expect(mocks.stream).not.toHaveBeenCalled()
    expect(
      await collect(service.stream({ provider: 'cai', model: 'ref-main', messages: [] }))
    ).toBe('最终正文')
    expect(service.getSettings()).toMatchObject({ model: 'independent-model', hasKey: true })
    service.dispose()
  })

  it('CAI 模型未配置旧账户时不通过旧账户手动查询余额', async () => {
    const upstream = fallback()
    upstream.isReady.mockReturnValue(false)
    upstream.balanceAuth.mockReturnValue({ provider: 'legacy-provider', apiKey: 'legacy-secret' })
    const service = createDshPetModelService({ fallback: upstream })

    await expect(service.queryBalance()).resolves.toMatchObject({
      ok: false,
      provider: '',
      reason: 'unsupported'
    })
    expect(upstream.queryBalance).not.toHaveBeenCalled()
    expect(service.balanceAuth()).toEqual({
      provider: 'deepseek-official',
      apiKey: 'secret-device-key'
    })
  })

  it('CAI 未配置时只读回退独立模型，不回写独立设置' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    mocks.choices.mockReturnValue([])
    mocks.resolve.mockReturnValue(null)
    const upstream = fallback()
    upstream.isReady.mockReturnValue(true)
    const settings = {
      hasKey: true,
      model: 'independent-model',
      baseUrl: 'https://independent.example'
    }
    upstream.getSettings.mockReturnValue(settings)
    upstream.balanceAuth.mockReturnValue({ provider: 'deepseek-official', apiKey: 'fallback-key' })
    const service = createDshPetModelService({ fallback: upstream })
    expect(service.currentSelection()).toEqual({
      provider: 'standalone',
      model: 'independent-model'
    })
    expect(await collect(service.stream({ messages: [] }))).toBe('independent')
    expect(service.getSettings()).toEqual(settings)
    expect(service.balanceAuth()).toEqual({ provider: 'deepseek-official', apiKey: 'fallback-key' })
    expect(upstream.saveSettings).not.toHaveBeenCalled()
    service.dispose()
    expect(service.isReady()).toBe(false)
  })

  it('CAI 已配置时旧页保存被拒绝，不改写全局首选顺序' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    const upstream = fallback()
    const service = createDshPetModelService({ fallback: upstream })
    const before = service.currentSelection()

    // 旧页提交新模型也不得写入仓库；写入路径必须整条关闭。
    await expect(
      service.saveSettings({
        protocol: 'anthropic',
        baseUrl: 'https://api.deepseek.com/v1/',
        model: 'remote-second',
        apiKey: 'new-device-key'
      })
    ).rejects.toMatchObject({ code: 'settings-readonly' })
    await expect(service.saveSettings({ model: 'remote-second' })).rejects.toThrow('CAI 设置')

    expect(mocks.updateProvider).not.toHaveBeenCalled()
    expect(mocks.addProvider).not.toHaveBeenCalled()
    // 首选顺序与投影模型必须原样保持，拒绝写入不能留下任何副作用。
    expect(service.currentSelection()).toEqual(before)
    expect(service.getSettings()).toMatchObject({ model: 'remote-main', hasKey: true })
    service.dispose()
  })

  it('CAI 未配置时旧页保存同样被拒绝，不新建供应商' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    mocks.choices.mockReturnValue([])
    mocks.resolve.mockReturnValue(null)
    const service = createDshPetModelService({ fallback: fallback() })
    await expect(
      service.saveSettings({
        baseUrl: 'https://gateway.example/v1',
        model: 'gateway-model',
        apiKey: 'gateway-key'
      })
    ).rejects.toMatchObject({ code: 'settings-readonly' })
    expect(mocks.addProvider).not.toHaveBeenCalled()
    expect(mocks.updateProvider).not.toHaveBeenCalled()
    service.dispose()
  })

  it('旧页视图保留旧模型但不暴露独立明文密钥' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    const upstream = fallback()
    // 即使异常门面返回明文凭据，也不能将其展示给页面。
    upstream.getSettings.mockReturnValue({
      hasKey: true,
      model: 'legacy-model',
      baseUrl: 'https://legacy.example',
      apiKey: 'legacy-plain-secret'
    })
    const service = createDshPetModelService({ fallback: upstream })
    const settings = service.getSettings()
    expect(settings).toMatchObject({ model: 'legacy-model', hasKey: true })
    expect(JSON.stringify(settings)).not.toContain('legacy-plain-secret')
    expect(settings).not.toHaveProperty('apiKey')
    expect(upstream.getSettings).toHaveBeenCalled()
    service.dispose()
  })

  it('转换消息且仅转交正文增量，不重复最终结果' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    mocks.stream.mockImplementation(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @param _adapter 当前步骤使用的参数。
       * @param _model 当前步骤使用的参数。
       * @param option 当前步骤使用的参数。
       * @param _signal 当前步骤使用的参数。
       * @param onEvent 当前步骤使用的参数。
       * @returns 当前步骤的执行结果。
       */
      async (
        _adapter: unknown,
        _model: string,
        option: AiChatOption,
        _signal: AbortSignal,
        onEvent: (event: AiChatEvent) => void
      ) => {
        expect(option.messages).toEqual([
          { role: 'system', content: '角色' },
          { role: 'user', content: [{ type: 'text', text: '你好' }] }
        ])
        onEvent({ type: 'reasoning', delta: '不应发布' })
        onEvent({ type: 'content', delta: '你' })
        onEvent({ type: 'content', delta: '好' })
        return { content: '你好' }
      }
    )
    const service = createDshPetModelService({ fallback: fallback() })
    expect(await collect(service.stream(request))).toBe('你好')
    service.dispose()
  })

  it('没有增量时仅补偿一次最终正文' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    const service = createDshPetModelService({ fallback: fallback() })
    expect(await collect(service.stream(request))).toBe('最终正文')
    service.dispose()
  })

  it('无可用模型时不创建请求' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    mocks.choices.mockReturnValue([])
    mocks.resolve.mockReturnValue(null)
    const service = createDshPetModelService({ fallback: fallback() })
    expect(service.isReady()).toBe(false)
    await expect(collect(service.stream(request))).rejects.toThrow('没有可用的 CAI 模型')
    expect(mocks.stream).not.toHaveBeenCalled()
    service.dispose()
  })

  it('调用方取消或 dispose 均会结束忽略取消的供应商等待' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    let running!: AbortSignal
    mocks.stream.mockImplementation(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @param _a 当前步骤使用的参数。
       * @param _m 当前步骤使用的参数。
       * @param _o 当前步骤使用的参数。
       * @param signal 当前步骤使用的参数。
       * @returns 当前步骤的执行结果。
       */
      (_a: unknown, _m: string, _o: unknown, signal: AbortSignal) => {
        running = signal
        return new Promise(
          /**
           * 提供隔离测试所需的行为或验证结果。
           * @returns 当前步骤的执行结果。
           */ () => {}
        )
      }
    )
    const service = createDshPetModelService({ fallback: fallback() })
    const controller = new AbortController()
    const result = collect(service.stream({ ...request, signal: controller.signal }))
    const rejected = expect(result).rejects.toThrow('已取消')
    await vi.waitFor(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      () => expect(mocks.stream).toHaveBeenCalledOnce()
    )
    controller.abort()
    await rejected
    expect(running.aborted).toBe(true)
    const next = collect(service.stream(request))
    const disposed = expect(next).rejects.toThrow('已取消')
    await vi.waitFor(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      () => expect(mocks.stream).toHaveBeenCalledTimes(2)
    )
    service.dispose()
    await disposed
  })

  it('供应商异常和附件文件错误均不泄漏敏感详情' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    mocks.stream.mockRejectedValue(new Error('https://secret-device-key@private.example'))
    const service = createDshPetModelService({ fallback: fallback() })
    await expect(collect(service.stream(request))).rejects.toThrow('桌宠模型请求失败')
    service.dispose()
    mocks.stat.mockRejectedValue(new Error('C:/secret/private-key'))
    const images = createDshPetModelService({
      fallback: fallback(),
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      imagePath: () => 'C:/trusted/asset'
    })
    const imageRequest = {
      ...request,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png' }
            }
          ]
        }
      ]
    }
    await expect(collect(images.stream(imageRequest))).rejects.toThrow('桌宠图片附件不可用')
    images.dispose()
  })

  it('图片仅由合规附件 ID 解析，拒绝路径穿越且不访问文件' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    const imagePath = vi.fn(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      () => 'C:/trusted/asset'
    )
    const service = createDshPetModelService({ fallback: fallback(), imagePath })
    await expect(
      collect(
        service.stream({
          ...request,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  attachment: { attachmentId: '../private', mediaType: 'image/png' }
                }
              ]
            }
          ]
        })
      )
    ).rejects.toThrow('附件无效')
    expect(imagePath).not.toHaveBeenCalled()
    expect(mocks.stat).not.toHaveBeenCalled()
    mocks.stat.mockResolvedValue({
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      isFile: () => true,
      size: 3
    })
    mocks.read.mockResolvedValue(Buffer.from('png'))
    await collect(
      service.stream({
        ...request,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image',
                attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png' }
              }
            ]
          }
        ]
      })
    )
    expect(imagePath).toHaveBeenCalledWith(`sha256:${'a'.repeat(64)}`)
    const option = mocks.stream.mock.calls[0][2] as AiChatOption
    expect(option.messages[1].content).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,cG5n' } }
    ])
    service.dispose()
  })

  it('有界消息和正文限制中止异常供应商' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    const service = createDshPetModelService({ fallback: fallback() })
    await expect(
      collect(service.stream({ ...request, system: 'a'.repeat(32769) }))
    ).rejects.toThrow('输入过长')
    mocks.stream.mockImplementation(
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @param _a 当前步骤使用的参数。
       * @param _m 当前步骤使用的参数。
       * @param _o 当前步骤使用的参数。
       * @param signal 当前步骤使用的参数。
       * @param onEvent 当前步骤使用的参数。
       * @returns 当前步骤的执行结果。
       */
      async (
        _a: unknown,
        _m: string,
        _o: unknown,
        signal: AbortSignal,
        onEvent: (event: AiChatEvent) => void
      ) => {
        onEvent({ type: 'content', delta: 'a'.repeat(16385) })
        expect(signal.aborted).toBe(true)
        return { content: '迟到正文' }
      }
    )
    await expect(collect(service.stream(request))).rejects.toThrow('输出超过限制')
    service.dispose()
  })

  it('独立模型含图请求明确失败，不静默丢图或调用别的模型' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    const upstream = fallback()
    upstream.isReady.mockReturnValue(true)
    const service = createDshPetModelService({ fallback: upstream })
    await expect(
      collect(
        service.stream({
          ...request,
          provider: 'standalone',
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png' }
                }
              ]
            }
          ]
        })
      )
    ).rejects.toThrow('请选择支持视觉的 CAI 模型')
    expect(upstream.stream).not.toHaveBeenCalled()
    expect(mocks.stream).not.toHaveBeenCalled()
    service.dispose()
  })

  it('CAI 模型未声明图片能力时明确失败，不向文字模型发送图片' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    mocks.resolve.mockReturnValue({
      provider: { apiKey: 'secret-device-key' },
      model: { modelId: 'remote-main', ref: 'ref-main', inputModalities: ['text'] }
    })
    mocks.stat.mockResolvedValue({
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      isFile: () => true,
      size: 3
    })
    mocks.read.mockResolvedValue(Buffer.from('png'))
    const service = createDshPetModelService({
      fallback: fallback(),
      /**
       * 提供隔离测试所需的行为或验证结果。
       * @returns 当前步骤的执行结果。
       */
      imagePath: () => 'C:/trusted/asset'
    })
    await expect(
      collect(
        service.stream({
          ...request,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image',
                  attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, mediaType: 'image/png' }
                }
              ]
            }
          ]
        })
      )
    ).rejects.toThrow('不支持图片')
    expect(mocks.stream).not.toHaveBeenCalled()
    service.dispose()
  })
})
