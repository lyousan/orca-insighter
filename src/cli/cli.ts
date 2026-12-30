/**
 * Standalone CLI for Orca Insighter (`bin/orca-insighter.mjs`).
 * Supports `--json` (machine-readable) and compact human/agent text summaries.
 */
import { spawn } from 'node:child_process'
import { normalizeDateRangePreset } from '../domain/activity'
import { BEST_PRACTICE_PROMPT } from '../domain/best-practice-prompt'
import { formatTokensCompact } from '../domain/metrics'
import { formatUsdCompact } from '../domain/pricing'
import type { AgentProvider, LinkConfidence, SessionStatus } from '../domain/model'
import type {
  DateRangePreset,
  OverviewScope,
  RequestsSort,
  RetroDetailLevel,
  RetroSubjectType,
  SessionsSort,
  StorageCleanupMode,
  WebServerInfoResponse,
} from '../protocol'
import { InsighterWebServer } from '../web/server'
import { OrcaCliCollector, type OpenBrowserTabResult } from '../worker/collectors/orca-cli'
import { InsighterService } from './runtime'

const VALID_PROVIDERS = ['codex', 'agy', 'pi'] as const
const VALID_STATUSES = ['active', 'waiting', 'completed', 'error'] as const
const VALID_CONFS = ['exact', 'inferred', 'unlinked'] as const
const VALID_SCOPES = ['workspace', 'project', 'all'] as const
const VALID_CLEANUP_MODES = ['all', 'older_than_7d', 'older_than_30d', 'missing_workspaces'] as const

const HELP_TEXT = `Orca Insighter CLI

Usage: orca-insighter <command> [args] [options]

Commands:
  status                    Index health, Node runtime, sqliteMode, and RSS
  catalog                   Discover Orca projects and workspaces (registry + live + logs)
  overview                  Tokens/cache/cost/turn/parallelism KPIs, rankings & activity summary
  activity                  Token activity heatmap & stacked bar buckets for a date range
  sessions                  Sessions list with title, status, cost, turn timing & peak Context
  context <sessionId>       SpaceSniffer/Magpie Context breakdown for one session
  runs                      Orchestration & standalone session subagent runs with link counts
  run <runId>               Run summary, dispatches & gates (compact by default; --full or --detail full for Tree/Timeline/EventGraph; --event-graph for EventGraph)
  retro [target]            Universal diagnostic retrospective (run_*/session:*/<sessionId>/scope)
  requests                  Paginated per-request usage metrics (cost, tokensPerSec, context delta)
  space                     Git diff stats, source/test/doc breakdown & optional 2-level disk breakdown
  storage                   Global archive size & missing-workspace stats (supports --clean <mode>)
  web                       Launch the local standalone widescreen web dashboard (127.0.0.1 only)
  prompt                    Print the recommended agent/coordinator best-practice prompt
  help                      Show this help message

Common Options:
  --json                    Emit machine-readable JSON
  --scope <workspace|project|all>  Query scope (default: workspace when cwd is known)
  --project <id|name>       Filter Orca project ID or name (implies --scope project)
  --workspace <path>        Override workspace path (default: cwd)
  --extra-repo <path>       Include external Git repo path for run/retro codeOutput (repeatable)
  --extra-repos <csv>       Comma-separated external Git repo paths for run/retro (alias: --extra-repo-paths)
  --range <preset>          Date range: today|24h|yesterday|7d|30d|all
  --tz-offset <min>         Local timezone offset minutes (JS getTimezoneOffset convention)
  --days <n>                History window in days (default: 14)
  --agents <csv>            Filter providers: codex,agy,pi
  --statuses <csv>          Filter session statuses: active,waiting,completed,error
  --confidences <csv>       Filter link confidences: exact,inferred,unlinked
  --model <name>            Filter model name
  --worktree <path>         Filter child worktree path
  --session <id>            Filter single session ID
  --sessions <csv>          Filter multiple session IDs for requests
  --sort <mode>             Sort key (sessions: time_desc|tokens_desc|cost_desc|context_peak|requests_desc; requests: time_desc|tokens_desc|cost_desc|duration_desc|context_spike)
  --limit <n>               Max items to return
  --cursor <token>          Pagination cursor for requests
  --provider <p>            Hint provider for context command (codex|agy|pi)
  --type <t>                Retro subject type: run|session|scope
  --run <id>                Target run ID for retro command
  --format <fmt>            Retro output format: text|json|markdown
  --detail <level>          Detail tier for run or retro: compact|full
  --agent-prompt            Prepend external Agent handoff prompt in retro markdown
  --lang <zh|en>            Retro output locale (default: zh)
  --full                    Include full Tree, Timeline & EventGraph for run command
  --event-graph             Include full EventGraph payload for run command
  --disk                    Run du -d 2 -k for space command
  --clean <mode>            Clean archive (storage only): all|older_than_7d|older_than_30d|missing_workspaces
  --global-dir <path|none>  Override ~/.orca-insighter archive directory (use "none" to disable)
  --port <n>                Bind port for web command (default: 0 ephemeral)
  --no-open                 Do not automatically open the browser for web command
  --orca                    Open standalone page directly inside Orca's embedded browser tab
  --target <orca|external>  Open target for web command (default: external, or orca with --orca)
  --host <addr>             Host for web command (only 127.0.0.1 / localhost permitted)
  --force                   Bypass caches and re-read
`

interface ParsedArgs {
  positionals: string[]
  flags: Map<string, string | boolean>
  multiFlags: Map<string, string[]>
}

