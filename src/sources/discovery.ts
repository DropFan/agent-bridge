import path from 'node:path'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { normalizeMarkdown } from '../core/normalize.js'
import { containsLikelySecret } from '../security/redact.js'
import { readSafeRegularFile } from '../security/path-policy.js'
import { observedSkillRevision } from '../shared/artifact-revision.js'
import { sha256 } from '../shared/hash.js'
import { parseAgentFile } from './agent-files.js'
import type {
  ArtifactScope,
  EndpointKind,
  PortableArtifact,
  PortableSkillMetadata,
  ScanWarning,
  StaticResource,
} from '../shared/contracts.js'
import type { DiscoveryResult } from './types.js'

const MAX_INSTRUCTION_BYTES = 1024 * 1024
const MAX_SKILL_FILE_BYTES = 1024 * 1024
export const MAX_RESOURCE_BYTES = 8 * 1024 * 1024
export const MAX_SKILL_RESOURCE_TOTAL_BYTES = 64 * 1024 * 1024
const RESOURCE_DIRS = new Set(['references', 'assets', 'scripts'])
const SUPPORTED_SKILL_FIELDS = new Set([
  'name',
  'description',
  'when_to_use',
  'whenToUse',
  'user-invocable',
  'disable-model-invocation',
])

export interface DiscoveryRoot {
  endpointId: EndpointKind
  root: string
  scope: ArtifactScope
  instructionFiles: string[]
  skillDirs: string[]
  commandDirs?: string[]
  agentDirs?: string[]
  projectKey?: string
}

export async function discoverRoots(roots: DiscoveryRoot[], signal?: AbortSignal): Promise<DiscoveryResult> {
  const artifacts: PortableArtifact[] = []
  const warnings: ScanWarning[] = []

  for (const root of roots) {
    signal?.throwIfAborted()
    for (const fileName of root.instructionFiles) {
      const candidate = path.join(root.root, fileName)
      const result = await readInstruction(root, candidate)
      if (result.artifact) artifacts.push(result.artifact)
      if (result.warning) warnings.push(result.warning)
    }
    for (const commandDir of root.commandDirs ?? []) {
      const result = await readCommands(root, path.join(root.root, commandDir), signal)
      artifacts.push(...result.artifacts)
      warnings.push(...result.warnings)
    }
    for (const agentDir of root.agentDirs ?? []) {
      const result = await readAgents(root, path.join(root.root, agentDir), signal)
      artifacts.push(...result.artifacts)
      warnings.push(...result.warnings)
    }
    for (const skillDir of root.skillDirs) {
      const result = await readSkills(root, path.join(root.root, skillDir), signal)
      artifacts.push(...result.artifacts)
      warnings.push(...result.warnings)
    }
  }

  return { artifacts, warnings }
}

async function readAgents(root: DiscoveryRoot, agentRoot: string, signal?: AbortSignal): Promise<DiscoveryResult> {
  const artifacts: PortableArtifact[] = []
  const warnings: ScanWarning[] = []
  let entries
  try {
    const resolvedRoot = await assertContainedDirectory(root.root, agentRoot)
    entries = await readdir(resolvedRoot, { withFileTypes: true })
    agentRoot = resolvedRoot
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { artifacts, warnings }
    return { artifacts, warnings: [warning(root.endpointId, agentRoot, 'agent-root-unreadable', 'Agents 根目录不可读。')] }
  }

  const extension = root.endpointId === 'claude-code' ? '.md' : '.toml'
  for (const entry of entries) {
    signal?.throwIfAborted()
    if (entry.isSymbolicLink()) {
      warnings.push(warning(root.endpointId, path.join(agentRoot, entry.name), 'symlink-skipped', 'Agent symlink 默认跳过。'))
      continue
    }
    if (!entry.isFile() || !entry.name.endsWith(extension)) continue
    const agentFile = path.join(agentRoot, entry.name)
    try {
      const safe = await readSafeRegularFile(agentRoot, agentFile, MAX_INSTRUCTION_BYTES)
      if (safe.executable) {
        warnings.push(warning(root.endpointId, agentFile, 'executable-agent-blocked', '可执行 Agent 文件已阻塞。'))
        continue
      }
      const raw = safe.content.toString('utf8')
      if (containsLikelySecret(raw)) {
        warnings.push(warning(root.endpointId, agentFile, 'sensitive-content', 'Agent 定义疑似包含秘密，已跳过。'))
        continue
      }
      const normalized = normalizeMarkdown(raw)
      const agent = parseAgentFile(root.endpointId, normalized.content, path.basename(entry.name, extension))
      if (!agent) {
        warnings.push(warning(root.endpointId, agentFile, 'unsupported-agent-format', 'Agent 定义缺少必填字段或格式不受支持，已跳过。'))
        continue
      }
      artifacts.push({
        identity: {
          kind: 'agent',
          scope: root.scope,
          logicalName: agent.name.toLowerCase(),
          ...(root.projectKey ? { projectKey: root.projectKey } : {}),
        },
        source: { endpointId: root.endpointId, nativeRef: agentFile, observedRevision: normalized.contentHash },
        title: agent.name,
        description: agent.description,
        normalizedContent: agent.prompt,
        contentHash: normalized.contentHash,
        sensitivity: 'public',
        resources: [],
        agent,
      })
    } catch (error) {
      warnings.push(warning(root.endpointId, agentFile, error instanceof Error ? error.message : 'agent-read-failed', 'Agent 定义无法安全读取，已跳过。'))
    }
  }
  return { artifacts, warnings }
}

