import { describe, expect, it } from 'vitest'
import { ConversationController } from '../src/application/conversation-controller.js'
import type {
  ConversationEvent,
  DshSessionQueryLike,
  SessionHeaderLike,
  SessionLogSnapshotLike,
  SessionRecordLike,
  SessionTitleObservationResultLike,
} from '../src/conversations/contracts.js'
import { sha256 } from '../src/shared/hash.js'
import { MemoryBridgeRepository } from '../src/storage/domain.js'

function header(id: string, overrides: Partial<SessionHeaderLike> = {}): SessionHeaderLike {
  return { id, createdAt: 1000, cwd: '/repo', isSeeded: false, ...overrides }
}

function record(headerValue: SessionHeaderLike, overrides: Partial<SessionRecordLike> = {}): SessionRecordLike {
  return { header: headerValue, live: false, persisted: true, ...overrides }
}

function fakeQuery(
  records: SessionRecordLike[],
  titles: SessionTitleObservationResultLike[],
  snapshots: Record<string, SessionLogSnapshotLike> = {},
): DshSessionQueryLike & { readIds: string[] } {
  const readIds: string[] = []
  return {
    readIds,
    async listSessions() { return records },
    async readTitleSnapshots() { return titles },
    async readSession(sessionId) {
      readIds.push(sessionId)
      const snapshot = snapshots[sessionId]
      if (snapshot === undefined) throw new Error('session-not-found')
      return snapshot
    },
  }
}

