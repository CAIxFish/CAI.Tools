import { EventEmitter } from 'events'
import type { McpCompanionCueEvent } from '../../../shared/mcp/mcpTypes'

/**
 * 进程内只读事件总线，供桌面伙伴等被动消费 MCP 状态与提醒事件。
 * 独立拆分为零依赖模块，避免 floatingBallManager 与 mcpServer 之间产生循环引用。
 */
export const mcpCompanionEvents = new EventEmitter()

/**
 * 广播一条状态驱动的 MCP 桌面伙伴提示事件。
 * @param event 提示事件载荷。
 * @returns 无返回值。
 */
export function emitMcpCompanionCue(event: McpCompanionCueEvent): void {
  mcpCompanionEvents.emit('cue', event)
}
