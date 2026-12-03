import { spawn } from 'node:child_process'
import path from 'node:path'
import type { WindowsAuthAvailability, WindowsAuthResult } from './types'

const AVAILABILITY_TIMEOUT_MS = 8000
const VERIFY_TIMEOUT_MS = 90000
const MAX_OUTPUT_BYTES = 256 * 1024

/**
 * Windows 身份认证能力提供者接口（便于单测与 E2E 注入确定性行为）。
 */
export interface WindowsAuthProvider {
  checkAvailability(): Promise<WindowsAuthAvailability>
  requestVerification(reason: string): Promise<WindowsAuthResult>
}

const CHECK_AVAILABILITY_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
$null = [Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]
$op = [Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()
$task = $asTaskGeneric.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerifierAvailability]).Invoke($null, @($op))
$task.Wait()
@{ availability = $task.Result.ToString() } | ConvertTo-Json -Compress
`

const REQUEST_WINDOWS_HELLO_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
$null = [Windows.Security.Credentials.UI.UserConsentVerifier,Windows.Security.Credentials.UI,ContentType=WindowsRuntime]
$availOp = [Windows.Security.Credentials.UI.UserConsentVerifier]::CheckAvailabilityAsync()
$availTask = $asTaskGeneric.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerifierAvailability]).Invoke($null, @($availOp))
$availTask.Wait()
$availability = $availTask.Result.ToString()
if ($availability -eq 'Available') {
  $msg = $env:CAI_VAULT_AUTH_MESSAGE
  if ([string]::IsNullOrWhiteSpace($msg)) { $msg = '验证身份以解锁 CAI 密码箱' }
  $verifyOp = [Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($msg)
  $verifyTask = $asTaskGeneric.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerificationResult]).Invoke($null, @($verifyOp))
  $verifyTask.Wait()
  @{ availability = $availability; result = $verifyTask.Result.ToString() } | ConvertTo-Json -Compress
} else {
  @{ availability = $availability; result = 'NotAvailable' } | ConvertTo-Json -Compress
}
`

