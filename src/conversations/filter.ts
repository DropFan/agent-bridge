import type { ConversationMetadata } from './contracts.js'

export type ConversationStatusFilter = 'all' | 'titled' | 'untitled' | 'live' | 'subagent' | 'duplicate'

function hasTitle(conversation: ConversationMetadata): boolean {
  return typeof conversation.title === 'string' && conversation.title.trim().length > 0
}

function matchesStatus(conversation: ConversationMetadata, status: ConversationStatusFilter): boolean {
  switch (status) {
    case 'titled':
      return hasTitle(conversation)
    case 'untitled':
      return !hasTitle(conversation)
    case 'live':
      return conversation.live
    case 'subagent':
      return conversation.origin === 'subagent'
    case 'duplicate':
      return Boolean(conversation.duplicateGroup)
    default:
      return true
  }
}

function searchableText(conversation: ConversationMetadata): string {
  return [
    conversation.title,
    conversation.nativeId,
    conversation.cwd,
    conversation.agentPreset,
    conversation.origin,
    conversation.provider,
    conversation.lineage.rootId,
    conversation.lineage.parentId,
    ...conversation.lineage.childIds,
  ]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .join(' ')
    .toLocaleLowerCase()
}

export function filterConversations(
  conversations: readonly ConversationMetadata[],
  query: string,
  status: ConversationStatusFilter,
): ConversationMetadata[] {
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean)
  return conversations.filter((conversation) => {
    if (!matchesStatus(conversation, status)) return false
    if (!tokens.length) return true
    const text = searchableText(conversation)
    return tokens.every((token) => text.includes(token))
  })
}
