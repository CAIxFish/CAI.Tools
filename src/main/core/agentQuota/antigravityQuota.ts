import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { AgentQuotaAdapter, AgentQuotaState } from '@shared/agentQuota'
import { getZToolsRoot } from '../appData/appDataPaths'
import { absoluteCliDirectories, firstExecutable, readWindowsUserPath } from './agentCliPaths'
import { mapAntigravityQuota } from './antigravityQuotaResponse'

const QUERY_TIMEOUT_MS = 20_000
const MAX_SNAPSHOT_BYTES = 256 * 1024
const BRIDGE_MARKER = 'antigravity-statusline'

interface StoredStatusLine {
  hadPrevious: boolean
  previous?: unknown
  bridgeCommand: string
}

interface QuotaSnapshot {
  checkedAt: number
  agentState: string | null
  planTier: string | null
  quota: Record<string, unknown> | null
}

export interface AntigravityDependencies {
  findCli: () => Promise<string | undefined>
  runRefresh: (
    executable: string,
    workDir: string,
    snapshotFile: string,
    startedAt: number,
    signal: AbortSignal
  ) => Promise<void>
  cliConfigDir: () => string
  runtimeExecutable: () => string
}

/**
 * 将未知 JSON 限定为普通对象。
 * @param value 待校验的数据。
 * @returns 普通对象或空对象。
 */
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * 返回 CAI.Tools 存放 Antigravity 只读桥接脚本与快照的目录。
 * @returns 设备数据根下的目录绝对路径。
 */
function bridgeDirectory(): string {
  return join(getZToolsRoot(), 'agent-quota', 'antigravity')
}

/**
 * 返回只读额度快照文件路径。
 * @returns 快照 JSON 绝对路径。
 */
function snapshotPath(): string {
  return join(bridgeDirectory(), 'quota-snapshot.json')
}

/**
 * 返回桥接备份元数据路径，用于移除时无损恢复用户原有 statusLine。
 * @returns 备份元数据 JSON 绝对路径。
 */
function bridgeMetaPath(): string {
  return join(bridgeDirectory(), 'bridge-meta.json')
}

/**
 * 返回桥接 Node 脚本路径。
 * @returns 桥接脚本绝对路径。
 */
function bridgeScriptPath(): string {
  return join(bridgeDirectory(), `${BRIDGE_MARKER}.cjs`)
}

/**
 * 返回桥接启动器路径（Windows 为 .cmd，POSIX 为 .sh）。
 * @returns 启动器绝对路径。
 */
function bridgeLauncherPath(): string {
  return join(
    bridgeDirectory(),
    process.platform === 'win32' ? `${BRIDGE_MARKER}.cmd` : `${BRIDGE_MARKER}.sh`
  )
}

/**
 * 原子写入私有文件，避免并发读写时留下截断内容。
 * @param destination 目标文件绝对路径。
 * @param content 写入内容。
 * @param mode 文件权限掩码。
 * @returns 无返回值。
 * @throws 目录创建或替换失败时抛错。
 */
function writePrivateAtomic(destination: string, content: string, mode = 0o600): void {
  const temporary = destination + '.' + randomUUID()
  try {
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx', mode })
    renameSync(temporary, destination)
  } finally {
    rmSync(temporary, { force: true })
  }
}

/**
 * 安全读取有限大小的小型 JSON 文件。
 * @param pathname 文件绝对路径。
 * @returns 解析出的普通对象，缺失或损坏时返回 null。
 */
