import AdmZip from 'adm-zip'
import { describe, expect, it, vi } from 'vitest'
import {
  compareAgentVersions,
  type AgentInstallation
} from '../../src/main/core/agentUpdates/agentCatalog'
import { queryAgentRelease } from '../../src/main/core/agentUpdates/agentReleaseSources'
import { readChatGptMsixIdentity } from '../../src/main/core/agentUpdates/chatgptMsix'
import type { AgentFetch } from '../../src/main/core/agentUpdates/agentHttp'

const packageUrl = 'https://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix'
const publisher = 'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B'
const signal = new AbortController().signal

/**
 * 生成包含同类型 ZIP64 目录标记的 MSIX 清单夹具。
 * @returns 用于范围读取测试的包字节。
 */
function zip64Fixture(): Buffer {
  const zip = new AdmZip()
  zip.addFile(
    'AppxManifest.xml',
    Buffer.from(
      `<Package><Identity Name="OpenAI.Codex" ProcessorArchitecture="x64" Version="26.1120.5083.0" Publisher="${publisher}"/></Package>`
    )
  )
  const bytes = zip.toBuffer()
  const end = Buffer.from(bytes.subarray(-22))
  const zip64 = Buffer.alloc(56)
  zip64.writeUInt32LE(0x06064b50)
  zip64.writeBigUInt64LE(44n, 4)
  zip64.writeBigUInt64LE(1n, 24)
  zip64.writeBigUInt64LE(1n, 32)
  zip64.writeBigUInt64LE(BigInt(end.readUInt32LE(12)), 40)
  zip64.writeBigUInt64LE(BigInt(end.readUInt32LE(16)), 48)
  const locator = Buffer.alloc(20)
  locator.writeUInt32LE(0x07064b50)
  locator.writeBigUInt64LE(BigInt(bytes.length - 22), 8)
  locator.writeUInt32LE(1, 16)
  end.writeUInt32LE(0xffffffff, 12)
  end.writeUInt32LE(0xffffffff, 16)
  return Buffer.concat([bytes.subarray(0, -22), zip64, locator, end])
}

/**
 * 服务固定包的 HTTP HEAD 和 Range 响应。
 * @param bytes 待提供的安装包夹具。
 * @param rangeStatus 用于模拟 CDN 忽略 Range 的 HTTP 状态值。
 * @returns 记录了调用参数的请求方法。
 */
