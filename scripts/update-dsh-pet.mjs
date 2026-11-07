import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  containedPath,
  listFiles,
  removeOwned,
  sha256,
  verifySnapshot
} from './lib/desktopPetUpstream.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Compare raw upstream bytes with retained original digests without loading code or changing the snapshot.
 * @param {string} project Host project root.
 * @param {string} source Explicit local upstream package directory.
 * @param {string} revision Caller asserted full upstream revision.
 * @returns {Promise<object>} Complete byte manifest and added/removed/modified report.
 * @throws When source, revision or the active lock is invalid.
 */
export async function reviewCandidate(project, source, revision) {
  if (!/^[a-f0-9]{40}$/.test(revision))
    throw new Error('A full lowercase 40-character upstream revision is required')
  const lock = JSON.parse(
    await readFile(await containedPath(project, 'vendor/dsh-pet.lock.json'), 'utf8')
  )
  await verifySnapshot(project, lock)
  const files = []
  for (const file of await listFiles(source)) {
    const bytes = await readFile(await containedPath(source, file))
    files.push({ file, bytes: bytes.length, sha256: sha256(bytes) })
  }
  if (!files.some((file) => file.file === 'package.json'))
    throw new Error('Candidate must contain package.json')
  const original = new Map(
    lock.files
      .filter((file) => !file.supplemental)
      .map(
        /**
         * Select the original upstream baseline rather than its local formatting result.
         * @param {object} file Locked snapshot record.
         * @returns {Array} Original path and byte descriptor.
         */ (file) => [
          file.upstreamPath ?? file.file,
          {
            ...file,
            bytes: file.originalBytes ?? file.bytes,
            sha256: file.originalSha256 ?? file.sha256
          }
        ]
      )
  )
  const candidate = new Map(files.map((file) => [file.file, file]))
  // 候选是原始上游文件；旧快照的本地转换记录不属于候选来源证据。
  const { snapshotTransformation: _previousTransformation, ...sourceIdentity } = lock.source
  return {
    schemaVersion: 1,
    source: { ...sourceIdentity, revision },
    previousRevision: lock.source.revision,
    revisionEvidence: 'caller-supplied; local bytes reviewed, remote Git provenance not verified',
    supplementalFilesNotReviewed: lock.files
      .filter((file) => file.supplemental)
      .map((file) => file.repositoryPath),
    files,
    diff: {
      added: files.filter((file) => !original.has(file.file)),
      removed: [...original]
        .filter(([file]) => !candidate.has(file))
        .map(([file, record]) => ({ file, bytes: record.bytes, sha256: record.sha256 })),
      modified: files
        .filter((file) => original.has(file.file) && original.get(file.file).sha256 !== file.sha256)
        .map((file) => ({
          file: file.file,
          before: { bytes: original.get(file.file).bytes, sha256: original.get(file.file).sha256 },
          after: { bytes: file.bytes, sha256: file.sha256 }
        }))
    }
  }
}

/**
 * Stage reviewed bytes in a unique candidate folder, never activating or executing them.
 * @param {string} project Host project root.
 * @param {string} source Explicit local upstream package directory.
 * @param {object} review Byte manifest returned by reviewCandidate.
 * @returns {Promise<string>} Isolated candidate directory.
 * @throws When the source changes or staging fails; partial output is cleaned.
 */
export async function importCandidate(project, source, review) {
  if (!/^[a-f0-9]{40}$/.test(review.source?.revision)) throw new Error('Invalid candidate revision')
  const owner = await containedPath(project, 'patches/dsh-pet/candidates')
  await mkdir(owner, { recursive: true })
  const destination = await mkdtemp(join(owner, `${review.source.revision.slice(0, 12)}-`))
  try {
    const snapshot = join(destination, 'source')
    await mkdir(snapshot)
    for (const record of review.files) {
      const file = await containedPath(snapshot, record.file)
      await mkdir(dirname(file), { recursive: true })
      await cp(await containedPath(source, record.file), file)
      if (sha256(await readFile(file)) !== record.sha256)
        throw new Error(`Candidate changed during import: ${record.file}`)
    }
    if (
      JSON.stringify(await listFiles(source)) !==
      JSON.stringify(review.files.map((record) => record.file))
    )
      throw new Error('Candidate inventory changed during import')
    await writeFile(join(destination, 'review.json'), JSON.stringify(review, null, 2) + '\n')
    return destination
  } catch (error) {
    await removeOwned(owner, destination)
    throw error
  }
}

/**
 * Review or import an explicit local package without changing vendor or running upstream code.
 * @param {string[]} args --source, --revision and optional --import flags.
 * @returns {Promise<void>} Resolves after printing the byte report.
 * @throws When arguments or source files are invalid.
 */
export async function main(args = process.argv.slice(2)) {
  const options = {}
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    if (flag === '--import') options.import = true
    else if (
      ['--source', '--revision'].includes(flag) &&
      args[index + 1] &&
      !args[index + 1].startsWith('--')
    )
      options[flag.slice(2)] = args[++index]
    else throw new Error(`Unknown or incomplete argument: ${flag}`)
  }
  if (!options.source || !options.revision)
    throw new Error(
      'Usage: node scripts/update-dsh-pet.mjs --source <local-package> --revision <full-revision> [--import]'
    )
  const source = resolve(options.source),
    review = await reviewCandidate(root, source, options.revision)
  if (options.import) review.candidateDirectory = await importCandidate(root, source, review)
  console.log(JSON.stringify(review, null, 2))
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main()