function readSmallJson(pathname: string): Record<string, unknown> | null {
  try {
    if (statSync(pathname).size > MAX_SNAPSHOT_BYTES) return null
    const parsed = JSON.parse(readFileSync(pathname, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * 定位本机已安装的官方 Antigravity CLI（agy）。
 * @returns 可执行文件绝对路径，未安装或 E2E 隔离时返回 undefined。
 */
export async function findAntigravityCli(): Promise<string | undefined> {
  if (process.env.ZTOOLS_E2E === '1') return undefined
  const windows = process.platform === 'win32'
  const filename = windows ? 'agy.exe' : 'agy'
  const userPath = await readWindowsUserPath('Environment', 'Path')
  const directories = absoluteCliDirectories(process.env.PATH, userPath)
  if (windows && process.env.LOCALAPPDATA && isAbsolute(process.env.LOCALAPPDATA)) {
    directories.push(join(process.env.LOCALAPPDATA, 'agy', 'bin'))
  }
  directories.push(join(homedir(), '.local', 'bin'))
  return firstExecutable(directories.map((directory) => join(directory, filename)))
}

/**
 * 构造只读 statusLine 桥接脚本源码，仅保存脱敏后的额度字段，不落盘邮箱或对话内容。
 * @param outputFile 桥接快照目标路径。
 * @param chainedCommand 用户原有的自定义 statusLine 命令（可选）。
 * @returns 可由 Node/Electron 运行的 CommonJS 脚本内容。
 */
function buildBridgeScript(outputFile: string, chainedCommand?: string): string {
  return [
    `'use strict';`,
    `const fs = require('node:fs');`,
    `const path = require('node:path');`,
    `const crypto = require('node:crypto');`,
    `const cp = require('node:child_process');`,
    `const OUTPUT = ${JSON.stringify(outputFile)};`,
    `const CHAINED = ${JSON.stringify(chainedCommand ?? '')};`,
    `const chunks = [];`,
    `let total = 0;`,
    `process.stdin.on('data', (chunk) => {`,
    `  total += chunk.length;`,
    `  if (total <= 262144) chunks.push(chunk);`,
    `});`,
    `process.stdin.on('end', () => {`,
    `  const raw = Buffer.concat(chunks).toString('utf8');`,
    `  try {`,
    `    const data = JSON.parse(raw);`,
    `    if (data && typeof data === 'object' && !Array.isArray(data)) {`,
    `      const hasQuota = data.quota && typeof data.quota === 'object' && Object.keys(data.quota).length > 0;`,
    `      const existing = (() => { try { return JSON.parse(fs.readFileSync(OUTPUT, 'utf8')); } catch { return null; } })();`,
    `      const payload = {`,
    `        checkedAt: Date.now(),`,
    `        agentState: typeof data.agent_state === 'string' ? data.agent_state : null,`,
    `        planTier: typeof data.plan_tier === 'string' ? data.plan_tier : (existing && existing.planTier) || null,`,
    `        quota: hasQuota ? data.quota : (existing && existing.quota) || null`,
    `      };`,
    `      const tmp = OUTPUT + '.' + crypto.randomUUID();`,
    `      try {`,
    `        fs.mkdirSync(path.dirname(OUTPUT), { recursive: true, mode: 0o700 });`,
    `        fs.writeFileSync(tmp, JSON.stringify(payload), { flag: 'wx', mode: 0o600 });`,
    `        fs.renameSync(tmp, OUTPUT);`,
    `      } finally {`,
    `        try { fs.rmSync(tmp, { force: true }); } catch {}`,
    `      }`,
    `    }`,
    `  } catch {}`,
    `  if (CHAINED) {`,
    `    try {`,
    `      const result = cp.spawnSync(CHAINED, { shell: true, input: raw, encoding: 'utf8', timeout: 3500 });`,
    `      if (result.stdout) process.stdout.write(result.stdout);`,
    `    } catch {}`,
    `  }`,
    `});`
  ].join('\n')
}

/**
 * 构造给 Antigravity CLI settings.json 使用的桥接启动命令，规避 Windows cmd /c 剥离首尾引号。
 * @param launcher 桥接启动器绝对路径。
 * @returns 写入 statusLine.command 的命令字符串。
 */
function buildSettingsCommand(launcher: string): string {
  // Windows 下前缀 call 避免 cmd /c 剥离包含空格路径的首尾双引号。
  return process.platform === 'win32' ? `call "${launcher}"` : `"${launcher}"`
}

/**
 * 安装或更新只读 statusLine 桥接脚本，并保留用户原有的自定义 statusLine 以便卸载时无损恢复。
 * @param cliConfigDir Antigravity CLI 配置目录。
 * @param runtimeExecutable 宿主 Electron/Node 可执行文件。
 * @returns 无返回值。
 * @throws 配置文件读写失败时抛错。
 */
function ensureStatusLineBridge(cliConfigDir: string, runtimeExecutable: string): void {
  const settingsFile = join(cliConfigDir, 'settings.json')
  const settings = readSmallJson(settingsFile) ?? {}
  const launcher = bridgeLauncherPath()
  const script = bridgeScriptPath()
  const bridgeCommand = buildSettingsCommand(launcher)
  const existingStatusLine = settings.statusLine
  const existingRecord = record(existingStatusLine)
  const existingCommand =
    typeof existingRecord.command === 'string' ? existingRecord.command.trim() : ''
  const alreadyOurs = existingCommand === bridgeCommand || existingCommand.includes(BRIDGE_MARKER)

  let meta = readSmallJson(bridgeMetaPath()) as StoredStatusLine | null
  if (!alreadyOurs) {
    // 仅在首次接管或外部修改过 statusLine 时更新备份，避免二次覆盖丢掉原始配置。
    meta = {
      hadPrevious: existingStatusLine !== undefined,
      previous: existingStatusLine,
      bridgeCommand
    }
    writePrivateAtomic(bridgeMetaPath(), JSON.stringify(meta, null, 2))
  }

  const chainedCommand =
    meta?.hadPrevious && typeof record(meta.previous).command === 'string'
      ? String(record(meta.previous).command)
      : undefined

  writePrivateAtomic(script, buildBridgeScript(snapshotPath(), chainedCommand))

  if (process.platform === 'win32') {
    const bat = [
      '@echo off',
      'setlocal',
      'set "ELECTRON_RUN_AS_NODE=1"',
      `"${runtimeExecutable}" "${script}"`
    ].join('\r\n')
    writePrivateAtomic(launcher, bat + '\r\n', 0o700)
  } else {
    const sh = ['#!/bin/sh', `ELECTRON_RUN_AS_NODE=1 exec "${runtimeExecutable}" "${script}"`].join(
      '\n'
    )
    writePrivateAtomic(launcher, sh + '\n', 0o700)
  }

  const nextStatusLine: Record<string, unknown> = {
    type: 'command',
    command: bridgeCommand,
    stack_with_default: chainedCommand ? Boolean(record(meta?.previous).stack_with_default) : true
  }
  const nextSettings = { ...settings, statusLine: nextStatusLine }
  writePrivateAtomic(settingsFile, JSON.stringify(nextSettings, null, 2) + '\n')
}

/**
 * 卸载 CAI.Tools 写入的 statusLine 桥接配置，并恢复用户先前配置。
 * @param cliConfigDir Antigravity CLI 配置目录。
 * @returns 无返回值。
 */
function removeStatusLineBridge(cliConfigDir: string): void {
  const settingsFile = join(cliConfigDir, 'settings.json')
  const settings = readSmallJson(settingsFile)
  const meta = readSmallJson(bridgeMetaPath()) as StoredStatusLine | null

  if (settings) {
    const currentCommand =
      typeof record(settings.statusLine).command === 'string'
        ? String(record(settings.statusLine).command)
        : ''
    if (currentCommand.includes(BRIDGE_MARKER)) {
      const next = { ...settings }
      if (meta?.hadPrevious && meta.previous !== undefined) {
        next.statusLine = meta.previous
      } else {
        delete next.statusLine
      }
      try {
        writePrivateAtomic(settingsFile, JSON.stringify(next, null, 2) + '\n')
      } catch {
        // 设置文件只读或已移除时不阻断本地清理。
      }
    }
  }
  rmSync(bridgeDirectory(), { recursive: true, force: true })
}

/**
 * 选择一个已在 Antigravity CLI trustedWorkspaces 列表中的现有目录，避免启动时阻塞在信任提示。
 * @param cliConfigDir Antigravity CLI 配置目录。
 * @returns 适合作为 agy 启动工作目录的绝对路径。
 */
function chooseTrustedWorkDir(cliConfigDir: string): string {
  const settings = readSmallJson(join(cliConfigDir, 'settings.json'))
  const workspaces = settings?.trustedWorkspaces
  if (Array.isArray(workspaces)) {
    for (const candidate of workspaces) {
      if (typeof candidate === 'string' && isAbsolute(candidate)) {
        try {
          if (statSync(candidate).isDirectory()) return resolve(candidate)
        } catch {
          // 跳过已删除的历史工作区。
        }
      }
    }
  }
  return getZToolsRoot()
}

/**
 * 读取本地已脱敏的 Antigravity 额度快照。
 * @returns 规范化的快照对象，缺失或无效时返回 null。
 */
function readQuotaSnapshot(): QuotaSnapshot | null {
  const raw = readSmallJson(snapshotPath())
  if (!raw || typeof raw.checkedAt !== 'number' || !Number.isSafeInteger(raw.checkedAt)) return null
  return {
    checkedAt: raw.checkedAt,
    agentState: typeof raw.agentState === 'string' ? raw.agentState : null,
    planTier: typeof raw.planTier === 'string' ? raw.planTier : null,
    quota:
      raw.quota && typeof raw.quota === 'object' && !Array.isArray(raw.quota)
        ? (raw.quota as Record<string, unknown>)
        : null
  }
}

/**
 * 构造在 Windows 隐藏 ConPTY 中短暂运行 agy.exe 并在收到新额度快照后立即退出的脚本。
 * @param executable agy.exe 绝对路径。
 * @param workDir 启动工作目录。
 * @param snapshotFile 桥接快照文件路径。
 * @param startedAt 本次刷新起始毫秒时间戳。
 * @param timeoutMs 最大等待毫秒数。
 * @returns PowerShell 脚本源码。
 */
function buildWindowsConPtyScript(
  executable: string,
  workDir: string,
  snapshotFile: string,
  startedAt: number,
  timeoutMs: number
): string {
  return String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class CaiAgyConPty {
    [StructLayout(LayoutKind.Sequential)]
    struct COORD { public short X; public short Y; }
    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void ClosePseudoConsole(IntPtr hPC);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    public static void Run(string exe, string workDir, string snapshotFile, long startedAt, int timeoutMs) {
        var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf<SECURITY_ATTRIBUTES>(), bInheritHandle = false };
        SafeFileHandle inRead, inWrite, outRead, outWrite;
        if (!CreatePipe(out inRead, out inWrite, ref sa, 0)) throw new Exception("CreatePipe in failed");
        if (!CreatePipe(out outRead, out outWrite, ref sa, 0)) throw new Exception("CreatePipe out failed");

        IntPtr hPC = IntPtr.Zero;
        IntPtr attrList = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        try {
            int hr = CreatePseudoConsole(new COORD { X = 120, Y = 30 }, inRead, outWrite, 0, out hPC);
            if (hr != 0) throw new Exception("CreatePseudoConsole failed");
            IntPtr lpSize = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
            attrList = Marshal.AllocHGlobal(lpSize);
            if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize)) throw new Exception("InitAttr failed");
            if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)0x00020016, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
                throw new Exception("UpdateAttr failed");

            var si = new STARTUPINFOEX();
            si.StartupInfo.cb = Marshal.SizeOf<STARTUPINFOEX>();
            si.StartupInfo.dwFlags = 0x00000100;
            si.lpAttributeList = attrList;
            var cmd = new StringBuilder("\"" + exe + "\"");
            if (!CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x00080000, IntPtr.Zero, workDir, ref si, out pi))
                throw new Exception("CreateProcessW failed");
            inRead.Dispose();
            outWrite.Dispose();

            var outStream = new FileStream(outRead, FileAccess.Read);
            var inStream = new FileStream(inWrite, FileAccess.Write);
            System.Threading.Tasks.Task.Run(() => {
                byte[] buf = new byte[4096];
                try {
                    int n;
                    while ((n = outStream.Read(buf, 0, buf.Length)) > 0) {
                        var chunk = Encoding.UTF8.GetString(buf, 0, n);
                        if (chunk.Contains("\x1b[6n")) {
                            byte[] r = Encoding.ASCII.GetBytes("\x1b[1;1R");
                            inStream.Write(r, 0, r.Length);
                            inStream.Flush();
                        }
                        if (chunk.Contains("\x1b]11;?")) {
                            byte[] r = Encoding.ASCII.GetBytes("\x1b]11;rgb:0000/0000/0000\x07");
                            inStream.Write(r, 0, r.Length);
                            inStream.Flush();
                        }
                    }
                } catch {}
            });

            var sw = System.Diagnostics.Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs) {
                try {
                    if (File.Exists(snapshotFile)) {
                        var text = File.ReadAllText(snapshotFile);
                        var m = System.Text.RegularExpressions.Regex.Match(text, "\"checkedAt\":(\\d+)");
                        if (m.Success && long.Parse(m.Groups[1].Value) >= startedAt && text.Contains("\"quota\":{") && !text.Contains("\"quota\":{}")) {
                            break;
                        }
                    }
                } catch {}
                uint code;
                if (GetExitCodeProcess(pi.hProcess, out code) && code != 259) break;
                System.Threading.Thread.Sleep(200);
            }
        } finally {
            if (pi.hProcess != IntPtr.Zero) {
                TerminateProcess(pi.hProcess, 0);
                CloseHandle(pi.hProcess);
            }
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (attrList != IntPtr.Zero) {
                DeleteProcThreadAttributeList(attrList);
                Marshal.FreeHGlobal(attrList);
            }
            if (hPC != IntPtr.Zero) ClosePseudoConsole(hPC);
            inWrite.Dispose();
            outRead.Dispose();
        }
    }
}
"@
[CaiAgyConPty]::Run(${JSON.stringify(executable)}, ${JSON.stringify(workDir)}, ${JSON.stringify(snapshotFile)}, ${startedAt}, ${timeoutMs})
`
}

/**
 * 在 Windows 隐藏 ConPTY 中启动 agy.exe 以触发官方 statusLine 刷新，不发送任何对话 Prompt。
 * @param executable agy.exe 绝对路径。
 * @param workDir 可信工作目录。
 * @param snapshotFile 桥接快照文件路径。
 * @param startedAt 本轮刷新开始毫秒时间戳。
 * @param signal 调用方取消信号。
 * @returns 刷新结束或超时的 Promise。
 * @throws 平台不支持、子进程失败或操作被取消时抛错。
 */
async function runHiddenAgyRefresh(
  executable: string,
  workDir: string,
  snapshotFile: string,
  startedAt: number,
  signal: AbortSignal
): Promise<void> {
  if (process.platform !== 'win32') return
  signal.throwIfAborted()

  const powershell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const script = buildWindowsConPtyScript(
    executable,
    workDir,
    snapshotFile,
    startedAt,
    QUERY_TIMEOUT_MS
  )
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(QUERY_TIMEOUT_MS + 5_000)])

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(
      powershell,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64')
      ],
      {
        cwd: workDir,
        windowsHide: true,
        stdio: 'ignore',
        signal: deadline
      }
    )
    child.once('error', rejectPromise)
    child.once('close', (code) => {
      if (code === 0) resolvePromise()
      else rejectPromise(new Error('Antigravity CLI 刷新未正常退出'))
    })
  })
}

/**
 * 读取并投影本地最新的 Antigravity 额度快照（供被动同步或查询结束后读取）。
 * @returns 可直接展示的状态，尚无有效额度数据时返回 null。
 */
export function readCachedAntigravityQuota(): AgentQuotaState | null {
  const snapshot = readQuotaSnapshot()
  if (!snapshot?.quota) return null
  const metrics = mapAntigravityQuota(snapshot.quota, snapshot.checkedAt)
  if (!metrics.length) return null
  return {
    status: 'ready',
    reading: { checkedAt: snapshot.checkedAt, metrics }
  }
}

/**
 * 创建 Antigravity 额度适配器：结合官方 agy CLI statusLine 桥接与按需静默 ConPTY 刷新。
 * @param deps 可为测试替换的 CLI 发现、刷新与配置路径依赖。
 * @returns 支持连接、主动刷新及无损移除桥接的适配器。
 */
export function createAntigravityQuotaAdapter(
  deps: AntigravityDependencies
): AgentQuotaAdapter & { disconnect(): void } {
  /**
   * 卸载只读 statusLine 桥接并恢复用户原有的 Antigravity CLI 配置。
   * @returns 无返回值。
   */
  function disconnect(): void {
    removeStatusLineBridge(deps.cliConfigDir())
  }

  /**
   * 确保只读桥接就绪并通过官方 agy CLI 刷新实时模型配额。
   * @param signal 当前操作的取消信号。
   * @returns 最新的额度状态或明确的先决条件提示。
   * @throws 用户取消操作时抛错。
   */
  async function refresh(signal: AbortSignal): Promise<AgentQuotaState> {
    signal.throwIfAborted()
    const executable = await deps.findCli()
    signal.throwIfAborted()
    if (!executable) {
      return {
        status: 'prerequisite',
        reading: null,
        message: '请先安装 Antigravity CLI（agy）并在终端运行一次完成登录。'
      }
    }

    const cliConfigDir = deps.cliConfigDir()
    try {
      ensureStatusLineBridge(cliConfigDir, deps.runtimeExecutable())
    } catch {
      return {
        status: 'unavailable',
        reading: null,
        message: '无法写入 Antigravity CLI 的只读 statusLine 桥接配置。'
      }
    }

    const workDir = chooseTrustedWorkDir(cliConfigDir)
    const startedAt = Date.now()
    try {
      await deps.runRefresh(executable, workDir, snapshotPath(), startedAt, signal)
      signal.throwIfAborted()
    } catch {
      signal.throwIfAborted()
      // 主动刷新遇到瞬时异常时，如本地已有被动快照则继续回显以免空白。
      const cached = readCachedAntigravityQuota()
      if (cached) return cached
      return {
        status: 'unavailable',
        reading: null,
        message: '暂时无法读取 Antigravity 额度，请确认已在终端运行 agy 完成登录后重试。'
      }
    }

    const snapshot = readQuotaSnapshot()
    if (snapshot?.quota && snapshot.checkedAt >= startedAt) {
      const metrics = mapAntigravityQuota(snapshot.quota, snapshot.checkedAt)
      if (metrics.length > 0) {
        return {
          status: 'ready',
          reading: { checkedAt: snapshot.checkedAt, metrics }
        }
      }
    }

    if (snapshot?.agentState === 'authenticating') {
      return {
        status: 'sign-in-required',
        reading: null,
        message: 'Antigravity CLI 尚未登录，请先在终端运行 agy 完成账号登录。'
      }
    }

    const cached = readCachedAntigravityQuota()
    if (cached) return cached

    return {
      status: 'unavailable',
      reading: null,
      message: '未收到 Antigravity 额度更新，请在终端打开一次 agy 后重试。'
    }
  }

  return {
    connect: refresh,
    refresh,
    disconnect
  }
}

export const antigravityQuotaAdapter = createAntigravityQuotaAdapter({
  findCli: findAntigravityCli,
  runRefresh: runHiddenAgyRefresh,
  cliConfigDir: () => join(homedir(), '.gemini', 'antigravity-cli'),
  runtimeExecutable: () => (existsSync(process.execPath) ? process.execPath : 'node')
})
