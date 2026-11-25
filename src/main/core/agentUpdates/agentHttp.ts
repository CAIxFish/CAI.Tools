export type AgentFetch = (url: string, init?: RequestInit) => Promise<Response>

/**
 * 读取限制大小的版本响应。遇到超限或错误时立即取消响应流。
 * @param response 本轮 HTTP 响应。
 * @param maximum 最大允许读取的字节数。
 * @returns 完整且在限制内的响应数据。
 * @throws HTTP 状态、长度或响应流异常时抛错。
 */
export async function readAgentResponse(response: Response, maximum: number): Promise<Buffer> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('版本源响应为空')
  try {
    if (!response.ok) throw new Error(`版本源 HTTP ${response.status}`)
    if (Number(response.headers.get('content-length')) > maximum) {
      throw new Error('版本源响应超过大小限制')
    }
    const chunks: Uint8Array[] = []
    let length = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, length)
      length += value.length
      if (length > maximum) throw new Error('版本源响应超过大小限制')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}
