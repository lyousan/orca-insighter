# Orca Insighter（Orchestration & Usage Insight）PRD

> **版本**：v0.2（Aligned · 已确认基线）  
> **创建日期**：2026-12-23  
> **所属仓库**：`orca-insighter`（`git@github.com:lyousan/orca-insighter.git`，独立 Orca 插件仓库；Manifest `id: "insighter"`）  
> **目标运行环境**：Orca `>=1.4.291`（本机实测 CLI `1.4.320`；讨论基线 `1.4.315`）· macOS · MVP 聚焦 **Codex / Antigravity（`agy`）/ Pi** 三端工作流  
> **执行档位**：`execution: "trusted-worker"`（Node worker，安装与启用需用户 `--approve`）  
> **基线来源**：立项讨论纪要 [orca-usage-orchestration-insight-plan.md](file:///Users/jsonny/Library/Application%20Support/orca/agy-sessions/2d74761360698f8f90e54032f5984375/brain/4e1d555c-4aba-443b-812e-853386f4d5ba/orca-usage-orchestration-insight-plan.md)

---

## 1. 背景与核心痛点

1. **多端成本不透明**  
   单次研发任务通常跨越多个 Agent、Session、Model、Worktree 和多轮对话，现有工具缺少统一的 **Tokens / 费用 / 时间 / 空间** 账本，也缺乏可下钻的**逐请求明细列表**，难以定位高消耗与上下文膨胀点。
2. **多 Agent 编排黑盒**  
   在 `/bodapi-implement` 等多 Agent、多会话、多轮返修的编排工作流中，Orca 原生面板只提供线性排列，无法直观展示 **谁派生了谁、哪些任务并行、哪些是返修/重试、时间消耗在执行还是等待**。
3. **可演进的业务复盘需求**  
   项目希望先构建通用、低耦合的观测核心，再通过可选 Preset（如 `bodapi`）对接项目级的 Role / Wave / Ticket / PR 与复盘指标，避免将插件逻辑耦合进业务仓库。

---

## 2. 产品目标、范围与明确非目标

### 2.1 产品目标
建立一个**独立、本地优先、低侵扰**的 Orca 插件：
- 打通本机 5 端 Agent 日志与 Orca 编排状态，形成统一成本账本。
- 以「**右侧边栏窄屏面板 + 状态栏摘要**」形态，提供编排派生树、时间轴甘特视图和逐请求明细下钻。
- 通过「**无感 Hook + 原生 CLI 参数标准化 + 轻量元数据兜底**」三层硬关联机制，使新任务接近 100% 精确关联（`exact`），并对历史数据诚实标注弱匹配（`inferred`）或未关联（`unlinked`）。

### 2.2 MVP 范围（Phase 0 – Phase 3）
- **形态入口**：右侧边栏 HTML 面板（`ui: "html"`，`whenHidden: "keep"`，适配 `320–460px` 窄屏）+ `StatusBarItem` 常驻成本摘要入口。
- **五维度统计**：按 `agent` / `session` / `model` / `worktree` / `run` 维度聚合 Tokens（含 Cache 命中率）、费用估算、3 口径时间与 3 项空间指标。
- **两层树形派生视图（`Tree`）**：Orca 编排树（`Run → Task → Dispatch`）+ Agent 内部子会话树（`Subagent`）。
- **时间轴甘特视图（`Timeline`）**：按 Active / Wait/Blocked 着色，支持依赖与返修虚线连接与多档缩放。
- **逐请求明细（`Requests`）**：双行卡片、游标分页（默认 `50` 条/页），支持按时间 / 高消耗 Top / Context 突增排序，并与 `Tree` / 底部详情抽屉双向联动。
- **三层硬关联引擎**：只读观察 Hook + 原生 `orca orchestration` 参数约定 + 可选 `--spec` 首行元数据头 + 历史回溯兜底。
- **MVP Agent 数据源（严格聚焦 3 端）**：
  - **Codex**（`~/.codex/sessions/**/*.jsonl`）
  - **Antigravity（Orca `agy`）**（`~/Library/Application Support/orca/agy-sessions/**/transcript.jsonl` 与 `~/.gemini/antigravity/brain/**/transcript.jsonl`）
  - **Pi**（`~/.pi/agent/sessions/**/*.jsonl`）
  - *架构预留*：保持独立 `AgentProvider` Parser 接口，Claude Code 与 OpenCode 移出 MVP，作为 Post-MVP / Future Providers 按需扩展。

### 2.3 Post-MVP 范围（Phase 4 及后续 · 可选）
- **`bodapi` Preset 适配层**：解析 `Role` / `Wave` / `Ticket` / `PR` 与 `<!-- bodapi-implement -->` 标识，输出 Wave 复盘卡片（返修轮次、独审/增审次数、等待占比、Role × Agent × Model 成本对比）。
- **扩展更多 Agent Provider（Future Providers）**：Claude Code（`~/.claude/projects/**/*.jsonl`）、OpenCode（`~/.local/share/opencode/opencode.db`）。

### 2.4 明确非目标（本阶段不做）
- **不做主编辑区 `customEditor` 宽屏 Tab**：架构上通过统一 DTO 与可复用视图预留，待日常使用确认窄屏受限后再加壳。
- **不修改终端输入、不拦截或阻塞 Agent 执行**：所有 Hook 默认纯只读观察，且强制配置 `onError: "pass"`。
- **不入侵 `bodapi` 业务仓库**：插件独立维护，使用侧仅通过轻量规范配合（可选）。
- **不复刻宏观热力图**：不重复实现 `Etherll/orca-usage-insights` 的 26 周像素天际线、prompt 解释建议等宏观可视化，聚焦**编排观测 + 逐请求明细 + 多端统一（MVP：Codex / Agy / Pi）**。
- **iframe 零外网请求**：前端依赖、图表绘制代码、模型单价表必须全部打包内置。
- **默认不存储对话原文**：仅保存脱敏后的短摘要（工具名 / 步类型 / 状态）与结构化指标。

---

## 3. 平台边界与非功能需求（约束与红线）

### 3.1 Orca 平台边界与权限声明
| 约束项 | 规格与实测事实 | 对产品设计的影响 |
| --- | --- | --- |
| **执行档位** | 需 `execution: "trusted-worker"`（Node worker），安装/启用需用户 `--approve` | 无法使用纯 `sandboxed-ui`；需向用户透明说明权限边界 |
| **Capability 清单** | `workspace:read`、`agent:read`、`storage:own`、`settings:own` | 遵循最小权限；不申请未使用的危险能力 |
| **Manifest 约束** | `manifestVersion: 2`；`engines.orca: ">=1.4.291"`；`id` **禁止以 `orca-` 开头**；**不写已废弃的 `publisher`** | Manifest `id` 已定为 **`insighter`**（去除 `orca-` 前缀并与仓库名 `orca-insighter` 一一对应） |
| **Host API 局限** | `agent.listSessions` 仅返回汇总计数且排除 Antigravity 会话与 subagent transcript；`HostMethods` 无 `orchestration.*` 查询接口 | Worker 需直读本地日志，并调用 `orca orchestration ... --json` CLI |
| **UI 模式选择** | `ui: "html"` + `whenHidden: "keep"`（`>=1.4.291`）；`components` 模式无树图/甘特图且上限 `5,000` 节点 | 采用 HTML/SVG/Canvas 自行渲染窄屏可视化，隐藏面板时保持状态不重载 |

### 3.2 性能、体积与可靠性红线
- **IPC 与通信限额**：
  - `plugin.request` 响应 `<= 1 MiB` / `10,000` 对象 / `100` 层嵌套（默认超时 `30s`，上限 `120s`）。**严禁全量返回历史记录**，必须 worker 侧增量聚合 + 游标分页。
  - `panels.post` 单条消息 `<= 256 KiB`（限频 `200 / 10s`）。
- **包体积限额**：`<= 2,000` 文件 / `50 MiB`；**不提交 `node_modules/`**（如有运行时 npm 依赖需打包进 `dist/`）。
- **内存控制**：参考社区经验（首次全量扫盘峰值可达 ~1 GB），本项目必须从第一天采用**流式按行读取 JSONL + `mtime` / `byte offset` 增量索引缓存 + 默认历史回溯窗口（`historyDays`）**，目标冷启动稳态内存 `< 250 MB`。
- **延迟目标**：
  - 只读 Hook 返回耗时 `< 2s`（轻量内存登记 / 异步落盘，避免拖慢 Agent 启动与发消息）。
  - 单页 `orca orchestration` CLI 查询目标 `< 1s`。
- **容错与隔离**：每个 Agent 对应独立 Parser；任一日志格式漂移或字段缺失仅影响该端并降级显示 `—`，严禁引发全局崩溃。
- **隐私与脱敏**：`test/fixtures/` 仅允许存放脱敏样本（保留 schema、数字与占位文本），严禁提交真实对话正文或敏感凭证。

---

## 4. 数据源与核心领域模型

### 4.1 MVP 三端本地 Agent 数据源矩阵
| Agent | 本地路径 | 关键字段（已验证 Schema） | 派生线索 | 完备度 / 注意点 |
| --- | --- | --- | --- | --- |
| **Codex** | `~/.codex/sessions/**/*.jsonl` | `session_meta`（`id`, `cwd`, `forked_from_id`, `source`, `originator`, `cli_version`, `model_provider`, `context_window`, `git`）；`turn_context`（`model`, `cwd`, `turn_id`, `root_turn_id`, `effort`）；`event_msg(token_count)`（`total_token_usage`, `last_token_usage` 含 `cached_input_tokens`, `last_usage_includes_reasoning`, `model_context_window`） | `forked_from_id`, `subagent` 线索 | **高**；单文件可达 ~50 MB 必须流式读取；严禁累加 `total_token_usage`，并需去重连续重复的 `token_count` |
| **Pi** | `~/.pi/agent/sessions/**/*.jsonl` | `session` 头（`id`, `version`, `cwd`, `parentSession`）；`message:assistant`（`id`, `parentId`, `timestamp`, `provider`, `model`/`responseModel`, `thinkingLevel`, `durationMs`, `usage`：`input`, `output`, `cacheRead`, `cacheWrite`, `reasoning`, `totalTokens`, **`cost` 对象**） | `id`, `parentId`, `parentSession` | **极高**（唯一原生自带 `cost` 对象）；文件数多（5k+），必须先按 `mtime` 剪枝再打开 |
| **Antigravity / Orca `agy`** | `~/Library/Application Support/orca/agy-sessions/<id>/brain/<conv>/.system_generated/logs/transcript.jsonl` 及 `~/.gemini/antigravity/brain/<conv>/.system_generated/logs/transcript.jsonl`（另含 `conversation_summaries.db`） | `step_index`, `source`, `type`, `status`, `created_at`, `model`, `input_tokens`, `cache_read_tokens`, `output_tokens`, `thinking`, `tool_calls`, `truncated_fields`, `exit_code`, `error` | `tool_calls` 中的 `invoke_subagent` | **中高**；严格仅匹配 `transcript.jsonl`（忽略 `transcript_full.jsonl`）；无单步耗时（按相邻步估算）；非公开契约需容错降级 |

> **Future Providers（Post-MVP，架构预留可插拔 Parser 接口）**：  
> - **Claude Code**：`~/.claude/projects/**/*.jsonl`（`message.usage`、`parentUuid`、`isSidechain`）。  
> - **OpenCode**：`~/.local/share/opencode/opencode.db`（SQLite 表 `session_v2`, `session_message`, `session_part` 等）。

### 4.2 编排层 CLI 数据源（Orca `1.4.320` 已实测）
- `run-list` / `run-show --id <run_id>`：获取 Run 元数据、目标与生命周期（注意参数是 `--id` 而非 `--run`）。
- `task-list --run <id> --json --full`：获取 `id`, `run_id`, `parent_id`, `created_by_terminal_handle`, `created_by_pane_key`, `task_title`, `display_name`, `spec`, `status`, `deps`, `result`, `created_at`, `completed_at`。
- `worker-list --json --full`（每页 100 条，分页字段位于 **`result.page`** `{ limit, total, hasMore, nextCursor }`）：返回 `dispatchId`, `taskId`, `runId`, `workerState`, `dispatchStatus`, `agentTerminalHandle`, `terminalState`, `coordinatedFrom`, `resource`, 以及 **`projection`**（含 `provider: { id, model }`, `workspace`, `role`, `parent`, `stage`, `outcome`, `liveness`, `resource`）。
- `worker-show --dispatch <id> --json`：补全 `state`, `stage`, `liveness`, `activity`, `terminal`, `terminalState`, `workspace`, `waitingOnHuman` 等详情。
- `dispatch-show --task <task_id> --json`：关键关联字段来源，返回 **`assignee_orca_session_id`**、**`creator_orca_session_id`**、`assignee_pane_key`、`process_incarnation`、`retry_of_dispatch_id`、`follow_up_of_dispatch_id`、`depth`、`dispatched_at`、`completed_at`。
- `gate-list [--run <run_id>] [--task <task_id>] [--status <status>] --json [--full]`：获取决策门（decision gate）阻塞记录，辅助 `Wait / Blocked` 归因。
- *权限边界实测说明*：`orca orchestration brief --dispatch <id>` 从外部观察者调用返回 `forbidden`（仅限所属 caller/Run 读取），因此**不作为全局采集通道**；`--spec` 首行元数据改为从 `task-list --run <id> --full` 的 `spec` 字段与本地 transcript 首条消息读取。

> **现状实测缺口（`run_0c36e5c6939d` / `307` 条 Dispatch）**：历史 `39` 条任务中 `parent_id` 和 `deps` 非空数量均为 `0`，但 `dispatch-show` 已暴露 `assignee_orca_session_id` 与 `creator_orca_session_id`，为历史/新任务的精准关联提供了强有力线索；同时新任务仍应补齐第 5 章三层硬关联机制以形成完整 DAG。

### 4.3 核心领域模型（Core Schema）

```ts
export type AgentProvider = 'codex' | 'pi' | 'agy'; // Post-MVP reserved: 'claude' | 'opencode'
export type LinkConfidence = 'exact' | 'inferred' | 'unlinked';
export type CostKind = 'reported' | 'estimated' | 'unknown';
export type DurationKind = 'reported' | 'step_delta' | 'wall_clock';

export interface RunNode {
  runId: string;
  objective: string;
  startedAt: number | null;
  endedAt: number | null;
  presetMeta?: PresetMeta; // e.g. { wave, issue, pr }
}

export interface TaskNode {
  taskId: string;
  runId: string;
  parentId: string | null;       // 来自原生 --parent
  deps: string[];                // 来自原生 --deps
  title: string;
  status: string;
  createdAt: number;
  completedAt: number | null;
  presetMeta?: PresetMeta;       // e.g. { role, ticket, round }
}

export interface DispatchNode {
  dispatchId: string;
  taskId: string;
  runId: string;
  followUpOf: string | null;     // 来自 worker-show followUpOf / --retry-of
  coordinatedFrom: string | null;
  terminalHandle: string | null; // 终端 handle 或 structworker_*
  workspacePath: string | null;
  state: string;
  stage: string | null;
  liveness: string | null;
  waitingOnHuman: string | null;
  startedAt: number | null;
  endedAt: number | null;
  sessionId: string | null;
  linkSource: 'hook_prompt' | 'env_or_meta' | 'heuristic' | 'none';
  linkConfidence: LinkConfidence;
}

export interface AgentSession {
  provider: AgentProvider;
  sessionId: string;
  parentSessionId: string | null;
  orcaSessionId?: string | null;
  cwd: string | null;
  branch: string | null;
  models: string[];
  contextWindow: number | null;
  peakContextUsed: number | null;
  transcriptBytes: number;
  artifactsBytes: number;
  startedAt: number | null;
  endedAt: number | null;
}

export interface RequestRecord {
  requestId: string;
  provider: AgentProvider;
  sessionId: string;
  timestamp: number;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number | null;
  costKind: CostKind;
  durationMs: number | null;
  durationKind: DurationKind;
  contextUsed: number | null;
  summary: string;               // 脱敏短摘要（工具名/步类型，默认不存正文）
}

export interface RelationEdge {
  from: string;
  to: string;
  type:
    | 'contains'
    | 'parent_task'
    | 'dep'
    | 'follow_up'
    | 'coordinated_from'
    | 'session_link'
    | 'subagent';
  confidence: LinkConfidence;
}

export interface PresetMeta {
  presetId: string;
  role?: 'coordinator' | 'implementer' | 'reviewer' | 'fixer' | string;
  wave?: number | string;
  issue?: number | string;
  ticket?: number | string;
  round?: number;
  pr?: number;
}
```

---

## 5. 三层硬关联机制与使用侧轻量规范

```text
Run (--run / run-create)
 └─ Task (原生 --parent + --deps DAG)
     └─ Dispatch (原生 followUpOf / --retry-of / --from)
         ├─ [第 1 层·无感首选] agent.prompt.before(dispatchId, terminalId)
         │                     + agent.status.changed(terminalId, sessionId)
         │                     + 可选 agent.launch.before trace env
         │                     + 结构化 Agy 环境变量锚点
         ├─ [第 3 层·兜底硬键] --spec 首行 <!-- meta: {...} -->
         │                     （task-list spec / transcript 首条消息）
         └─ [历史回溯·弱匹配]   workspace + 时间窗重叠（标 linkConfidence: 'inferred'）
             └─ Agent 内部子代理树 (Codex forked_from_id | Pi parentId/parentSession | Agy invoke_subagent)
```

1. **第 1 层 · 无感硬关联（零操作成本）**
   - `agent.prompt.before`（只读，`onError: "pass"`）：在 `inputKind: "orchestration"` 时，从派工 preamble 提取 `runId` / `taskId` / `dispatchId`，与 `terminalId` 和时间戳写入绑定表。
   - `agent.status.changed` 事件：按 `terminalId` 将 `dispatchId` 与事件自带的 `sessionId` 硬绑定，同时记录精确的状态切换时间戳用于 `Active` / `Wait/Blocked` 切分。
   - `agent.launch.before`（可选补强，`onError: "pass"`）：仅追加注入 `ORCA_INSIGHT_TRACE_ID`，不修改其余 `env`。
   - 结构化 Antigravity 会话锚点（本机实测存在）：读取 `ORCA_AGENT_SESSION_ID`、`ANTIGRAVITY_APP_DATA_DIR`、`ORCA_STRUCTURED_SESSION=1`、`ORCA_PROVIDER_TREE`。
2. **第 2 层 · 原生 CLI 参数标准化（零 hack）**
   - `run-create --objective "..."` 与 `--run <run_id>`：隔离波次/目标命名空间。
   - `--parent <task_id>`：原生写入 `parent_id`。
   - `--deps '["task_a","task_b"]'`：原生写入前置依赖，Timeline 自动绘依赖线。
   - `--retry-of <dispatch_id>`（配 `--task <task_id>`）：失败重派原生入链，与同作者续派 `followUpOf` 互补。
   - `--task-title` / `--display-name`：统一短格式，同步提升 Orca 原生 UI 可读性。
   - `--from <handle>`：显式标明协调者，保证 `coordinatedFrom` 精确指向父节点。
3. **第 3 层 · 极轻量元数据兜底（语义 + 无 Hook 场景）**
   - 统一标题规范：`[W<wave>][#<issue>][<Role>(-R<round>)?] <简短标题>`（例如 `[W4][#1160][Implementer] 调价保留与 Stripe 续扣`）。
   - 可选 `--spec` 首行注释：`<!-- meta: {"wave":4,"issue":1160,"ticket":1160,"role":"implementer","round":1} -->`。在 `structworker`、SSH/WSL 或历史回放缺失 Hook 时，可通过读取 `task-list --run <id> --full` 的 `spec` 字段或解析 transcript 首条 user message 反向锁死归属。
4. **历史回溯降级策略**
   - 对缺乏第 1–3 层硬键的历史老数据，按 `workspace + 时间窗重叠` 做弱关联，严格标记为 `linkConfidence: 'inferred'`；无法匹配则标记 `'unlinked'`。
   - UI 中三态清晰区分；**默认仅对 `exact` 数据做强归因结论聚合**，避免历史错配误导决策。

---

## 6. 指标口径规范

### 6.1 Tokens 与费用
- **分项统计（归一化口径）**：各端 Parser 须将输入字段归一化为「**未命中缓存输入 `inputTokens`（uncached）**、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens`、`reasoningTokens`、`total`」——例如若某端原始 `input_tokens` 已包含 `cache_read`，则归一化时需扣减以避免重复计费和算错命中率（具体各端包含关系以 Phase 0 G5 实测方程为准）。
- **Cache 命中率**：`cache_read / (uncached_input + cache_read + cache_write)`（分母为 `0` 时显示 `—`）。
- **防双算红线**：Codex `event_msg(token_count)` 必须严格取单次增量 `last_token_usage` 并对连续重复 `total_token_usage` 事件去重（或直接对 `total_token_usage` 做单调差分），**严禁直接累加 `total_token_usage`**。
- **费用来源标识**：
  - `reported`：Pi 优先使用原生自带 `usage.cost.total`（区分 `totalFromProvider: true/false`）。
  - `estimated`：其余端（及 Pi 缺 cost 时）基于内置离线模型单价快照 JSON + `settings.pricingOverridesJson` 覆盖估算。
  - `unknown`：无法匹配单价时置空并标记未知。
  - UI 必须显式区分「**API 等价估算**」与「**订阅额度参考**」。

### 6.2 时间三口径
| 口径 | 定义 | 数据来源 | 核心价值 |
| --- | --- | --- | --- |
| **Wall-clock** | `endedAt - startedAt` | Task `created_at → completed_at` / Session 首尾时间戳 | 端到端交付总周期 |
| **Active** | 实际推理与工具执行耗时（去除 idle） | `durationMs` / `thinkingDurationMs` / `agent.status.changed(working)` 区间 / 有上限的步骤时间差 | 真实计算耗时 |
| **Wait / Blocked** | 等人审批、决策门阻塞、等子 Agent、等 CI、排队 | `agent.status.changed(blocked/waiting)` 区间 / `gate-list` 阻塞窗口 / Task 创建到首步响应差 | 精准定位流程瓶颈 |

### 6.3 空间三指标
1. **Context 占用峰值与膨胀曲线**：Codex 直读 `model_context_window`，其余端用单次请求 `input + cache_read` 近似，定位长会话膨胀与自动压缩前的浪费。
2. **会话与产物磁盘占用**：Transcript JSONL 字节数 + `brain/` 产物目录字节数（随索引增量累计）。
3. **Worktree 改动面与磁盘**：改动文件数 / 增删行（`git diff --stat`）；目录总磁盘体积**仅支持用户按需手动触发**，严禁高频扫描 `node_modules`。

---

## 7. 右侧边栏 UI 信息架构与交互需求（`320–460px`）

整体采用「**顶部常驻筛选栏 + 4 个聚焦 Tab + 底部详情抽屉**」，严禁出现横向滚动宽表格。

### 7.1 顶部常驻筛选栏
- 作用域切换：`当前 Workspace` / `指定 Run` / `最近 7d / 30d`（默认遵循 `settings.historyDays`）。
- 筛选芯片：`agent`、`model`、`worktree`、`confidence`（`exact` / `inferred` / `unlinked`）。
- 手动刷新按钮 + 「未关联 / 费用为估算」提示角标。

### 7.2 四个核心 Tab
1. **`Overview`（成本总览）**
   - 3 张紧凑 KPI 卡：**Tokens & 费用**（含 Cache 命中率与来源角标）、**时间拆分**（Wall / Active / Wait）、**空间指标**（Context 峰值 / 会话体积 / 改动面）。
   - 可切换维度的水平条形排行：`By Agent` / `By Model` / `By Worktree` / `By Session`。
2. **`Tree`（树形派生视图）**
   - 可折叠缩进树（左侧细竖线表示层级）：`Run → Task → Dispatch`（含返修徽标 `↻N`）`→ Subagent`。
   - 每行仅保留 3 个视觉元素：**图标 / 标题 / 状态点**、**主指标（耗时 / Token）**、**关联置信度小点**（`exact` 实心 / `inferred` 空心 / `unlinked` 灰）。
   - 点击节点展开底部详情抽屉，支持一键跳转 `Requests` 并自动带入该节点过滤条件。
3. **`Timeline`（时间轴视图）**
   - 纵向泳道按 Tree 顺序或按 Agent / Worktree 分组；横向为相对时间轴，支持 `全 Run` / `当前 Task` / `1h` 缩放。
   - 颜色区分 **Active** vs **Wait / Blocked**；`--deps` 与 `followUpOf` 用虚线连接。
   - 窄屏仅渲染缩略条与 tooltip，精确起止时间戳与耗时拆分在底部详情抽屉展示。
4. **`Requests`（逐请求明细列表）**
   - **双行卡片式列表**（严禁宽表格）：
     - 第 1 行：`时间 · Agent / Model · 状态 / 置信度`
     - 第 2 行：`in / cache_r / cache_w / out · 费用 · 耗时 · ctx%`
   - 游标分页（默认 `50 条/页`），支持按 `时间` / `高消耗 Top` / `Context 突增` 排序筛选。
   - 展开卡片显示脱敏元数据、关联子代理，并支持一键跳回 `Tree` 对应节点。

### 7.3 底部详情抽屉、`StatusBarItem`、配置与导出
- **底部详情抽屉**：统一承载 Tree 节点、Timeline 条段与 Requests 卡片的详细字段、关联置信度来源（`hook_prompt` / `env_or_meta` / `heuristic` / `none`）及跳转入口。
- **`StatusBarItem`**：常驻右下摘要（示例：`Run #1160 · 1.2M tok · ~$4.8 · 34m`），点击展开/聚焦右侧边栏面板。
- **插件设置项（`settings`）**：
  - `historyDays`：整数，默认 `14`，范围 `1–365`（默认历史回溯窗口）。
  - `pricingOverridesJson`：多行 JSON 字符串，默认 `"{}"`（覆盖内置模型单价表）。
- **数据导出**：Phase 3 支持通过 `files.saveAs` 导出当前筛选作用域的聚合/明细快照。

---

## 8. 风险与缓解策略

| 风险 | 影响 | 缓解策略 |
| --- | --- | --- |
| 非公开日志格式漂移（如 Agy / Codex 升级） | 单端解析失败或字段缺失 | 独立 Parser + 字段存在性探测 + 缺字段降级为 `—` + 脱敏 fixture 单测 |
| 历史弱关联误导复盘结论 | 归因失真 | 严格区分 `exact` / `inferred` / `unlinked`，强结论默认仅聚合 `exact` |
| Hook 异常或耗时过长拖慢启动 | 干扰正常多 Agent 作业 | Hook 仅做轻量登记，严格 `< 2s` 返回，配置 `onError: "pass"` |
| 首次全量扫盘内存峰值过高 | worker OOM / 卡顿 | 按 `historyDays` 限窗 + 流式逐行读取 JSONL + `mtime`/`byte offset` 增量索引 |
| 误将隐私日志提交到仓库 | 数据泄露 | `test/fixtures/` 仅放脱敏样本；CI / 自检时核查不含真实正文 |
| `structworker` / SSH / WSL 缺失 Hook | 关联率下降 | 第 3 层 `--spec` 首行 `<!-- meta: ... -->` + `ANTIGRAVITY_APP_DATA_DIR` / `dispatch-show.assignee_orca_session_id` 兜底 |

---

## 9. 已确认决策记录（v0.2）

1. **Manifest `id`**：已定为 **`insighter`**（去除保留前缀 `orca-`，与仓库 `orca-insighter` 一一对应，命令更简短且兼顾用量与编排观测）。
2. **默认历史回溯窗口 `historyDays`**：默认 **`14` 天**（settings 可调 `1–365` 天）。
3. **模型单价表策略**：采用**内置离线快照 JSON + `settings.pricingOverridesJson` 覆盖**，零外网依赖。
4. **MVP Agent 范围**：严格聚焦 **Codex / Antigravity（`agy`）/ Pi** 三端；Claude Code 与 OpenCode 后置为 Future Providers（保留独立 Parser 扩展接口）。
5. **Phase 0 启动授权**：已授权直接基于本机真实日志与 `orca` CLI 执行 Phase 0（G1–G6）门禁验证。
