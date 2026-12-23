import path from 'node:path'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { readSafeRegularFile, readSafeRegularFileSlice } from '../security/path-policy.js'
import { redactSecrets } from '../security/redact.js'
import type {
  ConversationCapability,
  ConversationLineage,
  ConversationMetadata,
  ConversationProviderReader,
  ConversationProviderSnapshot,
} from './contracts.js'

const PROJECT_CACHE_MAX_BYTES = 16 * 1024 * 1024
const HEAD_BYTES = 64 * 1024
const TAIL_BYTES = 256 * 1024
const MAX_CONVERSATIONS = 5000
const SAFE_ID = /^[A-Za-z0-9._:-]{1,160}$/u

type JsonRecord = Record<string, unknown>

export class ClaudeConversationProvider implements ConversationProviderReader {
  readonly provider = 'claude-code' as const

  constructor(private readonly homeDir: string = homedir()) {}

  capability(): ConversationCapability {
    return { available: true }
  }

  async refresh(signal: AbortSignal): Promise<ConversationProviderSnapshot> {
    return readClaudeConversations(this.homeDir, signal)
  }
}

async function readClaudeConversations(homeDir: string, signal: AbortSignal): Promise<ConversationProviderSnapshot> {
  const projectsRoot = path.join(homeDir, '.claude', 'projects')
  signal.throwIfAborted()

  let projectEntries
  try {
    projectEntries = await readdir(projectsRoot, { withFileTypes: true })
  } catch (error) {
    if (fileSystemCode(error) === 'ENOENT') return { conversations: [], warnings: [] }
    return { conversations: [], warnings: ['claude-projects-unreadable'] }
  }

  const projectDirs = projectEntries
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(projectsRoot, entry.name))
    .sort((left, right) => left.localeCompare(right))

  const counters = { cacheErrors: 0, sliceErrors: 0, skipped: 0 }
  const perProject = await mapLimit(8, projectDirs, signal, async (projectDir) => {
    return readProject(projectsRoot, projectDir, signal, counters)
  })

  const byId = new Map<string, ConversationMetadata>()
  for (const conversation of perProject.flat()) {
    const existing = byId.get(conversation.nativeId)
    if (existing === undefined || conversationOrder(conversation) > conversationOrder(existing)) {
      byId.set(conversation.nativeId, conversation)
    }
  }

  const sorted = [...byId.values()].sort((left, right) => {
    return conversationOrder(right) - conversationOrder(left)
      || right.createdAt - left.createdAt
      || left.nativeId.localeCompare(right.nativeId)
  })
  const truncated = Math.max(0, sorted.length - MAX_CONVERSATIONS)
  const warnings: string[] = []
  if (counters.cacheErrors > 0) warnings.push(`claude-session-cache-unreadable:${counters.cacheErrors}`)
  if (counters.sliceErrors > 0) warnings.push(`claude-session-metadata-unreadable:${counters.sliceErrors}`)
  if (counters.skipped > 0) warnings.push(`claude-session-entry-skipped:${counters.skipped}`)
  if (truncated > 0) warnings.push(`claude-conversations-truncated:${truncated}`)
  return { conversations: sorted.slice(0, MAX_CONVERSATIONS), warnings }
}

async function readProject(
  projectsRoot: string,
  projectDir: string,
  signal: AbortSignal,
  counters: { cacheErrors: number; sliceErrors: number; skipped: number },
): Promise<ConversationMetadata[]> {
  signal.throwIfAborted()
  let entries
  try {
    entries = await readdir(projectDir, { withFileTypes: true })
  } catch (error) {
    if (fileSystemCode(error) !== 'ENOENT') counters.sliceErrors += 1
    return []
  }

  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right))
  if (files.length === 0) return []

  const projectName = path.basename(projectDir)
  const cacheByName = new Map<string, JsonRecord>()
  try {
    const cache = await readSafeRegularFile(
      projectsRoot,
      path.join(projectDir, '.session_cache.json'),
      PROJECT_CACHE_MAX_BYTES,
    )
    const parsed: unknown = JSON.parse(cache.content.toString('utf8'))
    if (isRecord(parsed) && isRecord(parsed.entries)) {
      for (const [key, value] of Object.entries(parsed.entries)) {
        if (!isRecord(value) || !key.endsWith('.jsonl')) continue
        if (path.basename(path.dirname(key)) !== projectName) continue
        cacheByName.set(path.basename(key), value)
      }
    }
  } catch (error) {
    if (fileSystemCode(error) !== 'ENOENT') counters.cacheErrors += 1
  }

  const conversations: ConversationMetadata[] = []
  for (const fileName of files) {
    signal.throwIfAborted()
    const conversation = await readClaudeSession(
      projectsRoot,
      projectDir,
      fileName,
      cacheByName.get(fileName),
      signal,
      counters,
    )
    if (conversation !== undefined) conversations.push(conversation)
  }
  return conversations
}

