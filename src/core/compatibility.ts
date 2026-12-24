import type { CompatibilityAssessment, PortableArtifact } from '../shared/contracts.js'
import { resolveAgentToolPolicy } from './agent-policy.js'

export function assessForDsh(artifact: PortableArtifact): CompatibilityAssessment {
  if (artifact.sensitivity === 'sensitive') {
    return {
      level: 'blocked',
      risk: 'forbidden',
      summary: '内容命中敏感数据策略，禁止迁移。',
      losses: [],
      blockers: ['sensitive-content'],
    }
  }

  if (artifact.identity.kind === 'command') {
    if (!artifact.command) return {
      level: 'blocked', risk: 'high', summary: 'Command 格式不受支持。', losses: [], blockers: ['unsupported-command-format'],
    }
    return {
      level: 'adapted', targetKind: 'command-wrapper', risk: 'medium',
      summary: '静态 prompt Command 可转换为 DSH scoped prompt wrapper。',
      losses: ['命令结果由 DSH Agent 处理；来源端专属执行语义不会迁移。'], blockers: [], verifyMethod: 'inspect-effective-command-catalog',
    }
  }

  if (artifact.identity.kind === 'instruction') {
    return {
      level: 'native',
      targetKind: 'system-prompt',
      risk: 'medium',
      summary: '可转换为独立环境中的 DSH 指令贡献。',
      losses: [],
      blockers: [],
      verifyMethod: 'inspect-effective-prompt-assembly',
    }
  }

  if (artifact.identity.kind === 'agent') {
    const agent = artifact.agent
    if (!agent) {
      return {
        level: 'blocked', risk: 'high', summary: 'Agent 定义格式不受支持。', losses: [], blockers: ['unsupported-agent-format'],
      }
    }
    if (agent.unsupportedFields.length > 0) {
      return {
        level: 'blocked',
        risk: 'high',
        summary: 'Agent 含不受支持或安全相关字段，需在 DSH 中重新配置。',
        losses: [],
        blockers: agent.unsupportedFields.map((field) => `unsupported-agent-field:${field}`),
      }
    }
    const policy = resolveAgentToolPolicy(agent)
    const elevated = policy.allowed.some((tool) => tool === 'bash' || tool === 'write' || tool === 'edit' || tool === 'web_search')
    const losses = [
      '模型偏好仅记录，不会自动应用为 DSH 默认模型。',
      ...(agent.tools === undefined ? ['来源未声明工具白名单时，仅迁移只读工具（read、read_image、glob、grep）。'] : []),
      ...policy.warnings,
    ]
    return {
      level: 'adapted',
      targetKind: 'agent-preset',
      risk: elevated ? 'high' : 'medium',
      summary: 'Agent 定义可转换为独立 DSH preset：来源提示词与受限官方工具集。',
      losses,
      blockers: [],
      verifyMethod: 'inspect-effective-agent-preset',
    }
  }

  if (artifact.identity.kind === 'mcp-server' || artifact.identity.kind === 'plugin-intent') {
    const isMcp = artifact.identity.kind === 'mcp-server'
    const valid = isMcp ? artifact.mcpServer !== undefined : artifact.pluginIntent !== undefined
    if (!valid) {
      return {
        level: 'blocked',
        risk: 'high',
        summary: '仅归档意图缺少安全投影，无法保留。',
        losses: [],
        blockers: [isMcp ? 'unsupported-mcp-intent-format' : 'unsupported-plugin-intent-format'],
      }
    }
    return {
      level: 'archive-only',
      risk: 'medium',
      summary: isMcp
        ? '仅归档 MCP Server 意图；不会连接服务器、迁移凭证或写入 DSH。'
        : '仅归档插件安装意图；不会安装、启用或执行来源插件。',
      losses: isMcp
        ? ['签发凭证、环境变量、headers、命令参数和完整 URL 不会迁移；目标端必须重新配置并授权。']
        : ['插件文件、脚本、Hook、MCP 子配置和凭证不会迁移；目标端必须重新获取并确认。'],
      blockers: [],
    }
  }

  const scripts = artifact.resources.filter((resource) => resource.kind === 'script')
  const executableResources = artifact.resources.filter((resource) => resource.executable)
  if (scripts.length > 0 || executableResources.length > 0) {
    return {
      level: 'blocked',
      risk: 'high',
      summary: 'Skill 含脚本或可执行资源，当前阶段不导入。',
      losses: ['脚本不会因导入而执行或获得信任。'],
      blockers: scripts.length > 0
        ? ['scripted-skill-outside-phase-one']
        : ['executable-skill-resource-outside-phase-one'],
    }
  }
  const unsupportedFields = artifact.skill?.unsupportedFields ?? []
  return {
    level: unsupportedFields.length > 0 ? 'adapted' : 'native',
    targetKind: 'skill-provider',
    risk: 'medium',
    summary: unsupportedFields.length > 0
      ? 'Skill 正文与静态资源可迁入独立环境；不受支持的字段不会迁移。'
      : artifact.resources.length > 0
        ? 'Skill 正文与静态资源可迁入受管目录；资源按需读取，不自动执行。'
        : '可由 DSH Skills provider 原生承载。',
    losses: unsupportedFields.map((field) => `未导入 Skill 字段 ${field}；不会继承其执行语义或权限。`),
    blockers: [],
    verifyMethod: 'inspect-effective-skill-catalog',
  }
}