const REPEATABLE_FLAGS = new Set(['extra-repo', 'extra-repos', 'extra-repo-paths'])

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string | boolean>()
  const multiFlags = new Map<string, string[]>()
  const boolFlags = new Set(['json', 'disk', 'full', 'event-graph', 'force', 'help', 'h', 'agent-prompt', 'no-open', 'orca'])

  const recordFlag = (key: string, value: string | boolean) => {
    flags.set(key, value)
    if (typeof value === 'string' && REPEATABLE_FLAGS.has(key)) {
      let arr = multiFlags.get(key)
      if (!arr) {
        arr = []
        multiFlags.set(key, arr)
      }
      arr.push(value)
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (token === '-h') {
      flags.set('help', true)
      continue
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq > 0) {
        recordFlag(token.slice(2, eq), token.slice(eq + 1))
        continue
      }
      const key = token.slice(2)
      if (boolFlags.has(key)) {
        flags.set(key, true)
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        recordFlag(key, argv[++i])
      } else {
        flags.set(key, true)
      }
      continue
    }
    positionals.push(token)
  }
  return { positionals, flags, multiFlags }
}

function getExtraRepoPaths(
  flags: Map<string, string | boolean>,
  multiFlags?: Map<string, string[]>
): string[] | undefined {
  const out: string[] = []
  const singleValues = multiFlags?.get('extra-repo')
  if (singleValues) {
    for (const v of singleValues) {
      const trimmed = v.trim()
      if (trimmed) out.push(trimmed)
    }
  } else {
    const v = getStr(flags, 'extra-repo')
    if (v) out.push(v)
  }
  for (const key of ['extra-repos', 'extra-repo-paths']) {
    const csvValues = multiFlags?.get(key)
    const rawList = csvValues ?? (getStr(flags, key) ? [getStr(flags, key)!] : [])
    for (const raw of rawList) {
      for (const item of raw.split(',')) {
        const trimmed = item.trim()
        if (trimmed) out.push(trimmed)
      }
    }
  }
  return out.length > 0 ? out : undefined
}

function getStr(flags: Map<string, string | boolean>, key: string): string | undefined {
  const v = flags.get(key)
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function getInt(flags: Map<string, string | boolean>, key: string): number | undefined {
  const s = getStr(flags, key)
  if (!s) return undefined
  const n = Number(s)
  return Number.isFinite(n) ? Math.round(n) : undefined
}

function getCsvEnum<T extends string>(
  flags: Map<string, string | boolean>,
  key: string,
  allowed: readonly T[]
): T[] | undefined {
  const s = getStr(flags, key)
  if (!s) return undefined
  const out = s
    .split(',')
    .map((x) => x.trim())
    .filter((x): x is T => allowed.includes(x as T))
  return out.length > 0 ? out : undefined
}

function fmtBytesCompact(bytes: number | null): string {
  if (bytes === null) return '—'
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(2)} GB`
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(0)} KB`
  return `${bytes} B`
}

