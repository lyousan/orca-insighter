---
name: orca-insighter
description: Read-only multi-agent telemetry, Run diagnostics, session Context breakdown, and retrospective analysis via the orca-insighter MCP server or CLI fallback. Use when inspecting Orca Runs, auditing token/cost/Skill/MCP spend, diagnosing high Context or rework loops, or writing evidence-backed retrospectives.
---

# Orca Insighter Skill

Use `orca-insighter` as a **strictly read-only** observability layer across Codex, Antigravity (`agy`), and Pi sessions and Orca orchestration Runs. Call the MCP server or CLI rather than re-parsing raw session JSONL logs, and leave Runs, Dispatches, and Gates untouched while inspecting telemetry.

## 1. Recommended Query Order

Follow this read-only sequence to keep context compact and evidence accurate:

1. **Discover projects & workspaces**: call `insight_catalog` (`{}`) to obtain exact `projectId` and `workspacePath` values.
2. **Scope KPIs & supporting snapshots (as needed)**:
   - Call `insight_overview` for normalized token/cache KPIs, est. API cost, parallelism, rankings, and `invocations` (Skill & MCP call/error counts).
   - Call `insight_activity` for heatmap/bar time-series buckets (`range`: `today | 24h | yesterday | 7d | 30d | all`).
   - Call `insight_worktree_space` (`includeDisk: true` only when disk breakdown is needed) for Git diff `changeBreakdown`, `changeTree`, and 2-level disk usage.
   - Call `insight_storage` when diagnosing `~/.orca-insighter/` archive size or missing workspaces.
3. **List Runs**: call `insight_runs` with `scope`, `projectId` / `workspacePath`, and `dateRange` (`today | 24h | yesterday | 7d | 30d | all`).
4. **Inspect one Run (compact first)**: call `insight_run` with `{ "runId": "<run_id>", "detail": "compact" }` to inspect `coordinatorLink` (plus multi-relay `coordinatorLinks[]`), `coverage`, `summary.waitBreakdown`, `eventGraphSummary` (`criticalPath`, `topIssues`, `loopCount`, `flaggedNodeCount`, `coverage`), per-dispatch `linkEvidence`, `usageAttribution`, and `failedPreflight` / `failureSummary`, open-gate durations, `liveSummary`, and `recentFlowEvents` without pulling full graphs. Request `detail: "full"`, `includeTree: true`, or `includeEventGraph: true` (for full `eventGraph` nodes/edges/loops/L2 evidence) only when needed; pass optional `extraRepoPaths` (array of local repo paths) when changes live outside the run's recorded worktree to attach `codeOutput`. Live watermark fields (`currentContextUsed`, `peakContextUsed`, `contextWindow`, `usedPct`, `compactionCount`, `consecutiveToolErrorMax`) are exposed on `dispatches[]`, `run.coordinatorLink`, and each entry in `run.coordinatorLinks[]` (when session-linked) for single-call handover and follow-up decisions.
5. **Run retrospective diagnostics**: call `insight_retro` using strict schema parameters (`additionalProperties: false` — use `subjectType` + `runId` / `sessionId`, optional `extraRepoPaths` when work spanned external repos). For `run` and `session` retros, `eventGraphSummary` is attached and Event Graph hard-fact findings (`rework_errors.ping_pong_loop`, `context_health.cache_cliff`, `time_parallelism.wait_or_preflight_block`) are mirrored into `findings[]`:
   - Run retro:
     ```json
     {"subjectType":"run","runId":"<run_id>","detail":"compact","format":"json","locale":"zh"}
     ```
   - Run retro with external repo:
     ```json
     {"subjectType":"run","runId":"<run_id>","extraRepoPaths":["/abs/path/to/external-repo"],"detail":"compact","format":"json","locale":"zh"}
     ```
   - Session retro (with native subagents):
     ```json
     {"subjectType":"session","sessionId":"<native_session_id>","detail":"full","locale":"zh"}
     ```
   - Project/workspace window retro:
     ```json
     {"subjectType":"scope","scope":"project","projectId":"<project_id>","dateRange":"7d","detail":"compact","format":"json","locale":"zh"}
     ```
