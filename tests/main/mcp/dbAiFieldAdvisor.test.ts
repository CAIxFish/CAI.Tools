import { describe, expect, it, vi } from 'vitest'
import {
  DbAiFieldAdvisor,
  DbAiFieldAdvisorError
} from '../../../src/main/core/mcp/db/dbAiFieldAdvisor'
import {
  AI_PROVIDER_STORE_VERSION,
  type AiApiFormat,
  type AiProvider
} from '../../../src/shared/aiProviderShared'
import type { DbSourceConfig } from '../../../src/shared/mcp/mcpDbTypes'

vi.mock('../../../src/main/core/aiProviderService', () => ({ default: {} }))

const SOURCE: DbSourceConfig = {
  datasourceId: 'internal-source-id',
  displayName: 'private database label',
  engine: 'mssql',
  host: 'private-database.example',
  port: 1433,
  database: 'private-database-name',
  username: 'private-db-user',
  caCertPem: 'private CA frame',
  tlsEnabled: true,
  enabled: true,
  ruleVersion: 1,
  authorizedClientIds: ['private-agent-id'],
  tables: [
    {
      schemaName: 'dbo',
      tableName: 'customers',
      objectType: 'table',
      enabled: true,
      fingerprint: 'internal-fingerprint',
      lastVerifiedAt: 0,
      fields: [
        {
          columnName: 'email',
          dataType: 'varchar(100)',
          typeFamily: 'string',
          action: 'mask_full',
          reviewStatus: 'confirmed',
          mandatoryCredential: false,
          comment: 'private column comment'
        },
        {
          columnName: 'api_key',
          dataType: 'varchar(100)',
          typeFamily: 'string',
          action: 'deny',
          reviewStatus: 'pending',
          mandatoryCredential: false
        },
        {
          columnName: 'status',
          dataType: "enum('private-enum-literal')",
          typeFamily: 'string',
          action: 'allow',
          reviewStatus: 'pending',
          mandatoryCredential: false
        }
      ]
    }
  ],
  credentialStatus: 'ok',
  createdAt: 0,
  updatedAt: 0
}

const MODEL_REF = 'model-choice-1'
const PROVIDER_KEY = 'fixture-secret-key'

/**
 * 构造使用真实协议适配器、离线 fetch 的字段识别测试夹具。
 * @param format 正在验证的协议。
 * @param output 已序列化的建议响应。
 * @returns 提供商、识别服务及请求记录。
 */
function fixture(format: AiApiFormat = 'openai-chat', output = '{"suggestions":[]}') {
  const provider: AiProvider = {
    id: 'provider-1',
    name: '已选供应商',
    apiKey: PROVIDER_KEY,
    apiUrl: 'https://model.example.test/v1',
    apiFormat: format,
    enabled: true,
    selectedModels: [{ ref: MODEL_REF, modelId: 'configured-model' }]
  }
  const resolveModel = vi.fn((ref?: string) =>
    ref === MODEL_REF ? { provider, model: provider.selectedModels[0] } : null
  )
  const store = vi.fn(() => ({ version: AI_PROVIDER_STORE_VERSION, providers: [provider] }))
  const fetchRequest = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json(
        format === 'openai-chat'
          ? { choices: [{ message: { content: output } }] }
          : format === 'openai-responses'
            ? { output: [{ type: 'message', content: [{ type: 'output_text', text: output }] }] }
            : { content: [{ type: 'text', text: output }] }
      )
    )
  const advisor = new DbAiFieldAdvisor({ getStore: store, resolveModel }, fetchRequest)
  return { advisor, provider, fetchRequest, resolveModel }
}

