import { spawnSync } from 'node:child_process'
import path from 'node:path'

export const WINDOWS_CLIPBOARD_EXCLUDE_FORMAT = 'ExcludeClipboardContentFromMonitorProcessing'

// 用同一次 Win32 剪贴板事务写入文本和排除标记，避免普通文本先进入历史或同步。
const CLIPBOARD_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
$source = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CaiSensitiveClipboard {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern uint RegisterClipboardFormat(string name);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr CreateWindowEx(uint exStyle, string className, string title,
    uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu,
    IntPtr instance, IntPtr param);
  [DllImport("user32.dll")] private static extern bool DestroyWindow(IntPtr window);
  [DllImport("user32.dll")] private static extern bool OpenClipboard(IntPtr window);
  [DllImport("user32.dll")] private static extern bool CloseClipboard();
  [DllImport("user32.dll")] private static extern bool EmptyClipboard();
  [DllImport("user32.dll")] private static extern IntPtr SetClipboardData(uint format, IntPtr data);
  [DllImport("user32.dll")] private static extern IntPtr GetClipboardData(uint format);
  [DllImport("kernel32.dll")] private static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
  [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr memory);
  [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr memory);
  [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr memory);
  [DllImport("kernel32.dll")] private static extern UIntPtr GlobalSize(IntPtr memory);

  // 短暂被输入法或系统历史占用时重试，同一调用中最多等待 80 ms。
  private static bool Open(IntPtr owner) {
    for (int attempt = 0; attempt < 5; attempt++) {
      if (OpenClipboard(owner)) return true;
      if (attempt < 4) Thread.Sleep(20);
    }
    return false;
  }

  // SetClipboardData 成功后系统接管内存。失败时在释放前擦除缓冲区。
  private static bool Put(uint format, byte[] bytes) {
    IntPtr memory = GlobalAlloc(0x0042, (UIntPtr)bytes.Length);
    if (memory == IntPtr.Zero) return false;
    IntPtr buffer = GlobalLock(memory);
    if (buffer != IntPtr.Zero) {
      Marshal.Copy(bytes, 0, buffer, bytes.Length);
      GlobalUnlock(memory);
      if (SetClipboardData(format, memory) != IntPtr.Zero) return true;
      buffer = GlobalLock(memory);
      if (buffer != IntPtr.Zero) {
        Marshal.Copy(new byte[bytes.Length], 0, buffer, bytes.Length);
        GlobalUnlock(memory);
      }
    }
    GlobalFree(memory);
    return false;
  }

  public static bool Write(uint markerFormat, byte[] marker, byte[] text) {
    // 消息窗口只在本次事务中提供非空所有者句柄。
    IntPtr owner = CreateWindowEx(0, "STATIC", null, 0, 0, 0, 0, 0,
      new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    if (owner == IntPtr.Zero) return false;
    try {
      if (!Open(owner)) return false;
      try {
        if (!EmptyClipboard() || !Put(markerFormat, marker)) return false;
        if (Put(13, text)) return true; // CF_UNICODETEXT
        EmptyClipboard();
        return false;
      } finally { CloseClipboard(); }
    } finally { DestroyWindow(owner); }
  }

  public static bool Clear(uint markerFormat, byte[] marker) {
    // 复核标记与清空在同一个剪贴板锁内完成，保护随后复制的内容。
    if (!Open(IntPtr.Zero)) return false;
    try {
      IntPtr memory = GetClipboardData(markerFormat);
      if (memory == IntPtr.Zero || GlobalSize(memory).ToUInt64() < (ulong)marker.Length) return false;
      IntPtr buffer = GlobalLock(memory);
      if (buffer == IntPtr.Zero) return false;
      try {
        for (int i = 0; i < marker.Length; i++) {
          if (Marshal.ReadByte(buffer, i) != marker[i]) return false;
        }
      } finally { GlobalUnlock(memory); }
      return EmptyClipboard();
    } finally { CloseClipboard(); }
  }

  public static bool Apply(string format, byte[] marker, bool write, string text) {
    uint markerFormat = RegisterClipboardFormat(format);
    if (markerFormat == 0 || marker.Length != 16) return false;
    if (!write) return Clear(markerFormat, marker);
    byte[] bytes = Encoding.Unicode.GetBytes(text + "\0");
    try { return Write(markerFormat, marker, bytes); }
    finally { Array.Clear(bytes, 0, bytes.Length); }
  }
}
'@
Add-Type -TypeDefinition $source
$marker = [Convert]::FromBase64String($inputData.marker)
$write = $null -ne $inputData.PSObject.Properties['text']
if ([CaiSensitiveClipboard]::Apply('${WINDOWS_CLIPBOARD_EXCLUDE_FORMAT}', $marker, $write, [string]$inputData.text)) { exit 0 }
exit 1
`

/**
 * 通过 Win32 写入排除历史和同步的文本，或清除同一次写入。
 * @param marker 单次复制的随机标记。
 * @param text 待复制的文本，省略时按标记清除。
 * @returns Windows 确认操作完成时返回 true。
 */
export function updateWindowsSensitiveClipboard(marker: Buffer, text?: string): boolean {
  if (marker.length !== 16 || text?.includes('\0')) return false
  const executable = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const input = Buffer.from(JSON.stringify({ marker: marker.toString('base64'), text }), 'utf8')

  try {
    // 明文仅经子进程标准输入传递。退出与重置需在进程结束前完成清理。
    const result = spawnSync(
      executable,
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(CLIPBOARD_SCRIPT, 'utf16le').toString('base64')
      ],
      { input, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 3000 }
    )
    return result.status === 0 && !result.error
  } finally {
    input.fill(0)
  }
}
