import { spawn } from 'node:child_process'
import { redactSecrets } from '../security/redact.js'
import type {
  ConversationCapability,
  ConversationLineage,
  ConversationMetadata,
  ConversationProviderReader,
  ConversationProviderSnapshot,
} from './contracts.js'

const CODEX_PAGE_SIZE = 100
const CODEX_PAGE_LIMIT = 50
const CODEX_CONVERSATION_LIMIT = 5000
const CODEX_TIMEOUT_MS = 45_000
const SAFE_ID = /^[A-Za-z0-9._:-]{1,200}$/u
const SOURCE_KINDS = [
  'cli',
  'vscode',
  'exec',
  'appServer',
  'subAgent',
  'subAgentReview',
  'subAgentCompact',
  'subAgentThreadSpawn',
  'subAgentOther',
  'unknown',
] as const

type JsonRecord = Record<string, unknown>

export interface CodexThreadListResult {
  threads: unknown[]
  truncated: boolean
}

export type CodexThreadListRunner = (signal: AbortSignal) => Promise<CodexThreadListResult>

export class CodexConversationProvider implements ConversationProviderReader {
  readonly provider = 'codex' as const

  constructor(private readonly listThreads: CodexThreadListRunner = listCodexThreads) {}

  capability(): ConversationCapability {
    return { available: true }
  }

  async refresh(signal: AbortSignal): Promise<ConversationProviderSnapshot> {
    signal.throwIfAborted()
    const result = await this.listThreads(signal)
    signal.throwIfAborted()
    return mapCodexThreads(result)
  }
}

export function mapCodexThreads(result: CodexThreadListResult): ConversationProviderSnapshot {
  const drafts: Array<{
    metadata: ConversationMetadata
    sessionId?: string
    parentId?: string
  }> = []
  let skipped = 0

  for (const value of result.threads) {
    if (!isRecord(value)) {
      skipped += 1
      continue
    }
    const id = text(value.id)
    if (id === undefined || !SAFE_ID.test(id)) {
      skipped += 1
      continue
    }
    const parentThreadId = text(value.parentThreadId)
    const forkedFromId = text(value.forkedFromId)
    const parentId = parentThreadId ?? forkedFromId
    const createdAt = secondsMs(value.createdAt) ?? secondsMs(value.updatedAt) ?? secondsMs(value.recencyAt)
    if (createdAt === undefined) {
      skipped += 1
      continue
    }
    const updatedAt = secondsMs(value.updatedAt) ?? secondsMs(value.recencyAt) ?? createdAt
    const name = text(value.name)
    const title = name === undefined ? undefined : safeTitle(name)
    const source = isRecord(value.source) ? value.source : undefined
    const isSubagent = parentThreadId !== undefined || (source !== undefined && 'subAgent' in source)
    const origin = isSubagent ? 'subagent' as const : undefined
    const cwd = text(value.cwd)
    const status = isRecord(value.status) ? text(value.status.type) : undefined
    const sessionId = text(value.sessionId)

    const metadata: ConversationMetadata = {
      provider: 'codex',
      nativeId: id,
      ...(title !== undefined ? { title, titleSource: 'provider' } : {}),
      createdAt,
      updatedAt,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(origin !== undefined ? { origin } : {}),
      live: status === 'active',
      persisted: value.ephemeral !== true,
      isSeeded: false,
      lineage: { childIds: [], complete: true },
    }
    drafts.push({
      metadata,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
    })
  }

  const byId = new Map<string, (typeof drafts)[number]>()
  for (const draft of drafts) {
    const existing = byId.get(draft.metadata.nativeId)
    if (existing === undefined || conversationOrder(draft.metadata) > conversationOrder(existing.metadata)) {
      byId.set(draft.metadata.nativeId, draft)
    }
  }
  const unique = [...byId.values()]
  const children = new Map<string, string[]>()
  for (const draft of unique) {
    if (draft.parentId === undefined) continue
    const list = children.get(draft.parentId) ?? []
    list.push(draft.metadata.nativeId)
    children.set(draft.parentId, list)
  }
  const byIdForLineage = new Map(unique.map((draft) => [draft.metadata.nativeId, draft]))
  for (const draft of unique) {
    draft.metadata.lineage = codexLineage(draft, byIdForLineage, children)
  }

  unique.sort((left, right) => {
    return conversationOrder(right.metadata) - conversationOrder(left.metadata)
      || right.metadata.createdAt - left.metadata.createdAt
      || left.metadata.nativeId.localeCompare(right.metadata.nativeId)
  })

  const limited = unique.slice(0, CODEX_CONVERSATION_LIMIT)
  const warnings: string[] = []
  if (skipped > 0) warnings.push(`codex-thread-metadata-skipped:${skipped}`)
  if (result.truncated || limited.length < unique.length) {
    const remaining = Math.max(unique.length - limited.length, 0)
    warnings.push(remaining > 0 ? `codex-conversations-truncated:${remaining}` : 'codex-thread-list-truncated')
  }
  return { conversations: limited.map((draft) => draft.metadata), warnings }
}

