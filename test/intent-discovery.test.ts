import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { assessForDsh } from '../src/core/compatibility.js'
import { generateImportPlan } from '../src/planning/compare.js'
import { discoverSourceIntents } from '../src/sources/intent-discovery.js'
import type { PortableArtifact, ScanSnapshot } from '../src/shared/contracts.js'

async function tempRoot() {
  return mkdtemp(path.join(os.tmpdir(), 'agent-bridge-intent-'))
}

describe('safe MCP and plugin intent discovery', () => {
  it('projects only safe Claude MCP metadata and never keeps credentials or command arguments', async () => {
    const home = await tempRoot()
    const project = path.join(home, 'project')
    await mkdir(project)
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({
      mcpServers: {
        docs: {
          type: 'http',
          url: 'https://user:secret@example.com:8443/mcp?token=querysecret#fragment',
          headers: { Authorization: 'Bearer headersecret' },
        },
        local: {
          command: 'npx',
          args: ['argument-secret'],
          env: { API_KEY: 'envsecret' },
        },
      },
      projects: {
        [project]: {
          mcpServers: {
            projectServer: { command: 'node', args: ['project-argument-secret'] },
          },
        },
      },
    }))
    await writeFile(path.join(project, '.mcp.json'), JSON.stringify({
      mcpServers: {
        projectFile: { type: 'sse', url: 'https://sse.example.com/private?key=file-secret' },
      },
    }))

    const result = await discoverSourceIntents('claude-code', { homeDir: home, projectDir: project })
    const serialized = JSON.stringify(result.artifacts)
    for (const secret of ['argument-secret', 'envsecret', 'project-argument-secret', 'querysecret', 'headersecret', 'file-secret', 'user:secret']) {
      expect(serialized).not.toContain(secret)
    }
    expect(result.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        identity: { kind: 'mcp-server', scope: 'user', logicalName: 'docs' },
        mcpServer: { serverName: 'docs', transport: 'http', origin: 'https://example.com:8443' },
      }),
      expect.objectContaining({
        identity: { kind: 'mcp-server', scope: 'user', logicalName: 'local' },
        mcpServer: { serverName: 'local', transport: 'stdio' },
      }),
      expect.objectContaining({
        identity: { kind: 'mcp-server', scope: 'project', logicalName: 'projectserver', projectKey: project },
        mcpServer: { serverName: 'projectServer', transport: 'stdio' },
      }),
      expect.objectContaining({
        identity: { kind: 'mcp-server', scope: 'project', logicalName: 'projectfile', projectKey: project },
        mcpServer: { serverName: 'projectFile', transport: 'sse', origin: 'https://sse.example.com' },
      }),
    ]))
  })

  it('projects Claude plugin install and enabled metadata without install paths or settings values', async () => {
    const home = await tempRoot()
    const installed = path.join(home, '.claude', 'plugins', 'installed_plugins.json')
    const settings = path.join(home, '.claude', 'settings.json')
    await mkdir(path.dirname(installed), { recursive: true })
    await writeFile(installed, JSON.stringify({
      version: 2,
      plugins: {
        'review@market': [{ scope: 'user', installPath: '/private/install/path', version: '1.2.3', gitCommitSha: 'deadbeefsecret' }],
      },
    }))
    await writeFile(settings, JSON.stringify({
      env: { API_KEY: 'settingssecret' },
      hooks: { PreToolUse: 'echo hooksecret' },
      enabledPlugins: { 'review@market': true, 'new@market': false },
    }))

    const result = await discoverSourceIntents('claude-code', { homeDir: home })
    const serialized = JSON.stringify(result.artifacts)
    for (const secret of ['/private/install/path', 'deadbeefsecret', 'settingssecret', 'hooksecret']) {
      expect(serialized).not.toContain(secret)
    }
    expect(result.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        identity: { kind: 'plugin-intent', scope: 'user', logicalName: 'review@market' },
        pluginIntent: { pluginKey: 'review@market', name: 'review', marketplace: 'market', version: '1.2.3', enabled: true, installed: true },
      }),
      expect.objectContaining({
        identity: { kind: 'plugin-intent', scope: 'user', logicalName: 'new@market' },
        pluginIntent: { pluginKey: 'new@market', name: 'new', marketplace: 'market', enabled: false },
      }),
    ]))
  })

  it('reads Codex MCP and plugin intent sections while ignoring nested secrets and inline arguments', async () => {
    const home = await tempRoot()
    await mkdir(path.join(home, '.codex'), { recursive: true })
    await writeFile(path.join(home, '.codex', 'config.toml'), [
      '[mcp_servers.docs]',
      'command = "npx"',
      'args = ["--token=inline-secret"]',
      'env = { API_KEY = "toml-secret" }',
      '',
      '[mcp_servers.docs.env]',
      'NESTED = "nested-secret"',
      '',
      '[mcp_servers."doc server"]',
      'type = "http"',
      'url = "https://codex.example.com/private?key=url-secret"',
      '',
      '[mcp_servers.doc server.http_headers]',
      'Authorization = "Bearer header-secret"',
      '',
      '[plugins."review@market"]',
      'enabled = true',
      'config = "plugin-secret"',
    ].join('\n'))

    const result = await discoverSourceIntents('codex', { homeDir: home })
    const serialized = JSON.stringify(result.artifacts)
    for (const secret of ['inline-secret', 'toml-secret', 'nested-secret', 'url-secret', 'header-secret', 'plugin-secret']) {
      expect(serialized).not.toContain(secret)
    }
    expect(result.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        identity: { kind: 'mcp-server', scope: 'user', logicalName: 'docs' },
        mcpServer: { serverName: 'docs', transport: 'stdio' },
      }),
      expect.objectContaining({
        identity: { kind: 'mcp-server', scope: 'user', logicalName: 'doc server' },
        mcpServer: { serverName: 'doc server', transport: 'http', origin: 'https://codex.example.com' },
      }),
      expect.objectContaining({
        identity: { kind: 'plugin-intent', scope: 'user', logicalName: 'review@market' },
        pluginIntent: { pluginKey: 'review@market', name: 'review', marketplace: 'market', enabled: true },
      }),
    ]))
  })

  it('keeps archive-only intents skipped even when DSH target observation is incomplete', () => {
    const artifact: PortableArtifact = {
      identity: { kind: 'mcp-server', scope: 'user', logicalName: 'docs' },
      source: { endpointId: 'claude-code', nativeRef: '/tmp/.claude.json', observedRevision: 'rev' },
      title: 'docs',
      contentHash: 'hash',
      sensitivity: 'public',
      resources: [],
      mcpServer: { serverName: 'docs', transport: 'http', origin: 'https://example.com' },
    }
    const assessment = assessForDsh(artifact)
    expect(assessment).toMatchObject({ level: 'archive-only', risk: 'medium' })
    expect(assessment.targetKind).toBeUndefined()
    const snapshot: ScanSnapshot = {
      id: 'scan', revision: 1, startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:01Z',
      state: 'success', endpoints: [], warnings: [], artifacts: [{ artifact, compatibility: assessment }],
    }
    const plan = generateImportPlan(snapshot, {
      revision: 'target', observedAt: '2026-01-01T00:00:02Z', artifacts: [], complete: false, warnings: ['incomplete'],
    }, new Map(), { scanRevision: 1 })
    expect(plan.operations[0]).toMatchObject({
      state: 'skipped',
      action: 'skip',
      approvalRequired: false,
      targetEnvironmentId: 'archive-claude-code',
      risk: 'medium',
    })
    expect(plan.operations[0]?.targetKind).toBeUndefined()
    expect(plan.operations[0]?.reasons).toContain('archive-only-no-dsh-write')
  })
})
