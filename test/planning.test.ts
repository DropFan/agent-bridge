import { describe, expect, it } from 'vitest'
import { generateImportPlan, planArtifactKey } from '../src/planning/compare.js'
import { validateImportPlan } from '../src/planning/validate.js'
import type { AssessedArtifact, PortableArtifact, ScanSnapshot } from '../src/shared/contracts.js'
import type { ArtifactBaseline, DshTargetObservation } from '../src/planning/contracts.js'
import type { MaterializationRecord } from '../src/materialization/contracts.js'
import { agentPresetId } from '../src/materialization/agent-preset.js'

function artifact(overrides: Partial<PortableArtifact> = {}): PortableArtifact {
  return {
    identity: { kind: 'instruction', scope: 'user', logicalName: 'CLAUDE.md' },
    source: { endpointId: 'claude-code', nativeRef: '/safe/CLAUDE.md', observedRevision: 's1' },
    title: 'CLAUDE.md', normalizedContent: 'rule', contentHash: 'source-1', sensitivity: 'public', resources: [],
    ...overrides,
  }
}

function snapshot(entries: PortableArtifact[]): ScanSnapshot {
  return {
    id: 'scan-1', revision: 3, startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:01Z', state: 'success',
    endpoints: [], warnings: [], artifacts: entries.map((item) => ({ artifact: item, compatibility: {
      level: 'native', targetKind: item.identity.kind === 'skill' ? 'skill-provider' : item.identity.kind === 'agent' ? 'agent-preset' : item.identity.kind === 'command' ? 'command-wrapper' : 'system-prompt', risk: 'medium', summary: '', losses: [], blockers: [],
    } })) as AssessedArtifact[],
  }
}

function target(artifacts: DshTargetObservation['artifacts'] = [], revision = 'target-1'): DshTargetObservation {
  return { revision, observedAt: '2026-01-01T00:00:02Z', artifacts, complete: true, warnings: [] }
}