function codexLineage(
  draft: { metadata: ConversationMetadata; sessionId?: string; parentId?: string },
  byId: ReadonlyMap<string, { metadata: ConversationMetadata; sessionId?: string; parentId?: string }>,
  children: ReadonlyMap<string, string[]>,
): ConversationLineage {
  const id = draft.metadata.nativeId
  const childIds = [...(children.get(id) ?? [])].sort((left, right) => left.localeCompare(right))
  const parentId = draft.parentId
  const base = { ...(parentId !== undefined ? { parentId } : {}), childIds }
  if (parentId === undefined) {
    const rootId = draft.sessionId !== undefined && draft.sessionId !== id ? draft.sessionId : id
    return rootId === id
      ? { ...base, rootId: id, complete: true }
      : { ...base, rootId, complete: false, note: 'fork-parent-not-recorded' }
  }

  const visited = new Set<string>([id])
  let cursor = parentId
  for (;;) {
    if (visited.has(cursor)) return { ...base, complete: false, note: 'lineage-cycle' }
    visited.add(cursor)
    const ancestor = byId.get(cursor)
    if (ancestor === undefined) return { ...base, complete: false, note: 'parent-session-unavailable' }
    if (ancestor.parentId === undefined) {
      const rootId = ancestor.sessionId !== undefined && ancestor.sessionId !== ancestor.metadata.nativeId
        ? ancestor.sessionId
        : ancestor.metadata.nativeId
      return rootId === ancestor.metadata.nativeId
        ? { ...base, rootId, complete: true }
        : { ...base, rootId, complete: false, note: 'fork-parent-not-recorded' }
    }
    cursor = ancestor.parentId
  }
}

export async function listCodexThreads(
  signal: AbortSignal,
  executable = 'codex',
): Promise<CodexThreadListResult> {
  signal.throwIfAborted()
  return new Promise<CodexThreadListResult>((resolve, reject) => {
    const child = spawn(executable, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let settled = false
    let stdout = ''
    let nextId = 1
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()

    const timeout = setTimeout(() => {
      finish(new Error('codex-app-server-timeout'))
    }, CODEX_TIMEOUT_MS)

    const onAbort = (): void => {
      finish(abortError(signal.reason))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const finish = (error?: Error, value?: CodexThreadListResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      signal.removeEventListener('abort', onAbort)
      for (const request of pending.values()) request.reject(error ?? new Error('codex-app-server-closed'))
      pending.clear()
      try {
        child.stdin.end()
      } catch {
        // Ignore a pipe that already closed after the process exited.
      }
      if (child.exitCode === null) child.kill()
      if (error !== undefined) reject(error)
      else resolve(value ?? { threads: [], truncated: false })
    }

    child.on('error', () => finish(new Error('codex-app-server-unavailable')))
    child.on('exit', () => finish(new Error('codex-app-server-exited')))
    child.stdin.on('error', () => finish(new Error('codex-app-server-write-failed')))
    child.stderr.on('data', () => {
      // Drain stderr so a verbose runtime cannot block the child.
    })
    child.stderr.on('error', () => finish(new Error('codex-app-server-failed')))
    child.stdout.setEncoding('utf8')
    child.stdout.on('error', () => finish(new Error('codex-app-server-failed')))
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > 16 * 1024 * 1024) {
        finish(new Error('codex-app-server-output-too-large'))
        return
      }
      let newline = stdout.indexOf('\n')
      while (newline >= 0 && !settled) {
        const line = stdout.slice(0, newline).trim()
        stdout = stdout.slice(newline + 1)
        if (line.length > 0) handleLine(line)
        newline = stdout.indexOf('\n')
      }
    })

    const handleLine = (line: string): void => {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return
      }
      if (!isRecord(parsed) || typeof parsed.id !== 'number') return
      const pendingRequest = pending.get(parsed.id)
      if (pendingRequest === undefined) return
      pending.delete(parsed.id)
      if (parsed.error !== undefined) {
        pendingRequest.reject(new Error('codex-app-server-request-failed'))
        return
      }
      pendingRequest.resolve(parsed.result)
    }

    const request = (method: string, params: unknown): Promise<unknown> => {
      return new Promise((resolveRequest, rejectRequest) => {
        if (settled) {
          rejectRequest(new Error('codex-app-server-closed'))
          return
        }
        const id = nextId
        nextId += 1
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (error) => {
          if (error !== undefined && error !== null) {
            const entry = pending.get(id)
            pending.delete(id)
            entry?.reject(new Error('codex-app-server-write-failed'))
          }
        })
      })
    }

    void (async () => {
      try {
        await request('initialize', { clientInfo: { name: 'agent-bridge', version: '0.1.0' } })
        const threads: unknown[] = []
        let cursor: string | undefined
        for (let page = 0; page < CODEX_PAGE_LIMIT; page += 1) {
          if (signal.aborted) throw abortError(signal.reason)
          const params: JsonRecord = {
            limit: CODEX_PAGE_SIZE,
            sortKey: 'updated_at',
            sortDirection: 'desc',
            useStateDbOnly: true,
            sourceKinds: [...SOURCE_KINDS],
            ...(cursor !== undefined ? { cursor } : {}),
          }
          const result = await request('thread/list', params)
          if (!isRecord(result) || !Array.isArray(result.data)) throw new Error('codex-thread-list-invalid')
          threads.push(...result.data)
          if (threads.length >= CODEX_CONVERSATION_LIMIT) {
            finish(undefined, { threads: threads.slice(0, CODEX_CONVERSATION_LIMIT), truncated: true })
            return
          }
          const next = text(result.nextCursor)
          if (next === undefined) {
            finish(undefined, { threads, truncated: false })
            return
          }
          cursor = next
        }
        finish(undefined, { threads, truncated: true })
      } catch (error) {
        finish(error instanceof Error ? error : new Error('codex-app-server-failed'))
      }
    })()
  })
}

function safeTitle(value: string): string | undefined {
  const redacted = redactSecrets(value).text.replace(/\s+/gu, ' ').trim()
  if (redacted.length === 0) return undefined
  return redacted.slice(0, 500)
}

function conversationOrder(conversation: ConversationMetadata): number {
  return conversation.updatedAt ?? conversation.createdAt
}

function abortError(reason: unknown): Error {
  const error = new Error('conversation-refresh-aborted')
  error.name = 'AbortError'
  if (reason instanceof Error) return reason
  return error
}

function secondsMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return value * 1000
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
