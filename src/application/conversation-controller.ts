import type {
  ConversationCapability,
  ConversationEvent,
  ConversationExport,
  ConversationIndex,
  ConversationIndexView,
  ConversationLineage,
  ConversationMetadata,
  ConversationProvider,
  ConversationProviderReader,
  ConversationProviderSnapshot,
  ConversationProviderView,
  ConversationTitleSource,
  DshSessionQueryLike,
  ExportConversationRequest,
  SessionHeaderLike,
} from '../conversations/contracts.js'
import { formatConversationMarkdown } from '../conversations/markdown.js'
import { sha256 } from '../shared/hash.js'
import type { BridgeRepository } from '../storage/domain.js'

const DSH_PROVIDER: ConversationProvider = 'dsh'
const EXPORT_FORMAT = 'agent-bridge-derived-markdown' as const
const EXPORT_NOTICE = 'Rendered from a detached read-only DSH session snapshot. Formatting follows @deepseek-ai/dsh-session-log-export (MIT).'

export class ConversationController {
  constructor(
    private readonly repository: BridgeRepository,
    private readonly getSessionQuery: () => DshSessionQueryLike | undefined,
    private readonly providers: readonly ConversationProviderReader[] = [],
  ) {}

  overview(): ConversationIndexView {
    return {
      providers: [
        this.storedView(DSH_PROVIDER, this.dshCapability()),
        ...this.providers.map((provider) => this.storedView(provider.provider, provider.capability())),
      ],
    }
  }

  async refresh(signal: AbortSignal): Promise<ConversationIndexView> {
    signal.throwIfAborted()
    const providers: ConversationProviderView[] = [await this.refreshDsh(signal)]
    for (const provider of this.providers) {
      signal.throwIfAborted()
      providers.push(await this.refreshProvider(provider, signal))
    }
    return { providers }
  }

  async exportMarkdown(request: ExportConversationRequest): Promise<ConversationExport> {
    if (typeof request.conversationId !== 'string' || request.conversationId.length === 0 || request.conversationId.length > 256) {
      throw new Error('invalid-conversation-id')
    }
    const index = this.repository.getConversationIndex(DSH_PROVIDER)
    if (index === undefined) throw new Error('conversation-index-unavailable')
    const entry = index.conversations.find((conversation) => conversation.nativeId === request.conversationId)
    if (entry === undefined) throw new Error('conversation-not-indexed')

    const sessionQuery = this.requireSessionQuery()
    const snapshot = await sessionQuery.readSession(request.conversationId)
    if (snapshot.session.id !== request.conversationId) throw new Error('conversation-identity-mismatch')
    return {
      conversationId: request.conversationId,
      ...(entry.title !== undefined ? { title: entry.title } : {}),
      markdown: formatConversationMarkdown(snapshot.events),
      generatedAt: new Date().toISOString(),
      format: EXPORT_FORMAT,
      notices: [EXPORT_NOTICE],
    }
  }

  private async refreshDsh(signal: AbortSignal): Promise<ConversationProviderView> {
    const sessionQuery = this.sessionQuery()
    if (sessionQuery === undefined) {
      return this.storedView(DSH_PROVIDER, { available: false, reason: 'session-query-unavailable' })
    }
    try {
      const snapshot = await readDshMetadata(sessionQuery, signal)
      const index = this.createIndex(DSH_PROVIDER, snapshot)
      await this.repository.putConversationIndex(index)
      return { provider: DSH_PROVIDER, index, capability: { available: true } }
    } catch (error) {
      if (signal.aborted) throw error
      return this.storedView(DSH_PROVIDER, { available: false, reason: 'refresh-failed' })
    }
  }

  private async refreshProvider(provider: ConversationProviderReader, signal: AbortSignal): Promise<ConversationProviderView> {
    try {
      const snapshot = await provider.refresh(signal)
      const index = this.createIndex(provider.provider, snapshot)
      await this.repository.putConversationIndex(index)
      return { provider: provider.provider, index, capability: { available: true } }
    } catch (error) {
      if (signal.aborted) throw error
      return this.storedView(provider.provider, { available: false, reason: 'refresh-failed' })
    }
  }

  private createIndex(provider: ConversationProvider, snapshot: ConversationProviderSnapshot): ConversationIndex {
    const conversations = snapshot.conversations.map((conversation) => ({ ...conversation, provider }))
    markDuplicateCandidates(conversations)
    return {
      provider,
      revision: sha256(JSON.stringify(conversations)),
      generatedAt: new Date().toISOString(),
      conversations,
      warnings: [...snapshot.warnings],
    }
  }

  private storedView(provider: ConversationProvider, capability: ConversationCapability): ConversationProviderView {
    const index = this.repository.getConversationIndex(provider)
    return {
      provider,
      ...(index !== undefined ? { index } : {}),
      capability,
    }
  }

  private dshCapability(): ConversationCapability {
    return this.sessionQuery() === undefined
      ? { available: false, reason: 'session-query-unavailable' }
      : { available: true }
  }

  private requireSessionQuery(): DshSessionQueryLike {
    const sessionQuery = this.sessionQuery()
    if (sessionQuery === undefined) throw new Error('conversation-session-query-unavailable')
    return sessionQuery
  }