async function readInstruction(root: DiscoveryRoot, candidate: string): Promise<{
  artifact?: PortableArtifact
  warning?: ScanWarning
}> {
  try {
    const safe = await readSafeRegularFile(root.root, candidate, MAX_INSTRUCTION_BYTES)
    const raw = safe.content.toString('utf8')
    if (containsLikelySecret(raw)) {
      return { warning: warning(root.endpointId, candidate, 'sensitive-content', '指令文件疑似包含秘密，已跳过。') }
    }
    const normalized = normalizeMarkdown(raw)
    return {
      artifact: {
        identity: {
          kind: 'instruction',
          scope: root.scope,
          logicalName: path.basename(candidate),
          ...(root.projectKey ? { projectKey: root.projectKey } : {}),
        },
        source: {
          endpointId: root.endpointId,
          nativeRef: candidate,
          observedRevision: normalized.contentHash,
        },
        title: path.basename(candidate),
        normalizedContent: normalized.content,
        contentHash: normalized.contentHash,
        sensitivity: 'public',
        resources: [],
      },
    }
  } catch (error) {
    const code = error instanceof Error ? error.message : 'read-failed'
    if (code === 'ENOENT' || errorCode(error) === 'ENOENT') return {}
    return { warning: warning(root.endpointId, candidate, code, '无法安全读取指令文件，已跳过。') }
  }
}

async function readCommands(root: DiscoveryRoot, commandRoot: string, signal?: AbortSignal): Promise<DiscoveryResult> {
  const artifacts: PortableArtifact[] = []
  const warnings: ScanWarning[] = []
  let entries
  try {
    const resolvedRoot = await assertContainedDirectory(root.root, commandRoot)
    entries = await readdir(resolvedRoot, { withFileTypes: true })
    commandRoot = resolvedRoot
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { artifacts, warnings }
    return { artifacts, warnings: [warning(root.endpointId, commandRoot, 'command-root-unreadable', 'Commands 根目录不可读。')] }
  }

  for (const entry of entries) {
    signal?.throwIfAborted()
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const commandFile = path.join(commandRoot, entry.name)
    try {
      const safe = await readSafeRegularFile(commandRoot, commandFile, MAX_INSTRUCTION_BYTES)
      if (safe.executable) {
        warnings.push(warning(root.endpointId, commandFile, 'executable-command-blocked', '可执行 Command 文件已阻塞。'))
        continue
      }
      const raw = safe.content.toString('utf8')
      if (containsLikelySecret(raw)) {
        warnings.push(warning(root.endpointId, commandFile, 'sensitive-content', 'Command 疑似包含秘密，已跳过。'))
        continue
      }
      const normalized = normalizeMarkdown(raw)
      const command = parseStaticCommand(normalized.content, path.basename(entry.name, '.md'))
      if (!command) {
        warnings.push(warning(root.endpointId, commandFile, 'unsafe-command-semantics', 'Command 含执行语义或格式不受支持，已阻塞。'))
        continue
      }
      artifacts.push({
        identity: { kind: 'command', scope: root.scope, logicalName: command.name, ...(root.projectKey ? { projectKey: root.projectKey } : {}) },
        source: { endpointId: root.endpointId, nativeRef: commandFile, observedRevision: normalized.contentHash },
        title: command.name, description: command.description, normalizedContent: command.promptTemplate,
        contentHash: normalized.contentHash, sensitivity: 'public', resources: [],
        command: { name: command.name, argumentHint: command.argumentHint, promptTemplate: command.promptTemplate },
      })
    } catch (error) {
      warnings.push(warning(root.endpointId, commandFile, error instanceof Error ? error.message : 'command-read-failed', 'Command 无法安全读取，已跳过。'))
    }
  }
  return { artifacts, warnings }
}

