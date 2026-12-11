import { app, powerMonitor } from 'electron'
import pluginToolsAPI from '../api/plugin/tools'
import databaseAPI from '../api/shared/database'
import { McpApprovalCoordinator } from './mcp/mcpApprovalCoordinator'
import { McpApprovalWindow } from './mcp/mcpApprovalWindow'
import { McpHttpServer, type McpServerDependencies } from './mcp/mcpHttpServer'
import type { McpKeyValueStore } from './mcp/mcpStorageAdapter'

/**
 * 基于主进程 LMDB databaseAPI 的默认键值存储适配器。
 */
const defaultDatabaseStore: McpKeyValueStore = {
  /**
   * 从 ZTOOLS 设备库读取文档。
   * @param key 不含 `ZTOOLS/` 前缀的文档键。
   * @returns 存储的数据或 null。
   */
  get<T = unknown>(key: string): T | null {
    return (databaseAPI.dbGet(key) as T | null) ?? null
  },

  /**
   * 写入文档到 ZTOOLS 设备库。
   * @param key 不含 `ZTOOLS/` 前缀的文档键。
   * @param value 待持久化数据。
   * @returns 无返回值。
   */
  put<T = unknown>(key: string, value: T): void {
    databaseAPI.dbPut(key, value)
  }
}

export { McpHttpServer as McpServer, type McpServerDependencies }

const server = new McpHttpServer({
  store: defaultDatabaseStore,
  pluginTools: pluginToolsAPI,
  getAppVersion: () => app.getVersion(),
  powerMonitor
})

let approvalWindow: McpApprovalWindow | null = null
const approvalCoordinator = new McpApprovalCoordinator({
  presenter: {
    /**
     * 延迟创建非抢焦审批窗口并显示当前队列快照。
     * @param snapshot 当前审批队首与等待数。
     * @returns 无返回值。
     */
    show: (snapshot) => {
      if (!approvalWindow) {
        approvalWindow = new McpApprovalWindow((resolution) => {
          approvalCoordinator.resolve(resolution)
        })
      }
      approvalWindow.show(snapshot)
    },
    /**
     * 队列清空后隐藏审批浮窗。
     * @returns 无返回值。
     */
    hide: () => {
      approvalWindow?.hide()
    },
    /**
     * 销毁审批浮窗资源。
     * @returns 无返回值。
     */
    destroy: () => {
      approvalWindow?.destroy()
      approvalWindow = null
    }
  }
})

server.setApprovalHandler(
  (params) => approvalCoordinator.requestApproval(params),
  () => approvalCoordinator.cancelAll('denied')
)

app.once('will-quit', () => {
  approvalCoordinator.destroy()
})

export default server
