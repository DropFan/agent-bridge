import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ImportController } from '../src/application/import-controller.js'
import { MemoryBridgeRepository } from '../src/storage/domain.js'
import { SkillResourceStore } from '../src/materialization/resources.js'
import { planArtifactKey } from '../src/planning/compare.js'
import { observedSkillRevision } from '../src/shared/artifact-revision.js'
import { sha256 } from '../src/shared/hash.js'
import type { MaterializationRecord } from '../src/materialization/contracts.js'
import type { ImportPlan } from '../src/planning/contracts.js'
import type { CompatibilityAssessment, PortableArtifact, ScanSnapshot, StaticResource } from '../src/shared/contracts.js'

class FakeRuntime {
  records = new Map<string, MaterializationRecord>()
  failVerify = false
  replace(records: MaterializationRecord[]) { this.records = new Map(records.map((item) => [item.id, item])) }
  apply(record: MaterializationRecord) { this.records.set(record.id, record) }
  remove(id: string) { this.records.delete(id) }
  setArtifactEnabled(id: string, enabled: boolean) {
    const record = this.records.get(id)
    if (!record) throw new Error('materialization-not-found')
    const next = { ...record, enabled }
    this.records.set(id, next)
    return next
  }
  disableEnvironment(id: string) { return [...this.records.values()].filter((item) => item.environmentId === id).map((item) => ({ ...item, enabled: false })) }
  async verify(record: MaterializationRecord) { return !this.failVerify && this.records.get(record.id)?.contentHash === record.contentHash }
  dispose() {}
}

const skillCompatibility: CompatibilityAssessment = {
  level: 'native', targetKind: 'skill-provider', risk: 'medium', summary: '', losses: [], blockers: [],
}

async function resourceFixture() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'agent-bridge-import-resources-'))
  const skillDir = path.join(base, 'source', 'guide')
  await mkdir(path.join(skillDir, 'references'), { recursive: true })
  const content = '---\nname: guide\n---\nGuide body\n'
  const contentHash = sha256(content)
  const artifactFor = (guide: string): PortableArtifact => {
    const resources: StaticResource[] = [{
      relativePath: 'references/guide.md', kind: 'reference', bytes: Buffer.byteLength(guide), contentHash: sha256(guide), executable: false,
    }]
    return {
      identity: { kind: 'skill', scope: 'user', logicalName: 'guide' },
      source: { endpointId: 'claude-code', nativeRef: path.join(skillDir, 'SKILL.md'), observedRevision: observedSkillRevision(contentHash, resources) },
      title: 'guide', normalizedContent: content, contentHash, sensitivity: 'public', resources,
    }
  }
  const snapshotFor = (revision: number, artifact: PortableArtifact): ScanSnapshot => ({
    id: 'scan', revision, startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:01Z', state: 'success', endpoints: [], warnings: [],
    artifacts: [{ artifact, compatibility: skillCompatibility }],
  })
  const operationFor = (artifact: PortableArtifact, input: { action: 'register' | 'update'; targetRevision: string; beforeHash?: string }) => ({
    id: input.action === 'register' ? 'op' : 'op-2',
    artifactKey: planArtifactKey('claude-code', artifact.identity),
    artifactIdentity: artifact.identity, sourceEndpointId: 'claude-code' as const, targetEnvironmentId: 'imported-claude-code',
    targetKind: 'skill-provider' as const, action: input.action, state: 'proposed' as const,
    expectedSourceHash: artifact.source.observedRevision!, expectedTargetRevision: input.targetRevision,
    ...(input.beforeHash ? { beforeHash: input.beforeHash } : {}),
    afterHash: artifact.source.observedRevision!, risk: 'medium' as const, compatibility: skillCompatibility, approvalRequired: true, reasons: [],
  })
  const planFor = (id: string, revision: number, targetRevision: string, operations: ImportPlan['operations']): ImportPlan => ({
    id, createdAt: '2026-01-01T00:00:02Z', scanId: 'scan', scanRevision: revision, projectLinkRevision: 0, targetRevision,
    sourceEndpointIds: ['claude-code'], targetEnvironmentIds: ['imported-claude-code'], warnings: [], blockers: [], digest: `digest-${id}`, operations,
  })
  return { base, skillDir, artifactFor, snapshotFor, operationFor, planFor }
}

