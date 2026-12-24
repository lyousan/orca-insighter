/**
 * Standalone CLI for Orca Insighter (`bin/orca-insighter.mjs`).
 * Supports `--json` (machine-readable) and compact human/agent text summaries.
 */
import { BEST_PRACTICE_PROMPT } from '../domain/best-practice-prompt'
import { formatTokensCompact } from '../domain/metrics'
import type { AgentProvider, LinkConfidence, SessionStatus } from '../domain/model'
import type { PresetMode, RequestsSort, SessionsSort } from '../protocol'
import { InsighterService, type CompactRunRetroResponse } from './runtime'

const VALID_PROVIDERS = ['codex', 'agy', 'pi'] as const
const VALID_STATUSES = ['active', 'waiting', 'completed', 'error'] as const
const VALID_CONFS = ['exact', 'inferred', 'unlinked'] as const

const HELP_TEXT = `Orca Insighter CLI

Usage: orca-insighter <command> [args] [options]

Commands:
  status                    Index health, Node runtime, sqliteMode, and RSS
  overview                  Tokens/cache/time KPIs and rankings
  sessions                  Sessions list with status, link confidence & peak Context
  context <sessionId>       SpaceSniffer/Magpie Context breakdown for one session
  runs                      Orchestration Runs list with link counts
  run <runId>               Run retrospective & latency bottlenecks (use --full for Tree/Timeline)
  requests                  Paginated per-request usage metrics
  space                     Git diff stats & optional 2-level directory disk breakdown
  prompt                    Print the recommended agent/coordinator best-practice prompt
  help                      Show this help message

Common Options:
  --json                    Emit machine-readable JSON
  --scope <workspace|all>   Query scope (default: workspace when cwd is known)
  --workspace <path>        Override workspace path (default: cwd)
  --days <n>                History window in days (default: 14)
  --agents <csv>            Filter providers: codex,agy,pi
  --statuses <csv>          Filter session statuses: active,waiting,completed,error
  --confidences <csv>       Filter link confidences: exact,inferred,unlinked
  --model <name>            Filter model name
  --worktree <path>         Filter child worktree path
  --session <id>            Filter single session ID
  --sort <mode>             Sort key for sessions or requests
  --limit <n>               Max items to return
  --cursor <token>          Pagination cursor for requests
  --provider <p>            Hint provider for context command (codex|agy|pi)
  --preset <mode>           Run retro preset mode: auto|bodapi|off
  --full                    Include full Tree & Timeline for run command
  --disk                    Run du -d 2 -k for space command
  --force                   Bypass caches and re-read
`

interface ParsedArgs {
  positionals: string[]
  flags: Map<string, string | boolean>
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string | boolean>()
  const boolFlags = new Set(['json', 'disk', 'full', 'force', 'help', 'h'])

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
        flags.set(token.slice(2, eq), token.slice(eq + 1))
        continue
      }
      const key = token.slice(2)
      if (boolFlags.has(key)) {
        flags.set(key, true)
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags.set(key, argv[++i])
      } else {
        flags.set(key, true)
      }
      continue
    }
    positionals.push(token)
  }
  return { positionals, flags }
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

