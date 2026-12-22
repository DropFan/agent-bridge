import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { assertSafeRegularFile } from '../security/path-policy.js'
import type {
  ArtifactScope,
  EndpointKind,
  PortableArtifact,
  PortableMcpServerIntent,
  PortablePluginIntent,
  ScanWarning,
} from '../shared/contracts.js'
import { sha256 } from '../shared/hash.js'
import type { DiscoveryResult, SourceContext } from './types.js'

const MAX_INTENT_CONFIG_BYTES = 4 * 1024 * 1024
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._ @-]{0,127}$/u
const PLUGIN_KEY = /^[A-Za-z0-9@][A-Za-z0-9._@/-]{0,159}$/u
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,79}$/u

interface IntentContext {
  endpointId: EndpointKind
  warnings: ScanWarning[]
  signal?: AbortSignal | undefined
}

interface McpEntry {
  intent: PortableMcpServerIntent
  endpointId: EndpointKind
  nativeRef: string
  scope: ArtifactScope
  projectKey?: string | undefined
}

interface PluginEntry {
  intent: PortablePluginIntent
  endpointId: EndpointKind
  nativeRef: string
  scope: ArtifactScope
  projectKey?: string | undefined
}

interface CodexMcpEntry {
  serverName: string
  transport?: PortableMcpServerIntent['transport'] | undefined
  hasCommand: boolean
  origin?: string | undefined
  enabled?: boolean | undefined
}

export async function discoverSourceIntents(endpointId: EndpointKind, context: SourceContext): Promise<DiscoveryResult> {
  if (endpointId === 'dsh') return { artifacts: [], warnings: [] }
  const intentContext: IntentContext = {
    endpointId,
    warnings: [],
    ...(context.signal ? { signal: context.signal } : {}),
  }
  const mcp = new Map<string, McpEntry>()
  const plugins = new Map<string, PluginEntry>()

  const home = context.homeDir
  if (endpointId === 'claude-code') {
    await discoverClaudeMCP(home, context, intentContext, mcp)
    await discoverClaudePlugins(home, context, intentContext, plugins)
  } else {
    await discoverCodexConfig(path.join(home, '.codex', 'config.toml'), 'user', undefined, home, intentContext, mcp, plugins)
    if (context.projectDir) {
      await discoverCodexConfig(
        path.join(context.projectDir, '.codex', 'config.toml'),
        'project',
        context.projectDir,
        context.projectDir,
        intentContext,
        mcp,
        plugins,
      )
    }
  }

  return {
    artifacts: [
      ...mcpArtifacts([...mcp.values()]),
      ...pluginArtifacts([...plugins.values()]),
    ],
    warnings: intentContext.warnings,
  }
}

async function discoverClaudeMCP(
  home: string,
  context: SourceContext,
  intentContext: IntentContext,
  entries: Map<string, McpEntry>,
): Promise<void> {
  const userFile = path.join(home, '.claude.json')
  const userConfig = await readJsonConfig(userFile, home, intentContext)
  if (isRecord(userConfig)) {
    addClaudeMcpMap(entries, userConfig.mcpServers, 'user', undefined, userFile, intentContext)
    if (context.projectDir) {
      const projects = isRecord(userConfig.projects) ? userConfig.projects : undefined
      if (projects) {
        const project = projectEntry(projects, context.projectDir)
        if (project) addClaudeMcpMap(entries, project.mcpServers, 'project', context.projectDir, userFile, intentContext)
      }
    }
  }

  if (context.projectDir) {
    const projectFile = path.join(context.projectDir, '.mcp.json')
    const projectConfig = await readJsonConfig(projectFile, context.projectDir, intentContext)
    if (isRecord(projectConfig)) {
      addClaudeMcpMap(entries, projectConfig.mcpServers, 'project', context.projectDir, projectFile, intentContext)
    }
  }
}

