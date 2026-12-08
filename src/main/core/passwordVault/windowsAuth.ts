import { spawn } from 'node:child_process'
import path from 'node:path'
import type { WindowsAuthAvailability, WindowsAuthResult } from './types'

const AVAILABILITY_TIMEOUT_MS = 8000
const VERIFY_TIMEOUT_MS = 90000
const MAX_OUTPUT_BYTES = 256 * 1024

/**
 * Windows 身份认证调用选项。
 */
export interface WindowsAuthVerificationOptions {
  /** 触发认证的可见宿主窗口原生句柄（Electron Buffer）。 */
  parentWindowHandle?: Buffer
}

/**
 * Windows 身份认证能力提供者接口（便于单测与 E2E 注入确定性行为）。
 */
export interface WindowsAuthProvider {
  checkAvailability(): Promise<WindowsAuthAvailability>
  requestVerification(
    reason: string,
    options?: WindowsAuthVerificationOptions
  ): Promise<WindowsAuthResult>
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

const TOPMOST_AUTH_DIALOG_PROMOTER_CS = `
public sealed class CaiVaultAuthDialogTopmostPromoter : IDisposable {
  private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  private const int GWL_EXSTYLE = -20;
  private const long WS_EX_TOPMOST = 0x00000008L;
  private const uint SWP_NOSIZE = 0x0001;
  private const uint SWP_NOMOVE = 0x0002;
  private const uint SWP_NOACTIVATE = 0x0010;
  private const uint SWP_SHOWWINDOW = 0x0040;
  private const int SW_RESTORE = 9;
  private const uint GW_OWNER = 4;
  private const uint ASFW_ANY = 0xFFFFFFFF;
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool IsIconic(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);

  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

  [DllImport("user32.dll")]
  private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

  [DllImport("user32.dll")]
  private static extern bool SetWindowPos(
    IntPtr hWnd,
    IntPtr hWndInsertAfter,
    int X,
    int Y,
    int cx,
    int cy,
    uint uFlags
  );

  [DllImport("user32.dll")]
  private static extern bool BringWindowToTop(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern bool AllowSetForegroundWindow(uint dwProcessId);

  [DllImport("user32.dll", EntryPoint = "GetWindowLong")]
  private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtr")]
  private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);

  [DllImport("kernel32.dll")]
  private static extern uint GetCurrentThreadId();

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool QueryFullProcessImageName(
    IntPtr hProcess,
    int dwFlags,
    System.Text.StringBuilder lpExeName,
    ref int lpdwSize
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  private readonly IntPtr parentHwnd;
  private readonly uint parentPid;
  private readonly uint currentPid;
  private readonly string expectedCaption;
  private readonly System.Collections.Generic.Dictionary<IntPtr, bool> baseline;
  private readonly System.Threading.ManualResetEvent stopEvent;
  private readonly System.Threading.Thread worker;
  private IntPtr trackedHwnd;

  public CaiVaultAuthDialogTopmostPromoter(IntPtr parentHwnd, string expectedCaption) {
    this.parentHwnd = parentHwnd;
    this.expectedCaption = expectedCaption ?? string.Empty;
    this.currentPid = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    uint pid = 0;
    if (parentHwnd != IntPtr.Zero) {
      GetWindowThreadProcessId(parentHwnd, out pid);
    }
    this.parentPid = pid;
    this.baseline = new System.Collections.Generic.Dictionary<IntPtr, bool>();
    this.stopEvent = new System.Threading.ManualResetEvent(false);
    this.trackedHwnd = IntPtr.Zero;

    try {
      EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
        if (IsWindowVisible(hWnd)) {
          this.baseline[hWnd] = true;
        }
        return true;
      }, IntPtr.Zero);
    } catch {
    }

    this.worker = new System.Threading.Thread(this.PollLoop);
    this.worker.IsBackground = true;
    this.worker.Start();
  }

  private void PollLoop() {
    while (true) {
      int intervalMs = this.trackedHwnd == IntPtr.Zero ? 40 : 120;
      if (this.stopEvent.WaitOne(intervalMs)) {
        break;
      }

      try {
        if (this.trackedHwnd != IntPtr.Zero && IsWindowVisible(this.trackedHwnd)) {
          PromoteWindowToTopmost(this.trackedHwnd, false);
          continue;
        }

        this.trackedHwnd = IntPtr.Zero;
        IntPtr found = IntPtr.Zero;
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
          if (this.IsAuthDialogWindow(hWnd)) {
            found = hWnd;
            return false;
          }
          return true;
        }, IntPtr.Zero);

        if (found != IntPtr.Zero) {
          this.trackedHwnd = found;
          PromoteWindowToTopmost(found, true);
        }
      } catch {
      }
    }
  }

  private bool IsAuthDialogWindow(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero || hWnd == this.parentHwnd || !IsWindowVisible(hWnd)) {
      return false;
    }
    if (hWnd != this.trackedHwnd && this.baseline.ContainsKey(hWnd)) {
      return false;
    }

    System.Text.StringBuilder classBuf = new System.Text.StringBuilder(256);
    GetClassName(hWnd, classBuf, classBuf.Capacity);
    string className = classBuf.ToString();

    System.Text.StringBuilder titleBuf = new System.Text.StringBuilder(512);
    GetWindowText(hWnd, titleBuf, titleBuf.Capacity);
    string title = titleBuf.ToString();

    uint pid = 0;
    GetWindowThreadProcessId(hWnd, out pid);

    if (string.Equals(className, "Credential Dialog Xaml Host", StringComparison.OrdinalIgnoreCase)) {
      return true;
    }

    string exeName = GetProcessBaseName(pid);
    if (string.Equals(exeName, "CredentialUIBroker", StringComparison.OrdinalIgnoreCase)) {
      return true;
    }

    if (string.Equals(className, "#32770", StringComparison.Ordinal)) {
      if (pid == this.currentPid) {
        return true;
      }
      if (!string.IsNullOrEmpty(this.expectedCaption) && string.Equals(title, this.expectedCaption, StringComparison.OrdinalIgnoreCase)) {
        return true;
      }
      if (title.IndexOf("Windows 安全", StringComparison.OrdinalIgnoreCase) >= 0 || title.IndexOf("Windows Security", StringComparison.OrdinalIgnoreCase) >= 0) {
        return true;
      }
    }

    if (this.parentHwnd != IntPtr.Zero && pid != this.parentPid && GetWindow(hWnd, GW_OWNER) == this.parentHwnd) {
      return true;
    }

    return false;
  }

  private static string GetProcessBaseName(uint pid) {
    if (pid == 0) {
      return string.Empty;
    }
    IntPtr hProcess = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (hProcess == IntPtr.Zero) {
      return string.Empty;
    }
    try {
      System.Text.StringBuilder pathBuf = new System.Text.StringBuilder(1024);
      int size = pathBuf.Capacity;
      if (QueryFullProcessImageName(hProcess, 0, pathBuf, ref size)) {
        return System.IO.Path.GetFileNameWithoutExtension(pathBuf.ToString());
      }
      return string.Empty;
    } catch {
      return string.Empty;
    } finally {
      CloseHandle(hProcess);
    }
  }

  private static long GetWindowExStyle(IntPtr hWnd) {
    if (IntPtr.Size == 8) {
      return GetWindowLongPtr64(hWnd, GWL_EXSTYLE).ToInt64();
    }
    return (long)GetWindowLong32(hWnd, GWL_EXSTYLE);
  }

  private static void PromoteWindowToTopmost(IntPtr hWnd, bool activate) {
    try {
      if (!activate) {
        if ((GetWindowExStyle(hWnd) & WS_EX_TOPMOST) == 0) {
          SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
        return;
      }

      uint authPid = 0;
      uint authThread = GetWindowThreadProcessId(hWnd, out authPid);
      AllowSetForegroundWindow(ASFW_ANY);
      if (authPid != 0) {
        AllowSetForegroundWindow(authPid);
      }

      if (IsIconic(hWnd)) {
        ShowWindow(hWnd, SW_RESTORE);
      }

      IntPtr fgHwnd = GetForegroundWindow();
      uint fgPid = 0;
      uint fgThread = fgHwnd != IntPtr.Zero ? GetWindowThreadProcessId(fgHwnd, out fgPid) : 0;
      uint currentThread = GetCurrentThreadId();
      bool attachedFg = false;
      bool attachedAuth = false;

      try {
        if (fgThread != 0 && fgThread != currentThread) {
          attachedFg = AttachThreadInput(currentThread, fgThread, true);
        }
        if (authThread != 0 && authThread != currentThread && authThread != fgThread) {
          attachedAuth = AttachThreadInput(currentThread, authThread, true);
        }

        SetWindowPos(hWnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
        BringWindowToTop(hWnd);
        SetForegroundWindow(hWnd);
      } finally {
        if (attachedAuth) {
          AttachThreadInput(currentThread, authThread, false);
        }
        if (attachedFg) {
          AttachThreadInput(currentThread, fgThread, false);
        }
      }
    } catch {
    }
  }

  public void Dispose() {
    try {
      this.stopEvent.Set();
    } catch {
    }
    try {
      if (this.worker != null && this.worker.IsAlive) {
        this.worker.Join(500);
      }
    } catch {
    }
    try {
      this.stopEvent.Dispose();
    } catch {
    }
  }
}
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
  $verifyResult = $null
  $hwndText = $env:CAI_VAULT_AUTH_HWND
  $parentHwnd = [IntPtr]::Zero
  $interopSource = @'
using System;
using System.Globalization;
using System.Runtime.InteropServices;

[ComImport]
[Guid("39E050C3-4E74-441A-8DC0-B81104DF949C")]
[InterfaceType(ComInterfaceType.InterfaceIsIInspectable)]
public interface IUserConsentVerifierInterop {
  [PreserveSig]
  int RequestVerificationForWindowAsync(
    IntPtr appWindow,
    IntPtr message,
    ref Guid riid,
    out IntPtr asyncOperation
  );
}

public static class CaiVaultWindowsHelloInterop {
  [DllImport("user32.dll")]
  private static extern bool IsWindow(IntPtr hWnd);

  [DllImport("combase.dll", PreserveSig = true)]
  private static extern int WindowsCreateString(
    [MarshalAs(UnmanagedType.LPWStr)] string sourceString,
    int length,
    out IntPtr hstring
  );

  [DllImport("combase.dll", PreserveSig = true)]
  private static extern int WindowsDeleteString(IntPtr hstring);

  [DllImport("combase.dll", PreserveSig = true)]
  private static extern int RoGetActivationFactory(
    IntPtr activatableClassId,
    ref Guid iid,
    out IntPtr factory
  );

  public static IntPtr ParseValidWindow(string hwndText) {
    if (string.IsNullOrWhiteSpace(hwndText)) {
      return IntPtr.Zero;
    }
    long raw;
    if (!long.TryParse(hwndText.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out raw) || raw == 0) {
      return IntPtr.Zero;
    }
    IntPtr hwnd = new IntPtr(raw);
    return IsWindow(hwnd) ? hwnd : IntPtr.Zero;
  }

  public static object RequestVerificationForWindow(IntPtr hwnd, string message, Guid opIid) {
    string className = "Windows.Security.Credentials.UI.UserConsentVerifier";
    IntPtr hClass = IntPtr.Zero;
    IntPtr hMsg = IntPtr.Zero;
    IntPtr factoryPtr = IntPtr.Zero;
    IntPtr opPtr = IntPtr.Zero;
    try {
      Marshal.ThrowExceptionForHR(WindowsCreateString(className, className.Length, out hClass));
      Marshal.ThrowExceptionForHR(WindowsCreateString(message, message.Length, out hMsg));
      Guid interopIid = new Guid("39E050C3-4E74-441A-8DC0-B81104DF949C");
      Marshal.ThrowExceptionForHR(RoGetActivationFactory(hClass, ref interopIid, out factoryPtr));
      var interop = (IUserConsentVerifierInterop)Marshal.GetObjectForIUnknown(factoryPtr);
      Marshal.ThrowExceptionForHR(interop.RequestVerificationForWindowAsync(hwnd, hMsg, ref opIid, out opPtr));
      return Marshal.GetObjectForIUnknown(opPtr);
    } finally {
      if (opPtr != IntPtr.Zero) Marshal.Release(opPtr);
      if (factoryPtr != IntPtr.Zero) Marshal.Release(factoryPtr);
      if (hMsg != IntPtr.Zero) WindowsDeleteString(hMsg);
      if (hClass != IntPtr.Zero) WindowsDeleteString(hClass);
    }
  }
}
${TOPMOST_AUTH_DIALOG_PROMOTER_CS}
'@
  Add-Type -TypeDefinition $interopSource -Language CSharp
  if (-not [string]::IsNullOrWhiteSpace($hwndText)) {
    try {
      $parentHwnd = [CaiVaultWindowsHelloInterop]::ParseValidWindow($hwndText)
    } catch {
      $parentHwnd = [IntPtr]::Zero
    }
  }
  $promoter = New-Object CaiVaultAuthDialogTopmostPromoter($parentHwnd, 'Windows')
  try {
    if ($parentHwnd -ne [IntPtr]::Zero) {
      try {
        $opGuid = [Guid]'fd596ffd-2318-558f-9dbe-d21df43764a5'
        try {
          $reqMethod = [Windows.Security.Credentials.UI.UserConsentVerifier].GetMethod('RequestVerificationAsync')
          if ($reqMethod -and $reqMethod.ReturnType -and $reqMethod.ReturnType.GUID -ne [Guid]::Empty) {
            $opGuid = $reqMethod.ReturnType.GUID
          }
        } catch {
        }
        $verifyOp = [CaiVaultWindowsHelloInterop]::RequestVerificationForWindow($parentHwnd, $msg, $opGuid)
        $verifyTask = $asTaskGeneric.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerificationResult]).Invoke($null, @($verifyOp))
        $verifyTask.Wait()
        $verifyResult = $verifyTask.Result.ToString()
      } catch {
        $verifyResult = $null
      }
    }
    if ([string]::IsNullOrEmpty($verifyResult)) {
      $verifyOp = [Windows.Security.Credentials.UI.UserConsentVerifier]::RequestVerificationAsync($msg)
      $verifyTask = $asTaskGeneric.MakeGenericMethod([Windows.Security.Credentials.UI.UserConsentVerificationResult]).Invoke($null, @($verifyOp))
      $verifyTask.Wait()
      $verifyResult = $verifyTask.Result.ToString()
    }
  } finally {
    if ($promoter) {
      $promoter.Dispose()
    }
  }
  @{ availability = $availability; result = $verifyResult } | ConvertTo-Json -Compress
} else {
  @{ availability = $availability; result = 'NotAvailable' } | ConvertTo-Json -Compress
}
`

const REQUEST_CREDUI_FALLBACK_SCRIPT = `
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.ComponentModel;
using System.Globalization;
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

  [DllImport("user32.dll")]
  private static extern bool IsWindow(IntPtr hWnd);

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

  public static IntPtr ParseValidWindow(string hwndText) {
    if (string.IsNullOrWhiteSpace(hwndText)) {
      return IntPtr.Zero;
    }
    long raw;
    if (!long.TryParse(hwndText.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out raw) || raw == 0) {
      return IntPtr.Zero;
    }
    IntPtr hwnd = new IntPtr(raw);
    return IsWindow(hwnd) ? hwnd : IntPtr.Zero;
  }

  public static string VerifyCurrentUser(string caption, string message, string hwndText) {
    IntPtr parentHwnd = ParseValidWindow(hwndText);
    CREDUI_INFO info = new CREDUI_INFO();
    info.cbSize = Marshal.SizeOf(typeof(CREDUI_INFO));
    info.hwndParent = parentHwnd;
    info.pszCaptionText = caption;
    info.pszMessageText = message;

    uint authPackage = 0;
    IntPtr outAuthBuffer = IntPtr.Zero;
    uint outAuthBufferSize = 0;
    bool save = false;

    uint err = 0;
    using (CaiVaultAuthDialogTopmostPromoter promoter = new CaiVaultAuthDialogTopmostPromoter(parentHwnd, caption)) {
      err = CredUIPromptForWindowsCredentials(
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

      if (parentHwnd != IntPtr.Zero && err != 0 && err != ERROR_CANCELLED) {
        info.hwndParent = IntPtr.Zero;
        authPackage = 0;
        outAuthBuffer = IntPtr.Zero;
        outAuthBufferSize = 0;
        save = false;
        err = CredUIPromptForWindowsCredentials(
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
      }
    }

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
${TOPMOST_AUTH_DIALOG_PROMOTER_CS}
'@
Add-Type -TypeDefinition $source -Language CSharp
$msg = $env:CAI_VAULT_AUTH_MESSAGE
if ([string]::IsNullOrWhiteSpace($msg)) { $msg = '请输入当前 Windows 账户密码以解锁 CAI 密码箱' }
$status = [CaiVaultWindowsCredVerifier]::VerifyCurrentUser('CAI 密码箱身份验证', $msg, $env:CAI_VAULT_AUTH_HWND)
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

const POWERSHELL_STDIN_BOOTSTRAP_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$b64 = [System.Console]::In.ReadToEnd().Trim()
$code = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($b64))
& ([scriptblock]::Create($code))
`

/**
 * 通过极简引导命令从 stdin 解码并执行 Base64 UTF-8 PowerShell 脚本，绕开 CreateProcessW 命令行长度上限。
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
    const encodedBootstrap = Buffer.from(POWERSHELL_STDIN_BOOTSTRAP_SCRIPT, 'utf16le').toString(
      'base64'
    )
    const executable = resolveWindowsPowerShellExecutable()
    const child = spawn(
      executable,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encodedBootstrap
      ],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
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

    // 防止子进程提前退出时写入 stdin 触发未捕获的 EPIPE。
    child.stdin.on('error', () => {})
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

    // 以纯 ASCII Base64 投递目标脚本，规避控制台代码页及命令行 32,767 字符限制。
    child.stdin.end(Buffer.from(script, 'utf8').toString('base64'), 'ascii')
  })
}

/**
 * 从 Electron BrowserWindow.getNativeWindowHandle() 返回的原生句柄缓冲区解析十进制 HWND 字符串。
 * @param handle Electron 原生窗口句柄缓冲区。
 * @returns 非零句柄的十进制字符串；无效或空句柄时返回 undefined。
 */
export function parseNativeWindowHandle(handle?: Buffer | null): string | undefined {
  if (!handle || !Buffer.isBuffer(handle)) {
    return undefined
  }
  // 64 位 Windows 上 HWND 为 8 字节指针（使用有符号 64 位整数匹配 .NET IntPtr）；32 位上为 4 字节无符号整数。
  if (handle.length >= 8) {
    const value = handle.readBigInt64LE(0)
    return value === 0n ? undefined : value.toString(10)
  }
  if (handle.length >= 4) {
    const value = handle.readUInt32LE(0)
    return value === 0 ? undefined : String(value)
  }
  return undefined
}

/**
 * 返回用于测试校验的 Windows 认证 PowerShell 脚本模板（只读）。
 * @returns 包含 Windows Hello 与 CredUI 回退脚本的对象。
 */
export function getWindowsAuthScriptTemplates(): {
  windowsHello: string
  credUiFallback: string
} {
  return {
    windowsHello: REQUEST_WINDOWS_HELLO_SCRIPT,
    credUiFallback: REQUEST_CREDUI_FALLBACK_SCRIPT
  }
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
       * @param _options 可选认证窗口参数（测试替身中忽略）。
       * @returns 测试用认证结果。
       */
      async requestVerification(
        _reason: string,
        _options?: WindowsAuthVerificationOptions
      ): Promise<WindowsAuthResult> {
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
     * @param options 可选认证窗口参数（如宿主窗口原生句柄）。
     * @returns 验证结果（仅 verified 表示通过，其余均不得解封密钥）。
     */
    async requestVerification(
      reason: string,
      options?: WindowsAuthVerificationOptions
    ): Promise<WindowsAuthResult> {
      if (process.platform !== 'win32') {
        return { status: 'unavailable', message: '仅 Windows 系统支持 Windows 认证解锁' }
      }

      const safeReason =
        typeof reason === 'string' && reason.trim()
          ? reason.trim().slice(0, 120)
          : '验证身份以解锁 CAI 密码箱'

      // 仅在句柄合法时透传父窗口 HWND，供系统认证弹窗绑定归属并置前于调用窗口。
      const parentHwnd = parseNativeWindowHandle(options?.parentWindowHandle)
      const envOverrides: Record<string, string> = {
        CAI_VAULT_AUTH_MESSAGE: safeReason,
        ...(parentHwnd ? { CAI_VAULT_AUTH_HWND: parentHwnd } : {})
      }

      try {
        const helloRes = await runEncodedPowerShellJson<{
          availability?: string
          result?: string
        }>(REQUEST_WINDOWS_HELLO_SCRIPT, VERIFY_TIMEOUT_MS, envOverrides)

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
          envOverrides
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
