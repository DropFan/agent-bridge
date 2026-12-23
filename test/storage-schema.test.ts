import { describe, expect, it } from 'vitest'
import { agentBridgeDomainSpec } from '../src/storage/domain.js'
import type { ConversationIndex } from '../src/conversations/contracts.js'
import type { MaterializationRecord } from '../src/materialization/contracts.js'
import type { ImportPlan } from '../src/planning/contracts.js'
import type { ScanSnapshot } from '../src/shared/contracts.js'

function parse<T>(table: string, value: unknown): T {
  const tables = agentBridgeDomainSpec.tables as unknown as Record<string, { valueSchema: { parse(input: unknown): T } }>
  return tables[table]!.valueSchema.parse(value)
}

const agent = {
  name: 'reviewer',
  description: 'Reviews code',
  prompt: 'Review carefully.',
  model: 'inherit',
  tools: ['Read', 'Grep', 'Glob'],
  disallowedTools: [],
  unsupportedFields: [],
}

const identity = { kind: 'agent' as const, scope: 'user' as const, logicalName: 'reviewer' }

describe('agent bridge storage schemas', () => {
  it('round-trips agent scan artifacts, agent plans, and agent materializations', () => {
    const scan: ScanSnapshot = {
      id: 'scan', revision: 1, startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:01Z', state: 'success',
      endpoints: [], warnings: [],
      artifacts: [{
        artifact: {
          identity, source: { endpointId: 'claude-code', nativeRef: '/safe/reviewer.md', observedRevision: 'r' },
          title: 'reviewer', description: 'Reviews code', normalizedContent: 'Review carefully.', contentHash: 'hash',
          sensitivity: 'public', resources: [], agent,
        },
        compatibility: { level: 'adapted', targetKind: 'agent-preset', risk: 'medium', summary: '', losses: [], blockers: [] },
      }],
    }
    expect(parse<ScanSnapshot>('scan_snapshots', scan).artifacts[0]?.artifact.agent).toEqual(agent)

    const plan: ImportPlan = {
      id: 'plan', createdAt: '2026-01-01T00:00:02Z', scanId: 'scan', scanRevision: 1, projectLinkRevision: 0, targetRevision: 'target',
      sourceEndpointIds: ['claude-code'], targetEnvironmentIds: ['imported-claude-code'], warnings: [], blockers: [], digest: 'digest',
      operations: [{
        id: 'op', artifactKey: 'claude-code:agent:user::reviewer', artifactIdentity: identity, sourceEndpointId: 'claude-code',
        targetEnvironmentId: 'imported-claude-code', targetKind: 'agent-preset', action: 'register', state: 'proposed',
        expectedSourceHash: 'hash', expectedTargetRevision: 'target', afterHash: 'hash', risk: 'medium',
        compatibility: { level: 'adapted', targetKind: 'agent-preset', risk: 'medium', summary: '', losses: [], blockers: [] },
        approvalRequired: true, reasons: [],
      }],
    }
    expect(parse<ImportPlan>('import_plans', plan).operations[0]?.targetKind).toBe('agent-preset')

    const record: MaterializationRecord = {
      id: 'm', artifactKey: 'claude-code:agent:user::reviewer', artifactIdentity: identity, sourceEndpointId: 'claude-code',
      environmentId: 'imported-claude-code', targetKind: 'agent-preset', content: 'Review carefully.', contentHash: 'hash',
      agent, enabled: true, createdAt: '', updatedAt: '', runId: 'r',
    }
    expect(parse<MaterializationRecord>('materializations', record).agent).toEqual(agent)
  })

  it('round-trips metadata-only conversation indexes', () => {
    const index: ConversationIndex = {
      provider: 'dsh', revision: 'revision', generatedAt: '2026-01-01T00:00:00Z', warnings: [],
      conversations: [{
        provider: 'dsh', nativeId: 'session', title: 'Title', titleSource: 'user', titleUpdatedAt: 2,
        createdAt: 1, cwd: '/repo', live: false, persisted: true, isSeeded: false, lineage: { rootId: 'session', childIds: [], complete: true },
      }],
    }
    expect(parse<ConversationIndex>('conversation_index', index)).toEqual(index)
    const claude: ConversationIndex = {
      provider: 'claude-code', revision: 'claude-revision', generatedAt: '2026-01-01T00:00:00Z', warnings: [],
      conversations: [{
        provider: 'claude-code', nativeId: 'claude-session', title: 'Claude title', titleSource: 'provider',
        createdAt: 1, updatedAt: 3, live: false, persisted: true, isSeeded: false,
        lineage: { childIds: [], complete: false, note: 'lineage-unavailable' },
      }],
    }
    expect(parse<ConversationIndex>('conversation_index', claude)).toEqual(claude)
    const codex: ConversationIndex = {
      provider: 'codex', revision: 'codex-revision', generatedAt: '2026-01-01T00:00:00Z', warnings: [],
      conversations: [{
        provider: 'codex', nativeId: 'thread', createdAt: 1, updatedAt: 2, live: true, persisted: true,
        isSeeded: false, lineage: { rootId: 'thread', childIds: [], complete: true },
      }],
    }
    expect(parse<ConversationIndex>('conversation_index', codex)).toEqual(codex)
  })
})
