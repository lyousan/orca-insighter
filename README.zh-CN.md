<div align="center">

# Insighter for Orca

**面向 Orca 的多 Agent 编排树、时间轴、SpaceSniffer 空间分布图与逐请求用量分析插件**

[English](README.md) · [简体中文](README.zh-CN.md)

![Version](https://img.shields.io/badge/version-0.10.0-3b82f6?style=flat-square)
![Orca](https://img.shields.io/badge/Orca-%3E%3D1.4.330-14b8a6?style=flat-square)
![Agents](https://img.shields.io/badge/agents-Codex%20%7C%20Antigravity%20%7C%20Pi-8b5cf6?style=flat-square)
![Privacy](https://img.shields.io/badge/privacy-local--only-10b981?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)

<br />

<img src="docs/images/hero-showcase.png" alt="Insighter for Orca 概览、会话上下文 SpaceSniffer 与编排分支图预览" width="100%" />

</div>

---

**Insighter for Orca** 将本机 **Codex**、**Antigravity (`agy`)** 与 **Pi** 的会话日志汇总为 **Orca** 右侧边栏内的统一可观测面板，同时内置零依赖 **MCP 服务** 与独立 **CLI**，方便 Agent 直接查询遥测数据而无需反复解析原始日志。

## 核心功能详解

### 2D 纵向事件流图与 Parser v7 微事件遥测（`v0.8.0`）

- **2D 纵向事件流图（循环 / 线性展开双视角）**：以全新 2D 纵向事件流图替代旧版平铺 Feed，并完整保留可缩放甘特图并列切换；自动将连续工具报错折叠为自环、跨 Agent 往返返修折叠为双向循环弧，支持一键切换线性阶梯展开、4 组诊断聚焦透镜（`全部` / `关键路径` / `可疑与循环` / `阻塞与等待`）、紧凑冻结左侧时间轴（`44px` `HH:MM` / `54px` `HH:MM:SS`）、L2 微事件证据抽屉，以及分支图与事件图双向定位跳转。
- **Parser v7 微事件、Orca Inbox 与硬事实诊断规则**：Codex / Antigravity / Pi 解析器统一升级至 `PARSER_SCHEMA_VERSION = 7`，提取脱敏连续报错、压缩、缓存断崖、中止与子代理派生微事件；接入缓存化的 Orca Inbox 交接采集；在领域层构建包含关键路径、循环簇、4 条阈值规则与严格 IPC 体积预算的 `EventGraphDto`，并打通 `insight_run` / `insight_retro` MCP 与 CLI 出力。
- **事件图与分支图双指自由滚动**：事件图与分支图均支持触控板双指 2D 自由平移（`deltaX`/`deltaY`、`Shift+滚轮` 回退与 `overscroll-behavior: none` 防误触前进后退）及触屏双指同步平移与捏合缩放，同时保留捏合 / `Ctrl`/`Meta+滚轮` 矢量缩放。

### 跨 Provider 编排识别强化与遥测升级（`v0.7.0`）

- **跨 Provider 协调者与角色精准识别**：通过协调者会话中专属 `orchestration` 命令提取 `coordinatedRunIds` 并结合 `orca agent show` 元数据还原 Codex/Pi 协调者；冷启动时基于 `RawWorker.resource.endpointIncarnation` 对已派发 worker 去重避免泄漏为独立 `session:*` Run；准确汇总活跃 Run 的 `endedAt`、`exactCount` 与协调者工作区；当 worker 内部派生子代理时保留原派发角色（如 `implementer`），并将解析角色透传至 `Sessions`。
- **确定性关联、跨 Run 归因与紧凑摘要**：实现与查询顺序无关的 session-to-run 链接解析、跨 Run 请求级归因分摊、`insight_run` / CLI `run` 紧凑视图对齐，以及开放决策门与多工作树 Commit SHA 去重统计。
- **Skill / MCP 调用追踪、实时流式动态与 Codex 分叉基线修复**：追踪 Skill/MCP 调用与错误次数，新增分支图实时动态条与独立 `skills/orca-insighter/SKILL.md`，并修复 Codex fork/续跑会话首次 `token_count` 继承父会话累计值导致的虚高问题（`PARSER_SCHEMA_VERSION = 4`）。

### 原生独立页与宽屏看板（`v0.6.0+`，Orca `>=1.4.330`）

- **Orca 原生独立页（`placement: "page"`）**：在 Orca `>=1.4.330` 上注册主窗口全宽 **Insight** 独立页与导航栏图标，支持前进/后退历史，直接复用 Orca 实时主题变量与原生 IPC，无需监听本地端口。点击右侧边栏顶部「打开独立页」按钮即可直开原生独立页（`Shift+点击` 仍可在外部系统浏览器打开本地 `127.0.0.1` 看板）。
- **CLI 本地宽屏 Web 服务（仅 `127.0.0.1`）**：仍可通过 `node bin/orca-insighter.mjs web [--orca]` 独立启动；内置每实例随机 Token、`HttpOnly; SameSite=Strict` Cookie、严格 `Host`/`Origin` 校验与 SSE 实时推送。
- **居中顶栏宽屏布局**：跟随 Orca 原生中性色深/浅主题，窄屏下 Tab 栏自动迁移至右上角按钮组前；支持会话左右分栏（列表 + 上下文 SpaceSniffer）与编排页动态维度拆解 / 图表左右响应式布局。
- **剔除完全空置耗时、统一冷静「提醒」与矢量分支图缩放**：Flow / Gantt / Retro 自动剔除无人与无脚本运行的完全空置间隔（含人机休息、`swarm_wait` 与 `schedule` 休眠）；诊断徽章统一为冷静「提醒」；分支图采用原生 SVG 矢量缩放不模糊；最佳实践 Prompt 新增「仅在 Owner 显式要求时续跑中断编排」规范。

### 概览（Overview）与响应式工作区空间分布

- **跨 Agent 统一 Token 口径**：归一化为「**未命中输入 / 缓存读 / 缓存写 / 输出**」（含思考 Reasoning 提示）。缓存命中率统一计算为：
  `缓存读 / (未命中输入 + 缓存读 + 缓存写)`
- **时间拆分**：展示总耗时（Wall）、工作中（Active，优先取报告耗时或 ≤120s 步间增量）与等待中（Wait，总耗时减工作耗时近似值）。
- **空间 / 变更双子视图与 SpaceSniffer 树图**：顶部常驻「工作区体积 + 代码改动」概览，下方拆分为可切换的 **空间**（基于 `du -d 2 -k` 的 2 级目录磁盘分布图与体积趋势线）与 **变更**（`源码 / 测试 / 文档` 占比条 + 按二级目录分组的 `changeTree` 变更文件 SpaceSniffer 树图，含未跟踪文本文件行数）。通过 `ResizeObserver` 随 Orca 侧边栏宽度实时重排，支持隐藏 Tab 切回后自动校正，以及窄至 `<220px` 的侧边栏无溢出显示。
- **多维度排行**：支持按 **Agent**、**模型**、**工作区**、**会话** 切换并点击联动筛选。

<p align="center">
  <img src="docs/images/feature-overview-space.png" alt="SpaceSniffer 工作区磁盘分布图在 340px 与 520px 侧边栏宽度下的响应式对比" width="100%" />
</p>

### 会话（Sessions）与上下文构成分析

- **父子嵌套会话树**：Codex 解析 `parent_thread_id`、`source.subagent.thread_spawn.parent_thread_id` 与 `forked_from_id`；Antigravity（`agy`）同时读取 Orca `agy-sessions` 与独立 `~/.gemini/antigravity/brain` 下的 `conversation_summaries.db`（支持 WAL 实时刷新）。
- **状态与关联度标识**：清晰区分「进行中 / 等待中 / 已结束 / 异常」状态及「精确 / 推测 / 未关联」编排关联置信度。
- **Context 峰值曲线与 SpaceSniffer 构成图**：按实际模型上报 Context 锚定并做 CJK 加权字符估算，拆分提示词、工具定义（内置与 MCP）、项目规则、已加载 Skills、工具 I/O、对话正文、思考（Reasoning）、压缩次数与 Top 工具占用。

### 编排（Flow）四合一视图与内嵌运行诊断

- **4 个编排视图共享筛选栏与编排记录选择**，展示根节点 Agent 信息、稳定识别的角色与语义标签（`group` / `role` / `workItem` / `stage` / `round`），以及 Codex / Pi / Antigravity（含 `/swarm` 与 `invoke_subagent`）原生子代理树：
  - **目录树**：可折叠的 IDE 风格树（`编排 -> 任务 -> 执行记录 -> 子代理`）。
  - **分支图**：左右布局 DAG 拓扑图，支持四向自由拖动、锚定光标捏合缩放，区分「包含 / 返修重试 / 子代理 / 依赖」连线。
  - **事件流图**：2D 纵向事件流图，支持循环/线性展开双视角、诊断聚焦透镜、紧凑冻结左侧时间轴与 L2 微事件证据下钻（替代旧版平铺时间流）。
  - **甘特图**：支持缩放的泳道图，置顶展示根节点跨度，斜纹表示等待/排队区间，支持捏合 / `Ctrl`+滚轮缩放与拖动平移。
- **无编排记录兜底**：当前工作区暂无编排记录时，自动展示会话内子代理树。
- **独立动态拆解卡与默认折叠纯诊断卡**：编排页将 **动态维度拆解** 独立置于时间跨度与图表之间（仅展示有数据的维度：`耗时瓶颈`、`按 Agent`、`按模型`、`角色×模型`、`按角色`、`按分组`、`按工作项`、`按阶段`等）；**运行诊断** 保持纯净且默认折叠，头部展示健康度与严重度徽章，展开后提供证据跳转筹码；同时会话详情卡片展示返修/重试、工具报错（含最大连续失败）、上下文压缩与异常中止指标。
- **带动画的底部详情抽屉**：滑入/滑出过渡顺滑，支持一键跳转至概览筛选、切换树/时间轴或钻取关联请求明细。

<p align="center">
  <img src="docs/images/feature-flow-views.png" alt="编排分支拓扑图与复盘卡片并列可缩放甘特图泳道" width="100%" />
</p>

### 逐请求明细（Requests）、完整双语界面与运行诊断

- **游标分页请求账本**：支持按最新、高消耗、高耗时、Ctx 突增排序，并支持从编排任务或会话钻取筛选。
- **完整中英文国际化（`跟随 Orca` / `简体中文` / `English`）**：覆盖顶部 Tab 栏（`概览 · 会话 · 编排 · 请求 · 设置` / `Overview · Sessions · Flow · Requests · Settings`）、排行维度 Tab（`Agent · 模型 · 工作区 · 会话`）、提示气泡、详情抽屉与状态栏 Tooltip。
- **设置（Settings）与诊断**：支持配置历史回溯窗口（`1–365 天`）、工作区轮询间隔（`15–3600 秒`）、显示语言、API 单价自动同步/覆盖与全局归档策略；查看 SQLite 模式、已索引文件/会话/请求、扫描耗时与 Worker 内存；支持重建索引、导出脱敏 JSON 快照，并提供「安装 Skill 与 MCP」引导卡（`npx skills add lyousan/orca-insighter` 与独立 MCP 配置 JSON）。

<p align="center">
  <img src="docs/images/feature-requests-i18n.png" alt="英文请求明细账本与简体中文概览视图（含完整汉化 Tab 栏）" width="100%" />
</p>

## 架构与数据关联

<p align="center">
  <img src="docs/images/architecture.svg" alt="Insighter for Orca 本地优先架构图" width="100%" />
</p>

- **3 层关联置信度**：
  - **精确（Exact）**：通过运行 Hook（`agent.launch.before` / `agent.prompt.before`）、`agy_sha256` 哈希或会话标识绑定。
  - **推测（Inferred）**：按工作区路径与时间窗启发式匹配（优先匹配根会话而非更近的子代理）。
  - **未关联（Unlinked）**：未挂载到编排记录的独立本地会话。
- **防重复统计**：任务与编排汇总对共享日志与重叠时间区间进行去重，避免重复累加。
- **本地只读与隐私保护**：按字节偏移增量流式解析本机 JSONL，不保存原始对话正文，面板无任何外部网络请求；导出快照自动脱敏路径与敏感信息。

## 环境要求

- Orca `>= 1.4.330`

## 安装方式

### 通过 Orca CLI

```bash
orca plugin install https://github.com/lyousan/orca-insighter.git
```

由于插件使用 `execution: "trusted-worker"` 读取本机 Agent 日志并调用只读 `orca orchestration` 命令，安装或启用时 Orca 会打印授权指纹（fingerprint）。确认权限后附加 `--approve <fingerprint>` 重新执行即可。

### 通过 Orca 社区市场

在 Orca 插件市场搜索 **Insighter for Orca**（`lyousan/orca-insighter`）。

状态页：<https://onorca.dev/plugins/lyousan/orca-insighter>

## 权限与贡献点

| 项目 | 说明 |
| --- | --- |
| **执行层级** | `trusted-worker` |
| **权限声明** | `workspace:read`、`agent:read`、`storage:own`、`settings:own` |
| **只读 Hooks** | `agent.launch.before`、`agent.prompt.before`（均配置 `onError: "pass"`） |
| **监听事件** | `workspace.created`、`workspace.removed`、`workspace.changed`、`agent.status.changed` |
| **面板与独立页** | `Insight` 侧边栏（`whenHidden: "keep"`）+ `Insight` 原生独立页（`placement: "page"`） |
| **命令** | `Open Insighter for Orca` |
| **状态栏** | `Insight`（右侧实时 Token 与缓存命中率摘要） |
| **MCP 服务** | `orca-insighter`（`node bin/orca-insighter-mcp.mjs`） |

## 设置项

| 键名 | 类型 | 默认值 | 可选值 / 范围 | 说明 |
| --- | --- | --- | --- | --- |
| `historyDays` | integer | `14` | `1–365` | 默认历史日志回溯窗口（天） |
| `spacePollIntervalSec` | integer | `60` | `15–3600` | 工作区 Git diff 与磁盘体积轮询间隔（秒） |
| `language` | string | `"auto"` | `"auto"`、`"zh"`、`"en"` | 面板与状态栏显示语言（`auto` 跟随 Orca 界面语言） |
| `pricingAutoSync` | boolean | `true` | `true` / `false` | 自动同步公开 API 单价（models.dev / OpenRouter） |
| `pricingOverridesJson` | string | `"{}"` | JSON 对象 | 单模型价格覆盖或别名映射 |
| `globalStorageEnabled` | boolean | `true` | `true` / `false` | 启用全局持久化归档存储（`~/.orca-insighter/`） |
| `cleanupOnRemove` | boolean | `false` | `true` / `false` | 移除工作区或项目时自动清理归档数据 |

## MCP 服务（`orca-insighter`）

内置零依赖 stdio JSON-RPC 2.0 MCP 服务（`node bin/orca-insighter-mcp.mjs`），兼容换行分隔 JSON 与 `Content-Length` 两种帧协议，提供 11 个严格只读工具（均声明 `readOnlyHint: true`、`destructiveHint: false`、`idempotentHint: true`、`openWorldHint: false`）：

| 工具名 | 功能 | 主要参数 |
| --- | --- | --- |
| `insight_catalog` | 发现 Orca 项目与工作区目录（归档注册表 + 实时 + 日志） | `days`、`force` |
| `insight_overview` | Token/缓存 KPI、估算成本、轮次耗时、并行度、维度排行、Skill/MCP `invocations` 与 activity 摘要 | `scope`、`projectId`、`workspacePath`、`dateRange`、`tzOffsetMin`、`days`、`agents`、`model`、`worktree`、`sessionId` |
| `insight_activity` | 近期 Token 热力图与柱状图分桶数据 | `scope`、`projectId`、`workspacePath`、`range`、`tzOffsetMin`、`days`、`agents`、`model`、`worktree`、`sessionId` |
| `insight_sessions` | 会话列表（标题、状态、`linkState`、`linkCoverage`、`agentRole`、健康信号 `followUpCount`/`retryCount`/`maxChainDepth`、估算成本、轮次耗时与峰值 Context） | `scope`、`projectId`、`workspacePath`、`dateRange`、`tzOffsetMin`、`days`、`agents`、`statuses`、`confidences`、`model`、`worktree`、`sort`、`limit` |
| `insight_session_context` | SpaceSniffer 风格 Context 组成分析（含 `currentContextUsed`/`peakContextUsed`/`cumulativeInputTokens`、压缩前后峰值、`topToolsTruncated` 与 `signalCoverage`，不含正文） | `sessionId`（必填）、`provider`、`days` |
| `insight_runs` | 编排记录与独立会话子代理运行（`source="session"`） | `scope`、`projectId`、`workspacePath`、`dateRange`、`tzOffsetMin`、`days`、`limit`、`force` |
| `insight_run` | 单次编排 Run 的紧凑/完整只读详情（`coordinatorLink`/`coordinatorLinks`、`coverage`、`summary.waitBreakdown`、`eventGraphSummary`、逐派工 `linkEvidence`/`usageAttribution`/`failedPreflight`/`failureSummary`、`dispatches[]` 与 `coordinatorLink`/`coordinatorLinks[]` 实时上下文水位、开放 Gate、`liveSummary`、`recentFlowEvents`） | `runId`（必填）、`detail`、`includeDispatches`、`includeGates`、`includeTree`、`includeTimeline`、`includeEventGraph`、`confidences`、`extraRepoPaths`、`days`、`force` |
| `insight_retro` | 跨 `run` / `session` / `scope` 的通用诊断复盘（五维诊断、`linkCoverage`、`coordinatorLink`/`coordinatorLinks`、`failedPreflight` 隔离、`waitBreakdown`、跨 Run `allocation`、`run`/`session` 附带 `eventGraphSummary` 与 Event Graph 硬事实诊断、已提交/未提交 Git ROI 与 SHA 去重、JSON/Markdown） | `subjectType`、`runId`、`sessionId`、`scope`、`projectId`、`workspacePath`、`extraRepoPaths`、`dateRange`、`tzOffsetMin`、`days`、`agents`、`confidences`、`format`、`detail`、`includeAgentPrompt`、`locale`、`force` |
| `insight_requests` | 游标分页的逐请求指标、估算成本、`tokensPerSec` 与 Context 增量 | `scope`、`projectId`、`workspacePath`、`dateRange`、`tzOffsetMin`、`days`、`agents`、`model`、`worktree`、`sessionId`、`sessionIds`、`sort`、`cursor`、`limit` |
| `insight_worktree_space` | Git diff 统计、`source`/`test`/`doc` 变更分布、目录分组 `changeTree` 与可选 2 级目录磁盘占用 | `workspacePath`、`includeDisk`、`force` |
| `insight_storage` | 只读查看全局归档体积与缺失工作区诊断 | `force` |

## Agent Skill（`orca-insighter`）

通过标准 `skills` CLI 安装独立 Skill（`skills/orca-insighter/SKILL.md`）：

```bash
npx skills add lyousan/orca-insighter
# 全局安装到所有项目：
npx skills add lyousan/orca-insighter -g
```

该 Skill 约定只读查询顺序（优先紧凑视图）、口径与证据边界（`dispatch` 与 `session` 计数单位、`linkCoverage`、`coordinatorLink`、`allocation`、`signalCoverage`、`waitBreakdown`）、CLI 降级命令与 MCP 重复/版本核对方式。

## CLI 用法

```bash
node bin/orca-insighter.mjs help
node bin/orca-insighter.mjs status --json
node bin/orca-insighter.mjs catalog --json
node bin/orca-insighter.mjs overview --scope project --project <id|name> --range 7d
node bin/orca-insighter.mjs activity --range 30d --scope all
node bin/orca-insighter.mjs sessions --sort cost_desc --limit 20
node bin/orca-insighter.mjs context <sessionId> --provider codex
node bin/orca-insighter.mjs runs --range 7d
node bin/orca-insighter.mjs run <runId>                      # 加 --full 或 --detail full 输出完整 Tree/Timeline/EventGraph，--event-graph 仅附带 EventGraph，--extra-repo <path> 统计外部仓库 codeOutput
node bin/orca-insighter.mjs retro [runId|sessionId] --format markdown --detail full --lang zh
node bin/orca-insighter.mjs requests --sort cost_desc --limit 20   # 多个会话可用 --sessions id1,id2
node bin/orca-insighter.mjs space --disk
node bin/orca-insighter.mjs storage                          # 仅 CLI 支持 --clean <mode>
node bin/orca-insighter.mjs web --orca                       # 本地 127.0.0.1 独立宽屏页（支持 --no-open、--port <n>）
node bin/orca-insighter.mjs prompt                           # 输出编排最佳实践 Prompt
```

常用参数：`--json`、`--scope <workspace|project|all>`、`--project <id|name>`、`--workspace <path>`、`--extra-repo <path>`、`--extra-repos <csv>`、`--range <today|24h|yesterday|7d|30d|all>`、`--tz-offset <min>`、`--days <n>`、`--agents <csv>`、`--statuses <csv>`、`--confidences <csv>`、`--model <name>`、`--worktree <path>`、`--session <id>`、`--sessions <csv>`、`--provider <codex|agy|pi>`、`--sort <mode>`、`--limit <n>`、`--cursor <token>`、`--type <run|session|scope>`、`--run <id>`、`--format <text|json|markdown>`、`--detail <compact|full>`、`--full`、`--event-graph`、`--disk`、`--agent-prompt`、`--lang <zh|en>`、`--clean <all|older_than_7d|older_than_30d|missing_workspaces>`、`--global-dir <path|none>`、`--port <n>`、`--no-open`、`--orca`、`--target <orca|external>`、`--host <addr>`、`--force`。

## 编排最佳实践

为实现高置信度精确关联与高质量通用复盘，推荐在编排调用中遵循以下约定：

- 使用 `orca orchestration run-create --objective "[<group>][#<workItem>] ..."` 创建编排记录，并在所有任务/Worker 上传入 `--run <run_id>`。
- 显式传递 DAG 与归属参数：`--parent <task_id>`、`--deps '["task_a"]'`、`--from <handle>`、`--task-title`、`--display-name`。
- 同作者返修/续派使用 `orca orchestration send --to dispatch:<id>`（关联 `followUpOf`）；失败重派使用 `worker-start --task <id> --retry-of <id>`（关联 `retryOf`）。
- 人工决策/审批阻塞使用 `orca orchestration gate-create`，以便时间轴准确统计等待耗时。
- 可选标题与 Spec 头部（用于动态语义分组）：
  - 标题：`[<group>][#<id>][<Role>(-R<round>)?] <short title>`（例如 `Coordinator | Implementer | Reviewer | Fixer`）
  - `--spec` 首行：`<!-- meta: {"role":"implementer","stage":"verify","workItem":"#123","group":"sprint-4","round":1,"tags":["backend"]} -->`

通过 `npx skills add lyousan/orca-insighter` 安装 Skill（或在「设置 → 安装 Skill 与 MCP」复制配置），也可执行 `node bin/orca-insighter.mjs prompt` 输出精简规则粘贴至 `AGENTS.md` / `CLAUDE.md`。

## 开发与校验

```bash
npm run validate   # orca plugin validate .
npm run check      # orca plugin check .
npm run test       # orca plugin test .
npm run types      # orca plugin types .
```

## 开源协议

[MIT](LICENSE)
