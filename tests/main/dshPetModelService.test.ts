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
    default: { getModelChoices: mocks.choices, resolveModel: mocks.resolve }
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
        provider: { apiKey: 'secret-device-key' },
        model: { modelId: 'remote-main', ref: 'ref-main', inputModalities: ['text', 'image'] }
      })
      mocks.stream.mockResolvedValue({ content: '最终正文' })
    }
  )

  it('独立配置优先，保留其设置、余额与流服务' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    const upstream = fallback()
    upstream.isReady.mockReturnValue(true)
    const service = createDshPetModelService({ fallback: upstream })
    expect(service.currentSelection()).toEqual({
      provider: 'standalone',
      model: 'independent-model'
    })
    expect(await collect(service.stream({ provider: 'standalone' }))).toBe('independent')
    expect(await service.saveSettings({ model: 'other' })).toEqual({ model: 'other' })
    await service.queryBalance()
    expect(upstream.queryBalance).toHaveBeenCalledOnce()
    expect(mocks.stream).not.toHaveBeenCalled()
    service.dispose()
    service.dispose()
    expect(upstream.dispose).toHaveBeenCalledOnce()
  })

  it('未配置独立模型时选择 CAI 模型，公开视图没有 CAI 凭据' /**
   * 提供隔离测试所需的行为或验证结果。
   * @returns 当前步骤的执行结果。
   */, async () => {
    const service = createDshPetModelService({ fallback: fallback() })
    expect(service.currentSelection()).toEqual({ provider: 'cai', model: 'ref-main' })
    expect(service.isReady()).toBe(true)
    const publicValues = [
      service.getSettings(),
      service.listProviders(),
      await service.listModels('cai'),
      await service.resolveModelInfo('cai', 'ref-main')
    ]
    expect(JSON.stringify(publicValues)).not.toContain('secret-device-key')
    expect(await service.listModels('cai')).toEqual([{ id: 'ref-main', name: '本机模型' }])
    service.dispose()
    expect(service.isReady()).toBe(false)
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
        return new Promise /**
         * 提供隔离测试所需的行为或验证结果。
         * @returns 当前步骤的执行结果。
         */(() => {})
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
