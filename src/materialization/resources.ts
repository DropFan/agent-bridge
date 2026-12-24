import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { MAX_RESOURCE_BYTES, MAX_SKILL_RESOURCE_TOTAL_BYTES } from '../sources/discovery.js'
import { readSafeRegularFile } from '../security/path-policy.js'
import { artifactRevision, observedSkillRevision, skillResourceRevision } from '../shared/artifact-revision.js'
import { sha256 } from '../shared/hash.js'
import type { PortableArtifact, StaticResource } from '../shared/contracts.js'
import type { MaterializedResourceSet } from './contracts.js'

function defaultResourceRoot(): string {
  const profileDir = process.env.DSH_PROFILE_DIR
  const base = profileDir?.trim() ? profileDir : path.join(homedir(), '.dsh')
  return path.join(base, 'agent-bridge', 'resources')
}

function resourceParts(relativePath: string): string[] | undefined {
  if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\')) return undefined
  if (path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)) return undefined
  const parts = relativePath.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return undefined
  return parts
}

/**
 * 只写入从扫描快照复验过的静态资源；绝不跟随来源 symlink，也绝不执行来源文件。
 */
export class SkillResourceStore {
  readonly root: string

  constructor(root = defaultResourceRoot()) {
    this.root = root
  }

  async write(artifactKey: string, artifact: PortableArtifact): Promise<MaterializedResourceSet> {
    if (artifact.resources.length === 0) throw new Error('skill-has-no-resources')
    if (artifact.resources.some((file) => file.kind === 'script' || file.executable)) {
      throw new Error('executable-skill-resource')
    }
    const totalBytes = artifact.resources.reduce((total, file) => total + file.bytes, 0)
    if (totalBytes > MAX_SKILL_RESOURCE_TOTAL_BYTES) throw new Error('resource-set-too-large')

    const skillDir = path.dirname(artifact.source.nativeRef)
    const contents: { file: StaticResource; content: Buffer }[] = []
    for (const file of artifact.resources) {
      const parts = resourceParts(file.relativePath)
      if (!parts) throw new Error(`resource-invalid-path:${file.relativePath}`)
      const safe = await readSafeRegularFile(skillDir, path.join(skillDir, ...parts), MAX_RESOURCE_BYTES)
      if (
        safe.content.byteLength !== file.bytes
        || sha256(safe.content) !== file.contentHash
        || safe.executable !== file.executable
      ) {
        throw new Error(`source-resource-changed:${file.relativePath}`)
      }
      contents.push({ file, content: safe.content })
    }
    const observedRevision = observedSkillRevision(artifact.contentHash, artifact.resources)
    if (observedRevision !== artifact.source.observedRevision || artifactRevision(artifact) !== observedRevision) {
      throw new Error('resource-revision-mismatch')
    }

    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const bucket = path.join(this.root, sha256(artifactKey))
    await mkdir(bucket, { recursive: true, mode: 0o700 })
    const identifier = randomUUID()
    const staging = path.join(bucket, `.staging-${identifier}`)
    await mkdir(staging, { mode: 0o700 })
    try {
      for (const { file, content } of contents) {
        const parts = resourceParts(file.relativePath)
        if (!parts) throw new Error(`resource-invalid-path:${file.relativePath}`)
        const destination = path.join(staging, ...parts)
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
        await writeFile(destination, content, { flag: 'wx', mode: 0o600 })
      }
      const directory = path.join(bucket, `${observedRevision.slice(0, 16)}-${identifier.slice(0, 8)}`)
      await rename(staging, directory)
      return {
        revision: skillResourceRevision(artifact.resources),
        files: artifact.resources.map((file) => ({ ...file })),
        directory,
      }
    } catch (error) {
      await rm(staging, { recursive: true, force: true })
      throw error
    }
  }

  async remove(directory: string): Promise<void> {
    const relative = path.relative(this.root, directory)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('resource-directory-outside-root')
    }
    await rm(directory, { recursive: true, force: true })
  }
}

export async function verifyResourceSet(resourceSet: MaterializedResourceSet): Promise<string | undefined> {
  const manifest = new Map<string, StaticResource>()
  for (const file of resourceSet.files) {
    if (!resourceParts(file.relativePath)) return `resource-invalid-path:${file.relativePath}`
    if (manifest.has(file.relativePath)) return `resource-invalid-path:${file.relativePath}`
    if (file.executable || file.kind === 'script') return `resource-executable:${file.relativePath}`
    manifest.set(file.relativePath, file)
  }

  let stat
  try {
    stat = await lstat(resourceSet.directory)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    return code === 'ENOENT' ? 'resource-directory-missing' : 'resource-directory-unreadable'
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return 'resource-directory-invalid'

  const listed: string[] = []
  const listingError = await listResourceFiles(resourceSet.directory, '', listed)
  if (listingError) return listingError
  const present = new Set(listed)
  for (const relativePath of manifest.keys()) {
    if (!present.has(relativePath)) return `resource-missing:${relativePath}`
  }
  for (const relativePath of present) {
    if (!manifest.has(relativePath)) return `resource-unexpected:${relativePath}`
  }

  for (const file of manifest.values()) {
    const parts = resourceParts(file.relativePath)
    if (!parts) return `resource-invalid-path:${file.relativePath}`
    let safe
    try {
      safe = await readSafeRegularFile(resourceSet.directory, path.join(resourceSet.directory, ...parts), MAX_RESOURCE_BYTES)
    } catch {
      return `resource-unreadable:${file.relativePath}`
    }
    if (safe.content.byteLength !== file.bytes || sha256(safe.content) !== file.contentHash) {
      return `resource-changed:${file.relativePath}`
    }
    if (safe.executable || file.executable) return `resource-executable:${file.relativePath}`
  }
  if (resourceSet.revision !== skillResourceRevision(resourceSet.files)) return 'resource-set-revision-mismatch'
  return undefined
}

async function listResourceFiles(directory: string, prefix: string, files: string[]): Promise<string | undefined> {
  let entries
  try {
    entries = await readdir(path.join(directory, prefix), { withFileTypes: true })
  } catch {
    return `resource-unreadable:${prefix || '.'}`
  }
  for (const entry of entries) {
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isSymbolicLink()) return `resource-unexpected:${relativePath}`
    if (entry.isDirectory()) {
      const error = await listResourceFiles(directory, relativePath, files)
      if (error) return error
      continue
    }
    if (!entry.isFile()) return `resource-unexpected:${relativePath}`
    files.push(relativePath)
  }
  return undefined
}