function servePackage(bytes: Buffer, rangeStatus = 206) {
  return vi.fn<AgentFetch>(
    /**
     * 只接受官方包地址和范围请求。
     * @param url 当前请求目标。
     * @param options HTTP 方法和请求头。
     * @returns 内存中的响应。
     */
    async (url, options) => {
      expect(url).toBe(packageUrl)
      const etag = '"sample"'
      if (options?.method === 'HEAD') {
        return new Response(null, { headers: { 'content-length': String(bytes.length), etag } })
      }
      const headers = new Headers(options?.headers)
      expect(headers.get('if-match')).toBe(etag)
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.get('range') ?? '') ?? []
      return new Response(Uint8Array.from(bytes.subarray(Number(start), Number(end) + 1)), {
        status: rangeStatus,
        headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}`, etag }
      })
    }
  )
}

describe('AI 应用版本检查', () => {
  it('比较 Windows 四段版本及 DSH 预览后缀', () => {
    expect(compareAgentVersions('26.1120.5083.1', '26.1120.5083.0')).toBeGreaterThan(0)
    expect(compareAgentVersions('0.2.3-alpha.2', '0.2.1-rc.5')).toBeGreaterThan(0)
    expect(compareAgentVersions('0.2.3-rc.10', '0.2.3-rc.9')).toBeGreaterThan(0)
    expect(compareAgentVersions('0.2.3-rc.10', '0.2.3')).toBeLessThan(0)
  })

  it('从有限字节范围读取官方 ChatGPT ZIP64 包版本，并验证已装包的发布者', async () => {
    const bytes = zip64Fixture()
    const fetcher = servePackage(bytes)
    const installation: AgentInstallation = {
      id: 'chatgpt',
      version: '26.1120.5082.0',
      architecture: 'x64',
      scope: 'package',
      channel: 'OpenAI 官方 Windows 版',
      publisher
    }
    await expect(queryAgentRelease(installation, fetcher, signal)).resolves.toBe('26.1120.5083.0')
    expect(fetcher).toHaveBeenCalledTimes(4)
    await expect(
      queryAgentRelease({ ...installation, publisher: 'CN=another' }, fetcher, signal)
    ).rejects.toThrow('包身份不一致')
  })

  it('拒绝忽略 Range 并返回整个安装包的响应', async () => {
    const fetcher = servePackage(zip64Fixture(), 200)
    await expect(readChatGptMsixIdentity(packageUrl, fetcher, signal)).rejects.toThrow('字节范围')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('Qoder 使用安装范围对应的 Windows 更新源并拒绝混用系统版', async () => {
    const installation: AgentInstallation = {
      id: 'qoder',
      version: '0.5.17',
      architecture: 'x64',
      scope: 'user',
      channel: '国际版 · 用户安装',
      feed: 'qoder-app'
    }
    const fetcher = vi
      .fn<AgentFetch>()
      .mockImplementation(
        async () =>
          new Response(
            'version: 0.5.17\npath: Qoder-win-x64-user.exe\nfiles:\n  - url: https://download.qoder.com.cn/qoder-app/releases/0.5.17/Qoder-win-x64-user.exe'
          )
      )
    await expect(queryAgentRelease(installation, fetcher, signal)).resolves.toBe('0.5.17')
    expect(fetcher.mock.calls[0][0]).toMatch(/\/latest\.yml$/)
    await expect(
      queryAgentRelease({ ...installation, scope: 'system' }, fetcher, signal)
    ).rejects.toThrow('安装包与当前产品不匹配')
    expect(fetcher.mock.calls[1][0]).toMatch(/\/latest-system\.yml$/)
  })

  it('DeepSeek Harness 兼容带渠道子目录和平铺路径的官方安装包地址', async () => {
    const nightlyInstall: AgentInstallation = {
      id: 'dsh',
      version: '0.2.1-rc.5',
      architecture: 'x64',
      scope: 'user',
      channel: 'Nightly',
      feed: 'nightly'
    }
    const nightlyYaml = [
      'version: 0.3.0-rc.2',
      'files:',
      '  - url: https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.2-win-x64.exe',
      'path: https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.2-win-x64.exe'
    ].join('\n')
    const fetcher = vi.fn<AgentFetch>(async (url, options) => {
      if (options?.method === 'HEAD') return new Response(null, { status: 200 })
      if (url.endsWith('/nightly.yml')) return new Response(nightlyYaml)
      return new Response(
        'version: 0.3.0-rc.2\npath: https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.3.0-rc.2-win-x64.exe'
      )
    })

    await expect(queryAgentRelease(nightlyInstall, fetcher, signal)).resolves.toBe('0.3.0-rc.2')
    expect(fetcher.mock.calls[0][0]).toBe(
      'https://download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml'
    )
    expect(fetcher.mock.calls[1]).toEqual([
      'https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.2-win-x64.exe',
      expect.objectContaining({ method: 'HEAD' })
    ])

    const stableInstall: AgentInstallation = {
      ...nightlyInstall,
      channel: '桌面端',
      feed: 'stable'
    }
    await expect(queryAgentRelease(stableInstall, fetcher, signal)).resolves.toBe('0.3.0-rc.2')
    expect(fetcher.mock.calls[2][0]).toBe(
      'https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml'
    )
  })

  it('拒绝 DeepSeek Harness 版本、架构、域名或路径层级异常的更新源', async () => {
    const base: AgentInstallation = {
      id: 'dsh',
      version: '0.2.1-rc.5',
      architecture: 'x64',
      scope: 'user',
      channel: 'Nightly',
      feed: 'nightly'
    }
    const invalidFeeds = [
      'version: 0.3.0-rc.2\npath: https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.2.9-win-x64.exe',
      'version: 0.3.0-rc.2\npath: https://download.deepseek.com/dsh-desk/bin/win-arm64/stable/deepseek-harness-0.3.0-rc.2-win-x64.exe',
      'version: 0.3.0-rc.2\npath: https://evil.example.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.2-win-x64.exe',
      'version: 0.3.0-rc.2\npath: https://download.deepseek.com/dsh-desk/bin/win-x64/a/b/deepseek-harness-0.3.0-rc.2-win-x64.exe'
    ]

    for (const yaml of invalidFeeds) {
      const fetcher = vi.fn<AgentFetch>(async () => new Response(yaml))
      await expect(queryAgentRelease(base, fetcher, signal)).rejects.toThrow()
    }
  })
})
