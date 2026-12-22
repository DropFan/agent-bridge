import { describe, expect, it } from 'vitest'
import type { ConversationEvent } from '../src/conversations/contracts.js'
import { formatConversationMarkdown } from '../src/conversations/markdown.js'

describe('conversation Markdown export', () => {
  it('renders user turns, final replies, and tool details without reasoning events', () => {
    const events: ConversationEvent[] = [
      { type: 'session/title', data: { title: 'Review\nrequest' } },
      { type: 'turn/start', data: {} },
      { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please review.' }] } },
      { type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'I will inspect the file.' }, { type: 'tool-call' }] } } },
      { type: 'tool/call', data: { name: 'read', arguments: '{"path":"a.ts"}', callId: 'call-1' } },
      { type: 'tool/result', surfaceOp: 'append', data: { message: { toolCallId: 'call-1', content: [{ type: 'text', text: 'const x = 1' }] } } },
      { type: 'reasoning', data: { content: [{ type: 'text', text: 'secret reasoning' }] } },
      { type: 'assistant/message', surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } },
      { type: 'turn/end', data: {} },
    ]

    const markdown = formatConversationMarkdown(events)
    expect(markdown.startsWith('# Review request\n')).toBe(true)
    expect(markdown).toContain('> Please review.')
    expect(markdown).toContain('<details><summary>2 previous messages</summary>')
    expect(markdown).toContain('**Tool: `read`**')
    expect(markdown).toContain('json\n{\n  "path": "a.ts"\n}')
    expect(markdown).toContain('const x = 1')
    expect(markdown).toContain('Done.')
    expect(markdown).not.toContain('secret reasoning')
    expect(markdown.endsWith('Done.\n')).toBe(true)
  })

  it('closes unfinished fences and escapes wrapper tags outside code', () => {
    const events: ConversationEvent[] = [
      { type: 'turn/start', data: {} },
      { type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run it.' }] } },
      {
        type: 'assistant/message',
        surfaceOp: 'append',
        data: {
          message: {
            content: [
              { type: 'text', text: 'Text </details> stays literal.\n```ts\nconst value = 1' },
              { type: 'tool-call' },
            ],
          },
        },
      },
      { type: 'tool/call', data: { name: 'read', arguments: '{}', callId: 'call-1' } },
      { type: 'tool/result', surfaceOp: 'append', data: { message: { toolCallId: 'call-1', content: [{ type: 'text', text: 'ok' }] } } },
      {
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { message: { content: [{ type: 'text', text: 'Final reply:\n```bash\necho hi' }] } },
      },
      { type: 'turn/end', data: {} },
    ]

    const markdown = formatConversationMarkdown(events)
    expect(markdown).not.toContain('</details> stays literal.')
    expect(markdown).toContain('&lt;/details> stays literal.\n```ts\nconst value = 1\n```')
    expect(markdown).toContain('Final reply:\n```bash\necho hi\n```')
    expect(markdown.endsWith('```\n')).toBe(true)
  })
})
