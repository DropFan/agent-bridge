import type { PortableAgentDefinition } from '../shared/contracts.js'

export type DshAgentTool =
  | 'read'
  | 'read_image'
  | 'write'
  | 'edit'
  | 'glob'
  | 'grep'
  | 'bash'
  | 'web_search'
  | 'web_fetch'
  | 'todo_write'
  | 'skill'
  | 'ask_user_question'

export interface AgentToolPolicy {
  allowed: DshAgentTool[]
  denied: DshAgentTool[]
  warnings: string[]
}

const CLAUDE_TOOL_MAP: Record<string, DshAgentTool[]> = {
  read: ['read', 'read_image'],
  write: ['write'],
  edit: ['edit'],
  multiedit: ['edit'],
  bash: ['bash'],
  glob: ['glob'],
  grep: ['grep'],
  webfetch: ['web_fetch'],
  websearch: ['web_search'],
  todowrite: ['todo_write'],
  skill: ['skill'],
  askuserquestion: ['ask_user_question'],
}

const READ_ONLY_DEFAULT: DshAgentTool[] = ['read', 'read_image', 'glob', 'grep']

export function resolveAgentToolPolicy(agent: PortableAgentDefinition): AgentToolPolicy {
  const warnings: string[] = []
  const denied = new Set<DshAgentTool>()
  const requested = new Set<DshAgentTool>()

  if (agent.tools === undefined) {
    for (const tool of READ_ONLY_DEFAULT) requested.add(tool)
  } else {
    for (const raw of agent.tools) {
      const entry = parseToolEntry(raw)
      if (!entry) {
        warnings.push(`unsupported-agent-tool:${raw}`)
        continue
      }
      const mapped = CLAUDE_TOOL_MAP[entry.name]
      if (!mapped) {
        warnings.push(`unsupported-agent-tool:${entry.base}`)
        continue
      }
      if (entry.restricted) {
        for (const tool of mapped) denied.add(tool)
        warnings.push(`agent-tool-pattern-denied:${entry.base}`)
        continue
      }
      for (const tool of mapped) requested.add(tool)
    }
  }

  for (const raw of agent.disallowedTools ?? []) {
    const entry = parseToolEntry(raw)
    if (!entry) continue
    const mapped = CLAUDE_TOOL_MAP[entry.name]
    if (mapped) for (const tool of mapped) denied.add(tool)
  }

  for (const tool of denied) requested.delete(tool)

  if (requested.has('glob') !== requested.has('grep')) {
    if (requested.has('glob') || requested.has('grep')) warnings.push('agent-tool-group-unavailable:glob-grep')
    requested.delete('glob')
    requested.delete('grep')
  }
  if (requested.has('web_search') !== requested.has('web_fetch')) {
    if (requested.has('web_search') || requested.has('web_fetch')) warnings.push('agent-tool-group-unavailable:web_search-web_fetch')
    requested.delete('web_search')
    requested.delete('web_fetch')
  }

  return {
    allowed: [...requested].sort(),
    denied: [...denied].sort(),
    warnings: [...new Set(warnings)],
  }
}

function parseToolEntry(raw: string): { name: string; base: string; restricted: boolean } | undefined {
  const match = /^([A-Za-z][A-Za-z0-9_-]*)(?:\(([\s\S]*)\))?$/u.exec(raw.trim())
  if (!match?.[1]) return undefined
  const rest = match[2]
  return { name: match[1].toLowerCase(), base: match[1], restricted: rest !== undefined && rest.trim().length > 0 }
}