6. **Drill into high-Context or high-cost sessions**:
   - Call `insight_sessions` (`sort: "context_peak"` or `"cost_desc"`) to find top sessions and inspect `linkState`, `agentRole`, `followUpCount`, `retryCount`, `maxChainDepth`, and `linkCoverage`.
   - Call `insight_session_context` (`{ "sessionId": "<native_session_id>" }`) on the top 1–3 high-Context sessions.
   - Call `insight_requests` (supports `sessionId` or `sessionIds`) only when per-request spikes, throughput (`tokensPerSec`), or exact timestamps are needed.

## 2. Metric Definitions & Evidence Boundaries

Always report what the data covers and where gaps exist:

- **Link counting units**:
  - `insight_retro` with `subjectType: "scope"` and `insight_sessions` count **sessions** (`linkUnit: "session"`).
  - `insight_run` and `insight_retro` with `subjectType: "run"` count **dispatches** (`linkUnit: "dispatch"`). Multiple dispatches can reuse one session; keep dispatch counts separate from session counts.
- **Link coverage & states**:
  - Inspect `linkCoverage.orcaSourceStatus` (`available | partial | unavailable`), `checkedScope`, `liveBindingsIncluded`, and per-session `linkState` (`linked_exact | linked_inferred | checked_unmatched | standalone_session | unresolved_source_unavailable | not_resolved`).
  - When `orcaSourceStatus` is `unavailable` or `partial`, state clearly that coverage is incomplete.
- **Dashboard navigation**
  - The Orca sidebar follows the focused workspace across Overview, Sessions and Flow. **Page ↗** syncs the current view, project, workspace and range to the native page. Both the native page and `orca-insighter web` use keys `1`–`5` for Overview, Sessions, Flow, Requests and Settings.
  - Flow opens Mission Control Grid. Use the Coordinator bar to filter status or locate a human gate. Inspect a role for all instances, then use Events or Gantt for sequence and timing. The dock groups details, live transfers, diagnostics and breakdowns.
  - Role labels are English in both locales. Keep Scout, Researcher, Explorer, Planner, Tester and Verifier distinct. The board groups numbered shards such as `scout-1` and `scout_2` under Scout. The context bar shows the highest known instance percentage. Missing context is unknown.
  - Native role instances may carry a nullable `terminalId`. The Orca-only focus control uses `workspace:write` to focus an available terminal or open its workspace. The MCP server stays read-only.
- **Identity linkage vs semantic role**:
  - Exact identity comes from live worker hook bindings (`hook_prompt`), cold-start worker `endpointIncarnation`, Agy session hashing (`agy_sha256`), or recorded `orcaSessionId` (`env_or_meta`).
  - Cross-provider Codex/Pi coordinators are recovered via transcript `coordinatedRunIds` (from coordinator-only `orchestration` commands) and `orca agent show` metadata enrichment.
  - Historical Codex dispatches without native Orca session bindings fall back to `heuristic` (workspace + provider + time window). Check `linkEvidence.identityEvidence.status` (`bound_exact | inferred | ambiguous | unlinked | missing | failed_preflight`), `candidateCount`, `conflictCandidates`, and `missingReason`.
  - Root `coordinatorLink` uses the same 6 status values; multi-relay runs also expose `coordinatorLinks[]`. Treat `sessionId: null` as unbound rather than assuming a linked coordinator. Dispatches marked `failed_preflight` (`failedPreflightCount` / `failureSummary`) are isolated from `unlinked` counts and `waitMs`.
  - Resolved worker dispatch roles (such as `implementer`) are preserved when workers spawn internal subagents and propagated as `agentRole` in `insight_sessions`.
