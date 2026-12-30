/**
 * Canonical concise best-practice prompt for agents & orchestration coordinators
 * consuming Orca Insighter via MCP (`orca-insighter`) or CLI (`orca-insighter`).
 */
export const BEST_PRACTICE_PROMPT = `## Orca Insighter Usage & Orchestration Rules

### 1. Query Telemetry (Never Re-parse Raw Logs Manually)
- Prefer the read-only MCP server \`orca-insighter\` (11 read-only tools) or CLI \`node bin/orca-insighter.mjs <cmd> --json\`.
- Scope & window flags/params: \`scope\` (\`workspace | project | all\`), \`projectId\` / \`--project\`, and \`dateRange\` / \`--range\` (\`today | 24h | yesterday | 7d | 30d | all\`, plus \`tzOffsetMin\` / \`--tz-offset\`).
  - \`insight_catalog\` / \`catalog\`: discover Orca projects & workspaces (global registry + live worktrees + sessions)
  - \`insight_overview\` / \`overview\`: KPIs (tokens, cache hit rate, est. API cost, idle-excluded LLM/tool/wait turns, multi-agent parallelism), rankings, Skill & MCP \`invocations\` (calls & errors), and activity summary
  - \`insight_activity\` / \`activity\`: recent token activity heatmap & stacked bar buckets (\`--range today|24h|yesterday|7d|30d|all\`)
  - \`insight_sessions\` / \`sessions\`: sessions with title, status, link confidence, \`linkState\`, \`agentRole\`, health signals (\`toolErrorCount\`, \`consecutiveToolErrorMax\`, \`compactionCount\`, \`abortedCount\`, \`followUpCount\`, \`retryCount\`, \`maxChainDepth\`), est. cost, turn timing, peak Context & curve (\`sort: cost_desc | context_peak | ...\`)
  - \`insight_session_context\` / \`context <sessionId>\`: SpaceSniffer/Magpie Context breakdown (current vs peak vs cumulative input, prompts, tool defs, rules, skills, tool I/O, reasoning, compactions, Top-N truncation & error-telemetry coverage)
  - \`insight_runs\` / \`runs\`: Orca orchestration & standalone session subagent runs (\`source: 'session'\`, Codex/Pi/Agy incl. \`/swarm\` & \`invoke_subagent\`) with resolved \`meta\`, link counts, and \`failedPreflightCount\`
  - \`insight_run\` / \`run <runId>\`: compact or full read-only Run detail (coordinator identity status & multi-relay \`coordinatorLinks[]\`, coverage, \`summary.waitBreakdown\`, \`eventGraphSummary\` + optional \`includeEventGraph\` / \`--event-graph\`, per-dispatch \`linkEvidence\`/\`usageAttribution\`/\`failedPreflight\`/\`failureSummary\`, live context watermarks on \`dispatches[]\` & \`coordinatorLink\`/\`coordinatorLinks[]\`, open-gate durations, \`liveSummary\`, \`recentFlowEvents\`, optional \`extraRepoPaths\` for external Git \`codeOutput\`)
  - \`insight_retro\` / \`retro\`: universal diagnostic retrospective across \`run\`, \`session\`, or \`scope\` (5 diagnostic dimensions, \`eventGraphSummary\` & hard-fact Event Graph findings like \`ping_pong_loop\`, Pi \`cache_cliff\`, and unanswered inbox/\`failed_preflight\` blocks, request-level allocation across overlapping Runs, dynamic semantic breakdowns, Git output ROI with optional \`extraRepoPaths\`, Top-N context samples, \`format: 'json' | 'markdown'\`)
  - \`insight_requests\` / \`requests\`: cursor-paginated per-request metrics (tokens, est. cost, \`tokensPerSec\`, duration, context delta)
  - \`insight_worktree_space\` / \`space --disk\`: Git diff stats, \`source\`/\`test\`/\`doc\` change distribution, disk size & 2-level directory breakdown
  - \`insight_storage\` / \`storage\`: read-only global archive size & missing-workspace diagnostics (CLI supports \`--clean <mode>\`)
- Valid \`insight_retro\` schema examples (strict \`additionalProperties: false\` — use \`subjectType\` + \`runId\` / \`sessionId\`, never \`target\`):
  - Run: \`{"subjectType":"run","runId":"<run_id>","detail":"compact","format":"json","locale":"zh"}\`
  - Run + external repo: \`{"subjectType":"run","runId":"<run_id>","extraRepoPaths":["/abs/path/to/external-repo"],"detail":"compact","format":"json","locale":"zh"}\`
  - Session: \`{"subjectType":"session","sessionId":"<native_session_id>","detail":"full","locale":"zh"}\`
- Before writing a retrospective, call \`insight_retro\` once (with \`detail: 'full'\` when needed) and call \`insight_session_context\` on the highest-Context session(s).

### 2. Orchestration Caller Best Practices (For High-Confidence Linkage & Retro)
- Start each batch with \`orca orchestration run-create --objective "[<group>][#<workItem>] ..."\`, then pass \`--run <run_id>\` on all tasks/workers.
- Always wire DAG & attribution flags: \`--parent <task_id>\`, \`--deps '["task_a"]'\`, \`--from <handle>\`, \`--task-title\`, \`--display-name\`.
- Same-author follow-up -> \`orca orchestration send --to dispatch:<id>\` (\`followUpOf\`); failed/reassigned retry -> \`worker-start --task <id> --retry-of <id>\` (\`retryOf\`).
- Record human/decision blockers with \`orca orchestration gate-create\` so Timeline attributes human-gate wait accurately.
- Identity linkage note: exact linkage relies on live Orca hook bindings, cold-start \`endpointIncarnation\`, \`agy_sha256\`, or recorded \`orcaSessionId\`; cross-provider Codex/Pi coordinators recover via transcript \`coordinatedRunIds\` and \`orca agent show\`; historical Codex dispatches without native Orca session bindings fall back to \`heuristic\` and surface candidate counts / conflict warnings in \`linkEvidence\`.
- Optional title format: \`[<group>][#<id>][<Role>(-R<round>)?] <short title>\` (e.g. Coordinator | Implementer | Reviewer | Fixer); title/meta enrich semantics only and never override session identity.
- First line of \`--spec\`: \`<!-- meta: {"role":"implementer","stage":"verify","workItem":"#123","group":"sprint-4","round":1,"tags":["backend"]} -->\`.

### 3. Inspecting an Interrupted Orchestration Run (Read-Only)
- **Default: DO NOT auto-continue.** Only resume an earlier Run when the owner explicitly asks to continue it (e.g. "continue the previous run in this workspace" or supplies a \`run_id\`). If an interrupted Run exists and the owner did not specify, briefly mention it and ask before binding.
- **Inspect first (read-only, without changing ownership):**
  - Find candidate Runs: \`insight_runs\` (MCP) / \`node bin/orca-insighter.mjs runs --json\`.
  - Read progress, open tasks, dispatches, gates, \`eventGraphSummary\`, & live context watermarks: \`insight_run({"runId":"<run_id>","detail":"compact"})\` and \`insight_retro({"subjectType":"run","runId":"<run_id>","detail":"compact","format":"json"})\` (plus \`insight_session_context\` for high-context sessions).
- **Read-only boundary:** Insighter observes telemetry only. Whether to resume, take over, retry, follow up, or merge an interrupted Run remains strictly caller-owned outside Insighter.
- **Standalone session runs (\`source: 'session'\`, e.g. \`/swarm\`):** A new chat cannot rebind to a closed session ID; carry context forward via \`insight_retro({"subjectType":"session","sessionId":"<old_id>","detail":"full"})\`.
`
