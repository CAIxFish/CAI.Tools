import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { ZodError } from 'zod'
import { DbAiFieldAdvisorError } from '../../core/mcp/db/dbAiFieldAdvisor'
import { DbSettingsError, type DbSettingsService } from '../../core/mcp/db/dbSettingsService'
import { DbSqlGuardError } from '../../core/mcp/db/dbSqlGuard'

/**
 * 注册独立的设置页数据库 IPC，收敛异常并隔离凭据。
 * @param settings MCP 数据库设置服务。
 * @param authorize 验证顶层设置页身份。
 * @returns 无返回值。
 */
export function registerMcpDatabaseSettings(
  settings: DbSettingsService,
  authorize: (event: IpcMainInvokeEvent) => void
): void {
  const operations = {
    list: () => settings.list(),
    save: settings.save.bind(settings),
    'test-connection': settings.testConnection.bind(settings),
    'rotate-password': settings.rotatePassword.bind(settings),
    'delete-source': settings.deleteSource.bind(settings),
    refresh: settings.refresh.bind(settings),
    'parse-ddl': settings.parseDdl.bind(settings),
    'save-rules': settings.saveRules.bind(settings),
    'set-grant': settings.setGrant.bind(settings),
    trial: settings.trial.bind(settings),
    'recent-blocks': settings.recentBlocks.bind(settings),
    'ai-models': () => settings.aiModels(),
    'ai-preview': settings.aiPreview.bind(settings),
    'ai-suggest': settings.aiSuggest.bind(settings)
  }
  for (const [name, operation] of Object.entries(operations)) {
    ipcMain.handle(
      `internal:mcp-db-${name}`,
      /**
       * 调用经过身份核验的设置页操作。
       * @param event 当前设置页 IPC 事件。
       * @param input 未信任的表单参数。
       * @returns 公开结果或固定诊断。
       * @throws 来源不符合时拒绝 IPC。
       */
      async (event, input: unknown) => {
        authorize(event)
        const controller = new AbortController()
        /**
         * 页面退出后终止在途试运行。
         * @returns 无返回值。
         */
        const abort = (): void => controller.abort()
        event.sender.once('destroyed', abort)
        try {
          return { success: true, data: await operation(input, controller.signal) }
        } catch (error) {
          if (error instanceof DbSqlGuardError)
            return { success: false, error: error.safeReason, errorCode: error.errorCode }
          if (error instanceof DbSettingsError || error instanceof DbAiFieldAdvisorError)
            return { success: false, error: error.message }
          return {
            success: false,
            error:
              error instanceof ZodError
                ? '数据库设置参数无效'
                : '数据库操作失败，请核对当前设置后重试'
          }
        } finally {
          event.sender.removeListener('destroyed', abort)
        }
      }
    )
  }
}
