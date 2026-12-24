import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MaterializationRuntime } from '../src/materialization/runtime.js'
import type { MaterializationRecord } from '../src/materialization/contracts.js'
import { apply } from '../src/host/environment.js'
import { agentPresetDefinition, agentPresetId } from '../src/materialization/agent-preset.js'

const record: MaterializationRecord = {
  id: 'm', artifactKey: 'k', artifactIdentity: { kind: 'instruction', scope: 'user', logicalName: 'x' },
  sourceEndpointId: 'claude-code', environmentId: 'imported-claude-code', targetKind: 'system-prompt',
  content: 'rule', contentHash: 'hash', enabled: true, createdAt: '', updatedAt: '', runId: 'run',
}

describe('MaterializationRuntime', () => {
  it('awaits asynchronous agent preset inventory during verify', async () => {
    let registered = false
    const services = {
      agentPresets: {
        async register() { registered = true; return async () => { registered = false } },
        async compositionInventory() {
          return registered ? [{ id: 'imported-claude-code', rows: [{ moduleName: '@local/agent-bridge/environment', enabled: true }] }] : []
        },
      },
    }
    const runtime = new MaterializationRuntime({ get: (name: string) => (services as any)[name] } as any)
    await runtime.apply(record)
    expect(await runtime.verify(record)).toBe(true)
    await runtime.dispose()
  })

  it('verifies the effective skill through the scoped catalog', async () => {
    let registered = false
    const skill: MaterializationRecord = { ...record, artifactIdentity: { kind: 'skill', scope: 'user', logicalName: 'deploy' }, targetKind: 'skill-provider' }
    let winner = 'agent-bridge:claude-code'
    let observedScope: object | undefined
    const scopeKey = {}
    const services = {
      skills: { async snapshot(options: { scope?: object }) {
        observedScope = options.scope
        return { skills: [{ name: 'deploy', provider: winner, source: winner.startsWith('agent-bridge:') ? 'runtime' : 'project-dsh' }], complete: true }
      } },
      agentPresets: {
        async register() { registered = true; return async () => { registered = false } },
        async compositionInventory() { return registered ? [{ id: 'imported-claude-code', rows: [{ moduleName: '@local/agent-bridge/environment', enabled: true }] }] : [] },
        async acquireScope() { return { key: scopeKey, [Symbol.asyncDispose]: async () => undefined } },
      },
    }
    const runtime = new MaterializationRuntime({ get: (name: string) => (services as any)[name] } as any)
    await runtime.apply(skill)
    expect(await runtime.verify(skill, '/repo')).toBe(true)
    expect(observedScope).toBe(scopeKey)
    winner = 'filesystem:project-dsh'
    expect(await runtime.verify(skill, '/repo')).toBe(false)
    await expect(runtime.verifyEnvironment('imported-claude-code', '/repo')).resolves.toEqual({ valid: false, diagnostic: 'skill-shadowed:deploy:filesystem:project-dsh' })
    await runtime.dispose()
  })

  it('fails verification when a managed resource set is missing', async () => {
    let registered = false
    const services = { agentPresets: {
      async register() { registered = true; return async () => { registered = false } },
      async compositionInventory() { return registered ? [{ id: 'imported-claude-code', rows: [{ moduleName: '@local/agent-bridge/environment', enabled: true }] }] : [] },
    } }
    const runtime = new MaterializationRuntime({ get: (name: string) => (services as any)[name] } as any)
    const skill: MaterializationRecord = {
      ...record, artifactIdentity: { kind: 'skill', scope: 'user', logicalName: 'deploy' }, targetKind: 'skill-provider',
      resourceSet: {
        revision: 'r',
        files: [{ relativePath: 'references/a.md', kind: 'reference', bytes: 1, contentHash: 'h', executable: false }],
        directory: path.join(os.tmpdir(), `agent-bridge-missing-${randomUUID()}`),
      },
    }
    await runtime.apply(skill)
    expect(await runtime.verify(skill)).toBe(false)
    await expect(runtime.verifyEnvironment('imported-claude-code')).resolves.toEqual({ valid: false, diagnostic: 'resource-directory-missing' })
    await runtime.dispose()
  })

  it('rejects duplicate skill names instead of silently first-winning', async () => {
    const first: MaterializationRecord = { ...record, id: 'a', artifactIdentity: { kind: 'skill', scope: 'user', logicalName: 'deploy' }, targetKind: 'skill-provider' }
    const second: MaterializationRecord = { ...record, id: 'b', artifactIdentity: { kind: 'skill', scope: 'project', projectKey: '/repo', logicalName: 'deploy' }, targetKind: 'skill-provider' }
    let registered = false
    const services = { agentPresets: {
      async register() { registered = true; return async () => { registered = false } },
      async compositionInventory() { return registered ? [{ id: 'imported-claude-code', rows: [{ moduleName: '@local/agent-bridge/environment', enabled: true }] }] : [] },
    } }
    const runtime = new MaterializationRuntime({ get: (name: string) => (services as any)[name] } as any)
    await runtime.apply(first)
    await expect(runtime.apply(second)).rejects.toThrow('duplicate-skill-name:deploy')
    expect(runtime.list()).toHaveLength(1)
    const pluginServices = {
      systemPrompt: { section: () => () => undefined },
      skills: { register: () => () => undefined },
      commands: { register: () => () => undefined },
    }
    expect(() => apply({ get: (name: string) => (pluginServices as any)[name] } as any, { environmentId: 'imported-claude-code', records: [first, second] })).toThrow('duplicate-skill-name:deploy')
  })

  it('rejects command materialization with inconsistent metadata', async () => {
    const services = { agentPresets: { async register() { return async () => undefined }, async compositionInventory() { return [{ id: 'imported-claude-code', rows: [{ moduleName: '@local/agent-bridge/environment', enabled: true }] }] } } }
    const runtime = new MaterializationRuntime({ get: (name: string) => (services as any)[name] } as any)
    const command: MaterializationRecord = { ...record, artifactIdentity: { kind: 'command', scope: 'user', logicalName: 'review' }, targetKind: 'command-wrapper', command: { name: 'other', promptTemplate: 'Review' } }
    await runtime.apply(command)
    expect(await runtime.verify(command)).toBe(false)
  })

  it('registers, verifies, disables, and restores agent presets', async () => {
    const agent: MaterializationRecord = {
      ...record, id: 'a', artifactKey: 'claude-code:agent:user::reviewer', artifactIdentity: { kind: 'agent', scope: 'user', logicalName: 'reviewer' },
      targetKind: 'agent-preset', agent: {
        name: 'reviewer', description: 'Reviews code', prompt: 'Review carefully.', model: 'inherit', tools: ['Read', 'Grep', 'Glob'],
        disallowedTools: [], unsupportedFields: [],
      },
    }
    const presets = new Map<string, { id: string; name?: string; description?: string; order?: number; plugins: Array<{ id: string; name: string; config: unknown }> }>()
    const services = { agentPresets: {
      async register(definition: { id: string; name?: string; description?: string; order?: number; plugins: Array<{ id: string; name: string; config: unknown }> }) {
        presets.set(definition.id, definition)
        return async () => { presets.delete(definition.id) }
      },
      async compositionInventory() {
        return [...presets.values()].map((definition) => ({
          id: definition.id,
          rows: definition.plugins.map((plugin) => ({ moduleName: plugin.name, enabled: true as const })),
        }))
      },
    } }
    const runtime = new MaterializationRuntime({ get: (name: string) => (services as any)[name] } as any)
    await runtime.apply(agent)
    const id = agentPresetId('claude-code', 'reviewer', agent.artifactKey)
    const definition = agentPresetDefinition(agent)
    expect(presets.get(id)).toEqual(definition)
    expect(definition.plugins.map((plugin) => plugin.name)).toEqual([
      '@local/agent-bridge/agent',
      '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-tool-fs-search',
    ])
    expect(await runtime.verify(agent)).toBe(true)
    expect(await runtime.verifyEnvironment('imported-claude-code')).toEqual({ valid: true })

    await runtime.setArtifactEnabled('a', false)
    expect(presets.has(id)).toBe(false)
    expect(await runtime.verify({ ...agent, enabled: false })).toBe(true)

    await runtime.dispose()
    const restored = new MaterializationRuntime({ get: (name: string) => (services as any)[name] } as any)
    await restored.replace([agent])
    expect(presets.has(id)).toBe(true)
    expect(await restored.verify(agent)).toBe(true)
    await restored.dispose()
    expect(presets.size).toBe(0)
  })

  it('rejects duplicate agent names and reports a missing agent preset', async () => {
    const base = {
      ...record, targetKind: 'agent-preset' as const, agent: {
        name: 'reviewer', description: 'Reviews code', prompt: 'Review.', disallowedTools: [], unsupportedFields: [],
      },
    }
    const first: MaterializationRecord = { ...base, id: 'a', artifactKey: 'k1', agent: { ...base.agent, name: 'reviewer' }, artifactIdentity: { kind: 'agent', scope: 'user', logicalName: 'reviewer' } }
    const second: MaterializationRecord = { ...base, id: 'b', artifactKey: 'k2', agent: { ...base.agent, name: 'REVIEWER' }, artifactIdentity: { kind: 'agent', scope: 'project', projectKey: '/repo', logicalName: 'reviewer' } }
    const services = { agentPresets: {
      async register() { return async () => undefined },
      async compositionInventory() {
        return [{ id: 'imported-claude-code', rows: [
          { moduleName: '@local/agent-bridge/environment', enabled: true },
          { moduleName: '@local/agent-bridge/agent', enabled: true },
          { moduleName: '@deepseek-ai/dsh-tool-fs', enabled: true },
          { moduleName: '@deepseek-ai/dsh-tool-fs-search', enabled: true },
        ] }]
      },
    } }
    const runtime = new MaterializationRuntime({ get: (name: string) => (services as any)[name] } as any)
    await runtime.apply(first)
    await expect(runtime.apply(second)).rejects.toThrow('duplicate-agent-name:reviewer')
    expect(runtime.list()).toHaveLength(1)
    await expect(runtime.verifyEnvironment('imported-claude-code')).resolves.toEqual({
      valid: false, diagnostic: 'agent-preset-missing:reviewer',
    })
    const pluginServices = {
      systemPrompt: { section: () => () => undefined },
      skills: { register: () => () => undefined },
      commands: { register: () => () => undefined },
    }
    expect(() => apply({ get: (name: string) => (pluginServices as any)[name] } as any, {
      environmentId: 'imported-claude-code', records: [first, second],
    })).toThrow('duplicate-agent-name:reviewer')
  })
})
