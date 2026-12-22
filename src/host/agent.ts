import type { Context } from '@deepseek-ai/cordis'

export const name = 'agent-bridge-agent'
export const inject = ['systemPrompt']

export interface AgentConfig {
  recordId: string
  prompt: string
}

export function apply(ctx: Context, config: AgentConfig): Array<() => void> {
  const systemPrompt = ctx.get('systemPrompt') as {
    section(input: { name: string; order: number; text: string; interpolate?: boolean }): () => void
  } | undefined
  if (!systemPrompt) throw new Error('system-prompt-unavailable')
  if (!config || typeof config.recordId !== 'string' || typeof config.prompt !== 'string' || !config.prompt.trim()) {
    throw new Error('agent-config-invalid')
  }
  return [systemPrompt.section({
    name: `agent-bridge-agent-${config.recordId}`.replace(/[^a-z0-9_-]/giu, '-'),
    order: 100,
    text: config.prompt,
    interpolate: false,
  })]
}
