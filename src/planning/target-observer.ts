import { sha256 } from '../shared/hash.js'
import { identityKey } from '../core/identity.js'
import { agentPresetId } from '../materialization/agent-preset.js'
import type { MaterializationRecord } from '../materialization/contracts.js'
import type { DshTargetObservation, TargetArtifactObservation } from './contracts.js'

export interface SkillsReader {
  snapshot(options?: { cwd?: string; signal?: AbortSignal; scope?: object }): Promise<{
    skills: Array<{ name: string; provider: string; source: string }>
    complete: boolean
  }>
}

export interface AgentPresetsReader {
  compositionInventory(): Promise<Array<{
    id: string
    broken?: string
    rows: Array<{ entryId: string | null; moduleName: string; enabled: boolean | 'conditional' }>
  }>>
  acquireScope?(id?: string): Promise<{ key: object; [Symbol.asyncDispose]?: () => Promise<void> }>
}

export async function observeDshTarget(
  skills: SkillsReader | undefined,
  agentPresets: AgentPresetsReader | undefined,
  cwd: string,
  signal?: AbortSignal,
  managedRecords: readonly MaterializationRecord[] = [],
): Promise<DshTargetObservation> {
  const artifacts: TargetArtifactObservation[] = []
  const warnings: string[] = []
  const livePresets = new Map<string, { broken?: string; active: boolean; rows: Array<{ moduleName: string; enabled: boolean | 'conditional' }> }>()
  let complete = true

  if (skills) {
    const catalog = await skills.snapshot({ cwd, ...(signal ? { signal } : {}) })
    complete &&= catalog.complete
    for (const skill of catalog.skills) {
      const environment = providerEnvironment(skill.provider)
      if (!environment) continue
      artifacts.push({
        key: `${environment}:skill:user::${encodeURIComponent(skill.name)}`,
        kind: 'skill',
        logicalName: skill.name,
        ownership: skill.provider.startsWith('agent-bridge:') ? 'bridge-managed' : 'external',
      })
    }
  } else {
    complete = false
    warnings.push('dsh-skills-service-unavailable')
  }

  if (agentPresets) {
    for (const preset of await agentPresets.compositionInventory()) {
      const active = preset.rows.some((row) => row.moduleName === '@local/agent-bridge/environment' && row.enabled === true)
      const managedByBridge = preset.rows.some((row) => /^@local\/agent-bridge(?:\/|$)/u.test(row.moduleName))
      livePresets.set(preset.id, { ...(preset.broken ? { broken: preset.broken } : {}), active, rows: preset.rows })
      if (!managedByBridge) {
        artifacts.push({
          key: `preset:${preset.id}`,
          kind: 'agent',
          logicalName: preset.id,
          contentHash: sha256(JSON.stringify({ broken: preset.broken, rows: preset.rows })),
          ownership: 'external',
        })
      }
      if (!preset.id.startsWith('imported-')) continue
      artifacts.push({
        key: `${preset.id}:environment:user::${encodeURIComponent(preset.id)}`,
        kind: 'environment',
        logicalName: preset.id,
        contentHash: sha256(JSON.stringify({ broken: preset.broken, rows: preset.rows })),
        ownership: managedByBridge ? 'bridge-managed' : 'external',
      })
      if (preset.broken) warnings.push(`preset-broken:${preset.id}`)
    }
  } else {
    complete = false
    warnings.push('dsh-agent-presets-service-unavailable')
  }

  const shadowedRecordIds = new Set<string>()
  const scopedSkillRecords = new Map<string, MaterializationRecord[]>()
  for (const record of managedRecords) {
    if (!record.enabled || record.targetKind !== 'skill-provider') continue
    const preset = livePresets.get(record.environmentId)
    if (!preset || preset.broken || !preset.active) continue
    scopedSkillRecords.set(record.environmentId, [...(scopedSkillRecords.get(record.environmentId) ?? []), record])
  }
  if (scopedSkillRecords.size > 0) {
    if (!skills || !agentPresets || typeof agentPresets.acquireScope !== 'function') {
      complete = false
      warnings.push('scoped-skill-observation-unavailable')
    } else {
      for (const [environmentId, records] of [...scopedSkillRecords.entries()].sort(([left], [right]) => left.localeCompare(right))) {
        let lease: { key: object; [Symbol.asyncDispose]?: () => Promise<void> }
        try {
          lease = await agentPresets.acquireScope(environmentId)
        } catch {
          complete = false
          warnings.push(`scoped-skill-observation-failed:${environmentId}`)
          continue
        }
        try {
          const catalog = await skills.snapshot({ cwd, ...(signal ? { signal } : {}), scope: lease.key })
          complete &&= catalog.complete
          for (const record of records) {
            const winner = catalog.skills.find((skill) => skill.name === record.artifactIdentity.logicalName)
            if (winner && winner.provider === `agent-bridge:${record.sourceEndpointId}`) continue
            shadowedRecordIds.add(record.id)
            artifacts.push({
              key: `${environmentId}:${identityKey(record.artifactIdentity)}`,
              kind: 'skill',
              logicalName: record.artifactIdentity.logicalName,
              contentHash: sha256(JSON.stringify({ provider: winner?.provider ?? null, source: winner?.source ?? null })),
              ownership: 'external',
            })
            warnings.push(`managed-skill-not-effective:${environmentId}:${record.id}:${winner?.provider ?? 'missing'}`)
          }
        } catch {
          complete = false
          warnings.push(`scoped-skill-observation-failed:${environmentId}`)
        } finally {
          const dispose = lease[Symbol.asyncDispose]
          if (dispose) await dispose.call(lease).catch(() => undefined)
        }
      }
    }
  }

  for (const record of managedRecords) {
    if (!record.enabled) continue
    const preset = livePresets.get(record.environmentId)
    if (!preset || preset.broken || !preset.active) {
      complete = false
      warnings.push(`managed-target-unavailable:${record.environmentId}:${record.id}`)
      continue
    }
    if (record.targetKind === 'agent-preset') {
      const expectedId = agentPresetId(record.sourceEndpointId, record.artifactIdentity.logicalName, record.artifactKey)
      const agentPreset = livePresets.get(expectedId)
      if (!agentPreset || agentPreset.broken || !agentPreset.rows.some((row) => row.moduleName === '@local/agent-bridge/agent' && row.enabled === true)) {
        complete = false
        warnings.push(`managed-agent-preset-unavailable:${record.environmentId}:${record.id}`)
        continue
      }
    }
    if (shadowedRecordIds.has(record.id)) continue
    artifacts.push({
      key: `${record.environmentId}:${identityKey(record.artifactIdentity)}`,
      kind: record.targetKind === 'agent-preset' ? 'agent' : record.targetKind === 'system-prompt' ? 'instruction' : record.targetKind === 'command-wrapper' ? 'command' : 'skill',
      logicalName: record.artifactIdentity.logicalName,
      contentHash: record.contentHash,
      ownership: 'bridge-managed',
    })
  }
  const byKey = new Map<string, TargetArtifactObservation>()
  for (const artifact of artifacts) byKey.set(artifact.key, artifact)
  const stable = [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key))
  return {
    revision: sha256(JSON.stringify(stable)),
    observedAt: new Date().toISOString(),
    artifacts: stable,
    complete,
    warnings,
  }
}

function providerEnvironment(provider: string): string | undefined {
  if (provider === 'agent-bridge:claude-code') return 'imported-claude-code'
  if (provider === 'agent-bridge:codex') return 'imported-codex'
  return undefined
}
