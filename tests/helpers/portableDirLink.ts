import { lstat, symlink } from 'node:fs/promises'

/** Windows 用 junction（普通用户可创建），其他平台用普通目录符号链接。 */
export const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

/**
 * 创建目录链接并等待其可被 `lstat` 解析为符号链接。
 * Windows 上新建 reparse point 后短时间内可能被文件系统过滤驱动短暂拒绝（`ENOENT`），
 * 这里用有限轮询等待该瞬时状态结束，避免把环境抖动误当成产品放行链接。
 * @param target 链接目标绝对路径。
 * @param linkPath 链接自身绝对路径。
 * @param timeoutMs 等待链接可读的最长时间。
 * @returns 链接已可读返回 true；超时仍不可读返回 false。
 * @throws 创建链接失败或 `lstat` 返回非 `ENOENT` 错误时抛错。
 */
export async function tryCreateReadableDirLink(
  target: string,
  linkPath: string,
  timeoutMs = 3000
): Promise<boolean> {
  // 链接本身创建失败属于夹具错误，必须原样抛出，不能当成平台能力不足。
  await symlink(target, linkPath, DIR_LINK_TYPE)
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      if ((await lstat(linkPath)).isSymbolicLink()) return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    // 超时仍不可读时交由调用方按平台条件处理，避免无限等待。
    if (Date.now() >= deadline) return false
    await new Promise((done) => setTimeout(done, 50))
  }
}