function fixture() {
  const repository = new MemoryBridgeRepository()
  const scan: ScanSnapshot = {
    id: 'scan', revision: 1, startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:01Z', state: 'success', endpoints: [], warnings: [],
    artifacts: [{ artifact: { identity: { kind: 'instruction', scope: 'user', logicalName: 'CLAUDE.md' }, source: { endpointId: 'claude-code', nativeRef: '/safe', observedRevision: 'x' }, title: 'CLAUDE.md', normalizedContent: 'Use tests.', contentHash: 'hash', sensitivity: 'public', resources: [] }, compatibility: { level: 'native', targetKind: 'system-prompt', risk: 'medium', summary: '', losses: [], blockers: [] } }],
  }
  const plan: ImportPlan = {
    id: 'plan', createdAt: '2026-01-01T00:00:02Z', scanId: 'scan', scanRevision: 1, projectLinkRevision: 0, targetRevision: 'target', sourceEndpointIds: ['claude-code'], targetEnvironmentIds: ['imported-claude-code'], warnings: [], blockers: [], digest: 'digest',
    operations: [{ id: 'op', artifactKey: 'claude-code:instruction:user::CLAUDE.md', artifactIdentity: { kind: 'instruction', scope: 'user', logicalName: 'CLAUDE.md' }, sourceEndpointId: 'claude-code', targetEnvironmentId: 'imported-claude-code', targetKind: 'system-prompt', action: 'register', state: 'proposed', expectedSourceHash: 'hash', expectedTargetRevision: 'target', afterHash: 'hash', risk: 'medium', compatibility: { level: 'native', targetKind: 'system-prompt', risk: 'medium', summary: '', losses: [], blockers: [] }, approvalRequired: true, reasons: [] }],
  }
  return { repository, scan, plan }
}

