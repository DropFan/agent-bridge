import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { apply } from '../src/host/environment.js'
import { SkillResourceStore, verifyResourceSet } from '../src/materialization/resources.js'
import { observedSkillRevision, skillResourceRevision } from '../src/shared/artifact-revision.js'
import { sha256 } from '../src/shared/hash.js'
import type { PortableArtifact, StaticResource } from '../src/shared/contracts.js'
import type { MaterializationRecord } from '../src/materialization/contracts.js'

async function fixture(contents: Record<string, string> = {
  'references/guide.md': '# Guide\n',
  'assets/data.txt': 'data\n',
}) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'agent-bridge-resources-'))
  const source = path.join(base, 'source', 'guide')
  for (const [relativePath, content] of Object.entries(contents)) {
    const file = path.join(source, relativePath)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  const resources: StaticResource[] = Object.keys(contents).sort().map((relativePath) => ({
    relativePath,
    kind: relativePath.startsWith('references/') ? 'reference' : 'asset',
    bytes: Buffer.byteLength(contents[relativePath]!),
    contentHash: sha256(contents[relativePath]!),
    executable: false,
  }))
  const content = '---\nname: guide\n---\nBody\n'
  const contentHash = sha256(content)
  const artifact: PortableArtifact = {
    identity: { kind: 'skill', scope: 'user', logicalName: 'guide' },
    source: {
      endpointId: 'claude-code',
      nativeRef: path.join(source, 'SKILL.md'),
      observedRevision: observedSkillRevision(contentHash, resources),
    },
    title: 'guide',
    normalizedContent: content,
    contentHash,
    sensitivity: 'public',
    resources,
  }
  return { artifact, root: path.join(base, 'managed') }
}

describe('Skill 静态资源', () => {
  it('写入经过复验的资源并在 verify 时发现篡改、额外文件与删除', async () => {
    const { artifact, root } = await fixture()
    const store = new SkillResourceStore(root)
    const set = await store.write('claude-code:skill:user::guide', artifact)
    expect(set.revision).toBe(skillResourceRevision(artifact.resources))
    expect(await readFile(path.join(set.directory, 'references', 'guide.md'), 'utf8')).toBe('# Guide\n')
    expect(await verifyResourceSet(set)).toBeUndefined()

    await writeFile(path.join(set.directory, 'references', 'guide.md'), 'tampered')
    expect(await verifyResourceSet(set)).toBe('resource-changed:references/guide.md')

    await writeFile(path.join(set.directory, 'references', 'extra.md'), 'extra')
    expect(await verifyResourceSet(set)).toBe('resource-unexpected:references/extra.md')

    await store.remove(set.directory)
    expect(await verifyResourceSet(set)).toBe('resource-directory-missing')
  })

  it('拒绝扫描后变化的来源资源与不一致的修订', async () => {
    const { artifact, root } = await fixture()
    await writeFile(path.join(path.dirname(artifact.source.nativeRef), 'references', 'guide.md'), 'changed')
    await expect(new SkillResourceStore(root).write('k', artifact)).rejects.toThrow('source-resource-changed:references/guide.md')

    const fresh = await fixture()
    const wrongRevision = {
      ...fresh.artifact,
      source: { ...fresh.artifact.source, observedRevision: 'wrong' },
    }
    await expect(new SkillResourceStore(fresh.root).write('k', wrongRevision)).rejects.toThrow('resource-revision-mismatch')
  })

  it('拒绝脚本、可执行资源、不安全路径以及删除根外目录', async () => {
    const { artifact, root } = await fixture()
    const store = new SkillResourceStore(root)
    await expect(store.write('k', {
      ...artifact,
      resources: [...artifact.resources, {
        relativePath: 'scripts/run.sh', kind: 'script', bytes: 1, contentHash: 'x', executable: false,
      }],
    })).rejects.toThrow('executable-skill-resource')
    await expect(store.write('k', {
      ...artifact,
      resources: [{ ...artifact.resources[0]!, relativePath: '../outside' }],
    })).rejects.toThrow('resource-invalid-path:../outside')
    await expect(store.remove(path.join(root, '..', 'outside'))).rejects.toThrow('resource-directory-outside-root')
  })

  it('把资源基址与 Skill 元数据传给 DSH skills.register', async () => {
    const { artifact, root } = await fixture()
    const set = await new SkillResourceStore(root).write('k', artifact)
    const registered: Array<Record<string, unknown>> = []
    const services = {
      systemPrompt: { section: () => () => undefined },
      skills: { register: (input: Record<string, unknown>) => { registered.push(input); return () => undefined } },
      commands: { register: () => () => undefined },
    }
    const record: MaterializationRecord = {
      id: 'm', artifactKey: 'k', artifactIdentity: artifact.identity, sourceEndpointId: 'claude-code',
      environmentId: 'imported-claude-code', targetKind: 'skill-provider', content: artifact.normalizedContent!,
      contentHash: artifact.source.observedRevision, skill: {
        description: 'desc', whenToUse: 'when', invocation: { modelInvocable: false, userInvocable: true }, unsupportedFields: ['hooks'],
      }, resourceSet: set, enabled: true, createdAt: '', updatedAt: '', runId: 'r',
    }
    apply({ get: (name: string) => (services as Record<string, unknown>)[name] } as never, {
      environmentId: 'imported-claude-code', records: [record],
    })
    expect(registered[0]).toMatchObject({
      name: 'guide',
      description: 'desc',
      whenToUse: 'when',
      invocation: { modelInvocable: false, userInvocable: true },
      resourceBase: { kind: 'directory', path: set.directory },
    })
  })
})
