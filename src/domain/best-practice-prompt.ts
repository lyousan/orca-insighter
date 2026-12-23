/**
 * Canonical concise best-practice prompt for agents & orchestration coordinators
 * consuming Orca Insighter via MCP (`orca-insighter`) or CLI (`orca-insighter`).
 */
export const BEST_PRACTICE_PROMPT = `## Orca Insighter Usage & Orchestration Rules

### 1. Query Telemetry (Never Re-parse Raw Logs Manually)
- Prefer the read-only MCP server \`orca-insighter\` (or CLI \`node bin/orca-insighter.mjs <cmd> --json\`):
  - \`insight_overview\` / \`overview\`: KPIs (uncached input, cache read/write, output, hit rate, wall/active/wait time) & rankings
  - \`insight_sessions\` / \`sessions\`: sessions with lifecycle status, link confidence, peak Context & curve
  - \`insight_session_context\` / \`context <sessionId>\`: SpaceSniffer/Magpie Context breakdown (prompts, tool defs, rules, skills, tool I/O, reasoning, compactions)
  - \`insight_runs\` / \`runs\`: orchestration Runs with exact/inferred/unlinked counts
  - \`insight_run_retro\` / \`run <runId>\`: Run summary, role/ticket retrospective, top latency bottlenecks & gates
  - \`insight_requests\` / \`requests\`: cursor-paginated per-request metrics
  - \`insight_worktree_space\` / \`space --disk\`: Git diff face, disk size & 2-level directory breakdown
- Before writing a Wave retrospective, call \`insight_run_retro\` once and call \`insight_session_context\` on the highest-Context session(s).

### 2. Orchestration Caller Best Practices (For 100% Exact Linkage & Retro)
- Start each wave with \`orca orchestration run-create --objective "[W<n>][#<issue>] ..."\`, then pass \`--run <run_id>\` on all tasks/workers.
- Always wire DAG & attribution flags: \`--parent <task_id>\`, \`--deps '["task_a"]'\`, \`--from <handle>\`, \`--task-title\`, \`--display-name\`.
- Same-author rework/follow-up -> \`orca orchestration send --to dispatch:<id>\` (\`followUpOf\`); failed/reassigned retry -> \`worker-start --task <id> --retry-of <id>\` (\`retryOf\`).
- Record human/decision blockers with \`orca orchestration gate-create\` so Timeline attributes Wait accurately.
- Title format: \`[W<wave>][#<issue>][<Role>(-R<round>)?] <short title>\` (Role: Coordinator | Implementer | Reviewer | Fixer).
- First line of \`--spec\`: \`<!-- meta: {"wave":4,"issue":1160,"ticket":1160,"role":"implementer","round":1,"pr":1205} -->\`.
`
