import { execFile } from 'node:child_process'
import { access, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * 读取 Windows 当前用户的注册值，识别桌面程序启动后新增的命令路径。
 * @param key 已知的用户注册项。
 * @param value 要查询的值名称。
 * @returns 注册的数据，缺失或读取失败时为空。
 */
export async function readWindowsUserPath(
  key: 'Environment' | 'Software\\DeepSeekHarness\\Command',
  value: 'Path' | 'Directory'
): Promise<string | undefined> {
  if (process.platform !== 'win32' || process.env.ZTOOLS_E2E === '1') return undefined
  try {
    const { stdout } = await run(
      join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      ),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); (Get-ItemProperty -LiteralPath 'HKCU:\\${key}' -Name '${value}' -ErrorAction SilentlyContinue).'${value}'`
      ],
      { timeout: 10_000, maxBuffer: 128 * 1024, windowsHide: true }
    )
    return stdout.trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * 解析当前进程和 Windows 用户 PATH 中的绝对目录。
 * @param paths 要合并的命令目录列表。
 * @returns 去重后可用于定位已知可执行文件的目录。
 */
export function absoluteCliDirectories(...paths: Array<string | undefined>): string[] {
  return [
    ...new Set(
      paths
        .flatMap((path) => (path ?? '').split(delimiter))
        .map((entry) =>
          entry
            .trim()
            .replace(/^"(.*)"$/, '$1')
            .replace(/%([^%]+)%/g, (match, name: string) =>
              process.platform === 'win32' ? (process.env[name] ?? match) : match
            )
        )
        .filter(isAbsolute)
    )
  ]
}

/**
 * 查找已知路径中的第一个可执行文件。
 * @param filenames 已按优先级排好的绝对路径。
 * @returns 本机可执行文件，找不到时为空。
 */
export async function firstExecutable(filenames: string[]): Promise<string | undefined> {
  for (const filename of filenames) {
    if (!isAbsolute(filename)) continue
    try {
      if (!(await stat(filename)).isFile()) continue
      await access(filename, constants.X_OK)
      return filename
    } catch {
      // 跳过失效的路径，继续检查下一个候选。
    }
  }
  return undefined
}
