import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import {
  buildEncryptedFileVaultItemInput,
  getFileOutputSuggestion,
  transformVaultFile,
  validateFilePassword
} from '../../src/main/core/passwordVault/fileEncryption'

const PASSWORD = '本地验收独立文件密码 Fixture'

it('round trips binary and empty files independently of the vault or original filename' /**
 * Validate the binary format with two separately selected output paths.
 * @returns Completion of both round trips.
 */, async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'cai-file-encryption-'))
  const signal = new AbortController().signal
  try {
    for (const [index, original] of [Buffer.alloc(0), Buffer.alloc(200_000, 0xf3)].entries()) {
      const source = path.join(folder, `source-${index}.bin`)
      const encrypted = path.join(folder, `renamed-${index}.cai-enc`)
      const restored = path.join(folder, `restored-${index}.bin`)
      await writeFile(source, original)
      await transformVaultFile('encrypt', source, encrypted, PASSWORD, signal)
      expect(await readFile(source)).toEqual(original)
      expect((await readFile(encrypted)).equals(original)).toBe(false)
      await transformVaultFile('decrypt', encrypted, restored, PASSWORD, signal)
      expect(await readFile(restored)).toEqual(original)
    }
    expect((await readdir(folder)).sort()).toEqual([
      'renamed-0.cai-enc',
      'renamed-1.cai-enc',
      'restored-0.bin',
      'restored-1.bin',
      'source-0.bin',
      'source-1.bin'
    ])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}, 20_000)

it('rejects a wrong password, tampering and overwrites without leaving output or temporary files' /**
 * Verify that the final user-selected path appears only for valid results.
 * @returns Completion of the failure cases.
 */, async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'cai-file-invalid-'))
  const source = path.join(folder, 'private.txt')
  const encrypted = source + '.cai-enc'
  const restored = path.join(folder, 'restored.txt')
  const signal = new AbortController().signal
  try {
    await writeFile(source, 'fixture')
    await transformVaultFile('encrypt', source, encrypted, PASSWORD, signal)
    await expect(
      transformVaultFile('decrypt', encrypted, restored, 'invalid', signal)
    ).rejects.toMatchObject({ code: 'FILE_AUTH_FAILED' })
    const altered = await readFile(encrypted)
    altered[altered.length - 17] ^= 0xff
    await writeFile(encrypted, altered)
    await expect(
      transformVaultFile('decrypt', encrypted, restored, PASSWORD, signal)
    ).rejects.toMatchObject({ code: 'FILE_AUTH_FAILED' })
    await expect(
      transformVaultFile('decrypt', encrypted, source, PASSWORD, signal)
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })
    await expect(
      transformVaultFile('encrypt', source, restored, PASSWORD, AbortSignal.abort())
    ).rejects.toMatchObject({ code: 'FILE_CANCELLED' })
    expect(await readFile(source, 'utf8')).toBe('fixture')
    expect((await readdir(folder)).sort()).toEqual(['private.txt', 'private.txt.cai-enc'])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}, 20_000)

it('requires a separate confirmed password and suggests a safe ordinary filename' /**
 * Check the user-facing input and naming rules.
 * @returns No value.
 */, () => {
  expect(() => validateFilePassword('encrypt', PASSWORD, 'wrong')).toThrow('不一致')
  expect(() => validateFilePassword('encrypt', 'short', 'short')).toThrow('12 个字符')
  expect(validateFilePassword('decrypt', ` ${PASSWORD} `)).toBe(` ${PASSWORD} `)
  expect(getFileOutputSuggestion('decrypt', 'orders.csv.cai-enc')).toBe('orders.csv')
  expect(getFileOutputSuggestion('decrypt', '..cai-enc')).toBe('..cai-enc.decrypted')
})

it('builds a vault item payload with basenames only, verbatim password, and safe title truncation' /**
 * Verify that auto-created vault items exclude full directory paths and keep passwords intact.
 * @returns No value.
 */, () => {
  const secret = '  auto-secret-key!  '
  const item = buildEncryptedFileVaultItemInput(
    'C:\\secret\\dir\\report.pdf',
    '/Users/alice/out/report.pdf.cai-enc',
    secret
  )
  expect(item).toEqual({
    title: '文件加密：report.pdf.cai-enc',
    username: '',
    password: secret,
    url: '',
    category: 'api-key',
    tags: ['文件加密'],
    notes: '源文件：report.pdf\n加密文件：report.pdf.cai-enc',
    favorite: false
  })

  // 超长文件名与代理对字符截断后不得超过 120 个 UTF-16 码元，且不得留下孤立代理项。
  const longTarget = '/tmp/' + '🔐'.repeat(80) + '.cai-enc'
  const longItem = buildEncryptedFileVaultItemInput('/tmp/source.bin', longTarget, 'Password123!')
  expect(longItem.title.length).toBeLessThanOrEqual(120)
  expect(longItem.title).not.toMatch(/[\uD800-\uDBFF]$/)
})
