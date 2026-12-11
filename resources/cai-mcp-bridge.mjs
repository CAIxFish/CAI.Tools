#!/usr/bin/env node
import readline from 'node:readline'

const token = (process.env.CAI_MCP_TOKEN || '').trim()
const endpointUrl = (process.env.CAI_MCP_URL || 'http://127.0.0.1:36579/mcp').trim()

if (!token) {
  process.stderr.write(
    '[cai-mcp-bridge] 缺少环境变量 CAI_MCP_TOKEN，无法连接 CAI.Tools 插件 MCP 服务。\n'
  )
  process.exit(1)
}

/**
 * 将单条 JSON-RPC 2.0 行请求转发到本机 CAI MCP HTTP 服务并写回 stdout。
 * @param {string} line 从 stdin 读取的单行 JSON-RPC 文本。
 * @returns {Promise<void>} 转发并写回完成后的 Promise。
 */
async function forwardJsonRpcLine(line) {
  const trimmed = line.trim()
  if (!trimmed) return

  let requestId = null
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && 'id' in parsed) {
      requestId = parsed.id ?? null
    }
  } catch {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' }
      })}\n`
    )
    return
  }

  try {
    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: trimmed
    })

    if (response.status === 204) {
      return
    }

    const text = await response.text()
    if (!text.trim()) {
      return
    }

    // 确保按单行 NDJSON 格式写出，避免影响 stdio MCP 客户端解析。
    const normalized = text.replace(/\r?\n/g, ' ').trim()
    process.stdout.write(`${normalized}\n`)
  } catch (error) {
    if (requestId !== null && requestId !== undefined) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: requestId,
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : 'CAI MCP bridge transport error'
          }
        })}\n`
      )
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
})

let queue = Promise.resolve()
rl.on('line', (line) => {
  queue = queue.then(() => forwardJsonRpcLine(line))
})

rl.on('close', () => {
  void queue.finally(() => {
    process.exit(0)
  })
})