  private sessionQuery(): DshSessionQueryLike | undefined {
    const sessionQuery = this.getSessionQuery()
    if (sessionQuery === undefined) return undefined
    if (
      typeof sessionQuery.listSessions !== 'function'
      || typeof sessionQuery.readTitleSnapshots !== 'function'
      || typeof sessionQuery.readSession !== 'function'
    ) return undefined
    return sessionQuery
  }
}

async function readDshMetadata(
  sessionQuery: DshSessionQueryLike,
  signal: AbortSignal,
): Promise<ConversationProviderSnapshot> {
  signal.throwIfAborted()
  const records = await sessionQuery.listSessions(signal)
  signal.throwIfAborted()

  const ids = [...new Set(records.map((record) => record.header.id))]
  const titleResults = ids.length === 0
    ? []
    : await sessionQuery.readTitleSnapshots(ids, signal)
  signal.throwIfAborted()

  const titles = new Map<string, { title?: string; titleSource?: ConversationTitleSource; titleUpdatedAt?: number }>()
  let rejectedTitles = 0
  for (const result of titleResults) {
    if (result.status === 'rejected') {
      rejectedTitles += 1
      continue
    }
    const title = result.value.title
    if (title === undefined) continue
    const source = title.source.kind
    const titleSource: ConversationTitleSource | undefined =
      source === 'fallback' || source === 'user' || source === 'provider' ? source : undefined
    titles.set(result.sessionId, {
      title: title.title,
      ...(titleSource !== undefined ? { titleSource } : {}),
      titleUpdatedAt: title.updatedAt,
    })
  }

  const headers = new Map<string, SessionHeaderLike>()
  for (const record of records) headers.set(record.header.id, record.header)
  const children = new Map<string, string[]>()
  for (const record of records) {
    const parentId = record.header.parentSession
    if (parentId === undefined) continue
    const siblings = children.get(parentId) ?? []
    siblings.push(record.header.id)
    children.set(parentId, siblings)
  }

  const conversations: ConversationMetadata[] = records.map((record) => {
    const header = record.header
    const title = titles.get(header.id)
    const origin = header.origin === 'subagent' || header.origin === 'side' || header.origin === 'rewind'
      ? header.origin
      : undefined
    const lineage = lineageFor(header, headers, children)
    return {
      provider: DSH_PROVIDER,
      nativeId: header.id,
      ...(title?.title !== undefined ? { title: title.title } : {}),
      ...(title?.titleSource !== undefined ? { titleSource: title.titleSource } : {}),
      ...(title?.titleUpdatedAt !== undefined ? { titleUpdatedAt: title.titleUpdatedAt } : {}),
      createdAt: header.createdAt,
      ...(header.cwd !== undefined ? { cwd: header.cwd } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(header.delegationDepth !== undefined ? { delegationDepth: header.delegationDepth } : {}),
      ...(header.agentPreset !== undefined ? { agentPreset: header.agentPreset } : {}),
      live: record.live,
      persisted: record.persisted,
      isSeeded: header.isSeeded === true,
      ...(record.formatStatus !== undefined ? { formatStatus: record.formatStatus } : {}),
      lineage,
    }
  })

  return {
    conversations,
    warnings: rejectedTitles > 0 ? [`conversation-title-observation-failed:${rejectedTitles}`] : [],
  }
}

function lineageFor(
  header: SessionHeaderLike,
  headers: ReadonlyMap<string, SessionHeaderLike>,
  children: ReadonlyMap<string, string[]>,
): ConversationLineage {
  const parentId = header.parentSession
  const childIds = [...(children.get(header.id) ?? [])].sort((left, right) => left.localeCompare(right))
  const base = {
    ...(parentId !== undefined ? { parentId } : {}),
    childIds,
  }
  if (parentId === undefined) {
    return header.isSeeded === true
      ? { ...base, rootId: header.id, complete: false, note: 'fork-parent-not-recorded' }
      : { ...base, rootId: header.id, complete: true }
  }

  const visited = new Set<string>([header.id])
  let cursor = parentId
  for (;;) {
    if (visited.has(cursor)) return { ...base, complete: false, note: 'lineage-cycle' }
    visited.add(cursor)
    const ancestor = headers.get(cursor)
    if (ancestor === undefined) return { ...base, complete: false, note: 'parent-session-unavailable' }
    if (ancestor.parentSession === undefined) {
      return ancestor.isSeeded === true
        ? { ...base, rootId: ancestor.id, complete: false, note: 'fork-parent-not-recorded' }
        : { ...base, rootId: ancestor.id, complete: true }
    }
    cursor = ancestor.parentSession
  }
}

function markDuplicateCandidates(conversations: ConversationMetadata[]): void {
  const groups = new Map<string, ConversationMetadata[]>()
  for (const conversation of conversations) {
    const key = JSON.stringify([
      conversation.title ?? '',
      conversation.createdAt,
      conversation.cwd ?? '',
      conversation.origin ?? '',
      conversation.isSeeded,
      conversation.lineage.parentId ?? '',
      conversation.delegationDepth ?? '',
      conversation.agentPreset ?? '',
    ])
    const group = groups.get(key) ?? []
    group.push(conversation)
    groups.set(key, group)
  }
  for (const [key, group] of groups) {
    if (group.length < 2) continue
    const duplicateGroup = sha256(key)
    for (const conversation of group) conversation.duplicateGroup = duplicateGroup
  }
}

export type { ConversationEvent }
