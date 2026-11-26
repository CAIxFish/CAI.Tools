import { describe, expect, it, vi } from 'vitest'
import type { AiProvider } from '../../src/shared/aiProviderShared'
import { OpenAiTranscriptionService } from '../../src/main/core/voice/openaiTranscriptionService'

vi.mock('../../src/main/core/aiProviderService', () => ({
  default: { getStore: () => ({ providers: [] }) }
}))

/**
 * 构造只在测试内使用的供应商配置。
 * @param overrides 需要替换的配置。
 * @returns 供应商测试数据。
 */
function provider(overrides: Partial<AiProvider> = {}): AiProvider {
  return {
    id: 'speech',
    name: 'Local mock',
    apiUrl: 'https://speech.invalid/v1/',
    apiKey: 'private-test-key',
    enabled: true,
    apiFormat: 'openai-chat',
    selectedModels: [],
    ...overrides
  }
}

/**
 * 创建带 WAV 文件头的有界录音替身。
 * @param bytes 所需字节数。
 * @returns WAV 录音测试输入。
 */
function wav(bytes = 64): Uint8Array {
  const audio = new Uint8Array(bytes)
  audio.set(Buffer.from('RIFF'))
  audio.set(Buffer.from('WAVE'), 8)
  return audio
}

describe('OpenAiTranscriptionService', () => {
  it('returns no providers when disabled, missing credentials or using another protocol', () => {
    const service = new OpenAiTranscriptionService({
      getProviders: () => [
        provider({ enabled: false }),
        provider({ apiKey: '' }),
        provider({ apiFormat: 'anthropic-messages' })
      ]
    })
    expect(service.listProviders()).toEqual([])
    expect(() => service.resolve({ audio: wav() })).toThrow('没有已启用')
  })

  it('keeps credentials out of public metadata and resolved audio', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ text: '  你好，大肥鱼  ' }))
    const service = new OpenAiTranscriptionService({
      getProviders: () => [provider()],
      fetch: fetcher
    })
    const input = wav()
    const spec = service.resolve({ audio: input, language: 'zh' })
    input[0] = 0
    expect(spec.audio[0]).toBe(82)
    expect(JSON.stringify({ providers: service.listProviders(), spec })).not.toContain(
      'private-test-key'
    )
    expect(await service.transcribe(spec, new AbortController().signal)).toEqual({
      text: '你好，大肥鱼'
    })
    const [url, request] = fetcher.mock.calls[0]
    expect(url).toBe('https://speech.invalid/v1/audio/transcriptions')
    expect(request?.headers).toEqual({ Authorization: 'Bearer private-test-key' })
    expect(request?.redirect).toBe('error')
    const body = request?.body as FormData
    expect(body.get('model')).toBe('whisper-1')
    expect(body.get('language')).toBe('zh')
    expect(body.get('file')).toBeInstanceOf(Blob)
  })

  it('supports explicit provider and model without sending a request during setup', () => {
    const fetcher = vi.fn<typeof fetch>()
    const service = new OpenAiTranscriptionService({
      getProviders: () => [provider(), provider({ id: 'chosen' })],
      providerId: 'chosen',
      model: 'custom-stt',
      fetch: fetcher
    })
    expect(service.listProviders()).toEqual([{ id: 'chosen', name: 'Local mock' }])
    service.resolve({ audio: wav() })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('rejects oversized audio, non-WAV data, invalid language and forged requests', async () => {
    const service = new OpenAiTranscriptionService({ getProviders: () => [provider()] })
    expect(() => service.resolve({ audio: wav(768 * 1024 + 1) })).toThrow('768 KiB')
    expect(() => service.resolve({ audio: new Uint8Array(64) })).toThrow('WAV')
    expect(() => service.resolve({ audio: wav(), language: 'anything with spaces' })).toThrow(
      '语言'
    )
    await expect(
      service.transcribe({ audio: wav() }, new AbortController().signal)
    ).rejects.toThrow('请求无效')
  })

  it('does not start a cancelled request and forwards active cancellation', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(
      (_url, request) =>
        new Promise((_resolve, reject) => {
          request?.signal?.addEventListener('abort', () => reject(new Error('private-test-key')), {
            once: true
          })
        })
    )
    const service = new OpenAiTranscriptionService({
      getProviders: () => [provider()],
      fetch: fetcher
    })
    const spec = service.resolve({ audio: wav() })
    const cancelled = new AbortController()
    cancelled.abort()
    await expect(service.transcribe(spec, cancelled.signal)).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(fetcher).not.toHaveBeenCalled()
    const controller = new AbortController()
    const pending = service.transcribe(spec, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })

  it.each([
    () => Promise.reject(new Error('https://private-test-key@speech.invalid')),
    () => Promise.resolve(new Response('private-test-key', { status: 401 })),
    () => Promise.resolve(Response.json({ text: { secret: 'private-test-key' } })),
    () => Promise.resolve(new Response('x'.repeat(128 * 1024 + 1)))
  ])('redacts supplier errors and rejects invalid or oversized responses', async (response) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(response)
    const service = new OpenAiTranscriptionService({
      getProviders: () => [provider()],
      fetch: fetcher
    })
    await expect(
      service.transcribe(service.resolve({ audio: wav() }), new AbortController().signal)
    ).rejects.toThrow('请确认供应商支持音频转写')
  })
})
