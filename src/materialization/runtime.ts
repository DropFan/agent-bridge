import type { Context } from '@deepseek-ai/cordis'
import type { MaterializationRecord } from './contracts.js'
import { agentPresetDefinition } from './agent-preset.js'
import { duplicateAgentName, duplicateSkillName } from './validation.js'
import { verifyResourceSet } from './resources.js'

interface SkillSummary {
  name: string
  provider: string
  source: string
}

interface SkillsService {
  snapshot(options?: { cwd?: string; scope?: object }): Promise<{ skills: SkillSummary[]; complete: boolean }>
}

interface ScopeLease {
  key: object
  [Symbol.asyncDispose]?: () => Promise<void>
}

interface AgentPresetsService {
  register(definition: {
    id: string
    name?: string
    description?: string
    order?: number
    plugins: Array<{ id: string; name: string; config: unknown }>
  }): Promise<() => Promise<void>>
  compositionInventory(): Promise<Array<{
    id: string
    broken?: string
    rows: Array<{ moduleName: string; enabled: boolean | 'conditional'; fiberState?: number }>
  }>>
  acquireScope?(id?: string): Promise<ScopeLease>
}

export class MaterializationRuntime {
  private records = new Map<string, MaterializationRecord>()
  private environments = new Map<string, Array<() => Promise<void>>>()

  constructor(private readonly ctx: Context) {}

  async replace(records: readonly MaterializationRecord[]): Promise<void> {
    await this.dispose()
    this.records = new Map(records.map((record) => [record.id, record]))
    for (const environmentId of this.environmentIds()) await this.rebuild(environmentId)
  }

  async apply(record: MaterializationRecord): Promise<void> {
    const previous = this.records.get(record.id)
    this.records.set(record.id, record)
    try {
      await this.rebuild(record.environmentId)
    } catch (error) {
      if (previous) this.records.set(record.id, previous)
      else this.records.delete(record.id)
      await this.rebuild(record.environmentId).catch(() => undefined)
      throw error
    }
  }

  async remove(id: string): Promise<void> {
    const record = this.records.get(id)
    if (!record) return
    this.records.delete(id)
    try {
      await this.rebuild(record.environmentId)
    } catch (error) {
      this.records.set(id, record)
      await this.rebuild(record.environmentId).catch(() => undefined)
      throw error
    }
  }

  async setArtifactEnabled(id: string, enabled: boolean): Promise<MaterializationRecord> {
    const record = this.records.get(id)
    if (!record) throw new Error('materialization-not-found')
    const next = { ...record, enabled, updatedAt: new Date().toISOString() }
    this.records.set(id, next)
    try {
      await this.rebuild(record.environmentId)
    } catch (error) {
      this.records.set(id, record)
      await this.rebuild(record.environmentId).catch(() => undefined)
      throw error
    }
    return next
  }

  async disableEnvironment(environmentId: string): Promise<MaterializationRecord[]> {
    const previous = new Map(this.records)
    const changed: MaterializationRecord[] = []
    for (const record of this.records.values()) {
      if (record.environmentId !== environmentId || !record.enabled) continue
      const next = { ...record, enabled: false, updatedAt: new Date().toISOString() }
      this.records.set(record.id, next)
      changed.push(next)
    }
    try {
      await this.rebuild(environmentId)
    } catch (error) {
      this.records = previous
      await this.rebuild(environmentId).catch(() => undefined)
      throw error
    }
    return changed
  }

