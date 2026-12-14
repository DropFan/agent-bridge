import { describe, expect, it } from 'vitest'
import { ImportController } from '../src/application/import-controller.js'
import { MaterializationRuntime } from '../src/materialization/runtime.js'
import { MemoryBridgeRepository } from '../src/storage/domain.js'
import type { MaterializationRecord } from '../src/materialization/contracts.js'

const command: MaterializationRecord = {
  id: 'm', artifactKey: 'claude-code:command:user::review', artifactIdentity: { kind: 'command', scope: 'user', logicalName: 'review' },
  sourceEndpointId: 'claude-code', environmentId: 'imported-claude-code', targetKind: 'command-wrapper',
  content: 'Review $ARGUMENTS', contentHash: 'hash', command: { name: 'review', argumentHint: '<path>', promptTemplate: 'Review $ARGUMENTS' },
  enabled: true, createdAt: '', updatedAt: '', runId: 'run',
}

describe('Command cold-start recovery', () => {
  it('restore 从持久记录重建 preset，并保留 command catalog 配置', async () => {
    const repository = new MemoryBridgeRepository()
    await repository.putMaterialization(command)
    let registered: any
    let active = false
    const services = { agentPresets: {
      async register(definition: any) { registered = definition; active = true; return async () => { active = false } },
      async compositionInventory() { return active ? [{ id: 'imported-claude-code', rows: [{ moduleName: '@local/agent-bridge/environment', enabled: true }] }] : [] },
    } }
    const runtime = new MaterializationRuntime({ get: (name: string) => (services as any)[name] } as any)
    const controller = new ImportController(repository, runtime, { observe: async () => ({ revision: '', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    await controller.restore()
    expect(registered).toMatchObject({ id: 'imported-claude-code', plugins: [{ name: '@local/agent-bridge/environment', config: { records: [{ command: { name: 'review', promptTemplate: 'Review $ARGUMENTS' } }] } }] })
    expect(await runtime.verify(command)).toBe(true)
    expect(controller.environments()[0]).toMatchObject({ commandCount: 1, verifyState: 'verified' })
  })
})