const REQUEST_CREDUI_FALLBACK_SCRIPT = `
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class CaiVaultWindowsCredVerifier {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct CREDUI_INFO {
    public int cbSize;
    public IntPtr hwndParent;
    public string pszMessageText;
    public string pszCaptionText;
    public IntPtr hbmBanner;
  }

  private const uint CREDUIWIN_GENERIC = 0x1;
  private const uint CREDUIWIN_ENUMERATE_CURRENT_USER = 0x200;
  private const uint ERROR_CANCELLED = 1223;
  private const int LOGON32_LOGON_INTERACTIVE = 2;
  private const int LOGON32_LOGON_NETWORK = 3;
  private const int LOGON32_PROVIDER_DEFAULT = 0;

  [DllImport("credui.dll", CharSet = CharSet.Unicode)]
  private static extern uint CredUIPromptForWindowsCredentials(
    ref CREDUI_INFO pUiInfo,
    uint dwAuthError,
    ref uint pulAuthPackage,
    IntPtr pvInAuthBuffer,
    uint ulInAuthBufferSize,
    out IntPtr ppvOutAuthBuffer,
    out uint pulOutAuthBufferSize,
    ref bool pfSave,
    uint dwFlags
  );

  [DllImport("credui.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool CredUnPackAuthenticationBuffer(
    uint dwFlags,
    IntPtr pAuthBuffer,
    uint cbAuthBuffer,
    StringBuilder pszUserName,
    ref int pcchMaxUserName,
    StringBuilder pszDomainName,
    ref int pcchMaxDomainName,
    StringBuilder pszPassword,
    ref int pcchMaxPassword
  );

  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool LogonUser(
    string lpszUsername,
    string lpszDomain,
    string lpszPassword,
    int dwLogonType,
    int dwLogonProvider,
    out IntPtr phToken
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("ole32.dll")]
  private static extern void CoTaskMemFree(IntPtr pv);

  public static string VerifyCurrentUser(string caption, string message) {
    CREDUI_INFO info = new CREDUI_INFO();
    info.cbSize = Marshal.SizeOf(typeof(CREDUI_INFO));
    info.hwndParent = IntPtr.Zero;
    info.pszCaptionText = caption;
    info.pszMessageText = message;

    uint authPackage = 0;
    IntPtr outAuthBuffer = IntPtr.Zero;
    uint outAuthBufferSize = 0;
    bool save = false;

    uint err = CredUIPromptForWindowsCredentials(
      ref info,
      0,
      ref authPackage,
      IntPtr.Zero,
      0,
      out outAuthBuffer,
      out outAuthBufferSize,
      ref save,
      CREDUIWIN_GENERIC | CREDUIWIN_ENUMERATE_CURRENT_USER
    );

    if (err == ERROR_CANCELLED) {
      return "Canceled";
    }
    if (err != 0) {
      return "PromptError:" + err;
    }

    try {
      int maxUser = 512;
      int maxDomain = 512;
      int maxPassword = 512;
      StringBuilder userBuf = new StringBuilder(maxUser);
      StringBuilder domainBuf = new StringBuilder(maxDomain);
      StringBuilder passBuf = new StringBuilder(maxPassword);

      bool unpacked = CredUnPackAuthenticationBuffer(
        0,
        outAuthBuffer,
        outAuthBufferSize,
        userBuf,
        ref maxUser,
        domainBuf,
        ref maxDomain,
        passBuf,
        ref maxPassword
      );
      if (!unpacked) {
        return "UnpackFailed";
      }

      string currentFullName = WindowsIdentity.GetCurrent().Name;
      string currentShortName = currentFullName;
      string currentDomain = "";
      int slashIndex = currentFullName.IndexOf('\\\\');
      if (slashIndex >= 0) {
        currentDomain = currentFullName.Substring(0, slashIndex);
        currentShortName = currentFullName.Substring(slashIndex + 1);
      }

      string rawUser = userBuf.ToString();
      string rawDomain = domainBuf.ToString();
      string rawPassword = passBuf.ToString();

      string enteredFullName = string.IsNullOrEmpty(rawDomain) ? rawUser : rawDomain + "\\\\" + rawUser;
      bool matchesCurrentUser =
        string.Equals(enteredFullName, currentFullName, StringComparison.OrdinalIgnoreCase) ||
        string.Equals(rawUser, currentFullName, StringComparison.OrdinalIgnoreCase) ||
        (string.IsNullOrEmpty(rawDomain) && string.Equals(rawUser, currentShortName, StringComparison.OrdinalIgnoreCase)) ||
        (string.Equals(rawDomain, ".", StringComparison.Ordinal) && string.Equals(rawUser, currentShortName, StringComparison.OrdinalIgnoreCase));

      if (!matchesCurrentUser) {
        return "UserMismatch";
      }

      string verifyUser = rawUser;
      string verifyDomain = rawDomain;
      int enteredSlash = rawUser.IndexOf('\\\\');
      if (enteredSlash >= 0) {
        verifyDomain = rawUser.Substring(0, enteredSlash);
        verifyUser = rawUser.Substring(enteredSlash + 1);
      } else if (string.IsNullOrEmpty(verifyDomain)) {
        verifyDomain = currentDomain;
      }

      IntPtr token = IntPtr.Zero;
      try {
        bool loggedOn = LogonUser(
          verifyUser,
          string.IsNullOrEmpty(verifyDomain) ? "." : verifyDomain,
          rawPassword,
          LOGON32_LOGON_INTERACTIVE,
          LOGON32_PROVIDER_DEFAULT,
          out token
        );
        if (!loggedOn) {
          loggedOn = LogonUser(
            verifyUser,
            string.IsNullOrEmpty(verifyDomain) ? "." : verifyDomain,
            rawPassword,
            LOGON32_LOGON_NETWORK,
            LOGON32_PROVIDER_DEFAULT,
            out token
          );
        }
        return loggedOn ? "Verified" : "InvalidCredentials";
      } finally {
        if (token != IntPtr.Zero) {
          CloseHandle(token);
        }
        passBuf.Clear();
      }
    } finally {
      if (outAuthBuffer != IntPtr.Zero) {
        CoTaskMemFree(outAuthBuffer);
      }
    }
  }
}
'@
Add-Type -TypeDefinition $source -Language CSharp
$msg = $env:CAI_VAULT_AUTH_MESSAGE
if ([string]::IsNullOrWhiteSpace($msg)) { $msg = '请输入当前 Windows 账户密码以解锁 CAI 密码箱' }
$status = [CaiVaultWindowsCredVerifier]::VerifyCurrentUser('CAI 密码箱身份验证', $msg)
@{ result = $status } | ConvertTo-Json -Compress
`

/**
 * 解析 Windows PowerShell 5.1 绝对路径，避免子进程因 PATH 差异找不到可执行文件。
 * @returns WindowsPowerShell 可执行文件绝对路径。
 */
function resolveWindowsPowerShellExecutable(): string {
  return path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
}