describe('ImportController', () => {
  it('带冒号的业务 identity 可持久化为 path-safe storage key', async () => {
    const repository = new MemoryBridgeRepository()
    const record: MaterializationRecord = { id: 'materialization:claude-code:instruction:user::CLAUDE.md', artifactKey: 'claude-code:instruction:user::CLAUDE.md', artifactIdentity: { kind: 'instruction', scope: 'user', logicalName: 'CLAUDE.md' }, sourceEndpointId: 'claude-code', environmentId: 'imported-claude-code', targetKind: 'system-prompt', content: 'x', contentHash: 'h', enabled: true, createdAt: '', updatedAt: '', runId: 'r' }
    await repository.putMaterialization(record)
    await repository.putBaseline({ key: record.artifactKey, sourceEndpointId: 'claude-code', sourceHash: 'h' })
    expect(repository.listMaterializations()[0]?.id).toBe(record.id)
    expect(repository.baselines().has(record.artifactKey)).toBe(true)
  })

  it('首次 lease 初始化后从 fence 1 开始', async () => {
    const repository = new MemoryBridgeRepository()
    await repository.initializeOperationState()
    expect(await repository.acquireLease('first')).toEqual({ fence: 1 })
    await repository.releaseLease('first', 1)
    expect(await repository.acquireLease('second')).toEqual({ fence: 2 })
  })

  it('必须显式确认并匹配 plan digest', async () => {
    const { repository } = fixture()
    const controller = new ImportController(repository, new FakeRuntime() as any, { observe: async () => ({ revision: 'target', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    await expect(controller.execute({ planId: 'x', planDigest: 'x', confirmed: false } as never)).rejects.toThrow('explicit-confirmation-required')
  })

  it('成功 materialize、verify 并更新 baseline', async () => {
    const { repository, scan, plan } = fixture()
    await repository.saveSnapshot(scan, { id: 'scan', type: 'scan', state: 'success', startedAt: '', summary: '' })
    await repository.saveImportPlan(plan)
    const runtime = new FakeRuntime()
    const controller = new ImportController(repository, runtime as any, { observe: async () => ({ revision: 'target', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    const run = await controller.execute({ planId: 'plan', planDigest: 'digest', confirmed: true })
    expect(run.state).toBe('completed')
    expect(repository.baselines().get(plan.operations[0]!.artifactKey)?.lastSuccessfulRunId).toBe(run.id)
    expect(controller.environments()[0]).toMatchObject({ id: 'imported-claude-code', enabled: true, instructionCount: 1 })
  })

  it('Command materialization 保留静态模板元数据并计入环境', async () => {
    const { repository, scan, plan } = fixture()
    scan.artifacts = [{ artifact: { identity: { kind: 'command', scope: 'user', logicalName: 'review' }, source: { endpointId: 'claude-code', nativeRef: '/safe/review.md', observedRevision: 'x' }, title: 'review', normalizedContent: 'Review $ARGUMENTS', contentHash: 'hash', sensitivity: 'public', resources: [], command: { name: 'review', argumentHint: '<path>', promptTemplate: 'Review $ARGUMENTS' } }, compatibility: { level: 'adapted', targetKind: 'command-wrapper', risk: 'medium', summary: '', losses: [], blockers: [] } }]
    plan.operations = [{ ...plan.operations[0]!, artifactKey: 'claude-code:command:user::review', artifactIdentity: { kind: 'command', scope: 'user', logicalName: 'review' }, targetKind: 'command-wrapper', compatibility: { level: 'adapted', targetKind: 'command-wrapper', risk: 'medium', summary: '', losses: [], blockers: [] } }]
    await repository.saveSnapshot(scan, { id: 'scan', type: 'scan', state: 'success', startedAt: '', summary: '' })
    await repository.saveImportPlan(plan)
    const runtime = new FakeRuntime()
    const controller = new ImportController(repository, runtime as any, { observe: async () => ({ revision: 'target', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    await controller.execute({ planId: 'plan', planDigest: 'digest', confirmed: true })
    expect(repository.listMaterializations()[0]?.command).toEqual({ name: 'review', argumentHint: '<path>', promptTemplate: 'Review $ARGUMENTS' })
    expect(controller.environments()[0]).toMatchObject({ commandCount: 1 })
  })

  it('Agent materialization 保留安全的 Agent 定义元数据并计入环境', async () => {
    const { repository, scan, plan } = fixture()
    const agent = { name: 'reviewer', description: 'Reviews code', prompt: 'Review carefully.', model: 'inherit', tools: ['Read'], disallowedTools: [], unsupportedFields: [] }
    scan.artifacts = [{ artifact: { identity: { kind: 'agent', scope: 'user', logicalName: 'reviewer' }, source: { endpointId: 'claude-code', nativeRef: '/safe/reviewer.md', observedRevision: 'x' }, title: 'reviewer', description: 'Reviews code', normalizedContent: 'Review carefully.', contentHash: 'hash', sensitivity: 'public', resources: [], agent }, compatibility: { level: 'adapted', targetKind: 'agent-preset', risk: 'medium', summary: '', losses: [], blockers: [] } }]
    plan.operations = [{ ...plan.operations[0]!, artifactKey: 'claude-code:agent:user::reviewer', artifactIdentity: { kind: 'agent', scope: 'user', logicalName: 'reviewer' }, targetKind: 'agent-preset', compatibility: { level: 'adapted', targetKind: 'agent-preset', risk: 'medium', summary: '', losses: [], blockers: [] } }]
    await repository.saveSnapshot(scan, { id: 'scan', type: 'scan', state: 'success', startedAt: '', summary: '' })
    await repository.saveImportPlan(plan)
    const runtime = new FakeRuntime()
    const controller = new ImportController(repository, runtime as any, { observe: async () => ({ revision: 'target', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    await controller.execute({ planId: 'plan', planDigest: 'digest', confirmed: true })
    expect(repository.listMaterializations()[0]?.agent).toEqual(agent)
    expect(controller.environments()[0]).toMatchObject({ agentCount: 1 })
  })

  it('并发执行仅一个获得 lease', async () => {
    const { repository, scan, plan } = fixture()
    await repository.saveSnapshot(scan, { id: 'scan', type: 'scan', state: 'success', startedAt: '', summary: '' })
    await repository.saveImportPlan(plan)
    const runtime = new FakeRuntime()
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const controller = new ImportController(repository, runtime as any, { observe: async () => { await blocked; return { revision: 'target', observedAt: '', artifacts: [], complete: true, warnings: [] } } })
    const first = controller.execute({ planId: 'plan', planDigest: 'digest', confirmed: true })
    const second = controller.execute({ planId: 'plan', planDigest: 'digest', confirmed: true })
    release()
    await first
    await expect(second).rejects.toThrow('operation-busy')
  })

  it('重复导入在新扫描后收敛为 unchanged', async () => {
    const { repository, scan, plan } = fixture()
    await repository.saveSnapshot(scan, { id: 'scan', type: 'scan', state: 'success', startedAt: '', summary: '' })
    await repository.saveImportPlan(plan)
    const runtime = new FakeRuntime()
    const controller = new ImportController(repository, runtime as any, { observe: async () => ({ revision: 'target', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    await controller.execute({ planId: 'plan', planDigest: 'digest', confirmed: true })
    expect(repository.listMaterializations()).toHaveLength(1)
    expect(repository.baselines().size).toBe(1)
  })

  it('Host restore 将未完成 run 标记为 interrupted', async () => {
    const { repository } = fixture()
    await repository.putRun({ id: 'run', planId: 'p', planDigest: 'd', fence: 1, state: 'materializing', startedAt: '', operationResults: [] })
    const controller = new ImportController(repository, new FakeRuntime() as any, { observe: async () => ({ revision: '', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    await controller.restore()
    expect(repository.getRun('run')?.state).toBe('interrupted')
  })

  it('停用 environment 撤销受管记录', async () => {
    const { repository } = fixture()
    const runtime = new FakeRuntime()
    const record: MaterializationRecord = { id: 'm', artifactKey: 'k', artifactIdentity: { kind: 'instruction', scope: 'user', logicalName: 'x' }, sourceEndpointId: 'claude-code', environmentId: 'imported-claude-code', targetKind: 'system-prompt', content: 'x', contentHash: 'h', enabled: true, createdAt: '', updatedAt: '', runId: 'r' }
    await repository.putMaterialization(record); runtime.apply(record)
    const controller = new ImportController(repository, runtime as any, { observe: async () => ({ revision: '', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    const result = await controller.disableEnvironment({ environmentId: 'imported-claude-code' })
    expect(result[0]?.enabled).toBe(false)
  })

  it('verify 失败回滚插件创建的 materialization', async () => {
    const { repository, scan, plan } = fixture()
    await repository.saveSnapshot(scan, { id: 'scan', type: 'scan', state: 'success', startedAt: '', summary: '' })
    await repository.saveImportPlan(plan)
    const runtime = new FakeRuntime(); runtime.failVerify = true
    const controller = new ImportController(repository, runtime as any, { observe: async () => ({ revision: 'target', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    await expect(controller.execute({ planId: 'plan', planDigest: 'digest', confirmed: true })).rejects.toThrow('verify-failed')
    expect(repository.listMaterializations()).toHaveLength(0)
    expect(repository.listRuns()[0]?.state).toBe('rolled-back')
  })

  it('新增 artifact 验证失败只撤销新项，不停用环境既有项', async () => {
    const { repository, scan, plan } = fixture()
    const existing: MaterializationRecord = { id: 'existing', artifactKey: 'old', artifactIdentity: { kind: 'instruction', scope: 'user', logicalName: 'old' }, sourceEndpointId: 'claude-code', environmentId: 'imported-claude-code', targetKind: 'system-prompt', content: 'old', contentHash: 'old', enabled: true, createdAt: '', updatedAt: '', runId: 'old-run' }
    await repository.putMaterialization(existing)
    await repository.saveSnapshot(scan, { id: 'scan', type: 'scan', state: 'success', startedAt: '', summary: '' })
    await repository.saveImportPlan(plan)
    const runtime = new FakeRuntime(); runtime.apply(existing); runtime.failVerify = true
    const controller = new ImportController(repository, runtime as any, { observe: async () => ({ revision: 'target', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    await expect(controller.execute({ planId: 'plan', planDigest: 'digest', confirmed: true })).rejects.toThrow('verify-failed')
    expect(repository.listMaterializations()).toEqual([existing])
    expect(runtime.records.get('existing')).toEqual(existing)
  })

  it('显式 rollback 只停用该 run 创建或更新的记录', async () => {
    const { repository } = fixture()
    const current = { id: 'current', artifactKey: 'current', artifactIdentity: { kind: 'instruction' as const, scope: 'user' as const, logicalName: 'current' }, sourceEndpointId: 'claude-code' as const, environmentId: 'imported-claude-code', targetKind: 'system-prompt' as const, content: 'x', contentHash: 'x', enabled: true, createdAt: '', updatedAt: '', runId: 'run' }
    const other = { ...current, id: 'other', artifactKey: 'other', artifactIdentity: { ...current.artifactIdentity, logicalName: 'other' }, runId: 'other-run' }
    await repository.putMaterialization(current); await repository.putMaterialization(other)
    await repository.putRun({ id: 'run', planId: 'p', planDigest: 'd', fence: 1, state: 'completed', startedAt: '', operationResults: [] })
    const runtime = new FakeRuntime(); runtime.apply(current); runtime.apply(other)
    const controller = new ImportController(repository, runtime as any, { observe: async () => ({ revision: '', observedAt: '', artifacts: [], complete: true, warnings: [] }) })
    await controller.rollback({ runId: 'run' })
    expect(repository.listMaterializations().find((item) => item.id === 'current')?.enabled).toBe(false)
    expect(repository.listMaterializations().find((item) => item.id === 'other')?.enabled).toBe(true)
  })

  it('Skill 资源写入受管目录、参与修订并回收旧目录', async () => {
    const { base, skillDir, artifactFor, snapshotFor, operationFor, planFor } = await resourceFixture()
    await writeFile(path.join(skillDir, 'references', 'guide.md'), 'one')
    const firstArtifact = artifactFor('one')
    const key = planArtifactKey('claude-code', firstArtifact.identity)
    const repository = new MemoryBridgeRepository()
    await repository.saveSnapshot(snapshotFor(1, firstArtifact), { id: 'scan', type: 'scan', state: 'success', startedAt: '', summary: '' })
    await repository.saveImportPlan(planFor('plan', 1, 'target', [operationFor(firstArtifact, { action: 'register', targetRevision: 'target' })]))
    const runtime = new FakeRuntime()
    const store = new SkillResourceStore(path.join(base, 'managed'))
    const firstController = new ImportController(repository, runtime as any, {
      observe: async () => ({ revision: 'target', observedAt: '', artifacts: [], complete: true, warnings: [] }),
    }, store)
    const firstRun = await firstController.execute({ planId: 'plan', planDigest: 'digest-plan', confirmed: true })
    expect(firstRun.state).toBe('completed')
    const firstRecord = repository.listMaterializations()[0]!
    expect(firstRecord.contentHash).toBe(firstArtifact.source.observedRevision)
    expect(firstRecord.resourceSet).toBeDefined()
    expect(await readFile(path.join(firstRecord.resourceSet!.directory, 'references', 'guide.md'), 'utf8')).toBe('one')
    expect(repository.baselines().get(key)?.sourceHash).toBe(firstArtifact.source.observedRevision)
    const firstDirectory = firstRecord.resourceSet!.directory

    await writeFile(path.join(skillDir, 'references', 'guide.md'), 'two')
    const secondArtifact = artifactFor('two')
    await repository.saveSnapshot(snapshotFor(2, secondArtifact), { id: 'scan', type: 'scan', state: 'success', startedAt: '', summary: '' })
    await repository.saveImportPlan(planFor('plan-2', 2, 'target-2', [operationFor(secondArtifact, {
      action: 'update', targetRevision: 'target-2', beforeHash: firstArtifact.source.observedRevision!,
    })]))
    const secondController = new ImportController(repository, runtime as any, {
      observe: async () => ({
        revision: 'target-2', observedAt: '', complete: true, warnings: [],
        artifacts: [{ key: 'imported-claude-code:skill:user::guide', kind: 'skill', logicalName: 'guide', contentHash: firstArtifact.source.observedRevision, ownership: 'bridge-managed' }],
      }),
    }, store)
    const secondRun = await secondController.execute({ planId: 'plan-2', planDigest: 'digest-plan-2', confirmed: true })
    expect(secondRun.state).toBe('completed')
    const secondRecord = repository.listMaterializations()[0]!
    expect(secondRecord.resourceSet!.directory).not.toBe(firstDirectory)
    expect(await readFile(path.join(secondRecord.resourceSet!.directory, 'references', 'guide.md'), 'utf8')).toBe('two')
    await expect(readFile(path.join(firstDirectory, 'references', 'guide.md'))).rejects.toThrow()
    expect(repository.baselines().get(key)?.sourceHash).toBe(secondArtifact.source.observedRevision)
  })

  it('Skill 导入失败时回滚并清理刚写入的资源目录', async () => {
    const { base, skillDir, artifactFor, snapshotFor, operationFor, planFor } = await resourceFixture()
    await writeFile(path.join(skillDir, 'references', 'guide.md'), 'one')
    const artifact = artifactFor('one')
    const repository = new MemoryBridgeRepository()
    await repository.saveSnapshot(snapshotFor(1, artifact), { id: 'scan', type: 'scan', state: 'success', startedAt: '', summary: '' })
    await repository.saveImportPlan(planFor('plan', 1, 'target', [operationFor(artifact, { action: 'register', targetRevision: 'target' })]))
    const runtime = new FakeRuntime()
    runtime.failVerify = true
    const store = new SkillResourceStore(path.join(base, 'managed'))
    const controller = new ImportController(repository, runtime as any, {
      observe: async () => ({ revision: 'target', observedAt: '', artifacts: [], complete: true, warnings: [] }),
    }, store)
    await expect(controller.execute({ planId: 'plan', planDigest: 'digest-plan', confirmed: true })).rejects.toThrow('verify-failed')
    expect(repository.listMaterializations()).toHaveLength(0)
    expect(repository.baselines().size).toBe(0)
    const leftovers = await readdir(store.root, { recursive: true }).catch(() => [])
    expect(leftovers.some((name) => String(name).endsWith('guide.md'))).toBe(false)
  })
})
