import { resolveAgentToolPolicy, type AgentToolPolicy } from '../core/agent-policy.js'
import { sha256 } from '../shared/hash.js'
import type { EndpointKind } from '../shared/contracts.js'
import type { MaterializationRecord } from './contracts.js'

export interface AgentPresetPluginRow {
  id: string
  name: string
  config: Record<string, unknown>
}

export interface AgentPresetDefinition {
  id: string
  name: string
  description: string
  order: number
  plugins: AgentPresetPluginRow[]
}

export function agentPresetId(endpointId: EndpointKind, logicalName: string, artifactKey: string): string {
  const slug = logicalName.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32) || 'agent'
  return `agent-bridge-${endpointId}-${slug}-${sha256(artifactKey).slice(0, 8)}`
}

export function agentToolPluginRows(policy: AgentToolPolicy): AgentPresetPluginRow[] {
  const allowed = new Set(policy.allowed)
  const has = (tool: string): boolean => (allowed as ReadonlySet<string>).has(tool)
  const rows: AgentPresetPluginRow[] = []
  if (['read', 'read_image', 'write', 'edit'].some(has)) {
    rows.push({
      id: 'tool-fs',
      name: '@deepseek-ai/dsh-tool-fs',
      config: {
        read: has('read'),
        readImage: has('read_image'),
        write: has('write'),
        edit: has('edit'),
      },
    })
  }
  if (has('glob') && has('grep')) {
    rows.push({ id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } })
  }
  if (has('bash')) rows.push({ id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash', config: {} })
  if (has('web_search') && has('web_fetch')) rows.push({ id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: {} })
  if (has('todo_write')) rows.push({ id: 'tool-todo', name: '@deepseek-ai/dsh-tool-todo', config: {} })
  if (has('skill')) rows.push({ id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill', config: {} })
  if (has('ask_user_question')) rows.push({ id: 'tool-ask-user', name: '@deepseek-ai/dsh-tool-ask-user', config: {} })
  return rows
}

export function agentPresetDefinition(record: MaterializationRecord): AgentPresetDefinition {
  const agent = record.agent
  if (!agent) throw new Error(`agent-metadata-missing:${record.id}`)
  const policy = resolveAgentToolPolicy(agent)
  const sourceName = record.sourceEndpointId === 'claude-code'
    ? 'Claude Code'
    : record.sourceEndpointId === 'codex'
      ? 'Codex'
      : record.sourceEndpointId
  return {
    id: agentPresetId(record.sourceEndpointId, record.artifactIdentity.logicalName, record.artifactKey),
    name: `${agent.name} (${sourceName})`,
    description: agent.description || 'Imported by Agent Bridge.',
    order: 150,
    plugins: [
      {
        id: 'agent-bridge-agent',
        name: '@local/agent-bridge/agent',
        config: { recordId: record.id, prompt: record.content },
      },
      ...agentToolPluginRows(policy),
    ],
  }
}