function parseStaticCommand(content: string, fallbackName: string): { name: string; description: string; argumentHint?: string; promptTemplate: string } | undefined {
  const metadata = parseFrontmatter(content)
  const body = metadata.body.trim()
  const name = (metadata.values.get('name') ?? fallbackName).trim().toLowerCase()
  if (!/^[a-z][a-z0-9_-]*$/u.test(name) || !body) return undefined
  if (/\b(?:bash|shell|command|exec|hook|allowed-tools|tool)\s*:/iu.test(metadata.frontmatter)) return undefined
  if (/^#!|```(?:sh|bash|zsh|fish|powershell|cmd)\b/imu.test(body)) return undefined
  const description = metadata.values.get('description')?.trim() || `Imported prompt command ${name}`
  const argumentHint = metadata.values.get('argument-hint')?.trim() || metadata.values.get('argumentHint')?.trim()
  return { name, description, ...(argumentHint ? { argumentHint } : {}), promptTemplate: body }
}

async function readSkills(root: DiscoveryRoot, skillRoot: string, signal?: AbortSignal): Promise<DiscoveryResult> {
  const artifacts: PortableArtifact[] = []
  const warnings: ScanWarning[] = []
  let entries
  try {
    const resolvedRoot = await assertContainedDirectory(root.root, skillRoot)
    entries = await readdir(resolvedRoot, { withFileTypes: true })
    skillRoot = resolvedRoot
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return { artifacts, warnings }
    return { artifacts, warnings: [warning(root.endpointId, skillRoot, 'root-unreadable', 'Skills 根目录不可读。')] }
  }

  for (const entry of entries) {
    signal?.throwIfAborted()
    if (entry.isSymbolicLink()) {
      warnings.push(warning(root.endpointId, path.join(skillRoot, entry.name), 'symlink-skipped', 'Skill symlink 默认跳过。'))
      continue
    }
    const skillFile = entry.isDirectory()
      ? path.join(skillRoot, entry.name, 'SKILL.md')
      : entry.isFile() && entry.name.endsWith('.md')
        ? path.join(skillRoot, entry.name)
        : undefined
    if (!skillFile) continue

    try {
      const safe = await readSafeRegularFile(skillRoot, skillFile, MAX_SKILL_FILE_BYTES)
      const raw = safe.content.toString('utf8')
      if (containsLikelySecret(raw)) {
        warnings.push(warning(root.endpointId, skillFile, 'sensitive-content', 'Skill 正文疑似包含秘密，已跳过。'))
        continue
      }
      const normalized = normalizeMarkdown(raw)
      const metadata = parseSkillMetadata(normalized.content, path.basename(entry.name, '.md'))
      const resources = entry.isDirectory()
        ? await collectResources(path.join(skillRoot, entry.name), root.endpointId, warnings, signal)
        : []
      artifacts.push({
        identity: {
          kind: 'skill',
          scope: root.scope,
          logicalName: metadata.name,
          ...(root.projectKey ? { projectKey: root.projectKey } : {}),
        },
        source: {
          endpointId: root.endpointId,
          nativeRef: skillFile,
          observedRevision: observedSkillRevision(normalized.contentHash, resources),
        },
        title: metadata.name,
        ...(metadata.description ? { description: metadata.description } : {}),
        normalizedContent: normalized.content,
        contentHash: normalized.contentHash,
        sensitivity: 'public',
        resources,
        skill: metadata.skill,
      })
    } catch (error) {
      const code = error instanceof Error ? error.message : 'skill-read-failed'
      if (errorCode(error) !== 'ENOENT') {
        warnings.push(warning(root.endpointId, skillFile, code, 'Skill 无法安全读取，已跳过。'))
      }
    }
  }

  return { artifacts, warnings }
}

async function collectResources(
  skillDir: string,
  endpointId: EndpointKind,
  warnings: ScanWarning[],
  signal?: AbortSignal,
): Promise<StaticResource[]> {
  const resources: StaticResource[] = []
  for (const dirName of RESOURCE_DIRS) {
    const dir = path.join(skillDir, dirName)
    await walkResourceDirectory(skillDir, dir, dirName, endpointId, resources, warnings, signal)
  }
  resources.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
  if (resources.reduce((total, item) => total + item.bytes, 0) > MAX_SKILL_RESOURCE_TOTAL_BYTES) {
    throw new Error('resource-set-too-large')
  }
  return resources
}

async function walkResourceDirectory(
  skillDir: string,
  dir: string,
  kind: string,
  endpointId: EndpointKind,
  resources: StaticResource[],
  warnings: ScanWarning[],
  signal?: AbortSignal,
): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return
    warnings.push(warning(endpointId, dir, 'resource-dir-unreadable', 'Skill 资源目录不可读。'))
    return
  }

  for (const entry of entries) {
    signal?.throwIfAborted()
    const candidate = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      warnings.push(warning(endpointId, candidate, 'symlink-skipped', 'Skill 资源 symlink 默认跳过。'))
      continue
    }
    if (entry.isDirectory()) {
      await walkResourceDirectory(skillDir, candidate, kind, endpointId, resources, warnings, signal)
      continue
    }
    if (!entry.isFile()) continue
    try {
      const safe = await readSafeRegularFile(skillDir, candidate, MAX_RESOURCE_BYTES)
      resources.push({
        relativePath: path.relative(skillDir, candidate).split(path.sep).join('/'),
        kind: kind === 'scripts' ? 'script' : kind === 'assets' ? 'asset' : 'reference',
        bytes: safe.content.byteLength,
        contentHash: sha256(safe.content),
        executable: safe.executable,
      })
    } catch (error) {
      warnings.push(warning(endpointId, candidate, error instanceof Error ? error.message : 'resource-read-failed', 'Skill 资源无法安全读取，已跳过。'))
    }
  }
}