async function readClaudeSession(
  projectsRoot: string,
  projectDir: string,
  fileName: string,
  cached: JsonRecord | undefined,
  signal: AbortSignal,
  counters: { cacheErrors: number; sliceErrors: number; skipped: number },
): Promise<ConversationMetadata | undefined> {
  const filePath = path.join(projectDir, fileName)
  const session = cached !== undefined && isRecord(cached.session) ? cached.session : {}
  const rename = text(cached?.rename_name)
  const summary = text(session.summary)
  const cachedCreatedAt = dateMs(session.first_message_time)
    ?? dateMs(session.last_modified)
    ?? secondsMs(cached?.modified_time)
  const cachedUpdatedAt = dateMs(session.last_modified)
    ?? dateMs(session.last_message_time)
    ?? dateMs(session.first_message_time)
    ?? secondsMs(cached?.modified_time)

  let title: string | undefined
  let titleSource: 'user' | 'provider' | undefined
  if (rename !== undefined) {
    title = safeTitle(rename)
    titleSource = 'user'
  } else if (summary !== undefined) {
    title = safeTitle(summary)
    titleSource = 'provider'
  }

  let createdAt = cachedCreatedAt
  let updatedAt = cachedUpdatedAt
  let cwd: string | undefined
  let nativeId = text(session.actual_session_id)

  let head: Awaited<ReturnType<typeof readSafeRegularFileSlice>> | undefined
  let tail: Awaited<ReturnType<typeof readSafeRegularFileSlice>> | undefined
  try {
    if (createdAt === undefined) {
      head = await readSafeRegularFileSlice(projectsRoot, filePath, { from: 'start', maxBytes: HEAD_BYTES })
      const events = parseJsonLines(head.content, head.bytes <= HEAD_BYTES)
      const metadata = headMetadata(events)
      createdAt = metadata.createdAt ?? head.birthtimeMs
      cwd = metadata.cwd
      if (nativeId === undefined) nativeId = metadata.sessionId
    }
    if (title === undefined || updatedAt === undefined) {
      tail = await readSafeRegularFileSlice(projectsRoot, filePath, { from: 'end', maxBytes: TAIL_BYTES })
      const events = parseJsonLines(tail.content, tail.bytes <= TAIL_BYTES, true)
      if (title === undefined) {
        const aiTitle = lastAiTitle(events)
        if (aiTitle !== undefined) {
          title = safeTitle(aiTitle)
          titleSource = title === undefined ? undefined : 'provider'
        }
      }
      if (createdAt === undefined) createdAt = tail.birthtimeMs
      if (updatedAt === undefined) updatedAt = tail.mtimeMs
    }
  } catch {
    counters.sliceErrors += 1
  }

  if (nativeId === undefined) nativeId = fileName.slice(0, -'.jsonl'.length)
  if (!SAFE_ID.test(nativeId)) {
    counters.skipped += 1
    return undefined
  }
  if (createdAt === undefined) createdAt = 0
  if (updatedAt === undefined) updatedAt = createdAt

  const lineage: ConversationLineage = {
    childIds: [],
    complete: false,
    note: 'lineage-unavailable',
  }
  return {
    provider: 'claude-code',
    nativeId,
    ...(title !== undefined ? { title } : {}),
    ...(titleSource !== undefined ? { titleSource } : {}),
    createdAt,
    updatedAt,
    ...(cwd !== undefined ? { cwd } : {}),
    live: false,
    persisted: true,
    isSeeded: false,
    lineage,
  }
}

function parseJsonLines(content: Buffer, wholeFile: boolean, fromEnd = false): JsonRecord[] {
  let textValue = content.toString('utf8')
  if (!wholeFile && fromEnd) {
    const newline = textValue.indexOf('\n')
    textValue = newline >= 0 ? textValue.slice(newline + 1) : ''
  } else if (!wholeFile) {
    const newline = textValue.lastIndexOf('\n')
    textValue = newline >= 0 ? textValue.slice(0, newline + 1) : ''
  }
  const events: JsonRecord[] = []
  for (const line of textValue.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const value: unknown = JSON.parse(trimmed)
      if (isRecord(value)) events.push(value)
    } catch {
      // Ignore wrapped or partially written lines; the cache and bounded windows are best effort.
    }
  }
  return events
}

function headMetadata(events: readonly JsonRecord[]): { cwd?: string; createdAt?: number; sessionId?: string } {
  let cwd: string | undefined
  let createdAt: number | undefined
  let sessionId: string | undefined
  for (const event of events) {
    if (cwd === undefined) cwd = text(event.cwd)
    if (sessionId === undefined) sessionId = text(event.sessionId)
    const value = dateMs(event.timestamp)
    if (value !== undefined && (createdAt === undefined || value < createdAt)) createdAt = value
  }
  return {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  }
}

function lastAiTitle(events: readonly JsonRecord[]): string | undefined {
  let result: string | undefined
  for (const event of events) {
    if (event.type !== 'ai-title') continue
    const value = text(event.aiTitle)
    if (value !== undefined) result = value
  }
  return result
}

function safeTitle(value: string): string | undefined {
  const redacted = redactSecrets(value).text.replace(/\s+/gu, ' ').trim()
  if (redacted.length === 0) return undefined
  return redacted.slice(0, 500)
}

function conversationOrder(conversation: ConversationMetadata): number {
  return conversation.updatedAt ?? conversation.createdAt
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function dateMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function secondsMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return value * 1000
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fileSystemCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

async function mapLimit<T, R>(
  limit: number,
  items: readonly T[],
  signal: AbortSignal,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      signal.throwIfAborted()
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index] as T)
    }
  })
  await Promise.all(workers)
  return results
}
