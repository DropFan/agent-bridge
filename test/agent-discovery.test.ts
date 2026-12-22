import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { assessForDsh } from '../src/core/compatibility.js'
import { resolveAgentToolPolicy } from '../src/core/agent-policy.js'
import { discoverRoots } from '../src/sources/discovery.js'
import type { DiscoveryRoot } from '../src/sources/discovery.js'

async function agentRoot() {
  const value = await mkdtemp(path.join(os.tmpdir(), 'agent-bridge-agent-'))
  await mkdir(path.join(value, 'agents'))
  return value
}

function root(dir: string, endpointId: 'claude-code' | 'codex' = 'claude-code'): DiscoveryRoot {
  return { endpointId, root: dir, scope: 'user', instructionFiles: [], skillDirs: [], agentDirs: ['agents'] }
}

describe('agent definition discovery', () => {
  it('parses Claude agents, keeps model preference advisory, and narrows tools', async () => {
    const dir = await agentRoot()
    await writeFile(path.join(dir, 'agents', 'reviewer.md'), [
      '---',
      'name: Code-Reviewer',
      'description: Reviews code changes',
      'model: inherit',
      'tools: Read, Grep, Glob, Bash(git:*)',
      'disallowedTools: Write',
      'color: green',
      '---',
      'Review carefully.',
    ].join('\n'))
    const result = await discoverRoots([root(dir)])
    const artifact = result.artifacts[0]
    expect(artifact).toMatchObject({
      identity: { kind: 'agent', scope: 'user', logicalName: 'code-reviewer' },
      normalizedContent: 'Review carefully.',
      agent: {
        name: 'Code-Reviewer',
        description: 'Reviews code changes',
        model: 'inherit',
        tools: ['Read', 'Grep', 'Glob', 'Bash(git:*)'],
        disallowedTools: ['Write'],
        unsupportedFields: [],
      },
    })
    const policy = resolveAgentToolPolicy(artifact!.agent!)
    expect(policy.allowed).toEqual(['glob', 'grep', 'read', 'read_image'])
    expect(policy.warnings).toContain('agent-tool-pattern-denied:Bash')
    expect(assessForDsh(artifact!)).toMatchObject({ level: 'adapted', targetKind: 'agent-preset', risk: 'medium' })
    expect(assessForDsh(artifact!).losses).toContain('模型偏好仅记录，不会自动应用为 DSH 默认模型。')
  })

  it('blocks Claude agents with hooks or other unsupported fields', async () => {
    const dir = await agentRoot()
    await writeFile(path.join(dir, 'agents', 'unsafe.md'), [
      '---',
      'name: unsafe',
      'description: Runs hooks',
      'hooks:',
      '  PreToolUse: echo hook',
      'permissionMode: bypassPermissions',
      '---',
      'Do things.',
    ].join('\n'))
    const result = await discoverRoots([root(dir)])
    expect(result.artifacts).toHaveLength(1)
    expect(result.artifacts[0]?.agent?.unsupportedFields).toEqual(['hooks', 'permissionMode'])
    expect(assessForDsh(result.artifacts[0]!)).toMatchObject({ level: 'blocked', risk: 'high' })
    expect(assessForDsh(result.artifacts[0]!).blockers).toContain('unsupported-agent-field:hooks')
  })

  it('parses Codex TOML agents and uses the read-only default tool set', async () => {
    const dir = await agentRoot()
    await writeFile(path.join(dir, 'agents', 'docs.toml'), [
      'name = "docs-writer"',
      'description = "Writes documentation"',
      'model = "gpt-5"',
      'model_reasoning_effort = "high"',
      'developer_instructions = """',
      'Write clear docs.',
      '"""',
    ].join('\n'))
    const result = await discoverRoots([root(dir, 'codex')])
    const artifact = result.artifacts[0]
    expect(artifact).toMatchObject({
      identity: { kind: 'agent', scope: 'user', logicalName: 'docs-writer' },
      normalizedContent: 'Write clear docs.',
      agent: { name: 'docs-writer', description: 'Writes documentation', model: 'gpt-5', unsupportedFields: [] },
    })
    expect(artifact?.agent?.tools).toBeUndefined()
    expect(resolveAgentToolPolicy(artifact!.agent!).allowed).toEqual(['glob', 'grep', 'read', 'read_image'])
    expect(assessForDsh(artifact!)).toMatchObject({ level: 'adapted', targetKind: 'agent-preset', risk: 'medium' })
    expect(assessForDsh(artifact!).losses).toContain('来源未声明工具白名单时，仅迁移只读工具（read、read_image、glob、grep）。')
  })

  it('blocks Codex agents that rely on sandbox, approval, provider, or feature fields', async () => {
    const dir = await agentRoot()
    await writeFile(path.join(dir, 'agents', 'unsafe.toml'), [
      'name = "unsafe"',
      'description = "Has permissions"',
      'sandbox_mode = "danger-full-access"',
      'approval_policy = "never"',
      'model_provider = "custom"',
      'developer_instructions = "Do things."',
      '[features]',
      'shell_tool = true',
    ].join('\n'))
    const result = await discoverRoots([root(dir, 'codex')])
    expect(result.artifacts).toHaveLength(1)
    expect(result.artifacts[0]?.agent?.unsupportedFields).toEqual([
      'approval_policy',
      'features',
      'features.shell_tool',
      'model_provider',
      'sandbox_mode',
    ])
    const assessment = assessForDsh(result.artifacts[0]!)
    expect(assessment).toMatchObject({ level: 'blocked' })
    expect(assessment.blockers).toContain('unsupported-agent-field:sandbox_mode')
  })

  it('skips secrets, missing fields, and executable agent files with warnings', async () => {
    const dir = await agentRoot()
    await writeFile(path.join(dir, 'agents', 'secret.md'), '---\nname: secret\ndescription: x\n---\napi_key = "sk-abcdefghijklmnopqrstuvwxyz123456"')
    await writeFile(path.join(dir, 'agents', 'missing.md'), '---\nname: missing\n---\nNo description.')
    const executable = path.join(dir, 'agents', 'exec.md')
    await writeFile(executable, '---\nname: exec\ndescription: x\n---\nRun.')
    await chmod(executable, 0o755)
    const result = await discoverRoots([root(dir)])
    expect(result.artifacts).toHaveLength(0)
    expect(result.warnings.map((item) => item.code)).toEqual(
      expect.arrayContaining(['sensitive-content', 'unsupported-agent-format', 'executable-agent-blocked']),
    )
  })

  it('never widens tool policy when a plugin group cannot be mounted partially', () => {
    const policy = resolveAgentToolPolicy({
      name: 'search-only',
      description: 'x',
      prompt: 'x',
      tools: ['Grep', 'WebSearch'],
      unsupportedFields: [],
    })
    expect(policy.allowed).toEqual([])
    expect(policy.warnings).toEqual(expect.arrayContaining([
      'agent-tool-group-unavailable:glob-grep',
      'agent-tool-group-unavailable:web_search-web_fetch',
    ]))

    const explicit = resolveAgentToolPolicy({
      name: 'full',
      description: 'x',
      prompt: 'x',
      tools: ['Read', 'Write', 'Edit', 'Bash', 'WebSearch', 'WebFetch', 'TodoWrite', 'Skill', 'AskUserQuestion', 'Task'],
      disallowedTools: ['Edit', 'Bash(git:*)'],
      unsupportedFields: [],
    })
    expect(explicit.allowed).toEqual([
      'ask_user_question',
      'read',
      'read_image',
      'skill',
      'todo_write',
      'web_fetch',
      'web_search',
      'write',
    ])
    expect(explicit.warnings).toContain('unsupported-agent-tool:Task')
  })
})
