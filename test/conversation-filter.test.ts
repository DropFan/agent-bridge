import { describe, expect, it } from 'vitest'
import { filterConversations } from '../src/conversations/filter.js'
import type { ConversationMetadata } from '../src/conversations/contracts.js'

function conversation(overrides: Partial<ConversationMetadata>): ConversationMetadata {
  return {
    provider: 'dsh',
    nativeId: 'session-1',
    createdAt: 1,
    live: false,
    persisted: true,
    isSeeded: false,
    lineage: { childIds: [], complete: true },
    ...overrides,
  }
}

describe('conversation filtering', () => {
  const conversations = [
    conversation({ title: 'Release checklist', nativeId: 'alpha-1', cwd: '/work/agent-bridge', agentPreset: 'reviewer' }),
    conversation({ provider: 'claude-code', nativeId: 'beta-2', cwd: '/work/other' }),
    conversation({ provider: 'codex', nativeId: 'gamma-3', live: true, origin: 'subagent', duplicateGroup: 'group-1' }),
  ]

  it('matches every keyword across title, id, cwd, agent preset and provider', () => {
    expect(filterConversations(conversations, 'release bridge', 'all').map((item) => item.nativeId)).toEqual(['alpha-1'])
    expect(filterConversations(conversations, 'BETA-2', 'all').map((item) => item.nativeId)).toEqual(['beta-2'])
    expect(filterConversations(conversations, 'reviewer', 'all').map((item) => item.nativeId)).toEqual(['alpha-1'])
    expect(filterConversations(conversations, 'codex', 'all').map((item) => item.nativeId)).toEqual(['gamma-3'])
    expect(filterConversations(conversations, 'release missing', 'all')).toEqual([])
    expect(filterConversations(conversations, '   ', 'all')).toHaveLength(3)
  })

  it('filters by title, live, subagent and duplicate status', () => {
    expect(filterConversations(conversations, '', 'titled').map((item) => item.nativeId)).toEqual(['alpha-1'])
    expect(filterConversations(conversations, '', 'untitled').map((item) => item.nativeId)).toEqual(['beta-2', 'gamma-3'])
    expect(filterConversations(conversations, '', 'live').map((item) => item.nativeId)).toEqual(['gamma-3'])
    expect(filterConversations(conversations, '', 'subagent').map((item) => item.nativeId)).toEqual(['gamma-3'])
    expect(filterConversations(conversations, '', 'duplicate').map((item) => item.nativeId)).toEqual(['gamma-3'])
    expect(filterConversations(conversations, '', 'all')).toHaveLength(3)
  })

  it('searches lineage identifiers', () => {
    const lineage = conversation({ lineage: { rootId: 'root-9', parentId: 'parent-7', childIds: ['child-4'], complete: false } })
    expect(filterConversations([lineage], 'child-4', 'all')).toEqual([lineage])
    expect(filterConversations([lineage], 'root-9 parent-7', 'all')).toEqual([lineage])
  })
})