/**
 * 以固定脚本与 Base64 UTF-16LE 编码执行 PowerShell，并仅通过环境变量传递提示文本。
 * @param script 要执行的固定 PowerShell 脚本正文。
 * @param timeoutMs 超时时间（毫秒）。
 * @param envOverrides 可选追加的环境变量。
 * @returns 解析后的 JSON 对象。
 * @throws 当子进程启动失败、超时、输出超限或返回非 JSON 时抛出异常。
 */
function runEncodedPowerShellJson<T extends Record<string, unknown>>(
  script: string,
  timeoutMs: number,
  envOverrides: Record<string, string> = {}
): Promise<T> {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const executable = resolveWindowsPowerShellExecutable()
    const child = spawn(
      executable,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...envOverrides
        }
      }
    )

    let stdout = ''
    let stderr = ''
    let outputBytes = 0
    let settled = false

    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }

    const timer = setTimeout(() => {
      child.kill()
      finish(() => reject(new Error('Windows 身份认证超时')))
    }, timeoutMs)

    const appendChunk = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
      outputBytes += chunk.length
      if (outputBytes > MAX_OUTPUT_BYTES) {
        child.kill()
        finish(() => reject(new Error('Windows 身份认证返回数据过大')))
        return
      }
      if (target === 'stdout') {
        stdout += chunk.toString('utf8')
      } else {
        stderr += chunk.toString('utf8')
      }
    }

    child.stdout.on('data', (chunk: Buffer) => appendChunk('stdout', chunk))
    child.stderr.on('data', (chunk: Buffer) => appendChunk('stderr', chunk))
    child.on('error', (error) => finish(() => reject(error)))
    child.on('close', (code) => {
      finish(() => {
        const trimmed = stdout.trim()
        if (code !== 0 && !trimmed) {
          reject(new Error(stderr.trim() || `PowerShell 异常退出（${code}）`))
          return
        }
        try {
          const lines = trimmed
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
          const jsonLine = lines[lines.length - 1]
          if (!jsonLine) {
            reject(new Error('Windows 身份认证未返回结果'))
            return
          }
          resolve(JSON.parse(jsonLine) as T)
        } catch {
          reject(new Error(stderr.trim() || '无法解析 Windows 身份认证响应'))
        }
      })
    })
  })
}

/**
 * 将 WinRT UserConsentVerifier 可用性枚举映射为统一结构。
 * @param availability WinRT 可用性字符串。
 * @returns 标准化的 Windows 认证可用性对象。
 */
export function mapUserConsentAvailability(availability: string): WindowsAuthAvailability {
  switch (availability) {
    case 'Available':
      return {
        supported: true,
        available: true,
        method: 'windows-hello'
      }
    case 'NotConfiguredForUser':
    case 'DeviceNotPresent':
    case 'DeviceBusy':
      return {
        supported: true,
        available: true,
        method: 'windows-credential',
        reason: '未检测到 Windows Hello，将使用 Windows 账户凭据验证'
      }
    case 'DisabledByPolicy':
      return {
        supported: true,
        available: false,
        method: 'none',
        reason: '系统策略已禁用 Windows 认证'
      }
    default:
      return {
        supported: true,
        available: false,
        method: 'none',
        reason: '当前系统环境暂不支持 Windows 认证'
      }
  }
}

/**
 * 创建 Windows 认证提供者；E2E 模式下可由测试环境变量接管确定性结果。
 * @returns WindowsAuthProvider 实例。
 */
