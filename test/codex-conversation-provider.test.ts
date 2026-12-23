import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CodexConversationProvider,
  listCodexThreads,
  mapCodexThreads,
} from '../src/conversations/codex-provider.js'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

describe('CodexConversationProvider', () => {
  it('maps only whitelisted thread metadata and preserves lineage diagnostics', () => {
    const snapshot = mapCodexThreads({
      truncated: false,
      threads: [
        {
          id: 'child', sessionId: 'root', parentThreadId: 'root', name: 'Child work',
          createdAt: 200, updatedAt: 300, recencyAt: 300, cwd: '/repo',
          status: { type: 'active' }, ephemeral: false, source: { subAgent: 'review' },
          preview: 'secret preview', path: '/secret/path',
        },
        {
          id: 'root', sessionId: 'root', name: 'Root work',
          createdAt: 100, updatedAt: 200, recencyAt: 200, cwd: '/repo',
          status: { type: 'idle' }, ephemeral: false, source: 'cli', preview: 'root preview',
        },
        {
          id: 'orphan', sessionId: 'missing-root', forkedFromId: 'missing', name: 'Orphan',
          createdAt: 10, updatedAt: 60, recencyAt: 60, cwd: '/repo',
          status: { type: 'systemError' }, ephemeral: true, source: 'cli',
        },
        { id: 'bad id', createdAt: 1 },
      ],
    })
    expect(snapshot.warnings).toEqual(['codex-thread-metadata-skipped:1'])
    expect(snapshot.conversations.map(conversation => conversation.nativeId)).toEqual(['child', 'root', 'orphan'])

    const child = snapshot.conversations.find(conversation => conversation.nativeId === 'child')
    expect(child).toMatchObject({
      provider: 'codex', title: 'Child work', titleSource: 'provider', origin: 'subagent',
      createdAt: 200_000, updatedAt: 300_000, live: true, persisted: true, isSeeded: false,
      lineage: { rootId: 'root', parentId: 'root', childIds: [], complete: true },
    })
    const root = snapshot.conversations.find(conversation => conversation.nativeId === 'root')
    expect(root).toMatchObject({
      title: 'Root work', live: false, persisted: true,
      lineage: { rootId: 'root', childIds: ['child'], complete: true },
    })
    const orphan = snapshot.conversations.find(conversation => conversation.nativeId === 'orphan')
    expect(orphan).toMatchObject({
      persisted: false,
      lineage: { parentId: 'missing', childIds: [], complete: false, note: 'parent-session-unavailable' },
    })
    const serialized = JSON.stringify(snapshot)
    expect(serialized).not.toContain('secret preview')
    expect(serialized).not.toContain('/secret/path')
  })

  it('uses the injected thread runner and reports a truncated listing', async () => {
    const provider = new CodexConversationProvider(async () => ({
      truncated: true,
      threads: [{ id: 'thread', createdAt: 100, updatedAt: 200, source: 'cli' }],
    }))
    const snapshot = await provider.refresh(new AbortController().signal)
    expect(snapshot.conversations).toHaveLength(1)
    expect(snapshot.warnings).toContain('codex-thread-list-truncated')
  })

  it.skipIf(process.platform === 'win32')('lists threads through the app-server JSON-RPC process', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'agent-bridge-codex-'))
    temporaryDirectories.push(directory)
    const executable = path.join(directory, 'fake-codex')
    const thread = {
      id: 'thread-1', sessionId: 'thread-1', name: 'RPC thread', createdAt: 100, updatedAt: 200,
      recencyAt: 200, cwd: '/repo', source: 'appServer', status: { type: 'idle' }, ephemeral: false,
    }
    const lines = [
      `#!${process.execPath}`,
      "process.stdin.setEncoding('utf8')",
      "let buffer = ''",
      'function send(value) { process.stdout.write(JSON.stringify(value) + "\\n") }',
      "process.stdin.on('data', chunk => {",
      '  buffer += chunk',
      '  let newline',
      "  while ((newline = buffer.indexOf('\\n')) >= 0) {",
      '    const line = buffer.slice(0, newline)',
      '    buffer = buffer.slice(newline + 1)',
      '    if (!line.trim()) continue',
      '    const request = JSON.parse(line)',
      "    if (request.method === 'initialize') send({ jsonrpc: '2.0', id: request.id, result: {} })",
      "    else if (request.method === 'thread/list') {",
      "      if (request.params?.useStateDbOnly !== true) send({ jsonrpc: '2.0', id: request.id, error: { code: 1, message: 'bad params' } })",
      `      else send({ jsonrpc: '2.0', id: request.id, result: { data: [${JSON.stringify(thread)}], nextCursor: null } })`,
      '    }',
      '  }',
      '})',
    ]
    await writeFile(executable, lines.join('\n') + '\n', { mode: 0o755 })
    await chmod(executable, 0o755)

    const result = await listCodexThreads(new AbortController().signal, executable)
    expect(result).toEqual({ threads: [thread], truncated: false })
    const snapshot = mapCodexThreads(result)
    expect(snapshot.conversations[0]).toMatchObject({ nativeId: 'thread-1', title: 'RPC thread' })
  })
})