describe('Phase 1 import planning', () => {
  it('首次目标不存在时提出 register', () => {
    const plan = generateImportPlan(snapshot([artifact()]), target(), new Map(), { scanRevision: 3 })
    expect(plan.operations[0]).toMatchObject({ action: 'register', state: 'proposed', targetEnvironmentId: 'imported-claude-code' })
  })

  it('受管 preset ownership 由 environment 子路径识别', async () => {
    const { observeDshTarget } = await import('../src/planning/target-observer.js')
    const observation = await observeDshTarget(undefined, { compositionInventory: async () => [{ id: 'imported-claude-code', rows: [{ entryId: null, moduleName: '@local/agent-bridge/environment', enabled: true }] }] }, '')
    expect(observation.artifacts.find((item) => item.kind === 'environment')?.ownership).toBe('bridge-managed')
  })

  it('首次同名目标碰撞进入冲突而不覆盖', () => {
    const item = artifact()
    const key = `imported-claude-code:instruction:user::CLAUDE.md`
    const plan = generateImportPlan(snapshot([item]), target([{ key, kind: 'instruction', logicalName: 'CLAUDE.md', contentHash: 'other', ownership: 'external' }]), new Map(), { scanRevision: 3 })
    expect(plan.operations[0]).toMatchObject({ action: 'skip', state: 'conflict', reasons: ['first-import-target-collision'] })
  })

  it('静态 prompt Command 进入 adapted command-wrapper 计划', () => {
    const command = artifact({
      identity: { kind: 'command', scope: 'user', logicalName: 'review' },
      normalizedContent: 'Review $ARGUMENTS',
      command: { name: 'review', argumentHint: '<path>', promptTemplate: 'Review $ARGUMENTS' },
    })
    const plan = generateImportPlan(snapshot([command]), target(), new Map(), { scanRevision: 3 })
    expect(plan.operations[0]).toMatchObject({ state: 'proposed', targetKind: 'command-wrapper', risk: 'medium' })
  })

  it('外部插件占用 imported environment ID 时阻塞整个目标', () => {
    const plan = generateImportPlan(snapshot([artifact()]), target([{ key: 'imported-claude-code:environment:user::imported-claude-code', kind: 'environment', logicalName: 'imported-claude-code', ownership: 'external' }]), new Map(), { scanRevision: 3 })
    expect(plan.operations[0]).toMatchObject({ state: 'blocked', action: 'skip', reasons: ['target-environment-owned-externally'] })
  })

  it('同一环境中的同名 Commands 在计划阶段冲突', () => {
    const first = artifact({ identity: { kind: 'command', scope: 'user', logicalName: 'review' }, normalizedContent: 'A', contentHash: 'a', command: { name: 'review', promptTemplate: 'A' } })
    const second = artifact({ identity: { kind: 'command', scope: 'project', logicalName: 'review', projectKey: '/repo' }, normalizedContent: 'B', contentHash: 'b', command: { name: 'review', promptTemplate: 'B' } })
    const plan = generateImportPlan(snapshot([first, second]), target(), new Map(), { scanRevision: 3 })
    expect(plan.operations).toHaveLength(2)
    expect(plan.operations.every((item) => item.state === 'conflict' && item.reasons.includes('duplicate-command-name'))).toBe(true)
  })

  it('同一环境中的同名 Skills 在计划阶段冲突', () => {
    const first = artifact({ identity: { kind: 'skill', scope: 'user', logicalName: 'deploy' }, normalizedContent: 'A', contentHash: 'a' })
    const second = artifact({ identity: { kind: 'skill', scope: 'project', logicalName: 'deploy', projectKey: '/repo' }, normalizedContent: 'B', contentHash: 'b' })
    const plan = generateImportPlan(snapshot([first, second]), target(), new Map(), { scanRevision: 3 })
    expect(plan.operations).toHaveLength(2)
    expect(plan.operations.every((item) => item.state === 'conflict' && item.reasons.includes('duplicate-skill-name'))).toBe(true)
  })

  it('scoped catalog 被项目 Skill 遮蔽时观测为外部目标', async () => {
    const { observeDshTarget } = await import('../src/planning/target-observer.js')
    const managed: MaterializationRecord = {
      id: 'm', artifactKey: 'claude-code:skill:user::deploy', artifactIdentity: { kind: 'skill', scope: 'user', logicalName: 'deploy' },
      sourceEndpointId: 'claude-code', environmentId: 'imported-claude-code', targetKind: 'skill-provider',
      content: 'body', contentHash: 'h', enabled: true, createdAt: '', updatedAt: '', runId: 'r',
    }
    let scopedReads = 0
    const observation = await observeDshTarget(
      { snapshot: async (options) => ({
        skills: options?.scope ? [{ name: 'deploy', provider: 'filesystem:project-dsh', source: 'project-dsh' }] : [],
        complete: true,
      }) },
      {
        compositionInventory: async () => [{ id: 'imported-claude-code', rows: [{ entryId: null, moduleName: '@local/agent-bridge/environment', enabled: true }] }],
        acquireScope: async () => { scopedReads += 1; return { key: {} } },
      },
      '/repo', undefined, [managed],
    )
    expect(scopedReads).toBe(1)
    expect(observation.artifacts.find((item) => item.key === 'imported-claude-code:skill:user::deploy')?.ownership).toBe('external')
    expect(observation.artifacts.filter((item) => item.key === 'imported-claude-code:skill:user::deploy')).toHaveLength(1)
    expect(observation.warnings.some((warning) => warning.startsWith('managed-skill-not-effective:imported-claude-code:m:'))).toBe(true)
  })

  it('同一环境中的同名 Agents 在计划阶段冲突', () => {
    const definition = { name: 'reviewer', description: 'Reviews', prompt: 'A', disallowedTools: [], unsupportedFields: [] }
    const first = artifact({ identity: { kind: 'agent', scope: 'user', logicalName: 'reviewer' }, normalizedContent: 'A', contentHash: 'a', agent: definition })
    const second = artifact({ identity: { kind: 'agent', scope: 'project', logicalName: 'reviewer', projectKey: '/repo' }, normalizedContent: 'B', contentHash: 'b', agent: { ...definition, prompt: 'B' } })
    const plan = generateImportPlan(snapshot([first, second]), target(), new Map(), { scanRevision: 3 })
    expect(plan.operations).toHaveLength(2)
    expect(plan.operations.every((item) => item.state === 'conflict' && item.reasons.includes('duplicate-agent-name'))).toBe(true)
  })

  it('目标 Agent preset ID 被外部占用时阻塞', async () => {
    const item = artifact({
      identity: { kind: 'agent', scope: 'user', logicalName: 'reviewer' }, normalizedContent: 'A', contentHash: 'a',
      agent: { name: 'reviewer', description: 'Reviews', prompt: 'A', disallowedTools: [], unsupportedFields: [] },
    })
    const id = agentPresetId('claude-code', 'reviewer', planArtifactKey('claude-code', item.identity))
    const plan = generateImportPlan(snapshot([item]), target([
      { key: `preset:${id}`, kind: 'agent', logicalName: id, ownership: 'external' },
    ]), new Map(), { scanRevision: 3 })
    expect(plan.operations[0]).toMatchObject({ action: 'skip', state: 'blocked' })
    expect(plan.operations[0]?.reasons).toContain('target-preset-owned-externally')
  })

  it('目标观测把 Agent Bridge 之外的 preset 记为外部目标', async () => {
    const { observeDshTarget } = await import('../src/planning/target-observer.js')
    const row = { entryId: null, moduleName: '@deepseek-ai/dsh-persona', enabled: true }
    const observation = await observeDshTarget(undefined, {
      compositionInventory: async () => [
        { id: 'standard', rows: [row] },
        { id: 'imported-claude-code', rows: [{ ...row, moduleName: '@local/agent-bridge/environment' }] },
      ],
    }, '')
    expect(observation.artifacts.find((item) => item.key === 'preset:standard')).toMatchObject({
      kind: 'agent', logicalName: 'standard', ownership: 'external',
    })
    expect(observation.artifacts.some((item) => item.key === 'imported-claude-code:environment:user::imported-claude-code')).toBe(true)
  })

  it('带脚本 Skill 在 Phase 1 被阻塞', () => {
    const skill = artifact({
      identity: { kind: 'skill', scope: 'user', logicalName: 'unsafe' },
      resources: [{ relativePath: 'scripts/run.sh', kind: 'script', bytes: 1, contentHash: 'x', executable: true }],
    })
    const plan = generateImportPlan(snapshot([skill]), target(), new Map(), { scanRevision: 3 })
    expect(plan.operations[0]).toMatchObject({ action: 'skip', state: 'blocked' })
    expect(plan.operations[0]?.reasons).toContain('scripted-skill-outside-phase-one')
  })

  it('Skill 的 resources 变化即使正文不变也触发更新计划', () => {
    const key = 'claude-code:skill:user::guide'
    const resource = { relativePath: 'references/guide.md', kind: 'reference' as const, bytes: 5, contentHash: 'r1', executable: false }
    const first = artifact({
      identity: { kind: 'skill', scope: 'user', logicalName: 'guide' },
      source: { endpointId: 'claude-code', nativeRef: '/safe/skills/guide/SKILL.md', observedRevision: 'rev-1' },
      contentHash: 'body', resources: [resource],
    })
    const baseline: ArtifactBaseline = { key, sourceEndpointId: 'claude-code', sourceHash: 'rev-1', targetHash: 'rev-1' }
    const targetItem = { key: 'imported-claude-code:skill:user::guide', kind: 'skill' as const, logicalName: 'guide', contentHash: 'rev-1', ownership: 'bridge-managed' as const }
    const unchanged = generateImportPlan(snapshot([first]), target([targetItem]), new Map([[key, baseline]]), { scanRevision: 3 })
    expect(unchanged.operations[0]).toMatchObject({ state: 'unchanged', action: 'skip' })

    const changed = artifact({
      identity: { kind: 'skill', scope: 'user', logicalName: 'guide' },
      source: { endpointId: 'claude-code', nativeRef: '/safe/skills/guide/SKILL.md', observedRevision: 'rev-2' },
      contentHash: 'body', resources: [{ ...resource, contentHash: 'r2' }],
    })
    const plan = generateImportPlan(snapshot([changed]), target([targetItem]), new Map([[key, baseline]]), { scanRevision: 3 })
    expect(plan.operations[0]).toMatchObject({ state: 'proposed', action: 'update', expectedSourceHash: 'rev-2', afterHash: 'rev-2' })
    expect(validateImportPlan(plan, snapshot([changed]), target([targetItem]))).toMatchObject({ valid: true })
    const stale = artifact({
      identity: { kind: 'skill', scope: 'user', logicalName: 'guide' },
      source: { endpointId: 'claude-code', nativeRef: '/safe/skills/guide/SKILL.md', observedRevision: 'rev-3' },
      contentHash: 'body', resources: [{ ...resource, contentHash: 'r3' }],
    })
    expect(validateImportPlan(plan, snapshot([stale]), target([targetItem]))).toMatchObject({ valid: false, reasons: ['source-changed'] })
  })

  it('baseline 双边分叉进入冲突', () => {
    const item = artifact({ contentHash: 'source-new' })
    const artifactKey = planArtifactKey('claude-code', item.identity)
    const baseline: ArtifactBaseline = { key: artifactKey, sourceEndpointId: 'claude-code', sourceHash: 'old', targetHash: 'old' }
    const key = `imported-claude-code:instruction:user::CLAUDE.md`
    const plan = generateImportPlan(snapshot([item]), target([{ key, kind: 'instruction', logicalName: 'CLAUDE.md', contentHash: 'target-new', ownership: 'bridge-managed' }]), new Map([[artifactKey, baseline]]), { scanRevision: 3 })
    expect(plan.operations[0]).toMatchObject({ state: 'conflict', reasons: ['source-and-target-diverged'] })
  })

  it('source 或 target revision 变化会使计划过期', () => {
    const scan = snapshot([artifact()])
    const plan = generateImportPlan(scan, target(), new Map(), { scanRevision: 3 })
    expect(validateImportPlan(plan, scan, target())).toMatchObject({ valid: true, reasons: [] })
    expect(validateImportPlan(plan, { ...scan, revision: 4 }, target([], 'target-2'))).toMatchObject({
      valid: false,
      reasons: ['scan-revision-changed', 'target-revision-changed'],
    })
  })

  it('计划内容有稳定 digest 且生成后不被输入 mutation 改写', () => {
    const item = artifact()
    const scan = snapshot([item])
    const plan = generateImportPlan(scan, target(), new Map(), { scanRevision: 3 }, 0, new Date('2026-01-01T00:00:00Z'))
    item.contentHash = 'mutated'
    expect(plan.operations[0]?.expectedSourceHash).toBe('source-1')
    expect(plan.digest).toHaveLength(64)
  })
})
