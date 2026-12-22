import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const out = join(process.cwd(), 'lib')
const schema = (name, expression) => `let ${name}Value\nconst ${name} = () => (${name}Value ??= ${expression})`
const definitions = [
  schema('overviewSchema', `z.object({ snapshot: z.unknown().optional(), activities: z.array(z.unknown()), latestPlan: z.unknown().optional(), running: z.boolean() })`),
  schema('scanRequestSchema', `z.object({ includeProject: z.boolean().optional(), workspaceId: z.string().optional() })`),
  schema('scanSnapshotSchema', `z.object({ id: z.string(), revision: z.number(), startedAt: z.string(), completedAt: z.string(), state: z.enum(['success','partial','error']), endpoints: z.array(z.unknown()), artifacts: z.array(z.unknown()), warnings: z.array(z.unknown()) })`),
  schema('generatePlanRequestSchema', `z.object({ scanRevision: z.number(), sourceEndpointIds: z.array(z.enum(['claude-code','codex'])).optional() })`),
  schema('validatePlanRequestSchema', `z.object({ planId: z.string() })`),
  schema('planSchema', `z.object({ id: z.string(), createdAt: z.string(), scanId: z.string(), scanRevision: z.number(), projectLinkRevision: z.number(), targetRevision: z.string(), sourceEndpointIds: z.array(z.string()), targetEnvironmentIds: z.array(z.string()), operations: z.array(z.unknown()), warnings: z.array(z.string()), blockers: z.array(z.string()), digest: z.string() })`),
  schema('validationSchema', `z.object({ planId: z.string(), valid: z.boolean(), checkedAt: z.string(), reasons: z.array(z.string()) })`),
  schema('executeSchema', `z.object({ planId: z.string(), planDigest: z.string(), confirmed: z.literal(true) })`),
  schema('environmentRequestSchema', `z.object({ environmentId: z.string() })`),
  schema('artifactControlSchema', `z.object({ materializationId: z.string(), enabled: z.boolean() })`),
  schema('runRequestSchema', `z.object({ runId: z.string() })`),
  schema('discoverProjectsSchema', `z.object({ workspaceId: z.string() })`),
  schema('confirmProjectSchema', `z.object({ candidateId: z.string(), expectedRevision: z.string() })`),
  schema('unlinkProjectSchema', `z.object({ linkId: z.string(), expectedRevision: z.number() })`),
  schema('refreshConversationsSchema', `z.object({})`),
  schema('exportConversationSchema', `z.object({ conversationId: z.string() })`),
].join('\n')
const codec = (symbol, create) => `{ mode: 'strict', typeSymbol: '${symbol}', create: ${create} }`
const method = (name, params, result, cancellation = false) => `'agentBridge/${name}': { service: 'agentBridge', invocation: { kind: 'direct' }, parameters: [${params}], ${cancellation ? "cancellation: { parameter: 'signal' }," : ''} result: ${result} }`
const parameter = (name, symbol, create) => `{ name: '${name}', source: 'json', codec: ${codec(symbol, create)}, strictCodec: ${codec(symbol, create)} }`
const methods = `{
${method('overview', '', codec('@local/agent-bridge#Overview', 'overviewSchema'))},
${method('scan', parameter('request', '@local/agent-bridge#ScanRequest', 'scanRequestSchema'), codec('@local/agent-bridge#ScanSnapshot', 'scanSnapshotSchema'), true)},
${method('generatePlan', parameter('request', '@local/agent-bridge#GenerateImportPlanRequest', 'generatePlanRequestSchema'), codec('@local/agent-bridge#ImportPlan', 'planSchema'), true)},
${method('validatePlan', parameter('request', '@local/agent-bridge#ValidateImportPlanRequest', 'validatePlanRequestSchema'), codec('@local/agent-bridge#ImportPlanValidation', 'validationSchema'), true)},
${method('executePlan', parameter('request', '@local/agent-bridge#ExecuteImportPlanRequest', 'executeSchema'), codec('@local/agent-bridge#ImportRun', '() => z.unknown()'), true)},
${method('disableEnvironment', parameter('request', '@local/agent-bridge#DisableEnvironmentRequest', 'environmentRequestSchema'), codec('@local/agent-bridge#EnvironmentViews', '() => z.array(z.unknown())'))},
${method('setArtifactEnabled', parameter('request', '@local/agent-bridge#SetArtifactEnabledRequest', 'artifactControlSchema'), codec('@local/agent-bridge#EnvironmentViews', '() => z.array(z.unknown())'))},
${method('verifyEnvironment', parameter('request', '@local/agent-bridge#VerifyEnvironmentRequest', 'environmentRequestSchema'), codec('@local/agent-bridge#EnvironmentView', '() => z.unknown()'))},
${method('rollbackRun', parameter('request', '@local/agent-bridge#RollbackRunRequest', 'runRequestSchema'), codec('@local/agent-bridge#ImportRun', '() => z.unknown()'))},
${method('environments', '', codec('@local/agent-bridge#EnvironmentViews', '() => z.array(z.unknown())'))},
${method('runs', '', codec('@local/agent-bridge#ImportRuns', '() => z.array(z.unknown())'))},
${method('discoverProjects', parameter('request', '@local/agent-bridge#DiscoverProjectsRequest', 'discoverProjectsSchema'), codec('@local/agent-bridge#ProjectDiscoverySnapshot', '() => z.unknown()'), true)},
${method('projectLinks', '', codec('@local/agent-bridge#ProjectLinks', '() => z.array(z.unknown())'))},
${method('confirmProjectLink', parameter('request', '@local/agent-bridge#ConfirmProjectLinkRequest', 'confirmProjectSchema'), codec('@local/agent-bridge#ProjectLink', '() => z.unknown()'))},
${method('unlinkProject', parameter('request', '@local/agent-bridge#UnlinkProjectRequest', 'unlinkProjectSchema'), codec('@local/agent-bridge#Boolean', '() => z.boolean()'))},
${method('conversations', '', codec('@local/agent-bridge#ConversationIndexView', '() => z.unknown()'))},
${method('refreshConversations', parameter('request', '@local/agent-bridge#RefreshConversationsRequest', 'refreshConversationsSchema'), codec('@local/agent-bridge#ConversationIndexView', '() => z.unknown()'), true)},
${method('exportConversation', parameter('request', '@local/agent-bridge#ExportConversationRequest', 'exportConversationSchema'), codec('@local/agent-bridge#ConversationExport', '() => z.unknown()'))}
}`
const common = `import { z } from 'zod'\nimport { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'\n${definitions}\nconst info = createTypertRemoteInfo({ package: '@local/agent-bridge', methods: ${methods} }, z)\n`
writeFileSync(join(out, 'typert.remote-client.js'), `${common}export const TYPERT_REMOTE = info\nexport default TYPERT_REMOTE\n`)
writeFileSync(join(out, 'typert.host.js'), `${common}export const TYPERT = { package: '@local/agent-bridge', face: 'host', schemas: [], get invocations() { return info.descriptors }, model: { services: [], events: [], objects: [] } }\n`)
writeFileSync(join(out, 'typert.remote-client.d.ts'), `import type { TypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol'\nexport declare const TYPERT_REMOTE: TypertRemoteInfo\nexport default TYPERT_REMOTE\n`)
writeFileSync(join(out, 'typert.host.d.ts'), `export declare const TYPERT: unknown\n`)