function addClaudeMcpMap(
  entries: Map<string, McpEntry>,
  rawServers: unknown,
  scope: ArtifactScope,
  projectKey: string | undefined,
  nativeRef: string,
  intentContext: IntentContext,
): void {
  if (!isRecord(rawServers)) return
  for (const [serverName, rawEntry] of Object.entries(rawServers)) {
    if (!isRecord(rawEntry)) {
      warn(intentContext, nativeRef, 'unsupported-intent-entry', 'MCP server entry did not have an object shape and was skipped.')
      continue
    }
    const transport = claudeTransport(rawEntry)
    const origin = typeof rawEntry.url === 'string' ? sanitizedOrigin(rawEntry.url) : undefined
    const enabled = typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : undefined
    addMcp(entries, {
      serverName,
      transport,
      ...(origin ? { origin } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    }, scope, projectKey, nativeRef, intentContext)
  }
}

function claudeTransport(entry: Record<string, unknown>): PortableMcpServerIntent['transport'] {
  if (typeof entry.type === 'string') {
    const type = entry.type.toLowerCase()
    if (type === 'stdio' || type === 'http' || type === 'sse') return type
    if (type === 'streamable-http' || type === 'streamablehttp') return 'http'
  }
  if (typeof entry.url === 'string') return 'http'
  if (typeof entry.command === 'string') return 'stdio'
  return 'unknown'
}

async function discoverClaudePlugins(
  home: string,
  context: SourceContext,
  intentContext: IntentContext,
  entries: Map<string, PluginEntry>,
): Promise<void> {
  const installedFile = path.join(home, '.claude', 'plugins', 'installed_plugins.json')
  const installedConfig = await readJsonConfig(installedFile, home, intentContext)
  if (isRecord(installedConfig) && isRecord(installedConfig.plugins)) {
    for (const [pluginKey, value] of Object.entries(installedConfig.plugins)) {
      if (!Array.isArray(value)) continue
      const userEntries = value.filter((entry): entry is Record<string, unknown> => isRecord(entry) && (entry.scope === undefined || entry.scope === 'user'))
      if (userEntries.length === 0) continue
      const version = userEntries.map((entry) => entry.version).find((item): item is string => typeof item === 'string' && VERSION.test(item))
      addPlugin(entries, pluginKey, { installed: true, ...(version ? { version } : {}) }, 'user', undefined, installedFile, intentContext)
    }
  }

  const settingsFile = path.join(home, '.claude', 'settings.json')
  const settings = await readJsonConfig(settingsFile, home, intentContext)
  if (isRecord(settings)) {
    addEnabledPlugins(entries, settings.enabledPlugins, 'user', undefined, settingsFile, intentContext)
  }

  if (context.projectDir) {
    const projectSettingsFile = path.join(context.projectDir, '.claude', 'settings.json')
    const projectSettings = await readJsonConfig(projectSettingsFile, context.projectDir, intentContext)
    if (isRecord(projectSettings)) {
      addEnabledPlugins(entries, projectSettings.enabledPlugins, 'project', context.projectDir, projectSettingsFile, intentContext)
    }
  }
}

function addEnabledPlugins(
  entries: Map<string, PluginEntry>,
  rawPlugins: unknown,
  scope: ArtifactScope,
  projectKey: string | undefined,
  nativeRef: string,
  intentContext: IntentContext,
): void {
  if (!isRecord(rawPlugins)) return
  for (const [pluginKey, value] of Object.entries(rawPlugins)) {
    if (typeof value !== 'boolean') continue
    addPlugin(entries, pluginKey, { enabled: value }, scope, projectKey, nativeRef, intentContext)
  }
}

async function discoverCodexConfig(
  file: string,
  scope: ArtifactScope,
  projectKey: string | undefined,
  root: string,
  intentContext: IntentContext,
  mcp: Map<string, McpEntry>,
  plugins: Map<string, PluginEntry>,
): Promise<void> {
  const content = await readConfig(file, root, intentContext)
  if (content === undefined) return
  const parsed = parseCodexConfig(content)
  for (const entry of parsed.mcp) {
    addMcp(mcp, {
      serverName: entry.serverName,
      transport: entry.transport ?? (entry.origin ? 'http' : entry.hasCommand ? 'stdio' : 'unknown'),
      ...(entry.origin ? { origin: entry.origin } : {}),
      ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
    }, scope, projectKey, file, intentContext)
  }
  for (const entry of parsed.plugins) {
    addPlugin(plugins, entry.pluginKey, { enabled: entry.enabled }, scope, projectKey, file, intentContext)
  }
}

function addMcp(
  entries: Map<string, McpEntry>,
  intent: PortableMcpServerIntent,
  scope: ArtifactScope,
  projectKey: string | undefined,
  nativeRef: string,
  intentContext: IntentContext,
): void {
  const serverName = intent.serverName.trim()
  if (!SERVER_NAME.test(serverName)) {
    warn(intentContext, nativeRef, 'unsupported-intent-name', 'MCP server name was not accepted by the safe identifier policy.')
    return
  }
  const normalized: PortableMcpServerIntent = { ...intent, serverName }
  const key = `${scope}:${projectKey ?? ''}:${serverName.toLowerCase()}`
  const existing = entries.get(key)
  if (!existing) {
    entries.set(key, { intent: normalized, endpointId: intentContext.endpointId, nativeRef, scope, ...(projectKey ? { projectKey } : {}) })
    return
  }
  const origin = existing.intent.origin ?? normalized.origin
  if (existing.intent.origin && normalized.origin && existing.intent.origin !== normalized.origin) {
    warn(intentContext, nativeRef, 'intent-origin-conflict', 'Conflicting MCP URL origins were observed; only the first origin was retained.')
  }
  entries.set(key, {
    ...existing,
    intent: {
      ...existing.intent,
      transport: existing.intent.transport === 'unknown' ? normalized.transport : existing.intent.transport,
      ...(origin ? { origin } : {}),
      ...((existing.intent.enabled ?? normalized.enabled) !== undefined ? { enabled: existing.intent.enabled ?? normalized.enabled } : {}),
    },
  })
}

function addPlugin(
  entries: Map<string, PluginEntry>,
  pluginKey: string,
  metadata: Partial<Pick<PortablePluginIntent, 'version' | 'enabled' | 'installed'>>,
  scope: ArtifactScope,
  projectKey: string | undefined,
  nativeRef: string,
  intentContext: IntentContext,
): void {
  if (!PLUGIN_KEY.test(pluginKey)) {
    warn(intentContext, nativeRef, 'unsupported-intent-name', 'Plugin identifier was not accepted by the safe identifier policy.')
    return
  }
  const at = pluginKey.lastIndexOf('@')
  const name = at > 0 ? pluginKey.slice(0, at) : pluginKey
  const marketplace = at > 0 ? pluginKey.slice(at + 1) : undefined
  const key = `${scope}:${projectKey ?? ''}:${pluginKey.toLowerCase()}`
  const existing = entries.get(key)
  const next: PortablePluginIntent = {
    pluginKey,
    name,
    ...(marketplace ? { marketplace } : {}),
    ...((existing?.intent.version ?? metadata.version) ? { version: existing?.intent.version ?? metadata.version } : {}),
    ...(metadata.enabled !== undefined ? { enabled: metadata.enabled } : existing?.intent.enabled !== undefined ? { enabled: existing.intent.enabled } : {}),
    ...(existing?.intent.installed || metadata.installed ? { installed: true } : {}),
  }
  entries.set(key, { intent: next, endpointId: intentContext.endpointId, nativeRef: existing?.nativeRef ?? nativeRef, scope, ...(projectKey ? { projectKey } : {}) })
}

function mcpArtifacts(entries: McpEntry[]): PortableArtifact[] {
  return entries.map(({ intent, endpointId, nativeRef, scope, projectKey }) => {
    const hash = safeHash(intent)
    return {
      identity: { kind: 'mcp-server', scope, logicalName: intent.serverName.toLowerCase(), ...(projectKey ? { projectKey } : {}) },
      source: {
        endpointId,
        nativeRef,
        observedRevision: hash,
      },
      title: intent.serverName,
      description: `MCP 服务意图（${intent.transport}）`,
      contentHash: hash,
      sensitivity: 'public',
      resources: [],
      mcpServer: intent,
    }
  })
}

function pluginArtifacts(entries: PluginEntry[]): PortableArtifact[] {
  return entries.map(({ intent, endpointId, nativeRef, scope, projectKey }) => {
    const hash = safeHash(intent)
    return {
      identity: { kind: 'plugin-intent', scope, logicalName: intent.pluginKey.toLowerCase(), ...(projectKey ? { projectKey } : {}) },
      source: {
        endpointId,
        nativeRef,
        observedRevision: hash,
      },
      title: intent.pluginKey,
      description: `插件安装意图（${intent.enabled === true ? '已启用' : intent.enabled === false ? '已禁用' : '未声明状态'}）`,
      contentHash: hash,
      sensitivity: 'public',
      resources: [],
      pluginIntent: intent,
    }
  })
}

function safeHash(value: object): string {
  return sha256(JSON.stringify(value))
}

async function readJsonConfig(file: string, root: string, intentContext: IntentContext): Promise<unknown> {
  const content = await readConfig(file, root, intentContext)
  if (content === undefined) return undefined
  try {
    return JSON.parse(content) as unknown
  } catch {
    warn(intentContext, file, 'unsupported-intent-format', 'Intent configuration was not valid JSON and was skipped.')
    return undefined
  }
}

async function readConfig(file: string, root: string, intentContext: IntentContext): Promise<string | undefined> {
  intentContext.signal?.throwIfAborted()
  try {
    const { realPath } = await assertSafeRegularFile(root, file, MAX_INTENT_CONFIG_BYTES)
    const content = await readFile(realPath, 'utf8')
    intentContext.signal?.throwIfAborted()
    return content
  } catch (error) {
    if (isMissing(error)) return undefined
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : error instanceof Error ? error.name : 'unknown-error'
    warn(intentContext, file, 'intent-config-unreadable', `Intent configuration was skipped (${code}).`)
    return undefined
  }
}

function projectEntry(projects: Record<string, unknown>, projectDir: string): Record<string, unknown> | undefined {
  const resolved = path.resolve(projectDir)
  for (const [key, value] of Object.entries(projects)) {
    if (path.resolve(key) !== resolved || !isRecord(value)) continue
    return value
  }
  return undefined
}

function sanitizedOrigin(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

function parseCodexConfig(content: string): {
  mcp: CodexMcpEntry[]
  plugins: Array<{ pluginKey: string; enabled: boolean | undefined }>
} {
  const mcp = new Map<string, CodexMcpEntry>()
  const plugins = new Map<string, { pluginKey: string; enabled: boolean | undefined }>()
  let table: string[] | undefined

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = stripTomlComment(rawLine).trim()
    if (!line) continue
    if (line.startsWith('[[')) {
      table = undefined
      continue
    }
    if (line.startsWith('[')) {
      table = line.endsWith(']') ? splitTomlPath(line.slice(1, -1)) : undefined
      continue
    }
    const assignment = splitAssignment(line)
    if (!assignment) continue
    const keyPath = splitTomlPath(assignment.key)
    if (!keyPath) continue
    const fullPath = [...(table ?? []), ...keyPath]
    if (fullPath[0] === 'mcp_servers' && fullPath.length === 3 && fullPath[1] && fullPath[2]) {
      const serverName = fullPath[1]
      const field = fullPath[2]
      const entry = mcp.get(serverName) ?? { serverName, hasCommand: false }
      if (field === 'url') {
        const value = parseTomlScalar(assignment.value)
        const origin = value === undefined ? undefined : sanitizedOrigin(value)
        if (origin) entry.origin = origin
      } else if (field === 'command') {
        entry.hasCommand = true
      } else if (field === 'type' || field === 'transport') {
        const value = parseTomlScalar(assignment.value)?.toLowerCase()
        if (value === 'stdio' || value === 'http' || value === 'sse') entry.transport = value
        else if (value === 'streamable-http' || value === 'streamablehttp') entry.transport = 'http'
      } else if (field === 'enabled') {
        const value = parseTomlScalar(assignment.value)
        if (value === 'true') entry.enabled = true
        else if (value === 'false') entry.enabled = false
      }
      mcp.set(serverName, entry)
    } else if (fullPath[0] === 'plugins' && fullPath.length === 3 && fullPath[1] && fullPath[2] === 'enabled') {
      const pluginKey = fullPath[1]
      const value = parseTomlScalar(assignment.value)
      plugins.set(pluginKey.toLowerCase(), {
        pluginKey,
        enabled: value === 'true' ? true : value === 'false' ? false : undefined,
      })
    }
  }

  return {
    mcp: [...mcp.values()],
    plugins: [...plugins.values()],
  }
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | undefined
  let escaped = false
  for (let index = 0; index < line.length; index++) {
    const char = line[index]
    if (quote) {
      if (escaped) {
        escaped = false
      } else if (char === '\\' && quote === '"') {
        escaped = true
      } else if (char === quote) {
        quote = undefined
      }
      continue
    }
    if (char === '"' || char === "'") quote = char
    else if (char === '#') return line.slice(0, index)
  }
  return line
}

function splitAssignment(line: string): { key: string; value: string } | undefined {
  let quote: '"' | "'" | undefined
  let escaped = false
  for (let index = 0; index < line.length; index++) {
    const char = line[index]
    if (quote) {
      if (escaped) {
        escaped = false
      } else if (char === '\\' && quote === '"') {
        escaped = true
      } else if (char === quote) {
        quote = undefined
      }
      continue
    }
    if (char === '"' || char === "'") quote = char
    else if (char === '=') {
      const key = line.slice(0, index).trim()
      const value = line.slice(index + 1).trim()
      if (!key || !value) return undefined
      return { key, value }
    }
  }
  return undefined
}

function splitTomlPath(input: string): string[] | undefined {
  const parts: string[] = []
  let buffer = ''
  let quote: '"' | "'" | undefined
  let escaped = false
  for (const char of input.trim()) {
    if (quote) {
      if (escaped) {
        buffer += char
        escaped = false
      } else if (char === '\\' && quote === '"') {
        escaped = true
      } else if (char === quote) {
        quote = undefined
      } else {
        buffer += char
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
    } else if (char === '.') {
      if (!buffer.trim()) return undefined
      parts.push(buffer.trim())
      buffer = ''
    } else {
      buffer += char
    }
  }
  if (quote || escaped || !buffer.trim()) return undefined
  parts.push(buffer.trim())
  return parts
}

function parseTomlScalar(rawValue: string): string | undefined {
  const value = rawValue.trim()
  if (value.startsWith('"')) {
    let escaped = false
    for (let index = 1; index < value.length; index++) {
      const char = value[index]
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        return unescapeBasic(value.slice(1, index))
      }
    }
    return undefined
  }
  if (value.startsWith("'")) {
    const end = value.indexOf("'", 1)
    return end > 0 ? value.slice(1, end) : undefined
  }
  const token = value.split(/\s/u)[0]
  return token || undefined
}

function unescapeBasic(value: string): string {
  return value.replace(/\\(["\\nrt])/gu, (_match, char: string) => {
    if (char === 'n') return '\n'
    if (char === 'r') return '\r'
    if (char === 't') return '\t'
    if (char === '"') return '"'
    return '\\'
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function warn(intentContext: IntentContext, nativeRef: string, code: string, message: string): void {
  intentContext.warnings.push({
    code,
    endpointId: intentContext.endpointId,
    nativeRef,
    message,
  })
}