  async verifyEnvironment(environmentId: string, cwd?: string): Promise<{ valid: boolean; diagnostic?: string }> {
    const records = [...this.records.values()].filter((record) => record.environmentId === environmentId)
    const enabled = records.filter((record) => record.enabled)
    const inventory = await this.agentPresets().compositionInventory()
    const preset = inventory.find((item) => item.id === environmentId)
    if (!enabled.length) return preset === undefined ? { valid: true } : { valid: false, diagnostic: 'disabled-environment-still-mounted' }
    if (!preset) return { valid: false, diagnostic: 'preset-missing' }
    if (preset.broken) return { valid: false, diagnostic: `preset-broken:${preset.broken}` }
    if (!preset.rows.some((row) => row.moduleName === '@local/agent-bridge/environment' && row.enabled === true)) return { valid: false, diagnostic: 'environment-plugin-missing' }
    const commandRecords = enabled.filter((record) => record.targetKind === 'command-wrapper')
    if (commandRecords.some((record) => !record.command || record.command.name !== record.artifactIdentity.logicalName)) {
      return { valid: false, diagnostic: 'command-metadata-invalid' }
    }
    const duplicate = duplicateSkillName(enabled)
    if (duplicate) return { valid: false, diagnostic: `duplicate-skill-name:${duplicate}` }
    const duplicateAgent = duplicateAgentName(enabled)
    if (duplicateAgent) return { valid: false, diagnostic: `duplicate-agent-name:${duplicateAgent}` }
    for (const record of enabled) {
      if (record.targetKind !== 'skill-provider' || !record.resourceSet) continue
      const diagnostic = await verifyResourceSet(record.resourceSet)
      if (diagnostic) return { valid: false, diagnostic }
    }
    const skillDiagnostic = await this.inspectSkills(environmentId, enabled, cwd)
    if (skillDiagnostic) return { valid: false, diagnostic: skillDiagnostic }
    for (const record of enabled.filter((item) => item.targetKind === 'agent-preset')) {
      const agentDiagnostic = inspectAgentPreset(record, inventory)
      if (agentDiagnostic) return { valid: false, diagnostic: agentDiagnostic }
    }
    return { valid: true }
  }

  async verify(record: MaterializationRecord, cwd?: string): Promise<boolean> {
    const stored = this.records.get(record.id)
    if (stored?.contentHash !== record.contentHash || stored.enabled !== record.enabled) return false
    const inventory = await this.agentPresets().compositionInventory()
    if (record.targetKind === 'agent-preset' && !record.enabled) {
      let definition: ReturnType<typeof agentPresetDefinition>
      try {
        definition = agentPresetDefinition(record)
      } catch {
        return false
      }
      return inventory.find((item) => item.id === definition.id) === undefined
    }
    const preset = inventory.find((item) => item.id === record.environmentId)
    if (!record.enabled) return preset === undefined
    if (record.targetKind === 'command-wrapper' && (!record.command || record.command.name !== record.artifactIdentity.logicalName)) return false
    if (preset === undefined || preset.broken !== undefined
      || !preset.rows.some((row) => row.moduleName === '@local/agent-bridge/environment' && row.enabled === true)) return false
    const enabled = [...this.records.values()].filter((item) => item.environmentId === record.environmentId && item.enabled)
    if (duplicateSkillName(enabled) || duplicateAgentName(enabled)) return false
    if (record.targetKind === 'skill-provider') {
      if (record.resourceSet && await verifyResourceSet(record.resourceSet)) return false
      return (await this.inspectSkills(record.environmentId, [record], cwd)) === undefined
    }
    if (record.targetKind === 'agent-preset') {
      return inspectAgentPreset(record, inventory) === undefined
    }
    return true
  }

  list(): MaterializationRecord[] { return [...this.records.values()] }

  async dispose(): Promise<void> {
    for (const disposers of [...this.environments.values()].reverse()) await disposeAll(disposers)
    this.environments.clear()
  }

