import type {
  CreatePlatformUpdater,
  PlatformDownloadStatus,
  PlatformUpdateActionResult,
  PlatformUpdateResult,
  PlatformUpdaterService
} from './types'

class DisabledPlatformUpdater implements PlatformUpdaterService {
  public async initialize(): Promise<void> {
    return
  }

  public async checkForUpdates(): Promise<PlatformUpdateResult> {
    return { success: true, status: 'not-available', hasUpdate: false }
  }

  public async startUpdate(): Promise<PlatformUpdateActionResult> {
    return { success: false, error: '当前平台不支持应用内更新' }
  }

  /**
   * 返回当前平台不支持取消应用内更新的结果。
   * @returns 固定的不支持结果。
   */
  public cancelUpdate(): PlatformUpdateActionResult {
    return { success: false, error: '当前平台不支持应用内更新' }
  }

  public installDownloadedUpdate(): PlatformUpdateActionResult {
    return { success: false, error: '当前平台不支持应用内更新' }
  }

  public getDownloadStatus(): PlatformDownloadStatus {
    return { hasDownloaded: false, status: 'not-available' }
  }

  /**
   * 禁用更新的平台忽略预览通道切换请求。
   * @param _enabled 是否启用预览通道。
   * @returns 无返回值。
   */
  public setPreviewChannel(_enabled: boolean): void {
    return
  }

  public cleanup(): void {
    return
  }
}

const createDisabledUpdater: CreatePlatformUpdater = () => new DisabledPlatformUpdater()

export default createDisabledUpdater
