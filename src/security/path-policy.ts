import path from 'node:path'
import { constants, type Stats } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'

const FORBIDDEN_BASENAMES = new Set([
  '.env',
  'auth.json',
  'credentials.json',
  'cookies.json',
  'token.json',
])

const FORBIDDEN_SUFFIXES = ['.sqlite', '.sqlite3', '.db', '.wal', '.shm']

export function isForbiddenPath(candidate: string): boolean {
  const base = path.basename(candidate).toLowerCase()
  if (FORBIDDEN_BASENAMES.has(base) || base.startsWith('.env.')) return true
  return FORBIDDEN_SUFFIXES.some((suffix) => base.endsWith(suffix))
}

interface SafeFileMetadata {
  realPath: string
  bytes: number
  executable: boolean
}

export interface SafeFileRead extends SafeFileMetadata {
  content: Buffer
}

export interface SafeFileSlice extends SafeFileMetadata {
  content: Buffer
  mtimeMs: number
  birthtimeMs: number
}

export async function assertSafeRegularFile(
  root: string,
  candidate: string,
  maxBytes: number,
): Promise<SafeFileMetadata> {
  const opened = await openSafeRegularFile(root, candidate, maxBytes)
  try {
    const metadata = stableMetadata(opened.stat, opened.realPath)
    await assertStablePath(root, candidate, opened.realRoot, opened.realPath, opened.stat)
    return metadata
  } finally {
    await opened.handle.close()
  }
}

export async function readSafeRegularFile(
  root: string,
  candidate: string,
  maxBytes: number,
): Promise<SafeFileRead> {
  const opened = await openSafeRegularFile(root, candidate, maxBytes)
  try {
    await assertStablePath(root, candidate, opened.realRoot, opened.realPath, opened.stat)
    const content = await readBounded(opened.handle, maxBytes)
    await assertStablePath(root, candidate, opened.realRoot, opened.realPath, opened.stat)
    const final = await opened.handle.stat()
    if (!sameFileVersion(opened.stat, final) || final.size !== content.byteLength) {
      throw new Error('file-changed-during-read')
    }
    return { ...stableMetadata(final, opened.realPath), bytes: content.byteLength, content }
  } finally {
    await opened.handle.close()
  }
}

export async function readSafeRegularFileSlice(
  root: string,
  candidate: string,
  options: { from: 'start' | 'end'; maxBytes: number },
): Promise<SafeFileSlice> {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) throw new Error('invalid-read-size')
  const opened = await openSafeRegularFile(root, candidate, Number.MAX_SAFE_INTEGER)
  try {
    await assertStablePath(root, candidate, opened.realRoot, opened.realPath, opened.stat)
    const offset = options.from === 'end' ? Math.max(0, opened.stat.size - options.maxBytes) : 0
    const length = Math.min(options.maxBytes, opened.stat.size - offset)
    const content = Buffer.alloc(length)
    let total = 0
    while (total < length) {
      const { bytesRead } = await opened.handle.read(content, total, length - total, offset + total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    await assertStablePath(root, candidate, opened.realRoot, opened.realPath, opened.stat)
    return {
      ...stableMetadata(opened.stat, opened.realPath),
      content: content.subarray(0, total),
      mtimeMs: opened.stat.mtimeMs,
      birthtimeMs: opened.stat.birthtimeMs,
    }
  } finally {
    await opened.handle.close()
  }
}

interface OpenedSafeFile {
  handle: FileHandle
  stat: Stats
  realPath: string
  realRoot: string
}

async function openSafeRegularFile(root: string, candidate: string, maxBytes: number): Promise<OpenedSafeFile> {
  if (isForbiddenPath(candidate)) throw new Error('forbidden-path')

  const [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)])
  assertContained(realRoot, realCandidate)

  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
  const handle = await open(realCandidate, constants.O_RDONLY | noFollow)
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('not-regular-file')
    if (stat.size > maxBytes) throw new Error('file-too-large')
    return { handle, stat, realPath: realCandidate, realRoot }
  } catch (error) {
    await handle.close()
    throw error
  }
}

function stableMetadata(stat: Stats, realPath: string): SafeFileMetadata {
  return {
    realPath,
    bytes: stat.size,
    executable: (stat.mode & 0o111) !== 0,
  }
}

function sameFileVersion(
  initial: Stats,
  current: Stats,
): boolean {
  return initial.dev === current.dev
    && initial.ino === current.ino
    && initial.size === current.size
    && initial.mtimeMs === current.mtimeMs
}

async function assertStablePath(
  root: string,
  candidate: string,
  realRoot: string,
  realPath: string,
  opened: Stats,
): Promise<void> {
  const currentPath = await realpath(candidate)
  assertContained(realRoot, currentPath)
  if (currentPath !== realPath) throw new Error('file-changed-during-read')

  const current = await lstat(currentPath)
  if (!current.isFile()) throw new Error('not-regular-file')
  if (current.dev !== opened.dev || current.ino !== opened.ino) throw new Error('file-changed-during-read')

  const currentRoot = await realpath(root)
  if (currentRoot !== realRoot) throw new Error('file-changed-during-read')
}

function assertContained(realRoot: string, realCandidate: string): void {
  const relative = path.relative(realRoot, realCandidate)
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('path-escape')
}

async function readBounded(handle: FileHandle, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  while (true) {
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1))
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
    if (bytesRead === 0) break
    total += bytesRead
    if (total > maxBytes) throw new Error('file-too-large')
    chunks.push(chunk.subarray(0, bytesRead))
  }
  return Buffer.concat(chunks, total)
}
