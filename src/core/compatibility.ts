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

  const scripts = artifact.resources.filter((resource) => resource.kind === 'script')
  return {
    level: scripts.length > 0 ? 'adapted' : 'native',
    targetKind: 'skill-provider',
    risk: scripts.length > 0 ? 'high' : 'medium',
    summary: scripts.length > 0
      ? 'Skill 正文可迁移；脚本仅作为不可执行静态资源评估。'
      : '可由 DSH Skills provider 原生承载。',
    losses: scripts.length > 0 ? ['脚本不会因导入而执行或获得信任。'] : [],
    blockers: [],
    verifyMethod: 'inspect-effective-skill-catalog',
  }
}
