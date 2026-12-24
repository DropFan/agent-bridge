import { describe, expect, it } from 'vitest'
import { assessForDsh } from '../src/core/compatibility.js'
import type { PortableArtifact } from '../src/shared/contracts.js'

function artifact(overrides: Partial<PortableArtifact> = {}): PortableArtifact {
  return {
    identity: { kind: 'skill', scope: 'user', logicalName: 'example' },
    source: { endpointId: 'claude-code', nativeRef: '/tmp/example/SKILL.md', observedRevision: 'rev' },
    title: 'example',
    contentHash: 'hash',
    sensitivity: 'public',
    resources: [],
    ...overrides,
  }
}

describe('assessForDsh', () => {
  it('将无脚本 Skill 评估为原生 Medium', () => {
    expect(assessForDsh(artifact())).toMatchObject({ level: 'native', risk: 'medium', targetKind: 'skill-provider' })
  })

  it('将带脚本的 Skill 评估为阻塞的 High 风险', () => {
    expect(assessForDsh(artifact({ resources: [{
      relativePath: 'scripts/run.sh', kind: 'script', bytes: 10, contentHash: 'x', executable: true,
    }] }))).toMatchObject({
      level: 'blocked', risk: 'high', blockers: ['scripted-skill-outside-phase-one'],
    })
  })

  it('将带可执行资源的 Skill 评估为阻塞', () => {
    expect(assessForDsh(artifact({ resources: [{
      relativePath: 'references/tool', kind: 'reference', bytes: 10, contentHash: 'x', executable: true,
    }] }))).toMatchObject({
      level: 'blocked', risk: 'high', blockers: ['executable-skill-resource-outside-phase-one'],
    })
  })

  it('不受支持的 Skill 字段降为 adapted 并显式记录损失', () => {
    const assessment = assessForDsh(artifact({
      skill: { unsupportedFields: ['allowed-tools', 'hooks'], invocation: { modelInvocable: true, userInvocable: true } },
    }))
    expect(assessment).toMatchObject({ level: 'adapted', risk: 'medium', targetKind: 'skill-provider' })
    expect(assessment.losses.some((loss) => loss.includes('allowed-tools'))).toBe(true)
    expect(assessment.losses.some((loss) => loss.includes('hooks'))).toBe(true)
  })

  it('阻止敏感 artifact', () => {
    expect(assessForDsh(artifact({ sensitivity: 'sensitive' }))).toMatchObject({ level: 'blocked', risk: 'forbidden' })
  })
})
