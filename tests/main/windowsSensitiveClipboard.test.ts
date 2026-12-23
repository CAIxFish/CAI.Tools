import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  writeSensitiveClipboardText: vi.fn(),
  clearSensitiveClipboardByMarker: vi.fn(),
  spawnSync: vi.fn()
}))

vi.mock('../../src/main/core/native', () => ({
  ClipboardMonitor: {
    writeSensitiveClipboardText: mocks.writeSensitiveClipboardText,
    clearSensitiveClipboardByMarker: mocks.clearSensitiveClipboardByMarker
  }
}))

vi.mock('node:child_process', () => ({
  spawnSync: mocks.spawnSync
}))

import {
  WINDOWS_CLIPBOARD_EXCLUDE_FORMAT,
  updateWindowsSensitiveClipboard
} from '../../src/main/utils/windowsSensitiveClipboard'

describe('windowsSensitiveClipboard', () => {
  const validMarker = Buffer.alloc(16, 0xab)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('prefers native write and skips PowerShell when native returns boolean', () => {
    mocks.writeSensitiveClipboardText.mockReturnValueOnce(true)
    expect(updateWindowsSensitiveClipboard(validMarker, 'secret-value')).toBe(true)
    expect(mocks.writeSensitiveClipboardText).toHaveBeenCalledWith(
      WINDOWS_CLIPBOARD_EXCLUDE_FORMAT,
      validMarker,
      'secret-value'
    )
    expect(mocks.spawnSync).not.toHaveBeenCalled()

    // 原生写入失败时直接返回 false，不能回退到普通或 PowerShell 通道。
    mocks.writeSensitiveClipboardText.mockReturnValueOnce(false)
    expect(updateWindowsSensitiveClipboard(validMarker, '')).toBe(false)
    expect(mocks.writeSensitiveClipboardText).toHaveBeenLastCalledWith(
      WINDOWS_CLIPBOARD_EXCLUDE_FORMAT,
      validMarker,
      ''
    )
    expect(mocks.spawnSync).not.toHaveBeenCalled()
  })

  it('prefers native clear by marker and never falls back on mismatch false', () => {
    mocks.clearSensitiveClipboardByMarker.mockReturnValueOnce(true)
    expect(updateWindowsSensitiveClipboard(validMarker)).toBe(true)
    expect(mocks.clearSensitiveClipboardByMarker).toHaveBeenCalledWith(
      WINDOWS_CLIPBOARD_EXCLUDE_FORMAT,
      validMarker
    )
    expect(mocks.spawnSync).not.toHaveBeenCalled()

    // 剪贴板已被用户新复制内容覆盖时原生返回 false，绝不触发 PowerShell 卡顿。
    mocks.clearSensitiveClipboardByMarker.mockReturnValueOnce(false)
    expect(updateWindowsSensitiveClipboard(validMarker)).toBe(false)
    expect(mocks.spawnSync).not.toHaveBeenCalled()
  })

  it('rejects invalid marker length or embedded NUL text before native or fallback calls', () => {
    expect(updateWindowsSensitiveClipboard(Buffer.alloc(15), 'secret')).toBe(false)
    expect(updateWindowsSensitiveClipboard(Buffer.alloc(17))).toBe(false)
    expect(updateWindowsSensitiveClipboard(validMarker, 'bad\0secret')).toBe(false)
    expect(mocks.writeSensitiveClipboardText).not.toHaveBeenCalled()
    expect(mocks.clearSensitiveClipboardByMarker).not.toHaveBeenCalled()
    expect(mocks.spawnSync).not.toHaveBeenCalled()
  })

  it('falls back to PowerShell when native exports are unavailable (null)', () => {
    mocks.writeSensitiveClipboardText.mockReturnValueOnce(null)
    mocks.spawnSync.mockReturnValueOnce({ status: 0, error: undefined })
    expect(updateWindowsSensitiveClipboard(validMarker, 'fallback-secret')).toBe(true)
    expect(mocks.spawnSync).toHaveBeenCalledOnce()

    mocks.clearSensitiveClipboardByMarker.mockReturnValueOnce(null)
    mocks.spawnSync.mockReturnValueOnce({ status: 1, error: undefined })
    expect(updateWindowsSensitiveClipboard(validMarker)).toBe(false)
    expect(mocks.spawnSync).toHaveBeenCalledTimes(2)

    mocks.writeSensitiveClipboardText.mockReturnValueOnce(null)
    mocks.spawnSync.mockReturnValueOnce({ status: 0, error: new Error('timeout') })
    expect(updateWindowsSensitiveClipboard(validMarker, 'fallback-secret')).toBe(false)
    expect(mocks.spawnSync).toHaveBeenCalledTimes(3)
  })
})
