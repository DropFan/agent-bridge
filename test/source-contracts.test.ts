import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { probeCli } from '../src/sources/probe.js'
import { claudeRoots, codexRoots } from '../src/sources/roots.js'
import type { SubprocessFacade } from '../src/sources/types.js'

const home = '/home/tester'
const project = '/work/project'

function versionSubprocess(output: string): SubprocessFacade {
  return {
    async resolveExecutable() { return '/usr/local/bin/source-cli' },
    spawn() {
      return {
        collected: {
          stdout: { readFrom: () => ({ text: output, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', lossy: false }) },
        },
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() {},
        async waitForExit() { return true },
      }
    },
  }
}

describe('Claude Code source contract', () => {
  it('maps user and project roots to the expected directories', () => {
    expect(claudeRoots(home)).toEqual([{
      endpointId: 'claude-code',
      root: path.join(home, '.claude'),
      scope: 'user',
      instructionFiles: ['CLAUDE.md'],
      skillDirs: ['skills'],
      commandDirs: ['commands'],
      agentDirs: ['agents'],
    }])
    expect(claudeRoots(home, project)).toEqual([
      {
        endpointId: 'claude-code',
        root: path.join(home, '.claude'),
        scope: 'user',
        instructionFiles: ['CLAUDE.md'],
        skillDirs: ['skills'],
        commandDirs: ['commands'],
        agentDirs: ['agents'],
      },
      {
        endpointId: 'claude-code',
        root: project,
        scope: 'project',
        instructionFiles: ['CLAUDE.md'],
        skillDirs: ['.claude/skills'],
        commandDirs: ['.claude/commands'],
        agentDirs: ['.claude/agents'],
        projectKey: project,
      },
    ])
  })

  it('records the first version line from the read-only probe', async () => {
    const result = await probeCli(versionSubprocess('2.1.357 (Claude Code)'), 'claude-code', 'claude', '/tmp')
    expect(result).toMatchObject({
      id: 'claude-code',
      state: 'available',
      version: '2.1.357 (Claude Code)',
      capabilities: ['version', 'static-file-discovery'],
    })
  })
})

describe('Codex source contract', () => {
  it('maps user and project roots to the expected directories', () => {
    expect(codexRoots(home)).toEqual([
      {
        endpointId: 'codex',
        root: path.join(home, '.codex'),
        scope: 'user',
        instructionFiles: ['AGENTS.md'],
        skillDirs: ['skills'],
        commandDirs: ['prompts'],
        agentDirs: ['agents'],
      },
      {
        endpointId: 'codex',
        root: path.join(home, '.agents'),
        scope: 'user',
        instructionFiles: ['AGENTS.md'],
        skillDirs: ['skills'],
      },
    ])
    expect(codexRoots(home, project)).toEqual([
      {
        endpointId: 'codex',
        root: path.join(home, '.codex'),
        scope: 'user',
        instructionFiles: ['AGENTS.md'],
        skillDirs: ['skills'],
        commandDirs: ['prompts'],
        agentDirs: ['agents'],
      },
      {
        endpointId: 'codex',
        root: path.join(home, '.agents'),
        scope: 'user',
        instructionFiles: ['AGENTS.md'],
        skillDirs: ['skills'],
      },
      {
        endpointId: 'codex',
        root: project,
        scope: 'project',
        instructionFiles: ['AGENTS.md'],
        skillDirs: ['.agents/skills'],
        commandDirs: ['.codex/prompts'],
        agentDirs: ['.codex/agents'],
        projectKey: project,
      },
    ])
  })

  it('records the first version line from the read-only probe', async () => {
    const result = await probeCli(versionSubprocess('codex-cli 0.179.0'), 'codex', 'codex', '/tmp')
    expect(result).toMatchObject({
      id: 'codex',
      state: 'available',
      version: 'codex-cli 0.179.0',
      capabilities: ['version', 'static-file-discovery'],
    })
  })
})
