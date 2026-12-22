import type { MaterializationRecord } from './contracts.js'

export function duplicateSkillName(records: readonly MaterializationRecord[]): string | undefined {
  const names = records
    .filter((record) => record.enabled && record.targetKind === 'skill-provider')
    .map((record) => record.artifactIdentity.logicalName)
    .sort()
  for (let index = 1; index < names.length; index += 1) {
    if (names[index] === names[index - 1]) return names[index]
  }
  return undefined
}

export function duplicateAgentName(records: readonly MaterializationRecord[]): string | undefined {
  const names = records
    .filter((record) => record.enabled && record.targetKind === 'agent-preset')
    .map((record) => record.artifactIdentity.logicalName.toLowerCase())
    .sort()
  return names.find((name, index) => index > 0 && name === names[index - 1])
}