interface ParsedSkillMetadata {
  name: string
  description?: string
  skill: PortableSkillMetadata
}

function parseSkillMetadata(content: string, fallbackName: string): ParsedSkillMetadata {
  const { values, keys } = parseSkillFields(content)
  const name = (values.get('name') ?? '').trim() || fallbackName
  const description = valueOrUndefined(values.get('description'))
  const whenToUse = valueOrUndefined(values.get('when_to_use')) ?? valueOrUndefined(values.get('whenToUse'))
  const userInvocable = parseBoolean(values.get('user-invocable'))
  const disableModelInvocation = parseBoolean(values.get('disable-model-invocation'))
  const invalidBooleans = ['user-invocable', 'disable-model-invocation'].filter(
    (field) => keys.includes(field) && parseBoolean(values.get(field)) === undefined,
  )
  const unsupportedFields = [...new Set([
    ...keys.filter((key) => !SUPPORTED_SKILL_FIELDS.has(key)),
    ...invalidBooleans,
  ])]
  return {
    name,
    ...(description ? { description } : {}),
    skill: {
      ...(description ? { description } : {}),
      ...(whenToUse ? { whenToUse } : {}),
      invocation: {
        modelInvocable: disableModelInvocation !== true,
        userInvocable: userInvocable !== false,
      },
      unsupportedFields,
    },
  }
}

function valueOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

function parseBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined
  switch (value.trim().toLowerCase()) {
    case 'true':
    case 'yes':
    case 'on':
      return true
    case 'false':
    case 'no':
    case 'off':
      return false
    default:
      return undefined
  }
}