  private async rebuild(environmentId: string): Promise<void> {
    const records = [...this.records.values()].filter((record) => record.environmentId === environmentId && record.enabled)
    const duplicate = duplicateSkillName(records)
    if (duplicate) throw new Error(`duplicate-skill-name:${duplicate}`)
    const duplicateAgent = duplicateAgentName(records)
    if (duplicateAgent) throw new Error(`duplicate-agent-name:${duplicateAgent}`)
    const previous = this.environments.get(environmentId)
    if (previous) await disposeAll(previous)
    this.environments.delete(environmentId)
    if (!records.length) return
    const disposers: Array<() => Promise<void>> = []
    try {
      const contributions = records.filter((record) => record.targetKind !== 'agent-preset')
      disposers.push(await this.agentPresets().register({
        id: environmentId,
        name: environmentName(environmentId),
        description: 'Managed by Agent Bridge. Disable from Agent Bridge settings to remove its runtime contributions.',
        order: 100,
        plugins: [{
          id: 'agent-bridge-environment',
          name: '@local/agent-bridge/environment',
          config: { environmentId, records: contributions },
        }],
      }))
      for (const record of records.filter((item) => item.targetKind === 'agent-preset')) {
        disposers.push(await this.agentPresets().register(agentPresetDefinition(record)))
      }
      this.environments.set(environmentId, disposers)
    } catch (error) {
      await disposeAll(disposers).catch(() => undefined)
      throw error
    }
  }

  private environmentIds(): string[] {
    return [...new Set([...this.records.values()].filter((record) => record.enabled).map((record) => record.environmentId))]
  }

  private async inspectSkills(
    environmentId: string,
    records: readonly MaterializationRecord[],
    cwd?: string,
  ): Promise<string | undefined> {
    const skillRecords = records.filter((record) => record.enabled && record.targetKind === 'skill-provider')
      .sort((left, right) => left.artifactIdentity.logicalName.localeCompare(right.artifactIdentity.logicalName))
    if (!skillRecords.length) return undefined
    const skills = this.ctx.get('skills') as SkillsService | undefined
    if (!skills) return 'skills-service-unavailable'
    const agentPresets = this.agentPresets()
    if (typeof agentPresets.acquireScope !== 'function') return 'scoped-skill-observation-unavailable'
    let catalog: { skills: SkillSummary[]; complete: boolean }
    try {
      const lease = await agentPresets.acquireScope(environmentId)
      try {
        catalog = await skills.snapshot({ ...(cwd ? { cwd } : {}), scope: lease.key })
      } finally {
        await lease[Symbol.asyncDispose]?.()
      }
    } catch {
      return 'skill-observation-failed'
    }
    if (!catalog.complete) return 'skill-catalog-incomplete'
    for (const record of skillRecords) {
      const name = record.artifactIdentity.logicalName
      const winner = catalog.skills.find((skill) => skill.name === name)
      if (!winner) return `skill-missing:${name}`
      if (winner.provider !== `agent-bridge:${record.sourceEndpointId}`) return `skill-shadowed:${name}:${winner.provider}`
    }
    return undefined
  }

  private agentPresets(): AgentPresetsService {
    const service = this.ctx.get('agentPresets') as AgentPresetsService | undefined
    if (!service) throw new Error('agent-presets-unavailable')
    return service
  }
}

function environmentName(id: string): string {
  if (id === 'imported-claude-code') return 'Imported from Claude Code'
  if (id === 'imported-codex') return 'Imported from Codex'
  return id
}

async function disposeAll(disposers: ReadonlyArray<() => Promise<void>>): Promise<void> {
  for (const dispose of [...disposers].reverse()) await dispose()
}

function inspectAgentPreset(
  record: MaterializationRecord,
  inventory: Awaited<ReturnType<AgentPresetsService['compositionInventory']>>,
): string | undefined {
  const name = record.artifactIdentity.logicalName
  let definition: ReturnType<typeof agentPresetDefinition>
  try {
    definition = agentPresetDefinition(record)
  } catch {
    return `agent-metadata-missing:${name}`
  }
  const preset = inventory.find((item) => item.id === definition.id)
  if (!preset) return `agent-preset-missing:${name}`
  if (preset.broken) return `agent-preset-broken:${name}`
  for (const plugin of definition.plugins) {
    if (!preset.rows.some((row) => row.moduleName === plugin.name && row.enabled === true)) {
      return `agent-preset-plugin-missing:${name}:${plugin.name}`
    }
  }
  return undefined
}
