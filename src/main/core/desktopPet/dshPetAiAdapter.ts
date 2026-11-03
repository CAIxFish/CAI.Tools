import { randomUUID } from 'node:crypto'
import TurndownService from 'turndown'
import aiProviderService from '../aiProviderService'
import { createAdapter } from '../../api/plugin/aiProtocol/adapters'
import { streamSingleAiProtocolChat, type AiChatMessage } from '../aiChatTransport'
import { normalizeAiModelCapabilities } from '../../../shared/aiProviderShared'
import type { PetNaturalEvent } from '../../../shared/desktopPetTypes'
import type { PetUtterance } from '../../../shared/desktopPetCompanionTypes'

export type DshPetAiTransport = (
  messages: AiChatMessage[],
  signal: AbortSignal
) => Promise<string | null>

export interface DshPetAiDependencies {
  transport?: DshPetAiTransport
  now?: () => number
  timeoutMs?: number
  cooldownMs?: number
}

const EVENTS: Record<
  PetNaturalEvent,
  { text: string; action: PetUtterance['action']; emotion: PetUtterance['emotion'] }
> = {
  stroke: { text: '用户刚刚轻轻摸了摸你的头。', action: 'waving', emotion: 'happy' },
  settle: { text: '用户刚刚把你放稳在桌面上。', action: 'idle', emotion: 'warm' },
  wake: { text: '你刚刚从休息状态醒来。', action: 'waving', emotion: 'warm' }
}

// 复用现有依赖的离线 HTML 解析器；只提取文字，不生成 Markdown 或加载远端资源。
const plainText = new TurndownService()
/**
 * 保留文字原有符号，禁止转换器额外插入 Markdown 转义。
 * @param text HTML 文本节点内容。
 * @returns 未转义的纯文本。
 */
plainText.escape = (text: string): string => text
plainText.addRule('pet-plain-text', {
  /**
   * 用纯文本规则覆盖所有标签的默认 Markdown 转换。
   * @returns 始终应用本规则。
   */
  filter: () => true,
  /**
   * 丢弃非正文元素，并在段落和换行处保留词句边界。
   * @param content 已提取的子节点文本。
   * @param node 当前 HTML 元素。
   * @returns 可读正文，不包含 HTML 属性、脚本或样式。
   */
  replacement: (content, node) => {
    if (/^(SCRIPT|STYLE|TEMPLATE|HEAD|IFRAME|OBJECT|SVG|MATH)$/.test(node.nodeName)) return ''
    if (
      /^(BR|HR|P|DIV|LI|UL|OL|H[1-6]|BLOCKQUOTE|PRE|TABLE|TR|TD|TH|SECTION|ARTICLE)$/.test(
        node.nodeName
      )
    )
      return ` ${content} `
    return content
  }
})

/**
 * 使用现有首个启用模型生成短反馈，凭据与推理始终留在主进程。
 * @param messages 仅包含角色约束和本次自然事件的消息。
 * @param signal 当前请求的独立取消信号。
 * @returns 模型正文，无可用模型时返回 null。
 * @throws 配置读取、协议初始化或供应商请求失败时抛错，由调用方回退。
 */
async function providerTransport(
  messages: AiChatMessage[],
  signal: AbortSignal
): Promise<string | null> {
  const resolved = aiProviderService.resolveModel(undefined)
  if (!resolved || !resolved.provider.apiKey.trim()) return null
  const capabilities = normalizeAiModelCapabilities(resolved.model)
  // 普通短句压低预算；启用推理时保留 Anthropic 协议要求的最低总预算。
  const reasoningEnabled = capabilities.reasoning && capabilities.reasoning.defaultEffort !== 'off'
  let content = ''
  const result = await streamSingleAiProtocolChat(
    createAdapter(resolved.provider),
    resolved.model.modelId,
    {
      messages,
      maxTokens: reasoningEnabled ? 2048 : 512,
      timeout: 8_000,
      modelReasoning: capabilities.reasoning,
      modelTemperature: capabilities.temperature
    },
    signal,
    /**
     * 仅积累有限正文，忽略推理、工具及用量事件。
     * @param event 协议事件。
     * @returns 无返回值。
     */
    (event) => {
      if (event.type === 'content' && !signal.aborted)
        content = (content + event.delta).slice(0, 8192)
    }
  )
  return result.content || content
}