function parseSkillFields(content: string): { values: Map<string, string>; keys: string[] } {
  if (!content.startsWith('---\n')) return { values: new Map(), keys: [] }
  const end = content.indexOf('\n---\n', 4)
  if (end < 0) return { values: new Map(), keys: [] }
  const raw = new Map<string, string[]>()
  let lines: string[] | undefined
  for (const line of content.slice(4, end).split('\n')) {
    const match = /^([A-Za-z][\w-]*):(.*)$/u.exec(line)
    if (match?.[1]) {
      lines = [match[2] ?? '']
      raw.set(match[1], lines)
    } else if (lines && (line.trim() === '' || /^\s/u.test(line))) {
      lines.push(line)
    }
  }
  const values = new Map<string, string>()
  for (const [key, fieldLines] of raw) {
    const value = parseSkillScalar(fieldLines)
    if (value !== undefined) values.set(key, value)
  }
  return { values, keys: [...raw.keys()] }
}

function parseSkillScalar(lines: readonly string[]): string | undefined {
  const first = lines[0]?.trim() ?? ''
  if (!first) return undefined
  const block = /^([|>])([1-9])?([+-])?(?:\s+#.*)?$/u.exec(first)
  if (block) return parseSkillBlockScalar(lines.slice(1), block[1] === '|', block[3])
  if (first.startsWith('[') || first.startsWith('{')) return undefined
  const doubleQuoted = /^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/u.exec(first)
  if (doubleQuoted) return decodeDoubleQuoted(doubleQuoted[1] ?? '')
  const singleQuoted = /^'((?:[^']|'')*)'(?:\s+#.*)?$/u.exec(first)
  if (singleQuoted) return (singleQuoted[1] ?? '').replace(/''/gu, "'")
  if (first.startsWith('"') || first.startsWith("'")) return undefined
  const plain = first.replace(/\s+#.*$/u, '').trim()
  const continuation = lines.slice(1).map((line) => line.trim()).filter(Boolean)
  return [plain, ...continuation].filter(Boolean).join(' ') || undefined
}

function parseSkillBlockScalar(lines: readonly string[], literal: boolean, chomp: string | undefined): string | undefined {
  const nonEmpty = lines.filter((line) => line.trim() !== '')
  if (nonEmpty.length === 0) return undefined
  const indent = Math.min(...nonEmpty.map((line) => /^ */u.exec(line)?.[0].length ?? 0))
  const text = lines.map((line) => line.slice(Math.min(indent, line.length)))
  let value: string
  if (literal) {
    value = text.join('\n')
  } else {
    const folded: string[] = []
    let paragraph: string[] = []
    for (const line of text) {
      if (line.trim() === '') {
        if (paragraph.length > 0) {
          folded.push(paragraph.join(' '))
          paragraph = []
        }
        folded.push('')
      } else {
        paragraph.push(line.trim())
      }
    }
    if (paragraph.length > 0) folded.push(paragraph.join(' '))
    value = folded.join('\n')
  }
  value = value.replace(/\n+$/u, '')
  if (chomp !== '-') value += '\n'
  return value.trim() ? value : undefined
}

function decodeDoubleQuoted(value: string): string {
  try {
    return JSON.parse(`"${value}"`) as string
  } catch {
    return value.replace(/\\(["\\])/gu, '$1')
  }
}

function parseFrontmatter(content: string): { values: Map<string, string>; frontmatter: string; body: string } {
  if (!content.startsWith('---\n')) return { values: new Map(), frontmatter: '', body: content }
  const end = content.indexOf('\n---\n', 4)
  if (end < 0) return { values: new Map(), frontmatter: '', body: content }
  const frontmatter = content.slice(4, end)
  const values = new Map<string, string>()
  for (const line of frontmatter.split('\n')) {
    const match = /^([a-zA-Z][\w-]*):\s*["']?(.*?)["']?\s*$/u.exec(line)
    if (match?.[1] && match[2] !== undefined) values.set(match[1], match[2])
  }
  return { values, frontmatter, body: content.slice(end + 5) }
}

async function assertContainedDirectory(root: string, candidate: string): Promise<string> {
  const candidateStat = await lstat(candidate)
  if (candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) throw new Error('unsafe-skill-root')
  const [realRoot, realCandidate] = await Promise.all([realpath(root), realpath(candidate)])
  const relative = path.relative(realRoot, realCandidate)
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('path-escape')
  return realCandidate
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function warning(endpointId: EndpointKind, nativeRef: string, code: string, message: string): ScanWarning {
  return { code, endpointId, nativeRef, message }
}
