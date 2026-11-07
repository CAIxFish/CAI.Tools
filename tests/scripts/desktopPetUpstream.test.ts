import { afterEach, describe, expect, it, vi } from 'vitest'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Dirent } from 'node:fs'
import { tryCreateReadableDirLink } from '../helpers/portableDirLink'
import {
  buildFromSnapshot,
  containedPath,
  pathProbe,
  portablePath,
  sha256,
  verifySnapshot
} from '../../scripts/lib/desktopPetUpstream.mjs'
import { importCandidate, reviewCandidate } from '../../scripts/update-dsh-pet.mjs'

const owners: string[] = []
const patch =
  'diff --git a/config.txt b/config.txt\n--- a/config.txt\n+++ b/config.txt\n@@ -1,2 +1,2 @@\n-original\n+patched\n context\n'

afterEach(async () => {
  vi.restoreAllMocks()
  for (const owner of owners.splice(0)) {
    if (
      !resolve(owner).startsWith(resolve('test-results') + '\\') &&
      !resolve(owner).startsWith(resolve('test-results') + '/')
    )
      throw new Error('Unsafe fixture cleanup')
    // junction 递归删除会偶发 ENOTEMPTY，用重试把该瞬时失败排除在夹具之外。
    await rm(owner, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

/**
 * 创建带旧产物和真实标准补丁的隔离快照。
 * @returns 项目根、来源锁和旧输出目录。
 */
async function fixture() {
  await mkdir('test-results', { recursive: true })
  const root = await mkdtemp(resolve('test-results/upstream-'))
  owners.push(root)
  const vendor = join(root, 'vendor/dsh-pet'),
    output = join(root, 'resources/dsh-pet')
  await mkdir(vendor, { recursive: true })
  await mkdir(output, { recursive: true })
  await mkdir(join(root, 'patches/dsh-pet'), { recursive: true })
  await writeFile(join(vendor, 'config.txt'), 'original\ncontext\n')
  await writeFile(join(vendor, 'package.json'), '{}')
  await writeFile(join(root, 'patches/dsh-pet/0001.patch'), patch)
  await writeFile(join(output, 'stale.txt'), 'previous generation')
  const files = []
  for (const file of ['config.txt', 'package.json']) {
    const bytes = await readFile(join(vendor, file))
    files.push({
      file,
      snapshotPath: file,
      upstreamPath: file,
      bytes: bytes.length,
      sha256: sha256(bytes)
    })
  }
  const lock = {
    schemaVersion: 1,
    source: { revision: 'a'.repeat(40) },
    files,
    metadata: [],
    patches: [{ file: 'patches/dsh-pet/0001.patch', sha256: sha256(patch) }],
    patchedFiles: [{ file: 'config.txt', sha256: sha256('patched\ncontext\n') }]
  }
  await writeFile(join(root, 'vendor/dsh-pet.lock.json'), JSON.stringify(lock))
  return { root, vendor, output, lock }
}

/**
 * 保存故障注入后的测试锁，不修改真实来源。
 * @param root 夹具根目录。
 * @param lock 修改后的夹具锁。
 * @returns 写入完成的 Promise。
 */
async function saveLock(root: string, lock: unknown) {
  await writeFile(join(root, 'vendor/dsh-pet.lock.json'), JSON.stringify(lock))
}

describe('replayable desktop pet source generations', () => {
  it('compares raw candidates with original digests and does not inherit snapshot transformations', /**
   * 验证候选比较使用原始来源而非本地格式化结果。
   * @returns {Promise<void>} 断言完成的 Promise。
   */ async () => {
    const f = await fixture()
    const candidate = join(f.root, 'candidate')
    await cp(f.vendor, candidate, { recursive: true })
    await writeFile(join(candidate, 'config.txt'), 'raw upstream')
    const lock = {
      ...f.lock,
      source: {
        ...f.lock.source,
        snapshotTransformation: {
          kind: 'prettier',
          version: '3.7.4',
          config: {},
          configSha256: 'b'.repeat(64),
          originalEvidenceCommit: 'c'.repeat(40)
        }
      },
      files: f.lock.files.map(
        /**
         * 创建原始字节不同于当前快照的来源记录。
         * @param file 夹具文件记录。
         * @returns 带原始摘要的记录。
         */ (file) => ({
          ...file,
          originalBytes: file.file === 'config.txt' ? 12 : file.bytes,
          originalSha256: file.file === 'config.txt' ? sha256('raw upstream') : file.sha256
        })
      )
    }
    await saveLock(f.root, lock)
    const review = await reviewCandidate(f.root, candidate, 'b'.repeat(40))
    expect(review.diff.modified).toEqual([])
    expect(review.source).not.toHaveProperty('snapshotTransformation')
  })
  it('requires original provenance on every transformed file and still rejects current byte drift', /**
   * 验证转换来源完整性与当前字节漂移均受到校验。
   * @returns {Promise<void>} 断言完成的 Promise。
   */ async () => {
    const f = await fixture()
    const lock = {
      ...f.lock,
      source: {
        ...f.lock.source,
        snapshotTransformation: {
          kind: 'prettier',
          version: '3.7.4',
          config: {},
          configSha256: 'b'.repeat(64),
          originalEvidenceCommit: 'c'.repeat(40)
        }
      },
      files: f.lock.files.map(
        /**
         * 为夹具添加原始来源字段。
         * @param file 夹具文件记录。
         * @returns 带原始摘要的记录。
         */ (file) => ({
          ...file,
          originalBytes: file.bytes,
          originalSha256: file.sha256
        })
      )
    }
    await expect(verifySnapshot(f.root, lock)).resolves.toBeUndefined()
    lock.files[0].originalSha256 = 'invalid'
    await expect(verifySnapshot(f.root, lock)).rejects.toThrow('transformation provenance')
    lock.files[0].originalSha256 = f.lock.files[0].sha256
    await writeFile(join(f.vendor, 'config.txt'), 'unrecorded change')
    await expect(verifySnapshot(f.root, lock)).rejects.toThrow('Digest mismatch')
  })
  it('actually applies patches in a nested checkout and replaces stale outputs', async () => {
    const f = await fixture()
    await buildFromSnapshot(f.root, async (source: string, staging: string) => {
      expect(await readFile(join(source, 'config.txt'), 'utf8')).toBe('patched\ncontext\n')
      await cp(join(source, 'config.txt'), join(staging, 'new.txt'))
    })
    expect(await readdir(f.output)).toEqual(['new.txt'])
    expect(await readFile(join(f.output, 'new.txt'), 'utf8')).toBe('patched\ncontext\n')
    expect(await readdir(join(f.root, 'resources'))).toEqual(['dsh-pet'])
  })
  it('refuses drifted originals before invoking the compiler', async () => {
    const f = await fixture(),
      compile = vi.fn()
    await writeFile(join(f.vendor, 'config.txt'), 'drift')
    await expect(buildFromSnapshot(f.root, compile)).rejects.toThrow('Digest mismatch')
    expect(compile).not.toHaveBeenCalled()
    expect(await readdir(f.output)).toEqual(['stale.txt'])
  })
  it('rejects extra source files instead of silently packaging them', async () => {
    const f = await fixture()
    await writeFile(join(f.vendor, 'unreviewed.js'), 'throw Error()')
    await expect(verifySnapshot(f.root, f.lock)).rejects.toThrow('inventory')
  })
  it('checks exact patched bytes before compilation', async () => {
    const f = await fixture(),
      compile = vi.fn()
    f.lock.patchedFiles[0].sha256 = sha256('wrong expected bytes')
    await saveLock(f.root, f.lock)
    await expect(buildFromSnapshot(f.root, compile)).rejects.toThrow('Digest mismatch')
    expect(compile).not.toHaveBeenCalled()
  })
  it('stops on a real patch conflict and keeps the previous resource generation', async () => {
    const f = await fixture(),
      conflict = patch.replace('-original', '-different-context')
    await writeFile(join(f.root, 'patches/dsh-pet/0001.patch'), conflict)
    f.lock.patches[0].sha256 = sha256(conflict)
    await saveLock(f.root, f.lock)
    await expect(buildFromSnapshot(f.root, vi.fn())).rejects.toThrow()
    expect(await readFile(join(f.output, 'stale.txt'), 'utf8')).toBe('previous generation')
  })
  it('keeps the complete previous generation after compilation fails with partial staging', async () => {
    const f = await fixture()
    await expect(
      buildFromSnapshot(f.root, async (_source: string, staging: string) => {
        await writeFile(join(staging, 'partial.txt'), 'incomplete')
        throw new Error('simulated bundle failure')
      })
    ).rejects.toThrow('simulated bundle failure')
    expect(await readdir(f.output)).toEqual(['stale.txt'])
    expect(await readdir(join(f.root, 'resources'))).toEqual(['dsh-pet'])
  })
  it.each(['../outside.txt', 'C:/outside.txt', 'nested\\outside.txt', 'con.txt', 'trailing.'])(
    'rejects unsafe replay path %s',
    async (path) => {
      const f = await fixture(),
        unsafe = patch.replaceAll('config.txt', path)
      await writeFile(join(f.root, 'patches/dsh-pet/0001.patch'), unsafe)
      f.lock.patches[0].sha256 = sha256(unsafe)
      await saveLock(f.root, f.lock)
      await expect(buildFromSnapshot(f.root, vi.fn())).rejects.toThrow(/Unsafe|outside snapshot/)
    }
  )
  it('rejects links whose lstat cannot be trusted, before touching their outside target', async () => {
    const f = await fixture(),
      outside = join(f.root, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'keep.txt'), 'keep')
    await rm(f.output, { recursive: true })
    const normalized = (value: string): string => resolve(value).toLowerCase(),
      realLstat = pathProbe.lstat,
      realReaddir = pathProbe.readdir
    // 注入 Windows 过滤驱动下的真实故障状态：输出目录项在列，lstat 却报 ENOENT。
    vi.spyOn(pathProbe, 'lstat').mockImplementation(async (target: string) => {
      if (normalized(target) === normalized(f.output))
        throw Object.assign(new Error('simulated ENOENT'), { code: 'ENOENT' })
      return realLstat(target)
    })
    vi.spyOn(pathProbe, 'readdir').mockImplementation(async (target: string, options?: unknown) => {
      if (normalized(target) === normalized(join(f.root, 'resources')))
        return [{ name: 'dsh-pet', isSymbolicLink: () => true }] as unknown as Dirent[]
      return realReaddir(target, options as never)
    })
    await expect(buildFromSnapshot(f.root, vi.fn())).rejects.toThrow(/Symbolic link|inspectable/)
    expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('keep')
    vi.restoreAllMocks()
    // 合法缺失路径仍必须可用：父目录枚举能独立证明缺失时不做拒绝。
    expect(await containedPath(f.root, 'resources/missing/nested.json')).toBe(
      join(await realpath(f.root), 'resources/missing/nested.json')
    )
    // 真实目录链接：可读时按链接拒绝，不可读时按不可检查拒绝，但绝不能触碰外部目标。
    await tryCreateReadableDirLink(outside, f.output, 500)
    await expect(buildFromSnapshot(f.root, vi.fn())).rejects.toThrow(/Symbolic link|inspectable/)
    expect(await readFile(join(outside, 'keep.txt'), 'utf8')).toBe('keep')
  })
  it('builds a fresh generation when the output directory is proven missing', async () => {
    const f = await fixture()
    await rm(f.output, { recursive: true })
    // 首次构建属于合法缺失，不能因为 fail-closed 路径检查而误拒。
    await expect(
      buildFromSnapshot(f.root, async (_source: string, staging: string) => {
        await writeFile(join(staging, 'built.txt'), 'built')
      })
    ).resolves.toBeTruthy()
    expect(await readFile(join(f.output, 'built.txt'), 'utf8')).toBe('built')
  })
  it.each([
    '../escape',
    '/absolute',
    'C:/absolute',
    'a/../../b',
    'a\\b',
    'a:b',
    'NUL',
    'a/COM1.txt',
    'a//b',
    'a./b'
  ])('rejects portable path %s', (path) => {
    expect(() => portablePath(path)).toThrow('Unsafe')
  })
})

describe('explicit local upstream candidate staging', () => {
  it('reports byte changes and stages inert candidates without activating them', async () => {
    const f = await fixture(),
      candidate = join(f.root, 'candidate')
    await cp(f.vendor, candidate, { recursive: true })
    await writeFile(
      join(candidate, 'package.json'),
      '{"scripts":{"postinstall":"invalid-executable-do-not-run"}}'
    )
    await rm(join(candidate, 'config.txt'))
    await writeFile(join(candidate, 'added.txt'), 'new source')
    const baseline = await readFile(join(f.root, 'vendor/dsh-pet.lock.json'), 'utf8'),
      review = await reviewCandidate(f.root, candidate, 'b'.repeat(40))
    expect(review.diff.added.map((r: { file: string }) => r.file)).toEqual(['added.txt'])
    expect(review.diff.removed.map((r: { file: string }) => r.file)).toEqual(['config.txt'])
    expect(review.diff.modified.map((r: { file: string }) => r.file)).toEqual(['package.json'])
    expect(review.revisionEvidence).toContain('not verified')
    const staged = await importCandidate(f.root, candidate, review)
    expect(await readFile(join(staged, 'source/added.txt'), 'utf8')).toBe('new source')
    expect(await readFile(join(f.root, 'vendor/dsh-pet.lock.json'), 'utf8')).toBe(baseline)
    expect(await readFile(join(f.vendor, 'config.txt'), 'utf8')).toBe('original\ncontext\n')
  })
  it('rejects short revisions and candidate changes after review', async () => {
    const f = await fixture(),
      candidate = join(f.root, 'candidate')
    await cp(f.vendor, candidate, { recursive: true })
    await expect(reviewCandidate(f.root, candidate, 'abc1234')).rejects.toThrow('40-character')
    const review = await reviewCandidate(f.root, candidate, 'b'.repeat(40))
    await writeFile(join(candidate, 'config.txt'), 'changed after review')
    await expect(importCandidate(f.root, candidate, review)).rejects.toThrow(
      'changed during import'
    )
    expect(await readdir(join(f.root, 'patches/dsh-pet/candidates'))).toEqual([])
  })
})
