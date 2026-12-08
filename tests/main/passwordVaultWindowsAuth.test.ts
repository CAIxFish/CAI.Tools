import { describe, expect, it } from 'vitest'
import {
  getWindowsAuthScriptTemplates,
  parseNativeWindowHandle
} from '../../src/main/core/passwordVault/windowsAuth'

describe('parseNativeWindowHandle', () => {
  it('parses 64-bit little-endian HWND buffers', () => {
    const buf = Buffer.alloc(8)
    buf.writeBigInt64LE(0x001a0f2cn, 0)
    expect(parseNativeWindowHandle(buf)).toBe(String(0x001a0f2cn))

    const signedHighBit = Buffer.alloc(8)
    signedHighBit.writeBigInt64LE(-1n, 0)
    expect(parseNativeWindowHandle(signedHighBit)).toBe('-1')
  })

  it('parses 32-bit little-endian HWND buffers', () => {
    const buf = Buffer.alloc(4)
    buf.writeUInt32LE(0x00050123, 0)
    expect(parseNativeWindowHandle(buf)).toBe(String(0x00050123))
  })

  it('returns undefined for zero, short, or invalid handles', () => {
    expect(parseNativeWindowHandle(undefined)).toBeUndefined()
    expect(parseNativeWindowHandle(null)).toBeUndefined()
    expect(parseNativeWindowHandle(Buffer.alloc(0))).toBeUndefined()
    expect(parseNativeWindowHandle(Buffer.alloc(3))).toBeUndefined()
    expect(parseNativeWindowHandle(Buffer.alloc(4))).toBeUndefined()
    expect(parseNativeWindowHandle(Buffer.alloc(8))).toBeUndefined()
  })
})

describe('getWindowsAuthScriptTemplates', () => {
  it('embeds topmost auth dialog promoter into both Windows Hello and CredUI scripts', () => {
    const { windowsHello, credUiFallback } = getWindowsAuthScriptTemplates()
    for (const script of [windowsHello, credUiFallback]) {
      expect(script).toContain('CaiVaultAuthDialogTopmostPromoter')
      expect(script).toContain('HWND_TOPMOST')
      expect(script).toContain('SetWindowPos')
      expect(script).toContain('Credential Dialog Xaml Host')
      expect(script).toContain('CredentialUIBroker')
      expect(script).toContain('AllowSetForegroundWindow')
    }
  })
})
