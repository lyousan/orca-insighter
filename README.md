<div align="center">

# Insighter for Orca

**Multi-agent orchestration tree, timeline, SpaceSniffer treemaps, and per-request usage insights for Orca**

[English](README.md) · [简体中文](README.zh-CN.md)

![Version](https://img.shields.io/badge/version-0.10.0-3b82f6?style=flat-square)
![Orca](https://img.shields.io/badge/Orca-%3E%3D1.4.330-14b8a6?style=flat-square)
![Agents](https://img.shields.io/badge/agents-Codex%20%7C%20Antigravity%20%7C%20Pi-8b5cf6?style=flat-square)
![Privacy](https://img.shields.io/badge/privacy-local--only-10b981?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)

<br />

<img src="docs/images/hero-showcase.png" alt="Insighter for Orca showcasing Overview, Sessions Context SpaceSniffer, and Flow Branch Graph" width="100%" />

</div>

---

Insighter for Orca turns raw local agent logs from **Codex**, **Antigravity (`agy`)**, and **Pi** into a unified, local-first observability dashboard inside **Orca** — plus a zero-dependency **MCP server** and standalone **CLI** so agents can inspect telemetry without re-parsing transcripts.

## Features at a Glance

### 2D Vertical Event Flow Graph & Parser v7 Telemetry (`v0.8.0`)

- **2D Vertical Event Flow Graph (Cycle & Unrolled Modes)** — Replaces the legacy flat Feed with an interactive 2D vertical Event Flow Graph alongside the restored zoomable Gantt swimlanes. Automatically folds consecutive tool errors into self-loops and cross-agent rework into bidirectional cycle arcs, with one-click switching to an alternating linear staircase (`Cycle` / `Unrolled`), focus lenses (`All` / `Critical Path` / `Issues & Loops` / `Wait & Blocked`), a compact frozen left time axis (`44px` `HH:MM` / `54px` `HH:MM:SS`), L2 micro-event drill-down drawer, and bi-directional Branch Graph <-> Event Graph node jump.
- **Parser v7 Micro-Events, Orca Inbox & Hard-Fact Diagnostics** — Upgrades Codex, Antigravity, and Pi parsers to `PARSER_SCHEMA_VERSION = 7` to capture sanitized tool-error streaks, compactions, cache cliffs, aborts, and subagent spawns; integrates cached Orca inbox handoff events; and computes `EventGraphDto` with critical path, loop clusters, 4 threshold-backed anomaly rules, strict IPC payload budgets, and `insight_run` / `insight_retro` MCP & CLI parity.
- **Free Two-Finger 2D Canvas Scrolling** — Enables smooth 2D trackpad two-finger scrolling (`deltaX`/`deltaY`, `Shift+wheel` fallback, `overscroll-behavior: none`) and simultaneous two-finger touch pan + pinch-to-zoom across both Event Flow Graph and Branch Graph while preserving `Ctrl`/`Meta`+wheel and trackpad pinch zoom.

### Hardened Cross-Provider Orchestration & Telemetry (`v0.7.0`)

- **Cross-Provider Coordinator & Role Resolution** — Recovers Codex/Pi coordinators via transcript `coordinatedRunIds` (from coordinator-only `orchestration` commands) and `orca agent show` enrichment, deduplicates dispatched workers on cold start via `RawWorker.resource.endpointIncarnation`, keeps live Run summary `endedAt`/`exactCount`/workspace accurate, and preserves worker dispatch roles (such as `implementer`) when workers spawn internal subagents; resolved roles propagate into `Sessions`.
- **Deterministic Linkage, Cross-Run Allocation & Compact Summaries** — Adds order-invariant session-to-run link resolution, cross-run request allocation, compact `insight_run` / CLI `run` parity, and open-gate / multi-worktree commit SHA deduplication telemetry.
- **Skill & MCP Telemetry, Live Feed & Codex Fork Baseline Fix** — Tracks Skill/MCP invocations (including error counts), shows handoffs in the Flow dock, ships standalone `skills/orca-insighter/SKILL.md`, and fixes Codex forked/continuation `token_count` baseline inflation (`PARSER_SCHEMA_VERSION = 4`).

### Native Full-Page Plugin & Standalone Widescreen Dashboard (`v0.6.0+`, Orca `>=1.4.330`)

- **Orca native page** — The sidebar follows the focused workspace. Overview shows tokens and cost, execution time and parallelism, and workspace size and changes. Sessions expands key metrics in place. Choose **Page ↗** to open or refocus `insight-page` with the same view, project, workspace and time range over native IPC.
- **CLI Standalone Web Server (`127.0.0.1` only)** — Launch standalone outside the plugin panel via `node bin/orca-insighter.mjs web [--orca]`. Protected by per-instance random token, `HttpOnly; SameSite=Strict` cookies, strict `Host`/`Origin` validation, and live SSE updates.
- **Full-width navigation** — The native page and CLI Web share a 48 px rail. Press `1`–`5` for Overview, Sessions, Flow, Requests and Settings. The rail also holds language, export and refresh controls. Orca supplies the native theme. Web adds a theme switch and SSE indicator. Overview pairs activity with rankings, Sessions opens context details beside the list, and Requests combines sorting and filters above a compact ledger.
- **Idle-Excluded Flow Timing & Calm Notice Diagnostics** — Excludes completely idle inter-turn gaps (human breaks and parked `swarm_wait`/`schedule` sleeps) from Flow `waitMs`, `wallMs`, Gantt tracks, and Retro diagnostics; unifies all diagnostic badges as calm `Notice` (`提醒`); renders Branch Graph zoom in razor-sharp native SVG vectors; and adds opt-in Run continuation guidance to the copyable Agent Best-Practice Prompt.

### Overview & Responsive Workspace Space Treemap

- **Normalized Token Accounting** across Codex, Antigravity, and Pi into **Uncached Input / Cache Read / Cache Write / Output** (with optional reasoning note). Cache hit rate is calculated consistently as:
  `cacheRead / (uncachedInput + cacheRead + cacheWrite)`
- **Time Breakdown** splitting **Wall time**, **Active** (reported duration or ≤120s step deltas), and **Wait** (wall minus active approximation).
- **Space / Changes Dual Sub-Views & SpaceSniffer Treemaps** — Keeps a persistent `Workspace size` + `Code changes` summary row and splits details into switchable **Space** (`du -d 2 -k` 2-level nested squarified treemap + disk trend sparkline) and **Changes** (`source`/`test`/`doc` breakdown + directory-grouped `changeTree` SpaceSniffer treemap covering tracked and untracked text files). Uses `ResizeObserver` to reflow smoothly whenever you drag the Orca sidebar narrower or wider — including hidden-tab recovery and narrow sidebars down below `220px`.
- **Dimension Rankings** across **Agent**, **Model**, **Worktree**, and **Session** with click-to-filter integration.

<p align="center">
  <img src="docs/images/feature-overview-space.png" alt="Responsive SpaceSniffer workspace disk treemap comparing 340px and 520px sidebars" width="100%" />
</p>

### Sessions & Context Composition

- **Nested Parent / Subagent Tree** unifying Codex (`parent_thread_id`, `source.subagent.thread_spawn.parent_thread_id`, `forked_from_id`) and Antigravity (`agy-sessions` plus standalone `~/.gemini/antigravity/brain` `conversation_summaries.db` with WAL refresh).
- **Lifecycle & Linkage Badges** showing `Active` / `Waiting` / `Done` / `Error` status alongside `Exact` / `Inferred` / `Unlinked` orchestration confidence.
- **Peak Context Curve & SpaceSniffer Context Breakdown** visualizing prompts, tool definitions (built-in vs MCP), project rules, loaded skills, tool I/O, conversation turns, reasoning, compactions, and top tools — proportionally anchored to model-reported context with CJK-weighted token estimation.

### Flow and Mission Control Grid

- **Five Flow views** share a Run picker. Use **More** for Tree and Branch Graph.
  - **Mission Control Grid** opens by default. The Coordinator bar shows progress, state filters and human gates. Role cards show up to three instances, prioritizing waiting and errors. Completed work folds into a count with the most recent summary when all are done. The context meter uses the highest known usage per role. Scout, Researcher, Explorer, Planner, Tester and Verifier remain distinct. Numbered shards such as `scout-1` and `scout_2` group under Scout.
  - **Tree** — Collapsible IDE-style hierarchy (`Run -> Task -> Dispatch -> Subagent`).
  - **Graph** — Left-to-right branching DAG topology with free 4-way pan, cursor-anchored pinch zoom, and distinct `Contains` / `Rework/Retry` / `Subagent` / `Dep` edges.
  - **Event Graph** — 2D vertical Event Flow Graph with Cycle/Unrolled modes, focus lenses, compact frozen left time axis, and L2 micro-event drill-down (replacing the legacy flat Feed).
  - **Gantt** — Zoomable swimlanes with pinned root Run envelope, striped wait/queued segments, and Ctrl/pinch zoom.
- **Session Subagent Fallback** — When a workspace has no orchestration runs, Flow automatically falls back to showing the workspace's session-level subagent tree.
- **Flow dock** — Click a role, Feed or Diagnostics to open details, live transfers, findings and breakdowns. Drag the left edge to resize. The sidebar expands roles in place and opens graph details in a bottom sheet.
- **Orca navigation** — `workspace:write` enables terminal focus and workspace opening from the native page and sidebar. The arrow first tries the terminal, then the matching workspace if the terminal has ended. Missing permissions or unavailable targets leave the board usable. Older records can have a null terminal ID.

<p align="center">
  <img src="docs/images/feature-flow-views.png" alt="Orchestration Flow showing Branch Topology Graph with Retrospective alongside Zoomable Gantt Swimlanes" width="100%" />
</p>

### Per-Request Ledger, Full Bilingual UI & Diagnostics

- **Cursor-Paginated Requests Tab** sortable by Latest, Tokens, Duration, or Context Spike, with drill-down pills from Flow tasks or Sessions.
- **English and Simplified Chinese** cover all five views. Role labels use full English names in both languages.
- **Settings & Runtime Diagnostics** exposing history window (`1–365d`), workspace poll interval (`15–3600s`), pricing sync & overrides, global archive retention, live SQLite mode, indexed files/sessions/requests, scan latency, worker RSS, one-click index rebuild, redacted JSON snapshot export, and an **Install Skill & MCP** guide card (`npx skills add lyousan/orca-insighter` + standalone MCP JSON).

<p align="center">
  <img src="docs/images/feature-requests-i18n.png" alt="Per-request ledger in English beside Overview in Simplified Chinese with fully localized tab bar" width="100%" />
</p>

## Architecture & Data Linkage

<p align="center">
  <img src="docs/images/architecture.svg" alt="Insighter for Orca local-first architecture diagram" width="100%" />
</p>

- **3-Layer Link Confidence**:
  - **Exact** — Bound via runtime hooks (`agent.launch.before` / `agent.prompt.before`), `agy_sha256` hash, or explicit session metadata.
  - **Inferred** — Matched heuristically by workspace path and time window (preferring root sessions over closer subagents).
  - **Unlinked** — Standalone local sessions not tied to an orchestration run.
- **Anti-Double-Count Rollups** — Aggregate task/run token totals deduplicate shared transcripts and avoid summing overlapping child spans twice.
- **Local-First & Privacy-Conscious** — Streams local JSONL files incrementally by byte offset without storing raw conversation prose or making outbound network requests from the panel. Snapshot exports automatically redact paths and sensitive metadata.

## Requirements

- Orca `>= 1.4.330`

## Installation

### From Orca CLI

```bash
orca plugin install https://github.com/lyousan/orca-insighter.git
```

Because this plugin uses `execution: "trusted-worker"` to read local agent logs and invoke read-only `orca orchestration` commands, Orca prints an approval fingerprint when installing or enabling it. Review the requested access and re-run with `--approve <fingerprint>`.

### From Orca Community Marketplace

Search for **Insighter for Orca** (`lyousan/orca-insighter`) in Orca's plugin marketplace.

Status page: <https://onorca.dev/plugins/lyousan/orca-insighter>

## Permissions & Contributions

| Item | Details |
| --- | --- |
| **Execution tier** | `trusted-worker` |
| **Capabilities** | `workspace:read`, `workspace:write`, `agent:read`, `storage:own`, `settings:own` |
| **Read-only hooks** | `agent.launch.before`, `agent.prompt.before` (both `onError: "pass"`) |
| **Events** | `workspace.created`, `workspace.removed`, `workspace.changed`, `agent.status.changed` |
| **Panels** | `Insight` sidebar (`whenHidden: "keep"`) + `Insight` full page (`placement: "page"`) |
| **Command** | `Open Insighter for Orca` |
| **Status bar item** | `Insight` (right-aligned live token & cache summary) |
| **MCP server** | `orca-insighter` (`node bin/orca-insighter-mcp.mjs`) |

## Settings

| Key | Type | Default | Values / Range | Description |
| --- | --- | --- | --- | --- |
| `historyDays` | integer | `14` | `1–365` | Default history lookback window in days |
| `spacePollIntervalSec` | integer | `60` | `15–3600` | Workspace Git diff & disk usage poll interval in seconds |
| `language` | string | `"auto"` | `"auto"`, `"zh"`, `"en"` | Panel & status bar display language (`auto` follows Orca locale) |
| `pricingAutoSync` | boolean | `true` | `true` / `false` | Auto-sync public API pricing (models.dev / OpenRouter) |
| `pricingOverridesJson` | string | `"{}"` | JSON object | Per-model pricing overrides or alias mappings |
| `globalStorageEnabled` | boolean | `true` | `true` / `false` | Enable global persistent archive storage (`~/.orca-insighter/`) |
| `cleanupOnRemove` | boolean | `false` | `true` / `false` | Clean up archived data when a workspace or project is removed |

## MCP Server (`orca-insighter`)

The bundled zero-dependency stdio JSON-RPC 2.0 MCP server (`node bin/orca-insighter-mcp.mjs`) supports both newline-delimited JSON and `Content-Length` framing, exposing 11 strictly read-only tools (annotated with `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`):

| Tool | Description | Key Parameters |
| --- | --- | --- |
| `insight_catalog` | Discover Orca projects & workspaces (registry + live + logs) | `days`, `force` |
| `insight_overview` | Token/cache KPIs, est. API cost, turn timing, parallelism, rankings, Skill & MCP `invocations` & activity | `scope`, `projectId`, `workspacePath`, `dateRange`, `tzOffsetMin`, `days`, `agents`, `model`, `worktree`, `sessionId` |
| `insight_activity` | Token activity heatmap & stacked bar buckets | `scope`, `projectId`, `workspacePath`, `range`, `tzOffsetMin`, `days`, `agents`, `model`, `worktree`, `sessionId` |
| `insight_sessions` | Sessions with title, status, `linkState`, `linkCoverage`, `agentRole`, health signals (`followUpCount`/`retryCount`/`maxChainDepth`), est. cost, turn timing & peak Context | `scope`, `projectId`, `workspacePath`, `dateRange`, `tzOffsetMin`, `days`, `agents`, `statuses`, `confidences`, `model`, `worktree`, `sort`, `limit` |
| `insight_session_context` | SpaceSniffer-style Context breakdown (`currentContextUsed`/`peakContextUsed`/`cumulativeInputTokens`, compaction peaks, `topToolsTruncated`, `signalCoverage`, no raw prose) | `sessionId` (required), `provider`, `days` |
| `insight_runs` | Orchestration & standalone session subagent runs (`source="session"`) | `scope`, `projectId`, `workspacePath`, `dateRange`, `tzOffsetMin`, `days`, `limit`, `force` |
| `insight_run` | Compact or full read-only Run detail (`coordinatorLink`/`coordinatorLinks`, `coverage`, `summary.waitBreakdown`, `eventGraphSummary`, per-dispatch `linkEvidence`/`usageAttribution`/`failedPreflight`/`failureSummary`, live context watermarks on `dispatches[]` & `coordinatorLink`/`coordinatorLinks[]`, open gates, `liveSummary`, `recentFlowEvents`) | `runId` (required), `detail`, `includeDispatches`, `includeGates`, `includeTree`, `includeTimeline`, `includeEventGraph`, `confidences`, `extraRepoPaths`, `days`, `force` |
| `insight_retro` | Universal diagnostic retrospective across `run`, `session`, or `scope` (5 dimensions, `linkCoverage`, `coordinatorLink`/`coordinatorLinks`, `failedPreflight` isolation, `waitBreakdown`, cross-Run `allocation`, `eventGraphSummary` & Event Graph findings on `run`/`session`, committed/uncommitted Git ROI with SHA dedup, JSON/Markdown) | `subjectType`, `runId`, `sessionId`, `scope`, `projectId`, `workspacePath`, `extraRepoPaths`, `dateRange`, `tzOffsetMin`, `days`, `agents`, `confidences`, `format`, `detail`, `includeAgentPrompt`, `locale`, `force` |
| `insight_requests` | Cursor-paginated per-request metrics, est. cost, `tokensPerSec` & context deltas | `scope`, `projectId`, `workspacePath`, `dateRange`, `tzOffsetMin`, `days`, `agents`, `model`, `worktree`, `sessionId`, `sessionIds`, `sort`, `cursor`, `limit` |
| `insight_worktree_space` | Git diff stats, `source`/`test`/`doc` breakdown, directory-grouped `changeTree` & optional 2-level disk usage | `workspacePath`, `includeDisk`, `force` |
| `insight_storage` | Read-only global archive size & missing-workspace diagnostics | `force` |

## Agent Skill (`orca-insighter`)

Install the standalone Agent Skill (`skills/orca-insighter/SKILL.md`) using the standard `skills` CLI:

```bash
npx skills add lyousan/orca-insighter
# Global install across projects:
npx skills add lyousan/orca-insighter -g
```

The Skill teaches agents the compact-first read-only query order, metric and evidence boundaries (dispatch vs session counts, `linkCoverage`, `coordinatorLink`, `allocation`, `signalCoverage`, `waitBreakdown`), CLI fallback commands, and MCP registration verification.

## CLI Reference

```bash
node bin/orca-insighter.mjs help
node bin/orca-insighter.mjs status --json
node bin/orca-insighter.mjs catalog --json
node bin/orca-insighter.mjs overview --scope project --project <id|name> --range 7d
node bin/orca-insighter.mjs activity --range 30d --scope all
node bin/orca-insighter.mjs sessions --sort cost_desc --limit 20
node bin/orca-insighter.mjs context <sessionId> --provider codex
node bin/orca-insighter.mjs runs --range 7d
node bin/orca-insighter.mjs run <runId>                      # add --full or --detail full for Tree, Timeline & EventGraph; --event-graph for EventGraph only; --extra-repo <path> for codeOutput
node bin/orca-insighter.mjs retro [runId|sessionId] --format markdown --detail full --lang en
node bin/orca-insighter.mjs requests --sort cost_desc --limit 20   # filter multiple with --sessions id1,id2
node bin/orca-insighter.mjs space --disk
node bin/orca-insighter.mjs storage                          # CLI-only: add --clean <mode>
node bin/orca-insighter.mjs web --orca                       # local 127.0.0.1 widescreen dashboard (--no-open, --port <n>)
node bin/orca-insighter.mjs prompt                           # print coordinator best-practice prompt
```

Common flags: `--json`, `--scope <workspace|project|all>`, `--project <id|name>`, `--workspace <path>`, `--extra-repo <path>`, `--extra-repos <csv>`, `--range <today|24h|yesterday|7d|30d|all>`, `--tz-offset <min>`, `--days <n>`, `--agents <csv>`, `--statuses <csv>`, `--confidences <csv>`, `--model <name>`, `--worktree <path>`, `--session <id>`, `--sessions <csv>`, `--provider <codex|agy|pi>`, `--sort <mode>`, `--limit <n>`, `--cursor <token>`, `--type <run|session|scope>`, `--run <id>`, `--format <text|json|markdown>`, `--detail <compact|full>`, `--full`, `--event-graph`, `--disk`, `--agent-prompt`, `--lang <zh|en>`, `--clean <all|older_than_7d|older_than_30d|missing_workspaces>`, `--global-dir <path|none>`, `--port <n>`, `--no-open`, `--orca`, `--target <orca|external>`, `--host <addr>`, `--force`.

## Orchestration Best Practices

To achieve high-confidence exact linkage and rich retrospectives when orchestrating agents in Orca:

- Create a run with `orca orchestration run-create --objective "[<group>][#<workItem>] ..."` and pass `--run <run_id>` on every task/worker.
- Wire DAG & attribution flags: `--parent <task_id>`, `--deps '["task_a"]'`, `--from <handle>`, `--task-title`, `--display-name`.
- Same-author follow-up/rework: `orca orchestration send --to dispatch:<id>` (`followUpOf`).
- Failed/reassigned retry: `worker-start --task <id> --retry-of <id>` (`retryOf`).
- Human/decision blockers: `orca orchestration gate-create` so Wait time is attributed accurately.
- Optional title & spec header for automatic semantic grouping:
  - Title: `[<group>][#<id>][<Role>(-R<round>)?] <short title>` (e.g. `Coordinator | Implementer | Reviewer | Fixer`)
  - First line of `--spec`: `<!-- meta: {"role":"implementer","stage":"verify","workItem":"#123","group":"sprint-4","round":1,"tags":["backend"]} -->`

Install the Skill via `npx skills add lyousan/orca-insighter` (or copy the Skill/MCP snippets from **Settings → Install Skill & MCP**), or run `node bin/orca-insighter.mjs prompt` to print the snippet for `AGENTS.md` / `CLAUDE.md`.

## Development

```bash
npm run validate   # orca plugin validate .
npm run check      # orca plugin check .
npm run test       # orca plugin test .
npm run types      # orca plugin types .
```

## License

[MIT](LICENSE)
