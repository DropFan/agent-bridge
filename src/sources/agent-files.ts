import type { EndpointKind, PortableAgentDefinition } from '../shared/contracts.js'

const CLAUDE_ALLOWED_FIELDS = new Set(['name', 'description', 'model', 'tools', 'disallowedTools', 'color'])
const CODEX_ALLOWED_FIELDS = new Set([
  'name',
  'description',
  'developer_instructions',
  'model',
  'model_reasoning_effort',
  'model_reasoning_summary',
  'model_verbosity',
])
const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u

export function parseAgentFile(endpointId: EndpointKind, content: string, fallbackName: string): PortableAgentDefinition | undefined {
  if (endpointId === 'claude-code') return parseClaudeAgent(content, fallbackName)
  if (endpointId === 'codex') return parseCodexAgent(content)
  return undefined
}

function parseClaudeAgent(content: string, fallbackName: string): PortableAgentDefinition | undefined {
  const split = splitFrontmatter(content)
  if (!split) return undefined
  const { values, keys } = readFrontmatter(split.frontmatter)
  const name = (values.get('name') || fallbackName).trim()
  const description = values.get('description')?.trim() ?? ''
  const prompt = split.body.trim()
  if (!AGENT_NAME.test(name) || !description || !prompt) return undefined

  const unsupportedFields: string[] = []
  for (const key of keys) {
    if (!CLAUDE_ALLOWED_FIELDS.has(key)) unsupportedFields.push(key)
  }
  const toolsValue = values.get('tools')
  const tools = toolsValue === undefined ? undefined : parseToolList(toolsValue)
  if (toolsValue !== undefined && tools === undefined) unsupportedFields.push('tools')
  const disallowedValue = values.get('disallowedTools')
  const disallowedTools = disallowedValue === undefined ? undefined : parseToolList(disallowedValue)
  if (disallowedValue !== undefined && disallowedTools === undefined) unsupportedFields.push('disallowedTools')
  const model = values.get('model')?.trim() || undefined

  return {
    name,
    description,
    prompt,
    ...(model ? { model } : {}),
    ...(tools ? { tools } : {}),
    ...(disallowedTools ? { disallowedTools } : {}),
    unsupportedFields: [...new Set(unsupportedFields)].sort(),
  }
}

function parseCodexAgent(content: string): PortableAgentDefinition | undefined {
  const parsed = parseToml(content)
  if (!parsed) return undefined
  const { values, keys } = parsed
  const name = values.get('name')?.trim() ?? ''
  const description = values.get('description')?.trim() ?? ''
  const prompt = values.get('developer_instructions')?.trim() ?? ''
  if (!AGENT_NAME.test(name) || !description || !prompt) return undefined
  const unsupportedFields = [...new Set(keys.filter((key) => !CODEX_ALLOWED_FIELDS.has(key)))].sort()
  const model = values.get('model')?.trim() || undefined

  return {
    name,
    description,
    prompt,
    ...(model ? { model } : {}),
    unsupportedFields,
  }
}

function splitFrontmatter(content: string): { frontmatter: string; body: string } | undefined {
  if (!content.startsWith('---\n')) return undefined
  const end = content.indexOf('\n---\n', 4)
  if (end < 0) return undefined
  return { frontmatter: content.slice(4, end), body: content.slice(end + 5) }
}

function readFrontmatter(frontmatter: string): { values: Map<string, string>; keys: string[] } {
  const values = new Map<string, string>()
  const keys: string[] = []
  for (const line of frontmatter.split('\n')) {
    const match = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/u.exec(line)
    if (!match?.[1]) continue
    keys.push(match[1])
    values.set(match[1], unquote(match[2] ?? ''))
  }
  return { values, keys }
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseToolList(value: string): string[] | undefined {
  let trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) trimmed = trimmed.slice(1, -1)
  const items = trimmed.split(',').map((item) => unquote(item)).filter(Boolean)
  return items.length > 0 ? items : undefined
}

function parseToml(content: string): { values: Map<string, string>; keys: string[] } | undefined {
  const lines = content.split('\n')
  const values = new Map<string, string>()
  const keys: string[] = []
  let table: string | undefined

  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index]!
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('[')) {
      const match = /^\[\[?([^\]]+)\]\]?\s*(?:#.*)?$/u.exec(trimmed)
      if (!match?.[1]) return undefined
      table = match[1].trim()
      keys.push(table)
      continue
    }
    const assignment = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/u.exec(trimmed)
    if (!assignment?.[1] || assignment[2] === undefined) return undefined
    const key = table ? `${table}.${assignment[1]}` : assignment[1]
    keys.push(key)
    const rawValue = assignment[2].trim()
    let value: string
    if (rawValue.startsWith('"""') || rawValue.startsWith("'''")) {
      const delimiter = rawValue.slice(0, 3)
      const rest = rawValue.slice(3)
      const closing = rest.indexOf(delimiter)
      if (closing >= 0) {
        value = rest.slice(0, closing)
      } else {
        const parts = [rest]
        let closed = false
        for (index = index + 1; index < lines.length; index++) {
          const next = lines[index]!
          const at = next.indexOf(delimiter)
          if (at >= 0) {
            parts.push(next.slice(0, at))
            closed = true
            break
          }
          parts.push(next)
        }
        if (!closed) return undefined
        value = parts.join('\n')
      }
      if (value.startsWith('\n')) value = value.slice(1)
      if (delimiter === '"""') value = unescapeBasic(value)
    } else if (rawValue.startsWith('"')) {
      const end = closingQuote(rawValue, '"')
      if (end < 0) return undefined
      value = unescapeBasic(rawValue.slice(1, end))
    } else if (rawValue.startsWith("'")) {
      const end = rawValue.indexOf("'", 1)
      if (end < 0) return undefined
      value = rawValue.slice(1, end)
    } else {
      value = rawValue.replace(/\s+#.*$/u, '').trim()
    }
    values.set(key, value)
  }

  return { values, keys }
}

function closingQuote(value: string, quote: string): number {
  for (let index = 1; index < value.length; index++) {
    if (value[index] === '\\') {
      index++
      continue
    }
    if (value[index] === quote) return index
  }
  return -1
}

function unescapeBasic(value: string): string {
  return value.replace(/\\(["\\nrt])/gu, (_match, char: string) => {
    if (char === 'n') return '\n'
    if (char === 'r') return '\r'
    if (char === 't') return '\t'
    return char === '"' ? '"' : '\\'
  })
}
