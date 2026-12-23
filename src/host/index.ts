import { Service, type Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { createScanController, validateScanRequest, type Overview, type ScanRequest } from '../application/scan-controller.js'
import { PlanController } from '../application/plan-controller.js'
import { ImportController } from '../application/import-controller.js'
import { ProjectController, type DiscoverProjectsRequest } from '../application/project-controller.js'
import { ConversationController } from '../application/conversation-controller.js'
import { ClaudeConversationProvider } from '../conversations/claude-provider.js'
import { CodexConversationProvider, listCodexThreads } from '../conversations/codex-provider.js'
import type { ConversationExport, ConversationIndexView, DshSessionQueryLike, ExportConversationRequest, RefreshConversationsRequest } from '../conversations/contracts.js'
import type { ConfirmProjectLinkRequest, ProjectDiscoverySnapshot, ProjectLink, UnlinkProjectRequest } from '../projects/contracts.js'
import { MaterializationRuntime } from '../materialization/runtime.js'
import { observeDshTarget } from '../planning/target-observer.js'
import type { DisableEnvironmentRequest, EnvironmentView, ExecuteImportPlanRequest, ImportRun, RollbackRunRequest, SetArtifactEnabledRequest, VerifyEnvironmentRequest } from '../materialization/contracts.js'
import type { GenerateImportPlanRequest, ImportPlan, ImportPlanValidation, ValidateImportPlanRequest } from '../planning/contracts.js'
import { agentBridgeDomainSpec, DomainBridgeRepository } from '../storage/domain.js'
import type { ScanSnapshot } from '../shared/contracts.js'
import type { SubprocessFacade } from '../sources/types.js'

export const name = 'agent-bridge'
export const inject = ['storageDomain', 'subprocess', 'skills', 'agentPresets', 'workspaceRegistry']

const remoteInitializers: Array<(this: AgentBridgeService) => void> = []

export class AgentBridgeService extends TypertRemoteService {
  static inject = inject
  private controller?: ReturnType<typeof createScanController>
  private planController?: PlanController
  private importController?: ImportController
  private projectController?: ProjectController
  private conversationController?: ConversationController
  private domain?: import('../storage/domain.js').AgentBridgeDomain

  constructor(ctx: Context) {
    super(ctx, 'agentBridge')
    for (const initialize of remoteInitializers) initialize.call(this)
  }

  async [Service.init](): Promise<void> {
    const storageDomain = this.ctx.get('storageDomain') as {
      open(spec: typeof agentBridgeDomainSpec): Promise<import('../storage/domain.js').AgentBridgeDomain>
    } | undefined
    const subprocess = this.ctx.get('subprocess') as SubprocessFacade | undefined
    if (!storageDomain || !subprocess) throw new Error('Agent Bridge requires storageDomain and subprocess')

    this.domain = await storageDomain.open(agentBridgeDomainSpec)
    this.ctx.effect(() => () => this.domain?.close(), 'agent-bridge-storage')
    const repository = new DomainBridgeRepository(this.domain)
    await repository.initializeOperationState()
    const workspaceRegistry = this.ctx.get('workspaceRegistry') as any
    const resolveWorkspacePath = (workspaceId: string): string | undefined => workspaceRegistry?.get(workspaceId)?.path
    this.controller = createScanController(subprocess, repository, resolveWorkspacePath)
    const skills = this.ctx.get('skills') as any
    const agentPresets = this.ctx.get('agentPresets') as any
    this.planController = new PlanController(repository, skills, agentPresets, '')
    const runtime = new MaterializationRuntime(this.ctx)
    this.ctx.effect(() => () => runtime.dispose(), 'agent-bridge-materializations')
    this.importController = new ImportController(repository, runtime, {
      observe: (signal) => observeDshTarget(skills, agentPresets, projectCwd(repository.latestSnapshot()), signal, repository.listMaterializations()),
    })
    await this.importController.restore()
    this.projectController = new ProjectController(repository, workspaceRegistry, subprocess)
    this.conversationController = new ConversationController(
      repository,
      () => this.sessionQuery(),
      [
        new ClaudeConversationProvider(),
        new CodexConversationProvider(async (signal) => {
          let executable: string
          try {
            executable = await subprocess.resolveExecutable('codex', undefined, signal)
          } catch (error) {
            if (signal.aborted) throw error
            throw new Error('codex-app-server-unavailable')
          }
          return listCodexThreads(signal, executable)
        }),
      ],
    )
  }

  overview(): Overview {
    return this.requireController().overview()
  }

  scan(request: ScanRequest, signal: AbortSignal): Promise<ScanSnapshot> {
    validateScanRequest(request)
    return this.requireController().scan(request, signal)
  }

  generatePlan(request: GenerateImportPlanRequest, signal: AbortSignal): Promise<ImportPlan> {
    return this.requirePlanController().generate(request, signal)
  }

  validatePlan(request: ValidateImportPlanRequest, signal: AbortSignal): Promise<ImportPlanValidation> {
    return this.requirePlanController().validate(request, signal)
  }

  executePlan(request: ExecuteImportPlanRequest, signal: AbortSignal): Promise<ImportRun> { return this.requireImportController().execute(request, signal) }
  disableEnvironment(request: DisableEnvironmentRequest): Promise<EnvironmentView[]> { return this.requireImportController().disableEnvironment(request) }
  setArtifactEnabled(request: SetArtifactEnabledRequest): Promise<EnvironmentView[]> { return this.requireImportController().setArtifactEnabled(request) }
  verifyEnvironment(request: VerifyEnvironmentRequest): Promise<EnvironmentView> { return this.requireImportController().verifyEnvironment(request) }
  rollbackRun(request: RollbackRunRequest): Promise<ImportRun> { return this.requireImportController().rollback(request) }
  environments(): EnvironmentView[] { return this.requireImportController().environments() }
  runs(): ImportRun[] { return this.requireImportController().runs() }
  discoverProjects(request: DiscoverProjectsRequest, signal: AbortSignal): Promise<ProjectDiscoverySnapshot> { return this.requireProjectController().discover(request, signal) }
  projectLinks(): ProjectLink[] { return this.requireProjectController().links() }
  confirmProjectLink(request: ConfirmProjectLinkRequest): Promise<ProjectLink> { return this.requireProjectController().confirm(request) }
  unlinkProject(request: UnlinkProjectRequest): Promise<boolean> { return this.requireProjectController().unlink(request) }
  conversations(): ConversationIndexView { return this.requireConversationController().overview() }
  refreshConversations(request: RefreshConversationsRequest, signal: AbortSignal): Promise<ConversationIndexView> {
    if (request !== undefined && Object.keys(request).length > 0) throw new Error('invalid-refresh-conversations-request')
    return this.requireConversationController().refresh(signal)
  }
  exportConversation(request: ExportConversationRequest): Promise<ConversationExport> { return this.requireConversationController().exportMarkdown(request) }

  private requireController(): ReturnType<typeof createScanController> {
    if (!this.controller) throw new Error('Agent Bridge is not ready')
    return this.controller
  }

  private requirePlanController(): PlanController {
    if (!this.planController) throw new Error('Agent Bridge planning is not ready')
    return this.planController
  }
  private requireImportController(): ImportController {
    if (!this.importController) throw new Error('Agent Bridge import is not ready')
    return this.importController
  }
  private requireProjectController(): ProjectController {
    if (!this.projectController) throw new Error('Agent Bridge projects are not ready')
    return this.projectController
  }
  private requireConversationController(): ConversationController {
    if (!this.conversationController) throw new Error('Agent Bridge conversations are not ready')
    return this.conversationController
  }
  private sessionQuery(): DshSessionQueryLike | undefined {
    try {
      return this.ctx.get('sessionQuery') as DshSessionQueryLike | undefined
    } catch {
      return undefined
    }
  }
}

markRemote('overview', AgentBridgeService.prototype.overview)
markRemote('scan', AgentBridgeService.prototype.scan)
markRemote('generatePlan', AgentBridgeService.prototype.generatePlan)
markRemote('validatePlan', AgentBridgeService.prototype.validatePlan)
markRemote('executePlan', AgentBridgeService.prototype.executePlan)
markRemote('disableEnvironment', AgentBridgeService.prototype.disableEnvironment)
markRemote('setArtifactEnabled', AgentBridgeService.prototype.setArtifactEnabled)
markRemote('verifyEnvironment', AgentBridgeService.prototype.verifyEnvironment)
markRemote('rollbackRun', AgentBridgeService.prototype.rollbackRun)
markRemote('environments', AgentBridgeService.prototype.environments)
markRemote('runs', AgentBridgeService.prototype.runs)
markRemote('discoverProjects', AgentBridgeService.prototype.discoverProjects)
markRemote('projectLinks', AgentBridgeService.prototype.projectLinks)
markRemote('confirmProjectLink', AgentBridgeService.prototype.confirmProjectLink)
markRemote('unlinkProject', AgentBridgeService.prototype.unlinkProject)
markRemote('conversations', AgentBridgeService.prototype.conversations)
markRemote('refreshConversations', AgentBridgeService.prototype.refreshConversations)
markRemote('exportConversation', AgentBridgeService.prototype.exportConversation)

function markRemote(method: 'overview' | 'scan' | 'generatePlan' | 'validatePlan' | 'executePlan' | 'disableEnvironment' | 'setArtifactEnabled' | 'verifyEnvironment' | 'rollbackRun' | 'environments' | 'runs' | 'discoverProjects' | 'projectLinks' | 'confirmProjectLink' | 'unlinkProject' | 'conversations' | 'refreshConversations' | 'exportConversation', implementation: (...args: any[]) => unknown): void {
  Remote(implementation, {
    kind: 'method',
    name: method,
    static: false,
    private: false,
    metadata: undefined,
    access: {
      has: (value: AgentBridgeService) => method in value,
      get: (value: AgentBridgeService) => value[method] as (...args: any[]) => unknown,
    },
    addInitializer(initializer: (this: AgentBridgeService) => void) {
      remoteInitializers.push(initializer)
      initializer.call(Object.create(AgentBridgeService.prototype) as AgentBridgeService)
    },
  })
}

function projectCwd(snapshot: ScanSnapshot | undefined): string {
  return snapshot?.artifacts.find(({ artifact }) => artifact.identity.scope === 'project')?.artifact.identity.projectKey ?? ''
}

export async function apply(ctx: Context): Promise<void> {
  await ctx.plugin(AgentBridgeService)
}
