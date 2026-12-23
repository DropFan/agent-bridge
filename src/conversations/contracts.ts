export type ConversationProvider = 'dsh' | 'claude-code' | 'codex'
export type ConversationTitleSource = 'fallback' | 'user' | 'provider'
export type ConversationOrigin = 'subagent' | 'side' | 'rewind'
export type ConversationLineageNote = 'fork-parent-not-recorded' | 'parent-session-unavailable' | 'lineage-cycle' | 'lineage-unavailable'

export interface ConversationLineage {
  rootId?: string
  parentId?: string
  childIds: string[]
  complete: boolean
  note?: ConversationLineageNote
}

export interface ConversationMetadata {
  provider: ConversationProvider
  nativeId: string
  title?: string
  titleSource?: ConversationTitleSource
  titleUpdatedAt?: number
  createdAt: number
  updatedAt?: number
  cwd?: string
  origin?: ConversationOrigin
  delegationDepth?: number
  agentPreset?: string
  live: boolean
  persisted: boolean
  isSeeded: boolean
  formatStatus?: 'current' | 'migration-required'
  lineage: ConversationLineage
  duplicateGroup?: string
}

export interface ConversationIndex {
  provider: ConversationProvider
  revision: string
  generatedAt: string
  conversations: ConversationMetadata[]
  warnings: string[]
}

export interface ConversationCapability {
  available: boolean
  reason?: string
}

export interface ConversationIndexView {
  providers: ConversationProviderView[]
}

export interface ConversationProviderView {
  provider: ConversationProvider
  index?: ConversationIndex
  capability: ConversationCapability
}

export interface ConversationProviderSnapshot {
  conversations: ConversationMetadata[]
  warnings: string[]
}

export interface ConversationProviderReader {
  readonly provider: ConversationProvider
  capability(): ConversationCapability
  refresh(signal: AbortSignal): Promise<ConversationProviderSnapshot>
}

export interface RefreshConversationsRequest {}

export interface ExportConversationRequest {
  conversationId: string
}

export interface ConversationExport {
  conversationId: string
  title?: string
  markdown: string
  generatedAt: string
  format: 'agent-bridge-derived-markdown'
  notices: string[]
}

export interface ConversationContentBlock {
  readonly type: string
  readonly text?: string
  readonly attachment?: {
    readonly name?: string
    readonly width?: number
    readonly height?: number
    readonly bytes?: number
  }
}

export interface ConversationMessageLike {
  readonly content: readonly ConversationContentBlock[]
  readonly toolCallId?: string | number
  readonly isError?: boolean
}

export interface ConversationEvent {
  readonly type: string
  readonly surfaceOp?: string
  readonly data: {
    readonly title?: string
    readonly source?: { readonly kind: string }
    readonly content?: readonly ConversationContentBlock[]
    readonly message?: ConversationMessageLike
    readonly name?: string
    readonly arguments?: string
    readonly callId?: string | number
    readonly error?: { readonly reason?: string }
  }
}

export interface SessionHeaderLike {
  readonly id: string
  readonly createdAt: number
  readonly cwd?: string
  readonly parentSession?: string
  readonly isSeeded?: boolean
  readonly origin?: string
  readonly delegationDepth?: number
  readonly agentPreset?: string
}

export interface SessionRecordLike {
  readonly header: SessionHeaderLike
  readonly live: boolean
  readonly persisted: boolean
  readonly formatStatus?: 'current' | 'migration-required'
}

export interface SessionTitleSnapshotLike {
  readonly title: string
  readonly updatedAt: number
  readonly source: { readonly kind: string }
}

export interface SessionTitleObservationLike {
  readonly session: SessionHeaderLike
  readonly title?: SessionTitleSnapshotLike
}

export type SessionTitleObservationResultLike =
  | {
    readonly sessionId: string
    readonly status: 'fulfilled'
    readonly value: SessionTitleObservationLike
  }
  | {
    readonly sessionId: string
    readonly status: 'rejected'
    readonly reason: unknown
  }

export interface SessionLogSnapshotLike {
  readonly session: SessionHeaderLike
  readonly inheritedEventCount: number
  readonly events: readonly ConversationEvent[]
}

export interface DshSessionQueryLike {
  listSessions(signal?: AbortSignal): Promise<SessionRecordLike[]>
  readTitleSnapshots(sessionIds: string[], signal?: AbortSignal): Promise<SessionTitleObservationResultLike[]>
  readSession(sessionId: string): Promise<SessionLogSnapshotLike>
}