/**
 * 提取 HTML 可读正文、移除思考区段与控制字符，再限制为单行短句。
 * @param value 供应商正文。
 * @returns 最多六十个 Unicode 字符的台词。
 */
function normalizeText(value: string): string {
  let text = value.slice(0, 8192)
  // 第二轮兼容实体编码的标签；始终有界，解析结果不会作为 HTML 交给渲染进程。
  for (let pass = 0; pass < 2; pass++) {
    text = plainText.turndown(
      text.replace(/<(think|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    )
    if (!/<\/?[a-z][^>]*>/i.test(text)) break
  }
  text = text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return Array.from(text).slice(0, 60).join('')
}

/** 为自然动作提供有界、可取消的 AI 短反馈；宿主负责可见性和启用门控。 */
export class DshPetAiAdapter {
  private readonly transport: DshPetAiTransport
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly cooldownMs: number
  private controller: AbortController | null = null
  private lastRequest = Number.NEGATIVE_INFINITY
  private disposed = false

  /**
   * 注入测试传输与时钟；生产默认复用宿主模型服务。
   * @param dependencies 可选传输、时钟和请求时限。
   * @returns 新的短反馈适配器。
   */
  constructor(dependencies: DshPetAiDependencies = {}) {
    this.transport = dependencies.transport ?? providerTransport
    this.now = dependencies.now ?? Date.now
    this.timeoutMs = dependencies.timeoutMs ?? 8_000
    this.cooldownMs = dependencies.cooldownMs ?? 15_000
  }

  /**
   * 仅为当前自然事件请求短句，失败或冷却期间保留宿主本地反馈。
   * @param kind 宿主确认的自然动作。
   * @returns 有效 AI 台词；取消、超时、无模型及失败时返回 null。
   */
  public async react(kind: PetNaturalEvent): Promise<PetUtterance | null> {
    if (this.disposed || !Object.hasOwn(EVENTS, kind)) return null
    // 新事件使旧反馈失效，即使冷却阻止了下一次网络请求。
    this.cancel()
    const now = this.now()
    if (now - this.lastRequest < this.cooldownMs) return null
    this.lastRequest = now
    const controller = new AbortController()
    this.controller = controller
    const event = EVENTS[kind]
    const messages: AiChatMessage[] = [
      {
        role: 'system',
        content:
          '你是温暖、轻松的桌面伙伴。只针对本次事件用中文回应一句不超过60字的短句。只输出正文，不输出思考过程、标签或工具调用。不声称看到屏幕、文件、剪贴板或其他用户活动，不假装执行操作。'
      },
      { role: 'user', content: event.text }
    ]
    let abortListener: (() => void) | undefined
    const timeout = setTimeout(
      /**
       * 强制结束等待，同时通知底层网络取消。
       * @returns 无返回值。
       */
      () => controller.abort(),
      this.timeoutMs
    )
    try {
      const aborted = new Promise<null>(
        /**
         * 将取消转换为可竞争的完成，不依赖供应商配合。
         * @param resolve 取消后的完成回调。
         * @returns 无返回值。
         */
        (resolve) => {
          /**
           * 结束已取消请求的等待。
           * @returns 无返回值。
           */
          abortListener = () => resolve(null)
          controller.signal.addEventListener('abort', abortListener, { once: true })
        }
      )
      const result = await Promise.race([this.transport(messages, controller.signal), aborted])
      // 迟到结果不应跨取消、重建或退出生命周期重新发布。
      if (this.controller !== controller || controller.signal.aborted || result === null)
        return null
      const text = normalizeText(result)
      if (!text) return null
      return { id: randomUUID(), text, source: 'ai', action: event.action, emotion: event.emotion }
    } catch {
      // 不将供应商错误或敏感连接信息发送给 renderer。
      return null
    } finally {
      clearTimeout(timeout)
      if (abortListener) controller.signal.removeEventListener('abort', abortListener)
      if (this.controller === controller) this.controller = null
    }
  }

  /**
   * 立即取消当前请求并使迟到结果失效，后续事件仍可使用此实例。
   * @returns 无返回值。
   */
  public cancel(): void {
    const active = this.controller
    this.controller = null
    active?.abort()
  }

  /**
   * 退出时永久停用实例并释放当前请求。
   * @returns 无返回值。
   */
  public cleanup(): void {
    this.disposed = true
    this.cancel()
  }
}
