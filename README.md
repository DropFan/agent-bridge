# Agent Bridge

Agent Bridge 是面向 DeepSeek Harness（DSH）的 Agent 环境迁移与兼容层。当前目标是安全地发现 Claude Code 与 Codex 中可移植的数据，将其转换为与来源无关的中间模型，并在用户审阅后导入 DSH，使用户无需手工复制和重写即可切换到 DSH。

未来将支持从 DSH 导出到 Claude Code、Codex及其他 Harness。Agent Bridge 不做用户目录镜像，也不承诺迁移平台专属内部状态。

## 项目状态

Phase 3C Agent Definitions 已实现：在 ProjectLink 与静态 Prompt Commands 之上，增加 Claude Code `agents/*.md` 与 Codex `agents/*.toml` 的只读发现、安全语义筛选、不可变计划，并映射为 DSH agent preset。只迁移名称、描述、系统提示词、仅作元数据记录的模型偏好和经过收窄的工具策略；来源 prompt 作为独立的系统提示 section 注册，不进行模板插值。未声明工具时默认只读（read、read_image、glob、grep）；带参数的 Bash 等工具模式、未知工具和非成对工具组均不会授予。Hooks、permissionMode、sandbox/approval/provider/features、MCP、skills 等未支持的字段会阻塞该定义，不执行来源 Hook 或脚本，也不注册外部执行 provider。

Phase 3D 增量已实现：只读发现 Claude Code、Codex 的无秘密 MCP 定义与插件安装意图，并严格投影为安全元数据（MCP 服务名、传输类型、URL origin、启用状态；插件标识、marketplace、版本和启用/安装状态）。配置中的环境变量、headers、命令参数、完整 URL、凭据与安装路径不会进入归档或界面。此类内容标记为 `archive-only`，不会生成 DSH 写入、不会自动连接或安装；目标端授权、安装与启用必须在 DSH 本地由用户确认。

Phase 3E Conversations 只读索引已实现：按需刷新 DSH、Claude Code 与 Codex 的会话元数据，展示标题、创建时间、工作目录、来源/origin、live/persisted、父子 lineage（含 fork 父级缺失、父会话不可用、循环等不完整诊断）和重复候选提示。DSH 通过公开的 `sessionQuery` 只读接口读取；Claude Code 读取项目 `.session_cache.json` 及顶层 JSONL 的有界头/尾窗口（不递归 subagent）；Codex 通过官方 `codex app-server` 初始化后的 `thread/list`（`useStateDbOnly: true`）只投影白名单元数据，不读取内部 SQLite/rollout。进入 Conversations 标签页会自动刷新一次，provider 刷新失败时保留旧索引并显示错误。列表支持按来源、标题/会话 ID/路径/Agent 关键词和状态（有标题、无标题、运行中、子代理、重复候选）筛选，并按来源分页、逐步加载。导出仅对已索引的 DSH 会话调用 detached `readSession`，再使用本地 MIT 归属的派生 Markdown formatter 渲染用户/助手/工具可见内容；不索引或保存消息正文，不写入、激活或 flush 活动会话，也不调用会追加 turn 的 resume/fork/rename/tag API。Claude Code 与 Codex 当前没有可安全批量调用的官方只读导出接口，需要导出时使用来源端的原生交互导出。

Phase 3F Skills 静态资源已实现，并同时修复了带脚本 Skill 的规划不一致：Skills 的 `references/`、`assets/` 与 `scripts/` 继续只读发现并记录路径、大小、SHA-256 与可执行位；`scripts/` 或任意可执行资源会被阻塞，不再先被评估为可导入的 adapted 项。允许导入的静态资源在导入时从来源按 skill 目录相对路径复读并核对快照元数据，写入 Agent Bridge 管理的资源目录（默认 `$DSH_PROFILE_DIR` 或 `~/.dsh` 下的 `agent-bridge/resources`，目录 0700、文件 0600）；`MaterializationRecord` 保存资源清单与目录，DSH skill 注册使用 `resourceBase: {kind:'directory'}`，只按需读取，不自动加载或执行。verify 检查资源目录、文件哈希与额外或缺失文件，失败会回滚并清理由本次运行创建的资源目录。Skills frontmatter 采用受限解析：只映射 `name`、`description`、`when_to_use`/`whenToUse`、`user-invocable` 与 `disable-model-invocation`；其余字段（包括 `allowed-tools`、`hooks` 等）仅记录为兼容性 losses，不映射为权限或行为。带资源 Skill 的 baseline/compare/validate 使用包含资源清单的 `observedRevision`，正文不变但资源变化也会触发更新。

当前版本只 materialize Agent Bridge 自己管理的 Instructions、无脚本 Skills（含受限静态 references/assets）、静态 Prompt Commands 与安全 Agent Definitions；不会修改 Claude Code、Codex 或项目文件，不传播删除，也不会自动处理 High/Forbidden 类别。模型偏好不会自动应用为 DSH 默认模型。

