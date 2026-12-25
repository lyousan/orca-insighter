/**
 * Canonical concise best-practice prompt for agents & orchestration coordinators
 * consuming Orca Insighter via MCP (`orca-insighter`) or CLI (`orca-insighter`).
 */
export const BEST_PRACTICE_PROMPT = `## Orca Insighter Usage & Orchestration Rules

### 1. Query Telemetry (Never Re-parse Raw Logs Manually)
- Prefer the read-only MCP server \`orca-insighter\` (10 read-only tools) or CLI \`node bin/orca-insighter.mjs <cmd> --json\`.
- Scope & window flags/params: \`scope\` (\`workspace | project | all\`), \`projectId\` / \`--project\`, and \`dateRange\` / \`--range\` (\`today | 24h | yesterday | 7d | 30d | all\`, plus \`tzOffsetMin\` / \`--tz-offset\`).
  - \`insight_catalog\` / \`catalog\`: discover Orca projects & workspaces (global registry + live worktrees + sessions)
  - \`insight_overview\` / \`overview\`: KPIs (tokens, cache hit rate, est. API cost, idle-excluded LLM/tool/wait turns, multi-agent parallelism), rankings & activity summary
  - \`insight_activity\` / \`activity\`: recent token activity heatmap & stacked bar buckets (\`--range today|24h|yesterday|7d|30d|all\`)
  - \`insight_sessions\` / \`sessions\`: sessions with title, status, link confidence, est. cost, turn timing, peak Context & curve (\`sort: cost_desc | context_peak | ...\`)
  - \`insight_session_context\` / \`context <sessionId>\`: SpaceSniffer/Magpie Context breakdown (prompts, tool defs, rules, skills, tool I/O, reasoning, compactions)
  - \`insight_runs\` / \`runs\`: Orca orchestration & standalone session subagent runs (\`source: 'session'\`) with link counts
  - \`insight_run_retro\` / \`run <runId>\`: Run summary, role/ticket retrospective, top latency bottlenecks & gates
  - \`insight_requests\` / \`requests\`: cursor-paginated per-request metrics (tokens, est. cost, \`tokensPerSec\`, duration, context delta)
  - \`insight_worktree_space\` / \`space --disk\`: Git diff stats, \`source\`/\`test\`/\`doc\` change distribution, disk size & 2-level directory breakdown
  - \`insight_storage\` / \`storage\`: read-only global archive size & missing-workspace diagnostics (CLI supports \`--clean <mode>\`)
- Before writing a Wave retrospective, call \`insight_run_retro\` once and call \`insight_session_context\` on the highest-Context session(s).

### 2. Orchestration Caller Best Practices (For 100% Exact Linkage & Retro)
- Start each wave with \`orca orchestration run-create --objective "[W<n>][#<issue>] ..."\`, then pass \`--run <run_id>\` on all tasks/workers.
- Always wire DAG & attribution flags: \`--parent <task_id>\`, \`--deps '["task_a"]'\`, \`--from <handle>\`, \`--task-title\`, \`--display-name\`.
- Same-author rework/follow-up -> \`orca orchestration send --to dispatch:<id>\` (\`followUpOf\`); failed/reassigned retry -> \`worker-start --task <id> --retry-of <id>\` (\`retryOf\`).
- Record human/decision blockers with \`orca orchestration gate-create\` so Timeline attributes Wait accurately.
- Title format: \`[W<wave>][#<issue>][<Role>(-R<round>)?] <short title>\` (Role: Coordinator | Implementer | Reviewer | Fixer).
- First line of \`--spec\`: \`<!-- meta: {"wave":4,"issue":1160,"ticket":1160,"role":"implementer","round":1,"pr":1205} -->\`.
`
