import { describe, expect, it } from 'vitest'
import { MaterializationRuntime } from '../src/materialization/runtime.js'
import type { MaterializationRecord } from '../src/materialization/contracts.js'
import { apply } from '../src/host/environment.js'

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
})