当前以 DSH `0.3.0-rc.4` 构建：Host 插件和 Settings 页面此前已验证 active；Command 冷启动恢复、scoped 注册、参数展开与 `agent.steer` 由自动测试覆盖；受管 Skills 通过 preset scope 的内容目录验证生效 provider，同名遮蔽或环境内重名会显式报告而不是静默 first-wins。Agent Definitions 的注册、verify、启停、冷启动重建、重名与外部 preset ID 冲突由自动测试覆盖。Phase 3F 的资源复读、受管目录写入、哈希/缺失/额外文件校验、修订比较、回滚与旧目录清理由自动测试覆盖；真实 DSH 会话中模型按 resource base 读取资源仍列为人工验收项。Conversations 的多 provider 索引刷新、Claude 缓存与头尾元数据、Codex app-server 映射/RPC、lineage/重复候选、capability 门控、仓库 schema 与派生 Markdown 导出由自动测试覆盖；本机会话正文未纳入自动测试。由于 Desktop 私有认证无法供独立自动浏览器复用，真实会话中的 slash 菜单展示与提交、重启后 agent preset 选择器展示与执行，以及真实三来源 Conversations 的刷新与 DSH 导出仍保留为人工验收项。

技术债加固（2026-12-23）：来源文件读取统一使用 O_NOFOLLOW 打开、有界读取和读取前后 realpath/fstat 稳定性复核，读取期间被替换的文件会以 `file-changed-during-read` 拒绝；scan snapshot 在写入时按最近 10 份或 30 天清理并始终保留最新快照，activity 清理超过 90 天的记录；Claude Code 与 Codex 的用户/项目目录和版本输出契约已加入自动测试（开发机探测版本为 Claude Code 2.1.357、Codex CLI 0.179.0）。自动清理不代表卸载删除策略已定，清除入口和卸载行为仍待后续确认。

## 当前主路径

```text
Claude Code ─┐
             ├─→ 可移植中间模型 ─→ DSH 原生能力
Codex ───────┘
```

计划支持的数据包括：

- 用户级和项目级 Instructions
- `AGENTS.md` / `CLAUDE.md`
- Skills 及其静态 references、assets 和 scripts
- 静态 Prompt Commands、安全 Agent Definitions，以及仅归档的无秘密 MCP 定义和插件安装意图
- 项目关联信息
- 后续阶段的历史对话只读索引和经审批的记忆候选

## 核心原则

- 所有端点变更或 DSH 运行时生效操作都先生成可审阅、不可变的迁移计划。
- 优先使用来源端公开稳定接口和 DSH 原生 Cordis 服务。
- 中间模型不绑定 Claude Code、Codex 或 DSH 的私有存储格式。
- 不读取或迁移已知凭证载体中的秘密值，不同步 API Key、OAuth、Cookie、Token 或 Keychain 数据。
- 不直接依赖或修改 SQLite、WAL、SHM、session index 或活动会话记录。
- 扫描期间不执行 Hook、Skill script 或其他被扫描代码。
- 冲突不采用“最后修改时间获胜”，而使用上次成功导入 baseline、来源当前状态和 DSH 当前状态进行三路比较。
- 导入后必须验证 DSH 的实际有效能力，而不只检查文件是否存在。
- 平台专属或无法安全转换的数据必须显示兼容性损失、归档建议或阻塞原因，不能静默丢弃。

## “低成本切换”的范围

对明确支持的可移植类别，用户无需手工复制和重写；Agent Bridge 负责发现、转换、预览、导入和验证。

以下内容不承诺无损迁移：凭证、权限与沙盒放宽、平台专属 Hook 或工具行为、内部数据库、活动会话运行状态，以及没有稳定公开接口的数据。

## 文档

- [产品与技术方案](docs/product-and-technical-design.md)

## 计划阶段

1. 只读发现 Claude Code/Codex 数据并评估 DSH 兼容性。
2. 为 Instructions、项目规则、Skills、静态 Prompt Commands 和 Agent Definitions 生成不可变 DSH 导入计划。
3. 将获批内容安全导入独立 DSH 环境，并完成验证和回滚闭环。
4. 已实现无秘密 MCP/Plugin 意图归档，以及 DSH、Claude Code、Codex 会话只读元数据索引与 DSH 派生 Markdown 导出。
5. 支持从 DSH 导出到其他 Harness、记忆候选和受控自动化。

## 开发验证

```bash
pnpm install
pnpm run verify
```

`verify` 依次执行 TypeScript 检查、Vitest 测试和 Host/Client 构建。构建产物写入 `lib/`，不会自动安装或启用插件。

## License

待确定。
