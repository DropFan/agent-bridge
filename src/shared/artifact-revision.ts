import { sha256 } from './hash.js'
import type { PortableArtifact, StaticResource } from './contracts.js'

export function skillResourceRevision(resources: readonly StaticResource[]): string {
  return resources
    .map((item) => [item.relativePath, item.kind, item.bytes, item.contentHash, item.executable].join(':'))
    .join('|')
}

export function observedSkillRevision(contentHash: string, resources: readonly StaticResource[]): string {
  return sha256(`${contentHash}:${skillResourceRevision(resources)}`)
}

/**
 * 源端修订标识：带资源的 Skill 还必须覆盖 resources 的路径与哈希；
 * 其它 artifact 沿用正文哈希，避免已有基线因观测口径变化而全部失效。
 */
export function artifactRevision(artifact: PortableArtifact): string {
  return artifact.resources.length > 0 ? artifact.source.observedRevision : artifact.contentHash
}
