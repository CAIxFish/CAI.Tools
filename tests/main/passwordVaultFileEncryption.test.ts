import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import {
  buildEncryptedFileVaultItemInput,
  decryptVaultFileToMemory,
  encryptMemoryContentToNewVaultFile,
  encryptMemoryContentToVaultFile,
  getEncryptedCopyOutputSuggestion,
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

it('decrypts UTF-8 text and BOM strictly in memory and re-encrypts back atomically with a fresh header' /**
 * Verify memory-mode round trips leave zero plaintext/temp files and detect external changes or binary files.
 * @returns Completion of all memory-mode assertions.
 */, async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'cai-file-memory-'))
  const signal = new AbortController().signal
  try {
    // 1. UTF-8 中文 JSON 与 BOM 往返，检查零多余文件及 salt/IV 更新。
    const sourceText = path.join(folder, 'config.json')
    const encryptedText = path.join(folder, 'config.json.cai-enc')
    const initialJson = '{"env":"生产","secret":"abc123"}\n'
    await writeFile(
      sourceText,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(initialJson, 'utf8')])
    )
    await transformVaultFile('encrypt', sourceText, encryptedText, PASSWORD, signal)
    await rm(sourceText)

    const beforeBytes = await readFile(encryptedText)
    const opened = await decryptVaultFileToMemory(encryptedText, PASSWORD, signal)
    expect(opened.content).toBe(initialJson)
    expect(opened.hadBom).toBe(true)
    expect(await readdir(folder)).toEqual(['config.json.cai-enc'])

    const updatedJson = '{"env":"生产","secret":"rotated-999"}\n'
    const savedMeta = await encryptMemoryContentToVaultFile(
      encryptedText,
      updatedJson,
      PASSWORD,
      {
        hadBom: opened.hadBom,
        expectedSize: opened.initialSize,
        expectedMtimeMs: opened.initialMtimeMs
      },
      signal
    )
    expect(savedMeta.size).toBeGreaterThan(0)
    expect(await readdir(folder)).toEqual(['config.json.cai-enc'])

    const afterBytes = await readFile(encryptedText)
    // 每次回写都必须生成新的随机 salt + IV（文件头第 8..36 字节）。
    expect(afterBytes.subarray(8, 36).equals(beforeBytes.subarray(8, 36))).toBe(false)

    const reopened = await decryptVaultFileToMemory(encryptedText, PASSWORD, signal)
    expect(reopened.content).toBe(updatedJson)
    expect(reopened.hadBom).toBe(true)

    // 2. 空文件往返也应正常支持。
    const emptySource = path.join(folder, 'empty.txt')
    const emptyEncrypted = path.join(folder, 'empty.txt.cai-enc')
    await writeFile(emptySource, '')
    await transformVaultFile('encrypt', emptySource, emptyEncrypted, PASSWORD, signal)
    await rm(emptySource)
    const openedEmpty = await decryptVaultFileToMemory(emptyEncrypted, PASSWORD, signal)
    expect(openedEmpty.content).toBe('')
    await encryptMemoryContentToVaultFile(
      emptyEncrypted,
      'now non-empty',
      PASSWORD,
      {
        hadBom: openedEmpty.hadBom,
        expectedSize: openedEmpty.initialSize,
        expectedMtimeMs: openedEmpty.initialMtimeMs
      },
      signal
    )
    expect((await decryptVaultFileToMemory(emptyEncrypted, PASSWORD, signal)).content).toBe(
      'now non-empty'
    )

    // 3. 错误密码被拒绝，二进制文件（含 NUL 或非法 UTF-8）被拒绝进入内存文本编辑器。
    await expect(
      decryptVaultFileToMemory(encryptedText, 'wrong-password', signal)
    ).rejects.toMatchObject({
      code: 'FILE_AUTH_FAILED'
    })

    const binSource = path.join(folder, 'bin.dat')
    const binEncrypted = path.join(folder, 'bin.dat.cai-enc')
    await writeFile(binSource, Buffer.from([0x00, 0x01, 0xff, 0xfe]))
    await transformVaultFile('encrypt', binSource, binEncrypted, PASSWORD, signal)
    await rm(binSource)
    await expect(decryptVaultFileToMemory(binEncrypted, PASSWORD, signal)).rejects.toMatchObject({
      code: 'UNSUPPORTED_BINARY_FILE'
    })

    const badUtf8Source = path.join(folder, 'bad-utf8.txt')
    const badUtf8Encrypted = path.join(folder, 'bad-utf8.txt.cai-enc')
    await writeFile(badUtf8Source, Buffer.from([0xc3, 0x28]))
    await transformVaultFile('encrypt', badUtf8Source, badUtf8Encrypted, PASSWORD, signal)
    await rm(badUtf8Source)
    await expect(
      decryptVaultFileToMemory(badUtf8Encrypted, PASSWORD, signal)
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_BINARY_FILE'
    })

    // 4. 原文件在编辑期间被外部改写时拒绝覆盖并保留外部内容。
    await writeFile(encryptedText, Buffer.from('external-replacement'))
    await expect(
      encryptMemoryContentToVaultFile(
        encryptedText,
        'should-not-overwrite',
        PASSWORD,
        {
          hadBom: reopened.hadBom,
          expectedSize: reopened.initialSize,
          expectedMtimeMs: reopened.initialMtimeMs
        },
        signal
      )
    ).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    expect(await readFile(encryptedText, 'utf8')).toBe('external-replacement')

    // 5. 冲突后可通过另存为新加密文件保存内存修改，保留 BOM 且拒绝覆盖已存在目标。
    const suggestedCopy = getEncryptedCopyOutputSuggestion(encryptedText)
    expect(path.basename(suggestedCopy)).toBe('config.json.copy.cai-enc')
    await encryptMemoryContentToNewVaultFile(
      suggestedCopy,
      '{"env":"生产","secret":"saved-as-copy"}\n',
      PASSWORD,
      true,
      signal
    )
    const decryptedCopy = await decryptVaultFileToMemory(suggestedCopy, PASSWORD, signal)
    expect(decryptedCopy.content).toBe('{"env":"生产","secret":"saved-as-copy"}\n')
    expect(decryptedCopy.hadBom).toBe(true)
    await expect(
      encryptMemoryContentToNewVaultFile(suggestedCopy, 'duplicate', PASSWORD, false, signal)
    ).rejects.toMatchObject({ code: 'FILE_EXISTS' })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}, 20_000)
