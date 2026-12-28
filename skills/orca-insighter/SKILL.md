---
name: orca-insighter
description: Read-only multi-agent telemetry, Run diagnostics, session Context breakdown, and retrospective analysis via the orca-insighter MCP server or CLI fallback. Use when inspecting Orca Runs, auditing token/cost spend, diagnosing high Context or rework loops, or writing evidence-backed retrospectives.
---

# Orca Insighter Skill

Use `orca-insighter` as a **strictly read-only** observability layer across Codex, Antigravity (`agy`), and Pi sessions and Orca orchestration Runs. Never re-parse raw session JSONL logs manually when the MCP server or CLI is available, and never mutate Runs, Dispatches, or Gates while inspecting telemetry.

## 1. Recommended Query Order

Follow this read-only sequence to keep context compact and evidence accurate:

1. **Discover projects & workspaces**: call `insight_catalog` (`{}`) to obtain exact `projectId` and `workspacePath` values.
2. **List Runs**: call `insight_runs` with `scope`, `projectId` / `workspacePath`, and `dateRange` (`today | 24h | yesterday | 7d | 30d | all`).
3. **Inspect one Run (compact first)**: call `insight_run` with `{ "runId": "<run_id>", "detail": "compact" }` to inspect coordinator identity status, `coverage`, per-dispatch `linkEvidence` and `usageAttribution`, open-gate durations, `liveSummary`, and recent `flowEvents` without pulling the full tree/timeline. Request `detail: "full"` or `includeTree: true` only when needed.
4. **Run retrospective diagnostics**: call `insight_retro` using strict schema parameters (`additionalProperties: false` — never pass `target`):
   - Run retro:
     ```json
     {"subjectType":"run","runId":"<run_id>","detail":"compact","format":"json","locale":"zh"}
     ```
   - Session retro (with native subagents):
     ```json
     {"subjectType":"session","sessionId":"<native_session_id>","detail":"full","locale":"zh"}
     ```
   - Project/workspace window retro:
     ```json
     {"subjectType":"scope","scope":"project","projectId":"<project_id>","dateRange":"7d","detail":"compact","format":"json","locale":"zh"}
     ```
5. **Drill into high-Context or high-cost sessions**:
   - Call `insight_sessions` (`sort: "context_peak"` or `"cost_desc"`) to find top sessions and check `linkState`, `followUpCount`, `retryCount`, `maxChainDepth`, and `linkCoverage`.
   - Call `insight_session_context` (`{ "sessionId": "<native_session_id>" }`) on the top 1–3 high-Context sessions.
   - Call `insight_requests` only when per-request spikes, throughput (`tokensPerSec`), or exact timestamps are needed.

## 2. Metric Definitions & Evidence Boundaries

Always report what the data covers and where gaps exist:

- **Link counting units**:
  - `insight_retro` with `subjectType: "scope"` and `insight_sessions` count **sessions** (`linkUnit: "session"`).
  - `insight_run` and `insight_retro` with `subjectType: "run"` count **dispatches** (`linkUnit: "dispatch"`). Multiple dispatches can reuse one session; never subtract dispatch counts from session counts.
- **Link coverage & states**:
  - Inspect `linkCoverage.orcaSourceStatus` (`available | partial | unavailable`), `checkedScope`, `liveBindingsIncluded`, and per-session `linkState` (`linked_exact | linked_inferred | checked_unmatched | standalone_session | unresolved_source_unavailable | not_resolved`).
  - When `orcaSourceStatus` is `unavailable` or `partial`, state clearly that coverage is incomplete.
- **Identity linkage vs semantic role**:
  - Exact identity comes from live worker hook bindings (`hook_prompt`), Agy session hashing (`agy_sha256`), or recorded `orcaSessionId` (`env_or_meta`).
  - Historical Codex dispatches without native Orca session bindings fall back to `heuristic` (workspace + provider + time window). Check `linkEvidence.identityEvidence.status`, `candidateCount`, `conflictCandidates`, and `missingReason`.
  - Root `coordinatorLink` explicitly distinguishes `bound_exact`, `inferred`, and `missing`; never assume a Run root with `sessionId: null` is bound.
- **Shared sessions, real zero, and unknown pricing**:
  - Check `usageAttribution.status`: `attributed`, `shared_session_rolled_up` (points to `attributedToNodeId` where the whole session's tokens are rolled up to prevent double-counting), `zero_requests` (genuinely 0 requests), `unlinked_no_session` (missing session log), or `pricing_unavailable` (tokens present, model price unknown).
  - For cross-Run shared sessions (e.g. a Coordinator spanning multiple waves), check `facts.allocation` (`basis`, `unallocatedTokens`, `otherActivityTokens`) and `facts.costCoveragePct`.
- **Follow-ups, retries, and chain depth**:
  - `followUpCount` and `retryCount` count unique dispatch events; `maxChainDepth` tracks longest follow-up/retry chain length.
  - Multi-round follow-ups include both planned iterative verification and rework; inspect dispatch history before classifying them as avoidable rework.
- **Context & Git output**:
  - Distinguish `currentContextUsed`, `peakContextUsed`, `cumulativeInputTokens`, `preCompactionPeak`, and `postCompactionLatest`. If `topToolsTruncated` is `true`, omitted tools fell outside Top-N rather than having 0 calls.
  - Check `codeOutput.committed` vs `codeOutput.uncommitted`, `diffMode`, and `deduplicatedCommits`. Test-line share reflects change distribution only, not test coverage.

## 3. CLI Fallback (When MCP Is Unavailable)

Every read-only MCP query has an equivalent CLI command from the `orca-insighter` repository:

```bash
node bin/orca-insighter.mjs catalog --json
node bin/orca-insighter.mjs runs --scope project --project <project_id> --range 7d --json
node bin/orca-insighter.mjs run <run_id> --full --json
node bin/orca-insighter.mjs retro --type run --run <run_id> --detail compact --format json --lang zh
node bin/orca-insighter.mjs retro --type session --session <native_session_id> --detail full --format markdown --lang zh
node bin/orca-insighter.mjs sessions --scope project --project <project_id> --range 7d --sort context_peak --json
node bin/orca-insighter.mjs context <native_session_id> --json
node bin/orca-insighter.mjs requests --session <native_session_id> --limit 50 --json
```

## 4. MCP Registration & Duplicate/Version Check

- **Inside Orca**: `orca-plugin.json` automatically registers the `orca-insighter` MCP server (`node bin/orca-insighter-mcp.mjs`). Do not manually register a second copy under another name unless needed for an external client.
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
  - Inspect active MCP servers in your client (`tools/list` should expose 11 `insight_*` tools including `insight_run`).
  - Verify version with `node bin/orca-insighter.mjs status --json` or `initialize` (`serverInfo.version`).

## 5. Orchestration Caller Metadata & Read-Only Boundary

- Insighter is **read-only**. Policy decisions—resuming or taking over a Run (`orca orchestration run-use`), dispatching/retrying workers, merging branches, or forcing handover—remain with the caller/orchestrator.
- Callers improve attribution and rework diagnosis by wiring `--run`, `--parent`, `--deps`, `--from`, `followUpOf`, `retryOf`, `gate-create`, and optional first-line spec metadata:
  ```html
  <!-- meta: {"role":"reviewer","stage":"verify","workItem":"#123","group":"sprint-1","round":2,"tags":["backend"]} -->
  ```