describe('数据库 AI 字段识别', () => {
  it.each([
    ['openai-chat', 'chat/completions'],
    ['openai-responses', 'responses'],
    ['anthropic-messages', 'messages']
  ] as const)('通过 %s 只发送已预览的字段元数据', async (format, path) => {
    const { advisor, fetchRequest } = fixture(format)
    const [model] = advisor.listModels()
    expect(model).toEqual({
      modelRef: MODEL_REF,
      providerName: '已选供应商',
      modelName: 'configured-model',
      targetDomain: 'model.example.test'
    })
    const preview = advisor.preview(SOURCE, model.modelRef, [
      { schemaName: 'dbo', tableName: 'customers', columnName: 'email' },
      { schemaName: 'dbo', tableName: 'customers', columnName: 'status' }
    ])
    expect(preview.tables).toEqual([
      {
        tableName: 'dbo.customers',
        fields: [
          { columnName: 'email', dataType: 'varchar(100)' },
          { columnName: 'status', dataType: 'enum' }
        ]
      }
    ])
    expect(fetchRequest).not.toHaveBeenCalled()
    await expect(advisor.suggest(SOURCE, preview.previewId)).resolves.toEqual([])

    expect(fetchRequest).toHaveBeenCalledTimes(1)
    const [request, init] = fetchRequest.mock.calls[0]
    const body = JSON.parse(String(init?.body))
    expect(String(request)).toBe(`https://model.example.test/v1/${path}`)
    expect(init?.redirect).toBe('error')
    expect(body).not.toHaveProperty('tools')
    expect(body.model).toBe('configured-model')
    if (format === 'openai-responses') expect(body.store).toBe(false)
    const messages = body.messages ?? body.input
    const userContent = messages.find((item: { role: string }) => item.role === 'user').content
    expect(JSON.parse(userContent)).toEqual({ tables: preview.tables })
    expect(String(init?.body)).not.toMatch(/private|api_key|internal-source-id|fixture-secret-key/)
  })

  it('过滤虚构、非法、重复及放开强禁凭据的建议，并用固定样例计算掩码', async () => {
    const { advisor } = fixture(
      'openai-chat',
      JSON.stringify({
        suggestions: [
          { tableName: 'dbo.missing', columnName: 'email', action: 'deny', reason: '不存在的表' },
          {
            tableName: 'dbo.customers',
            columnName: 'missing',
            action: 'deny',
            reason: '不存在的字段'
          },
          {
            tableName: 'dbo.customers',
            columnName: 'api_key',
            action: 'allow',
            reason: '越界建议'
          },
          {
            tableName: 'dbo.customers',
            columnName: 'email',
            action: 'mask_partial',
            partialMaskType: 'email',
            reason: `联系方式 ${PROVIDER_KEY}`
          },
          { tableName: 'dbo.customers', columnName: 'email', action: 'allow', reason: '重复' },
          {
            tableName: 'dbo.customers',
            columnName: 'status',
            action: 'mask_partial',
            partialMaskType: 'invalid',
            reason: '非法分类'
          },
          {
            tableName: 'dbo.customers',
            columnName: 'status',
            action: 'allow',
            reason: '包含非法属性',
            value: 'example'
          }
        ]
      })
    )
    const preview = advisor.preview(SOURCE, MODEL_REF)
    await expect(advisor.suggest(SOURCE, preview.previewId)).resolves.toEqual([
      {
        schemaName: 'dbo',
        tableName: 'customers',
        columnName: 'email',
        action: 'mask_partial',
        partialMaskType: 'email',
        reason: '联系方式 [REDACTED]',
        example: 'ex***@example.invalid'
      }
    ])
    expect(SOURCE.tables[0].fields[0].action).toBe('mask_full')
  })

  it('拒绝缺少显式模型、未知字段、目标变化和重复确认', async () => {
    const { advisor, provider, fetchRequest, resolveModel } = fixture()
    expect(() => advisor.preview(SOURCE, '')).toThrow('请选择')
    expect(resolveModel).not.toHaveBeenCalled()
    expect(() =>
      advisor.preview(SOURCE, MODEL_REF, [{ tableName: 'customers', columnName: 'email' }])
    ).toThrow('字段已变化')
    const original = advisor.preview(SOURCE, MODEL_REF)
    provider.apiUrl = 'https://model.example.test/other-path'
    await expect(advisor.suggest(SOURCE, original.previewId)).rejects.toThrow('重新预览')
    expect(fetchRequest).not.toHaveBeenCalled()

    const ready = advisor.preview(SOURCE, MODEL_REF)
    await expect(advisor.suggest(SOURCE, ready.previewId)).resolves.toEqual([])
    await expect(advisor.suggest(SOURCE, ready.previewId)).rejects.toThrow('预览已失效')
    expect(fetchRequest).toHaveBeenCalledTimes(1)
  })

  it('拒绝已变更的字段结构以及错误或无法解析的模型响应', async () => {
    const { advisor, fetchRequest } = fixture('openai-chat', 'literal upstream failure')
    const preview = advisor.preview(SOURCE, MODEL_REF)
    const changed = structuredClone(SOURCE)
    changed.tables[0].fields[0].dataType = 'varchar(255)'
    await expect(advisor.suggest(changed, preview.previewId)).rejects.toThrow('重新预览')
    expect(fetchRequest).not.toHaveBeenCalled()

    const invalid = advisor.preview(SOURCE, MODEL_REF)
    await expect(advisor.suggest(SOURCE, invalid.previewId)).rejects.toThrow('格式无效')
    fetchRequest.mockRejectedValueOnce(new Error(PROVIDER_KEY))
    const unavailable = advisor.preview(SOURCE, MODEL_REF)
    await expect(advisor.suggest(SOURCE, unavailable.previewId)).rejects.toThrow('请求失败')
  })

  it('模型请求完成时丢弃来自已变更配置的建议', async () => {
    const { advisor, fetchRequest, provider } = fixture()
    fetchRequest.mockImplementationOnce(async () => {
      provider.apiUrl = 'https://new-model.example.test/v1'
      return Response.json({ choices: [{ message: { content: '{"suggestions":[]}' } }] })
    })
    const preview = advisor.preview(SOURCE, MODEL_REF)
    await expect(advisor.suggest(SOURCE, preview.previewId)).rejects.toThrow('模型配置已变化')
  })

  it('已取消的设置调用返回受控提示且不发起请求', async () => {
    const { advisor, fetchRequest } = fixture()
    const preview = advisor.preview(SOURCE, MODEL_REF)
    await expect(
      advisor.suggest(SOURCE, preview.previewId, AbortSignal.abort())
    ).rejects.toBeInstanceOf(DbAiFieldAdvisorError)
    expect(fetchRequest).not.toHaveBeenCalled()
  })
})
