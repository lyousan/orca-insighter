# Insighter for Orca

Multi-agent orchestration tree, timeline, and per-request usage insights for **Orca** across **Codex**, **Antigravity (`agy`)**, and **Pi**.

## Features

- **Right-sidebar HTML panel (`Insight`) & status bar entry** with 5 views:
  - **Overview** — Token, cache hit rate, and time KPIs with agent/model/worktree/session breakdowns.
  - **Sessions** — Session list with lifecycle status, link confidence (`exact` / `inferred` / `unlinked`), peak context, and SpaceSniffer-style context breakdown.
  - **Tree** — Orchestration hierarchy (`Run -> Task -> Dispatch`) and subagent relationships.
  - **Timeline** — Active vs. waiting/blocked timeline visualization.
  - **Requests** — Cursor-paginated per-request metrics sortable by time, tokens, duration, or context spike.
- **Worktree space inspection** — Git diff stats and optional 2-level disk usage breakdown (`du -d 2 -k`).
- **Optional Run retrospective preset** — `auto` / `bodapi` / `off` mode for Wave/Role/Ticket/PR summaries.
- **Local-first & privacy-conscious** — Streams local JSONL transcripts incrementally without storing raw conversation prose or making external network requests from the panel.
- **Built-in CLI & MCP server** (`orca-insighter` / `orca-insighter-mcp`) for querying insights from terminals or agents.

## Requirements

- Orca `>= 1.4.300`

## Installation

### From Orca CLI

```bash
orca plugin install https://github.com/lyousan/orca-insighter.git
```

Because this plugin uses `execution: "trusted-worker"` to read local agent logs and invoke read-only `orca orchestration` commands, Orca will print an approval fingerprint when installing or enabling it. Review the requested access and re-run with `--approve <fingerprint>`.

### From Orca Community Marketplace

Once indexed, search for **Insighter for Orca** (`lyousan/orca-insighter`) in Orca's plugin marketplace.

Status page: <https://onorca.dev/plugins/lyousan/orca-insighter>

## Permissions & Contributions

- **Execution tier**: `trusted-worker`
- **Capabilities**: `workspace:read`, `agent:read`, `storage:own`, `settings:own`
- **Read-only hooks** (both configured with `onError: "pass"`): `agent.launch.before`, `agent.prompt.before`
- **Events**: `workspace.created`, `workspace.removed`, `workspace.changed`, `agent.status.changed`
- **Panel**: `Insight` (`whenHidden: "keep"`)
- **Command**: `Open Insighter for Orca`
- **Status bar item**: `Insight`
- **MCP server**: `orca-insighter` (`node bin/orca-insighter-mcp.mjs`)

## Settings

| Key | Type | Default | Range | Description |
| --- | --- | --- | --- | --- |
| `historyDays` | integer | `14` | `1–365` | Default history window in days |
| `spacePollIntervalSec` | integer | `60` | `15–3600` | Workspace diff & disk poll interval in seconds |

## MCP Tools

The bundled stdio MCP server (`orca-insighter`) exposes:

- `insight_overview`
- `insight_sessions`
- `insight_session_context`
- `insight_runs`
- `insight_run_retro`
- `insight_requests`
- `insight_worktree_space`

## CLI Usage

```bash
node bin/orca-insighter.mjs help
node bin/orca-insighter.mjs status
node bin/orca-insighter.mjs overview --scope workspace
node bin/orca-insighter.mjs sessions --limit 20
node bin/orca-insighter.mjs context <sessionId>
node bin/orca-insighter.mjs runs
node bin/orca-insighter.mjs run <runId>
node bin/orca-insighter.mjs requests --sort tokens_desc --limit 20
node bin/orca-insighter.mjs space --disk
```

## Development

```bash
npm run validate   # orca plugin validate .
npm run check      # orca plugin check .
npm run test       # orca plugin test .
npm run types      # orca plugin types .
```

## License

[MIT](LICENSE)
