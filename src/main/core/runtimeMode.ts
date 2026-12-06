import { app } from 'electron'

/**
 * 判断当前主进程是否运行于源码/开发模式。
 *
 * Electron 41 通过源码方式（把应用目录交给 Electron 可执行文件）启动时，
 * `process.defaultApp` 为 true 但 `app.isPackaged` 也可能为 true，
 * 因此不能只依赖 `app.isPackaged` 区分开发与打包分支。
 * @returns 源码 Electron 运行时为 true；打包安装后为 false。
 */
export function isDevelopmentRuntime(): boolean {
  // defaultApp 仅在“应用目录作为参数交给默认 Electron 入口”时为 true。
  return process.defaultApp === true || app.isPackaged === false
}
