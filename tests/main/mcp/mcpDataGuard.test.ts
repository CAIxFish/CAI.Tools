import { describe, expect, it } from 'vitest'
import {
  createDefaultDataGuardConfig,
  isPrivacyApp,
  redactSecretsInText,
  sanitizeToolOutput,
  shouldMarkClipboardItemPrivate,
  truncateUtf8,
  validateBrowserUrl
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

  it('识别隐私应用黑名单并拦截 SSRF 内网/非白名单 URL', () => {
    const config = createDefaultDataGuardConfig()
    expect(isPrivacyApp('1Password', undefined, config)).toBe(true)
    expect(isPrivacyApp('Code.exe', 'com.microsoft.VSCode', config)).toBe(false)
    expect(shouldMarkClipboardItemPrivate('Bitwarden.exe', undefined, null)).toBe(true)
    expect(
      shouldMarkClipboardItemPrivate('MyVault', undefined, { privacyAppBlacklist: ['MyVault'] })
    ).toBe(true)
    expect(shouldMarkClipboardItemPrivate('Code.exe', undefined, null)).toBe(false)

    const allowlist = ['docs.example.com', '*.github.com']
    expect(
      validateBrowserUrl('file:///C:/Windows/System32/drivers/etc/hosts', allowlist).allowed
    ).toBe(false)
    expect(validateBrowserUrl('http://127.0.0.1:36579/mcp', allowlist).allowed).toBe(false)
    expect(validateBrowserUrl('http://localhost:36578', allowlist).allowed).toBe(false)
    expect(validateBrowserUrl('http://10.0.0.5/admin', allowlist).allowed).toBe(false)
    expect(validateBrowserUrl('http://172.16.0.1/admin', allowlist).allowed).toBe(false)
    expect(validateBrowserUrl('http://192.168.1.1/admin', allowlist).allowed).toBe(false)
    expect(validateBrowserUrl('http://169.254.169.254/latest/meta-data', allowlist).allowed).toBe(
      false
    )
    expect(validateBrowserUrl('http://[::1]:36579/mcp', allowlist).allowed).toBe(false)
    expect(validateBrowserUrl('http://[::ffff:127.0.0.1]:36579/mcp', allowlist).allowed).toBe(false)
    expect(validateBrowserUrl('https://evil.com/phishing', allowlist).allowed).toBe(false)

    expect(validateBrowserUrl('https://docs.example.com/guide', allowlist).allowed).toBe(true)
    expect(validateBrowserUrl('https://api.github.com/repos', allowlist).allowed).toBe(true)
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