- **Shared sessions, real zero, and unknown pricing**:
  - Check `usageAttribution.status`: `attributed`, `shared_session_rolled_up` (points to `attributedToNodeId` where the whole session's tokens are rolled up to prevent double-counting), `zero_requests` (genuinely 0 requests), `unlinked_no_session` (missing session log), `failed_preflight` (dispatch failed before agent start), or `pricing_unavailable` (tokens present, model price unknown).
  - For cross-Run shared sessions (e.g. a Coordinator spanning multiple waves), check `facts.allocation` (`basis`, `unallocatedTokens`, `otherActivityTokens`) and `facts.costCoveragePct`.
- **Follow-ups, retries, and chain depth**:
  - `followUpCount` and `retryCount` count unique dispatch events; `maxChainDepth` tracks longest follow-up/retry chain length.
  - Multi-round follow-ups include both planned iterative verification and rework; inspect dispatch history before classifying them as avoidable rework.
- **Context, signal coverage, timing & Git output**:
  - Distinguish `currentContextUsed`, `peakContextUsed`, `cumulativeInputTokens`, `preCompactionPeak`, and `postCompactionLatest`. If `topToolsTruncated` is `true`, omitted tools fell outside Top-N rather than having 0 calls.
  - Check `signalCoverage.toolErrorsSupported`: when `false`, `toolErrorCount: 0` means the provider transcript lacks structured tool-error telemetry rather than zero tool errors.
  - Timing excludes completely idle inter-turn gaps (`idleMs` is excluded from `wallMs`/`waitMs`); inspect `summary.waitBreakdown` (or `facts.waitBreakdown`) for `humanGateMs`, `workerWaitMs`, `unionWaitMs`, `overlappingWaitMs`, and `openGateCount`.
  - Check `codeOutput.committed` vs `codeOutput.uncommitted`, `diffMode`, and `deduplicatedCommits`. Test-line share reflects change distribution only, not test coverage.
- **Event Graph evidence boundaries**:
  - Check `eventGraphSummary.coverage`: `inboxAvailable: false` means Orca inbox handoffs and unanswered questions were unavailable; `hasLegacyV6Files: true` means `< v7` archived files degraded error streaks/compactions to aggregate estimates without exact timestamps; `truncated: true` means the IPC budget trimmed `l2Evidence` / lower-priority nodes while preserving the critical path and critical-flagged nodes.
  - Check `criticalPath.hasInferredSegments` and per-edge `strength` (`causal` vs `inferred`) before asserting exact causality.

## 3. CLI Fallback (When MCP Is Unavailable)

Every read-only MCP query has an equivalent CLI command from the `orca-insighter` repository:

```bash
node bin/orca-insighter.mjs status --json
node bin/orca-insighter.mjs catalog --json
node bin/orca-insighter.mjs overview --scope project --project <project_id> --range 7d --json
node bin/orca-insighter.mjs activity --scope project --project <project_id> --range 7d --json
node bin/orca-insighter.mjs runs --scope project --project <project_id> --range 7d --json
node bin/orca-insighter.mjs run <run_id> --json                 # add --full or --detail full for Tree/Timeline/EventGraph, --event-graph for EventGraph only, --extra-repo <path> for codeOutput
node bin/orca-insighter.mjs retro --type run --run <run_id> --extra-repos <path1>,<path2> --detail compact --format json --lang zh
node bin/orca-insighter.mjs retro --type session --session <native_session_id> --detail full --format markdown --lang zh
node bin/orca-insighter.mjs sessions --scope project --project <project_id> --range 7d --sort context_peak --json
node bin/orca-insighter.mjs context <native_session_id> --json
node bin/orca-insighter.mjs requests --sessions <id1>,<id2> --limit 50 --json
node bin/orca-insighter.mjs space --disk --json
node bin/orca-insighter.mjs storage --json
```

## 4. Skill & MCP Setup / Verification

- **Install or update this Skill** (standard `skills` CLI):
  ```bash
  npx skills add lyousan/orca-insighter
  # Global install across projects:
  npx skills add lyousan/orca-insighter -g
  ```
- **Inside Orca**: `orca-plugin.json` automatically registers the `orca-insighter` MCP server (`node bin/orca-insighter-mcp.mjs`). Keep this single built-in registration unless an external client needs its own entry.
- **Standalone MCP client config**:
  ```json
  {
    "mcpServers": {
      "orca-insighter": {
        "command": "node",
        "args": ["/absolute/path/to/orca-insighter/bin/orca-insighter-mcp.mjs"]
      }
    }
  }
  ```
- **Check duplicates & version**:
  - Inspect active MCP servers in your client (`tools/list` should expose 11 `insight_*` read-only tools including `insight_run`).
  - Verify version with `node bin/orca-insighter.mjs status --json` or `initialize` (`serverInfo.version`).

## 5. Orchestration Caller Metadata & Read-Only Boundary

- Insighter is **read-only**. Policy decisions—resuming or taking over a Run (`orca orchestration run-use`), dispatching/retrying workers, merging branches, or forcing handover—remain with the caller/orchestrator.
- Callers improve attribution and rework diagnosis by wiring `--run`, `--parent`, `--deps`, `--from`, `followUpOf`, `retryOf`, `gate-create`, and optional first-line spec metadata:
  ```html
  <!-- meta: {"role":"reviewer","stage":"verify","workItem":"#123","group":"sprint-1","round":2,"tags":["backend"]} -->
  ```