export function createWindowsAuthProvider(): WindowsAuthProvider {
  // 只给使用默认 Electron 启动的隔离源码测试注入结果。安装包没有此入口。
  const testMode =
    process.defaultApp === true &&
    process.env.ZTOOLS_E2E === '1' &&
    process.env.ZTOOLS_DATA_ROOT &&
    process.env.ZTOOLS_LEGACY_USER_DATA_PATH
      ? process.env.ZTOOLS_PASSWORD_VAULT_TEST_WINDOWS_AUTH
      : ''

  if (
    testMode === 'available-verify' ||
    testMode === 'available-cancel' ||
    testMode === 'unavailable'
  ) {
    return {
      /**
       * 返回测试环境预设的 Windows 认证可用性。
       * @returns 测试用可用性结果。
       */
      async checkAvailability(): Promise<WindowsAuthAvailability> {
        if (testMode === 'unavailable') {
          return {
            supported: true,
            available: false,
            method: 'none',
            reason: '测试环境未启用 Windows 认证'
          }
        }
        return {
          supported: true,
          available: true,
          method: 'windows-hello'
        }
      },
      /**
       * 返回测试环境预设的 Windows 认证校验结果。
       * @param _reason 认证原因文本。
       * @returns 测试用认证结果。
       */
      async requestVerification(_reason: string): Promise<WindowsAuthResult> {
        if (testMode === 'available-verify') {
          return { status: 'verified', method: 'windows-hello' }
        }
        if (testMode === 'available-cancel') {
          return { status: 'canceled', message: '已取消 Windows 认证' }
        }
        return { status: 'unavailable', message: '测试环境未启用 Windows 认证' }
      }
    }
  }

  return {
    /**
     * 检查当前主机是否可用 Windows Hello 或 Windows 账户凭据验证。
     * @returns Windows 认证可用性状态。
     */
    async checkAvailability(): Promise<WindowsAuthAvailability> {
      if (process.platform !== 'win32') {
        return {
          supported: false,
          available: false,
          method: 'none',
          reason: '仅 Windows 系统支持 Windows 认证解锁'
        }
      }

      try {
        const res = await runEncodedPowerShellJson<{ availability?: string }>(
          CHECK_AVAILABILITY_SCRIPT,
          AVAILABILITY_TIMEOUT_MS
        )
        return mapUserConsentAvailability(res.availability || '')
      } catch {
        // 即使 WinRT 探测失败，仍允许退化为标准 Windows 凭据对话框。
        return {
          supported: true,
          available: true,
          method: 'windows-credential',
          reason: '将使用 Windows 账户凭据验证'
        }
      }
    },

    /**
     * 发起 Windows Hello 认证；若未配置生物识别或 PIN，则回退到当前用户 Windows 凭据校验。
     * @param reason 向系统对话框展示的验证原因。
     * @returns 验证结果（仅 verified 表示通过，其余均不得解封密钥）。
     */
    async requestVerification(reason: string): Promise<WindowsAuthResult> {
      if (process.platform !== 'win32') {
        return { status: 'unavailable', message: '仅 Windows 系统支持 Windows 认证解锁' }
      }

      const safeReason =
        typeof reason === 'string' && reason.trim()
          ? reason.trim().slice(0, 120)
          : '验证身份以解锁 CAI 密码箱'

      try {
        const helloRes = await runEncodedPowerShellJson<{
          availability?: string
          result?: string
        }>(REQUEST_WINDOWS_HELLO_SCRIPT, VERIFY_TIMEOUT_MS, {
          CAI_VAULT_AUTH_MESSAGE: safeReason
        })

        if (helloRes.availability === 'Available') {
          switch (helloRes.result) {
            case 'Verified':
              return { status: 'verified', method: 'windows-hello' }
            case 'Canceled':
              return { status: 'canceled', message: '已取消 Windows Hello 认证' }
            case 'RetriesExhausted':
              return { status: 'failed', message: 'Windows Hello 验证重试次数过多，请使用主密码' }
            case 'DeviceBusy':
              return { status: 'failed', message: 'Windows Hello 设备正忙，请稍后重试' }
            case 'DisabledByPolicy':
              return { status: 'unavailable', message: '系统策略已禁用 Windows 认证' }
            default:
              return { status: 'failed', message: 'Windows Hello 认证未通过' }
          }
        }

        if (helloRes.availability === 'DisabledByPolicy') {
          return { status: 'unavailable', message: '系统策略已禁用 Windows 认证' }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Windows 认证失败'
        if (message.includes('超时')) {
          return { status: 'failed', message: 'Windows 身份认证超时，请重试或改用主密码' }
        }
      }

      // 未配置 Windows Hello 时调用原生凭据对话框校验当前登录 Windows 用户。
      try {
        const credRes = await runEncodedPowerShellJson<{ result?: string }>(
          REQUEST_CREDUI_FALLBACK_SCRIPT,
          VERIFY_TIMEOUT_MS,
          {
            CAI_VAULT_AUTH_MESSAGE: safeReason
          }
        )

        switch (credRes.result) {
          case 'Verified':
            return { status: 'verified', method: 'windows-credential' }
          case 'Canceled':
            return { status: 'canceled', message: '已取消 Windows 认证' }
          case 'UserMismatch':
            return { status: 'failed', message: '请使用当前登录的 Windows 账户完成验证' }
          case 'InvalidCredentials':
            return { status: 'failed', message: 'Windows 账户密码验证未通过' }
          default:
            return { status: 'failed', message: 'Windows 账户凭据验证失败' }
        }
      } catch {
        return { status: 'failed', message: '无法拉起 Windows 身份认证窗口，请使用主密码' }
      }
    }
  }
}