export async function runCli(
  argv: readonly string[],
  opts?: { service?: InsighterService; cwd?: string }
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

  const service =
    opts?.service ??
    new InsighterService({
      defaultWorkspacePath: opts?.cwd ?? process.cwd(),
      refreshTtlMs: 0,
    })

  const scopeRaw = getStr(parsed.flags, 'scope')
  const scope = scopeRaw === 'all' || scopeRaw === 'workspace' ? scopeRaw : undefined
  const workspacePath = getStr(parsed.flags, 'workspace')
  const days = getInt(parsed.flags, 'days')

  const emit = (data: unknown, textFn: () => string) => ({
    exitCode: 0,
    stdout: asJson ? JSON.stringify(data, null, 2) + '\n' : textFn() + '\n',
    stderr: '',
  })

  try {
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
      case 'overview': {
        const res = await service.getOverview({
          scope,
          workspacePath,
          days,
          agents: getCsvEnum<AgentProvider>(parsed.flags, 'agents', VALID_PROVIDERS),
          model: getStr(parsed.flags, 'model') ?? null,
          worktree: getStr(parsed.flags, 'worktree') ?? null,
          sessionId: getStr(parsed.flags, 'session') ?? null,
        })
        return emit(res, () => {
          const k = res.kpis
          const hit = k.cacheHitRate === null ? '—' : `${(k.cacheHitRate * 100).toFixed(1)}%`
          const topAgents = res.rankings.agent.map((r) => `${r.label}: ${formatTokensCompact(r.tokens)} (${r.sharePct}%)`).join(' | ')
          return (
            `Overview (${res.scope}, ${res.historyDays}d): ${formatTokensCompact(k.totalTokens)} tok | cache ${hit}\n` +
            `  in=${formatTokensCompact(k.inputTokens)} cacheR=${formatTokensCompact(k.cacheReadTokens)} cacheW=${formatTokensCompact(k.cacheWriteTokens)} out=${formatTokensCompact(k.outputTokens)}\n` +
            `  ${k.sessionCount} sessions · ${k.requestCount} requests · wall=${fmtDur(k.wallMs)} active=${fmtDur(k.activeMs)} wait=${fmtDur(k.waitMs)}\n` +
            (topAgents ? `  Agents: ${topAgents}` : '  Agents: none')
          )
        })
      }
      case 'sessions': {
        const res = await service.getSessions({
          scope,
          workspacePath,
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
          const lines = [
            `Sessions (${res.totalMatched} matched | active=${res.statusCounts.active} waiting=${res.statusCounts.waiting} completed=${res.statusCounts.completed} error=${res.statusCounts.error})`,
          ]
          for (const s of res.items.slice(0, 15)) {
            const ctx = s.peakContextUsed !== null ? `ctx=${formatTokensCompact(s.peakContextUsed)}` : 'ctx=—'
            const titleSuffix = s.title ? ` "${s.title}"` : ''
            lines.push(
              `  [${s.status}] ${s.provider} ${s.sessionId.slice(0, 8)} ${s.primaryModel ?? '—'} · ${formatTokensCompact(s.totalTokens)} · ${ctx} · ${s.requestCount}r · ${s.confidence}${titleSuffix}`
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
          const lines = [
            `Context (${res.provider} ${res.sessionId.slice(0, 8)}): ${ref}${res.contextWindow ? ` / ${formatTokensCompact(res.contextWindow)}` : ''} | compactions=${res.compactionCount}`,
          ]
          for (const c of res.categories) {
            lines.push(`  - ${c.label}: ${formatTokensCompact(c.tokens)} (${c.sharePct}%)`)
          }
          if (res.topTools.length > 0) {
            lines.push(`  Tools: ${res.topTools.map((t) => `${t.name}(${t.sharePct}%)`).join(', ')}`)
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
          workspacePath,
          limit: getInt(parsed.flags, 'limit'),
          force: parsed.flags.get('force') === true,
          days,
        })
        return emit(res, () => {
          const lines = [`Runs (${res.runs.length} / ${res.totalRunsCount}, scope=${res.scope})`]
          for (const r of res.runs.slice(0, 15)) {
            lines.push(
              `  ${r.runId} · ${r.objective} · workers=${r.workerCount} (exact=${r.exactCount}, inferred=${r.inferredCount}, unlinked=${r.unlinkedCount})`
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
        const presetRaw = getStr(parsed.flags, 'preset')
        const presetMode: PresetMode =
          presetRaw === 'bodapi' || presetRaw === 'off' ? presetRaw : 'auto'
        const res = (await service.getRunGraph({
          runId,
          presetMode,
          confidences: getCsvEnum<LinkConfidence>(parsed.flags, 'confidences', VALID_CONFS),
          includeGraph: parsed.flags.get('full') === true,
          force: parsed.flags.get('force') === true,
          days,
        })) as CompactRunRetroResponse
        return emit(res, () => {
          const s = res.summary
          const lines = [
            `Run ${res.run.runId} (${res.presetId}): ${res.run.objective}`,
            `  tasks=${s.taskCount} dispatches=${s.dispatchCount} subagents=${s.subagentCount} tokens=${formatTokensCompact(s.tokens)} wall=${fmtDur(s.wallMs)} active=${fmtDur(s.activeMs)} wait=${fmtDur(s.waitMs)}`,
            `  links: exact=${s.exactCount} inferred=${s.inferredCount} unlinked=${s.unlinkedCount} | followUp=${s.followUpCount} retry=${s.retryCount} gates=${s.gateCount}`,
          ]
          if (res.retrospective?.bottlenecks?.length) {
            lines.push('  Top bottlenecks:')
            for (const b of res.retrospective.bottlenecks.slice(0, 5)) {
              lines.push(`    - [${b.role}] ${b.title} · wall=${fmtDur(b.wallMs)} wait=${fmtDur(b.waitMs)} tok=${formatTokensCompact(b.tokens)}`)
            }
          }
          return lines.join('\n')
        })
      }
      case 'requests': {
        const res = await service.getRequests({
          scope,
          workspacePath,
          days,
          agents: getCsvEnum<AgentProvider>(parsed.flags, 'agents', VALID_PROVIDERS),
          model: getStr(parsed.flags, 'model') ?? null,
          worktree: getStr(parsed.flags, 'worktree') ?? null,
          sessionId: getStr(parsed.flags, 'session') ?? null,
          sort: getStr(parsed.flags, 'sort') as RequestsSort | undefined,
          limit: getInt(parsed.flags, 'limit'),
          cursor: getStr(parsed.flags, 'cursor') ?? null,
        })
        return emit(res, () => {
          const lines = [`Requests (${res.items.length} / ${res.totalMatched}, sort=${res.sort}, hasMore=${res.hasMore})`]
          for (const r of res.items.slice(0, 15)) {
            const rate = r.tokensPerSec !== null ? ` rate=${r.tokensPerSec}t/s` : ''
            lines.push(
              `  ${r.provider} ${r.sessionId.slice(0, 8)} ${r.model ?? '—'} · tok=${formatTokensCompact(r.totalTokens)} ctx=${r.contextUsed !== null ? formatTokensCompact(r.contextUsed) : '—'} dur=${r.durationMs !== null ? fmtDur(r.durationMs) : '—'}${rate}`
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
          for (const d of res.diskBreakdown.slice(0, 8)) {
            lines.push(`  - ${d.name}: ${fmtBytesCompact(d.bytes)} (${d.sharePct}%)`)
          }
          return lines.join('\n')
        })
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
