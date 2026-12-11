import { describe, expect, it } from 'vitest'
import {
  createDefaultDataGuardConfig,
  redactSecretsInText,
  sanitizeToolOutput,
  truncateUtf8
} from '../../../src/main/core/mcp/mcpDataGuard'
import {
  getStorageScopeForKey,
  isAccountSyncDoc
} from '../../../src/main/core/storage/storageRouting'
import { HOST_STORAGE_KEYS, toHostDocId } from '../../../src/shared/storageKeys'

describe('MCP Data Guard 与存储路由隔离', () => {
  it('识别并脱敏多种主流密钥、JWT、PEM 私钥与凭据赋值', () => {
    const sample = [
      'openai=sk-proj-1234567890abcdef1234',
      'anthropic=sk-ant-api03-abcdef1234567890',
      'github=ghp_1234567890abcdefghij123456',
      'aws=AKIAIOSFODNN7EXAMPLE',
      'mcp=cai_mcp_0123456789abcdef0123456789abcdef',
      'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'Authorization: Bearer my-super-secret-bearer-token',
      'password=MySecretPassword123',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----'
    ].join('\n')

    const result = redactSecretsInText(sample)
    expect(result.redacted).toBe(true)
    expect(result.text).not.toContain('sk-proj-1234567890abcdef1234')
    expect(result.text).not.toContain('sk-ant-api03-abcdef1234567890')
    expect(result.text).not.toContain('ghp_1234567890abcdefghij123456')
    expect(result.text).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(result.text).not.toContain('cai_mcp_0123456789abcdef0123456789abcdef')
    expect(result.text).not.toContain('my-super-secret-bearer-token')
    expect(result.text).not.toContain('MySecretPassword123')
    expect(result.text).not.toContain('MIIEpAIBAAKCAQEAtest')
    expect(result.text).toContain('[REDACTED_SECRET]')
  })

  it('按 UTF-8 字节截断超长文本且跳过图片 base64 节点', () => {
    const chinese = '中文'.repeat(20)
    const truncated = truncateUtf8(chinese, 15)
    expect(truncated.truncated).toBe(true)
    expect(truncated.text).toContain('...[TRUNCATED]')

    const config = { ...createDefaultDataGuardConfig(), maxTextResponseBytes: 1024 }
    const sanitized = sanitizeToolOutput(
      {
        content: [
          { type: 'text', text: 'token=sk-1234567890abcdef123456' },
          { type: 'image', mimeType: 'image/png', data: 'sk-1234567890abcdef123456' }
        ]
      },
      config
    )

    const content = (sanitized.value as { content: Array<Record<string, string>> }).content
    expect(sanitized.redacted).toBe(true)
    expect(content[0].text).toContain('[REDACTED_SECRET]')
    expect(content[1].data).toBe('sk-1234567890abcdef123456')
  })

  it('保证全部 MCP 配置、客户端密钥哈希与审计日志路由至 device 库且不入 Git Mirror', () => {
    const mcpDocIds = [
      toHostDocId(HOST_STORAGE_KEYS.mcpServerSettings),
      toHostDocId(HOST_STORAGE_KEYS.mcpClients),
      toHostDocId(HOST_STORAGE_KEYS.mcpDataGuard),
      toHostDocId(HOST_STORAGE_KEYS.mcpAuditLog),
      toHostDocId(HOST_STORAGE_KEYS.mcpDisabledPlugins)
    ]

    for (const docId of mcpDocIds) {
      expect(getStorageScopeForKey(docId)).toBe('device')
      expect(isAccountSyncDoc(docId)).toBe(false)
    }
  })
})