function fmtDur(ms: number): string {
  if (ms <= 0) return '0s'
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m${sec % 60 ? `${sec % 60}s` : ''}`
  const hr = Math.floor(min / 60)
  return `${hr}h${min % 60 ? `${min % 60}m` : ''}`
}

function openUrlInDefaultBrowser(url: string): void {
  try {
    let cmd: string
    let args: string[]
    if (process.platform === 'darwin') {
      cmd = 'open'
      args = [url]
    } else if (process.platform === 'win32') {
      cmd = 'cmd'
      args = ['/c', 'start', '', url]
    } else {
      cmd = 'xdg-open'
      args = [url]
    }
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    child.on('error', () => {
      // Non-fatal: URL is already printed to stdout
    })
    child.unref()
  } catch {
    // Non-fatal
  }
}

export async function runCli(
  argv: readonly string[],
  opts?: {
    service?: InsighterService
    cwd?: string
    signal?: AbortSignal
    stdoutWrite?: (chunk: string) => void
    openBrowser?: (url: string) => void
    openOrcaTab?: (url: string, originPrefix: string) => Promise<OpenBrowserTabResult>
    webPollIntervalMs?: number
  }
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const parsed = parseArgs(argv)
  const cmd = parsed.positionals[0] || 'help'
  const asJson = parsed.flags.get('json') === true

  if (cmd === 'help' || parsed.flags.get('help') === true) {
    return { exitCode: 0, stdout: HELP_TEXT, stderr: '' }
  }
  if (cmd === 'prompt') {
    return { exitCode: 0, stdout: BEST_PRACTICE_PROMPT, stderr: '' }
  }

  const scopeRaw = getStr(parsed.flags, 'scope')
  if (scopeRaw && !VALID_SCOPES.includes(scopeRaw as OverviewScope)) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Invalid --scope "${scopeRaw}". Expected one of: ${VALID_SCOPES.join(', ')}\n`,
    }
  }
  const projectId = getStr(parsed.flags, 'project')
  const scope: OverviewScope | undefined = scopeRaw
    ? (scopeRaw as OverviewScope)
    : projectId
      ? 'project'
      : undefined

  const rangeRaw = getStr(parsed.flags, 'range')
  let dateRange: DateRangePreset | undefined
  if (rangeRaw) {
    const parsedRange = normalizeDateRangePreset(rangeRaw)
    if (!parsedRange) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Invalid --range "${rangeRaw}". Expected one of: today, 24h, yesterday, 7d, 30d, all\n`,
      }
    }
    dateRange = parsedRange
  }
  const tzOffsetMin = getInt(parsed.flags, 'tz-offset')
  const workspacePath = getStr(parsed.flags, 'workspace')
  const extraRepoPaths = getExtraRepoPaths(parsed.flags, parsed.multiFlags)
  const days = getInt(parsed.flags, 'days')
  const globalDirRaw = getStr(parsed.flags, 'global-dir')

  let cachedService: InsighterService | null = opts?.service ?? null
  const getService = (): InsighterService => {
    if (!cachedService) {
      cachedService = new InsighterService({
        defaultWorkspacePath: opts?.cwd ?? process.cwd(),
        refreshTtlMs: 0,
        ...(globalDirRaw ? { globalDataDir: globalDirRaw === 'none' ? null : globalDirRaw } : {}),
      })
    }
    return cachedService
  }

  const emit = (data: unknown, textFn: () => string) => ({
    exitCode: 0,
    stdout: asJson ? JSON.stringify(data, null, 2) + '\n' : textFn() + '\n',
    stderr: '',
  })

  try {
    if (cmd === 'web') {
      const hostRaw = getStr(parsed.flags, 'host')
      if (hostRaw) {
        const normHost = hostRaw.toLowerCase()
        if (normHost !== '127.0.0.1' && normHost !== 'localhost') {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `Invalid --host "${hostRaw}". For security, the standalone web server only binds to 127.0.0.1.\n`,
          }
        }
      }
      const portRaw = getStr(parsed.flags, 'port')
      let port = 0
      if (portRaw !== undefined) {
        const parsedPort = Number(portRaw)
        if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `Invalid --port "${portRaw}". Expected an integer between 0 and 65535.\n`,
          }
        }
        port = parsedPort
      }

      const targetRaw = getStr(parsed.flags, 'target')
      if (targetRaw && targetRaw !== 'orca' && targetRaw !== 'external') {
        return {
          exitCode: 1,
          stdout: '',
          stderr: `Invalid --target "${targetRaw}". Expected one of: orca, external\n`,
        }
      }
      const openTarget: 'orca' | 'external' = targetRaw
        ? (targetRaw as 'orca' | 'external')
        : parsed.flags.get('orca') === true
          ? 'orca'
          : 'external'

      const webService =
        opts?.service ??
        new InsighterService({
          defaultWorkspacePath: workspacePath ?? opts?.cwd ?? process.cwd(),
          defaultHistoryDays: days,
          refreshTtlMs: 5_000,
          ...(globalDirRaw ? { globalDataDir: globalDirRaw === 'none' ? null : globalDirRaw } : {}),
        })

      let webServer: InsighterWebServer | null = null
      const getWebStatus = (): WebServerInfoResponse =>
        webServer
          ? webServer.getStatus()
          : { running: false, url: null, port: null, startedAt: null, mode: 'cli' }

      const dispatcher = webService.createRpcDispatcher({ getWebStatus })
      webServer = new InsighterWebServer({
        dispatcher,
        mode: 'cli',
        port,
      })

      const info = await webServer.start()
      let pollTimer: ReturnType<typeof setInterval> | null = null
      try {
        const writeOut = opts?.stdoutWrite ?? ((chunk: string) => process.stdout.write(chunk))
        if (asJson) {
          writeOut(JSON.stringify(info, null, 2) + '\n')
        } else {
          writeOut(
            `Orca Insighter standalone page running (127.0.0.1 only)\n` +
              `URL: ${info.url}\n` +
              `Press Ctrl+C to stop.\n`
          )
        }

        const noOpen = parsed.flags.get('no-open') === true
        if (!noOpen && info.url) {
          if (openTarget === 'orca') {
            const originPrefix = info.port ? `http://127.0.0.1:${info.port}/` : info.url
            const openOrca =
              opts?.openOrcaTab ??
              ((url: string, prefix: string) =>
                new OrcaCliCollector().openBrowserTab(url, {
                  worktree: workspacePath ?? null,
                  originPrefix: prefix,
                }))
            const tabRes = await openOrca(info.url, originPrefix)
            if (!tabRes.ok) {
              const opener = opts?.openBrowser ?? openUrlInDefaultBrowser
              opener(info.url)
            }
          } else {
            const opener = opts?.openBrowser ?? openUrlInDefaultBrowser
            opener(info.url)
          }
        }

        const pollMs = opts?.webPollIntervalMs ?? 15_000
        let pollInFlight = false
        pollTimer =
          pollMs > 0
            ? setInterval(() => {
                if (pollInFlight) return
                pollInFlight = true
                void webService
                  .pollForUpdates()
                  .catch(() => {})
                  .finally(() => {
                    pollInFlight = false
                  })
              }, pollMs)
            : null
        if (pollTimer && typeof pollTimer.unref === 'function') {
          pollTimer.unref()
        }

        await new Promise<void>((resolve) => {
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            process.removeListener('SIGINT', onSignal)
            process.removeListener('SIGTERM', onSignal)
            opts?.signal?.removeEventListener('abort', onSignal)
            resolve()
          }
          const onSignal = () => finish()
          if (opts?.signal?.aborted) {
            finish()
            return
          }
          process.once('SIGINT', onSignal)
          process.once('SIGTERM', onSignal)
          opts?.signal?.addEventListener('abort', onSignal, { once: true })
        })
      } finally {
        if (pollTimer) {
          clearInterval(pollTimer)
        }
        await webServer.stop()
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const service = getService()
    switch (cmd) {
      case 'status': {
        const res = await service.getStatus(days)
        return emit(
          res,
          () =>
            `Orca Insighter v${res.version} (node ${res.workerNode}, sqlite=${res.sqliteMode})\n` +
            `Workspace: ${res.activeWorkspacePath ?? 'none'} | Window: ${res.historyDays}d\n` +
            `Indexed: ${res.indexedFiles} files, ${res.indexedSessions} sessions, ${res.indexedRequests} requests (errors=${res.parseErrors}, rss=${res.rssMb}MB)`
        )
      }
      case 'catalog': {
        const res = await service.getCatalog({ force: parsed.flags.get('force') === true, days })
        return emit(res, () => {
          const lines = [
            `Catalog: ${res.projects.length} projects, ${res.workspaces.length} workspaces (activeProject=${res.activeProjectId ?? '—'}, activeWorkspace=${res.activeWorkspacePath ?? '—'})`,
          ]
          if (res.projects.length > 0) {
            lines.push('  Projects:')
            for (const p of res.projects.slice(0, 15)) {
              lines.push(`    - ${p.id} (${p.name}, kind=${p.kind}, ws=${p.workspaceCount})`)
            }
          }
          if (res.workspaces.length > 0) {
            lines.push('  Workspaces:')
            for (const w of res.workspaces.slice(0, 20)) {
              const mark = w.isActive ? '*' : ' '
              lines.push(`   ${mark} [${w.projectId}] ${w.name} (${w.kind}) ${w.path}`)
            }
          }
          return lines.join('\n')
        })
      }
      case 'overview': {
        const res = await service.getOverview({
          scope,
          projectId,
          workspacePath,
          dateRange,
          tzOffsetMin,
          days,
          agents: getCsvEnum<AgentProvider>(parsed.flags, 'agents', VALID_PROVIDERS),
          model: getStr(parsed.flags, 'model') ?? null,
          worktree: getStr(parsed.flags, 'worktree') ?? null,
          sessionId: getStr(parsed.flags, 'session') ?? null,
        })
        return emit(res, () => {
          const k = res.kpis
          const hit = k.cacheHitRate === null ? '—' : `${(k.cacheHitRate * 100).toFixed(1)}%`
          const costStr = k.estimatedCostUsd !== null ? `~${formatUsdCompact(k.estimatedCostUsd)}` : '—'
          const paraStr = k.parallelismRatio !== null ? `${k.parallelismRatio.toFixed(2)}x` : '—'
          const windowLabel = res.dateRange ?? `${res.historyDays}d`
          const scopeLabel = res.scope === 'project' && res.selectedProjectId ? `project:${res.selectedProjectId}` : res.scope
          const topAgents = res.rankings.agent
            .map((r) => {
              const rc = r.estimatedCostUsd !== null ? ` (~${formatUsdCompact(r.estimatedCostUsd)})` : ''
              return `${r.label}: ${formatTokensCompact(r.tokens)}${rc} (${r.sharePct}%)`
            })
            .join(' | ')
          const lines = [
            `Overview (${scopeLabel}, ${windowLabel}): ${formatTokensCompact(k.totalTokens)} tok | est ${costStr} | cache ${hit}`,
            `  in=${formatTokensCompact(k.inputTokens)} cacheR=${formatTokensCompact(k.cacheReadTokens)} cacheW=${formatTokensCompact(k.cacheWriteTokens)} out=${formatTokensCompact(k.outputTokens)}`,
            `  ${k.sessionCount} sessions · ${k.requestCount} requests · ${k.turnCount} turns · llm=${fmtDur(k.llmMs)} tool=${fmtDur(k.toolMs)} wait=${fmtDur(k.inTurnWaitMs)} (idle excluded=${fmtDur(k.idleMs)})`,
            `  parallelism: work=${fmtDur(k.agentWorkMs)} effWall=${fmtDur(k.effectiveWallMs)} ratio=${paraStr} maxConc=${k.maxConcurrency}`,
            topAgents ? `  Agents: ${topAgents}` : '  Agents: none',
          ]
          if (res.activity) {
            const a = res.activity
            const actCost = a.estimatedCostUsd !== null ? ` ~${formatUsdCompact(a.estimatedCostUsd)}` : ''
            lines.push(
              `  Activity (${a.range}): ${formatTokensCompact(a.totalTokens)} tok${actCost} · peak=${formatTokensCompact(a.peakBucketTokens)} · activeBuckets=${a.activeBuckets} · reqs=${a.totalRequests}`
            )
          }
          if (res.invocations && (res.invocations.totalSkillCalls > 0 || res.invocations.totalMcpCalls > 0)) {
            const inv = res.invocations
            if (inv.totalSkillCalls > 0) {
              const topSkills = inv.skills
                .slice(0, 5)
                .map((s) => `${s.name}(${s.calls})`)
                .join(', ')
              lines.push(`  Skills (${inv.totalSkillCalls} calls, ${inv.uniqueSkills} unique): ${topSkills}`)
            }
            if (inv.totalMcpCalls > 0) {
              const topServers = inv.mcpServers
                .slice(0, 5)
                .map((s) => `${s.server}(${s.calls}${s.errors > 0 ? `, ${s.errors} err` : ''})`)
                .join(', ')
              lines.push(
                `  MCP (${inv.totalMcpCalls} calls, ${inv.uniqueMcpServers} servers, ${inv.uniqueMcpTools} tools${inv.totalMcpErrors > 0 ? `, ${inv.totalMcpErrors} err` : ''}): ${topServers}`
              )
            }
          }
          return lines.join('\n')
        })
      }
      case 'activity': {
        const res = await service.getTokenActivity({
          scope,
          projectId,
          workspacePath,
          range: dateRange ?? '7d',
          tzOffsetMin,
          days,
          agents: getCsvEnum<AgentProvider>(parsed.flags, 'agents', VALID_PROVIDERS),
          model: getStr(parsed.flags, 'model') ?? null,
          worktree: getStr(parsed.flags, 'worktree') ?? null,
          sessionId: getStr(parsed.flags, 'session') ?? null,
        })
        return emit(res, () => {
          const costStr = res.estimatedCostUsd !== null ? ` ~${formatUsdCompact(res.estimatedCostUsd)}` : ''
          const lines = [
            `Activity (${res.range}, bar=${res.barGranularity}, heatmap=${res.heatmapGranularity}): ${formatTokensCompact(res.totalTokens)} tok${costStr} · peakBar=${formatTokensCompact(res.peakBarTokens)} · active=${res.activeBuckets} · reqs=${res.totalRequests}`,
          ]
          const nonZero = res.barBuckets.filter((b) => b.totalTokens > 0).slice(-10)
          for (const b of nonZero) {
            const bc = b.estimatedCostUsd !== null ? ` ~${formatUsdCompact(b.estimatedCostUsd)}` : ''
            lines.push(`  - ${b.label}: ${formatTokensCompact(b.totalTokens)}${bc} (${b.requests}r)`)
          }
          return lines.join('\n')
        })
      }
      case 'sessions': {
        const res = await service.getSessions({
          scope,
          projectId,
          workspacePath,
          dateRange,
          tzOffsetMin,
          days,
          agents: getCsvEnum<AgentProvider>(parsed.flags, 'agents', VALID_PROVIDERS),
          statuses: getCsvEnum<SessionStatus>(parsed.flags, 'statuses', VALID_STATUSES),
          confidences: getCsvEnum<LinkConfidence>(parsed.flags, 'confidences', VALID_CONFS),
          model: getStr(parsed.flags, 'model') ?? null,
          worktree: getStr(parsed.flags, 'worktree') ?? null,
          sort: getStr(parsed.flags, 'sort') as SessionsSort | undefined,
          limit: getInt(parsed.flags, 'limit'),
        })
        return emit(res, () => {
          const srcSuffix =
            res.linkCoverage && res.linkCoverage.orcaSourceStatus !== 'available'
              ? ` | source=${res.linkCoverage.orcaSourceStatus}`
              : ''
          const lines = [
            `Sessions (${res.totalMatched} matched | active=${res.statusCounts.active} waiting=${res.statusCounts.waiting} completed=${res.statusCounts.completed} error=${res.statusCounts.error}${srcSuffix})`,
          ]
          for (const s of res.items.slice(0, 15)) {
            const ctx = s.peakContextUsed !== null ? `ctx=${formatTokensCompact(s.peakContextUsed)}` : 'ctx=—'
            const cost = s.estimatedCostUsd !== null ? ` ~${formatUsdCompact(s.estimatedCostUsd)}` : ''
            const healthParts: string[] = []
            if (s.agentRole) healthParts.push(`role=${s.agentRole}`)
            if (s.toolErrorCount) healthParts.push(`err=${s.toolErrorCount}`)
            if (s.compactionCount) healthParts.push(`compact=${s.compactionCount}`)
            if (s.abortedCount) healthParts.push(`abort=${s.abortedCount}`)
            const followUp = s.followUpCount ?? s.reworkCount
            if (followUp) healthParts.push(`followUp=${followUp}`)
            if (s.retryCount) healthParts.push(`retry=${s.retryCount}`)
            if (s.maxChainDepth) healthParts.push(`depth=${s.maxChainDepth}`)
            const healthSuffix = healthParts.length > 0 ? ` [${healthParts.join(' ')}]` : ''
            const titleSuffix = s.title ? ` "${s.title}"` : ''
            lines.push(
              `  [${s.status}] ${s.provider} ${s.sessionId.slice(0, 8)} ${s.primaryModel ?? '—'} · ${formatTokensCompact(s.totalTokens)}${cost} · ${ctx} · ${s.requestCount}r/${s.turnCount}t · ${s.linkState ?? s.confidence}${healthSuffix}${titleSuffix}`
            )
          }
          return lines.join('\n')
        })
      }
      case 'context': {
        const sessionId = parsed.positionals[1]
        if (!sessionId) {
          return { exitCode: 1, stdout: '', stderr: 'Missing <sessionId>. Usage: orca-insighter context <sessionId>\n' }
        }
        const provRaw = getStr(parsed.flags, 'provider')
        const provider =
          provRaw === 'codex' || provRaw === 'agy' || provRaw === 'pi' ? provRaw : undefined
        const res = await service.getSessionContext({ sessionId, provider, days })
        return emit(res, () => {
          const ref = res.referenceContextUsed !== null ? formatTokensCompact(res.referenceContextUsed) : formatTokensCompact(res.totalEstimatedTokens)
          const extraCtx: string[] = []
          if (res.peakContextUsed !== null && res.peakContextUsed !== res.referenceContextUsed) {
            extraCtx.push(`peak=${formatTokensCompact(res.peakContextUsed)}`)
          }
          if (typeof res.cumulativeInputTokens === 'number' && res.cumulativeInputTokens > 0) {
            extraCtx.push(`cumIn=${formatTokensCompact(res.cumulativeInputTokens)}`)
          }
          const extraCtxSuffix = extraCtx.length > 0 ? ` (${extraCtx.join(', ')})` : ''
          const lines = [
            `Context (${res.provider} ${res.sessionId.slice(0, 8)}): ${ref}${res.contextWindow ? ` / ${formatTokensCompact(res.contextWindow)}` : ''}${extraCtxSuffix} | compactions=${res.compactionCount}`,
          ]
          for (const c of res.categories) {
            lines.push(`  - ${c.label}: ${formatTokensCompact(c.tokens)} (${c.sharePct}%)`)
          }
          if (res.topTools.length > 0) {
            const moreTools =
              res.topToolsTruncated && typeof res.totalToolsObserved === 'number' && res.totalToolsObserved > res.topTools.length
                ? ` (+${res.totalToolsObserved - res.topTools.length} more)`
                : ''
            lines.push(`  Tools: ${res.topTools.map((t) => `${t.name}(${t.sharePct}%)`).join(', ')}${moreTools}`)
          }
          if (res.loadedSkills.length > 0) {
            lines.push(`  Skills: ${res.loadedSkills.join(', ')}`)
          }
          lines.push(`  Note: ${res.note}`)
          return lines.join('\n')
        })
      }
      case 'runs': {
        const res = await service.getRuns({
          scope,
          projectId,
          workspacePath,
          dateRange,
          tzOffsetMin,
          limit: getInt(parsed.flags, 'limit'),
          force: parsed.flags.get('force') === true,
          days,
        })
        return emit(res, () => {
          const lines = [`Runs (${res.runs.length} / ${res.totalRunsCount}, scope=${res.scope})`]
          for (const r of res.runs.slice(0, 15)) {
            const srcBadge = r.source === 'session' ? '[session] ' : ''
            const sub = r.subagentCount ? ` subagents=${r.subagentCount}` : ''
            const pf = r.failedPreflightCount && r.failedPreflightCount > 0 ? `, failedPreflight=${r.failedPreflightCount}` : ''
            lines.push(
              `  ${srcBadge}${r.runId} · ${r.objective} · workers=${r.workerCount}${sub} (exact=${r.exactCount}, inferred=${r.inferredCount}, unlinked=${r.unlinkedCount}${pf})`
            )
          }
          return lines.join('\n')
        })
      }
      case 'run': {
        const runId = parsed.positionals[1]
        if (!runId) {
          return { exitCode: 1, stdout: '', stderr: 'Missing <runId>. Usage: orca-insighter run <runId>\n' }
        }
        const res = await service.getRunDetail({
          runId,
          detail: parsed.flags.get('full') === true || getStr(parsed.flags, 'detail') === 'full' ? 'full' : 'compact',
          includeEventGraph: parsed.flags.get('event-graph') === true ? true : undefined,
          confidences: getCsvEnum<LinkConfidence>(parsed.flags, 'confidences', VALID_CONFS),
          extraRepoPaths,
          force: parsed.flags.get('force') === true,
          days,
        })
        return emit(res, () => {
          const s = res.summary
          const metaTags: string[] = []
          if (res.run.provider) metaTags.push(res.run.provider)
          if (res.run.meta?.role) metaTags.push(res.run.meta.role)
          const metaSuffix = metaTags.length > 0 ? ` [${metaTags.join('/')}]` : ''
          const lines = [
            `Run ${res.run.runId}${metaSuffix}: ${res.run.objective}`,
            `  tasks=${s.taskCount} dispatches=${s.dispatchCount} subagents=${s.subagentCount} tokens=${formatTokensCompact(s.tokens)} wall=${fmtDur(s.wallMs)} active=${fmtDur(s.activeMs)} wait=${fmtDur(s.waitMs)}`,
            `  links(dispatch): exact=${s.exactCount} inferred=${s.inferredCount} unlinked=${s.unlinkedCount}${s.failedPreflightCount && s.failedPreflightCount > 0 ? ` failedPreflight=${s.failedPreflightCount}` : ''} | followUp=${s.followUpCount} retry=${s.retryCount} maxDepth=${s.maxChainDepth ?? 0} gates=${s.gateCount} | source=${res.coverage.orcaSourceStatus}`,
          ]
          if (res.run.coordinatorLink) {
            const cl = res.run.coordinatorLink
            const relaySuffix =
              res.run.coordinatorLinks && res.run.coordinatorLinks.length > 1
                ? ` relay=${res.run.coordinatorLinks.length}[${res.run.coordinatorLinks.map((c) => c.sessionId?.slice(0, 12) ?? 'none').join(',')}]`
                : ''
            lines.push(
              `  coordinator: status=${cl.status} confidence=${cl.confidence} source=${cl.linkSource}${cl.sessionId ? ` session=${cl.sessionId.slice(0, 12)}` : ''}${relaySuffix}${cl.missingReason ? ` reason=${cl.missingReason}` : ''}`
            )
          }
          const openGates = (res.gates ?? []).filter((g) => g.isOpen)
          if (openGates.length > 0) {
            const gateSummary = openGates
              .slice(0, 3)
              .map((g) => `${g.title}(${g.openDurationMs != null ? fmtDur(g.openDurationMs) : '—'})`)
              .join(', ')
            lines.push(`  openGates (${openGates.length}): ${gateSummary}`)
          }
          if (res.liveSummary) {
            const lv = res.liveSummary
            lines.push(`  live: working=${lv.working} waiting=${lv.waiting} parked=${lv.parked} done=${lv.done} error=${lv.error}`)
          }
          if (res.eventGraphSummary) {
            const eg = res.eventGraphSummary
            const infTag = eg.criticalPath.hasInferredSegments ? ' (inferred)' : ''
            lines.push(
              `  eventGraph: nodes=${eg.nodeCount} edges=${eg.edgeCount} loops=${eg.loopCount} flagged=${eg.flaggedNodeCount} cp=${fmtDur(eg.criticalPath.totalDurationMs)}${infTag} inbox=${eg.coverage.inboxAvailable}`
            )
          }
          if (res.codeOutput) {
            const c = res.codeOutput
            lines.push(`  code: files=${c.filesChanged} (+${c.insertions}/-${c.deletions}) commits=${c.commitsCount} [${c.attribution}]`)
          }
          return lines.join('\n')
        })
      }
      case 'retro': {
        const target = parsed.positionals[1]
        const typeRaw = getStr(parsed.flags, 'type')
        const explicitRun = getStr(parsed.flags, 'run')
        const explicitSession = getStr(parsed.flags, 'session')
        let subjectType: RetroSubjectType | undefined =
          typeRaw === 'run' || typeRaw === 'session' || typeRaw === 'scope' ? typeRaw : undefined
        let runId: string | null = explicitRun ?? null
        let sessionId: string | null = explicitSession ?? null
        if (!subjectType) {
          if (runId) subjectType = 'run'
          else if (sessionId) subjectType = 'session'
          else if (target) {
            if (target.startsWith('run_') || target.startsWith('session:')) {
              subjectType = 'run'
              runId = target
            } else {
              subjectType = 'session'
              sessionId = target
            }
          } else {
            subjectType = 'scope'
          }
        } else if (target) {
          if (subjectType === 'run' && !runId) runId = target
          if (subjectType === 'session' && !sessionId) sessionId = target
        }

        const fmtRaw = getStr(parsed.flags, 'format')
        const outputFmt: 'text' | 'json' | 'markdown' = asJson || fmtRaw === 'json'
          ? 'json'
          : fmtRaw === 'markdown' || fmtRaw === 'md'
            ? 'markdown'
            : 'text'
        const detRaw = getStr(parsed.flags, 'detail')
        const detail: RetroDetailLevel = detRaw === 'full' ? 'full' : 'compact'
        const langRaw = getStr(parsed.flags, 'lang')
        const locale: 'zh' | 'en' = langRaw === 'en' ? 'en' : 'zh'
        const report = await service.getRetro({
          subjectType,
          runId,
          sessionId,
          scope,
          projectId,
          workspacePath,
          extraRepoPaths,
          dateRange,
          tzOffsetMin,
          days,
          agents: getCsvEnum<AgentProvider>(parsed.flags, 'agents', VALID_PROVIDERS),
          confidences: getCsvEnum<LinkConfidence>(parsed.flags, 'confidences', VALID_CONFS),
          detail,
          includeMarkdown: outputFmt === 'markdown',
          includeAgentPrompt: parsed.flags.get('agent-prompt') === true,
          locale,
          force: parsed.flags.get('force') === true,
        })
        if (outputFmt === 'json') {
          return { exitCode: 0, stdout: JSON.stringify(report, null, 2) + '\n', stderr: '' }
        }
        if (outputFmt === 'markdown') {
          return { exitCode: 0, stdout: report.markdown ?? '', stderr: '' }
        }
        const f = report.facts
        const c = report.codeOutput
        const lines = [
          `Retro [${report.subject.type}] ${report.subject.label}`,
          `  tokens=${formatTokensCompact(f.totalTokens)} cost=${f.estimatedCostUsd !== null ? formatUsdCompact(f.estimatedCostUsd) : '—'} cache=${f.cacheHitRate !== null ? `${(f.cacheHitRate * 100).toFixed(1)}%` : '—'} wall=${fmtDur(f.wallMs)} wait=${f.waitRatioPct !== null ? `${f.waitRatioPct.toFixed(1)}%` : '—'}`,
          `  links(${report.subject.linkUnit ?? 'session'}): exact=${report.subject.linkCounts.exact} inferred=${report.subject.linkCounts.inferred} unlinked=${report.subject.linkCounts.unlinked}${report.subject.linkCounts.failedPreflight && report.subject.linkCounts.failedPreflight > 0 ? ` failedPreflight=${report.subject.linkCounts.failedPreflight}` : ''} | followUp=${f.followUpCount} retry=${f.retryCount} depth=${f.maxChainDepth ?? 0} toolErr=${f.toolErrorCount} compact=${f.compactionCount}${report.subject.linkCoverage ? ` | source=${report.subject.linkCoverage.orcaSourceStatus}` : ''}`,
        ]
        if (report.subject.coordinatorLink) {
          const cl = report.subject.coordinatorLink
          const relaySuffix =
            report.subject.coordinatorLinks && report.subject.coordinatorLinks.length > 1
              ? ` relay=${report.subject.coordinatorLinks.length}[${report.subject.coordinatorLinks.map((c) => c.sessionId?.slice(0, 12) ?? 'none').join(',')}]`
              : ''
          lines.push(
            `  coordinator: status=${cl.status} confidence=${cl.confidence} source=${cl.linkSource}${cl.sessionId ? ` session=${cl.sessionId.slice(0, 12)}` : ''}${relaySuffix}${cl.missingReason ? ` reason=${cl.missingReason}` : ''}`
          )
        }
        if (f.allocation && (f.allocation.unallocatedRequests > 0 || f.allocation.otherActivityRequests > 0)) {
          lines.push(
            `  allocation: basis=${f.allocation.basis} unallocated=${formatTokensCompact(f.allocation.unallocatedTokens)} other=${formatTokensCompact(f.allocation.otherActivityTokens)}`
          )
        }
        if (report.eventGraphSummary) {
          const eg = report.eventGraphSummary
          const infTag = eg.criticalPath.hasInferredSegments ? ' (inferred)' : ''
          lines.push(
            `  eventGraph: nodes=${eg.nodeCount} edges=${eg.edgeCount} loops=${eg.loopCount} flagged=${eg.flaggedNodeCount} cp=${fmtDur(eg.criticalPath.totalDurationMs)}${infTag} inbox=${eg.coverage.inboxAvailable}`
          )
        }
        lines.push(
          `  code: files=${c.filesChanged} (+${c.insertions}/-${c.deletions}) commits=${c.commitsCount} [${c.attribution}]`,
          `  ${locale === 'en' ? 'notices' : '提醒'} (${report.findings.length}):`,
        )
        const noticeTag = locale === 'en' ? 'Notice' : '提醒'
        for (const item of report.findings.slice(0, 8)) {
          lines.push(`    - [${noticeTag}] ${item.title} (${item.impactText})`)
        }
        return { exitCode: 0, stdout: lines.join('\n') + '\n', stderr: '' }
      }
      case 'requests': {
        const sessionsRaw = getStr(parsed.flags, 'sessions')
        const sessionIds = sessionsRaw
          ? sessionsRaw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined
        const res = await service.getRequests({
          scope,
          projectId,
          workspacePath,
          dateRange,
          tzOffsetMin,
          days,
          agents: getCsvEnum<AgentProvider>(parsed.flags, 'agents', VALID_PROVIDERS),
          model: getStr(parsed.flags, 'model') ?? null,
          worktree: getStr(parsed.flags, 'worktree') ?? null,
          sessionId: getStr(parsed.flags, 'session') ?? null,
          sessionIds: sessionIds && sessionIds.length > 0 ? sessionIds : undefined,
          sort: getStr(parsed.flags, 'sort') as RequestsSort | undefined,
          limit: getInt(parsed.flags, 'limit'),
          cursor: getStr(parsed.flags, 'cursor') ?? null,
        })
        return emit(res, () => {
          const lines = [`Requests (${res.items.length} / ${res.totalMatched}, sort=${res.sort}, hasMore=${res.hasMore})`]
          for (const r of res.items.slice(0, 15)) {
            const rate = r.tokensPerSec !== null ? ` rate=${r.tokensPerSec}t/s` : ''
            const cost = r.estimatedCostUsd !== null ? ` ~${formatUsdCompact(r.estimatedCostUsd)}` : ''
            lines.push(
              `  ${r.provider} ${r.sessionId.slice(0, 8)} ${r.model ?? '—'} · tok=${formatTokensCompact(r.totalTokens)}${cost} ctx=${r.contextUsed !== null ? formatTokensCompact(r.contextUsed) : '—'} dur=${r.durationMs !== null ? fmtDur(r.durationMs) : '—'}${rate}`
            )
          }
          return lines.join('\n')
        })
      }
      case 'space': {
        const res = await service.getWorktreeSpace({
          workspacePath,
          includeDisk: parsed.flags.get('disk') === true,
          force: parsed.flags.get('force') === true,
        })
        return emit(res, () => {
          const lines = [
            `Space (${res.workspacePath ?? 'none'}): branch=${res.branch ?? '—'} changed=${res.filesChanged} (+${res.insertions}/-${res.deletions}) disk=${fmtBytesCompact(res.diskBytes)}`,
          ]
          if (res.changeBreakdown.length > 0) {
            const breakdown = res.changeBreakdown
              .map((c) => `${c.key} ${c.files}f (+${c.insertions}/-${c.deletions}, ${c.sharePct}%)`)
              .join(' | ')
            lines.push(`  Changes: ${breakdown}`)
          }
          if (res.changeTree.length > 0) {
            lines.push('  Changed paths:')
            for (const g of res.changeTree.slice(0, 6)) {
              lines.push(`    - ${g.name}: ${g.files}f (+${g.insertions}/-${g.deletions}, ${g.sharePct}%)`)
            }
          }
          for (const d of res.diskBreakdown.slice(0, 8)) {
            lines.push(`  - ${d.name}: ${fmtBytesCompact(d.bytes)} (${d.sharePct}%)`)
          }
          return lines.join('\n')
        })
      }
      case 'storage': {
        const cleanRaw = parsed.flags.get('clean')
        if (cleanRaw !== undefined) {
          const modeStr = typeof cleanRaw === 'string' ? cleanRaw.trim() : ''
          if (!VALID_CLEANUP_MODES.includes(modeStr as StorageCleanupMode)) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: `Invalid --clean "${modeStr}". Expected one of: ${VALID_CLEANUP_MODES.join(', ')}\n`,
            }
          }
          const res = await service.cleanupStorage(modeStr as StorageCleanupMode)
          return emit(
            res,
            () =>
              `Storage cleaned (${res.mode}): removedSessions=${res.removedSessions} removedWorkspaces=${res.removedWorkspaces} freed=${fmtBytesCompact(res.freedBytes)}\n` +
              `  Remaining: total=${fmtBytesCompact(res.stats.totalBytes)} sessions=${res.stats.archivedSessions} missingWs=${res.stats.missingWorkspaceCount}`
          )
        }
        const res = await service.getStorageStats({ force: parsed.flags.get('force') === true })
        return emit(
          res,
          () =>
            `Storage (${res.dataDir ?? 'disabled'}): total=${fmtBytesCompact(res.totalBytes)} (archive=${fmtBytesCompact(res.archiveBytes)}, registry=${fmtBytesCompact(res.registryBytes)}, cache=${fmtBytesCompact(res.cacheBytes)})\n` +
            `  Archived: ${res.archivedSessions} sessions · ${res.archivedRequests} requests | Registry: ${res.registeredProjects} projects · ${res.registeredWorkspaces} workspaces\n` +
            `  Missing workspaces: ${res.missingWorkspaceCount} (${res.missingWorkspaceSessions} sessions)`
        )
      }
      default:
        return {
          exitCode: 1,
          stdout: '',
          stderr: `Unknown command: ${cmd}\nRun "orca-insighter help" for usage.\n`,
        }
    }
  } catch (err) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: (err instanceof Error ? err.message : String(err)) + '\n',
    }
  }
}
