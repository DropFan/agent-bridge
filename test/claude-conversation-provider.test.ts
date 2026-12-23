import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ClaudeConversationProvider } from '../src/conversations/claude-provider.js'

const temporaryDirectories: string[] = []

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent-bridge-claude-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('ClaudeConversationProvider', () => {
  it('reads cached titles and bounded head/tail metadata without storing bodies or nested subagents', async () => {
    const home = await temporaryDirectory()
    const projectDir = path.join(home, '.claude', 'projects', '-work-app')
    await mkdir(path.join(projectDir, 'nested'), { recursive: true })
    const sessionOne = path.join(projectDir, 'session-one.jsonl')
    await writeFile(sessionOne, [
      JSON.stringify({
        type: 'user',
        cwd: '/work/app',
        timestamp: '2026-01-01T00:00:00.000Z',
        sessionId: 'session-one',
        message: { content: 'private body that must not be indexed' },
      }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'Tail title', sessionId: 'session-one' }),
    ].join('\n') + '\n')
    const sessionTwo = path.join(projectDir, 'session-two.jsonl')
    await writeFile(sessionTwo, JSON.stringify({ type: 'user', sessionId: 'session-two' }) + '\n')
    await writeFile(path.join(projectDir, 'nested', 'subagent.jsonl'), JSON.stringify({ type: 'user' }) + '\n')
    await writeFile(path.join(projectDir, '.session_cache.json'), JSON.stringify({
      version: 1,
      entries: {
        [sessionTwo]: {
          modified_time: 1767312000,
          rename_name: 'Renamed chat',
          first_user_content: 'private cached prompt',
          session: {
            actual_session_id: 'session-two',
            summary: 'Cached summary',
            first_message_time: '2026-01-01T00:00:00.000Z',
            last_message_time: '2026-01-02T00:00:00.000Z',
            last_modified: '2026-01-02T00:00:00.000Z',
          },
        },
        [path.join(projectDir, 'nested', 'subagent.jsonl')]: {
          rename_name: 'Nested should be ignored',
          session: { actual_session_id: 'nested-session' },
        },
      },
    }))
    if (process.platform !== 'win32') {
      await symlink(sessionOne, path.join(projectDir, 'linked.jsonl'))
    }

    const snapshot = await new ClaudeConversationProvider(home).refresh(new AbortController().signal)
    expect(snapshot.conversations).toHaveLength(2)
    expect(snapshot.conversations.map(conversation => conversation.nativeId).sort()).toEqual(['session-one', 'session-two'])

    const first = snapshot.conversations.find(conversation => conversation.nativeId === 'session-one')
    expect(first).toMatchObject({
      provider: 'claude-code',
      title: 'Tail title',
      titleSource: 'provider',
      cwd: '/work/app',
      createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
      live: false,
      persisted: true,
      lineage: { childIds: [], complete: false, note: 'lineage-unavailable' },
    })
    expect(first?.updatedAt).toBeGreaterThan(0)

    const second = snapshot.conversations.find(conversation => conversation.nativeId === 'session-two')
    expect(second).toMatchObject({
      title: 'Renamed chat',
      titleSource: 'user',
      createdAt: Date.parse('2026-01-01T00:00:00.000Z'),
      updatedAt: Date.parse('2026-01-02T00:00:00.000Z'),
    })
    const serialized = JSON.stringify(snapshot)
    expect(serialized).not.toContain('private body')
    expect(serialized).not.toContain('private cached prompt')
    expect(serialized).not.toContain('Nested should be ignored')
  })

  it('returns an empty snapshot when the projects directory is missing', async () => {
    const home = await temporaryDirectory()
    const snapshot = await new ClaudeConversationProvider(home).refresh(new AbortController().signal)
    expect(snapshot).toEqual({ conversations: [], warnings: [] })
  })
})