describe('ConversationController', () => {
  it('builds a metadata-only index with title and lineage diagnostics', async () => {
    const records = [
      record(header('root')),
      record(header('child', { parentSession: 'root' })),
      record(header('seeded', { isSeeded: true })),
      record(header('orphan', { parentSession: 'missing' })),
      record(header('dup-a', { agentPreset: 'reviewer' })),
      record(header('dup-b', { agentPreset: 'reviewer' })),
    ]
    const titles: SessionTitleObservationResultLike[] = [
      { sessionId: 'root', status: 'fulfilled', value: { session: records[0]!.header, title: { title: 'Root title', updatedAt: 2000, source: { kind: 'user' } } } },
      { sessionId: 'child', status: 'fulfilled', value: { session: records[1]!.header, title: { title: 'Child title', updatedAt: 2001, source: { kind: 'provider' } } } },
      { sessionId: 'seeded', status: 'rejected', reason: 'observation-failed' },
    ]
    const query = fakeQuery(records, titles)
    const repository = new MemoryBridgeRepository()
    const controller = new ConversationController(repository, () => query)

    const view = await controller.refresh(new AbortController().signal)
    const dsh = view.providers.find(provider => provider.provider === 'dsh')
    expect(dsh?.capability).toEqual({ available: true })
    expect(dsh?.index?.conversations).toHaveLength(6)
    expect(dsh?.index?.warnings).toEqual(['conversation-title-observation-failed:1'])
    expect(query.readIds).toEqual([])

    const root = dsh?.index?.conversations.find(item => item.nativeId === 'root')
    const child = dsh?.index?.conversations.find(item => item.nativeId === 'child')
    const seeded = dsh?.index?.conversations.find(item => item.nativeId === 'seeded')
    const orphan = dsh?.index?.conversations.find(item => item.nativeId === 'orphan')
    expect(root).toMatchObject({ title: 'Root title', titleSource: 'user', titleUpdatedAt: 2000 })
    expect(root?.lineage).toEqual({ rootId: 'root', childIds: ['child'], complete: true })
    expect(child?.lineage).toEqual({ rootId: 'root', parentId: 'root', childIds: [], complete: true })
    expect(seeded?.lineage).toEqual({ rootId: 'seeded', childIds: [], complete: false, note: 'fork-parent-not-recorded' })
    expect(seeded?.title).toBeUndefined()
    expect(orphan?.lineage).toEqual({ parentId: 'missing', childIds: [], complete: false, note: 'parent-session-unavailable' })
    const dupA = dsh?.index?.conversations.find(item => item.nativeId === 'dup-a')
    const dupB = dsh?.index?.conversations.find(item => item.nativeId === 'dup-b')
    expect(dupA?.duplicateGroup).toBe(dupB?.duplicateGroup)
    expect(dupA?.duplicateGroup).toBeTypeOf('string')
    expect(repository.getConversationIndex('dsh')?.revision).toBe(sha256(JSON.stringify(dsh?.index?.conversations)))
    expect(JSON.stringify(repository.getConversationIndex('dsh'))).not.toContain('turn/start')
  })

  it('marks cycles and exports only indexed sessions', async () => {
    const records = [
      record(header('a', { parentSession: 'b' })),
      record(header('b', { parentSession: 'a' })),
    ]
    const events: ConversationEvent[] = [
      { type: 'session/title', data: { title: 'Review' } },
      { type: 'turn/start', data: {} },
      { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check this.' }] } },
      { type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'Looks good.' }] } } },
      { type: 'turn/end', data: {} },
    ]
    const query = fakeQuery(records, [], { a: { session: records[0]!.header, inheritedEventCount: 0, events } })
    const repository = new MemoryBridgeRepository()
    const controller = new ConversationController(repository, () => query)

    const view = await controller.refresh(new AbortController().signal)
    const dsh = view.providers.find(provider => provider.provider === 'dsh')
    expect(dsh?.index?.conversations.every(item => item.lineage.note === 'lineage-cycle')).toBe(true)

    await expect(controller.exportMarkdown({ conversationId: 'missing' })).rejects.toThrow('conversation-not-indexed')
    const exported = await controller.exportMarkdown({ conversationId: 'a' })
    expect(query.readIds).toEqual(['a'])
    expect(exported).toMatchObject({ conversationId: 'a', format: 'agent-bridge-derived-markdown' })
    expect(exported.markdown).toContain('# Review')
    expect(exported.markdown).toContain('> Check this.')
    expect(exported.markdown).toContain('Looks good.')
    expect(exported.notices.join(' ')).toContain('MIT')
  })

  it('capability-gates when the DSH session query service is unavailable', async () => {
    const repository = new MemoryBridgeRepository()
    const controller = new ConversationController(repository, () => undefined)
    expect(controller.overview()).toEqual({
      providers: [{
        provider: 'dsh',
        capability: { available: false, reason: 'session-query-unavailable' },
      }],
    })
    await expect(controller.refresh(new AbortController().signal)).resolves.toEqual({
      providers: [{
        provider: 'dsh',
        capability: { available: false, reason: 'session-query-unavailable' },
      }],
    })
    await expect(controller.exportMarkdown({ conversationId: 'a' })).rejects.toThrow('conversation-index-unavailable')
  })

  it('refreshes independent providers and keeps a stored index when one refresh fails', async () => {
    const repository = new MemoryBridgeRepository()
    const query = fakeQuery([record(header('root'))], [])
    const claude = {
      provider: 'claude-code' as const,
      capability: () => ({ available: true }),
      refresh: async () => ({
        conversations: [{
          provider: 'claude-code' as const,
          nativeId: 'claude-session',
          title: 'Claude title',
          createdAt: 1000,
          live: false,
          persisted: true,
          isSeeded: false,
          lineage: { childIds: [], complete: false, note: 'lineage-unavailable' as const },
        }],
        warnings: ['claude-test-warning'],
      }),
    }
    await repository.putConversationIndex({
      provider: 'codex',
      revision: 'stored-codex',
      generatedAt: '2026-01-01T00:00:00.000Z',
      conversations: [],
      warnings: [],
    })
    const codex = {
      provider: 'codex' as const,
      capability: () => ({ available: true }),
      refresh: async () => { throw new Error('codex-refresh-failed') },
    }
    const controller = new ConversationController(repository, () => query, [claude, codex])

    const view = await controller.refresh(new AbortController().signal)
    expect(view.providers.map(provider => provider.provider)).toEqual(['dsh', 'claude-code', 'codex'])
    expect(view.providers.find(provider => provider.provider === 'claude-code')?.index?.conversations[0]?.title).toBe('Claude title')
    const failedCodex = view.providers.find(provider => provider.provider === 'codex')
    expect(failedCodex?.capability).toEqual({ available: false, reason: 'refresh-failed' })
    expect(failedCodex?.index?.revision).toBe('stored-codex')
  })
})
